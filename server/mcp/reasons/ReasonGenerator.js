// ============================================================================
// ReasonGenerator.js -- RECONTACT REASONS from the LLM's own calendar sense.
//
// FOUNDATION inversion (2026-08-08): the client base is four years of already-
// paid-for intelligence. Instead of looping over 2k clients wondering who to
// contact, we START WITH REASONS and work backwards to affected clients.
// This module emits the reasons; skills/mine-reason.md hunts backwards.
//
// One LLM call per cooldown window (the newest reason Factlet's createdAt is
// the clock -- no counter files, no new bookkeeping). Output rows land in the
// existing Factlet table with source "reason:<kind>" so the whole downstream
// spine (staleness pruning, JUDGE_AFFECTED, status counts) applies unchanged.
// Stage 4 APPLY_FACTLET excludes "reason:" sources -- reasons are hunted by
// MINE_REASON goose workers, never token-grepped.
//
// THE PLAN OF ATTACK (2026-12-09). Built on the Demand Signal thesis: find who is about to
// need the service inside the VALUE_PROP TARGET DATES, and the evidence. Reason kinds:
//   fire       -- EXPLICIT demand now: people posting that they need it (LAST_30_DAYS search)
//   event      -- INFERRED demand: real dated events that hire the trade (EVENT_HUNT, web)
//   seasonal   -- past clients whose next occasion falls in the target dates (MINE_REASON)
//   trajectory -- a past booking type predicts an upcoming occasion (MINE_REASON)
//   referral   -- recent happy clients worth asking for introductions (MINE_REASON)
// A NEW PLAN EVERY SESSION: the first call after the server starts always plans and retires
// the previous session's plan; after that the cooldown throttles re-planning.
// ============================================================================
'use strict';

const { prisma } = require('../db');
const { RUNTIME_CONFIG, VALUE_PROP, PRECRIME_CONFIG } = require('../runtime');
const { llmComplete } = require('../factlets');
const { appendPlan, hhmm } = require('../planLog');

const REASON_SOURCE_PREFIX = 'reason:';
// 'event' (2026-12-09): a KIND of real event inside the TARGET DATES, hunted on the web
// by an EVENT_HUNT worker. The other kinds hunt the client book (MINE_REASON).
const REASON_KINDS = new Set(['fire', 'web', 'seasonal', 'trajectory', 'referral']);
// Each kind names its hunter (reasons/ReasonPlanner.js HUNTERS).
const KIND_LABEL = { fire: 'SOCIAL SEARCH -> LAST_30_DAYS', web: 'WEB + BROWSER HUNT -> EVENT_HUNT' };
const kindLabel = (k) => KIND_LABEL[k] || `CLIENT BOOK (${k}) -> MINE_REASON`;
// 2026-08-09: was 20h -- which guaranteed an evening session after a morning
// batch mined NOTHING. The similarity dedup below is the real duplicate guard;
// this clock only throttles LLM calls, so it can be short.
// ONE PLAN PER DAY (2026-12-10): the planner is called once a day, not once per restart. A
// restart adopts today's plan (its reasons, made earlier today) and hunts only what is left.
// A FEW STRONG MOVES: only the best bets get workers; every move costs a worker session.
// CONFIGURED in precrime_config.json -> plan.movesPerDay (default 5). It also sets the
// EVENT_HUNT session budget (mcp_server.js), so one number governs the day's hunting.
const MAX_REASONS_PER_RUN = Math.max(1, Number(((PRECRIME_CONFIG || {}).plan || {}).movesPerDay) || 5);
let _planAt = null;            // when today's plan was made: only its moves are hunted
let _failAt = 0;               // last unusable planner answer: retry after 10 minutes, not every pass
let _replan = false;           // the user asked for a new plan today ("replan"): one planning call
// REPLAN (2026-12-10): the user's command, never automatic. The next planning pass makes a new
// plan even though today's is in force. If the planner fails, today's plan stays (its reasons are
// retired only once a usable new plan is in hand) and is adopted again.
function replan() { _replan = true; _planAt = null; _failAt = 0; }
const _day = (d) => new Date(d).toLocaleDateString('en-CA');   // local YYYY-MM-DD

// Prompt text lives in REASON_PROMPT.json (same folder) so it can be tuned
// without touching code -- same pattern as DOCS/PROMPTS.json for the judge.
const REASON_PROMPT = require('./REASON_PROMPT.json');
const { fillPrompt } = require('../promptLoader');

// YOUR FULL MULTI-YEAR BOOK FOR THESE MONTHS (2026-12-14): every past booked gig across
// ALL years whose calendar month falls inside TARGET DATES, WITH client organization names.
// Previously this only showed ~11 gigs from last year without org names, blinding the planner
// to the proven seasonal buyers (senior centers, corporate holiday parties, schools, temples,
// private parties) that actually pay Scott in these months.
async function lastYearBook(vp) {
    if (!vp.earliestBookingDate || !vp.latestBookingDate) return 'unknown (no TARGET DATES)';
    const months = new Set();
    const cur = new Date(vp.earliestBookingDate + 'T00:00:00Z');
    const end = new Date(vp.latestBookingDate + 'T00:00:00Z');
    for (let guard = 0; guard < 14 && cur <= end; guard++) {
        months.add(cur.getUTCMonth() + 1);
        cur.setUTCMonth(cur.getUTCMonth() + 1, 1);
    }
    const allBooked = await prisma.booking.findMany({
        where: { status: 'booked', startDate: { not: null } },
        orderBy: { startDate: 'desc' },
        select: {
            title: true, startDate: true, totalAmount: true,
            client: { select: { name: true, company: true, sentAt: true, draftStatus: true } }
        }
    });
    const rows = allBooked.filter(r => r.startDate && months.has(new Date(r.startDate).getUTCMonth() + 1));
    if (!rows.length) return 'no booked gigs in these calendar months across past years';
    const { contactedRecently } = require('../classification');
    const recon = require('../gmailState').followUpConfig().recontactAfterDays;
    const seen = new Set();
    const items = [];
    for (const r of rows) {
        const org = String((r.client && (r.client.company || r.client.name)) || '').trim();
        const title = String(r.title || '').trim();
        const yr = new Date(r.startDate).getUTCFullYear();
        const mo = String(new Date(r.startDate).getUTCMonth() + 1).padStart(2, '0');
        const amt = Number(r.totalAmount || 0) >= 26 ? ` $${Math.round(Number(r.totalAmount))}` : '';
        const emailed = r.client && contactedRecently(r.client, Date.now(), recon) ? ' [already emailed this cycle]' : '';
        const key = `${org.toLowerCase()}|${title.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(`${org ? `${org} — ` : ''}${title} (${yr}-${mo}${amt})${emailed}`);
        if (items.length >= 60) break;
    }
    return `${rows.length} paid gigs in these calendar months across all years (study WHO buys in this season — even if one specific client is marked already emailed, find MORE organizations of that same proven buyer type): ${items.join('; ')}`;
}

// WHAT PRECRIME HAS SEEN LATELY: the planner learns from its own recent hunts and drills
// (what found events and contacts, what came up empty) instead of repeating itself.
async function recentFindings() {
    const rows = await prisma.task.findMany({
        where: { type: { in: ['EVENT_HUNT', 'MINE_REASON', 'LAST_30_DAYS', 'DRILL_DOWN'] },
                 status: { in: ['done', 'failed', 'cancelled'] },
                 finishedAt: { gte: new Date(Date.now() - 14 * 86400000) } },
        orderBy: { finishedAt: 'desc' }, take: 25,
        select: { type: true, status: true, output: true, error: true }
    });
    const hot = await prisma.booking.count({ where: { status: 'hot', startDate: { gte: new Date() } } });
    const lines = rows.map(r => {
        let said = r.error || '';
        try { said = (JSON.parse(r.output || '{}').summary) || said; } catch (_) {}
        return `${r.type} ${r.status}: ${String(said || '(no summary)').slice(0, 160)}`;
    });
        const rb = await require('../rebook').rebookList(prisma, (VALUE_PROP || {}).latestBookingDate);
    const rbLine = rb.length ? `REBOOK list (shown with the plan, drafted on the user's word): ${rb.length} past clients whose occasion is back: ${rb.slice(0, 8).map(r => r.name).join(', ')}. Handled there: spend no move on them; spend the moves on NEW clients.\n` : '';
    return `${rbLine}hot leedz open now: ${hot}. Last ${lines.length} hunts and drills (newest first):\n${lines.join('\n') || '(none yet)'}`;
}

async function buildPrompt() {
    const vp = VALUE_PROP || {};
    // THE VENDOR, as VALUE_PROP describes it: the planner learns the business from this,
    // never from a list of event types or client types written into the prompt.
    const slice = {
        trade: vp.trade || '',
        pitch: vp.pitch || '',
        whyUs: vp.whyUs || [],
        buyerRoles: vp.buyerRoles || [],
        audienceSegments: vp.audienceSegments || [],
        relevanceSignals: vp.relevanceSignals || [],
        notBuyer: vp.notBuyer || [],
        bannedTerms: vp.bannedTerms || [],
        adjacentVendors: vp.competitorTrades || [],
        geography: vp.geography || ''
    };
    return fillPrompt(REASON_PROMPT.lines, {
        trade:      slice.trade,
        today:      new Date().toISOString().slice(0, 10),
        from:       vp.earliestBookingDate || 'today',
        to:         vp.latestBookingDate || 'no end date',
        occasions:  (vp.targetOccasions || []).join('; ') || 'any',
        vendor:     JSON.stringify(slice),
        lastYear:   await lastYearBook(vp),
        recent:     await recentFindings(),
        maxReasons: MAX_REASONS_PER_RUN
    });
}

// Cheap textual dedup so a daily run does not restack the same reason: token
// Jaccard against every LIVE reason already in the table.
function tokens(s) {
    return new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(t => t.length > 3));
}
function similar(a, b) {
    const ta = tokens(a), tb = tokens(b);
    if (!ta.size || !tb.size) return false;
    let hit = 0;
    for (const t of ta) if (tb.has(t)) hit++;
    return hit / (ta.size + tb.size - hit) >= 0.55;
}

// The planner answers { calendar:[{occasion,date}], thisSeason:[{event,date,why}], brainstorm, strategy:"...", moves:[{occasion,date,kind,why,hunt}] }.
// Every move becomes exactly one queued task.
function parsePlan(raw) {
    const empty = { calendar: [], thisSeason: [], strategy: '', brainstorm: [], reasons: [] };
    if (!raw) return empty;
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    if (start === -1 || end <= start) return empty;
    let o;
    try { o = JSON.parse(raw.slice(start, end + 1)); } catch (_) { return empty; }
    if (!o || typeof o !== 'object') return empty;
    const list = (a) => Array.isArray(a) ? a : [];
    return {
        calendar: list(o.calendar).filter(c => c && c.occasion && /^\d{4}-\d{2}-\d{2}$/.test(String(c.date))),
        strategy: typeof o.strategy === 'string' ? o.strategy.trim() : '',
        brainstorm: list(o.brainstorm).filter(b => b && b.occasion && Array.isArray(b.hosts)),
        thisSeason: list(o.thisSeason).filter(e => e && e.event),
        reasons:  list(o.moves).filter(m => m && REASON_KINDS.has(m.kind) && m.why && m.hunt)
            .map(m => ({ kind: m.kind, occasion: String(m.occasion || '').trim(),
                         date: /^\d{4}-\d{2}-\d{2}$/.test(String(m.date)) ? String(m.date) : '',
                         reason: String(m.why).trim(), hunt: String(m.hunt).trim() }))
            .slice(0, MAX_REASONS_PER_RUN)
    };
}

// "New Year's Eve (2026-12-31): 21 days away" -- the arithmetic is code, the dates are the plan's.
function daysAway(date) {
    const days = Math.round((new Date(date + 'T00:00:00Z') - new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')) / 86400000);
    return days < 0 ? `under way (began ${-days} days ago)` : days === 0 ? 'TODAY' : days === 1 ? 'tomorrow' : days < 14 ? `${days} days away` : `${days} days away (${Math.round(days / 7)} weeks)`;
}
function calendarLine(c) {
    const days = Math.round((new Date(c.date + 'T00:00:00Z') - new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')) / 86400000);
    const away = days < 0 ? `under way (began ${-days} days ago)` : days === 0 ? 'TODAY' : days === 1 ? 'tomorrow' : days < 14 ? `${days} days away` : `${days} days away (${Math.round(days / 7)} weeks)`;
    return `- ${c.occasion} (${c.date}): ${away}`;
}

// Emit new reason Factlets if the cooldown has lapsed. Returns count created
// (0 on cooldown, LLM outage, or full dedup -- never throws).
async function maybeGenerateReasons(staleCutoff, logInfo) {
    const log = logInfo || (() => {});
    const today = _day(new Date());
    const forced = _replan;
    if (!forced && _planAt && _day(_planAt) === today) return 0;   // today's plan is in force
    if (!forced && Date.now() - _failAt < 10 * 60000) return 0;
    try {
        if (!_planAt && !forced) {
            // A restart: adopt the plan already made today instead of paying for a new one.
            const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
            const first = await prisma.factlet.findFirst({
                where: { source: { startsWith: REASON_SOURCE_PREFIX }, createdAt: { gte: midnight } },
                orderBy: { createdAt: 'asc' }, select: { createdAt: true }
            });
            if (first) {
                _planAt = first.createdAt;
                log(`PLAN: today's plan (made ${new Date(first.createdAt).toTimeString().slice(0, 5)}) is still in force; no new planning call. "show the plan" to see it.`);
                return 0;
            }
        }
        // PAST-DATED REASONS ARE DEAD WATER (2026-08-14, build item #3). A seasonal
        // reason carries its literal date ("Halloween is 2026-10-31"); once every
        // date in it has passed, the reason can never justify TODAY's outreach --
        // but it sat in the live window for 60 days blocking its own successor via
        // the similarity dedup below (observed: 19 stale reasons, 0 new ones ever
        // created). Same rule as fedfd74: past-event factlets are DELETED, not
        // zero-scored. Dateless reasons (trajectory/referral) age out normally.
        const todayIso = new Date().toISOString().slice(0, 10);
        const expired = (await prisma.factlet.findMany({
            where: { source: { startsWith: REASON_SOURCE_PREFIX } },
            select: { id: true, content: true }
        })).filter(f => {
            const dates = String(f.content || '').match(/\b20\d{2}-\d{2}-\d{2}\b/g);
            return dates && dates.length && dates.every(d => d < todayIso);
        });
        if (expired.length) {
            await prisma.factlet.deleteMany({ where: { id: { in: expired.map(f => f.id) } } });
            log(`CLIENT MINING: ${expired.length} past-dated reason(s) expired and deleted -- fresh seasonal reasons can now generate.`);
        }
        const raw = await llmComplete(await buildPrompt(), RUNTIME_CONFIG, 9000, 'reason');
        const plan = parsePlan(raw);
        const proposed = plan.reasons;
        if (!proposed.length) {
            _failAt = Date.now();
            _replan = false;
            log(raw === null
                ? 'PLAN: the planner LLM did not answer. No hunts until a plan exists; retrying in 10 minutes.'
                : `PLAN: the planner's answer was not usable (${String(raw).length} chars, ends "${String(raw).slice(-80).replace(/\s+/g, ' ')}"). No hunts until a plan exists; retrying in 10 minutes.`);
            return 0;
        }
        // First plan of the day: the previous plan is retired (its reasons deleted, their
        // unstarted hunts cancelled). Only now, with a usable new plan in hand.
        {
            const old = await prisma.factlet.findMany({
                where: { source: { startsWith: REASON_SOURCE_PREFIX } }, select: { id: true }
            });
            if (old.length) {
                const ids = old.map(f => f.id);
                await prisma.task.updateMany({
                    where: { targetType: 'Factlet', targetId: { in: ids }, status: 'ready' },
                    data: { status: 'cancelled', error: 'plan_replaced', finishedAt: new Date() }
                });
                await prisma.factlet.deleteMany({ where: { id: { in: ids } } });
                log(`PLAN: ${forced ? 'REPLAN on request' : 'new day, new plan'} -- ${old.length} reason(s) from the last plan retired (running hunts finish).`);
            }
            _planAt = new Date();
            _replan = false;
        }
        const live = await prisma.factlet.findMany({
            where: { source: { startsWith: REASON_SOURCE_PREFIX }, createdAt: { gte: staleCutoff } },
            select: { content: true }
        });
        let created = 0;
        const planned = [];
        for (const r of proposed) {
            const when = r.occasion ? `${r.occasion}${r.date ? ` (${r.date})` : ''}: ` : '';
            const content = `${when}${r.reason} HUNT: ${r.hunt}`;
            if (live.some(f => similar(f.content, content))) continue;
            await prisma.factlet.create({ data: { content, source: `${REASON_SOURCE_PREFIX}${r.kind}` } });
            live.push({ content });
            created++;
            planned.push(r);
            r.queued = true;
            log(`PLAN: ${kindLabel(r.kind)}: ${String(r.reason).slice(0, 160)}`);
        }
        // The plan of attack, in plain words, for the seller to read (logs/planner_<date>.md).
        if (proposed.length) {
            const vp = VALUE_PROP || {};
            const todayIso = new Date().toISOString().slice(0, 10);
            const line = (r, i) => `${i + 1}. **${r.occasion || 'Any time'}${r.date ? ` (${r.date}, ${daysAway(r.date)})` : ''}** [${kindLabel(r.kind)}]${r.queued ? '' : ' (already queued earlier)'}\n   - Why: ${r.reason}\n   - Task: ${r.hunt}`;
            appendPlan([
                `## ${hhmm()} -- today's plan`,
                'Goal: HOT LEEDZ. A named decision-maker, a dated event inside the target dates, and a demand signal: someone asking now, or evidence that stacks into a prediction. Never a guess without evidence.',
                `Target dates: ${vp.earliestBookingDate || 'any'} to ${vp.latestBookingDate || 'any'}.`,
                '',
                '### Calendar',
                ...plan.calendar.filter(c => c.date >= todayIso).sort((a, b) => a.date.localeCompare(b.date)).map(calendarLine),
                '',
                '### This season in the region',
                ...(plan.thisSeason.length ? plan.thisSeason.map(e => `- **${e.event}**${e.date ? ` (${e.date})` : ''}: ${e.why || ''}`) : ['- (nothing out of the ordinary)']),
                '',
                '### Brainstorm (who pays, and where it shows up)',
                ...plan.brainstorm.flatMap(b => [`- **${b.occasion}:**`, ...b.hosts.map(h => `  - ${typeof h === 'string' ? h : `${h.who || ''}${h.whereVisible ? ` -- ${h.whereVisible}` : ''}`}`)]),
                '',
                '### Strategy',
                plan.strategy || '(none given)',
                '',
                `### Today's moves (each one is a queued task; ${planned.length} new)`,
                ...proposed.map(line)
            ].join('\n'));
        }
        if (created) {
            log(`PLAN: ${created} move(s) queued as tasks. Read logs/planner_<date>.md for the plan.`);
        } else {
            log('CLIENT MINING: every reason generated this cycle already exists and is being (or has been) worked. Nothing new to mine.');
        }
        return created;
    } catch (e) {
        log(`CLIENT MINING: reason generation hit an error (${e.message}). Skipping mining this cycle -- normal discovery will run instead.`);
        return 0;
    }
}

module.exports = { maybeGenerateReasons, REASON_SOURCE_PREFIX, sessionPlanAt: () => _planAt, replan };
