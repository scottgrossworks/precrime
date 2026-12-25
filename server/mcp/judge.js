// ============================================================================
// judge.js -- the in-process Judge orchestration (the hot-leedz maker).
//
// judgeAffected re-scores affected clients/bookings via the factlets.js scoring
// primitives and writes Booking.status; the dismiss/judge_affected handlers wrap
// it. Requires db/responses/factlets/sessionLog -- imported by same names so save,
// the in-process executor, and the share.js factory wiring resolve unchanged.
// ============================================================================

const { prisma } = require('./db');
const { createSuccessResponse, createErrorResponse, createUserVisibleResponse } = require('./responses');
const { computeBookingTargetScore, computeClientScore } = require('./factlets');
const { logSessionEvent } = require('./sessionLog');

// Single source of truth for the "acted-on" downgrade write shape. dismiss_booking, the
// draft-save downgrade, mark_sent, and the container fit-gate all flip a booking OUT of the
// live/hot set the same way: shared + cold, stamped now, tagged by WHO acted. The WHERE clause
// differs per caller (by booking id vs by clientId), so callers own that; this owns the DATA
// invariant so it can never drift across the four sites.
function actedOnData(sharedTo) {
    return { shared: true, sharedTo, sharedAt: BigInt(Date.now()), status: 'cold' };
}

// Acted-on veto sets: emails, normalized company-name keys, and website domains of every
// client already emailed (draftStatus sent/ready or sentAt) or with a shared/dismissed
// booking. Built once per judge/rescore pass; used to VETO re-promoting the SAME ORG back
// to hot even when re-ingestion minted a new client row under a variant name spelling or a
// different contact email -> "dismissed/contacted stays cold". Purely procedural, no LLM.
function normOrgKey(s) {
    const k = String(s || '').toLowerCase()
        .replace(/\b(llc|inc|incorporated|co|corp|corporation|company|ltd|limited|group)\b\.?/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
    return k.length >= 4 ? k : '';   // too-short keys ("ace") over-match -> unusable
}
// Hosts shared by unrelated orgs -- never org-identifying.
const GENERIC_HOSTS = new Set(['facebook.com', 'instagram.com', 'linkedin.com', 'x.com',
    'twitter.com', 'eventbrite.com', 'meetup.com', 'youtube.com', 'tiktok.com', 'sites.google.com']);
function normDomain(url) {
    if (!url) return '';
    try {
        const h = new URL(String(url).startsWith('http') ? url : 'https://' + url)
            .hostname.replace(/^www\./, '').toLowerCase();
        return GENERIC_HOSTS.has(h) ? '' : h;
    } catch (_) { return ''; }
}
function normTitle(s) {
    const k = String(s || '').toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
    return k.length >= 6 ? k : '';
}
async function buildActedVetoSets(excludeBookingIds = []) {
    const excludeSet = new Set(Array.isArray(excludeBookingIds) ? excludeBookingIds : []);
    const emails = new Set(), orgs = new Set(), domains = new Set(), dismissedTitles = new Set();
    const addClient = (c) => {
        if (!c) return;
        if (c.email) emails.add(String(c.email).trim().toLowerCase());
        const key = normOrgKey(c.company || c.name);
        if (key) orgs.add(key);
        const dom = normDomain(c.website);
        if (dom) domains.add(dom);
    };
    const sel = { email: true, name: true, company: true, website: true };
    const acted = await prisma.client.findMany({
        // 'ready' = draft text written but NOT confirmed in Gmail (a Gmail failure leaves it): not
        // contacted, so it must not veto the client forever. Only a real draft/send counts.
        // Per cycle (2026-12-10, classification.contactedRecently): emailed within
        // followUp.recontactAfterDays, or legacy 'sent' with no date.
        where: { OR: [
            { sentAt: { gte: new Date(Date.now() - require('./gmailState').followUpConfig().recontactAfterDays * 86400000) } },
            { sentAt: null, draftStatus: 'sent' }
        ] },
        select: sel
    });
    for (const c of acted) addClient(c);
    // Only actually shared/emailed bookings veto the client/org across the cycle.
    // A single 'dismissed' booking (e.g. "LA Auto Show") vetoes duplicate copies of THAT
    // dismissed event title, NOT the vendor/company for all future unrelated events (2026-12-16).
    // Use action="ignore" (BLACKLIST.md) to permanently blacklist an entire org.
    const sharedRows = await prisma.booking.findMany({
        where: { shared: true },
        select: { id: true, title: true, sharedTo: true, client: { select: sel } }
    });
    for (const r of sharedRows) {
        if (excludeSet.has(r.id)) continue;
        if (r.sharedTo === 'dismissed') {
            const t = String(r.title || '');
            if (t && !/\(seed\)/i.test(t) && !/^Re-engagement:/i.test(t)) {
                const tk = normTitle(t);
                if (tk) dismissedTitles.add(tk);
            }
        } else if (r.sharedTo !== 'bounced') {
            addClient(r.client);
        }
    }
    return { emails, orgs, domains, dismissedTitles };
}
// True when this lead matches a contacted/shared org (email, company key, or website domain)
// OR its booking title matches a previously dismissed event (e.g. "LA Auto Show").
function actedVetoHit(sets, client, booking) {
    if (!sets) return false;
    if (booking && booking.title && sets.dismissedTitles && sets.dismissedTitles.size) {
        const tk = normTitle(booking.title);
        if (tk && sets.dismissedTitles.has(tk)) return true;
    }
    if (!client) return false;
    const em = client.email ? String(client.email).trim().toLowerCase() : '';
    if (em && sets.emails.has(em)) return true;
    const key = normOrgKey(client.company || client.name);
    if (key && sets.orgs.has(key)) return true;
    const dom = normDomain(client.website);
    return !!(dom && sets.domains.has(dom));
}

async function judgeAffected({ clientIds, bookingIds, reason, writeStatus, intelOverride, allowReshare }) {
    if (writeStatus === undefined) writeStatus = true;

    // PAST-DUE SHORTCUT (standing rule 2026-07-13): a booking whose date has passed is dead —
    // never spend classification or the judge LLM on it. Expiry (expirePastBookings) owns its
    // status. So the client→bookings expansion takes only future/undated bookings, and the
    // judge loop below hard-skips any past date that arrives via explicit bookingIds. For a
    // client with several bookings this judges only the live one(s) — typically the most recent.
    const bookingIdSet = new Set(Array.isArray(bookingIds) ? bookingIds.filter(Boolean) : []);
    if (Array.isArray(clientIds) && clientIds.length > 0) {
        // Future-dated bookings ONLY. Past-due are dead (expiry owns them), and DATELESS
        // seeds ("(seed) awaiting real event") can never change bucket without a date --
        // judging 50+ of them per pass was pure churn (seen live). When a real date lands,
        // that save's reactive judge covers the booking by id.
        const rows = await prisma.booking.findMany({
            where: {
                clientId: { in: clientIds.filter(Boolean) },
                startDate: { gte: new Date() }
            },
            select: { id: true }
        });
        for (const r of rows) bookingIdSet.add(r.id);
    }

    const bookings = await prisma.booking.findMany({
        where: { id: { in: Array.from(bookingIdSet) } },
        select: { id: true, status: true, clientId: true, startDate: true, title: true,
                  client: { select: { email: true, name: true, company: true, website: true } } }
    });
    // Human label per booking ("title — company") so judge log lines name what was
    // actually judged instead of printing bare counts and opaque ids.
    const labelOf = (b) => {
        const org = b.client && (b.client.company || b.client.name);
        return `${b.title || '(untitled)'}${org ? ' — ' + org : ''}`;
    };

    // Org-level acted-on veto: a booking may score hot on its own fields, but if its ORG was
    // ALREADY emailed/dismissed/shared -- matched by email, normalized company name, or website
    // domain, across ANY duplicate/variant client row -- it must NOT resurface as hot. This is
    // the fix for "I already contacted/dismissed them but they're hot again".
    const excludeIds = (reason === 'share_booking' || reason === 'user_reopen') ? Array.from(bookingIdSet) : [];
    const actedSets = await buildActedVetoSets(excludeIds);

    const changed = [];
    const errors  = [];
    const labels  = [];   // human names of the bookings actually judged (not skipped)
    const statuses = [];
    for (const b of bookings) {
        try {
            // TERMINAL hard skip (unification 2026-07-20): 'contacted' = outreach went
            // out; 'booked' = the gig is WON (extension saved + calendared it — the
            // endpoint of the whole funnel). The Judge must never re-score, promote,
            // or demote either. Same class of rule as the draftStatus='sent' gate.
            if (b.status === 'booked' || b.status === 'contacted') continue;
            // Past-due hard skip: zero classification, zero LLM. Expiry demotes it.
            if (b.startDate && new Date(b.startDate) < new Date()) continue;
            labels.push(labelOf(b));
            const score = await computeBookingTargetScore(b.id, { allowReshare: !!allowReshare, writeStatus });
            if (!score || !score.status) continue;
            let target = score.status;
            if (target === 'hot' && actedVetoHit(actedSets, b.client, b)) {
                target = 'cold';   // org already contacted/shared, or event title already dismissed
            }
            statuses.push({ bookingId: b.id, status: target });
            if (target !== b.status) {
                if (writeStatus) {
                    await prisma.booking.update({ where: { id: b.id }, data: { status: target } });
                }
                changed.push({ bookingId: b.id, from: b.status, to: target, label: labelOf(b) });
            }
        } catch (e) {
            errors.push({ bookingId: b.id, error: e.message });
        }
    }

    // Re-score clients last so dossier/client score reflects post-judge state.
    const clientScores = [];
    let lastScore = null;
    const uniqueClientIds = Array.from(new Set((clientIds || []).filter(Boolean)));
    for (const cid of uniqueClientIds) {
        try {
            const s = await computeClientScore(cid, intelOverride == null ? null : intelOverride);
            clientScores.push({ clientId: cid, score: s });
            lastScore = s;
        } catch (e) {
            errors.push({ clientId: cid, error: e.message });
        }
    }

    return {
        reason: reason || null,
        affectedBookingIds: Array.from(bookingIdSet),
        affectedClientIds:  uniqueClientIds,
        changed,
        statuses,
        labels,
        clientScores,
        clientScore: lastScore,
        errors,
        wroteStatus: !!writeStatus
    };
}

// dismiss_booking -- the user's permanent SKIP. A hot leed the user rejects must
// never resurface. Mark it acted-on (shared=true, sharedTo="dismissed") and cold:
// the classification cold-gate (booking.shared) keeps it cold through every future
// rescore, and the hot query (shared:false) excludes it. Distinct from a real
// marketplace share by sharedTo="dismissed".
async function pipelineDismissBooking(id, args) {
    // Accept a single bookingId OR a batch bookingIds[]. "Dismiss all X rows" is a natural
    // bulk action; batching it in ONE call is essential -- without it the model, told to
    // dismiss many, fires N sequential saves that mis-write Booking.status and hang the
    // session (the freeze we saw). updateMany dismisses every match at once; ids that don't
    // exist simply don't match (count < requested), no error -- correct for "dismiss all".
    let ids = [];
    if (Array.isArray(args.bookingIds)) ids = args.bookingIds.filter(Boolean);
    else if (args.bookingId) ids = [args.bookingId];
    if (ids.length === 0) {
        return createErrorResponse(id, -32602, 'dismiss_booking requires bookingId (string) or bookingIds (array of Booking.id).');
    }
    // HISTORY IS NOT DISMISSABLE (2026-11-18). A past or terminal booking ('booked' = a paid
    // gig, 'contacted' = outreach already out) is a record of what happened, not a leed. It
    // is already dead -- expiry owns it -- so there is nothing to dismiss, and dismissing it
    // erases the record and zeroes the client's scores. An old guard message told the chat
    // model "dismiss it instead", the model obeyed, and Abigail Munson's real $500 2025 gig
    // was wiped when the user had only asked for a sample email. Skip those rows, say so.
    const now = new Date();
    const candidates = await prisma.booking.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, startDate: true }
    });
    const protectedIds = new Set(candidates
        .filter(b => b.status === 'booked' || b.status === 'contacted' || (b.startDate && b.startDate < now))
        .map(b => b.id));
    if (protectedIds.size) ids = ids.filter(x => !protectedIds.has(x));
    if (ids.length === 0) {
        return createSuccessResponse(id, JSON.stringify({
            dismissed: 0, requested: candidates.length, skippedHistory: protectedIds.size,
            note: 'Nothing dismissed: those bookings are past or already paid/contacted history, not live leedz. No change made.'
        }, null, 2));
    }
    // Resolve the affected clients BEFORE the write (clientId is untouched by it).
    const affected = await prisma.booking.findMany({
        where: { id: { in: ids } },
        select: { clientId: true }
    });
    const r = await prisma.booking.updateMany({
        where: { id: { in: ids } },
        data: actedOnData('dismissed')
    });
    // Dismissal RESETS the client's dossier signal (standing rule 2026-07-13): the #1
    // dismissal reason is dead evidence (event over, factlet past-due), so a dismissed
    // leed's client must not keep sitting in the high-dossier bucket drawing attention.
    // Zero both scores; genuinely NEW live factlets can rebuild them later, and the
    // acted-on veto keeps the org out of hot regardless.
    const clientIds = Array.from(new Set(affected.map(b => b.clientId).filter(Boolean)));
    if (clientIds.length) {
        await prisma.client.updateMany({
            where: { id: { in: clientIds } },
            data: { dossierScore: 0, intelScore: 0 }
        });
    }
    // A DISMISS IS ONE EVENT, NOT THE CLIENT (Scott, 2026-12-11). He dismissed Katy
    // Yaroslavsky's Dec 13 leed ('not interested') and three more of her bookings stayed live,
    // free to be drilled, judged hot and shown again. The reply now says what is left and how
    // to drop the client for good (action=ignore), shown verbatim to the user.
    const clients = clientIds.length ? await prisma.client.findMany({
        where: { id: { in: clientIds } },
        select: { name: true, company: true,
                  bookings: { where: { status: { notIn: ['cold', 'booked', 'contacted'] }, shared: false,
                                       OR: [{ startDate: null }, { startDate: { gte: now } }] },
                              select: { id: true } } }
    }) : [];
    const lines = [`Skipped ${r.count} leed${r.count === 1 ? '' : 'z'}: cold for good.`];
    for (const c of clients) {
        const who = c.company || c.name || 'this client';
        lines.push(c.bookings.length
            ? `${who} still has ${c.bookings.length} other live leed${c.bookings.length === 1 ? '' : 'z'}. If ${who} will never hire you, say "ignore ${who}": every one goes cold and ${who} is never shown again.`
            : `${who} has no other live leedz. To never see ${who} again, say "ignore ${who}".`);
    }
    return createUserVisibleResponse(id, lines.join('\n'));
}

async function pipelineJudgeAffected(id, args) {
    const clientIds  = Array.isArray(args.clientIds)  ? args.clientIds  : [];
    const bookingIds = Array.isArray(args.bookingIds) ? args.bookingIds : [];
    if (clientIds.length === 0 && bookingIds.length === 0) {
        return createErrorResponse(id, -32602, 'judge_affected requires clientIds[] or bookingIds[].');
    }
    const result = await judgeAffected({
        clientIds,
        bookingIds,
        reason:      args.reason || 'judge_affected',
        writeStatus: args.writeStatus !== false
    });
    await logSessionEvent(args.session_id || null, 'judge_affected', {
        changed: result.changed.length,
        clientIds: result.affectedClientIds,
        bookingIds: result.affectedBookingIds
    });
    return createSuccessResponse(id, JSON.stringify(result, null, 2));
}

module.exports = { judgeAffected, pipelineDismissBooking, pipelineJudgeAffected, actedOnData, buildActedVetoSets, actedVetoHit };
