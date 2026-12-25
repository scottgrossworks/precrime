// ============================================================================
// saveClient.js -- the client SAVE path (pipeline.save).
//
// Validation gates, dedup, the create/update transaction, booking upsert,
// auto-mirror, and the legacy judge invocation. Requires db/responses/verify/
// factlets/dates/judge/sessionLog by same names; isHttpUrl is injected (its home
// is the source-queue module). DI factory keeps it decoupled.
//
//   const { pipelineSave } = require("./saveClient").createSaveHandler({ isHttpUrl });
// ============================================================================

const { prisma } = require('./db');
const { createSuccessResponse, createErrorResponse } = require('./responses');
const verify = require('./verify');
const { isGenericEmail } = require('./factlets');
const { isValidEmailAddress } = require('./classification');
const { stripBannedDashes } = require('./textSanitize');
const { normalizeBookingDatesForSave } = require('./dates');
const { judgeAffected, actedOnData } = require('./judge');
const { logSessionEvent } = require('./sessionLog');
const { VALUE_PROP, SCORING } = require('./runtime');

// A client with NO booking can never be enriched or promoted (both require a future
// booking), so it sits as a permanent zombie. Every NEW client is therefore born with a
// SEED booking -- a placeholder future date + the VALUE_PROP trade -- so it always enters
// the funnel; the drill/enrich workers then replace the placeholder with the real event.
function buildSeedBooking() {
    const start = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000); // +90d placeholder
    return {
        trade: (VALUE_PROP && VALUE_PROP.trade) || null,
        startDate: start,
        title: '(seed) awaiting real event',
        source: 'seed:booking-at-creation',
        notes: 'Auto-created stub so the client enters the enrichment/drill funnel. Drill replaces this with the real event.'
    };
}

// HARD BLOCKLIST (2026-07-13, comic-con incident): the VALUE_PROP '### Banned Terms'
// bullets are enforced PROCEDURALLY here. The prose rules ("Does NOT work comic-cons",
// "Who Is Not A Buyer") were ignored by scrape workers, so banned categories kept
// re-entering the DB after the user deleted them. Any NEW Client or Booking whose
// identity text contains a banned term (case-insensitive substring) is refused at
// save time. Deleted stays deleted. Returns the matched term, or null.
function bannedTermHit(text) {
    const terms = (VALUE_PROP && VALUE_PROP.bannedTerms) || [];
    if (!terms.length || !text) return null;
    const { banText } = require('./classification');
    const hay = banText(text);
    for (const t of terms) {
        const needle = banText(t);
        if (needle && hay.includes(needle)) return needle;
    }
    return null;
}

// SELF-EXCLUSION GATE (2026-07-20, That Drawing Show incident): the ig scrape saved
// the SELLER'S OWN company as a lead. VALUE_PROP '## THE PRODUCT' is the single
// source of identity truth for every deploy, so the self-tokens are derived from it
// (product name, seller, email, phone, website host, @social handles) -- never
// hardcoded. Any NEW client whose identity fields contain one of these tokens is
// refused: PRECRIME must never save its own operator as a lead. Enforced
// procedurally like Banned Terms -- prompt rules do not hold.
function selfIdentityTokens() {
    const vp = VALUE_PROP || {};
    const toks = new Set();
    // "That Drawing Show with Scott Gross" / "Scott Gross, Drawing Show with Scott
    // Gross" -> split on comma/semicolon/" with " so each name fragment matches alone.
    for (const raw of [vp.product, vp.seller]) {
        for (const part of String(raw || '').split(/,|;|\bwith\b/i)) {
            const p = part.trim().toLowerCase();
            if (p.length >= 6) toks.add(p);
        }
    }
    if (vp.email) toks.add(String(vp.email).trim().toLowerCase());
    const host = String(vp.website || '').replace(/^https?:\/\//i, '').split('/')[0].trim().toLowerCase();
    if (host) toks.add(host);
    for (const h of String(vp.socials || '').match(/@[a-z0-9._]+/gi) || []) toks.add(h.toLowerCase());
    return [...toks];
}

// COMPETITOR GATE (2026-08-10, vendor-directory incident): a scrape of
// partyslate.com/find-vendors and thereveryla.com/preferred-vendor-list fed
// COMPETITORS into the client base. "BUYERS ONLY" was already written, in detail,
// in skills/url-loop.md — as prose, which workers ignored. Same lesson as Banned
// Terms and self-exclusion: the rule only holds in code, at the save choke point.
//
// Where there is honey there are bees. Every vendor directory lists buyers and
// sellers together, so the test is not "is this page a directory" but "is THIS
// record a seller of the services we sell?".
//
// BUYER ROLES WIN TIES. A planner/agency/venue/coordinator HIRES entertainment —
// they are the honey even when their name contains a trade word ("Photo Booth
// Events" can be a planner). So a competitor-trade match is overridden whenever
// the identity also reads as a buyer role. Returns the matched trade, or null.
const BUYER_ROLE_WORDS = ['planner', 'planning', 'coordinator', 'agency', 'venue',
    'organizer', 'organiser', 'director', 'manager', 'host', 'school', 'district',
    'chamber', 'foundation', 'museum', 'resort', 'hotel', 'country club', 'college',
    'university', 'city of', 'parks and rec', 'recreation', 'library', 'hospital'];
function competitorHit(text) {
    const trades = (VALUE_PROP || {}).competitorTrades || [];
    if (!trades.length || !text) return null;
    const hay = String(text).toLowerCase();
    let matched = null;
    for (const t of trades) {
        const needle = String(t || '').trim().toLowerCase();
        if (needle && hay.includes(needle)) { matched = needle; break; }
    }
    if (!matched) return null;
    for (const w of BUYER_ROLE_WORDS) if (hay.includes(w)) return null;   // buyer wins
    return matched;
}

function selfIdentityHit(text) {
    if (!text) return null;
    const hay = String(text).toLowerCase();
    for (const t of selfIdentityTokens()) {
        if (hay.includes(t)) return t;
    }
    const phoneDigits = String((VALUE_PROP || {}).phone || '').replace(/\D+/g, '');
    if (phoneDigits.length >= 7 && hay.replace(/\D+/g, '').includes(phoneDigits)) {
        return (VALUE_PROP || {}).phone;
    }
    return null;
}

// SERVICE-AREA GATE (2026-07-16): VALUE_PROP geography was prose-only, so scrape
// workers minted Illinois/NY/Atlanta clients+bookings the deployment can never
// serve, and every downstream stage (enrich, drill, judge) burned tokens on them.
// serviceZipPrefixes (parsed from VALUE_PROP '## SERVICE AREA DETAILS': "900xx"
// entries + prefixes of listed zips) is the enforceable form. A booking whose zip
// parses as a US zip OUTSIDE every prefix is out of the service area. Returns true
// only on a confident out-of-area verdict: no/invalid zip or an empty prefix list
// returns false (those bookings are held at brewing by location_with_zip and judged
// by the LLM, which now receives geography).
function outOfAreaZip(zip) {
    const prefixes = (VALUE_PROP && VALUE_PROP.serviceZipPrefixes) || [];
    if (!prefixes.length) return false;
    const m = String(zip || '').trim().match(/^(\d{3})\d{2}/);
    return !!(m && !prefixes.includes(m[1]));
}

function createSaveHandler(deps) {
    const { isHttpUrl, enqueueLIFO, wakeConductor, classifyBookingProcedural } = deps;

// Seed a stub dossier at Client creation from whatever we already know, so a new
// Client is never an empty shell that can't be matched (the factlet matcher reads the
// dossier) or enriched (enrichment-agent appends to it). If there is genuinely nothing
// to say, the client is a weak lead and stays dormant by design — but we never DISCARD
// content we had at creation time.
function buildStubDossier(patch) {
    const who = patch.name || patch.company || 'Unknown client';
    const facts = [];
    if (patch.company && patch.company !== who) facts.push(patch.company);
    if (patch.segment)     facts.push(`segment: ${patch.segment}`);
    if (patch.website)     facts.push(patch.website);
    if (patch.email)       facts.push(patch.email);
    if (patch.clientNotes) facts.push(patch.clientNotes);
    const today = new Date().toISOString().slice(0, 10);
    const src = patch.source ? ` Source: ${patch.source}.` : '';
    return `[PERMANENT] ${who}${facts.length ? ' — ' + facts.join('; ') : ''}.` +
        `\n[${today}] [background] Client created from initial discovery.${src}`;
}

async function pipelineSave(id, clientId, patch, sessionId, judge, factletId, callerScope = null) {
    // judge defaults to true for legacy callers. New Task-based workers MUST
    // pass judge:false and let the Planner schedule a JUDGE_AFFECTED Task.
    if (judge === undefined) judge = true;
    let existing = null;
    let isCreate = false;

    // Validate sessionId if provided — fail fast on a forged id rather than
    // accepting it silently. The model cannot invent a session_id; it must
    // come from a prior start_session call.
    if (sessionId) {
        const sess = await prisma.session.findUnique({ where: { id: sessionId } });
        if (!sess) {
            // Invalid session_id — ignore it, proceed without session logging
            sessionId = null;
        } else if (sess.status !== 'active') {
            // Session already closed — ignore it, proceed without session logging
            sessionId = null;
        }
    }

    // Log the attempt before any validation. report_session uses save_attempt
    // events to distinguish "agent never tried" from "agent tried, got rejected".
    await logSessionEvent(sessionId, 'save_attempt', {
        hasId: !!clientId,
        hasName: !!(patch && patch.name),
        hasCompany: !!(patch && patch.company),
        patchKeys: patch ? Object.keys(patch) : []
    });

    // Empty patches are HARD-REJECTED. A successful no-op gives the agent no
    // signal it's looping uselessly; we want a real error so the procedure
    // forces it to either fill the patch or skip save() entirely.
    if (!patch || Object.keys(patch).length === 0) {
        await logSessionEvent(sessionId, 'save_rejected_empty_patch', { hasId: !!clientId });
        return createErrorResponse(id, -32602,
            'Empty patch rejected. pipeline.save requires patch.name or patch.company. ' +
            'If the scrape yielded zero contacts, do NOT call save -- call pipeline.mark_source({url, clientsFound: 0}) and move on.'
        );
    }

    // HARD GATE: generic email. sales@, info@, contact@, etc. are never a valid
    // direct contact. The system refuses to save them. The agent must run
    // skills/client-finder.md to find the decision-maker's direct email first.
    // The save is rejected outright so the agent cannot "claim" the client with
    // a junk email and move on.
    if (patch.email && typeof patch.email === 'string' && patch.email.trim()) {
        if (!isValidEmailAddress(patch.email)) {
            await logSessionEvent(sessionId, 'save_rejected_invalid_email', { email: patch.email, name: patch.name, company: patch.company });
            return createErrorResponse(id, -32602,
                `Malformed or obfuscated email rejected: "${patch.email}". Do NOT save placeholders like "[email protected]". Find the real email address or omit the email field.`
            );
        }
    }
    if (patch.email && typeof patch.email === 'string' && patch.email.includes('@') && isGenericEmail(patch.email)) {
        await logSessionEvent(sessionId, 'save_rejected_generic_email', { email: patch.email, name: patch.name, company: patch.company });
        return createErrorResponse(id, -32602,
            `Generic email rejected: ${patch.email}. Generic inboxes (sales@, info@, contact@, etc.) are never a valid direct contact. ` +
            `Run skills/client-finder.md to find the decision-maker's direct email, then retry save. ` +
            `OR save without the email field to capture the client shell (company + source) for later enrichment.`
        );
    }

    // ANTI-HALLUCINATION (verify.js): when the worker cites the source factlet,
    // strip any structured field (email / phone / zip) that does NOT appear
    // verbatim in that factlet's text. The worker cannot fabricate contact data
    // to clear the hot-leed gate; only real, source-backed values are written.
    let predictedFrom = null;   // a reason factlet: bookings this save creates are PREDICTED
    if (factletId) {
        try {
            const f = await prisma.factlet.findUnique({ where: { id: factletId }, select: { content: true, source: true } });
            // REPEAT BUYERS (2026-12-10): a recontact reason predicts the client's next occasion
            // FROM THEIR OWN HISTORY (last year's date, venue, zip). Their past bookings are a
            // real source, so they join the verification text: a date or zip carried forward
            // from their book survives; an invented one still does not. Walker Advertising's
            // Dec 11 rebooking lost its date here because only the reason text was checked.
            let text = (f && f.content) || '';
            if (f && String(f.source || '').startsWith('reason:') && clientId) {
                predictedFrom = factletId;
                const past = await prisma.booking.findMany({
                    where: { clientId, startDate: { lt: new Date() } },
                    select: { title: true, startDate: true, location: true, zip: true }
                });
                text += '\n' + past.map(b => `${b.title || ''} ${b.startDate ? new Date(b.startDate).toISOString().slice(0, 10) : ''} ${b.location || ''} ${b.zip || ''}`).join('\n');
            }
            const { patch: filtered, dropped } = verify.filterVerifiedPatch(patch, text, { allowDateOnly: !!predictedFrom });
            if (dropped.length) await logSessionEvent(sessionId, 'save_dropped_unverified', { factletId, dropped });
            // ALWAYS take the filtered patch (2026-12-10): it is also where startDateParts become a
            // verified startDate. Taking it only when something was dropped threw every verified
            // date away whenever nothing failed.
            patch = filtered;
        } catch (_) { /* factlet gone -- fall through with patch unchanged */ }
    } else if (clientId && Array.isArray(patch.bookings) && patch.bookings.some(b => b && b.startDateParts)) {
        // MINE_REASON predicted recurring booking (no fake reason:* factlet needed):
        // verify predicted date/zip strictly against the client's own past booking history.
        try {
            predictedFrom = 'book_history';
            const past = await prisma.booking.findMany({
                where: { clientId, startDate: { lt: new Date() } },
                select: { title: true, startDate: true, location: true, zip: true }
            });
            const text = past.map(b => `${b.title || ''} ${b.startDate ? new Date(b.startDate).toISOString().slice(0, 10) : ''} ${b.location || ''} ${b.zip || ''}`).join('\n');
            const { patch: filtered, dropped } = verify.filterVerifiedPatch(patch, text, { allowDateOnly: true });
            if (dropped.length) await logSessionEvent(sessionId, 'save_dropped_unverified', { clientId, dropped });
            patch = filtered;
        } catch (_) {}
    }

    // Also reject the "all blank values" case.
    const hasUsableValue = Object.entries(patch).some(([_k, v]) => {
        if (v === null || v === undefined) return false;
        if (typeof v === 'string' && v.trim() === '') return false;
        return true;
    });
    if (!hasUsableValue) {
        await logSessionEvent(sessionId, 'save_rejected_blank_values', { patchKeys: Object.keys(patch) });
        return createErrorResponse(id, -32602,
            'Patch had keys but all values were null/empty. pipeline.save requires at least one non-empty field. Proceed to mark_source.'
        );
    }

    const badIdentityValues = ['name', 'company'].filter((field) => {
        const v = patch[field];
        if (typeof v !== 'string') return false;
        const s = v.trim().toLowerCase();
        return (
            /^<[^>]+>$/.test(s) ||
            ['unknown', 'n/a', 'na', 'none', 'null', 'undefined', 'company', 'name', 'vendor', 'business'].includes(s)
        );
    });
    if (badIdentityValues.length > 0) {
        await logSessionEvent(sessionId, 'save_rejected_placeholder_identity', {
            fields: badIdentityValues,
            attemptedPatch: patch
        });
        return createErrorResponse(id, -32602,
            `Patch has placeholder identity field(s): ${badIdentityValues.join(', ')}. ` +
            'Save a real person or company, or skip save and mark_source with a reason.'
        );
    }

    if (!clientId && !patch.name && !patch.company && patch.content && patch.source) {
        const sourceUrl = patch.sourceUrl || patch.url || (isHttpUrl(patch.source) ? patch.source : null);
        // No live re-fetch on save. Proof is captured ONCE when a worker first reads
        // the page (scrape path / resolve_dates) and trusted thereafter. The old
        // save-time verifyEvidenceUrl rejected RFP/PDF/aggregator pages and blocked
        // promotion (the leed-ready Catch-22). See DOCS/CLASSIFICATION.md.

        const factlet = await prisma.factlet.create({
            data: { content: patch.content, source: sourceUrl || patch.source }
        });
        await logSessionEvent(sessionId, 'save_success', {
            factletId: factlet.id,
            name: 'factlet',
            isCreate: true,
            score: null
        });
        return createSuccessResponse(id, JSON.stringify({
            saved: true,
            factletId: factlet.id,
            session_id: sessionId || null
        }, null, 2));
    }

    // Live-URL re-verification on save removed (the leed-ready Catch-22): proof is
    // captured once at fetch (scrape / resolve_dates) and trusted thereafter. See
    // DOCS/CLASSIFICATION.md. Non-network date normalization below stays.

    const dateFailures = await normalizeBookingDatesForSave(patch);
    if (dateFailures.length > 0) {
        await logSessionEvent(sessionId, 'save_failed', {
            error: 'bad_booking_date',
            name: patch.company || patch.name || null,
            source: patch.source || patch.sourceUrl || patch.url || null,
            failures: dateFailures
        });
        return createErrorResponse(id, -32602,
            'Booking date rejected before save. The LLM must provide raw source date text and let MCP resolve st/et. ' +
            JSON.stringify({ failures: dateFailures }, null, 2)
        );
    }

    if (clientId) {
        existing = await prisma.client.findUnique({ where: { id: clientId } });
        if (!existing) {
            await logSessionEvent(sessionId, 'save_failed', { id: clientId, error: 'client_not_found' });
            return createErrorResponse(id, -32602, `Client not found: ${clientId}`);
        }
        // HARD GATE: a Client at draftStatus="sent" has already received outreach.
        // Refuse to flip back to "ready" / "brewing" / null without explicit
        // patch.force=true. Prevents an ENRICH_CLIENT worker from resurrecting a
        // sent client and causing a duplicate email on the next outreach pass.
        // To intentionally re-engage, pass { force: true } in the same save.
        if (existing.draftStatus === 'sent'
            && patch.draftStatus !== undefined
            && patch.draftStatus !== 'sent'
            && patch.force !== true) {
            await logSessionEvent(sessionId, 'save_rejected_sent_resurrection', {
                clientId,
                attemptedDraftStatus: patch.draftStatus
            });
            return createErrorResponse(id, -32602,
                `Client ${clientId} is draftStatus="sent" (already emailed). ` +
                `Refusing to set draftStatus="${patch.draftStatus}" without patch.force=true. ` +
                `Pass { force: true } in the save call to deliberately re-engage.`
            );
        }
    } else {
        // No id = create new client. Requires patch.name OR patch.company.
        // Company-only records are allowed but will score low (contactGate=false)
        // until enrichment finds a real person name.
        if (!patch.name && !patch.company) {
            await logSessionEvent(sessionId, 'save_failed', { error: 'missing_name_and_company', attemptedPatch: patch });
            return createErrorResponse(id, -32602, 'save without id requires patch.name or patch.company to create a new client.');
        }
        if (!patch.name) patch.name = patch.company;
        // A NAME, not a post (2026-11-28): a LAST_30_DAYS save used a DJ's whole promo tweet
        // ("Holiday party season is coming up in Los Angeles! 🎧🎄\n\nCorporate events...") as
        // name AND company. A real person or business name has no line break, no emoji and
        // is short; anything else is post text and never becomes a client.
        {
            const bad = (v) => v && (/[\r\n]/.test(v) || String(v).length > 80
                || /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(v));
            if (bad(patch.name) || bad(patch.company)) {
                console.error(`[save] NOT A NAME — refused new client "${String(patch.name).replace(/\s+/g, ' ').slice(0, 60)}..." (post text, not a person or business)`);
                await logSessionEvent(sessionId, 'save_rejected_not_a_name', { name: String(patch.name).slice(0, 200) });
                return createSuccessResponse(id, JSON.stringify({ created: false,
                    note: 'Refused: name/company is post text, not a person or business name. Save the POSTER (their name or handle) as name, with the post text in content/notes.' }));
            }
        }

        // Server-side dedup: check EMAIL FIRST (case-insensitive, trimmed, preferring any row
        // already contacted so sentAt history is never lost on a new company alias), then exact
        // company name match. If a match is found, treat this as an update rather than creating
        // a duplicate Client row.
        if (patch.email && typeof patch.email === 'string' && patch.email.includes('@')) {
            const emailRows = await prisma.$queryRaw`
                SELECT id, name, company FROM "Client"
                WHERE LOWER(TRIM(email)) = LOWER(TRIM(${patch.email}))
                ORDER BY CASE WHEN sentAt IS NOT NULL THEN 0 ELSE 1 END, sentAt DESC
                LIMIT 1
            `;
            if (emailRows.length > 0) {
                const dup = emailRows[0];
                clientId = dup.id;
                existing = await prisma.client.findUnique({ where: { id: clientId } });
                await logSessionEvent(sessionId, 'dedup_hit', {
                    email: patch.email,
                    existingId: clientId,
                    existingName: dup.name
                });
            }
        }
        if (!clientId && patch.company) {
            const dupRows = await prisma.$queryRaw`
                SELECT id, name, company FROM "Client"
                WHERE LOWER(TRIM(company)) = LOWER(TRIM(${patch.company}))
                ORDER BY CASE WHEN sentAt IS NOT NULL THEN 0 ELSE 1 END, sentAt DESC
                LIMIT 1
            `;
            if (dupRows.length > 0) {
                const dup = dupRows[0];
                clientId = dup.id;
                existing = await prisma.client.findUnique({ where: { id: clientId } });
                await logSessionEvent(sessionId, 'dedup_hit', {
                    company: patch.company,
                    existingId: clientId,
                    existingName: dup.name
                });
                // isCreate stays false — fall through to the update path below
            }
        }

        if (!clientId) {
            isCreate = true;
            // BANNED-TERM GATE (create only): refuse the whole new client when its
            // identity (or any supplied booking's) matches a VALUE_PROP banned term.
            // SUCCESS response (not error) so a worker's folded completeTask still
            // fires and the task completes instead of stranding claimed.
            {
                const idText = [
                    patch.name, patch.company, patch.segment,
                    ...(Array.isArray(patch.bookings)
                        ? patch.bookings.map(b => `${b.title || ''} ${b.description || ''} ${b.location || ''}`)
                        : [])
                ].filter(Boolean).join(' ');
                const hit = bannedTermHit(idText);
                if (hit) {
                    console.error(`[save] BANNED TERM "${hit}" — refused new client "${patch.name || patch.company || '(unnamed)'}" (VALUE_PROP ### Banned Terms)`);
                    await logSessionEvent(sessionId, 'save_blocked_banned_term', {
                        name: patch.name, company: patch.company, term: hit
                    });
                    return createSuccessResponse(id, JSON.stringify({
                        saved: false, blocked: true, bannedTerm: hit,
                        note: `Refused: "${patch.name || patch.company}" matches VALUE_PROP banned term "${hit}". This category is permanently excluded. Do not retry, rename, or work around.`
                    }));
                }
                // COMPETITOR GATE (create only): refuse saving a SELLER of event
                // services (VALUE_PROP ### Competitor Trades). Identity fields only —
                // a booking title may legitimately mention a photo booth at an event
                // we want; the CLIENT being a photo-booth company is what disqualifies.
                const compHit = competitorHit([patch.name, patch.company, patch.segment]
                    .filter(Boolean).join(' '));
                if (compHit) {
                    console.error(`[save] COMPETITOR "${compHit}" — refused new client "${patch.name || patch.company || '(unnamed)'}" (sells event services; VALUE_PROP ### Competitor Trades)`);
                    await logSessionEvent(sessionId, 'save_blocked_competitor', {
                        name: patch.name, company: patch.company, trade: compHit
                    });
                    return createSuccessResponse(id, JSON.stringify({
                        saved: false, blocked: true, competitorTrade: compHit,
                        note: `Refused: "${patch.name || patch.company}" is a SELLER of event services ("${compHit}") — a competitor bidding for the same bookings we want, not a buyer. Skip it entirely: no client, no enrichment, no booking. If this is actually a planner/agency/venue that HIRES entertainment, save it with that role in the name or segment.`
                    }));
                }
                // SELF-EXCLUSION GATE (create only): refuse saving the seller's own
                // company/identity (VALUE_PROP ## THE PRODUCT) as a lead.
                const selfHit = selfIdentityHit([
                    patch.name, patch.company, patch.email, patch.website
                ].filter(Boolean).join(' '));
                if (selfHit) {
                    console.error(`[save] SELF-EXCLUSION "${selfHit}" — refused new client "${patch.name || patch.company || '(unnamed)'}" (matches the seller's own identity in VALUE_PROP ## THE PRODUCT)`);
                    await logSessionEvent(sessionId, 'save_blocked_self', {
                        name: patch.name, company: patch.company, token: selfHit
                    });
                    return createSuccessResponse(id, JSON.stringify({
                        saved: false, blocked: true, selfMatch: selfHit,
                        note: `Refused: "${patch.name || patch.company}" matches the seller's OWN identity ("${selfHit}" from VALUE_PROP ## THE PRODUCT). PRECRIME never saves its own operator as a lead. Do not retry or rename.`
                    }));
                }
                // SERVICE-AREA GATE (create only): when EVERY supplied booking has a
                // confidently out-of-area zip, the whole new client is out of the
                // service area — refuse it (same success-shaped response as banned
                // terms so a folded completeTask still fires). Mixed/unknown zips
                // fall through: in-area bookings keep their client, and zip-less
                // bookings are judged later by classify + the geo-aware LLM judge.
                if (Array.isArray(patch.bookings) && patch.bookings.length) {
                    const zips = patch.bookings.map(b => String((b && b.zip) || '').trim());
                    if (zips.every(z => outOfAreaZip(z)) && zips.some(z => z)) {
                        console.error(`[save] OUT OF AREA — refused new client "${patch.name || patch.company || '(unnamed)'}" (every booking zip [${zips.filter(Boolean).join(', ')}] is outside VALUE_PROP service area)`);
                        await logSessionEvent(sessionId, 'save_blocked_out_of_area', {
                            name: patch.name, company: patch.company, zips
                        });
                        return createSuccessResponse(id, JSON.stringify({
                            saved: false, blocked: true, outOfArea: true,
                            note: `Refused: every booking for "${patch.name || patch.company}" is outside the VALUE_PROP service area (zips: ${zips.filter(Boolean).join(', ')}). Out-of-area events are permanently excluded. Do not retry, rename, or work around.`
                        }));
                    }
                }
            }
            try {
                const created = await prisma.client.create({
                    data: {
                        name: patch.name,
                        email: patch.email || null,
                        phone: patch.phone || null,
                        company: patch.company || null,
                        website: patch.website || null,
                        segment: patch.segment || null,
                        clientNotes: patch.clientNotes || null,
                        source: patch.source || null,
                        // Born with content, never an empty shell: use a supplied dossier or
                        // a stub built from what we know. Survives the follow-up update below
                        // (which only touches dossier when patch.dossier/dossierAppend is set).
                        dossier: patch.dossier || buildStubDossier(patch)
                    }
                });
                clientId = created.id;
                existing = created;
                // HONEST CONTAINERS (#7, 2026-12-14): do NOT auto-mint fake "(seed) awaiting real event"
                // bookings on new clients. Clients without real events remain clean Client rows.
            } catch (err) {
                await logSessionEvent(sessionId, 'save_failed', { name: patch.name, error: err.message, attemptedPatch: patch });
                return createErrorResponse(id, -32602, `client.create failed: ${err.message}`);
            }
        }
    }

    // BOUNCE RECOVERY GUARD: refuse saving an email that already hard-bounced on this client.
    if (existing && patch.email && typeof patch.email === 'string' && patch.email.includes('@')) {
        const { bouncedEmailsInDossier } = require('./classification');
        const dead = new Set(bouncedEmailsInDossier(existing.dossier));
        const candidate = patch.email.trim().toLowerCase();
        if (dead.has(candidate)) {
            await logSessionEvent(sessionId, 'save_rejected_bounced_email', { clientId, email: patch.email });
            return createErrorResponse(id, -32602,
                `Bounced email rejected: ${patch.email} already hard-bounced for this client. Find a different contact or working domain.`
            );
        }
    }

    await prisma.$transaction(async (tx) => {
        // Build client update data
        const clientData = {};
        const clientFields = [
            'name', 'email', 'phone', 'company', 'website', 'clientNotes',
            'segment', 'draft', 'draftStatus', 'targetUrls'
        ];
        for (const field of clientFields) {
            if (patch[field] !== undefined) {
                clientData[field] = patch[field];
            }
        }
        // Rescue a previously deprecated client if a brand-new non-bounced email is supplied.
        if (existing && existing.draftStatus === 'bounced_dead' && patch.email && patch.draftStatus === undefined) {
            clientData.draftStatus = 'brewing';
        }

        // CLIENT CLASS (2026-08-14, build item #6): 'host' (default) | 'booker'.
        // A booker (agency / planner / venue coordinator) IS a client -- they pay,
        // they're the contact, the job site is arbitrary. Bookers get their own
        // outreach template family (DRAFT_PROMPT bookerRule). Anything else is
        // refused loudly -- the class drives template choice, so a junk value
        // would silently mis-pitch.
        if (patch.clientClass !== undefined) {
            if (patch.clientClass === 'host' || patch.clientClass === 'booker') {
                clientData.clientClass = patch.clientClass;
            } else {
                console.error(`[save] ignored clientClass='${patch.clientClass}' -- must be 'host' or 'booker'.`);
            }
        }
        // TYPE NORMALIZATION (2026-07-16): every clientField column is a String in
        // Prisma, but workers pass targetUrls as a real array ([{url,type,label}] --
        // the documented shape) and weak models occasionally pass objects for other
        // fields. Prisma then throws "Expected String ... provided (Object, ...)",
        // which rolls back the WHOLE save and orphans the worker (the folded
        // completeTask only fires on a successful save). Serialize instead of dying:
        // arrays/objects become their JSON string (exactly what targetUrls stores
        // anyway), other non-string primitives become String(v).
        for (const [k, v] of Object.entries(clientData)) {
            if (v === null || typeof v === 'string') continue;
            clientData[k] = (typeof v === 'object') ? JSON.stringify(v) : String(v);
        }
        // Procedural dash filter on the outreach draft (standing rule 2026-07-13): the
        // drafter skill's prose "no em/en dash" instruction is advisory only and the model
        // repeatedly ignored it. This is the DB-side backstop -- show-hot-leedz displays this
        // exact stored text for interactive review before it ever reaches gmail_send's own
        // filter, so it must already be clean here.
        if (clientData.draft !== undefined) {
            clientData.draft = stripBannedDashes(clientData.draft);
        }

        // dossierAppend: timestamp + append to existing dossier
        if (patch.dossierAppend) {
            const timestamp = new Date().toISOString().slice(0, 10);
            const existingDossier = existing.dossier || '';
            const separator = existingDossier ? '\n\n' : '';
            clientData.dossier = existingDossier + separator + `[${timestamp}] ${patch.dossierAppend}`;
        }

        // Direct dossier overwrite (use dossierAppend instead when possible)
        if (patch.dossier !== undefined && patch.dossierAppend === undefined) {
            clientData.dossier = patch.dossier;
        }

        if (patch.intelScore !== undefined) {
            clientData.intelScore = parseInt(patch.intelScore, 10);
        }

        if (patch.sentAt) {
            clientData.sentAt = new Date(patch.sentAt);
        }

        if (patch.warmthScore !== undefined) {
            clientData.warmthScore = parseFloat(patch.warmthScore);
        }

        clientData.lastEnriched = new Date();

        if (Object.keys(clientData).length > 0) {
            await tx.client.update({ where: { id: clientId }, data: clientData });
        }

        // THE DOWNGRADE: drafting/sending outreach IS acting on the leed. Mark the client's
        // live bookings acted-on with the SAME flag dismiss_booking uses (shared:true), so they
        // drop out of the hot presenter and never resurface. Without this a drafted leed stayed
        // status=hot/shared=false and was shown again every run (the "same leedz again" bug).
        // 'ready' (draft text saved, Gmail not yet confirmed) is NOT acting on it: a Gmail
        // failure used to drop an un-contacted client off the outreach list for good.
        // A confirmed Gmail draft goes through mark_sent, which does this same downgrade.
        if (patch.draftStatus === 'sent') {
            await tx.booking.updateMany({
                where: { clientId, shared: false, status: { notIn: ['booked'] } },   // never paid history
                data: actedOnData('drafted')
            });
        }

        // Create factlets only. Factlet is standalone in this architecture;
        // there is no join table. Client.dossier (timestamped prose) is the
        // durable per-client record; APPLY_FACTLET workers and JUDGE_AFFECTED
        // scoring read live Factlet rows directly via content/source overlap.
        if (Array.isArray(patch.factlets)) {
            for (const f of patch.factlets) {
                const factletSource = f.sourceUrl || f.url || f.source;
                if (!f.content || !factletSource) continue;
                await tx.factlet.create({
                    data: { content: f.content, source: factletSource }
                });
            }
        }

        // Upsert bookings
        if (Array.isArray(patch.bookings)) {
            for (const b of patch.bookings) {
                const bookingData = { clientId };
                const bookingFields = [
                    'title', 'description', 'notes', 'location', 'startTime', 'endTime',
                    'source', 'sourceUrl', 'trade', 'zip', 'sharedTo', 'leedId'
                ];
                for (const f of bookingFields) {
                    if (b[f] !== undefined) bookingData[f] = b[f];
                }

                // PREDICTED TIMING CHANNEL (2026-08-14, build item #8). Scott's spec:
                // "we want a PREDICTIVE system -- some of the fields are predicted...
                // with supporting evidence (factlets)." A worker may propose
                //   predicted: { startTime: "19:00", basis: "<one line of evidence>" }
                // HARD LINE: predictions may fill TIMING ONLY. Location and contact
                // are scraped or blank, NEVER synthesized (a prom may be at a banquet
                // hall, not the school) -- any other key is refused loudly. A
                // prediction never overwrites a scraped value (patch or DB). Each
                // accepted prediction leaves provenance: a [predicted:<field>] tag in
                // notes (the judge reads it as probability, not fact) + a
                // 'prediction:<field>' factlet carrying the basis.
                if (b.predicted && typeof b.predicted === 'object') {
                    const PREDICTABLE = new Set(['startTime', 'endTime']);
                    const basis = String(b.predicted.basis || '').trim();
                    // Existing row's values, so an update never clobbers scraped data.
                    const existingRow = b.id
                        ? await tx.booking.findUnique({ where: { id: b.id },
                            select: { startTime: true, endTime: true, title: true, notes: true } })
                        : null;
                    for (const [k, v] of Object.entries(b.predicted)) {
                        if (k === 'basis') continue;
                        if (!PREDICTABLE.has(k)) {
                            console.error(`[save] PREDICTION REFUSED "${k}" -- predictions fill timing`
                                + ` and likelihood ONLY; location and contact are scraped or blank, never synthesized.`);
                            continue;
                        }
                        const val = String(v || '').trim();
                        if (!val || !basis) {
                            if (val) console.error(`[save] PREDICTION REFUSED "${k}" -- no basis given; a prediction without evidence is a fabrication.`);
                            continue;
                        }
                        if (bookingData[k] !== undefined || (existingRow && existingRow[k])) continue;   // scraped wins
                        bookingData[k] = val;
                        const tag = `[predicted:${k}]`;
                        const baseNotes = bookingData.notes !== undefined
                            ? bookingData.notes : ((existingRow && existingRow.notes) || '');
                        if (!String(baseNotes || '').includes(tag)) {
                            bookingData.notes = `${baseNotes ? baseNotes + ' ' : ''}${tag}`;
                        }
                        await tx.factlet.create({ data: {
                            content: `PREDICTED ${k}=${val} for "${bookingData.title || (existingRow && existingRow.title) || '(untitled)'}": ${basis}`,
                            source: `prediction:${k}`
                        } });
                    }
                }

                // SINGLE-TRADE BUSINESS: a booking is an opportunity to sell OUR service, so its
                // trade is ALWAYS the VALUE_PROP trade (e.g. caricatures) -- never the vendor's own
                // business at the event. Container/drill workers kept writing the event-vendor trade
                // (dj / photo booth / photographer) into Booking.trade, producing wrong marketplace
                // listings. Force it. Fall back to the worker's value only if VALUE_PROP has no trade.
                if (VALUE_PROP && VALUE_PROP.trade) bookingData.trade = VALUE_PROP.trade;

                // Booking.status is owned by the server Judge. A worker save may only
                // DEMOTE a booking to 'cold' or 'brewing' (e.g. returning a shared or
                // skipped leed out of the hot queue). It may NEVER promote to 'hot' --
                // only computeBookingTargetScore / judgeAffected set 'hot'. Any other
                // worker-supplied status (hot, shared, junk) is ignored so a worker
                // cannot fabricate a hot lead. See DOCS/CLASSIFICATION.md.
                if (b.status !== undefined) {
                    if (b.status === 'cold' || b.status === 'brewing') {
                        bookingData.status = b.status;
                    } else {
                        console.error(`[save] ignored worker-supplied Booking.status='${b.status}'` +
                            ` (id=${b.id || 'new'}) -- workers may only demote to cold/brewing; the Judge owns 'hot'.`);
                    }
                }

                if (b.duration !== undefined)   bookingData.duration   = parseFloat(b.duration);
                if (b.hourlyRate !== undefined)  bookingData.hourlyRate  = parseFloat(b.hourlyRate);
                if (b.flatRate !== undefined)    bookingData.flatRate    = parseFloat(b.flatRate);
                if (b.totalAmount !== undefined) bookingData.totalAmount = parseFloat(b.totalAmount);
                if (b.leedPrice !== undefined)   bookingData.leedPrice   = parseInt(b.leedPrice, 10);
                if (b.startDate) bookingData.startDate = new Date(b.startDate);
                if (b.endDate)   bookingData.endDate   = new Date(b.endDate);
                if (b.shared !== undefined) bookingData.shared = !!b.shared;
                if (b.sharedAt !== undefined) bookingData.sharedAt = BigInt(b.sharedAt);

                if (b.id) {
                    // Update existing booking. Use updateMany, NOT update: a worker —
                    // especially a weak model — can pass a stale or hallucinated booking
                    // id, and update() THROWS "Record to update not found", which rolls
                    // back the ENTIRE save (dossier text, zip, date — every bit of
                    // enrichment in this same call is lost). updateMany skips a missing
                    // id (count 0) instead of throwing, so the rest of the save persists.
                    const { clientId: _cid, ...updateData } = bookingData;
                    const upd = await tx.booking.updateMany({ where: { id: b.id }, data: updateData });
                    if (upd.count === 0) {
                        console.error(`[save] booking id='${b.id}' not found — update skipped` +
                            ` (worker passed a stale/hallucinated id); rest of the patch still saved.`);
                    }
                } else {
                    if (!bookingData.title && !bookingData.startDate) {
                        console.error(`[save] skipped blank new booking (no title or startDate) for client ${clientId}`);
                        continue;
                    }
                    // BANNED-TERM GATE (new bookings): an existing (allowed) client can
                    // still be handed a banned-category event by a scrape/drill worker.
                    // Skip creating it; the rest of the save persists.
                    const bHit = bannedTermHit(`${bookingData.title || ''} ${bookingData.description || ''} ${bookingData.location || ''}`);
                    if (bHit) {
                        console.error(`[save] BANNED TERM "${bHit}" — skipped new booking "${bookingData.title || '(untitled)'}" (VALUE_PROP ### Banned Terms)`);
                        continue;
                    }
                    // SERVICE-AREA GATE (new bookings): skip events with a confidently
                    // out-of-area zip; the rest of the save persists.
                    if (outOfAreaZip(bookingData.zip)) {
                        console.error(`[save] OUT OF AREA — skipped new booking "${bookingData.title || '(untitled)'}" (zip ${bookingData.zip} outside VALUE_PROP service area)`);
                        continue;
                    }
                    // Booking dedup: an event is uniquely (title + start date) for a given
                    // client. The container drill kept re-adding the SAME event (e.g. "San
                    // Diego Comic-Con 2026") to the SAME exhibitor client -> 98 LEGO rows.
                    // Match is NORMALIZED (trim + lowercase + collapse spaces) and date-tolerant
                    // (same date, OR either side missing a date) so title-case/whitespace variants
                    // and undated re-adds still collapse -- the old exact title+date match let a
                    // flood of near-identical rows through (KCON/ADLM x N in the hot queue).
                    // Distinct companies are distinct clients, so this never blocks new exhibitors.
                    let dup = null;
                    if (bookingData.title || bookingData.startDate) {
                        // Strip ALL non-alphanumerics, not just collapse spaces: "TheFitExpo
                        // Anaheim 2026" and "The FitExpo Anaheim 2026" are the same event.
                        // Also consolidate same-client + same-calendar-day bookings (2026-12-16):
                        // "New Year's Eve Celebration" and "New Year's Eve Party at Zachari Dunes"
                        // on the same client on 2026-12-31 are one event — merge richer fields
                        // instead of minting duplicate rows.
                        const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
                        const dayOf = d => d ? new Date(d).toISOString().slice(0, 10) : null;
                        const wantT = norm(bookingData.title);
                        const wantD = bookingData.startDate ? +new Date(bookingData.startDate) : null;
                        const wantDay = dayOf(bookingData.startDate);
                        const siblings = await tx.booking.findMany({ where: { clientId } });
                        dup = siblings.find(s => {
                            if (wantT && norm(s.title) === wantT
                                && (wantD === null || !s.startDate || Math.abs(+new Date(s.startDate) - wantD) < 86400000)) {
                                return true;
                            }
                            if (wantDay && s.startDate && dayOf(s.startDate) === wantDay
                                && !/\(seed\)/i.test(String(s.title || ''))) {
                                return true;
                            }
                            return false;
                        }) || null;
                    }
                    if (dup) {
                        // Merge what the duplicate knew that the row lacks (zip, location, a real
                        // start time over the 12:00Z date-only placeholder, or a fuller title).
                        const fill = {};
                        for (const [k, v] of Object.entries(bookingData)) {
                            if (v == null || v === '' || k === 'id' || k === 'clientId' || k === 'title' || k === 'status') continue;
                            if (dup[k] == null || dup[k] === '') fill[k] = v;
                        }
                        if (bookingData.title && (!dup.title || String(bookingData.title).length > String(dup.title).length + 6)) {
                            fill.title = bookingData.title;
                        }
                        if (bookingData.startDate && dup.startDate
                            && new Date(dup.startDate).toISOString().endsWith('T12:00:00.000Z')
                            && +new Date(bookingData.startDate) !== +new Date(dup.startDate)) fill.startDate = bookingData.startDate;
                        if (Object.keys(fill).length) await tx.booking.update({ where: { id: dup.id }, data: fill });
                        console.error(`[save] booking dedup — "${(existing && (existing.company || existing.name)) || clientId}" already has "${dup.title || bookingData.title}" on that date; consolidated${Object.keys(fill).length ? ` (merged ${Object.keys(fill).join(', ')})` : ''}.`);
                    } else {
                        if (predictedFrom && !bookingData.source) bookingData.source = `predicted:${predictedFrom}`;
                        await tx.booking.create({ data: bookingData });
                    }
                }
            }
        }

        // Auto-mirror: any Booking just flipped to status="shared" via an email
        // path (email_share or email_user) also marks the parent Client as
        // outreach-sent so ENRICH_CLIENT and the drafter cannot re-queue it for
        // another email. Marketplace shares (sharedTo="leedz_api") do NOT trigger
        // this mirror -- a marketplace post is per-Booking and leaves the Client
        // free to receive direct outreach for other Bookings. Idempotent: skips
        // if Client.draftStatus is already "sent".
        const EMAIL_SHARE_PATHS = new Set(['email_share', 'email_user']);
        const emailShared = Array.isArray(patch.bookings) && patch.bookings.some(b =>
            b.status === 'shared' && EMAIL_SHARE_PATHS.has(b.sharedTo)
        );
        if (emailShared && existing && existing.draftStatus !== 'sent') {
            await tx.client.update({
                where: { id: clientId },
                data:  { draftStatus: 'sent', sentAt: new Date() }
            });
            await logSessionEvent(sessionId, 'client_auto_marked_sent', {
                clientId,
                reason: 'booking_status_shared_via_email_path'
            });
        }
    });

    // Collect affected booking ids for either Judge invocation or Task output.
    const touchedBookings = await prisma.booking.findMany({
        where: { clientId },
        select: { id: true }
    });
    const affectedBookingIds = touchedBookings.map(b => b.id);
    const affectedClientIds  = [clientId];

    let scoreResult = null;
    let judged      = null;

    if (judge) {
        // Legacy compatibility path: pipeline.save(judge:true) routes through
        // the same judgeAffected helper that the new JUDGE_AFFECTED Task uses.
        // No copied scoring block lives here.
        const intelOverride = (patch.intelScore !== undefined) ? parseInt(patch.intelScore, 10) : null;
        judged = await judgeAffected({
            clientIds:   affectedClientIds,
            bookingIds:  affectedBookingIds,
            reason:      'pipeline.save(legacy)',
            writeStatus: true,
            intelOverride
        });
        scoreResult = judged.clientScore || null;
    }

    await logSessionEvent(sessionId, 'save_success', {
        clientId,
        name: existing?.name || patch.name || null,
        isCreate,
        score: typeof scoreResult === 'number' ? scoreResult : (scoreResult?.total ?? null),
        judged: !!judge
    });

    // VERTICAL LIFO REFLEX (2026-12-15): when a non-drill worker saves a real dated future
    // booking (sourceUrl present, passes VALUE_PROP dates/geo/banned-term gates) that is
    // missing schema fields (e.g. client_email, client_name_not_person, zip, start_time),
    // immediately push a DRILL_DOWN onto the LIFO stack so the conductor freezes horizontal
    // work and goes vertical to complete the lead right away.
    const verticalDrillsQueued = [];
    if (callerScope !== 'DRILL_DOWN' && enqueueLIFO && classifyBookingProcedural) {
        try {
            const freshClient = await prisma.client.findUnique({ where: { id: clientId } });
            if (Array.isArray(patch.bookings) && patch.bookings.length > 0) {
                const liveWithProof = await prisma.booking.findMany({
                    where: {
                        clientId,
                        shared: false,
                        status: { in: ['cold', 'brewing'] },
                        startDate: { gt: new Date() },
                        sourceUrl: { not: null }
                    }
                });
                for (const b of liveWithProof) {
                    if (/^(seed:|predicted:|square:forward:)/.test(String(b.source || ''))) continue;
                    const proc = classifyBookingProcedural(b, freshClient);
                    if (!proc || proc.state !== 'brewing' || !Array.isArray(proc.missing) || !proc.missing.length) continue;
                    const alreadyOpen = await prisma.task.findFirst({
                        where: { type: 'DRILL_DOWN', targetType: 'Booking', targetId: b.id, status: { in: ['ready', 'claimed'] } },
                        select: { id: true }
                    });
                    if (alreadyOpen) continue;
                    const priorDone = await prisma.task.count({
                        where: { type: 'DRILL_DOWN', targetType: 'Booking', targetId: b.id, status: 'done' }
                    });
                    if (priorDone >= 5) continue;
                    const drillRow = await enqueueLIFO('DRILL_DOWN', {
                        sessionId: sessionId || null,
                        targetType: 'Booking',
                        targetId: b.id,
                        dedupTarget: true,
                        input: {
                            clientId,
                            missing: proc.missing,
                            startDate: b.startDate,
                            attempt: priorDone + 1,
                            reason: `auto_vertical_on_save:${callerScope || 'save'}`
                        }
                    });
                    verticalDrillsQueued.push({ taskId: drillRow.id, bookingId: b.id, missing: proc.missing });
                }
            } else if (freshClient && !freshClient.sentAt
                && !['sent', 'bounced_dead', 'dismissed'].includes(String(freshClient.draftStatus || ''))
                && !String(freshClient.source || '').startsWith('square:')) {
                // Client-only warm/booker save (e.g. wine bar, venue, country club with no 2027 event page yet):
                // auto-queue a LIFO DRILL_DOWN when missing a direct decision-maker email or person name.
                const { isValidEmailAddress, isGenericEmail, isOrgName, isDeptEmailAddress, firstNameFromEmail } = require('./classification');
                const em = String(freshClient.email || '').trim();
                const genericPrefixes = ((SCORING || {}).booking && SCORING.booking.genericEmailPrefixes) || [];
                const orgTokens = ((SCORING || {}).classification && SCORING.classification.orgNameTokens) || [];
                const needsEmail = !isValidEmailAddress(em) ? ['client_email']
                    : (isGenericEmail(em, genericPrefixes) ? ['client_email_generic'] : []);
                const nm = String(freshClient.name || '').trim();
                const needsPerson = (!nm || (!isDeptEmailAddress(em) && !firstNameFromEmail(em)
                    && (isOrgName(nm, orgTokens) || (freshClient.company && nm.toLowerCase() === String(freshClient.company).trim().toLowerCase()))))
                    ? ['client_name_not_person'] : [];
                const cMissing = [...needsPerson, ...needsEmail];
                if (cMissing.length) {
                    const alreadyOpenC = await prisma.task.findFirst({
                        where: { type: 'DRILL_DOWN', targetType: 'Client', targetId: clientId, status: { in: ['ready', 'claimed'] } },
                        select: { id: true }
                    });
                    const priorDoneC = await prisma.task.count({
                        where: { type: 'DRILL_DOWN', targetType: 'Client', targetId: clientId, status: 'done' }
                    });
                    if (!alreadyOpenC && priorDoneC < 4) {
                        const drillRow = await enqueueLIFO('DRILL_DOWN', {
                            sessionId: sessionId || null,
                            targetType: 'Client',
                            targetId: clientId,
                            dedupTarget: true,
                            input: {
                                clientId,
                                missing: cMissing,
                                attempt: priorDoneC + 1,
                                reason: `auto_vertical_client_on_save:${callerScope || 'save'}`
                            }
                        });
                        verticalDrillsQueued.push({ taskId: drillRow.id, clientId, missing: cMissing });
                    }
                }
            }
            if (verticalDrillsQueued.length && wakeConductor) wakeConductor();
        } catch (e) {
            console.error(`[save] auto-LIFO vertical drill check failed: ${e.message}`);
        }
    }

    return createSuccessResponse(id, JSON.stringify({
        saved: true,
        clientId,
        score: scoreResult,
        judged: !!judge,
        affectedClientIds,
        affectedBookingIds,
        ...(verticalDrillsQueued.length ? { verticalDrillsQueued } : {}),
        session_id: sessionId || null
    }, null, 2));
}

    return { pipelineSave };
}

// bannedTermHit/competitorHit reused by the source admission gate (sourceQueue.js) --
// same VALUE_PROP-driven rules at both choke points, one definition.
module.exports = { createSaveHandler, bannedTermHit, competitorHit };
