// ============================================================================
// DailyPlanner.js -- Unified Daily Strategist -> Task Queue (2026-12-15).
//
// Replaces the redundant ReasonGenerator.js + ReasonPlanner.js pair and restores
// the pure ONTOLOGY.md Factlet definition (Factlet = real harvested external
// evidence ONLY, never planner task instructions).
//
// Two clean steps:
//   1. Once per day (or on explicit `replan`), make ONE LLM call reading
//      VALUE_PROP.md, the calendar, all years of booked gigs in target months,
//      and recent task outcomes -> write logs/planner_<date>.md.
//   2. Directly enqueue Task rows into conductor.js via enqueueLIFO / enqueueFIFO:
//        - REBOOK        (LIFO procedural applet: past paid anniversaries)
//        - LAST_30_DAYS  (FIFO fire move: live social asks)
//        - EVENT_HUNT    (FIFO web move: dated events + organizers via Chrome)
//        - MINE_REASON   (FIFO client-book move: cross-month/trajectory DB mining)
// ============================================================================
'use strict';

const fs = require('fs');
const { prisma, enqueueFIFO, enqueueLIFO } = require('./db');
const { RUNTIME_CONFIG, VALUE_PROP, PRECRIME_CONFIG } = require('./runtime');
const { llmComplete } = require('./factlets');
const { appendPlan, hhmm, planFile } = require('./planLog');
const { fillPrompt } = require('./promptLoader');
const REASON_PROMPT = require('./reasons/REASON_PROMPT.json');

const REASON_KINDS = new Set(['fire', 'web', 'seasonal', 'trajectory', 'referral']);
const HUNTERS = { fire: 'LAST_30_DAYS', web: 'EVENT_HUNT' };
const HUNT_TYPES = ['MINE_REASON', 'EVENT_HUNT', 'LAST_30_DAYS'];
const OUTBOUND_LANES = ['SCRAPE_SOURCE', 'DISCOVER_SOURCES', 'DRILL_CONTAINER', 'LAST_30_DAYS', 'FIND_CLIENT_SOURCES', 'ENRICH_CLIENT'];

const KIND_LABEL = { fire: 'SOCIAL SEARCH -> LAST_30_DAYS', web: 'WEB + BROWSER HUNT -> EVENT_HUNT' };
const kindLabel = (k) => KIND_LABEL[k] || `CLIENT BOOK (${k}) -> MINE_REASON`;
const hunterForKind = (k) => HUNTERS[k] || 'MINE_REASON';

let _failAt = 0;
let _replan = false;

function todayIsoLocal(d = new Date()) {
    return new Date(d).toLocaleDateString('en-CA'); // local YYYY-MM-DD
}

function todayPlanTargetId(d = new Date()) {
    return `plan:${todayIsoLocal(d)}`;
}

function replan() {
    _replan = true;
    _failAt = 0;
}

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
    const { contactedRecently } = require('./classification');
    const recon = require('./gmailState').followUpConfig().recontactAfterDays;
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
    return `${rows.length} paid gigs in these calendar months across all years (study WHO buys in this season — find MORE organizations of these proven buyer types): ${items.join('; ')}`;
}

function wave1HorizonBlock() {
    try {
        const f = planFile();
        if (!f || !fs.existsSync(f)) return '';
        const txt = fs.readFileSync(f, 'utf8');
        const firstIdx = txt.search(/^## \d{2}:\d{2} -- today's plan/m);
        if (firstIdx === -1) return '';
        const rest = txt.slice(firstIdx);
        const calM = rest.match(/### Calendar\r?\n([\s\S]*?)(?:\r?\n### |\r?\n## |\r?\n- \d{2}:\d{2} |$)/);
        const seaM = rest.match(/### This season in the region\r?\n([\s\S]*?)(?:\r?\n### |\r?\n## |\r?\n- \d{2}:\d{2} |$)/);
        const calRaw = calM ? calM[1].trim() : '';
        const sea = seaM ? seaM[1].trim() : '';
        const vp = VALUE_PROP || {};
        const cal = calRaw.split(/\r?\n/).filter(line => {
            if (!line.trim()) return false;
            const dm = line.match(/\((\d{4}-\d{2}-\d{2})\)/);
            if (!dm) return true;
            if (vp.earliestBookingDate && dm[1] < vp.earliestBookingDate) return false;
            if (vp.latestBookingDate && dm[1] > vp.latestBookingDate) return false;
            return true;
        }).join('\n');
        if (!cal && !sea) return '';
        return `\nEarlier today's full-horizon Calendar & Regional events (preserve every uncovered future item through TARGET DATES To — do not drop far-horizon events on follow-up waves):\n`
            + (cal ? `Calendar:\n${cal}\n` : '')
            + (sea ? `This season:\n${sea}\n` : '');
    } catch (_) {
        return '';
    }
}

async function recentFindings(opts = {}) {
    const todayId = todayPlanTargetId();
    const [todayMoves, recentDrills, hot, rb] = await Promise.all([
        // Keep ALL hunt moves from every wave today separate from DRILL_DOWN so drills never evict them from planner memory.
        prisma.task.findMany({
            where: { targetType: 'PlanMove', targetId: todayId, type: { in: HUNT_TYPES } },
            orderBy: { createdAt: 'asc' },
            select: { type: true, status: true, input: true, output: true, error: true }
        }),
        prisma.task.findMany({
            where: {
                type: { in: ['REBOOK', 'EVENT_HUNT', 'MINE_REASON', 'LAST_30_DAYS', 'DRILL_DOWN'] },
                status: { in: ['done', 'failed', 'cancelled'] },
                finishedAt: { gte: new Date(Date.now() - 14 * 86400000) }
            },
            orderBy: { finishedAt: 'desc' },
            take: 12,
            select: { type: true, status: true, output: true, error: true }
        }),
        prisma.booking.count({ where: { status: 'hot', startDate: { gte: new Date() } } }),
        require('./rebook').rebookList(prisma, (VALUE_PROP || {}).latestBookingDate)
    ]);

    const moveLines = todayMoves.map(m => {
        let inp = {}; try { inp = JSON.parse(m.input || '{}'); } catch (_) {}
        let said = m.error || '';
        try { said = (JSON.parse(m.output || '{}').summary) || said; } catch (_) {}
        return `- [${m.type} ${m.status}] ${inp.occasion || '?'} (${inp.date || 'no date'}): ${String(inp.hunt || '').slice(0, 110)}${said ? ` -> ${String(said).slice(0, 100)}` : ''}`;
    });
    const coveredBlock = moveLines.length
        ? `ALREADY COVERED IN TODAY'S WAVES (${moveLines.length} move(s) — DO NOT REPEAT these exact occasions/angles; advance to UNCOVERED dates, occasions, and regional/marquee events through TARGET DATES To, or genuinely fresh angles):\n${moveLines.join('\n')}\n`
        : '';
    const horizonBlock = opts.isFollowUpWave ? wave1HorizonBlock() : '';

    const lines = recentDrills.map(r => {
        let said = r.error || '';
        try { said = (JSON.parse(r.output || '{}').summary) || said; } catch (_) {}
        return `${r.type} ${r.status}: ${String(said || '(no summary)').slice(0, 140)}`;
    });
    const rbLine = rb.length
        ? `REBOOK applet already covers ${rb.length} exact-anniversary past clients (${rb.slice(0, 8).map(r => r.name).join(', ')}). Do NOT spend moves repeating those exact names; spend moves on NEW clients or cross-season buyers in the DB.\n`
        : '';
    return `${rbLine}${coveredBlock}${horizonBlock}hot leedz open now: ${hot}. Last ${lines.length} finished tasks (newest first):\n${lines.join('\n') || '(none yet)'}`;
}

async function buildPrompt(opts = {}) {
    const vp = VALUE_PROP || {};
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
        recent:     await recentFindings(opts)
    });
}

function parsePlan(raw) {
    const empty = { calendar: [], thisSeason: [], strategy: '', brainstorm: [], moves: [] };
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
        moves: list(o.moves).filter(m => m && REASON_KINDS.has(m.kind) && m.why && m.hunt)
            .map(m => ({
                kind: m.kind,
                occasion: String(m.occasion || '').trim(),
                date: /^\d{4}-\d{2}-\d{2}$/.test(String(m.date)) ? String(m.date) : '',
                why: String(m.why).trim(),
                hunt: String(m.hunt).trim()
            }))
    };
}

function daysAway(date) {
    const days = Math.round((new Date(date + 'T00:00:00Z') - new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')) / 86400000);
    return days < 0 ? `under way (began ${-days} days ago)` : days === 0 ? 'TODAY' : days === 1 ? 'tomorrow' : days < 14 ? `${days} days away` : `${days} days away (${Math.round(days / 7)} weeks)`;
}

function calendarLine(c) {
    return `- ${c.occasion} (${c.date}): ${daysAway(c.date)}`;
}

// One-time runtime hygiene: purge any legacy `reason:*` rows left over in Factlet
// from the retired ReasonGenerator so Factlet holds ONLY real harvested evidence.
async function purgeLegacyReasonFactlets(log) {
    const old = await prisma.factlet.findMany({
        where: { source: { startsWith: 'reason:' } },
        select: { id: true }
    });
    if (!old.length) return 0;
    const ids = old.map(f => f.id);
    await prisma.task.updateMany({
        where: { targetType: 'Factlet', targetId: { in: ids }, status: 'ready' },
        data: { status: 'cancelled', error: 'migrated_to_daily_planner', finishedAt: new Date() }
    });
    const del = await prisma.factlet.deleteMany({ where: { id: { in: ids } } });
    if (del.count) log(`ONTOLOGY CLEANUP: removed ${del.count} legacy reason:* row(s) from Factlet (Factlet now holds external evidence only).`);
    return del.count;
}

// Fetch today's planned move Tasks (excludes the REBOOK scan task).
async function getTodayPlanMoveTasks(planId = todayPlanTargetId(), opts = {}) {
    const rows = await prisma.task.findMany({
        where: {
            targetType: 'PlanMove',
            targetId: planId,
            type: { in: HUNT_TYPES }
        },
        orderBy: { createdAt: 'asc' }
    });
    if (opts && opts.allBatches) return rows;
    // If replan happened today, keep only the newest batch (batchId in input).
    let latestBatch = null;
    for (const r of rows) {
        try {
            const inp = JSON.parse(r.input || '{}');
            if (inp.batchId) latestBatch = inp.batchId;
        } catch (_) {}
    }
    if (!latestBatch) return rows;
    return rows.filter(r => {
        try { return JSON.parse(r.input || '{}').batchId === latestBatch; } catch (_) { return false; }
    });
}

async function getTodayPlanStats(planId = todayPlanTargetId()) {
    const rows = await getTodayPlanMoveTasks(planId, { allBatches: true });
    const batches = [];
    const seen = new Set();
    for (const r of rows) {
        let bid = '_';
        try { bid = JSON.parse(r.input || '{}').batchId || '_'; } catch (_) {}
        if (!seen.has(bid)) { seen.add(bid); batches.push(bid); }
    }
    const latestBatch = batches.length ? batches[batches.length - 1] : null;
    const isTerminal = (t) => ['done', 'failed', 'cancelled'].includes(t.status);
    const isFailed = (t) => ['failed', 'cancelled'].includes(t.status);
    const current = latestBatch ? rows.filter(r => {
        try { return (JSON.parse(r.input || '{}').batchId || '_') === latestBatch; } catch (_) { return false; }
    }) : rows;
    return {
        waves: batches.length,
        totalMoves: rows.length,
        totalDone: rows.filter(isTerminal).length,
        totalFailed: rows.filter(isFailed).length,
        waveTotal: current.length,
        waveDone: current.filter(isTerminal).length
    };
}

let _adoptedLogDate = null;
function hasPlanWrittenToday() {
    try {
        const f = planFile();
        if (!f || !fs.existsSync(f)) return false;
        const txt = fs.readFileSync(f, 'utf8');
        return /^## \d{2}:\d{2} -- today's plan/m.test(txt);
    } catch (_) {
        return false;
    }
}

// Stage 1 entry point called by pipelinePlanTasks.
async function planDailyTasks(ctx) {
    const { suppressed, logInfo, onTaskCreated } = ctx;
    const log = logInfo || (() => {});
    const today = todayIsoLocal();
    const planId = `plan:${today}`;
    const forced = _replan;

    await purgeLegacyReasonFactlets(log);

    const existingMoves = await getTodayPlanMoveTasks(planId);
    let planned = 0;

    const hasTodayPlan = existingMoves.length > 0 || hasPlanWrittenToday();
    let isFollowUpWave = false;

    if (!forced && hasTodayPlan) {
        // Current wave still has queued/running moves -> adopt and keep running them.
        const openNow = existingMoves.filter(t => t.status === 'ready' || t.status === 'claimed').length;
        if (openNow > 0) {
            for (const t of OUTBOUND_LANES) suppressed.add(t);
            return { planned: 0, open: openNow };
        }
        // Finish open vertical DRILL_DOWNs from this wave before planning the next wave.
        const openDrills = await prisma.task.count({ where: { type: 'DRILL_DOWN', status: { in: ['ready', 'claimed'] } } });
        if (openDrills > 0) {
            return { planned: 0, open: 0 };
        }
        // Wave + vertical drills finished -> auto-continue with a fresh wave on `hunter` (Haiku, ~$0.008)
        // so unattended/overnight runs NEVER stall or go idle, while Opus (`reason`) only runs once per day
        // (or on explicit user `replan`).
        isFollowUpWave = true;
        log(`PLAN: wave finished (${existingMoves.length} moves + drills done) — auto-planning next continuous wave.`);
    }

    if (!forced && Date.now() - _failAt < 10 * 60000) {
        return { planned: 0, open: 0 };
    }

    const planRole = isFollowUpWave ? 'hunter' : 'reason';
    const raw = await llmComplete(await buildPrompt({ isFollowUpWave }), RUNTIME_CONFIG, 14000, planRole);
    const plan = parsePlan(raw);
    if (!plan.moves.length) {
        _failAt = Date.now();
        _replan = false;
        log(raw === null
            ? 'PLAN: planner LLM did not answer; retrying in 10 minutes.'
            : `PLAN: planner JSON unusable (${String(raw).length} chars); retrying in 10 minutes.`);
        return { planned: 0, open: 0 };
    }

    const vp = VALUE_PROP || {};
    const { banText } = require('./classification');
    const banned = (vp.bannedTerms || []).map(banText).filter(Boolean);
    const activeMoves = plan.moves.filter(m => {
        if (m.date && vp.earliestBookingDate && m.date < vp.earliestBookingDate) {
            log(`PLAN: skipped move "${m.occasion}" (date ${m.date} before TARGET DATES From ${vp.earliestBookingDate}).`);
            return false;
        }
        if (m.date && vp.latestBookingDate && m.date > vp.latestBookingDate) {
            log(`PLAN: skipped move "${m.occasion}" (date ${m.date} after TARGET DATES To ${vp.latestBookingDate}).`);
            return false;
        }
        if (!banned.length) return true;
        const hay = banText(`${m.occasion} ${m.why} ${m.hunt}`);
        const hit = banned.find(b => hay.includes(b));
        if (hit) {
            log(`PLAN: skipped move "${m.occasion}" (matches banned term "${hit}" in BLACKLIST/VALUE_PROP).`);
            return false;
        }
        return true;
    });
    if (!activeMoves.length) {
        _failAt = Date.now();
        _replan = false;
        log('PLAN: all planned moves fell outside TARGET DATES or matched banned terms; retrying in 10 minutes.');
        return { planned: 0, open: 0 };
    }

    // Cancel any unstarted PlanMove tasks from an older plan / earlier today before queuing the new batch.
    await prisma.task.updateMany({
        where: { targetType: 'PlanMove', status: 'ready' },
        data: { status: 'cancelled', error: forced ? 'replanned' : 'new_day_plan', finishedAt: new Date() }
    });
    _replan = false;

    const batchId = Date.now().toString(36);

    // 1. Enqueue REBOOK Applet via LIFO (max priority, procedural 0-token scan of past paid anniversaries).
    const rbTask = await enqueueLIFO('REBOOK', {
        sessionId: ctx.sessionId || null,
        targetType: 'PlanMove',
        targetId: planId,
        input: { planDate: today, batchId, action: 'scan' }
    });
    if (rbTask && typeof onTaskCreated === 'function') onTaskCreated('REBOOK', rbTask);

    // 2. Enqueue each daily hunt directly as a Task row via FIFO (no Factlet rows!).
    for (let i = 0; i < activeMoves.length; i++) {
        const m = activeMoves[i];
        const type = hunterForKind(m.kind);
        const input = {
            planDate: today,
            batchId,
            moveIndex: i + 1,
            kind: m.kind,
            occasion: m.occasion,
            date: m.date,
            why: m.why,
            hunt: m.hunt,
            ...(type === 'LAST_30_DAYS' ? { topic: m.hunt } : {})
        };
        const row = await enqueueFIFO(type, {
            sessionId: ctx.sessionId || null,
            targetType: 'PlanMove',
            targetId: planId,
            input
        });
        if (row) {
            planned++;
            if (typeof onTaskCreated === 'function') onTaskCreated(type, row);
            log(`PLAN [${i + 1}/${activeMoves.length}] ${kindLabel(m.kind)}: ${m.why.slice(0, 150)}`);
        }
    }

    // 3. Write human-readable daily plan to logs/planner_<date>.md.
    const todayUtc = new Date().toISOString().slice(0, 10);
    const calFloor = (vp.earliestBookingDate && vp.earliestBookingDate > todayUtc) ? vp.earliestBookingDate : todayUtc;
    const moveLine = (m, i) => `${i + 1}. **${m.occasion || 'Any time'}${m.date ? ` (${m.date}, ${daysAway(m.date)})` : ''}** [${kindLabel(m.kind)}]\n   - Why: ${m.why}\n   - Task: ${m.hunt}`;
    appendPlan([
        `## ${hhmm()} -- today's plan`,
        'Goal: HOT LEEDZ. A named decision-maker, a dated event inside the target dates, and a demand signal: someone asking now, or evidence that stacks into a prediction. Never a guess without evidence.',
        `Target dates: ${vp.earliestBookingDate || 'any'} to ${vp.latestBookingDate || 'any'}.`,
        '',
        '### Calendar',
        ...plan.calendar.filter(c => c.date >= calFloor && (!vp.latestBookingDate || c.date <= vp.latestBookingDate)).sort((a, b) => a.date.localeCompare(b.date)).map(calendarLine),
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
        `### Today's moves (each one is a directly queued Task + REBOOK applet; ${planned} moves)`,
        ...activeMoves.map(moveLine)
    ].join('\n'));

    if (planned > 0) {
        for (const t of OUTBOUND_LANES) suppressed.add(t);
    }
    return { planned, open: planned };
}

module.exports = {
    planDailyTasks,
    replan,
    todayIsoLocal,
    todayPlanTargetId,
    getTodayPlanMoveTasks,
    getTodayPlanStats,
    kindLabel,
    hunterForKind
};
