// DraftOutreachWorker.js -- in-process DRAFT_OUTREACH (2026-08-06).
//
// Replaces the spawned goose worker (outreach-drafter.md). Drafting is a fixed
// procedure with ONE LLM decision: load booking + client, fetch the mandatory
// VALUE_PROP Sample Email + signature, gate outreach-readiness, rewrite the
// sample for this lead, save { draft, draftStatus:'ready' }. The goose version
// burned two whole turns just fetching the template via get_config; here the
// template is inlined into the single completion.
//
// Skill rules preserved procedurally:
// - Template mandate: the draft IS the sample email rewritten; composing from
//   scratch is impossible (the prompt contains the sample and demands a rewrite).
// - Signature appended VERBATIM by code, not by the model.
// - HARD RULE no em/en dashes or double hyphens: procedural replace before save.
// - Gate: generic/missing email and already-contacted clients skip (skip is a
//   normal done, not a failure). Product-market fit is judged inside the same
//   single call (the model answers SKIP: <reason> instead of a draft).
// - Never sends: output is draftStatus:'ready' in the DB, nothing more.
'use strict';

const { prisma } = require('../db');
const { RUNTIME_CONFIG, VALUE_PROP } = require('../runtime');
// The seller's trade and first name, from VALUE_PROP (THE PRODUCT). Nothing here is per-user.
const TRADE_WORD = String((VALUE_PROP && VALUE_PROP.trade) || 'events').trim().toLowerCase();
const SELLER_FIRST = (String((VALUE_PROP && VALUE_PROP.seller) || '').trim().match(/^[A-Za-z][A-Za-z'-]+/) || [''])[0];
const { llmComplete, isGenericEmail } = require('../factlets');
const { fillPrompt } = require('../promptLoader');
const DRAFT_PROMPT = require('./DRAFT_PROMPT.json');   // prompt text: edit the JSON, not this file

// Create the Gmail DRAFT directly (2026-08-08): hot leedz = drafts in the
// user's Gmail Drafts folder, not rows in a DB. Same shared OAuth token the
// bounce sweep uses (mcp_gmail serves it on :7000/token). DRAFT ONLY -- this
// posts to /drafts, never /messages/send; the Gmail hard gate is untouched.
const TOKEN_URL = process.env.PRECRIME_GMAIL_TOKEN_URL || 'http://127.0.0.1:7000/token';
async function createGmailDraft(to, subject, bodyText) {
    const want = String((VALUE_PROP && VALUE_PROP.email) || '').trim().toLowerCase();
    let token = null;
    // ASK FOR THE SELLER'S ACCOUNT BY NAME (2026-11-30). The token server keeps one token per
    // Google account (two Chrome profiles each refresh theirs every 15 min). An older token
    // server without ?account= answers 404 "Not found": fall back to its single token.
    try {
        if (want) {
            const r = await fetch(`${TOKEN_URL}?account=${encodeURIComponent(want)}`, { signal: AbortSignal.timeout(3000) });
            const j = (await r.json().catch(() => ({}))) || {};
            if (r.ok) token = j.token || null;
            else if (j.error !== 'Not found') {
                return { ok: false, why: `no Gmail token for ${want}${j.accounts && j.accounts.length ? ` (token server holds ${j.accounts.join(', ')})` : ''}: in the Chrome profile signed in as ${want}, click Authorize Gmail in the Leedz extension, then draft these rows again` };
            }
        }
        if (!token) {
            const r = await fetch(TOKEN_URL, { signal: AbortSignal.timeout(3000) });
            if (r.ok) token = ((await r.json()) || {}).token || null;
        }
    } catch (_) {}
    const FIX = 'Gmail authorization expired or missing: click Authorize Gmail in the Leedz extension, then draft these rows again';
    if (!token) return { ok: false, why: FIX };
    // WRONG-ACCOUNT GATE (2026-11-22): drafts go only into the VALUE_PROP **Email:** account.
    // Still checked against Gmail itself, whatever the token server says.
    if (want) {
        let got = '';
        try {
            const p = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile',
                { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
            if (p.status === 401 || p.status === 403) return { ok: false, why: FIX };
            got = String(((await p.json()) || {}).emailAddress || '').toLowerCase();
        } catch (e) { return { ok: false, why: `gmail profile check failed: ${e.message}` }; }
        if (got !== want) return { ok: false, why: `Gmail is authorized as ${got || 'an unknown account'}, not ${want}: click Authorize Gmail in the Leedz extension, sign in as ${want}, then draft these rows again` };
    }
    // NO HIDDEN CHARACTERS (2026-12-10): strip every invisible Unicode format character
    // (zero-width spaces/joiners, BOM, bidi marks, tag characters, soft hyphen) and turn
    // non-breaking spaces into plain spaces, so the email is exactly the visible text.
    const clean = (t) => String(t).replace(/[\p{Cf}­]/gu, '').replace(/[   ]/g, ' ');
    const mime = [`To: ${to}`, `Subject: ${clean(subject)}`, 'Content-Type: text/plain; charset=utf-8', '', clean(bodyText).replace(/\r?\n/g, '\r\n')].join('\r\n');
    const raw = Buffer.from(mime, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    try {
        const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ message: { raw } }),
            signal: AbortSignal.timeout(10000)
        });
        if (!res.ok) return { ok: false, why: res.status === 401 || res.status === 403 ? FIX : `gmail api ${res.status}` };
        return { ok: true };
    } catch (e) {
        return { ok: false, why: e.message };
    }
}

// The model is told not to sign off and sometimes does anyway ("Looking forward to
// drawing for the team again,\nScott"), so with the code-appended signature the email
// was signed twice. Enforced here, not in the prompt: drop trailing closing lines --
// a short sign-off phrase ending in a comma, or the seller's first name on its own.
function stripSignoff(body, sig) {
    const first = String(sig || '').trim().split(/\s+/)[0] || '';
    const lines = String(body).replace(/\s+$/, '').split('\n');
    const isClose = (l) => {
        const t = l.trim();
        if (!t) return true;
        if (first && t.replace(/[,.!]$/, '').toLowerCase() === first.toLowerCase()) return true;
        return t.length <= 60 && /,$/.test(t) &&
            /^(best|thanks|thank you|cheers|warmly|sincerely|regards|all the best|looking forward|talk soon|hope to|see you)/i.test(t);
    };
    while (lines.length > 1 && isClose(lines[lines.length - 1])) lines.pop();
    return lines.join('\n');
}

function stripDashes(s) {
    // Em dash, en dash, and " -- " all become commas (mail path decodes UTF-8
    // dashes as mojibake; standing rule 2026-07-13).
    return String(s)
        .replace(/\s*(?:—|–)\s*/g, ', ')
        .replace(/\s+--\s+/g, ', ')
        .replace(/,\s*,/g, ',');
}

async function run(task, deps) {
    const bookingId = task.targetId || null;
    const out = (s, cid) => ({ clientIds: cid ? [cid] : [], bookingIds: bookingId ? [bookingId] : [], factletIds: [], sourceIds: [], summary: s, needsJudge: false });

    let booking = null;
    let client = null;
    if (bookingId) {
        booking = await prisma.booking.findUnique({ where: { id: bookingId }, include: { client: true } });
        if (!booking || !booking.client) {
            return { status: 'failed', error: 'booking_missing', output: out('booking or client missing'),
                     summary: `draft: booking ${bookingId} missing` };
        }
        client = booking.client;
    } else if (deps.clientId) {
        client = await prisma.client.findUnique({ where: { id: String(deps.clientId) } });
        if (!client) {
            return { status: 'failed', error: 'client_missing', output: out('client missing'),
                     summary: `draft: client ${deps.clientId} missing` };
        }
    } else if (deps.adhocClient && deps.adhocClient.email) {
        const em = String(deps.adhocClient.email).trim().toLowerCase();
        const found = await prisma.client.findFirst({ where: { email: { contains: em } } });
        if (found && String(found.email || '').trim().toLowerCase() === em) {
            client = found;
        } else {
            client = {
                id: null,
                name: String(deps.adhocClient.name || '').trim(),
                company: String(deps.adhocClient.company || '').trim(),
                email: String(deps.adhocClient.email || '').trim(),
                dossier: '',
                clientClass: 'host',
                sentAt: null,
                draftStatus: null
            };
        }
    } else {
        return { status: 'failed', error: 'target_missing', output: out('no bookingId, clientId, or email'),
                 summary: 'draft: no target provided' };
    }
    const clientId = client.id || null;
    const label = client.company || client.name || client.email || clientId;

    // Identity: the MANDATORY template + signature, pulled from the parsed
    // VALUE_PROP (same source get_config serves). Missing either = hard fail.
    const tpl = (VALUE_PROP && VALUE_PROP.sampleEmail) || '';
    const sig = (VALUE_PROP && VALUE_PROP.signature) || (RUNTIME_CONFIG && RUNTIME_CONFIG.signature) || '';
    if (!tpl) return { status: 'failed', error: 'MISSING_SAMPLE_EMAIL', output: out('no sample email in VALUE_PROP', clientId), summary: `draft "${label}": VALUE_PROP has no ### Sample Email` };
    if (!sig) return { status: 'failed', error: 'MISSING_SIGNATURE', output: out('no signature in VALUE_PROP', clientId), summary: `draft "${label}": VALUE_PROP has no signature` };

    // No address = nothing to draft to. Hard gate, always.
    if (!client.email) return { status: 'done', output: out('skip: no direct email', clientId), summary: `draft "${label}": skip, no direct email` };
    // The SELLER ORDERED THIS DRAFT (Scott, 2026-12-02): his order is the reason to write.
    // Generic inbox / already contacted / "no reason to write" only filter the workflow's
    // own automatic drafts; they never override the seller.
    const ordered = !!deps.userOrdered;
    if (!ordered && isGenericEmail(client.email)) return { status: 'done', output: out('skip: generic email', clientId), summary: `draft "${label}": skip, generic inbox ${client.email}` };
    // ONE EMAIL PER CLIENT PER CYCLE (Scott, 2026-12-11): "I DO NOT WANT TO BOMBARD CLIENTS WHO
    // DO NOT REPLY TO THEIR LAST EMAIL -- unless it was a year ago." Applies to EVERY draft,
    // ordered or automatic, before any LLM spend. Three checks: this row, any row with the same
    // address, and the seller's Gmail Sent folder (the record; it catches hand-written emails).
    // Gmail unreadable = no real draft (fail closed); a preview still runs.
    const recon = require('../gmailState').followUpConfig().recontactAfterDays;
    const addr = String(client.email).trim().toLowerCase();
    const force = !!deps.force;
    const said = (d, how) => `draft "${label}": NOT DRAFTED, ${client.email} was emailed ${d ? d.toISOString().slice(0, 10) : 'this cycle'} (${how}); no second email within ${recon} days (pass force=true to override)`;
    if (!force && require('../classification').contactedRecently(client, Date.now(), recon)) return { status: 'done', output: out('skip: already contacted', clientId), summary: said(client.sentAt, 'PRECRIME record') };
    if (!force) {
        const twin = (await prisma.client.findMany({ where: { ...(clientId ? { id: { not: clientId } } : {}), email: { not: null } }, select: { email: true, sentAt: true, draftStatus: true } }))
            .find(c => String(c.email).trim().toLowerCase() === addr && require('../classification').contactedRecently(c, Date.now(), recon));
        if (twin) return { status: 'done', output: out('skip: address already contacted', clientId), summary: said(twin.sentAt, 'another client row with this address') };
        try {
            const sent = await require('../gmailState').lastSentTo(client.email, recon);
            if (sent) {
                if (clientId && (!client.sentAt || client.sentAt < sent)) await prisma.client.update({ where: { id: clientId }, data: { sentAt: sent, draftStatus: 'sent' } });
                return { status: 'done', output: out('skip: Gmail shows a send', clientId), summary: said(sent, 'your Gmail Sent folder') };
            }
        } catch (e) {
            if (!deps.preview) return { status: 'failed', error: 'gmail_unreadable', output: out('gmail unreadable', clientId), summary: `draft "${label}": NOT DRAFTED, could not read Gmail Sent to check for an earlier email (${e.message}); authorize Gmail in the Leedz extension and retry` };
        }
    }

    const isoDate = booking && booking.startDate ? new Date(booking.startDate).toISOString().slice(0, 10) : '';
    // Anniversary re-book (Stage 1, 2026-08-09): a PAST booking means this is a
    // re-hire pitch -- reference the history, target this year's occasion.
    // TEMPLATE FAMILY IS CHOSEN FROM WHAT WE ACTUALLY KNOW (2026-10-22).
    //
    // A re-hire letter says "after drawing at your X" -- so there must BE an X. When
    // there isn't, the model does not decline, it invents: Karen Altman, whose entire
    // history is one $7.00 tip in 2023, got a letter about her baby shower and her
    // daughter "Esperanza" turning one. No baby shower. No Esperanza. Fabricated
    // memories aimed at a real customer's real inbox.
    //
    // A tip is still a GOOD lead -- they stood there and watched the work, and we have
    // their email. They just have no event of their own to reference yet. So they get
    // the SEASONAL pitch instead: what's coming up this time of year, no invented past.
    // Money decides which, because a tip is a transaction and a gig is a job. $26 is
    // one dollar over the tip ceiling in VALUE_PROP ## PRICING ("$1-25 -> tip",
    // mirrored by SquareSyncWorker BANDS).
    // The prior job is a DIFFERENT ROW than the one being drafted. A re-engagement
    // booking is forward-dated by design (SquareSyncWorker forwardDate()), so the old
    // test "this booking's date is in the past" was false for every re-engagement row
    // and sent even a $1,250 repeat customer down the seasonal path. Look up the real
    // past job and pitch THAT.
    const priorJobs = clientId ? await prisma.booking.findMany({
        // A 'booked' gig with no amount on record (calendar/Gmail imports: "Drop-in Circle
        // Meeting", "VIC Seniors Party") IS a gig he worked. Only tips are not.
        where: { clientId, startDate: { lt: new Date() }, OR: [{ totalAmount: { gt: 0 } }, { status: 'booked' }] },
        orderBy: { startDate: 'desc' },
        select: { title: true, startDate: true, totalAmount: true, location: true, status: true }
    }) : [];
    const isJob = (b) => !/\btip\b/i.test(b.title || '') &&
        (b.totalAmount == null || Number(b.totalAmount) === 0 ? b.status === 'booked' : Number(b.totalAmount) >= 26);
    const lifetime = priorJobs.reduce((n, b) => n + Number(b.totalAmount || 0), 0);
    const lastJob = priorJobs.find(isJob) || priorJobs[0] || null;
    const hasRealPriorJob = !!lastJob && isJob(lastJob);
    const isRehire = hasRealPriorJob;
    // Salutation is CODE (2026-11-20): "Hi tduke," / "Dear A," came from junk names.
    const nm = String(client.name || '').trim();
    // An org name is not a person: "Dear City," / "Dear UVSA," -> fall back to shared firstNameFromEmail, else "Hello,".
    const { isOrgName: isOrgWord, firstNameFromEmail } = require('../classification');
    const orgTokens = ((require('../runtime').SCORING || {}).classification || {}).orgNameTokens || [];
    const isOrgName = /[@\d?!:]/.test(nm) || /^the\s/i.test(nm) || nm.split(/\s+/).length > 3 ||
        isOrgWord(nm, orgTokens) ||
        (client.company && nm.toLowerCase() === String(client.company).trim().toLowerCase());
    const emailFirst = firstNameFromEmail(client.email);
    const first = isOrgName ? emailFirst : (nm.split(/\s+/)[0] || emailFirst);
    const salutation = first.length >= 2 ? `Dear ${first.charAt(0).toUpperCase()}${first.slice(1).toLowerCase()},` : 'Hello,';
    // THE WHOLE EMAIL IS WRITTEN FOR THIS PERSON (Scott, 2026-12-10). The 2026-11-20 fixed
    // template (model wrote paragraph 1, code pasted the Sample Email's other paragraphs) made
    // every email the same email. Now the model writes the whole body from THIS client's history
    // and the trigger; the seller's Sample Email and Event Email are samples of his voice, not
    // text to reuse. What stays CODE: salutation, signature, dates said like a person, price,
    // and the fact check below (every name and year must come from FACTS or the service).
    // WHEN, SAID LIKE A PERSON, BY CODE: "last December" only for last year.
    const whenSaid = (date) => {
        const d = new Date(date), months = (Date.now() - d.getTime()) / (30.44 * 86400000);
        const yrs = new Date().getFullYear() - d.getUTCFullYear();
        const mon = d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        return months < 1 ? 'a few weeks ago' : yrs <= 0 ? `this ${mon}` : yrs === 1 ? `last ${mon}`
             : yrs <= 3 ? 'a couple years ago' : 'a few years ago';
    };
    // Payment-record titles ("$200 visit", "Re-engagement: X (tip)") are not event names:
    // say the trade instead. Trade comes from VALUE_PROP, never a hardcoded word.
    const whatSaid = (t) => /commission/i.test(t) ? `a commissioned ${TRADE_WORD.replace(/s$/, "")} piece`
        : /\$|visit|square|re-engagement|\bgig\b|\btip\b/i.test(t) || t.toLowerCase().includes(TRADE_WORD) ? TRADE_WORD : t;
    // THEIR HISTORY with the seller, newest first: what, when, and whether they hired him or
    // met him as a guest (a tip). The anniversary of each is a trigger the model may use.
    const history = priorJobs.slice(0, 5).filter(b => b.startDate).map(b => {
        const place = b.location && !/\d/.test(b.location) ? b.location : null;
        const monthsAgo = Math.round((Date.now() - new Date(b.startDate).getTime()) / (30.44 * 86400000));
        return { what: whatSaid(String(b.title || '')), when: whenSaid(b.startDate), monthsAgo,
                 they: isJob(b) ? 'hired the seller' : 'met the seller as a guest at someone else\'s event (never mention a tip or money)',
                 ...(place ? { venueWhereItHappened: place } : {}) };
    });
    // Company: the record's, else the email's own domain ("cwatts@snapchat.com" -> snapchat).
    const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|icloud|me|mac|aol|comcast|att|sbcglobal|verizon|cox|charter|earthlink|bellsouth|frontier|roadrunner|protonmail|proton|gmx|mail|zoho)$/i;
    const domLabel = (String(client.email || '').split('@')[1] || '').split('.')[0] || '';
    const company = client.company || (domLabel && !FREE_MAIL.test(domLabel)
        ? domLabel.charAt(0).toUpperCase() + domLabel.slice(1) : null);   // "amwins" -> "Amwins"
    const companyIsFromEmail = !client.company && !!company;
    let instr = '';
    try { instr = String(JSON.parse(task.input || '{}').instructions || '').trim(); } catch (_) {}
    const isPrediction = !!(booking && (/^\s*PREDICTED\b/i.test(booking.description || '') || /^square:forward/.test(booking.source || '')));
    // PRICE IS CODE, NOT LLM: re-hire = what they paid last time; else the standard rate.
    const stdRate = ((String((VALUE_PROP && VALUE_PROP.rate) || '').match(/\$\d[\d,]*(\/hr)?/) || [])[0]) || '';
    const paidBefore = isRehire && lastJob ? Number(lastJob.totalAmount || 0) : 0;
    const priceToQuote = paidBefore > 0 ? `same as last time, $${paidBefore}` : stdRate;
    // The occasions the seller is working right now: VALUE_PROP '## TARGET DATES' Occasions.
    // The model picks the one that fits this person (2026-12-09; replaced a fixed month table).
    const upcomingOccasions = (VALUE_PROP && VALUE_PROP.targetOccasions) || [];
    const isBooker = client.clientClass === 'booker';
    // A REAL dated upcoming event (not a re-engagement placeholder, not a prediction) is the
    // pitch itself: "Star Wars Celebration in April", not "is a spring party on the calendar".
    const upcomingEvent = (booking && !isRehire && !isPrediction && booking.startDate && new Date(booking.startDate) > new Date() &&
        !/^\s*re-?engagement\b/i.test(booking.title || '') && booking.title)
        ? { name: String(booking.title).trim(), month: new Date(booking.startDate).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }),
            date: new Date(booking.startDate).toLocaleString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }) }
        : null;
    // What the hunt learned about that event (description; never the notes, which carry URLs).
    if (upcomingEvent && booking && booking.description && !isPrediction) upcomingEvent.about = String(booking.description).slice(0, 400);
    // TIPPERS ARE LEADS (Scott, 2026-11-27): a tipper met the seller as a guest at someone else's
    // party. The email must say so, obliquely: "It's been a year since we partied together", then
    // invite them to book for their own party. The old "seasonal" letter said nothing about who
    // they are or why they were written to. When is CODE, from the date of that meeting.
    let metWhen = null;
    if (!isRehire && !upcomingEvent && lastJob && lastJob.startDate) {
        const months = (Date.now() - new Date(lastJob.startDate).getTime()) / (30.44 * 86400000);
        metWhen = months < 10 ? 'a few months' : months < 18 ? 'a year' : months < 30 ? 'a couple of years' : 'a few years';
    }
    // No past meeting, no hire, no event of their own: nothing true to say. Not drafted.
    if (!ordered && !isRehire && !upcomingEvent && !metWhen && !isBooker) {
        return { status: 'done', output: out('not drafted: no reason to write (never met, never hired, no upcoming event)', clientId),
                 summary: `draft "${label}": not drafted -- no reason to write: never met, never hired, no upcoming event` };
    }
    const facts = {
        ...(upcomingEvent ? { upcomingEvent } : {}),
        ...(metWhen ? { metAtSomeoneElsesParty: { when: metWhen } } : {}),
        contactFirstName: first || null,
        company,
        ...(companyIsFromEmail ? { companyNote: 'taken from their email domain: write it as the name a person says ("Snapchat"), never a domain ("vic-la.org"); if it does not read as a name, leave it out' } : {}),
        history,
        ...(client.dossier ? { whatWeKnowAboutThem: String(client.dossier).slice(-1200) } : {}),
        upcomingOccasions,
        thisYearIsAGuess: isPrediction,
        ...(instr ? { priceToQuote } : {})
    };
    const kindLine = [isRehire ? fillPrompt(DRAFT_PROMPT.rehireRule, { trade: TRADE_WORD })
                    : upcomingEvent ? fillPrompt(DRAFT_PROMPT.eventRule, { trade: TRADE_WORD })
                    : metWhen ? fillPrompt(DRAFT_PROMPT.tipperRule, { trade: TRADE_WORD, metWhen })
                    : '',
                      isBooker ? DRAFT_PROMPT.bookerRule : ''].filter(Boolean).join('\n');
    // The seller's service, in his own words, from VALUE_PROP.
    const service = [VALUE_PROP && VALUE_PROP.pitch, ...((VALUE_PROP && VALUE_PROP.whyUs) || [])].filter(Boolean).join('\n');
    const prompt = fillPrompt(DRAFT_PROMPT.lines, {
        trade: TRADE_WORD,
        today: new Date().toISOString().slice(0, 10),
        service,
        sample: tpl,
        eventSample: (VALUE_PROP && VALUE_PROP.eventEmail) || '(none)',
        styleRules: (VALUE_PROP && VALUE_PROP.styleRules) || '(none)',
        facts: JSON.stringify(facts), kindLine,
        userInstructions: instr || 'none',
        skipRule: ordered ? DRAFT_PROMPT.orderedRule : DRAFT_PROMPT.skipRule
    });

    // CODE GATE on the model's subject + body. One rewrite; still broken = NOT DRAFTED.
    const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const factText = squash(JSON.stringify({ ...facts, companyNote: undefined }) + ' ' + instr + ' ' + (VALUE_PROP && VALUE_PROP.trade || '') + ' ' + service);
    const OK_CAPS = new Set((`i dear ${TRADE_WORD} ${TRADE_WORD.replace(/s$/, '')} party parties holiday holidays event events season year years ` +
        'celebration team staff office birthday wedding another your this the for and with when new eve christmas hanukkah chanukah ' +
        'thanksgiving friendsgiving halloween easter passover valentine valentines purim mardi gras posadas las navidad kwanzaa ' +
        'january february march april may june july august september october november december ' +
        'monday tuesday wednesday thursday friday saturday sunday live').split(' '));
    const instrLow = instr.toLowerCase();
    const breaks = (t) => {
        const v = [];
        const s = String(t);
        const body = s.replace(/^SUBJECT:.*$/im, '');
        const bad = s.match(/\bI'd (be delighted|love|be happy)\b|\bI would love\b|\bI want\b|\bI'll\b|\bpencil\b/gi);
        if (new RegExp(`\\b${TRADE_WORD}\\s+would love\\b`, 'i').test(s)) v.push(`seller-centered phrase: ${TRADE_WORD} would love`);
        if (bad) v.push(`seller-centered phrases: ${[...new Set(bad)].join(', ')}`);
        // Scott 2026-11-30: never ask a question whose answer can be "no" — UNLESS the seller's own instructions include a question.
        if (s.includes('?') && !(ordered && instr.includes('?'))) v.push(`asks a question (it invites "no"): state a proposal, like "Let's make live ${TRADE_WORD} part of the event."`);
        const push = s.match(/fill(s|ing)? (up )?(fast|quick(ly)?)|book(s|ing)? (up|solid|fast|quick(ly)?)|lock (it |in )|\bsoon\b|act (now|fast)/gi);
        if (push) v.push(`pressure language: ${[...new Set(push)].join(', ')}`);
        const words = body.split(/\s+/).filter(Boolean).length;
        const maxWords = (ordered && instr) ? 160 : 110;
        if (words > maxWords) v.push(`too long: ${words} words (keep it under ${maxWords}: brief and punchy)`);
        const dom = s.match(/\b[\w-]+\.(com|org|net|edu|co|us|gov)\b/gi);
        if (dom) v.push(`web domain in the email: ${dom.join(', ')} (say the name, or leave it out)`);
        // Never hired (tipped / drawn at someone else's event): "again"/"another" invents a past job (unless seller instructions say so).
        if (!isRehire && !(ordered && /\b(again|another)\b/i.test(instr))) { const ag = body.match(/\b(again|another)\b/gi); if (ag) v.push(`they never hired the seller: remove "${[...new Set(ag)].join('", "')}"`); }
        if (SELLER_FIRST && new RegExp(`\\b${SELLER_FIRST}\\b`).test(body)) v.push('refers to the seller by name: the seller is writing, so say "I" or "we", never his name');
        for (const f of ((VALUE_PROP && VALUE_PROP.forbiddenPhrases) || [])) {
            const fl = String(f || '').toLowerCase();
            if (fl && s.toLowerCase().includes(fl) && !(ordered && instrLow.includes(fl))) v.push(`forbidden phrase "${f}"`);
        }
        const allowed = String(priceToQuote) + ' ' + instr;
        const wrong = (s.match(/\$\s?\d[\d,]*/g) || []).filter(d => !allowed.includes(d.replace(/\s/g, '')));
        if (wrong.length) v.push(`price not allowed: ${wrong.join(', ')}`);
        // INVENTED FACTS: every year and every capitalized name must come from FACTS.
        const yrs = (s.match(/\b(19|20)\d{2}\b/g) || []).filter(y => !factText.includes(y));
        if (yrs.length) v.push(`year not in FACTS: ${yrs.join(', ')} (use history.when)`);
        const invented = [];
        for (const line of s.split('\n')) {
            const txt = line.replace(/^SUBJECT:\s*/i, '');
            txt.split(/(?<=[.!?])\s+/).forEach(sent => {
                const toks = sent.match(/\b[A-Z][A-Za-z'’&]*/g) || [];
                toks.forEach((tok, i) => {
                    if (i === 0 && sent.trim().startsWith(tok)) return;          // sentence start
                    const w = tok.replace(/['’]s$/i, '');
                    if (OK_CAPS.has(w.toLowerCase()) || factText.includes(squash(w))) return;
                    invented.push(tok);
                });
            });
        }
        if (invented.length) v.push(`names not in FACTS: ${[...new Set(invented)].join(', ')} (remove them)`);
        return v;
    };
    let raw = await llmComplete(prompt, RUNTIME_CONFIG, 700, 'draft');
    const v1 = raw ? breaks(raw) : [];
    if (v1.length) {
        const fixed = await llmComplete(`${prompt}\n\nYOUR ANSWER BELOW BROKE THESE RULES: ${v1.join('; ')}. Rewrite it fixing every one, same output format.\n\n${raw}`, RUNTIME_CONFIG, 700, 'draft');
        if (fixed) raw = fixed;
    }
    if (raw === null) {
        return { status: 'failed', error: 'llm_unavailable', output: out('LLM did not answer', clientId),
                 summary: `draft "${label}": the LLM did not answer -- will retry later` };
    }
    const v2 = breaks(raw);
    if (v2.length && !/^\s*skip\s*:/im.test(raw) && !ordered) {
        return { status: 'done', output: out(`not drafted: ${v2.join('; ')}`, clientId),
                 summary: `draft "${label}": rejected by the fact check (${v2.join('; ')})` };
    }
    const subjM = raw.trim().match(/^SUBJECT:\s*(.+)\r?\n/i);
    const subjRaw = stripDashes(subjM ? subjM[1].trim().replace(/^["']|["']$/g, '') : `${TRADE_WORD} for this year's party`);
    const subject = subjRaw.charAt(0).toUpperCase() + subjRaw.slice(1);
    let text = subjM ? raw.trim().slice(subjM[0].length).trim() : raw.trim();
    const REFUSAL_RE = /^(?:skip|blocked|refused|unable|cannot|error)\s*[:\-—]/i;
    const rawFirstLine = raw.trim().replace(/^[\*#>\s]+/, '');
    if (REFUSAL_RE.test(text) || REFUSAL_RE.test(rawFirstLine)) {
        return { status: 'done', output: out(text.slice(0, 160), clientId),
                 summary: `draft "${label}": NOT DRAFTED (${rawFirstLine.slice(0, 140)}) — nothing put in Gmail, client NOT marked contacted` };
    }
    // Paragraphs kept, lines inside a paragraph joined; greeting and sign-off dropped (code owns both).
    const bodyText = stripSignoff(stripDashes(text), sig)
        .replace(/^\s*(dear|hi|hello|hey)\b[^\n]*\n+/i, '')
        .split(/\n\s*\n/).map(p => p.split('\n').map(l => l.trim()).filter(Boolean).join(' ')).filter(Boolean).join('\n\n');
    if (bodyText.length < 80) {
        return { status: 'failed', error: 'llm_thin_output', output: out('draft too short', clientId),
                 summary: `draft "${label}": LLM returned ${bodyText.length} chars -- will retry later` };
    }
    // Two blank lines before the signature (Scott's rule): it must never jam against the text.
    const draft = `${salutation}\n\n${bodyText}\n\n\n${sig}`;
    // Sample request: the SAME draft that would go to Gmail Drafts, returned instead of saved.
    if (deps.preview) {
        return { status: 'done', output: out('preview', clientId), summary: `draft "${label}": preview`,
                 preview: { to: client.email, subject, body: draft } };
    }
    if (clientId && deps.pipelineSave) {
        const resp = await deps.pipelineSave('inproc-draft', clientId,
            { draft, draftStatus: 'ready' }, task.sessionId || null, false);
        let body = {};
        try { body = JSON.parse(resp.result.content[0].text); } catch (_) {}
        if (body.blocked && !ordered) {
            return { status: 'done', output: out(`save blocked (${body.blockedReason || 'gate'})`, clientId),
                     summary: `draft "${label}": save blocked by gate` };
        }
    }

    // Put the draft in the user's Gmail Drafts folder and mark the client
    // contacted RIGHT NOW (drafting IS contacting -- same rule as mcp_gmail's
    // synchronous mark_sent). On Gmail failure the DB draft survives and the
    // summary says loudly what to do.
    const g = await createGmailDraft(client.email, subject, draft);
    if (g.ok && deps.pipelineMarkSent) {
        await deps.pipelineMarkSent('inproc-draft', clientId ? { clientId } : { email: client.email });
    }
    const note = g.ok
        ? 'draft is in the Gmail Drafts folder; client marked CONTACTED'
        : `WARNING: Gmail draft FAILED (${g.why}) -- the draft text is saved on the client record; fix Gmail and re-run, client NOT marked contacted`;
    return { status: 'done', output: out(`drafted outreach (${draft.length} chars); ${note}`, clientId),
             summary: `draft "${label}": ${note}`, preview: { to: client.email, subject, body: draft } };
}

module.exports = { run };
