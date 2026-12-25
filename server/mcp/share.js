// ============================================================================
// share.js -- the marketplace SHARE_BOOKING path (Phase 5).
//
// share_booking is the ONLY sanctioned way to push a Booking to the Leedz
// marketplace. The LLM is not allowed to supply st/et epochs. The MCP loads the
// Booking, rescores via the Judge, demands status==hot + a confirmed trade +
// contactGate + zip, writes the listing text (the leed composer), sends the Booking's ALREADY-VERIFIED local
// clock time the way the Leedz stores it (3 PM -> 15:00 UTC, shown as 3 PM),
// then either returns the payload (mode:"draft") or posts it (mode:"post").
//
// Extracted from mcp_server.js. Pulls prisma/responses/runtime/dates itself;
// two server-local deps are injected:
//   - judgeAffected         the in-process Judge (still in mcp_server / factlets.js)
//   - getValidObjectives()  thunk returning the VALID_OBJECTIVES Set (a const
//                           defined later in mcp_server than the wire-up point,
//                           so read lazily to avoid a module-load TDZ)
//
// Usage:
//   const { pipelineShareBooking } = require('./share').createShareHandlers({
//     judgeAffected, getValidObjectives: () => VALID_OBJECTIVES,
//   });
// ============================================================================

const { prisma } = require('./db');
const { createErrorResponse, createSuccessResponse } = require('./responses');
const { RUNTIME_CONFIG, VALUE_PROP, PRECRIME_MODE } = require('./runtime');
const { zipToTimezone, wallClockInZoneToEpoch, leedzWallClockEpoch } = require('./dates');
const { llmComplete } = require('./factlets');
const { fillPrompt } = require('./promptLoader');
const { stripBannedDashes } = require('./textSanitize');
const LEED_PROMPT = require('./LEED_PROMPT.json');   // prompt text: edit the JSON, not this file

// Countries the Leedz accepts in place of a US zip. VALUE_PROP.md **Country:** picks one; without
// it this is a US deployment and a zip is required. See FRONT_3/DOCS/COUNTRY_CODES.md.
const COUNTRIES = { ISRAEL: { tz: 'Asia/Jerusalem', dial: '972' } };

const LEEDZ_API_URL = 'https://jjz8op6uy4.execute-api.us-west-2.amazonaws.com/Leedz_Stage_1';
// The same shared Gmail token the bounce sweep and the draft worker use.
const TOKEN_URL = process.env.PRECRIME_GMAIL_TOKEN_URL || 'http://127.0.0.1:7000/token';

// Sign in to the Leedz as the seller. Google proves the address and the Leedz issues the
// token, so no signing key lives in PRECRIME. Never log either token.
let _leedzSession = null;
async function getLeedzSession(email) {
    if (_leedzSession && _leedzSession.expires * 1000 > Date.now()) return _leedzSession.token;
    let google = null;
    try {
        const r = await fetch(`${TOKEN_URL}?account=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(3000) });
        if (r.ok) google = ((await r.json()) || {}).token || null;
    } catch (_) {}
    if (!google) throw new Error(`not signed in to the Leedz: in the Chrome profile signed in as ${email}, click Authorize Gmail in the Leedz extension, then share again`);
    const res = await fetch(`${LEEDZ_API_URL}/getToken?email=${encodeURIComponent(email)}`,
        { headers: { 'x-google-token': google }, signal: AbortSignal.timeout(15000) });
    const body = (await res.json().catch(() => null)) || {};
    if (!res.ok || !body.token) throw new Error(`Leedz sign-in refused for ${email}: ${body.error || `HTTP ${res.status}`}`);
    _leedzSession = { token: body.token, expires: body.expires };
    return body.token;
}

// The event's local clock time as a Leedz epoch. startTime is what the source said. The stored
// date is either that same clock time, a date-only placeholder (00:00 or 12:00), or a true UTC
// instant from an older save. Return the one day that fits; null when they conflict -- never guess.
function eventWallClock(dateValue, timeText, tz) {
    const clock = normalizeShareTime(timeText);
    if (!dateValue || !clock) return null;
    const [hour, minute] = clock.split(':').map(Number);
    if (hour > 23 || minute > 59) return null;
    const d = new Date(dateValue);
    const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, day = d.getUTCDate();
    const stored = d.toISOString().slice(11, 16);
    if (stored === clock) return leedzWallClockEpoch(y, mo, day, hour, minute);
    const days = [-1, 0, 1].filter(n => wallClockInZoneToEpoch(y, mo, day + n, hour, minute, tz) === d.getTime());
    if ((stored === '00:00' || stored === '12:00') && !days.includes(0)) days.push(0);
    return days.length === 1 ? leedzWallClockEpoch(y, mo, day + days[0], hour, minute) : null;
}

// End time, or 0 (optional on the Leedz) when it is unknown or left over from a noon default.
function eventEnd(booking, st) {
    const clock = normalizeShareTime(booking.endTime);
    if (!clock) return 0;
    const end = booking.endDate ? new Date(booking.endDate) : null;
    if (end && end.toISOString().slice(11, 16) === clock && end.getTime() > st) return end.getTime();
    const [hour, minute] = clock.split(':').map(Number);
    let et = new Date(st).setUTCHours(hour, minute, 0, 0);
    if (et <= st) et += 86400000;                       // past midnight
    return et - st <= 12 * 3600000 ? et : 0;
}

const SHARE_DRAFT_LIMITS = { titleDraft: 120, dtDraft: 1000, rqDraft: 1000 };

function normalizeShareTime(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const m = raw.match(/\b(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\b/i);
    if (!m) return null;
    let hour = parseInt(m[1], 10);
    const minute = m[2] ? parseInt(m[2], 10) : 0;
    const ampm = m[3] ? m[3].toUpperCase() : null;
    if (ampm === 'PM' && hour < 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function validateShareDraftField(name, value, booking) {
    if (value === undefined || value === null || value === '') return { ok: true, value: null };
    if (typeof value !== 'string') return { ok: false, reason: `${name}:must_be_string` };

    const text = value.trim().replace(/\s+/g, ' ');
    if (!text) return { ok: true, value: null };
    if (text.length > SHARE_DRAFT_LIMITS[name]) return { ok: false, reason: `${name}:too_long` };

    if (name === 'titleDraft' && /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)) return { ok: false, reason: `${name}:contains_email` };
    if (name === 'titleDraft' && /(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/.test(text)) return { ok: false, reason: `${name}:contains_phone` };
    if (/\b\d{10,13}\b/.test(text)) return { ok: false, reason: `${name}:contains_epoch_like_number` };
    if (/\b(cn|em|ph|st|et|zp|lc|tn|pr|sh)\s*[:=]/i.test(text)) return { ok: false, reason: `${name}:looks_like_payload_field` };

    const years = new Set([booking.startDate, booking.endDate]
        .filter(Boolean)
        .map(d => new Date(d).getUTCFullYear()));
    const yearHits = text.match(/\b(?:19|20)\d{2}\b/g) || [];
    for (const y of yearHits) {
        if (!years.has(parseInt(y, 10))) return { ok: false, reason: `${name}:unsupported_year_${y}` };
    }

    const monthNames = [
        ['january', 'jan'], ['february', 'feb'], ['march', 'mar'], ['april', 'apr'],
        ['may'], ['june', 'jun'], ['july', 'jul'], ['august', 'aug'],
        ['september', 'sep', 'sept'], ['october', 'oct'], ['november', 'nov'], ['december', 'dec']
    ];
    const allowedMonths = new Set([booking.startDate, booking.endDate]
        .filter(Boolean)
        .map(d => new Date(d).getUTCMonth()));
    const lower = text.toLowerCase();
    for (let i = 0; i < monthNames.length; i++) {
        if (monthNames[i].some(m => new RegExp(`\\b${m}\\b`, 'i').test(lower)) && !allowedMonths.has(i)) {
            return { ok: false, reason: `${name}:unsupported_month_${monthNames[i][0]}` };
        }
    }

    const timeHits = text.match(/\b\d{1,2}(?::\d{2})?\s*(?:AM|PM|am|pm)\b/g) || [];
    if (timeHits.length > 0) {
        const allowedTimes = new Set([normalizeShareTime(booking.startTime), normalizeShareTime(booking.endTime)].filter(Boolean));
        if (allowedTimes.size === 0) return { ok: false, reason: `${name}:time_claim_without_booking_time` };
        for (const t of timeHits) {
            if (!allowedTimes.has(normalizeShareTime(t))) return { ok: false, reason: `${name}:unsupported_time_${t}` };
        }
    }

    return { ok: true, value: text };
}

function validateShareDrafts(args, booking) {
    const out = {};
    const errors = [];
    for (const name of ['titleDraft', 'dtDraft', 'rqDraft']) {
        const result = validateShareDraftField(name, args[name], booking);
        if (!result.ok) errors.push(result.reason);
        else if (result.value) out[name] = result.value;
    }
    return { ok: errors.length === 0, errors, drafts: out };
}

// THE LEED COMPOSER. The title, description and requirements vendors read are written here, from
// the saved facts, on the same model as the outreach emails. Raw research notes are never posted.
// _leedText holds what the user was last shown, so the post is word for word the preview.
const _leedText = new Map();   // bookingId -> { titleDraft, dtDraft, rqDraft }

// What validateShareDrafts does not cover: private or invented content. `known` is the facts JSON.
function leedTextErrors(drafts, known) {
    const titleAndDesc = [drafts.titleDraft, drafts.dtDraft].filter(Boolean).join(' \n ');
    const text = Object.values(drafts).join(' \n ');
    const errors = [];
    if (/https?:|www\.|\b[a-z0-9-]+\.(?:com|org|net|co|il)\b/i.test(titleAndDesc)) errors.push('contains a link in title or description');
    if (/\S@\S/.test(text)) errors.push('contains an email address');
    if (/\+?\d[\d\s().-]{7,}\d/.test(titleAndDesc)) errors.push('contains a phone number in title or description');
    if (/demand evidence|dossier|\[judge|target (?:window|dates)|\bnoon\b/i.test(text)) errors.push('repeats private research notes');
    const hiring = text.match(/\b(?:looking for|seeking|hiring|has requested|wants? to (?:hire|book))\b/i);
    if (hiring && !known.toLowerCase().includes(hiring[0].toLowerCase())) errors.push(`says "${hiring[0]}", which the facts do not`);
    const numbers = (s) => (s.match(/\d+/g) || []).map(Number);
    const have = new Set(numbers(known));
    const invented = numbers(text).filter(n => !have.has(n));
    if (invented.length) errors.push(`has numbers that are not in the facts: ${invented.join(', ')}`);
    if (String(drafts.dtDraft || '').replace(/[^\p{L}\p{N}]/gu, '').length < 15) errors.push('has no real description');
    return errors;
}

async function composeLeed(facts, booking) {
    const known = JSON.stringify(facts);
    let errors = [];
    for (let attempt = 0; attempt < 2; attempt++) {
        const raw = await llmComplete(fillPrompt(LEED_PROMPT.lines, {
            trade: booking.trade,
            facts: known,
            problem: errors.length ? `- YOUR LAST VERSION WAS REFUSED because it ${errors.join('; ')}. Fix that.` : ''
        }), RUNTIME_CONFIG, 900, 'draft');
        if (!raw) { errors = ['got no answer from the writing model']; continue; }
        let j;
        try { j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); }
        catch (_) { errors = ['was not valid JSON']; continue; }
        const check = validateShareDrafts({
            titleDraft: stripBannedDashes(j.title), dtDraft: stripBannedDashes(j.description), rqDraft: stripBannedDashes(j.requirements)
        }, booking);
        errors = [...check.errors, ...leedTextErrors(check.drafts, known)];
        if (!errors.length) return { drafts: check.drafts };
    }
    return { errors };
}

function createShareHandlers(deps) {
    const { judgeAffected, getValidObjectives } = deps;

    // Look up the objective recorded on the most-recent active Session (falls back
    // to the most-recent finished Session within the last hour, so a freshly-closed
    // outreach run still blocks a stray share_booking call). Returns null if no
    // session has a recorded objective -- legacy / no-Planner callers stay
    // permissive so this gate is defense in depth, not a regression.
    async function getActiveSessionObjective() {
        try {
            const active = await prisma.session.findFirst({
                where:   { status: 'active' },
                orderBy: { startedAt: 'desc' }
            });
            const sess = active || await prisma.session.findFirst({
                where: {
                    status:     { in: ['complete', 'abandoned'] },
                    finishedAt: { gte: new Date(Date.now() - 60 * 60 * 1000) }
                },
                orderBy: { finishedAt: 'desc' }
            });
            if (!sess || !sess.metadata) return null;
            let meta;
            try { meta = JSON.parse(sess.metadata); } catch (_) { return null; }
            const obj = meta && meta.objective;
            if (!obj || !getValidObjectives().has(obj)) return null;
            return obj;
        } catch (_) {
            return null;
        }
    }

    async function pipelineShareBooking(id, args) {
        // 1. Forbid LLM-supplied epochs by name.
        if (args.st !== undefined) {
            return createErrorResponse(id, -32602,
                'share_booking: forbidden input "st". The LLM is not allowed to supply marketplace epoch ms. ' +
                'Provide structured start/end fields and let MCP compute st/et.');
        }
        if (args.et !== undefined) {
            return createErrorResponse(id, -32602,
                'share_booking: forbidden input "et". The LLM is not allowed to supply marketplace epoch ms. ' +
                'Provide structured start/end fields and let MCP compute st/et.');
        }

        const bookingId = args.bookingId;
        const mode      = args.mode;
        if (!bookingId) return createErrorResponse(id, -32602, 'share_booking: bookingId required.');
        if (mode !== 'draft' && mode !== 'post') {
            return createErrorResponse(id, -32602, 'share_booking: mode must be "draft" or "post".');
        }

        // 1.5. Defense in depth -- if the active session's objective is 'outreach',
        // refuse marketplace posting even if a caller bypasses the Planner. The
        // Planner already declines to schedule SHARE_BOOKING under outreach; this
        // gate catches direct calls (manual test scripts, stale interactive flows,
        // a future skill that forgets the rule). Legacy sessions with no recorded
        // objective fall through (helper returns null).
        const activeObjective = await getActiveSessionObjective();
        if (activeObjective === 'outreach') {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'share_booking_under_outreach_objective',
                activeObjective,
                hint: 'Active session objective is "outreach"; marketplace posting is disabled. Re-run with --marketplace or --hybrid.'
            }, null, 2));
        }

        // 2. Load booking + client.
        const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
        if (!booking) {
            return createErrorResponse(id, -32602, `share_booking: bookingId not found: ${bookingId}`);
        }
        const client = await prisma.client.findUnique({ where: { id: booking.clientId } });
        if (!client) {
            return createErrorResponse(id, -32603, `share_booking: client not found for booking ${bookingId}`);
        }

        // 3. Rescore via the canonical Judge before publishing.
        // If Booking already carries leedId (reshare / in-place update), bypass acted_on_shared
        // so both reopened bookings and already-posted leedz_api listings update via /changeLeed.
        const isUpdate = Boolean(booking.leedId);
        const judged = await judgeAffected({
            clientIds:    [client.id],
            bookingIds:   [booking.id],
            reason:       'share_booking',
            writeStatus:  !isUpdate,
            allowReshare: isUpdate
        });
        const fresh = await prisma.booking.findUnique({ where: { id: bookingId } });
        const judgedEntry = judged && Array.isArray(judged.statuses) ? judged.statuses.find(s => s.bookingId === booking.id) : null;
        const effectiveStatus = isUpdate && judgedEntry ? judgedEntry.status : fresh.status;

        if (effectiveStatus !== 'hot') {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'booking_not_hot',
                currentStatus: fresh.status,
                judgedStatus: effectiveStatus,
                judgedChanged: judged.changed
            }, null, 2));
        }

        // 3b. share-ready gate: client must have a real named contact + direct
        // non-generic email. This is the contactGate flag set by computeClientScore.
        if (!client.contactGate) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'share_ready_gate_fail',
                missing: ['client.contactGate'],
                hint: 'Client must have a real named contact and a direct non-generic email before sharing. Enrich the Client and retry.'
            }, null, 2));
        }

        // 3c. (description gate replaced by the leed composer, step 4b: it writes the prose from the
        // saved facts, so a missing Booking.description never blocks a share.)

        // 3c.5. Marketplace requires a CONFIRMED trade. Outreach can infer the trade from
        // VALUE_PROP, so an outreach-hot booking may carry an empty Booking.trade -- but a
        // leed cannot be listed without a real marketplace category. Refuse until the trade
        // is confirmed (the outreach reply / enrichment writes it). This is what makes a
        // trade-inferred booking outreach-ready but NOT marketplace-ready.
        if (!fresh.trade || !String(fresh.trade).trim()) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'share_ready_gate_fail',
                missing: ['booking.trade'],
                hint: 'Marketplace posting requires a confirmed trade. This booking was promoted for OUTREACH with an inferred trade; confirm the trade (via the outreach reply or enrichment) before sharing to the marketplace.'
            }, null, 2));
        }

        // 4. Derive timezone from Booking.zip. No user-supplied timezone path.
        //    Booking.zip is mandatory for marketplace sharing; if missing or unmappable
        //    we refuse to post with a clear non-posting response.
        //    Outside the US the country replaces the zip, so Booking.zip is not used at all.
        const cfg = RUNTIME_CONFIG;
        const country = String(VALUE_PROP.country || '').trim().toUpperCase();
        const abroad = COUNTRIES[country];
        if (!abroad && (!fresh.zip || !String(fresh.zip).trim())) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'share_ready_gate_fail',
                missing: ['booking.zip'],
                hint: 'Booking must carry a 5-digit US zip before sharing. Enrich the Booking with location data and retry.'
            }, null, 2));
        }
        const tz = abroad ? abroad.tz : zipToTimezone(fresh.zip);
        if (!tz) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'unresolved_location_timezone',
                zip: String(fresh.zip),
                hint: 'zipToTimezone() did not recognize this zip. Check the zip is a valid 5-digit US code. Non-US zips are not yet supported.'
            }, null, 2));
        }
        // The Booking already carries verified wall-clock dates (set + source-checked
        // at enrichment time via verify.js). Do NOT re-resolve or re-verify here, and do NOT
        // convert to the zip's timezone: the Leedz shows the epoch's UTC clock as local time.
        if (!fresh.startDate || !fresh.endDate) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'missing_date_provenance',
                missing: [!fresh.startDate ? 'startDate' : null, !fresh.endDate ? 'endDate' : null].filter(Boolean),
                hint: 'Booking must carry startDate and endDate (set at enrichment) before sharing.'
            }, null, 2));
        }
        const st = eventWallClock(fresh.startDate, fresh.startTime, tz);
        if (!st) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'unconfirmed_start_time',
                startDate: new Date(fresh.startDate).toISOString(),
                startTime: fresh.startTime || null,
                hint: 'startTime is missing or conflicts with startDate. Confirm the real local start time, save startDate and startTime together, and retry.'
            }, null, 2));
        }
        // Noon that PRECRIME filled in because the source gave no time: say so, and give no end time.
        const timeUnknown = normalizeShareTime(fresh.startTime) === '12:00' && /start time defaulted/.test(fresh.notes || '');
        const et = timeUnknown ? 0 : eventEnd(fresh, st);

        const draftCheck = validateShareDrafts(args, fresh);
        if (!draftCheck.ok) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'unsafe_share_draft',
                draftErrors: draftCheck.errors,
                hint: 'Only titleDraft, dtDraft, and rqDraft may contain LLM prose. Do not include emails/phones in titleDraft. Do not include payload fields, epochs, or unsupported date/time claims.'
            }, null, 2));
        }

        // 4b. The words. A preview writes them; wording the user dictates (titleDraft / dtDraft /
        // rqDraft) replaces those fields. A post sends exactly what was previewed.
        let words = _leedText.get(fresh.id);
        const dictated = Object.entries(draftCheck.drafts);
        if (mode === 'post' && (words ? dictated.some(([k, v]) => v !== words[k]) : PRECRIME_MODE === 'interactive')) {
            return createSuccessResponse(id, JSON.stringify({
                mode,
                posted: false,
                error: 'preview_first',
                hint: 'The user has not seen this exact text. Call share_booking with mode="draft", show it, and post after they say yes.'
            }, null, 2));
        }
        if (!words || (mode === 'draft' && !dictated.length)) {
            const plain = (s) => String(s || '').replace(/https?:\S+/g, '').trim();
            const phoneMatches = `${fresh.notes || ''} ${client.clientNotes || ''} ${client.dossier || ''}`.match(/(?:\+?\d[\d\s().-]{6,}\d)/g) || [];
            const primaryDigits = String(client.phone || '').replace(/\D/g, '');
            const extraPhones = [...new Set(phoneMatches.map(p => p.trim()).filter(p => {
                if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(p)) return false;
                const d = p.replace(/\D/g, '');
                return d.length >= 7 && d !== primaryDigits;
            }))];
            const composed = await composeLeed({
                title: fresh.title,
                date: new Date(st).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }),
                startTime: timeUnknown ? 'not confirmed' : fresh.startTime,
                location: fresh.location,
                client: client.company || client.name,
                website: client.website || '',
                sourceUrl: fresh.sourceUrl || '',
                extraPhones,
                clientNotes: plain(client.clientNotes || ''),
                about: plain(fresh.description),
                // Internal stamps ([start time defaulted ...], [judge: hot] ...) are not facts.
                researchNotes: plain(String(fresh.notes || '').split(/\[(?:start time defaulted|judge:)/)[0]),
                aboutTheClient: plain(client.dossier).slice(-1200)
            }, fresh);
            if (composed.errors) {
                return createSuccessResponse(id, JSON.stringify({
                    mode,
                    posted: false,
                    error: 'leed_not_written',
                    why: composed.errors,
                    hint: 'The listing text could not be written, so nothing was posted. Try the same share again.'
                }, null, 2));
            }
            words = composed.drafts;
        }
        if (mode === 'draft') words = { ...words, ...draftCheck.drafts };
        _leedText.set(fresh.id, words);
        const isPaidListing = Number(fresh.leedPrice || 0) > 0;
        const paidNotesWarning = (isPaidListing && PRECRIME_MODE === 'interactive' && words.rqDraft && !draftCheck.drafts.rqDraft)
            ? 'Paid leed: Notes (rq) is shown before purchase — ask the user whether to keep or edit rqDraft before posting.'
            : null;

        // 5. Build marketplace payload server-side from DB hard fields plus
        // validated share-skill prose drafts: tn, ti, lc, dt, rq, st, et, zp,
        // cn, em, ph, pr, sh.
        let ph = client.phone || '';
        if (abroad) {
            // International digits: the Leedz stores a number, so a leading 0 would be lost.
            ph = ph.replace(/\D/g, '').replace(/^0/, abroad.dial);
            if (ph.length < 8) ph = '';             // short codes (*6367) only work inside the country
        }
        const payload = {
            tn: fresh.trade || '',
            ti: words.titleDraft || fresh.title || '',
            lc: fresh.location || '',
            dt: words.dtDraft.slice(0, 950) + (timeUnknown ? ' Start time to be confirmed with the client.' : ''),
            rq: words.rqDraft || '',
            st: st,
            et: et,
            zp: abroad ? country : fresh.zip,
            cn: client.name || '',
            em: client.email || '',
            ph: ph,
            pr: 0,
            sh: '*'
        };

        const humanReadable = {
            // Local clock time at the event, exactly as the Leedz will show it.
            startDisplay: new Date(st).toISOString().slice(0, 16).replace('T', ' '),
            endDisplay:   et ? new Date(et).toISOString().slice(0, 16).replace('T', ' ') : 'not given',
            timezone:     tz
        };

        if (mode === 'draft') {
            return createSuccessResponse(id, JSON.stringify({
                mode: 'draft',
                ...(isUpdate ? { isUpdate: true, existingLeedId: fresh.leedId } : {}),
                ...(paidNotesWarning ? { askUserBeforePost: paidNotesWarning } : {}),
                bookingId:    fresh.id,
                clientId:     client.id,
                judgedStatus: effectiveStatus,
                payload,
                humanReadable
            }, null, 2));
        }

        // mode === 'post': actually call the Leedz marketplace endpoint.
        if (!cfg?.companyEmail) {
            return createSuccessResponse(id, JSON.stringify({
                mode: 'post',
                posted: false,
                error: 'leedz_not_configured',
                hint: 'VALUE_PROP.md has no **Email:**. Set the seller email, restart, and retry.'
            }, null, 2));
        }

        let leedzId = null;
        let postError = null;
        try {
            // addLeed needs a US location to end with the zip. Blank fields are left out.
            // changeLeed updates an existing leedId in place; skip lc/zp when abroad (ISRAEL)
            // because changeLeed.py hardcodes FilterCountries=["USA"] on lc geocoding.
            const lc = !abroad && payload.lc && !payload.lc.trim().endsWith(payload.zp) ? `${payload.lc.trim()} ${payload.zp}` : payload.lc.trim();
            const session = await getLeedzSession(cfg.companyEmail);
            const endpoint = isUpdate ? 'changeLeed' : 'addLeed';
            const fields = isUpdate
                ? {
                    id: fresh.leedId,
                    tn: payload.tn.trim().toLowerCase(),
                    ti: payload.ti,
                    dt: payload.dt,
                    rq: payload.rq,
                    st: payload.st,
                    et: payload.et,
                    em: payload.em,
                    ph: payload.ph.replace(/\D/g, ''),
                    pr: payload.pr,
                    ...(abroad ? {} : { lc, zp: payload.zp }),
                    session
                }
                : { ...payload, tn: payload.tn.trim().toLowerCase(), lc,
                    ph: payload.ph.replace(/\D/g, ''), email: 'false',
                    session };
            const query = new URLSearchParams(Object.entries(fields).filter(([k, v]) => k === 'pr' || v));
            const res = await fetch(`${LEEDZ_API_URL}/${endpoint}?${query}`, { signal: AbortSignal.timeout(30000) });
            if (res.status === 401 || res.status === 403) _leedzSession = null;   // sign in again next time
            const body = (await res.json().catch(() => null)) || {};
            // Shared ONLY when the Leedz says so: { cd: 1, id }. A rejection is { cd: 0, er }.
            if (!res.ok || body.cd !== 1 || !body.id) throw new Error(body.er || body.message || `Leedz did not confirm the ${isUpdate ? 'update' : 'post'} (HTTP ${res.status})`);
            leedzId = String(body.id);
        } catch (e) {
            postError = String(e.message || e);
        }

        if (postError) {
            return createSuccessResponse(id, JSON.stringify({
                mode: 'post',
                posted: false,
                ...(isUpdate ? { isUpdate: true, existingLeedId: fresh.leedId } : {}),
                error: postError,
                payload,
                humanReadable
            }, null, 2));
        }

        await prisma.booking.update({
            where: { id: fresh.id },
            data: {
                shared:   true,
                sharedTo: 'leedz_api',
                sharedAt: BigInt(Date.now()),
                leedId:   leedzId,
                status:   'cold'
            }
        });

        return createSuccessResponse(id, JSON.stringify({
            mode: 'post',
            posted: true,
            ...(isUpdate ? { updated: true } : {}),
            leedzId,
            bookingId: fresh.id,
            clientId:  client.id,
            payload,
            humanReadable
        }, null, 2));
    }

    return { pipelineShareBooking, getActiveSessionObjective };
}

module.exports = { createShareHandlers };
