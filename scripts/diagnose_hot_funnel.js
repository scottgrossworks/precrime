// diagnose_hot_funnel.js -- READ-ONLY. Answers "why are there 0 hot leedz?"
// Replays classification.classify() over every live booking and tallies exactly
// which hot prerequisite is missing, then reports the task-queue state that
// decides whether the judge ever gets to run at all. Writes nothing.
//
//   node scripts/diagnose_hot_funnel.js
'use strict';

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'precrime_config.json'), 'utf8'));
process.env.DATABASE_URL = 'file:' + cfg.databaseFile;

const { prisma } = require(path.join(ROOT, 'server/mcp/db'));
const classification = require(path.join(ROOT, 'server/mcp/classification'));
const value_prop = require(path.join(ROOT, 'server/mcp/value_prop'));
const SCORING = require(path.join(ROOT, 'DOCS/SCORING.json'));

const VP = value_prop.parse(fs.readFileSync(path.join(ROOT, 'DOCS/VALUE_PROP.md'), 'utf8'));

(async () => {
    const now = Date.now();

    // ---- 1. status buckets ----
    const byStatus = await prisma.booking.groupBy({ by: ['status'], _count: { _all: true } });
    console.log('=== BOOKINGS BY STATUS ===');
    for (const r of byStatus.sort((a, b) => b._count._all - a._count._all)) {
        console.log(`  ${String(r.status).padEnd(12)} ${r._count._all}`);
    }

    // ---- 2. how many are even in play (future-dated, not terminal) ----
    const total = await prisma.booking.count();
    const future = await prisma.booking.count({ where: { startDate: { gte: new Date() } } });
    const past = await prisma.booking.count({ where: { startDate: { lt: new Date() } } });
    const dateless = await prisma.booking.count({ where: { startDate: null } });
    console.log(`\n=== DATE POSTURE (all ${total} bookings) ===`);
    console.log(`  future-dated : ${future}   <- ONLY these can ever go hot`);
    console.log(`  past-dated   : ${past}`);
    console.log(`  dateless     : ${dateless}`);

    // ---- 3. replay classify() over every non-terminal future/dateless booking ----
    const rows = await prisma.booking.findMany({
        where: { status: { notIn: ['booked', 'contacted'] } },
        include: { client: true }
    });
    const opts = {
        futureMinHours: (SCORING.classification && SCORING.classification.futureMinHours) ?? 12,
        mode: (cfg.defaultBookingAction === 'leedz_api') ? 'marketplace' : 'outreach',
        defaultTrade: VP.trade || '',
        genericEmailPrefixes: (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [],
        bannedTerms: VP.bannedTerms || [],
        serviceZipPrefixes: VP.serviceZipPrefixes || [],
        orgNameTokens: (SCORING.classification && SCORING.classification.orgNameTokens) || [],
        now
    };

    const missTally = new Map();
    const coldTally = new Map();
    let eligible = 0, brewing = 0, coldN = 0;
    const eligibleRows = [];
    for (const b of rows) {
        const r = classification.classify(b.client, b, opts);
        if (r.state === 'cold') { coldN++; coldTally.set(r.reason, (coldTally.get(r.reason) || 0) + 1); continue; }
        if (r.state === 'hot_eligible') { eligible++; eligibleRows.push(b); continue; }
        brewing++;
        for (const m of r.missing) missTally.set(m, (missTally.get(m) || 0) + 1);
    }

    console.log(`\n=== PROCEDURAL GATE (classify) over ${rows.length} non-terminal bookings ===`);
    console.log(`  hot_eligible (reaches the LLM judge) : ${eligible}`);
    console.log(`  brewing (blocked before the judge)   : ${brewing}`);
    console.log(`  cold                                 : ${coldN}`);

    console.log(`\n=== WHY THE ${brewing} BREWING ARE BLOCKED (missing prerequisite, one booking can miss several) ===`);
    for (const [k, v] of [...missTally].sort((a, b) => b[1] - a[1])) {
        console.log(`  ${String(k).padEnd(32)} ${v}   (${(v * 100 / brewing).toFixed(1)}%)`);
    }
    console.log(`\n=== COLD REASONS ===`);
    for (const [k, v] of [...coldTally].sort((a, b) => b[1] - a[1])) console.log(`  ${String(k).padEnd(32)} ${v}`);

    // ---- 3b. how close is the brewing pool? distribution of missing-count ----
    const closeness = new Map();
    for (const b of rows) {
        const r = classification.classify(b.client, b, opts);
        if (r.state !== 'brewing') continue;
        closeness.set(r.missing.length, (closeness.get(r.missing.length) || 0) + 1);
    }
    console.log(`\n=== HOW CLOSE IS THE BREWING POOL (# of missing prerequisites) ===`);
    for (const [k, v] of [...closeness].sort((a, b) => a[0] - b[0])) {
        console.log(`  missing ${k} field(s): ${v}`);
    }

    if (eligibleRows.length) {
        console.log(`\n=== THE ${eligibleRows.length} HOT-ELIGIBLE (these DID reach the LLM judge and it said no) ===`);
        for (const b of eligibleRows.slice(0, 20)) {
            console.log(`  ${b.id}  ${String(b.title || '').slice(0, 50)} | ${b.startDate ? new Date(b.startDate).toISOString().slice(0, 10) : '-'} | ${b.client && b.client.email}`);
        }
    }

    // ---- 4. task queue: is the judge even being dispatched? ----
    const tasks = await prisma.task.groupBy({ by: ['type', 'status'], _count: { _all: true } });
    console.log(`\n=== TASK QUEUE (type x status) ===`);
    const t = {};
    for (const r of tasks) { (t[r.type] = t[r.type] || {})[r.status] = r._count._all; }
    for (const type of Object.keys(t).sort()) console.log(`  ${type.padEnd(22)} ${JSON.stringify(t[type])}`);

    const mineOpen = (t.MINE_REASON && ((t.MINE_REASON.ready || 0) + (t.MINE_REASON.claimed || 0))) || 0;
    console.log(`\n  MINE_REASON open (ready+claimed) = ${mineOpen}  -> ${mineOpen > 0 ? 'MINING LANE ACTIVE: conductor dispatches ONLY mining; all other spawned work is blocked.' : 'mining lane drained; normal dispatch.'}`);

    // ---- 5. dossier depth -- the judge's only evidence source ----
    const withDossier = await prisma.client.count({ where: { NOT: { dossier: null } } });
    const clients = await prisma.client.count();
    console.log(`\n=== JUDGE EVIDENCE SUPPLY ===`);
    console.log(`  clients with ANY dossier text : ${withDossier} / ${clients}`);
    const fl = await prisma.factlet.count();
    console.log(`  factlets total                : ${fl}`);

    await prisma.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
