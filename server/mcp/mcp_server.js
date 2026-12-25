/**
 * PRE-CRIME -- MCP SERVER (3 workflow tools)
 *
 * JSON-RPC server exposing 3 tools: pipeline, find, trades.
 * Collapses 22 CRUD tools into workflow-level operations.
 * Queries deployment SQLite directly via PrismaClient. No HTTP server.
 *
 * See DOCS/MCP_REWRITE.md for design rationale.
 *
 * @version 1.0.0
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Procedural cold/brewing/hot gates and the VALUE_PROP parser live in their own
// pure, unit-tested helper modules (see classification.test.js / value_prop.test.js).
const classification = require('./classification');
const verify = require('./verify');
const valueProp = require('./value_prop');

// All logging utilities live in logging.js. Required FIRST (before any code path
// that logs) because requiring it installs the crash-visibility console.error
// tee + uncaught/unhandled handlers and sets up the structured log file.
const { logInfo, logWarn, logError, summarizeToolArgs } = require('./logging');

const PRECRIME_ROOT = path.resolve(__dirname, '..', '..');

// DATABASE_URL must be set BEFORE requiring PrismaClient.
// PrismaClient's require() triggers dotenv loading which can set DATABASE_URL
// from a stale .env file. Setting it here first prevents that.
if (process.env.DATABASE_URL) {
    // If env var exists but has a relative path, resolve from project root
    let raw = process.env.DATABASE_URL.replace(/^"/, '').replace(/"$/, '');
    const filePath = raw.replace(/^file:/, '');
    if (!path.isAbsolute(filePath)) {
        const resolved = path.resolve(PRECRIME_ROOT, filePath);
        process.env.DATABASE_URL = 'file:' + resolved;
    }
} else {
    // No env var at all -- default to data/myproject.sqlite
    process.env.DATABASE_URL = 'file:' + path.resolve(PRECRIME_ROOT, 'data', 'myproject.sqlite');
}

// Final safety: verify the resolved DB file actually exists
const resolvedDbPath = process.env.DATABASE_URL.replace(/^file:/, '');
if (!fs.existsSync(resolvedDbPath)) {
    const fallback = path.resolve(PRECRIME_ROOT, 'data', 'myproject.sqlite');
    console.error(`[MCP] WARNING: DB not found at ${resolvedDbPath}`);
    if (fs.existsSync(fallback)) {
        console.error(`[MCP] Falling back to ${fallback}`);
        process.env.DATABASE_URL = 'file:' + fallback;
    } else {
        console.error(`[MCP] FATAL: No database found. Expected: ${resolvedDbPath}`);
        process.exit(1);
    }
}

// Runtime/API config (Subproject 10). Optional file; loader returns defaults
// if absent so the server still boots during the transition.
const { PRECRIME_CONFIG, RUNTIME_CONFIG, VALUE_PROP, SCORING, PROMPTS, CHROME_SCRAPE_ACTIVE, BLACKLIST_PATH } = require('./runtime');

// Unified Daily Strategist -> Task Queue (2026-12-15): replaces ReasonGenerator + ReasonPlanner.
const { planDailyTasks, replan: replanDaily, todayPlanTargetId, getTodayPlanMoveTasks, getTodayPlanStats, hunterForKind } = require('./DailyPlanner');
const { appendPlan, hhmm } = require('./planLog');

// DATABASE_URL is now guaranteed to be a `file:` URL pointing at an existing DB
// (the safety block above falls back or exits). dbPath is reused in startup logs.
const dbPath = process.env.DATABASE_URL.replace(/^file:/, '');
// LLM key check: conductor workers make LLM calls; fail fast rather than
// silently erroring on every task.
(function checkLlmKey() {
    const provider = (PRECRIME_CONFIG.llm && PRECRIME_CONFIG.llm.provider) || 'openrouter';
    const keyMap = {
        openai:     process.env.OPENAI_API_KEY,
        anthropic:  process.env.ANTHROPIC_API_KEY,
        openrouter: process.env.OPENROUTER_API_KEY,
    };
    const key = keyMap[provider.toLowerCase()];
    if (key === undefined) {
        console.error(`[MCP] FATAL: Unknown llm.provider "${provider}" in precrime_config.json.`);
        console.error('[MCP]   Expected one of: openai, anthropic, openrouter.');
        process.exit(1);
    }
    if (!key) {
        console.error(`[MCP] FATAL: apiKeys.${provider} is empty in precrime_config.json.`);
        console.error(`[MCP]   The MCP server cannot make LLM calls without a key.`);
        console.error(`[MCP]   Fill in apiKeys.${provider} and restart.`);
        process.exit(1);
    }
    console.error('[MCP] Web search + page reads run through Chrome only (bridge on :12306).');
})();

// Prisma singleton lives in db.js (one instance shared with conductor.js).
// DATABASE_URL is already set above -- db.js picks it up at require() time.
const { prisma, createTaskRow, enqueueFIFO, enqueueLIFO } = require('./db');
// Markdown is the single source of truth for scrape sources. The store owns the
// per-channel files + an ephemeral in-memory index and is the sole writer.
const { createSourceStore } = require('./sourceStore');
const sourceStore = createSourceStore({ root: PRECRIME_ROOT });
const { startConductor, armConductor, conductorStatus, wakeConductor, awaitTask, notifyTaskSettled } = require('./conductor');
const dates = require('./dates');
const { resolveEventDates, normalizeBookingDatesForSave } = dates;
const { createSuccessResponse, createUserVisibleResponse, createErrorResponse, safeJson } = require('./responses');
console.error(`[MCP] Database: ${dbPath}`);

// ============================================================================
// MCP PROTOCOL HANDLERS
// ============================================================================

function handleInitialize(id) {
    logInfo('Handling MCP initialize request');
    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: {
                name: "precrime",
                version: "1.0.0"
            }
        }
    };
}

const { TOOL_DEFS, scopedToolDefs } = require('./toolDefs');

function handleToolsList(id, scope) {
    // scope comes from ?scope=<taskType> on the worker's connection URL (set by the
    // conductor per task type). No/unknown scope => full TOOL_DEFS (orchestrator, claude).
    const tools = scopedToolDefs(scope);
    logInfo(`Handling tools/list request (${tools.length} tools${scope ? `, scope=${scope}` : ''})`);
    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            tools: tools
        }
    };
}

// ============================================================================
// SCORING / JUDGE CORE -- extracted to factlets.js
// ============================================================================
// The in-process judge: factlet scoring, client/booking target scoring, the LLM
// promote-gate, and demand-term matching. Imported by the SAME names so the ~30
// call sites across this file resolve unchanged. judgeAffected and
// computeNearHotBookings stay here (orchestration) and call these primitives.
const {
    isGenericEmail,
    getFactletStaleDays,
    findLiveFactletsForClient,
    computeClientScore,
    computeBookingTargetScore,
    gateContainerVendor,
    classifyBookingProcedural,
    bookingActionToMode,
    factletMentionsValueProp,
    collectValuePropDemandTerms,
    normalizeDemandText,
    VALUE_PROP_TOKEN_STOPWORDS,
} = require('./factlets');

// ============================================================================
// PIPELINE TOOL HANDLER
// ============================================================================

// Defaults for response trimming (see clipClientForResponse).
const DEFAULT_DOSSIER_LIMIT = 2000;
const DEFAULT_FACTLET_LIMIT = 8;

/**
 * Tail-clip dossier and cap factlet array to keep response payloads tight.
 * The model rarely needs the full historical dossier on every turn — recent
 * entries are usually all that matters. Cutting here saves significant
 * tokens per `next` call, especially after a client has been enriched many
 * times.
 *
 * dossierLimit / factletLimit args, when passed, override the defaults.
 * Pass 0 to disable a cap (return full content). Pass undefined for default.
 */
function clipClientForResponse(client, dossierLimit, factletLimit) {
    if (!client || typeof client !== 'object') return client;

    const dLimit = (dossierLimit === undefined) ? DEFAULT_DOSSIER_LIMIT : Number(dossierLimit);
    const fLimit = (factletLimit === undefined) ? DEFAULT_FACTLET_LIMIT : Number(factletLimit);

    const out = { ...client };
    const meta = {};

    if (dLimit > 0 && typeof out.dossier === 'string' && out.dossier.length > dLimit) {
        const tail = out.dossier.slice(-dLimit);
        // Try to start at a clean line boundary so timestamped entries stay readable
        const nlIdx = tail.indexOf('\n');
        const clipped = (nlIdx > 0 && nlIdx < dLimit - 200) ? tail.slice(nlIdx + 1) : tail;
        out.dossier = `[...older dossier truncated, showing last ${clipped.length} chars]\n${clipped}`;
        meta.dossierFullLength = client.dossier.length;
        meta.dossierTruncated = true;
    }

    if (Array.isArray(out.factlets) && fLimit > 0 && out.factlets.length > fLimit) {
        meta.factletsFullCount = out.factlets.length;
        meta.factletsLimited = true;
        out.factlets = out.factlets.slice(0, fLimit); // already ordered desc by appliedAt
    }

    if (Object.keys(meta).length > 0) out._clipped = meta;
    return out;
}

// NO EMAIL THAT WAS NEVER SEEN (2026-12-11). A drill saved kevinarouse@msn.com four seconds
// after an empty search; no page it read had it, and it became the day's only "hot" leed. A
// worker's save may set a client email only if that address was written out in something this
// task was shown: a search result, a page, a record, its own task input, or the client's
// current email. Otherwise the email is dropped from the save and the worker is told why.
// Goose workers only: every page and search they see passes through this server (the web
// helper reads through this server's Chrome actions). Claude workers (precrime.bat) have their own web
// tools the server never sees, and SCRAPE_SOURCE reads pages through its shell, so neither is
// gated: the gate would refuse addresses they really read.
const EMAIL_GATE = !/claude/i.test(process.env.PRECRIME_WORKER_BIN || '');
async function gateSavedEmail(taskId, args) {
    const patch = args.patch;
    if (!patch || typeof patch !== 'object' || typeof patch.email !== 'string' || !patch.email.includes('@')) return null;
    const email = patch.email.trim().toLowerCase();
    const spendMod = require('./spend');
    if (spendMod.sawEmail(taskId, email)) return null;
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { input: true } }).catch(() => null);
    if (task && spendMod.emailsIn(typeof task.input === 'string' ? task.input : JSON.stringify(task.input)).includes(email)) return null;
    if (args.id) {
        const c = await prisma.client.findUnique({ where: { id: String(args.id) }, select: { email: true } }).catch(() => null);
        if (c && c.email && c.email.trim().toLowerCase() === email) return null;
    }
    delete patch.email;
    logInfo(`email gate: task ${taskId} tried to save ${email}, never seen in anything the task read -- refused.`);
    // Do NOT force-close the task via completeTask when an email was refused: keep it open
    // so the worker can browse the source URL to verify the address on-page or pivot to another trail.
    if (args.completeTask && typeof args.completeTask === 'object') {
        delete args.completeTask;
    }
    const left = Object.keys(patch).some(k => patch[k] !== null && patch[k] !== undefined && patch[k] !== '');
    if (!left) {
        return { errorOnly: `EMAIL REFUSED: ${email} was not saved because it is not in any page, search, or record read in this task. Call browse / web_read_page on the page containing it (or hunt another angle) before saving and completing.` };
    }
    return { warning: `EMAIL REFUSED: ${email} was not saved (other fields saved, task still open). Browse the source page directly to verify the address or keep searching before calling complete_task.` };
}

// RUN STATE, FIRST LINE OF THE STATUS REPORT.
// Tells the user plainly what PRECRIME is doing right now (active workers, idle/done,
// paused, or stopped) — never claims "RUNNING" when today's plan is finished and empty.
function runStateLine(c, ctx) {
    const at = (ms) => hhmm(new Date(ms));
    const q = (ctx && ctx.realQueued) || 0;
    const planDone = (ctx && ctx.planDone) || 0;
    const planTotal = (ctx && ctx.planTotal) || 0;
    if (!c) return 'NOT RUNNING — say "run the workflow" to start.';
    if (c.halted) return `STOPPED${c.haltedAt ? ' ' + at(c.haltedAt) : ''}: ${c.haltReason}. Fix that, then restart Goose.`;
    if (!c.armed) {
        if (c.stopReason) return `STOPPED ${at(c.stoppedAt)}: ${c.stopReason}. Say "run the workflow" to continue.`;
        return 'NOT RUNNING — say "run the workflow" to start.';
    }
    if (c.resting && /^user pause/.test(c.restReason || '')) {
        return `PAUSED until ${at(Date.now() + c.restRemainingSec * 1000)} — say "resume" to continue.`;
    }
    if (c.resting) {
        return `RESTING until ${at(Date.now() + c.restRemainingSec * 1000)} (${c.restReason}) — resumes automatically.`;
    }
    const active = Array.isArray(c.workers) ? c.workers : [];
    if (c.running > 0) {
        const desc = active.map(w => `${w.type}${w.task ? ` (${String(w.task).slice(0, 38)})` : ''}${w.elapsedSec != null ? ` ${w.elapsedSec}s` : ''}`).join(' · ');
        return `WORKING (${c.running} active): ${desc || 'running'}`;
    }
    if (c.listOnly) return `WORKING ON LIST: ${q} area(s) left.`;
    if (q > 0) return `WORKING: ${q} task(s) queued, starting next worker...`;
    if (planTotal > 0 && planDone >= planTotal) {
        return `WORKING: wave finished (${planDone}/${planTotal} moves) — queuing next wave...`;
    }
    return 'WORKING: queuing next wave...';
}

async function handlePipeline(id, params) {
    const args = params.arguments || {};
    // Defensive default: if the model calls pipeline() with no action or
    // action=undefined, treat it as status. Beats erroring for what is almost
    // always "show me where things stand."
    let action = args.action;
    if (action === undefined || action === null || action === 'undefined' || action === '') {
        action = 'status';
    }

    logInfo(`pipeline action=${action} args=${JSON.stringify(summarizeToolArgs(args))}`);

    // 3-min save-or-terminate watchdog runs on every read-style action.
    // Save itself is the way OUT of termination, so we don't watchdog it.
    const READ_ACTIONS = new Set(['status', 'next', 'rescore']);
    if (READ_ACTIONS.has(action)) {
        const wd = await enforceSessionWatchdog(id);
        if (wd.terminated) return wd.errorResponse;
    }

    switch (action) {
        case 'status':         return await pipelineStatus(id, { ...args, _worker: params._worker });
        case 'configure':      return await pipelineConfigure(id, args.patch || {});
        case 'get_config':     return await pipelineGetConfig(id, args);
        case 'get_task':       return await pipelineGetTask(id, args);
        case 'next':           return await pipelineNext(id, args.entity || 'client', args.criteria || {}, args.dossierLimit, args.factletLimit);
        case 'save': {
            const saveRes = await pipelineSave(id, args.id, args.patch || {}, args.session_id || null, args.judge !== false, args.factletId || null, params._worker || null);
            // Half B: fold the terminal complete_task INTO this save to delete a whole worker
            // turn (the trailing complete_task round-trip). On a SUCCESSFUL save, if the worker
            // passed `completeTask`, mark the task terminal now (reuse pipelineCompleteTask).
            // Multi-save workers pass completeTask ONLY on their FINAL save. If the save errored,
            // do NOT complete — the worker's sad path calls complete_task explicitly. Sequential,
            // not one transaction: if complete fails, the task stays claimed and the conductor's
            // hung-worker timeout reaps it (existing safety net).
            if (args.completeTask && !(saveRes && saveRes.error)) {
                const ct = args.completeTask;
                // Server-side id-derivation: guarantee the JUDGE_AFFECTED sweep sees the client +
                // booking this save just created/affected, even when the worker (which cannot know
                // a server-generated id) omits them from completeTask.output. Merge the save's own
                // affectedClientIds/affectedBookingIds in. This is what lets create-then-complete
                // skills (apply-factlet) fold their completion instead of spending a second turn.
                const out = Object.assign({}, ct.output);
                try {
                    const saved = JSON.parse(saveRes.result.content[0].text);
                    const merge = (key, extra) => {
                        if (!Array.isArray(extra) || !extra.length) return;
                        out[key] = [...new Set([...(Array.isArray(out[key]) ? out[key] : []), ...extra])];
                    };
                    merge('clientIds', saved.affectedClientIds);
                    merge('bookingIds', saved.affectedBookingIds);
                } catch (_) { /* non-standard save payload -> keep worker-supplied output as-is */ }
                const ctRes = await pipelineCompleteTask(id, {
                    taskId: ct.taskId, status: ct.status || 'done', output: out, error: ct.error
                });
                if (ctRes && ctRes.error) logWarn(`save+completeTask: complete failed for task ${ct.taskId}: ${ctRes.error.message || ctRes.error}`);
            }
            return saveRes;
        }
        case 'judge_affected': return await pipelineJudgeAffected(id, args);
        case 'plan_tasks':
            // "SHOW THE PLAN" GOES TO THE PLAN (2026-12-11). The chat model answered "show the plan"
            // with plan_tasks focus:none three times and printed the status report instead. Every
            // real plan_tasks call (the first-turn seed, "run the workflow", hot_only) carries a
            // mode or a targetHot; one from the user's chat with neither is a request to SEE the
            // plan, so it gets the plan on screen. Workers and the conductor never reach this.
            if (!params._worker && !args.mode && args.targetHot === undefined) {
                return await handlePipeline(id, { ...params, arguments: { action: 'plan', verbose: args.verbose, replan: args.replan } });
            }
            return await pipelinePlanTasks(id, args);
        case 'enqueue':        return await pipelineEnqueue(id, { ...args, _worker: params._worker || null });
        case 'research_list':  return await pipelineResearchList(id, args);
        case 'list_row':       return await pipelineListRow(id, args);
        case 'claim_task':     return await pipelineClaimTask(id, args);
        case 'complete_task':  return await pipelineCompleteTask(id, args);
        case 'tasks':          return await pipelineTasks(id, args);
        case 'recycler':       return await pipelineRecycler(id, args);
        case 'delete':         return await pipelineDelete(id, args);
        case 'rescore':        return await pipelineRescore(id, args.scope || 'all', args.procedural === true);
        case 'resolve_dates':  return createSuccessResponse(id, JSON.stringify(await resolveEventDates(args), null, 2));
        case 'share_booking': {
            const rawShare = args.bookingId ? [args.bookingId] : (Array.isArray(args.bookingIds) ? args.bookingIds : []);
            const expanded = expandLastRows(rawShare);
            if (expanded.missingRows.length) {
                return createErrorResponse(id, -32602, `Row ${expanded.missingRows.join(', ')} is not in the last table shown. Run status or find first, then share by row.`);
            }
            const shareList = expanded.ids.length ? expanded.ids : (args.bookingId ? [args.bookingId] : []);
            if (shareList.length > 1) {
                const results = [];
                for (const bid of shareList) {
                    const sub = await pipelineShareBooking(id, { ...args, bookingId: bid, bookingIds: undefined });
                    const txt = sub?.result?.content?.[0]?.text || sub?.error?.message || '';
                    try { results.push(JSON.parse(txt)); } catch (_) { results.push({ bookingId: bid, raw: txt }); }
                }
                return createSuccessResponse(id, JSON.stringify({ mode: args.mode || 'draft', count: results.length, results }, null, 2));
            }
            let resolvedId = shareList[0];
            if (resolvedId) {
                const isBk = await prisma.booking.findUnique({ where: { id: resolvedId }, select: { id: true } });
                if (!isBk) {
                    const isCl = await prisma.client.findUnique({ where: { id: resolvedId }, select: { company: true, name: true } });
                    if (isCl) {
                        return createSuccessResponse(id, JSON.stringify({
                            mode: args.mode || 'draft',
                            posted: false,
                            error: 'warm_outreach_no_event',
                            hint: `${isCl.company || isCl.name || resolvedId} is a WARM outreach client with no specific dated event yet — draft outreach instead; only HOT event leedz with date/time/location can be shared.`
                        }, null, 2));
                    }
                    // Name/substring lookup fallback (e.g. bookingId="Camp Dror"): match non-dismissed future booking (incl. posted leedId for reshare).
                    const q = String(resolvedId).trim();
                    const matches = await prisma.booking.findMany({
                        where: {
                            status: { notIn: ['booked', 'expired'] },
                            OR: [{ sharedTo: null }, { sharedTo: 'leedz_api' }],
                            AND: [{ OR: [{ title: { contains: q } }, { client: { is: { name: { contains: q } } } }, { client: { is: { company: { contains: q } } } }] }]
                        },
                        orderBy: { startDate: 'asc' },
                        take: 2,
                        select: { id: true }
                    });
                    if (matches.length === 1) resolvedId = matches[0].id;
                }
            }
            const nextArgs = resolvedId ? { ...args, bookingId: resolvedId } : args;
            return await pipelineShareBooking(id, nextArgs);
        }
        case 'dismiss_booking': {
            const rawList = Array.isArray(args.bookingIds) ? args.bookingIds : (args.bookingId ? [args.bookingId] : []);
            const expanded = expandLastRows(rawList);
            if (expanded.missingRows.length) {
                return createErrorResponse(id, -32602, `Rows ${expanded.missingRows.join(', ')} are not in the last table shown. Run status or find first, then dismiss by row.`);
            }
            if (!expanded.ids.length) return await pipelineDismissBooking(id, args);
            const foundBks = await prisma.booking.findMany({ where: { id: { in: expanded.ids } }, select: { id: true } });
            const bkSet = new Set(foundBks.map(b => b.id));
            const bkIds = expanded.ids.filter(x => bkSet.has(x));
            const clIds = expanded.ids.filter(x => !bkSet.has(x));
            let clDismissed = 0;
            if (clIds.length) {
                const upd = await prisma.client.updateMany({ where: { id: { in: clIds } }, data: { draftStatus: 'dismissed' } });
                clDismissed = upd.count;
            }
            if (bkIds.length && !clIds.length) {
                return await pipelineDismissBooking(id, { ...args, bookingIds: bkIds });
            }
            if (!bkIds.length && clIds.length) {
                return createUserVisibleResponse(id, `Dismissed ${clDismissed} warm outreach client(s) from the ready list.`);
            }
            const bkRes = await pipelineDismissBooking(id, { ...args, bookingIds: bkIds });
            const bkMsg = (bkRes && bkRes.result && bkRes.result.content && bkRes.result.content[0] && bkRes.result.content[0].text) || '';
            return createUserVisibleResponse(id, `${bkMsg}\nAlso dismissed ${clDismissed} warm outreach client(s).`.trim());
        }
        case 'start_session':
            // DISABLED. The Node conductor owns all dispatch in this architecture; the
            // interactive orchestrator has NO legitimate reason to open a session (workers
            // perform the saves, not the orchestrator, so an orchestrator session always
            // ends with 0 saves and auto-terminates after minutes of wasted wall-clock).
            // No active worker skill calls start_session -- they explicitly forbid it -- so
            // cheap models were IMPROVISING it (start_session workflow="main-cycle") and
            // spinning pointless 3-minute cycles. Refuse with a redirect instead of creating
            // one. (Legacy TMP/_archive skills that reference start_session are not deployed.)
            return createErrorResponse(id, -32601,
                'start_session is disabled: the Node conductor owns all dispatch. Do NOT start a session or a cycle, and do NOT retry this. Work is already running. To SEE progress call action=status. To enqueue more work call plan_tasks({mode:"workflow"}) exactly once, then stop. Workers perform all saves; you never run a session.');
        case 'report_session': return await pipelineReportSession(id, args.session_id, /*close=*/true);
        case 'audit_session':  return await pipelineReportSession(id, args.session_id, /*close=*/false);
        case 'next_source':    return await pipelineNextSource(id, args.channel, args.maxAgeDays, args.session_id);
        case 'mark_source':    return await pipelineMarkSource(id, args.url, args.scrapedAt, args.clientsFound, args.failedReason, args.session_id);
        case 'add_sources':    return await pipelineAddSources(id, args.entries);
        case 'import_sources': return await pipelineImportSources(id);
        case 'work_status':    return await pipelineWorkStatus(id);
        case 'plan': {
            const planText = await todaysPlan();
            // Open full plan in Notepad when verbose=true; always include the compact plan summary
            // in audience:['assistant'] so the chat model can answer questions about today's plan
            // truthfully instead of guessing from find(bookings).
            const onScreen = (userText, assistantNote) => ({
                jsonrpc: '2.0', id,
                result: { content: [
                    { type: 'text', text: '```text\n' + userText + '\n```', annotations: { audience: ['user'], priority: 1 } },
                    { type: 'text', text: assistantNote || ('Shown on the user\'s screen. If the user only asked to show the plan, add nothing; if they asked a specific question about the plan, answer strictly from the plan text below:\n\n' + planText), annotations: { audience: ['assistant'] } }
                ] }
            });
            if (args && args.verbose) {
                const { planFile } = require('./planLog');
                const f = planFile();
                if (!require('fs').existsSync(f)) return onScreen('No plan yet today.', 'No plan file yet today.');
                try {
                    require('child_process').spawn('notepad.exe', [f], { detached: true, stdio: 'ignore' }).unref();
                    return onScreen(`Opened today's full plan in Notepad: ${f}`);
                } catch (e) {
                    return onScreen(`Today's full plan is in ${f} (could not open Notepad: ${e.message})`);
                }
            }
            if (args && args.replan) {
                replanDaily();
                const r = JSON.parse((await pipelinePlanTasks('user-replan', { mode: 'workflow' })).result.content[0].text || '{}');
                if (r.skipped === 'plan_in_flight') return onScreen('A planning pass is running; the new plan is made on the next pass. Ask for the plan in a minute.', 'Planning pass in flight.');
                return onScreen(await todaysPlan());
            }
            return onScreen(planText);
        }
        case 'browse': {
            // Interactive Chrome (2026-07-19): fetch a page through the user's OWN
            // logged-in Chrome via a transient mcp-chrome bridge session (chromeBridge.js).
            // This is how the orchestrator reaches Facebook/Instagram/any signed-in site
            // on user request -- it holds no bridge connection of its own.
            const url = args && args.url ? String(args.url).trim() : '';
            if (!/^https?:\/\//i.test(url)) {
                return createErrorResponse(id, -32602, 'browse requires url (http/https).');
            }
            // Token ROI guard (urlLedger.js): never open a competitor / banned / out-of-area
            // page, never reopen one read recently. force = the user named this URL.
            const skip = urlLedger.checkPage(url, args.force === true || args.force === 'true');
            if (skip) return createSuccessResponse(id, JSON.stringify(skip));
            const r = await require('./chromeBridge').browseUrl(url);
            if (!r.ok) return createErrorResponse(id, -32603, `browse failed: ${r.error}`);
            urlLedger.recordPage(url);
            return createSuccessResponse(id, JSON.stringify({ url: r.url, text: r.text }));
        }
        case 'web_search': {
            // Web search through the user's own Chrome (2026-10-22) -- the zero-credit
            // replacement for Tavily search. Same bridge, queue, pacing and bot-block
            // cooldown as `browse`. Results come back in Tavily's shape so the
            // tavily_lean MCP wrapper can serve them to workers unchanged.
            const query = args && args.query ? String(args.query).trim() : '';
            if (!query) return createErrorResponse(id, -32602, 'web_search requires query.');
            // NO SELF-TRADE QUERIES (2026-11-28): "los angeles caricature artist blog" returns
            // competitors, never buyers. A query naming the seller's own trade or a Competitor
            // Trade is refused before it costs a fetch; the worker re-aims at buyers.
            {
                const { banText } = classification;
                const q = banText(query);
                const own = banText(String((VALUE_PROP && VALUE_PROP.trade) || '')).replace(/s$/, '');
                const terms = [own, ...((VALUE_PROP && VALUE_PROP.competitorTrades) || []).map(banText)].filter(t => t.length >= 4);
                const hit = terms.find(t => q.includes(t));
                if (hit) return createSuccessResponse(id, JSON.stringify({ query, results: [], skipped: `query names a seller trade ("${hit}"): that finds competitors, not buyers. Search the buyers, their events or the client by name instead.` }));
            }
            // Same query inside the ledger window = the stored hits, no new fetch. Hits that
            // must not be opened (competitor / banned / out of area / already read) are dropped.
            let results = urlLedger.cachedSearch(query);
            if (!results) {
                const r = await require('./chromeBridge').searchWeb(query, args.max_results);
                if (!r.ok) return createErrorResponse(id, -32603, `web_search failed: ${r.error}`);
                results = r.results;
                urlLedger.recordSearch(query, results);
            }
            const { kept, dropped } = urlLedger.filterHits(results);
            return createSuccessResponse(id, JSON.stringify({ query, results: kept, ...(dropped ? { dropped } : {}) }));
        }
        case 'signal': {
            // DEMAND SIGNAL -> DRILL_DOWN (2026-07-20, bird-dog rule). A scraper or the
            // orchestrator sensed demand it cannot attribute yet (an "ask" post with no
            // capturable contact). Persist the scent as a DRILL_DOWN task -- the Task
            // row IS the persistence, so no sparse/fake Client rows enter the DB. A
            // drill worker then chases the poster vertically (fb/ig posts ride the
            // user's logged-in Chrome via browserChannel serialization) and only a
            // verified person + booking is saved, through the normal verify-gated save.
            const url = args && args.url ? String(args.url).trim() : '';
            if (!/^https?:\/\//i.test(url)) {
                return createErrorResponse(id, -32602, 'signal requires url (http/https): the post/page where the demand was seen.');
            }
            const note = args && args.note ? String(args.note).trim().slice(0, 2000) : '';
            if (!note) {
                return createErrorResponse(id, -32602, 'signal requires note: the VERBATIM demand text (what was asked, by whom, where, any date/venue mentioned).');
            }
            // A signal must quote demand the worker actually READ (2026-11-28): a scraper blocked
            // by reddit filed "user asking for party rentals... cannot extract full content due
            // to Reddit blocking" off a 2022 thread title, and the drill hit the same wall.
            if (/\b(cannot|can't|could not|couldn't|unable to)\s+(extract|read|access|load|see|view)\b|\b(blocked|login wall|bot protection)\b/i.test(note)) {
                return createSuccessResponse(id, JSON.stringify({ created: false,
                    note: 'Not queued: the note says the post itself was not read. A signal needs the verbatim demand text; a drill would hit the same wall.' }));
            }
            const channel = /(?:^|\.)facebook\.com|fb\.com/i.test(url) ? 'fb'
                          : /instagram\.com/i.test(url) ? 'ig'
                          : (args.channel ? String(args.channel) : null);
            // One open signal per URL -- a re-sensed post refreshes nothing.
            const dup = await prisma.task.findFirst({
                where: { type: 'DRILL_DOWN', targetType: 'Signal', targetId: url,
                         status: { in: ['ready', 'claimed'] } },
                select: { id: true }
            });
            if (dup) {
                return createSuccessResponse(id, JSON.stringify({
                    created: false, taskId: dup.id, note: 'A drill task for this signal url is already queued.' }));
            }
            const row = await enqueueLIFO('DRILL_DOWN', {
                sessionId: args.session_id || null,
                targetType: 'Signal', targetId: url,
                dedupTarget: true,
                input: { url, note, channel, reason: 'demand_signal_lifo' }
            });
            wakeConductor();
            const waiting = channel && !CHROME_SCRAPE_ACTIVE
                ? ' (fb/ig signal: waits until chromeScrape is active)' : '';
            return createSuccessResponse(id, JSON.stringify({
                created: true, taskId: row.id, channel,
                note: `DRILL_DOWN queued: a worker will chase this signal to a real person + booking${waiting}.`
            }));
        }
        case 'pause': {
            // USER PAUSE (2026-07-20): the real brake interactive mode lacked. Trips
            // the conductor's soft-rest (same mechanism as the rate-limit backoff):
            // in-flight workers finish, no new dispatch until expiry or resume.
            const minutes = Number(args && args.minutes) > 0 ? Number(args.minutes) : 10;
            return createSuccessResponse(id, JSON.stringify(require('./conductor').conductorPause(minutes)));
        }
        case 'resume':
            return createSuccessResponse(id, JSON.stringify(require('./conductor').conductorPause(0)));
        case 'shutdown': {
            // QUIT (launcher [Q] / goose exit): stop the scheduler, kill in-flight workers,
            // put their tasks back to ready so the next launch lists them as unfinished,
            // then exit through the normal signal path (releases the Chrome bridge).
            const ids = require('./conductor').conductorStop();
            if (ids.length) {
                await prisma.task.updateMany({
                    where: { id: { in: ids }, status: 'claimed' },
                    data: { status: 'ready', claimedAt: null, claimedBy: null }
                }).catch(() => {});
            }
            setTimeout(() => process.emit('SIGTERM'), 300);
            return createSuccessResponse(id, JSON.stringify({ ok: true, workersStopped: ids.length }));
        }
        case 'ignore':         return await pipelineIgnore(id, args);
        case 'mark_sent':      return Array.isArray(args.clientIds) && args.clientIds.length
                                   ? await markSentMany(id, args.clientIds)     // "mark 31-34 sent" = ONE call
                                   : await pipelineMarkSent(id, args);
        case 'reopen':         return await pipelineReopen(id, args);
        case 'redrill':        return await pipelineRedrill(id, args);
        case 'mark_bounced':   return await pipelineMarkBounced(id, args);
        case 'bounce_sweep':   return await pipelineBounceSweep(id, args);
        default:
            return createErrorResponse(id, -32602, `Unknown pipeline action: "${action}". Must be: status, configure, get_config, get_task, next, save, delete, rescore, resolve_dates, share_booking, dismiss_booking, ignore, mark_sent, reopen, redrill, mark_bounced, bounce_sweep, browse, web_search, signal, pause, resume, shutdown, report_session, audit_session, next_source, mark_source, add_sources, import_sources, work_status, judge_affected, plan_tasks, claim_task, complete_task, tasks, recycler.`);
    }
}

// ============================================================================
// SOURCE QUEUE -- extracted to sourceQueue.js
// ============================================================================
// next/mark/add/import_source + URL-verify helpers. sourceStore injected; isHttpUrl
// is returned so the save path shares one definition. See sourceQueue.js.
const { isHttpUrl, admissionHit, pipelineNextSource, pipelineMarkSource, pipelineAddSources, pipelineImportSources } = require('./sourceQueue').createSourceQueue({ sourceStore });
const urlLedger = require('./urlLedger').createUrlLedger({ root: PRECRIME_ROOT, admissionHit, isSource: (u) => sourceStore.has(u) });

/**
 * Delete records by target type -- single id, id list, or search term.
 *
 * args: { target: "booking"|"client"|"factlet",
 *         id?: "<one id>", ids?: ["<id>", ...], search?: "<substring>" }
 *
 * target='booking'  -> deletes Booking rows.
 * target='factlet'  -> deletes Factlet rows (standalone; no join table).
 * target='client'   -> deletes Client rows AND their attached Bookings.
 *                     Factlets are broadcast-scoped and never auto-deleted with
 *                     a Client; the recycler handles factlet staleness.
 *
 * search matches case-insensitively across the record's identity fields
 * (client: name/company/segment/email; booking: title/description/location;
 * factlet: title/content).
 *
 * BULK (2026-07-13, comic-con incident): "delete ALL <term> rows" must be ONE
 * pipeline call. The old single-id-only surface left a tool gap that the
 * interactive LLM filled by writing raw sqlite Python against the live DB --
 * bypassing cascades, task hygiene, and the Prisma lock. Never leave that gap
 * again: the server does the whole job here, including cancelling any open
 * (ready/claimed) Tasks that target the deleted rows so the conductor never
 * spawns a worker at a missing record.
 *
 * Returns { deleted, target, matched, deletedClients, deletedBookings,
 *           deletedFactlets, cancelledOpenTasks } (+ legacy id/cascadedBookings
 * fields when a single id was passed).
 */
async function pipelineDelete(id, args) {
    const target = args && args.target;
    if (!target || !['booking', 'client', 'factlet'].includes(target)) {
        return createErrorResponse(id, -32602, `delete requires target ("booking" | "client" | "factlet").`);
    }

    // STANDING RULE (user, 2026-07-13, supersedes the old never-delete rule): interactive
    // mode can delete ANYTHING -- client, booking, factlet -- immediately, no refusal, no
    // confirm gate, no redirect to dismiss_booking. The user's word is the confirmation.

    // Resolve the id set: id (one) > ids (list) > search (substring match).
    let targetIds = [];
    if (args.id) {
        targetIds = [args.id];
    } else if (Array.isArray(args.ids) && args.ids.length) {
        targetIds = args.ids.filter(Boolean);
    } else if (args.search && String(args.search).trim()) {
        const q = String(args.search).trim();
        let rows = [];
        if (target === 'client') {
            rows = await prisma.client.findMany({
                where: { OR: [
                    { name:    { contains: q } },
                    { company: { contains: q } },
                    { segment: { contains: q } },
                    { email:   { contains: q } }
                ] },
                select: { id: true }
            });
        } else if (target === 'booking') {
            rows = await prisma.booking.findMany({
                where: { OR: [
                    { title:       { contains: q } },
                    { description: { contains: q } },
                    { location:    { contains: q } }
                ] },
                select: { id: true }
            });
        } else {
            rows = await prisma.factlet.findMany({
                where: { OR: [
                    { title:   { contains: q } },
                    { content: { contains: q } }
                ] },
                select: { id: true }
            });
        }
        targetIds = rows.map(r => r.id);
        if (!targetIds.length) {
            return createSuccessResponse(id, JSON.stringify({
                deleted: false, target, search: q, matched: 0,
                note: 'no records matched the search; nothing deleted'
            }));
        }
    }
    if (!targetIds.length) {
        return createErrorResponse(id, -32602, `delete requires id, ids[], or search.`);
    }

    try {
        let deletedClients = 0, deletedBookings = 0, deletedFactlets = 0, cancelledTasks = 0;

        if (target === 'client') {
            // Cascade: these clients' bookings go too. Collect booking ids FIRST so
            // open tasks targeting them can be cancelled below.
            const bookingRows = await prisma.booking.findMany({
                where: { clientId: { in: targetIds } }, select: { id: true }
            });
            const bookingIds = bookingRows.map(b => b.id);
            deletedBookings = (await prisma.booking.deleteMany({ where: { clientId: { in: targetIds } } })).count;
            deletedClients  = (await prisma.client.deleteMany({ where: { id: { in: targetIds } } })).count;
            cancelledTasks  = (await prisma.task.updateMany({
                where: { status: { in: ['ready', 'claimed'] }, OR: [
                    { targetType: 'Client',  targetId: { in: targetIds } },
                    { targetType: 'Booking', targetId: { in: bookingIds } }
                ] },
                data: { status: 'cancelled', error: 'target_deleted' }
            })).count;
            if (deletedClients === 0) {
                return createErrorResponse(id, -32602, `delete: no client rows matched.`);
            }
        } else if (target === 'booking') {
            deletedBookings = (await prisma.booking.deleteMany({ where: { id: { in: targetIds } } })).count;
            cancelledTasks  = (await prisma.task.updateMany({
                where: { status: { in: ['ready', 'claimed'] }, targetType: 'Booking', targetId: { in: targetIds } },
                data: { status: 'cancelled', error: 'target_deleted' }
            })).count;
            if (deletedBookings === 0) {
                return createErrorResponse(id, -32602, `delete: no booking rows matched.`);
            }
        } else {
            deletedFactlets = (await prisma.factlet.deleteMany({ where: { id: { in: targetIds } } })).count;
            cancelledTasks  = (await prisma.task.updateMany({
                where: { status: { in: ['ready', 'claimed'] }, targetType: 'Factlet', targetId: { in: targetIds } },
                data: { status: 'cancelled', error: 'target_deleted' }
            })).count;
            if (deletedFactlets === 0) {
                return createErrorResponse(id, -32602, `delete: no factlet rows matched.`);
            }
        }

        const out = {
            deleted: true, target,
            matched: targetIds.length,
            deletedClients, deletedBookings, deletedFactlets,
            cancelledOpenTasks: cancelledTasks
        };
        // Legacy single-delete response fields, preserved for existing skills.
        if (targetIds.length === 1) {
            out.id = targetIds[0];
            out.cascadedBookings = target === 'client' ? deletedBookings : 0;
        }
        return createSuccessResponse(id, JSON.stringify(out));
    } catch (err) {
        return createErrorResponse(id, -32603, `delete failed: ${err.message}`);
    }
}

/**
 * Re-score every non-terminal booking against DOCS/SCORING.json
 * and write status back. Use after editing SCORING constants or gates.
 *
 * scope:
 *   "all"        -> every booking
 *   "hot"        -> only bookings currently flagged hot (sanity-check the queue)
 *   "<clientId>" -> only that client's bookings
 *
 * Returns a summary: count of bookings touched, before/after status counts.
 */
async function pipelineRescore(id, scope, procedural = false) {
    let where = {};
    if (scope === 'hot') {
        where = { status: 'hot' };
    } else if (scope && scope !== 'all') {
        // Treat as clientId
        where = { clientId: scope };
    }
    // TERMINAL exclusion (unification 2026-07-20): 'contacted'/'booked' are client
    // outcomes ('booked' = gig WON, saved + calendared by the extension). Rescore
    // must never touch them — without this, scope:"all" would demote the user's
    // own booked gigs back into the funnel.
    where.status = where.status
        ? where.status
        : { notIn: ['contacted', 'booked'] };

    // Snapshot counters: before/after status distribution + single changed total.
    const before = {};
    const after  = {};
    const bump = (m, k) => { m[k] = (m[k] || 0) + 1; };
    let changed = 0;
    const errors = [];

    // --- Token-free PROCEDURAL rescore: deterministic gates only, NO LLM. ---
    // Re-runs classify() over the scoped bookings and DEMOTES any that no longer pass the
    // gates (event passed, missing field, generic/org contact, already acted-on) -> cold /
    // brewing. It NEVER promotes (only the LLM judge mints 'hot'), so a still-qualifying hot
    // leed (hot_eligible) is left exactly as-is. This is the cheap legacy-backlog cleanup:
    // pass procedural:true to scrub mis-scored hot leedz without spending a single token.
    if (procedural) {
        const rows = await prisma.booking.findMany({ where, include: { client: true } });
        // Org-level acted-on veto: an org already emailed/dismissed/shared (matched by email,
        // normalized company name, or website domain -- catches variant-named duplicate client
        // rows too) must not stay hot. Built once; forces cold below.
        const actedSets = await buildActedVetoSets();
        for (const b of rows) {
            bump(before, b.status || 'unknown');
            try {
                const proc = classifyBookingProcedural(b, b.client);
                // hot_eligible -> keep current status (do NOT auto-promote to hot here).
                // Otherwise the procedural verdict (cold|brewing) becomes the new status.
                let next = proc.state === 'hot_eligible' ? b.status : proc.state;
                if (next === 'hot' && actedVetoHit(actedSets, b.client)) {
                    next = 'cold';   // org already contacted/dismissed
                }
                if (next !== b.status) {
                    await prisma.booking.update({ where: { id: b.id }, data: { status: next } });
                    changed++;
                }
                bump(after, next);
            } catch (e) {
                errors.push({ id: b.id, msg: e.message });
                bump(after, b.status || 'unknown');
            }
        }
        return createSuccessResponse(id, JSON.stringify({
            rescored: rows.length, mode: 'procedural', tokenFree: true,
            changed, before, after, errors
        }, null, 2));
    }

    const bookings = await prisma.booking.findMany({ where, select: { id: true, status: true } });

    for (const b of bookings) {
        bump(before, b.status || 'unknown');
        try {
            const score = await computeBookingTargetScore(b.id);
            if (!score || !score.status) { errors.push({ id: b.id, msg: 'score returned null' }); bump(after, b.status || 'unknown'); continue; }
            if (score.status !== b.status) {
                await prisma.booking.update({ where: { id: b.id }, data: { status: score.status } });
                changed++;
            }
            bump(after, score.status);
        } catch (e) {
            errors.push({ id: b.id, msg: e.message });
            bump(after, b.status || 'unknown');
        }
    }

    return createSuccessResponse(id, JSON.stringify({
        rescored: bookings.length,
        changed,
        before,
        after,
        errors
    }, null, 2));
}

// ROW NUMBERS ARE RESOLVED BY THE SERVER (2026-11-27). The last numbered table the server
// printed (status report OUTREACH-READY, or a find bookings table) maps row N -> bookingId.
// "draft outreach for rows 1-8" arrived as bookingIds [1..8]; the chat model then ran its
// own search and drafted 4 different clients. Row numbers now resolve here, in code.
const LAST_ROWS = { ids: [] };

// Shared row-number -> Booking.id expander for ALL interactive row commands
// (DRAFT_OUTREACH, mark_sent, reopen, redrill, dismiss_booking, enqueue).
// Accepts single values or arrays containing IDs, "11", "row 11", "#11", or "1-8".
function expandLastRows(raw) {
    const arr = Array.isArray(raw) ? raw : (raw !== undefined && raw !== null && raw !== '' ? [raw] : []);
    const rowRe = /^(?:row\s*|#)?(\d+)(?:\s*-\s*(\d+))?$/i;
    const ids = [];
    const missingRows = [];
    let sawRowToken = false;
    for (const s of arr) {
        const v = String(s == null ? '' : s).trim();
        if (!v) continue;
        const m = v.match(rowRe);
        if (!m) { ids.push(v); continue; }
        sawRowToken = true;
        const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (let n = lo; n <= hi; n++) {
            if (LAST_ROWS.ids[n - 1]) ids.push(LAST_ROWS.ids[n - 1]);
            else missingRows.push(n);
        }
    }
    return { ids: [...new Set(ids)], missingRows, sawRowToken };
}

async function pipelineStatus(id, args) {
    // Config -- in-memory runtime config (see buildRuntimeConfig)
    const cfg = RUNTIME_CONFIG;

    // Stats (same queries as v1 handleGetStats)
    const [totalClients, totalFactlets, brewing, ready, sent,
           contactGatePass, contactGateFail,
           dossierHigh, dossierMid, dossierLow, dossierNone,
           totalBookings, bookingsCold, bookingsBrewing, bookingsHot, bookingsShared,
           bookingsContacted, bookingsBooked] = await Promise.all([
        prisma.client.count(),
        prisma.factlet.count(),
        prisma.client.count({ where: { draftStatus: 'brewing' } }),
        prisma.client.count({ where: { draftStatus: 'ready' } }),
        prisma.client.count({ where: { draftStatus: 'sent' } }),
        prisma.client.count({ where: { contactGate: true } }),
        prisma.client.count({ where: { contactGate: false } }),
        prisma.client.count({ where: { dossierScore: { gte: 10 } } }),
        prisma.client.count({ where: { dossierScore: { gte: 5, lt: 10 } } }),
        prisma.client.count({ where: { AND: [{ dossierScore: { not: null } }, { dossierScore: { lt: 5 } }] } }),
        prisma.client.count({ where: { dossierScore: null } }),
        prisma.booking.count(),
        prisma.booking.count({ where: { status: 'cold' } }),
        prisma.booking.count({ where: { status: 'brewing' } }),
        prisma.booking.count({ where: { status: 'hot' } }),
        prisma.booking.count({ where: { shared: true } }),
        // Unification 2026-07-20: client-outcome states. BOOKED is the headline
        // conversion metric — the number this whole pipeline exists to increase.
        prisma.booking.count({ where: { status: 'contacted' } }),
        prisma.booking.count({ where: { status: 'booked' } })
    ]);

    // Ready drafts (top 5, summary)
    const readyDrafts = await prisma.client.findMany({
        where: { draftStatus: 'ready' },
        orderBy: { dossierScore: 'desc' },
        take: 5,
        select: {
            id: true, name: true, company: true, segment: true,
            email: true, dossierScore: true, contactGate: true,
            warmthScore: true, draftStatus: true, lastEnriched: true
        }
    });

    // Latest WON gigs -- status "booked" ONLY (2026-08-09: this section used to
    // list the newest rows of ANY status, so cold/dismissed prospects like a
    // passed Collect-A-Con showed up under the BOOKED headline looking like
    // recent wins. Bookings-the-table is the prospect pipeline; bookings-the-
    // report-section means gigs WON, so filter to won).
    const latestBookings = await prisma.booking.findMany({
        where: { status: 'booked', startDate: { not: null } },   // newest GIG DATE -- createdAt is import order (Square backfill)
        orderBy: { startDate: 'desc' },
        take: 3,
        select: {
            title: true, location: true, startDate: true, status: true, createdAt: true,
            client: { select: { name: true, company: true } }
        }
    });

    // TWO-TIER TAXONOMY (2026-12-23):
    //   [HOT]  = Verified dated in-window event + location + demand signal -> ready for outreach OR marketplace share.
    //   [WARM] = Targeted outreach prospect without full hot-booking proof (brewing event OR uncontacted
    //            relevant/booker client with no specific event date/time yet) -> outreach-ready, NOT share-ready.
    // LAST_ROWS.ids maps 1..N across [...hotRows, ...warmRows] so row commands work uniformly on both.
    const recontactDays = require('./gmailState').followUpConfig().recontactAfterDays;
    const activeClientWhere = {
        email: { not: null },
        OR: [
            { sentAt: null, OR: [{ draftStatus: null }, { draftStatus: { notIn: ['sent', 'bounced_dead', 'dismissed'] } }] },
            { sentAt: { lt: new Date(Date.now() - recontactDays * 86400000) }, OR: [{ draftStatus: null }, { draftStatus: { notIn: ['bounced_dead', 'dismissed'] } }] }
        ]
    };
    const actionableWhere = {
        status: { in: ['hot', 'brewing'] },
        shared: false,
        startDate: { gte: bookingWindowStart(), ...(bookingWindowEnd() ? { lte: bookingWindowEnd() } : {}) },
        client: activeClientWhere,
        NOT: { title: { contains: '(seed)' } }
    };
    const showAll = !!(args && (args.outreachAll === true || args.outreachAll === 'true'));
    let needNameCount = 0;
    const isAccountBased = RUNTIME_CONFIG.pipelineMode === 'account_based';
    const [unifiedAllRows, brewingSeedStubs] = await Promise.all([
        isAccountBased
            ? Promise.all([
                prisma.client.findMany({
                    where: activeClientWhere,
                    orderBy: { updatedAt: 'desc' },
                    select: { id: true, name: true, company: true, email: true, phone: true, website: true, dossier: true, segment: true, updatedAt: true }
                }),
                buildActedVetoSets()
            ]).then(([clients, actedSets]) => {
                const opts = {
                    genericEmailPrefixes: (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [],
                    bannedTerms: (VALUE_PROP && VALUE_PROP.bannedTerms) || [],
                    recontactAfterDays
                };
                const seenEmail = new Set();
                const ready = clients.filter(c => {
                    if (actedVetoHit(actedSets, c)) return false;
                    const em = String(c.email || '').trim().toLowerCase();
                    if (!em || seenEmail.has(em)) return false;
                    const proc = classification.classifyClientAccountBased(c, opts);
                    if (proc.state !== 'hot_eligible') return false;
                    seenEmail.add(em);
                    return true;
                }).map(c => ({ id: c.id, clientId: c.id, status: 'hot', heatTag: 'HOT', title: c.company || c.segment || 'Account outreach', startDate: c.updatedAt, startTime: null, location: null, client: c }));
                if (!args || !args._worker) LAST_ROWS.ids = ready.map(r => r.id);
                return ready;
            })
            : Promise.all([
                prisma.booking.findMany({
                    where: actionableWhere,
                    orderBy: { startDate: 'asc' },
                    select: { id: true, clientId: true, status: true, title: true, startDate: true, startTime: true, zip: true, location: true,
                              client: { select: { name: true, company: true, email: true, phone: true, website: true } } }
                }),
                prisma.client.findMany({
                    where: activeClientWhere,
                    orderBy: { updatedAt: 'desc' },
                    take: 250,
                    select: {
                        id: true, name: true, company: true, email: true, phone: true, website: true,
                        segment: true, clientClass: true, clientNotes: true, dossierScore: true, source: true, updatedAt: true,
                        bookings: { select: { status: true, sharedTo: true }, take: 5 }
                    }
                }),
                buildActedVetoSets()
            ]).then(([rows, warmClients, actedSets]) => {
                const pfx = (VALUE_PROP && VALUE_PROP.serviceZipPrefixes) || [];
                const { bookingZip, statesForZipPrefixes, detectTextStates, banText, isOrgName, firstNameFromEmail, isDeptEmailAddress, isValidEmailAddress, isGenericEmail } = require('./classification');
                const allowedStates = statesForZipPrefixes(pfx);
                const genericPrefixes = (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [];
                const inArea = (r) => {
                    if (/^Re-engagement:/.test(r.title || '')) return true;
                    const z = bookingZip(r);
                    if (z && pfx.length && !pfx.some(p => z.startsWith(p))) return false;
                    if (!z && allowedStates.size) {
                        const named = detectTextStates(`${r.title || ''} ${r.location || ''}`);
                        if (named.length && !named.some(s => allowedStates.has(s))) return false;
                    }
                    return true;
                };
                const orgTokens = ((SCORING && SCORING.classification && SCORING.classification.orgNameTokens) || []);
                const needsPersonName = (r) => {
                    const c = r.client;
                    if (!c || !c.email) return false;
                    if (isDeptEmailAddress(c.email) || firstNameFromEmail(c.email)) return false;
                    const nm = String(c.name || '').trim();
                    return !nm || isOrgName(nm, orgTokens) || (c.company && nm.toLowerCase() === String(c.company).trim().toLowerCase());
                };
                const banned = ((VALUE_PROP && VALUE_PROP.bannedTerms) || []).map(banText).filter(Boolean);
                const isBanned = (r) => { const t = banText(`${r.title || ''} ${(r.client && r.client.name) || ''} ${(r.client && r.client.company) || ''}`); return banned.some(b => t.includes(b)); };
                const heatRank = (r) => {
                    if (r.status === 'hot') {
                        return (r.startDate && r.startTime && r.location) ? 0 : 1;
                    }
                    return 2;
                };
                const eligible = rows
                    .filter(r => inArea(r) && !isBanned(r) && !actedVetoHit(actedSets, r.client, r))
                    .map(r => ({ ...r, _heat: heatRank(r), heatTag: r.status === 'hot' ? 'HOT' : 'WARM' }))
                    .sort((a, b) =>
                        (a._heat - b._heat)
                        || (!!(b.client && b.client.phone) - !!(a.client && a.client.phone))
                        || (+new Date(a.startDate || 0) - +new Date(b.startDate || 0))
                    );
                const seen = new Set(), seenEmail = new Set(), waiting = new Set();
                const hotRows = [];
                const warmRows = [];
                for (const r of eligible) {
                    const em = String((r.client && r.client.email) || '').trim().toLowerCase();
                    if (!isValidEmailAddress(em)) continue;
                    if (seen.has(r.clientId) || seenEmail.has(em)) continue;
                    seen.add(r.clientId);
                    seenEmail.add(em);
                    if (needsPersonName(r)) { waiting.add(r.clientId); continue; }
                    if (r.heatTag === 'HOT') hotRows.push(r);
                    else warmRows.push(r);
                }

                // Append relevant uncontacted outreach clients with no active event booking as [WARM].
                for (const c of warmClients) {
                    const em = String(c.email || '').trim().toLowerCase();
                    if (!isValidEmailAddress(em) || isGenericEmail(em, genericPrefixes)) continue;
                    if (seen.has(c.id) || seenEmail.has(em)) continue;
                    if (actedVetoHit(actedSets, c)) continue;
                    const tBan = banText(`${c.name || ''} ${c.company || ''} ${c.segment || ''}`);
                    if (banned.some(b => tBan.includes(b))) continue;
                    const hasRel = c.clientClass === 'booker' || Boolean(String(c.segment || '').trim()) || Boolean(String(c.clientNotes || '').trim()) || (c.dossierScore || 0) > 0;
                    if (!hasRel) continue;
                    if (String(c.source || '').startsWith('square:') && c.clientClass !== 'booker') continue;
                    const bks = Array.isArray(c.bookings) ? c.bookings : [];
                    // If a non-booker host only has dismissed bookings (e.g. out-of-area US shul), keep excluded.
                    if (c.clientClass !== 'booker' && bks.length > 0 && bks.every(b => b.sharedTo === 'dismissed')) continue;
                    if (needsPersonName({ client: c })) continue;
                    seen.add(c.id);
                    seenEmail.add(em);
                    warmRows.push({
                        id: c.id,
                        clientId: c.id,
                        status: 'client_warm',
                        heatTag: 'WARM',
                        title: c.segment || (c.clientClass === 'booker' ? 'Booker / Outreach Prospect' : 'Outreach Prospect'),
                        startDate: null,
                        startTime: null,
                        location: c.clientClass === 'booker' ? 'direct booker outreach' : 'direct outreach',
                        client: c
                    });
                }

                const combined = [...hotRows, ...warmRows];
                needNameCount = waiting.size;
                if (!args || !args._worker) LAST_ROWS.ids = combined.map(r => r.id);
                return combined;
            }),
        prisma.booking.count({ where: { status: 'brewing', title: { contains: '(seed)' } } })
    ]);
    const unifiedCount = unifiedAllRows.length;
    const hotTierCount = unifiedAllRows.filter(r => r.heatTag === 'HOT').length;
    const displayedLeads = showAll ? unifiedAllRows : unifiedAllRows.slice(0, 15);

    let factletState = null;
    try { factletState = await computeWorkflowIntakeState(); } catch (_) { /* non-fatal */ }
    const liveFactlets = factletState ? factletState.liveFactletCount : null;
    const unprocessedFactlets = factletState ? factletState.unprocessedFactletCount : null;
    const factletPause = factletState ? factletState.factletBacklogDiscoveryPause : null;

    const pad = (s, n) => String(s == null ? '' : s).padEnd(n);
    const clip = (s, n) => { const v = String(s == null ? '' : s); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const [openTasks, planStats, todayDrills, todayEvents, todayEmails, todaySpend] = await Promise.all([
        prisma.task.groupBy({ by: ['type', 'status'], where: { status: { in: ['ready', 'claimed'] } }, _count: { _all: true } }),
        getTodayPlanStats().catch(() => ({ waves: 0, totalMoves: 0, totalDone: 0, totalFailed: 0, waveTotal: 0, waveDone: 0 })),
        prisma.task.count({ where: { type: 'DRILL_DOWN', status: 'done', finishedAt: { gte: startOfToday } } }),
        prisma.booking.count({
            where: {
                createdAt: { gte: startOfToday },
                status: { not: 'booked' },
                NOT: [{ title: { contains: '(seed)' } }, { title: { startsWith: 'Re-engagement:' } }]
            }
        }),
        prisma.client.count({
            where: { createdAt: { gte: startOfToday }, email: { not: null }, NOT: { email: '' } }
        }),
        require('./spend').daySpend(((RUNTIME_CONFIG || {}).llmModels || {}).hunter || ((RUNTIME_CONFIG || {}).llmModels || {}).worker).catch(() => null)
    ]);

    const planTotal = planStats.totalMoves;
    const planDone = planStats.totalDone;
    const planFailed = planStats.totalFailed;

    // Exclude 0-token housekeeping ticks (SHOW_HOT_LEEDZ, BOUNCE_SWEEP) from "left to do" so idle looks idle.
    const HOUSEKEEPING = new Set(['SHOW_HOT_LEEDZ', 'BOUNCE_SWEEP']);
    const taskAgg = {};
    let realQueued = 0;
    for (const r of openTasks) {
        if (HOUSEKEEPING.has(r.type)) continue;
        const a = taskAgg[r.type] || (taskAgg[r.type] = { ready: 0, claimed: 0 });
        a[r.status] += r._count._all;
        realQueued += r._count._all;
    }

    const waveNote = planStats.waves > 1 ? ` · wave ${planStats.waves}: ${planStats.waveDone}/${planStats.waveTotal}` : '';
    const spendBit = todaySpend && todaySpend.cost != null
        ? `$${todaySpend.cost.toFixed(2)} spent${todaySpend.remaining != null ? ` ($${todaySpend.remaining.toFixed(2)} left)` : ''}`
        : null;
    const doneBits = [
        planTotal ? `${planDone}/${planTotal} plan moves${planFailed ? ` (${planFailed} failed)` : ''}${waveNote}` : 'no plan yet',
        `${todayDrills} drills`,
        `${todayEvents} events`,
        `${todayEmails} emails`,
        ...(spendBit ? [spendBit] : [])
    ];
    const leftText = Object.keys(taskAgg).length
        ? Object.entries(taskAgg).map(([t, a]) => `${t} (${[a.claimed ? `${a.claimed} active` : '', a.ready ? `${a.ready} queued` : ''].filter(Boolean).join(', ')})`).join(' · ')
        : '(wave complete — next wave auto-queues when workflow is running)';

    const hotTotal = unifiedAllRows.filter(r => r.heatTag === 'HOT').length;
    const warmTotal = unifiedAllRows.length - hotTotal;
    const formatLeadRow = (b, idx) => {
        const who = (b.client && (b.client.name || b.client.company)) || 'Unknown';
        const when = b.startDate ? new Date(b.startDate).toISOString().slice(0, 10) + (b.startTime ? ' ' + b.startTime : '') : 'no event date';
        const tag = b.heatTag === 'HOT' ? '[HOT] ' : '[WARM]';
        return `  ${idx + 1}. ${tag} ${pad(clip(who, 22), 22)}  ${pad(clip(b.title || '—', 30), 30)}  ${when}\n` +
               `             ${clip(b.location || '—', 46)}  ·  ${(b.client && b.client.email) || '—'}  ·  ${b.id}`;
    };
    const indexedLeads = displayedLeads.map((b, i) => ({ b, i }));
    const hotDisp = indexedLeads.filter(x => x.b.heatTag === 'HOT');
    const warmDisp = indexedLeads.filter(x => x.b.heatTag !== 'HOT');
    const hotLines = hotDisp.length ? hotDisp.map(x => formatLeadRow(x.b, x.i)).join('\n') : '  (none yet)';
    const warmLines = warmDisp.length
        ? warmDisp.map(x => formatLeadRow(x.b, x.i)).join('\n')
        : (warmTotal > 0 ? `  (${warmTotal} warm prospect(s) at rows ${displayedLeads.length + 1}-${unifiedCount} — say "show all hot leedz")` : '  (none)');
    const truncNote = unifiedCount > displayedLeads.length
        ? `\n  … rows ${displayedLeads.length + 1}-${unifiedCount} not shown (say "show all hot leedz")`
        : '';

    const report = [
        runStateLine(conductorStatus(), { realQueued, planDone, planTotal }),
        `DONE TODAY   ${doneBits.join('  ·  ')}`,
        `LEFT TO DO   ${leftText}`,
        '',
        ...(await listJobLines()),
        `HOT LEEDZ  ${hotTotal}${hotTotal ? '   (dated event + location + signal — ready to share OR outreach)' : ''}`,
        hotLines,
        '',
        `WARM OUTREACH  ${warmTotal}${unifiedCount ? `   (no fixed date/time — outreach-ready only; say "draft rows 1-${Math.min(unifiedCount, 15)}")` : ''}`,
        warmLines + truncNote,
        ...(needNameCount ? [`  + ${needNameCount} more waiting for contact's first name`] : []),
        '',
        `DB  ${totalClients} clients (${sent} contacted)  ·  ${bookingsBrewing - brewingSeedStubs} brewing  ·  ${bookingsBooked} won archive`
    ].join('\n');

    // REPORT-ONLY mode (2026-08-06): report=true returns the pre-formatted text and
    // NOTHING else. Asking the model to extract the report field from a 4.6KB JSON
    // blob failed both ways at once -- weak models summarized it down to one useless
    // sentence, and the blob burned ~1% of session context per status request. When
    // the tool result IS the finished report, echoing it is the lazy path.
    if (args && (args.report === true || args.report === 'true')) {
        return createUserVisibleResponse(id, report);
    }

    // Completeness: check if config has the fields needed for current mode
    const completeness = {};
    if (cfg) {
        completeness.hasCompanyName = !!(cfg.companyName && cfg.companyName.trim());
        completeness.hasCompanyEmail = !!(cfg.companyEmail && cfg.companyEmail.trim());
        completeness.hasBusinessDescription = !!(cfg.businessDescription && cfg.businessDescription.trim());
        completeness.hasActiveEntities = !!(cfg.activeEntities && cfg.activeEntities.trim());
        completeness.hasDefaultTrade = !!(cfg.defaultTrade && cfg.defaultTrade.trim());
        if (cfg.marketplaceEnabled) {
            completeness.hasLeedzEmail = !!(cfg.leedzEmail && cfg.leedzEmail.trim());
            // Leedz sign-in happens at share time (share.js), so there is no session to check here.
        }
        completeness.ready = completeness.hasCompanyName
            && completeness.hasCompanyEmail
            && completeness.hasBusinessDescription;
    }

    // Redact runtime secrets from the status payload (llmApiKey / leedzSession).
    const { llmApiKey, leedzSession, ...safeCfg } = cfg;
    return createSuccessResponse(id, JSON.stringify({
        report,
        config: safeCfg,
        stats: {
            totalClients, totalFactlets,
            factlets: { total: totalFactlets, live: liveFactlets, unprocessed: unprocessedFactlets, backlogPauseAt: factletPause },
            drafts: { brewing, ready, sent },
            contactGate: { pass: contactGatePass, fail: contactGateFail },
            dossierScores: { high: dossierHigh, mid: dossierMid, low: dossierLow, unscored: dossierNone },
            bookings: {
                total: totalBookings,
                cold: bookingsCold,
                brewing: bookingsBrewing,
                hot: bookingsHot,
                contacted: bookingsContacted,
                booked: bookingsBooked,      // gigs WON — the headline conversion metric
                shared: bookingsShared,
                brewingSeedStubs,            // of `brewing`: auto-minted "(seed)" placeholder rows
                actionable: unifiedCount,    // unified deduplicated HOT + READY leads
                outreachReady: unifiedCount, // alias for backwards compatibility
                latest: latestBookings
            }
        },
        completeness,
        readyDrafts,
        brewingCount: brewing
    }, null, 2));
}

// TODAY'S PLAN as a SCORECARD (2026-12-10): the plan is PRECRIME's own benchmark. On demand
// only ("show the plan"): every move with where it stands (DONE found / DRY / RUNNING /
// WAITING / FAILED) and what it cost, under the day's totals and a short strategy. Kept to
// ~1.5k chars on purpose: a short view is read in seconds and the cheap chat model prints it
// whole. The calendar, brainstorm and each move's why stay in the plan file (path at the end).
async function todaysPlan() {
    const fs = require('fs');
    const { planFile } = require('./planLog');
    const spend = require('./spend');
    const model = ((RUNTIME_CONFIG || {}).llmModels || {}).worker;
    let text = '';
    try { text = fs.readFileSync(planFile(), 'utf8'); } catch (_) {}
    // REBOOK (2026-12-10): past clients whose occasion is back and who were not emailed this
    // season. A plain DB query (rebook.js), shown in every plan: the surest hot leedz there are.
    const rb = await require('./rebook').rebookList(prisma, VALUE_PROP.latestBookingDate);
    const md = (d) => new Date(d).toISOString().slice(5, 10);
    const rebookBlock = [
        `REBOOK  ${rb.length}   <- PAST CLIENTS, THEIR OCCASION IS BACK, NOT EMAILED THIS SEASON${rb.length ? '   (say "draft rebookings")' : ''}`,
        ...(rb.length ? rb.slice(0, 10).map((r, i) => `${String(i + 1).padStart(2)}. ${md(r.nextDate)}  ${r.name}${r.company ? ' (' + r.company + ')' : ''}: "${String(r.title).slice(0, 40)}" ${r.lastDate.toISOString().slice(0, 10)}${r.paid ? ', $' + r.paid : ''}`)
                      : ['  (none: every past client with an occasion ahead has been emailed this season)']),
        ...(rb.length > 10 ? [`    + ${rb.length - 10} more`] : [])
    ].join('\n');
    const at = text.lastIndexOf("-- today's plan");
    if (at < 0) return rebookBlock + '\n\nNo plan yet today. Start the workflow (1) and the planner makes one.';
    const sec = text.slice(at);
    const grab = (h) => { const m = sec.match(new RegExp('### ' + h + '[^\\n]*\\n([\\s\\S]*?)(?=\\n### |\\n## |\\n- \\d\\d:\\d\\d |$)')); return m ? m[1].trim() : ''; };
    const made = (text.slice(text.lastIndexOf('\n', at) + 1).match(/## (\d\d:\d\d)/) || [])[1] || '';

    const moves = await getTodayPlanMoveTasks();
    const clip = (x, n) => { const t = String(x).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 3).replace(/\s+\S*$/, '') + '...' : t; };
    const tally = { HOT: 0, FOUND: 0, EMAILED: 0, DRY: 0, RUNNING: 0, WAITING: 0, FAILED: 0 };
    const { contactedRecently } = require('./classification');
    const recon = require('./gmailState').followUpConfig().recontactAfterDays;
    const MISSING_WORDS = { client_email: 'email', client_email_generic: 'direct email', client_name: 'contact name',
        client_name_not_person: 'person to write to', location_with_zip: 'venue + zip', start_date: 'date',
        start_date_not_future_enough: 'future date', start_time: 'start time', booking: 'dated event' };
    async function judgeFind(out) {
        const cids = Array.isArray(out.clientIds) ? out.clientIds : [];
        const bids = Array.isArray(out.bookingIds) ? out.bookingIds : [];
        const clients = cids.length ? await prisma.client.findMany({ where: { id: { in: cids } }, select: { id: true, name: true, company: true, sentAt: true, draftStatus: true } }) : [];
        const bookings = await prisma.booking.findMany({
            where: { OR: [{ id: { in: bids } }, { clientId: { in: cids }, startDate: { gte: new Date() } }] },
            include: { client: true }
        });
        if (bookings.some(b => b.status === 'hot')) return { state: 'HOT', note: '' };
        const fresh = clients.filter(c => !contactedRecently(c, Date.now(), recon));
        const freshBookings = bookings.filter(b => !contactedRecently(b.client, Date.now(), recon));
        if (!fresh.length && !freshBookings.length && (clients.length || bookings.length)) {
            return { state: 'EMAILED', note: 'already emailed: ' + clients.map(c => c.name || c.company).filter(Boolean).slice(0, 3).join(', ') };
        }
        const why = new Set();
        for (const b of freshBookings) {
            const p = classifyBookingProcedural(b, b.client);
            if (p.state === 'cold') why.add(String(p.reason || 'cold').replace(/_/g, ' '));
            for (const m of (p.missing || [])) why.add('no ' + (MISSING_WORDS[m] || m.replace(/_/g, ' ')));
        }
        if (!freshBookings.length) why.add('no dated event');
        return { state: 'FOUND', note: 'not hot: ' + [...why].slice(0, 3).join(', ') };
    }
    const lines = [];
    let n = 0;
    for (const t of moves) {
        n++;
        let inp = {};
        try { inp = JSON.parse(t.input || '{}'); } catch (_) {}
        const occ = inp.occasion ? `${inp.occasion}${inp.date ? ' (' + inp.date.slice(5) + ')' : ''}` : t.type;
        const hunt = inp.hunt || inp.topic || inp.why || '';
        const hunter = t.type || hunterForKind(inp.kind);
        let state = 'WAITING', said = clip(hunt, 80);
        if (t.status === 'claimed') { state = 'RUNNING'; }
        else if (t.status === 'done') {
            let out = {};
            try { out = JSON.parse(t.output || '{}'); } catch (_) {}
            const found = ['bookingIds', 'clientIds', 'signalIds'].some(k => Array.isArray(out[k]) && out[k].length);
            if (!found) { state = 'DRY'; said = clip(out.summary || '(no summary)', 100); }
            else {
                const j = await judgeFind(out);
                state = j.state;
                said = clip(out.summary || '(no summary)', 70) + (j.note ? ' | ' + j.note : '');
            }
        } else if (['failed', 'cancelled'].includes(t.status)) { state = 'FAILED'; said = clip(t.error || t.status, 80); }
        tally[state]++;
        const cost = ['done', 'failed'].includes(t.status) ? await spend.taskCost(t.type, t.id, model) : null;
        lines.push(`${String(n).padStart(2)}. ${state.padEnd(8)} ${occ} ${hunter}: ${said}${cost != null ? ` ($${cost.toFixed(3)})` : ''}`);
    }
    const day = await spend.daySpend(model);
    const hot = await prisma.booking.count({ where: { status: 'hot', startDate: { gte: new Date() } } });
    const head = `TODAY'S PLAN (made ${made}): ${moves.length} moves -- ${tally.HOT} hot, ${tally.FOUND} found (not hot yet), ${tally.EMAILED} already emailed, ${tally.DRY} dry, ${tally.RUNNING} running, ${tally.WAITING} waiting${tally.FAILED ? `, ${tally.FAILED} failed` : ''}.` +
        `\nSpend today (all workers): ${day && day.cost != null ? '$' + day.cost.toFixed(3) : 'n/a'}${day ? ` (${day.sessions} sessions, ${Math.round(day.tokens / 1000)}k tokens)` : ''}. Hot leedz open: ${hot}.`;
    const strategy = (grab('Strategy').match(/[^.!?]+[.!?]+/g) || [grab('Strategy')]).slice(0, 2).join('').trim();
    return [head, '', rebookBlock, '', 'Strategy: ' + strategy, '', ...lines, '', `Full plan (calendar, brainstorm, the why of each move): ${planFile()}`].join('\n');
}

async function pipelineWorkStatus(id) {
    const STALE_HOURS = 24;
    const staleThreshold = new Date(Date.now() - STALE_HOURS * 60 * 60 * 1000);
    const CHANNELS = ['directory', 'rss', 'fb', 'reddit', 'ig', 'x', 'blog', 'website'];

    // Source counts by channel, from the markdown-backed store (in-memory).
    // Scrape-state is ephemeral, so there is no cross-run "stale" bucket.
    const storeByChannel = sourceStore.counts().byChannel;
    const sources = {};
    for (const ch of CHANNELS) {
        const c = storeByChannel[ch] || { ready: 0, claimed: 0 };
        sources[ch] = { ready: c.ready || 0, claimed: c.claimed || 0, stale: 0 };
    }

    // Client counts
    const [thin, needsEnrichment, readyDrafts] = await Promise.all([
        prisma.client.count({ where: { dossierScore: null } }),
        prisma.client.count({ where: { draftStatus: 'brewing' } }),
        prisma.client.count({ where: { draftStatus: 'ready' } })
    ]);

    // Booking counts
    const [hotBookings, brewingBookings] = await Promise.all([
        prisma.booking.count({ where: { status: 'hot' } }),
        prisma.booking.count({ where: { status: 'brewing' } })
    ]);

    // Recommendation
    const totalReady = Object.values(sources).reduce((s, c) => s + c.ready, 0);
    let recommendation;
    if (hotBookings > 0 || readyDrafts > 0) {
        recommendation = 'present';
    } else if (thin > 0 || needsEnrichment > 0) {
        recommendation = 'enrich';
    } else if (totalReady > 0) {
        recommendation = 'process_sources';
    } else if (Object.values(sources).every(c => c.ready === 0 && c.claimed === 0)) {
        recommendation = totalReady === 0 && thin === 0 && needsEnrichment === 0
            ? 'done' : 'discover_sources';
    } else {
        recommendation = 'discover_sources';
    }

    const _cond = conductorStatus();   // live running workers + armed/resting/halted state (same process)
    return createSuccessResponse(id, JSON.stringify({
        conductor: _cond,
        // Explicit, impossible-to-miss dormancy flag: without it the model saw 0 hot +
        // a quiet conductor and INVENTED "the background conductor is already working".
        ...(_cond && _cond.armed ? {} : { conductorWarning:
            'Conductor is DORMANT: NO background work (scrape/enrich/judge) is running or will run. '
            + 'To start it, call precrime__pipeline({ action:"plan_tasks", mode:"workflow" }) once.' }),
        sources,
        clients: { thin, needs_enrichment: needsEnrichment, ready_drafts: readyDrafts },
        bookings: { hot: hotBookings, brewing: brewingBookings },
        recommendation
    }, null, 2));
}

async function pipelineConfigure(id, _patch) {
    // Retired. Config is an in-memory struct built at startup from
    // DOCS/VALUE_PROP.md + precrime_config.json; there is no runtime-writable
    // Config table. Identity/trade/signature live in VALUE_PROP.md; LLM/runtime
    // settings live in precrime_config.json. Either change takes effect on restart.
    return createErrorResponse(id, -32601,
        'configure is retired: config is read-only at runtime. Edit DOCS/VALUE_PROP.md ' +
        '(identity, trade, signature) or precrime_config.json (LLM, runtime), then restart the server.');
}

// get_config returns ONE Config field by key. Allowlist-only -- never returns
// runtime API secrets (llmApiKey, leedzSession). Skills (especially outreach
// drafting) call this for the mandatory mirror of VALUE_PROP identity rather
// than paraphrasing from the markdown.
const GET_CONFIG_ALLOWED_KEYS = Object.freeze([
    'signature',
    'sampleEmail',
    'companyName',
    'companyEmail',
    'businessDescription',
    'defaultTrade',
    'leedzEmail',
    'defaultBookingAction'
]);
async function pipelineGetConfig(id, args) {
    const key = args && typeof args.key === 'string' ? args.key.trim() : '';
    // No key: return full VALUE_PROP profile for workers (apply-factlet, enrichment).
    // Secrets (llmApiKey, leedzSession) are never included.
    if (!key) {
        const cfg = RUNTIME_CONFIG;
        return createSuccessResponse(id, JSON.stringify({
            trade:            VALUE_PROP.trade            || cfg.defaultTrade || '',
            product:          VALUE_PROP.product          || '',
            seller:           VALUE_PROP.seller           || cfg.companyName  || '',
            email:            VALUE_PROP.email            || cfg.companyEmail || '',
            geography:        VALUE_PROP.geography        || '',
            serviceZips:      VALUE_PROP.serviceZips      || [],
            serviceZipPrefixes: VALUE_PROP.serviceZipPrefixes || [],
            pitch:            VALUE_PROP.pitch            || cfg.businessDescription || '',
            whyUs:            VALUE_PROP.whyUs            || [],
            buyerRoles:       VALUE_PROP.buyerRoles       || [],
            audienceSegments: VALUE_PROP.audienceSegments || [],
            notBuyer:         VALUE_PROP.notBuyer         || [],
            relevanceSignals: VALUE_PROP.relevanceSignals || [],
            forbiddenPhrases: VALUE_PROP.forbiddenPhrases || [],
            signature:        VALUE_PROP.signature        || cfg.signature   || '',
            companyName:      cfg.companyName   || '',
            companyEmail:     cfg.companyEmail  || '',
            defaultTrade:     cfg.defaultTrade  || '',
            businessDescription: cfg.businessDescription || '',
            source: 'runtime_config'
        }, null, 2));
    }
    if (!GET_CONFIG_ALLOWED_KEYS.includes(key)) {
        return createErrorResponse(id, -32602,
            `get_config: unknown or forbidden key "${key}". get_config never returns runtime API secrets. ` +
            `Allowed keys: ${GET_CONFIG_ALLOWED_KEYS.join(', ')}.`);
    }
    const cfg = RUNTIME_CONFIG;
    // Keys parsed from VALUE_PROP.md (sampleEmail, and signature when unset in runtime
    // config) fall back to the parsed VALUE_PROP object -- the outreach drafter's
    // mandatory template lives there, not in precrime_config.json.
    const value = (cfg[key] !== undefined && cfg[key] !== null && cfg[key] !== '')
        ? cfg[key] : VALUE_PROP[key];
    return createSuccessResponse(id, JSON.stringify({
        key,
        value: (value === undefined ? null : value),
        present: !(value === null || value === undefined || value === ''),
        source: 'runtime_config'
    }, null, 2));
}

async function pipelineNext(id, entity, criteria, dossierLimit, factletLimit) {
    if (entity === 'booking') {
        return await pipelineNextBooking(id, criteria, dossierLimit, factletLimit);
    }
    return await pipelineNextClient(id, criteria, dossierLimit, factletLimit);
}

async function pipelineNextClient(id, criteria, dossierLimit, factletLimit) {
    const where = {};
    if (criteria.company)     where.company     = { contains: criteria.company };
    if (criteria.name)        where.name        = { contains: criteria.name };
    if (criteria.draftStatus) where.draftStatus = criteria.draftStatus;
    if (criteria.segment)     where.segment     = { contains: criteria.segment };

    // lastEnrichedBefore: skip clients enriched more recently than this ISO timestamp.
    // Used by the enrichment agent to avoid re-processing fresh clients and force
    // the queue to advance to new contacts added by the seeder/harvesters.
    // e.g. pass lastEnrichedBefore = 30 days ago to skip recently-enriched records.
    if (criteria.lastEnrichedBefore) {
        where.OR = [
            { lastEnriched: null },                                      // never enriched
            { lastEnriched: { lt: new Date(criteria.lastEnrichedBefore) } } // older than threshold
        ];
    }

    // Atomic claim + hydrate in one transaction
    const result = await prisma.$transaction(async (tx) => {
        // Find oldest lastQueueCheck (nulls first in SQLite ASC).
        // Clients with null lastQueueCheck (never touched) sort first, ensuring
        // new contacts from the seeder are always processed before re-enriching old ones.
        const client = await tx.client.findFirst({
            where,
            orderBy: { lastQueueCheck: 'asc' }
        });

        if (!client) return null;

        // Stamp before returning
        const stamped = await tx.client.update({
            where: { id: client.id },
            data: { lastQueueCheck: new Date() }
        });

        // Hydrate: relevant live factlets (overlap-based, no join table) + bookings.
        const staleDays = await getFactletStaleDays();
        const factlets = await findLiveFactletsForClient(stamped, staleDays);
        const bookings = await tx.booking.findMany({
            where: { clientId: client.id },
            orderBy: { createdAt: 'desc' }
        });

        return { ...stamped, factlets, bookings };
    });

    return createSuccessResponse(id, safeJson(clipClientForResponse(result, dossierLimit, factletLimit)));
}

async function pipelineNextBooking(id, criteria, dossierLimit, factletLimit) {
    const where = {};
    if (criteria.status) where.status = criteria.status;
    if (criteria.trade)  where.trade  = criteria.trade;

    const result = await prisma.$transaction(async (tx) => {
        const booking = await tx.booking.findFirst({
            where,
            orderBy: { createdAt: 'asc' }
        });

        if (!booking) return null;

        // Hydrate with client + client factlets
        const client = await tx.client.findUnique({
            where: { id: booking.clientId }
        });

        // Live Factlets relevant to this Client via overlap (no join table).
        const staleDays = await getFactletStaleDays();
        const factlets = client ? await findLiveFactletsForClient(client, staleDays) : [];

        return { ...booking, client: { ...client, factlets } };
    });

    // Clip the embedded client (dossier + factlets), not the booking itself
    if (result && result.client) {
        result.client = clipClientForResponse(result.client, dossierLimit, factletLimit);
    }
    return createSuccessResponse(id, safeJson(result));
}

// normalizeBookingDatesForSave (pure booking-date resolution/validation) lives in
// dates.js next to its primitives. The caller below owns audit logging of failures.

// ============================================================================
// CLIENT SAVE -- extracted to saveClient.js
// ============================================================================
// pipeline.save (gates, dedup, create/update txn, booking upsert, auto-mirror).
// judgeAffected + logSessionEvent are now importable; only isHttpUrl is injected
// (still mcp_server-local until sourceQueue.js). See saveClient.js.
const { pipelineSave } = require('./saveClient').createSaveHandler({
    isHttpUrl,
    enqueueLIFO,
    wakeConductor,
    classifyBookingProcedural: (b, c) => classifyBookingProcedural(b, c)
});

function bookingWindowStart() {
    const now = new Date();
    const e = VALUE_PROP.earliestBookingDate ? new Date(VALUE_PROP.earliestBookingDate) : null;
    return e && e > now ? e : now;
}
// VALUE_PROP '## TARGET DATES' To: the last day worked on (end of that day). null = no limit.
function bookingWindowEnd() {
    return VALUE_PROP.latestBookingDate ? new Date(VALUE_PROP.latestBookingDate + 'T23:59:59Z') : null;
}

async function pipelineMarkSent(id, args) {
    const email = args && args.email ? String(args.email).trim().toLowerCase() : '';
    const clientId = args && args.clientId ? String(args.clientId) : '';
    if (!email && !clientId) {
        return createErrorResponse(id, -32602, 'mark_sent requires email or clientId.');
    }
    // Match by explicit id, else by email CASE-INSENSITIVELY. SQLite `=` is case-sensitive, so a
    // stored "Capke@AVMA.org" silently escaped a lowercased "capke@avma.org" match and stayed hot.
    let clients;
    if (clientId) {
        clients = await prisma.client.findMany({ where: { id: clientId }, select: { id: true } });
    } else {
        const withEmail = await prisma.client.findMany({ where: { email: { not: null } }, select: { id: true, email: true } });
        clients = withEmail.filter(c => String(c.email).trim().toLowerCase() === email);
    }
    // probe: read-only lookup for the gmail_send client gate -- writes nothing.
    if (args.probe) return createSuccessResponse(id, JSON.stringify({ matched: clients.length }));
    if (clients.length === 0) {
        // Not an error: the recipient may not be a tracked client (manual email, cc, etc.).
        return createSuccessResponse(id, JSON.stringify({ marked: 0, note: `no client matches ${email || clientId}` }, null, 2));
    }
    const ids = clients.map(c => c.id);
    // Demote EVERY client at this address. Emailing an address reaches everyone at it, so all
    // matching leedz are contacted and must go cold -- INCLUDING the duplicate rows the same org
    // accumulates (the #1 cause of "I already emailed them but they're hot again"). The old
    // "ambiguous -> skip" guard left those duplicates hot forever; over-demoting a shared inbox is
    // far better than a contacted leed resurrecting. The email-level judge veto backs this up.
    // Contacted = done (standing rule 2026-07-13): mark sent AND reset the dossier signal
    // so the client drops out of the high-dossier bucket -- the user never wants to see a
    // contacted leed resurface. The email-level judge veto keeps it out of hot; this keeps
    // it out of the priority lists too.
    await prisma.client.updateMany({
        where: { id: { in: ids } },
        data: { draftStatus: 'sent', sentAt: new Date(), dossierScore: 0, intelScore: 0 }
    });
    const bk = await prisma.booking.updateMany({
        // NEVER touch paid history (2026-11-20: this flipped every 'booked' gig to cold).
        where: { clientId: { in: ids }, shared: false, status: { notIn: ['booked'] } },
        data: actedOnData('email_user')
    });
    logInfo(`mark_sent: ${email || clientId} -> ${ids.length} client(s) sent, ${bk.count} booking(s) reset out of hot.`);
    return createSuccessResponse(id, JSON.stringify({ marked: ids.length, bookingsReset: bk.count }, null, 2));
}

async function markSentMany(id, clientIds) {
    // "mark 1-5 sent": row numbers -> the last printed table's bookings -> their clients.
    const exp = expandLastRows(clientIds);
    if (exp.missingRows.length) {
        return createErrorResponse(id, -32602, `Rows ${exp.missingRows.join(', ')} are not in the last table shown. Show the table again, then mark by row.`);
    }
    if (exp.sawRowToken && exp.ids.length) {
        const bks = await prisma.booking.findMany({ where: { id: { in: exp.ids } }, select: { id: true, clientId: true } });
        const byBk = new Map(bks.map(b => [b.id, b.clientId]));
        clientIds = exp.ids.map(x => byBk.get(x) || x).filter(Boolean);
    }
    const lines = [];
    for (const cid of [...new Set(clientIds.map(String))]) {
        const r = await pipelineMarkSent(id, { clientId: cid });
        const c = await prisma.client.findUnique({ where: { id: cid }, select: { name: true, company: true, email: true } }).catch(() => null);
        const who = (c && (c.name || c.company || c.email)) || cid;
        lines.push(`${who}: ${r.error ? 'ERROR ' + r.error.message : (/"marked": 0/.test(r.result.content[0].text) ? 'NOT FOUND' : 'marked contacted')}`);
    }
    return createUserVisibleResponse(id, `mark_sent ran for ${lines.length} client(s):\n` + lines.join('\n'));
}

// Shared target resolver for interactive row/id/email/name actions (reopen, redrill).
// LAST_ROWS.ids holds Booking.id values, so row tokens passed in bookingIds OR clientIds
// expand into bookingIds first and then resolve their Client.ids cleanly.
async function resolveTargetIds(args) {
    const a = args || {};
    const bkExp = expandLastRows(Array.isArray(a.bookingIds) ? a.bookingIds : (a.bookingId ? [a.bookingId] : []));
    const clExp = expandLastRows(Array.isArray(a.clientIds) ? a.clientIds : (a.clientId ? [a.clientId] : []));

    // Non-row strings in clExp are genuine Client.ids; numeric row tokens expanded via LAST_ROWS.ids are Booking.ids.
    const bookingIds = [...bkExp.ids];
    const clientIds = [];
    for (const raw of (Array.isArray(a.clientIds) ? a.clientIds : (a.clientId ? [a.clientId] : []))) {
        const v = String(raw == null ? '' : raw).trim();
        if (!v) continue;
        if (/^(?:row\s*|#)?\d+(?:\s*-\s*\d+)?$/i.test(v)) {
            const sub = expandLastRows([v]);
            bookingIds.push(...sub.ids);
        } else {
            clientIds.push(v);
        }
    }

    const email = a.email ? String(a.email).trim().toLowerCase() : '';
    const term = (a.term || a.search || a.client) ? String(a.term || a.search || a.client).trim() : '';

    if (bookingIds.length) {
        const bks = await prisma.booking.findMany({ where: { id: { in: bookingIds } }, select: { id: true, clientId: true } });
        const matchedBkIds = new Set(bks.map(b => b.id));
        for (const b of bks) if (b.clientId) clientIds.push(b.clientId);
        // Client-only warm rows stored in LAST_ROWS.ids resolve directly to Client.id.
        const maybeClientIds = bookingIds.filter(x => !matchedBkIds.has(x));
        if (maybeClientIds.length) {
            const cls = await prisma.client.findMany({ where: { id: { in: maybeClientIds } }, select: { id: true } });
            for (const c of cls) clientIds.push(c.id);
        }
    }
    if (email) {
        const withEmail = await prisma.client.findMany({ where: { email: { not: null } }, select: { id: true, email: true } });
        for (const c of withEmail) if (String(c.email).trim().toLowerCase() === email) clientIds.push(c.id);
    }
    if (term) {
        const cls = await prisma.client.findMany({
            where: { OR: [{ name: { contains: term } }, { company: { contains: term } }, { email: { contains: term } }] },
            select: { id: true }
        });
        for (const c of cls) clientIds.push(c.id);
        const bks = await prisma.booking.findMany({
            where: { title: { contains: term }, status: { not: 'booked' } },
            select: { id: true, clientId: true }
        });
        for (const b of bks) { bookingIds.push(b.id); if (b.clientId) clientIds.push(b.clientId); }
    }
    return { clientIds: [...new Set(clientIds)], bookingIds: [...new Set(bookingIds)] };
}

async function pipelineReopen(id, args) {
    let { clientIds, bookingIds } = await resolveTargetIds(args);
    if (!clientIds.length && !bookingIds.length) {
        return createErrorResponse(id, -32602, 'reopen requires bookingIds, clientIds, email, or term/search matching at least one lead.');
    }

    if (clientIds.length) {
        await prisma.client.updateMany({
            where: { id: { in: clientIds } },
            data: { draftStatus: null, draft: null, sentAt: null }
        });
    }
    const bkWhere = bookingIds.length
        ? { id: { in: bookingIds }, status: { not: 'booked' } }
        : { clientId: { in: clientIds }, status: { not: 'booked' }, OR: [{ sharedTo: 'email_user' }, { status: 'cold' }] };
    const matchedBookings = await prisma.booking.findMany({ where: bkWhere, select: { id: true, clientId: true } });
    const resetBookingIds = matchedBookings.map(b => b.id);
    if (resetBookingIds.length) {
        await prisma.booking.updateMany({
            where: { id: { in: resetBookingIds } },
            data: { shared: false, sharedTo: null, sharedAt: null, status: 'brewing' }
        });
    }
    const allClients = [...new Set([...clientIds, ...matchedBookings.map(b => b.clientId).filter(Boolean)])];
    if (resetBookingIds.length || allClients.length) {
        await judgeAffected({ bookingIds: resetBookingIds, clientIds: allClients, reason: 'user_reopen', writeStatus: true });
    }
    const after = await prisma.booking.findMany({
        where: { id: { in: resetBookingIds } },
        select: { id: true, title: true, status: true, client: { select: { name: true, company: true, email: true } } }
    });
    const hotCount = after.filter(b => b.status === 'hot').length;
    const summary = after.map(b => `${(b.client && (b.client.name || b.client.company)) || b.id} (${b.title}): ${b.status.toUpperCase()}`);
    logInfo(`reopen: reset ${allClients.length} client(s), ${after.length} booking(s) (${hotCount} hot).`);
    return createUserVisibleResponse(id, `Reopened ${allClients.length} client(s) and ${after.length} booking(s) (${hotCount} now HOT):\n` + (summary.join('\n') || '(none matched)'));
}

// Clear a generic/bad email without burying or dismissing the lead: keeps bookings in `brewing`
// and pushes a LIFO DRILL_DOWN to find the named decision-maker and their direct email.
async function pipelineRedrill(id, args) {
    const { clientIds, bookingIds } = await resolveTargetIds(args);
    if (!clientIds.length) {
        return createErrorResponse(id, -32602, 'redrill requires bookingIds (or row numbers), clientIds, email, or term matching at least one client.');
    }
    const clients = await prisma.client.findMany({ where: { id: { in: clientIds } } });
    if (!clients.length) {
        return createErrorResponse(id, -32602, 'redrill: no matching client found.');
    }

    const { isOrgName } = require('./classification');
    const orgTokens = ((RUNTIME_CONFIG || {}).orgNameTokens) || [];
    const stamp = new Date().toISOString().slice(0, 10);
    const customReason = args && args.reason ? String(args.reason).trim() : '';
    const lines = [];

    for (const c of clients) {
        const oldEmail = c.email ? String(c.email).trim() : '';
        const noteText = oldEmail
            ? `[${stamp}] Rejected email "${oldEmail}"${customReason ? ` (${customReason})` : ''}; kept brewing and queued LIFO DRILL_DOWN for a named person + direct email.`
            : `[${stamp}] Queued LIFO DRILL_DOWN${customReason ? ` (${customReason})` : ''} for a named person + direct email.`;
        const dossier = c.dossier ? `${c.dossier}\n\n${noteText}` : noteText;

        await prisma.client.update({
            where: { id: c.id },
            data: { email: null, contactGate: false, draft: null, draftStatus: 'brewing', sentAt: null, dossier }
        });

        const bkWhere = bookingIds.length
            ? { id: { in: bookingIds }, clientId: c.id, status: { notIn: ['booked', 'expired'] } }
            : { clientId: c.id, status: { notIn: ['booked', 'expired'] } };
        const bks = await prisma.booking.findMany({ where: bkWhere, orderBy: { startDate: 'asc' }, select: { id: true, title: true, startDate: true } });
        const bkIds = bks.map(b => b.id);
        if (bkIds.length) {
            await prisma.booking.updateMany({
                where: { id: { in: bkIds } },
                data: { status: 'brewing', shared: false, sharedTo: null, sharedAt: null }
            });
        }

        const primaryBk = bks[0] || await prisma.booking.findFirst({
            where: { clientId: c.id, status: { notIn: ['booked', 'expired'] } },
            orderBy: { startDate: 'asc' },
            select: { id: true, title: true, startDate: true }
        });
        const needsPerson = isOrgName(c.name, orgTokens) ||
            (c.company && c.name && c.name.trim().toLowerCase() === c.company.trim().toLowerCase());
        const missing = [...(needsPerson ? ['client_name_not_person'] : []), 'client_email'];
        const earlier = [
            oldEmail
                ? `Rejected email "${oldEmail}" (generic/unwanted${customReason ? ': ' + customReason : ''}) — find the named decision-maker and their direct personal email.`
                : (customReason || 'Find the named decision-maker and their direct personal email.')
        ];
        const taskRow = await enqueueLIFO('DRILL_DOWN', {
            targetType: primaryBk ? 'Booking' : 'Client',
            targetId: primaryBk ? primaryBk.id : c.id,
            dedupTarget: true,
            input: {
                clientId: c.id,
                missing,
                ...(primaryBk && primaryBk.startDate ? { startDate: primaryBk.startDate } : {}),
                attempt: 1,
                earlierAttempts: earlier,
                reason: customReason || 'user_rejected_email',
                userOrdered: true
            }
        });
        const label = c.company || c.name || c.id;
        lines.push(`${label}: cleared ${oldEmail || '(no email)'}, kept brewing (${bkIds.length} booking(s)), queued LIFO DRILL_DOWN [${taskRow.id}] (${missing.join(', ')})`);
    }

    wakeConductor();
    const cond = conductorStatus();
    if (!(cond && cond.armed)) armConductor({ targetHot: 1 });
    logInfo(`redrill: ${lines.join(' | ')}`);
    return createUserVisibleResponse(id, `Queued real-contact drill-down for ${lines.length} client(s) (kept brewing, NOT buried):\n` + lines.join('\n'));
}

async function draftOneClient(target, args) {
    let clientId = null;
    let adhocClient = null;
    let label = '';
    if (typeof target === 'string') {
        const s = target.trim();
        if (s.includes('@')) {
            const found = await prisma.client.findFirst({ where: { email: { contains: s } } });
            if (found && String(found.email || '').trim().toLowerCase() === s.toLowerCase()) {
                clientId = found.id;
                label = found.company || found.name || found.email;
            } else {
                adhocClient = { name: '', company: '', email: s };
                label = s;
            }
        } else {
            const found = await prisma.client.findUnique({ where: { id: s } });
            if (!found) return `NOT DRAFTED: no client with id "${s}".`;
            clientId = found.id;
            label = found.company || found.name || found.email || s;
        }
    } else if (target && typeof target === 'object') {
        adhocClient = target;
        label = target.company || target.name || target.email || 'row';
    }
    const { run } = require('./workers/DraftOutreachWorker');
    const deps = {
        ...(clientId ? { clientId } : { adhocClient }),
        userOrdered: true,
        force: !!(args.force === true || args.force === 'true'),
        ...(args.preview ? { preview: true } : { pipelineSave, pipelineMarkSent })
    };
    const r = await run({ targetId: null, input: JSON.stringify({ instructions: args.instructions || '' }) }, deps);
    const p = r.preview;
    const head = args.preview ? 'SAMPLE DRAFT (nothing saved, nothing in Gmail)'
               : /Gmail draft FAILED/.test(r.summary || '') ? `NOT IN GMAIL: ${r.summary}`
               : `DRAFTED: ${r.summary}`;
    return p ? `${head}\n\nTo: ${p.to}\nSubject: ${p.subject}\n\n${p.body}`
             : `NOT DRAFTED (${label}): ${r.summary}`;
}

function parseListFileEmails(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    const seen = new Set();
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('|')) continue;
        const cells = t.split('|').slice(1, -1).map(c => c.trim());
        if (cells.length < 3) continue;
        if (/^[-:\s]+$/.test(cells[0]) || /^name$/i.test(cells[0])) continue;
        const name = /^not found$/i.test(cells[0]) ? '' : cells[0];
        const company = cells[1] || '';
        const m = cells[2].match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
        if (!m) continue;
        const email = m[0].trim();
        const key = email.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name, company, email });
    }
    return out;
}

async function draftOneBooking(bookingId, args) {
    {
        let booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { client: { select: { company: true, name: true } } }
        });
        if (!booking) return `NOT DRAFTED: no booking with id "${bookingId}".`;
        // RESOLVE, DON'T REFUSE (2026-11-18). A client has several bookings: the past gig they
        // paid for, and the upcoming one outreach is about. The chat model routinely grabs
        // the past one (a lookup by client returns it first). The old guard refused and said
        // "dismiss it instead" -- and the model OBEYED, dismissing Abigail Munson's real $500
        // 2025 gig (and zeroing her scores) when the user only asked for a sample email.
        // Now: if the given booking is before the window, draft for this client's own
        // upcoming in-window booking. If there is none, say so and tell the model to change nothing.
        if (booking.startDate && booking.startDate < bookingWindowStart()) {
            const live = await prisma.booking.findFirst({
                where: { clientId: booking.clientId, shared: false, status: { in: ['hot', 'brewing'] },
                         startDate: { gte: bookingWindowStart() } },
                orderBy: { startDate: 'asc' },
                include: { client: { select: { company: true, name: true } } }
            });
            // No upcoming row: draft from the past gig itself (re-hire letter). Past clients
            // ARE the CRM use case; refusing them was wrong.
            if (live) {
                logInfo(`enqueue: "${booking.title}" is past; drafting for this client's upcoming "${live.title}" (${live.startDate.toISOString().slice(0, 10)}) instead.`);
                booking = live;
                bookingId = live.id;
            }
        }
        const bLabel = `${booking.title || bookingId} (${(booking.client && (booking.client.company || booking.client.name)) || 'no client'})`;
        // SAMPLE (2026-11-20): same worker, same prompt, same LLM -- returns the exact
        // draft instead of saving it / putting it in Gmail / marking contacted.
        // ONE MECHANISM, RUN NOW, SHOWN NOW (2026-11-20): sample and real draft both run the
        // worker inline and return the full email. Real = also saved + Gmail Drafts + contacted.
        const { run } = require('./workers/DraftOutreachWorker');
        const r = await run({ targetId: bookingId, input: JSON.stringify({ instructions: args.instructions || '' }) },
                            args.preview ? { preview: true, userOrdered: true, force: !!(args.force === true || args.force === 'true') }
                                         : { pipelineSave, pipelineMarkSent, userOrdered: true, force: !!(args.force === true || args.force === 'true') });
        const p = r.preview;
        // DRAFTED means IN GMAIL. A Gmail failure is NOT IN GMAIL, never counted as drafted.
        const head = args.preview ? 'SAMPLE DRAFT (nothing saved, nothing in Gmail)'
                   : /Gmail draft FAILED/.test(r.summary || '') ? `NOT IN GMAIL: ${r.summary}`
                   : `DRAFTED: ${r.summary}`;
        return p ? `${head}\n\nTo: ${p.to}\nSubject: ${p.subject}\n\n${p.body}`
                 : `NOT DRAFTED (${bLabel}): ${r.summary}`;
    }
}


// ============================================================================
// JUDGE -- extracted to judge.js
// ============================================================================
// judgeAffected (the in-process scoring authority) + dismiss/judge_affected
// handlers. Imported by same names so save, the executor, and the share.js
// factory wiring below resolve unchanged. See judge.js.
const { judgeAffected, pipelineDismissBooking, pipelineJudgeAffected, actedOnData, buildActedVetoSets, actedVetoHit } = require('./judge');
const { sweepBounces } = require('./bounceSweep');

// ============================================================================
// SHARE BOOKING -- the only sanctioned marketplace posting path (Phase 5)
// ============================================================================
// The whole share_booking path (gates, draft validation, payload build, Leedz
// POST) lives in share.js. judgeAffected (the in-process Judge) + VALID_OBJECTIVES
// are injected; VALID_OBJECTIVES is passed as a thunk because it is a const
// declared further down this file than this wire-up point. See share.js.
const { pipelineShareBooking } = require('./share').createShareHandlers({
    judgeAffected,
    getValidObjectives: () => VALID_OBJECTIVES,
});

// ============================================================================
// TASK PLANNER -- procedural state machine for the new architecture
// ============================================================================

// Per-Task-type planner limits. Hardcoded defaults preserved as fallback;
// precrime_config.json taskLimits overrides on a per-key basis (Subproject 10).
const _TASK_TYPE_LIMITS_DEFAULT = {
    REBOOK:           1,   // in-process procedural/drafting applet for past paying anniversaries
    LIST_RESEARCH:    2,   // a list the user asked for (research_list); the conductor runs it first (2026-12-13)
    EVENT_HUNT:       2,   // concurrent web hunts for real dated events reasoned from the calendar (2026-12-09)
    MINE_REASON:      2,   // concurrent curiosity hunts over the OWN-BOOK lane (mine-first, 2026-08-08)
    DISCOVER_SOURCES: 1,
    SCRAPE_SOURCE:    5,
    APPLY_FACTLET:    5,
    DRILL_DOWN:       3,   // concurrent near-hot drill-downs (reserved slice)
    DRILL_CONTAINER:  1,   // concurrent container drills. PRIVATE > public (2026-07-19): containers get one slot, private-demand scraping and drill-downs get the rest
    LAST_30_DAYS:     1,   // SERIALIZED: concurrent last30days python workers collide on a shared file ("being used by another process" / exit 1). One at a time until the script uses per-run isolation.
    FIND_CLIENT_SOURCES: 5,
    ENRICH_CLIENT:    10,
    JUDGE_AFFECTED:   25,  // in-process + cheap; let the proactive sweep (Stage 2b) drain eligible bookings fast
    SHOW_HOT_LEEDZ:   1,
    SHARE_BOOKING:    3,
    DRAFT_OUTREACH:   5,
    BOUNCE_SWEEP:     1    // in-process Gmail poll; one at a time, cooldown-gated in the planner
};
const _CFG_TASK_LIMITS = (PRECRIME_CONFIG && PRECRIME_CONFIG.tasks && PRECRIME_CONFIG.tasks.limits) || {};
const TASK_TYPE_LIMITS = Object.assign({}, _TASK_TYPE_LIMITS_DEFAULT, _CFG_TASK_LIMITS);

// Session budgets: maximum TOTAL Tasks of each type that one Session may
// create across the whole run (any status counts -- not just open). Distinct
// from TASK_TYPE_LIMITS, which is a concurrency cap on ready+claimed Tasks.
// Budget-exhausted inputs (Sources, Clients, Factlets, Bookings) stay in
// SQLite for the next Session; nothing is deleted.
const _TASK_SESSION_BUDGETS_DEFAULT = {
    REBOOK:           50,
    EVENT_HUNT:       100, // continuous waves until user pauses/shuts down
    LIST_RESEARCH:    500, // one task per area of a user's list; created by research_list, not the planner
    MINE_REASON:      100, // continuous own-book curiosity waves
    DISCOVER_SOURCES: 1,
    SCRAPE_SOURCE:    25,
    APPLY_FACTLET:    50,
    DRILL_DOWN:       100, // continuous vertical LIFO drill-downs without artificial cap
    DRILL_CONTAINER:  2,   // was 5 -- containers de-emphasized: they sell YOU a booth
    LAST_30_DAYS:     12,   // total last30days seeds per session (no Tavily involved)
    FIND_CLIENT_SOURCES: 10, // was 25 -- 2 Tavily searches per run; missing-email clients only
    ENRICH_CLIENT:    50,
    JUDGE_AFFECTED:   150,  // proactive sweep can queue every eligible booking in one session
    SHOW_HOT_LEEDZ:   1,
    SHARE_BOOKING:    10,
    DRAFT_OUTREACH:   25,
    BOUNCE_SWEEP:     30    // cheap Gmail polls; cooldown in the planner is the real throttle
};

// ----------------------------------------------------------------------------
// Objective hierarchy. Mode = how the agent is being driven (interactive vs
// headless); Objective = what end state Tasks should aim for. The Planner uses
// objective to gate SHARE_BOOKING (marketplace path) and DRAFT_OUTREACH
// (outreach path) independently. See templates/GOOSE.md for the contract.
// ----------------------------------------------------------------------------
const VALID_OBJECTIVES = new Set(['marketplace', 'share', 'outreach', 'hybrid']);

function normalizeObjective(rawObjective, mode) {
    if (rawObjective !== undefined && rawObjective !== null && rawObjective !== '') {
        let obj = String(rawObjective).toLowerCase();
        if (obj === 'share') obj = 'marketplace';   // 'share' is the user-facing alias
        if (!VALID_OBJECTIVES.has(obj)) {
            const err = new Error(`plan_tasks: invalid objective "${rawObjective}". Expected one of: share, outreach, hybrid.`);
            err.code = -32602;
            throw err;
        }
        return obj;
    }
    if (mode === 'headless') return 'marketplace';
    return 'hybrid';   // workflow, hot_only, anything else
}
const _CFG_SESSION_BUDGETS = (PRECRIME_CONFIG && PRECRIME_CONFIG.tasks && PRECRIME_CONFIG.tasks.sessionBudgets) || {};
const TASK_SESSION_BUDGETS = Object.assign({}, _TASK_SESSION_BUDGETS_DEFAULT, _CFG_SESSION_BUDGETS);

const TASK_TYPES = new Set(Object.keys(_TASK_TYPE_LIMITS_DEFAULT));
const _CFG_CLAIM_TIMEOUT = PRECRIME_CONFIG && PRECRIME_CONFIG.recycler && PRECRIME_CONFIG.recycler.claimTimeoutMinutes;
const CLAIM_TIMEOUT_MINUTES = Number.isFinite(_CFG_CLAIM_TIMEOUT) ? _CFG_CLAIM_TIMEOUT : 10;
const _CFG_WORKFLOW_STRATEGY = (PRECRIME_CONFIG && PRECRIME_CONFIG.tasks && PRECRIME_CONFIG.tasks.workflowStrategy) || {};
const FACTLET_BACKLOG_DISCOVERY_PAUSE = Number.isFinite(_CFG_WORKFLOW_STRATEGY.factletBacklogDiscoveryPause)
    ? _CFG_WORKFLOW_STRATEGY.factletBacklogDiscoveryPause
    : 25;
// How often the planner may emit a BOUNCE_SWEEP (Gmail poll). The self-feed loop
// replans as fast as every 30s; this throttles the actual Gmail API polling.
const _CFG_BOUNCE_COOLDOWN = _CFG_WORKFLOW_STRATEGY.bouncePollCooldownMs;
const BOUNCE_POLL_COOLDOWN_MS = Number.isFinite(_CFG_BOUNCE_COOLDOWN) ? _CFG_BOUNCE_COOLDOWN : 5 * 60 * 1000;
const TASK_TERMINAL_STATUSES = ['done', 'failed', 'cancelled'];
// Claim order mirrors the business loop (DOCS/WHAT_I_LEARNED.md):
//   judge first   -- we must know if hot work already exists before doing
//                    anything else
//   hot action    -- once judged hot, the workflow interrupts and presents
//                    / shares / drafts
//   apply         -- consume known evidence (Factlets) before spending search
//                    effort improving Clients
//   enrich        -- improve one Client after judging current evidence
//   scrape / discover -- LAST: they create more input, must not run while the
//                    existing input pile is unprocessed
//
// Worker skills that pass `types:[...]` override this priority for THAT one
// claim only (e.g. apply-factlet.md claims types:["APPLY_FACTLET"]).
const TASK_CLAIM_PRIORITY = [
    'REBOOK',
    'JUDGE_AFFECTED',
    'SHOW_HOT_LEEDZ',
    'SHARE_BOOKING',
    'DRAFT_OUTREACH',
    'LIST_RESEARCH',
    'APPLY_FACTLET',
    'EVENT_HUNT',
    'MINE_REASON',
    'FIND_CLIENT_SOURCES',
    'ENRICH_CLIENT',
    'SCRAPE_SOURCE',
    'DISCOVER_SOURCES'
];

function taskRowToPacket(row) {
    if (!row) return null;
    return {
        id:         row.id,
        type:       row.type,
        status:     row.status,
        sessionId:  row.sessionId,
        targetType: row.targetType,
        targetId:   row.targetId,
        input:      row.input ? safeJsonParse(row.input) : null,
        output:     row.output ? safeJsonParse(row.output) : null,
        error:      row.error,
        claimedAt:  row.claimedAt,
        claimedBy:  row.claimedBy,
        createdAt:  row.createdAt,
        updatedAt:  row.updatedAt,
        finishedAt: row.finishedAt
    };
}

function safeJsonParse(s) {
    try { return JSON.parse(s); } catch { return null; }
}

// ============================================================================
// FACTLET MATCHING -- extracted to factletMatch.js
// ============================================================================
// factlet->client candidate matching + near-hot ranking + event-signal detection.
// safeJsonParse (task-util above) is injected; all else imported. See factletMatch.js.
const { parseClientSourceSummaries, candidateClientIdsForFactlet, computeNearHotBookings, factletHasEventSignal, loadCandidateClients } = require('./factletMatch').createFactletMatch({ safeJsonParse });

async function getTerminalAppliedFactletIds() {
    const rows = await prisma.task.findMany({
        where: {
            type: 'APPLY_FACTLET',
            targetType: 'Factlet',
            targetId: { not: null },
            status: { in: TASK_TERMINAL_STATUSES }
        },
        select: { targetId: true }
    });
    return new Set(rows.map(r => r.targetId).filter(Boolean));
}


async function computeWorkflowIntakeState() {
    const staleDays = await getFactletStaleDays();
    const factletCutoff = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000);
    // Claimable sources come from the markdown-backed store (ready = unscraped
    // & unclaimed this run), not the DB.
    const claimableSources = Object.values(sourceStore.counts().byChannel)
        .reduce((s, c) => s + (c.ready || 0), 0);
    const [liveFactlets, terminalAppliedFactletIds] = await Promise.all([
        prisma.factlet.findMany({
            where: { createdAt: { gte: factletCutoff }, NOT: { source: { startsWith: 'reason:' } } },
            orderBy: { createdAt: 'desc' },
            select: { id: true }
        }),
        getTerminalAppliedFactletIds()
    ]);
    const unprocessedFactletIds = liveFactlets
        .map(f => f.id)
        .filter(fid => !terminalAppliedFactletIds.has(fid));
    const strategy = unprocessedFactletIds.length >= FACTLET_BACKLOG_DISCOVERY_PAUSE
        ? 'consume_factlets'
        : 'discover_sources';
    return {
        strategy,
        factletCutoff,
        factletStaleDays: staleDays,
        liveFactletCount: liveFactlets.length,
        unprocessedFactletCount: unprocessedFactletIds.length,
        unprocessedFactletIds,
        terminalAppliedFactletIds,
        claimableSourceCount: claimableSources,
        factletBacklogDiscoveryPause: FACTLET_BACKLOG_DISCOVERY_PAUSE
    };
}

// Normalize affected-id keys from a Task output blob. Canonical keys are
// `clientIds` and `bookingIds` (matches Phase 3 worker skills and design doc).
// Legacy keys `affectedClientIds` and `affectedBookingIds` are still accepted
// so older completed Tasks keep triggering JUDGE_AFFECTED. Returns deduped
// arrays; non-array / missing values are treated as empty.
function extractAffectedIds(out) {
    const pick = (...arrs) => {
        const seen = new Set();
        const result = [];
        for (const a of arrs) {
            if (!Array.isArray(a)) continue;
            for (const v of a) {
                if (v == null) continue;
                if (seen.has(v)) continue;
                seen.add(v);
                result.push(v);
            }
        }
        return result;
    };
    if (!out || typeof out !== 'object') return { clientIds: [], bookingIds: [] };
    return {
        clientIds:  pick(out.clientIds,  out.affectedClientIds),
        bookingIds: pick(out.bookingIds, out.affectedBookingIds)
    };
}

async function reclaimStaleTasks() {
    // claimed Tasks older than the timeout become ready again.
    const cutoff = new Date(Date.now() - CLAIM_TIMEOUT_MINUTES * 60 * 1000);
    const stale = await prisma.task.findMany({
        where: { status: 'claimed', claimedAt: { lt: cutoff } },
        select: { id: true }
    });
    if (stale.length === 0) return 0;
    await prisma.task.updateMany({
        where: { id: { in: stale.map(t => t.id) } },
        data: { status: 'ready', claimedAt: null, claimedBy: null }
    });
    return stale.length;
}


// Expire bookings whose event date has passed. An event leed is perishable: once the
// date is gone the booking is dead weight — it must not be scored, enriched, or counted
// as a live future booking. INCLUDES HOT (standing rule 2026-07-13): a hot booking whose
// date passes is just as dead — "the World Cup is over" — and used to sit hot forever.
// Also resets dossierScore/intelScore on clients left with NO live future booking, so an
// expired leed's client drops out of the high-dossier bucket instead of staying "Hot".
// Idempotent; leaves shared/expired and undated bookings untouched. Returns the count.
async function expirePastBookings() {
    const now = new Date();
    const past = await prisma.booking.findMany({
        where: { status: { in: ['cold', 'brewing', 'hot'] }, startDate: { lt: now } },
        select: { id: true, clientId: true }
    });
    if (past.length === 0) return 0;
    await prisma.booking.updateMany({
        where: { id: { in: past.map(b => b.id) } },
        data: { status: 'expired' }
    });
    const cids = Array.from(new Set(past.map(b => b.clientId).filter(Boolean)));
    if (cids.length) {
        // A client that STILL has a live future booking keeps its score (that signal is
        // real); only clients with nothing live left get reset. New bookings/factlets
        // rebuild the score later.
        const stillLive = await prisma.booking.findMany({
            where: {
                clientId: { in: cids }, shared: false,
                startDate: { gte: now }, status: { in: ['cold', 'brewing', 'hot'] }
            },
            select: { clientId: true }, distinct: ['clientId']
        });
        const liveSet = new Set(stillLive.map(b => b.clientId));
        const dead = cids.filter(c => !liveSet.has(c));
        if (dead.length) {
            await prisma.client.updateMany({
                where: { id: { in: dead } },
                data: { dossierScore: 0, intelScore: 0 }
            });
        }
    }
    return past.length;
}

// Scoring-criteria fingerprint. The proactive judge sweep (Stage 2b) dedupes by a
// per-booking watermark: skip a booking already judged since its own updatedAt. But
// editing the SCORING LENS -- VALUE_PROP.md, the classification/judge/scoring code, or
// precrime_config.json -- does NOT bump any booking's updatedAt, so the sweep would
// never re-judge existing bookings against the new lens. THAT is the "a human has to
// say 'rescore'" gap. We hash the scoring inputs at startup; if they changed since the
// last run, we set a re-judge FLOOR (SCORING_CRITERIA_CHANGED_AT) so every eligible
// booking is re-scored once against the new criteria, then the normal watermark
// resumes. Fully automatic -- the orchestrator never asks the user to rescore.
let SCORING_CRITERIA_CHANGED_AT = 0;   // epoch ms; 0 = criteria unchanged this run
function initScoringFingerprint() {
    const inputs = [
        path.join(PRECRIME_ROOT, 'DOCS', 'VALUE_PROP.md'),
        // PROMPTS.json carries the judgeLeed prompt + mode guidance -- editing it changes
        // every verdict, so it is scoring lens (was missing: judge-prompt edits never
        // triggered the auto re-judge; found via the Angels Fiesta stuck-brewing case).
        path.join(PRECRIME_ROOT, 'DOCS', 'PROMPTS.json'),
        path.join(PRECRIME_ROOT, 'precrime_config.json'),
        path.join(__dirname, 'classification.js'),
        path.join(__dirname, 'judge.js'),
        path.join(__dirname, 'factlets.js')
    ];
    const h = crypto.createHash('sha256');
    for (const f of inputs) {
        try { h.update(f + '\0'); h.update(fs.readFileSync(f)); }
        catch (_) { h.update(f + '\0MISSING'); }
    }
    const fp = h.digest('hex');
    // File format: line 1 = fingerprint hash, line 2 = changedAt epoch ms (the re-judge
    // floor). The floor MUST be persisted alongside the hash: it used to live only in
    // memory while the hash was written eagerly at detection time, so a restart between
    // lens-change detection and the actual sweep (e.g. dormant hot-only sessions in
    // between) made the next boot read "unchanged" and zero the floor -- the one-time
    // re-judge of the whole brewing backlog was silently dropped (observed 2026-07-14).
    // Persisting the floor is self-limiting, not churn: each booking is re-judged at
    // most once after a change, because its lastJudged watermark then exceeds the floor.
    const fpFile = path.join(path.dirname(dbPath), '.scoring_fingerprint');
    let prev = null, prevChangedAt = 0;
    try {
        const lines = fs.readFileSync(fpFile, 'utf8').split(/\r?\n/);
        prev = (lines[0] || '').trim() || null;
        prevChangedAt = parseInt((lines[1] || '').trim(), 10) || 0;
    } catch (_) {}
    if (prev !== fp) {
        SCORING_CRITERIA_CHANGED_AT = Date.now();
        try { fs.writeFileSync(fpFile, `${fp}\n${SCORING_CRITERIA_CHANGED_AT}`); }
        catch (e) { logError(`scoring fingerprint write failed: ${e.message}`); }
        console.error(prev === null
            ? '[scoring] no prior fingerprint — baselining; eligible bookings judged fresh this run.'
            : '[scoring] criteria changed since last run — auto re-judging eligible bookings against the new lens (no prompt).');
    } else {
        SCORING_CRITERIA_CHANGED_AT = prevChangedAt;
        console.error(prevChangedAt
            ? `[scoring] criteria unchanged; persisted re-judge floor active (${new Date(prevChangedAt).toISOString()}) — bookings not judged since then get one re-judge.`
            : '[scoring] criteria unchanged since last run.');
    }
}

async function cleanupOpenTasksOnStartup() {
    const now = new Date();
    const sessions = await prisma.session.updateMany({
        where: { status: 'active' },
        data: {
            status: 'abandoned',
            finishedAt: now
        }
    });
    // A LIST the user asked for AND today's PlanMove tasks survive a restart:
    // interrupted claimed tasks reset to ready so the conductor resumes them seamlessly.
    const todayPlan = todayPlanTargetId();
    await prisma.task.updateMany({
        where: {
            status: 'claimed',
            OR: [{ type: 'LIST_RESEARCH' }, { targetType: 'PlanMove', targetId: todayPlan }]
        },
        data: { status: 'ready', claimedAt: null, claimedBy: null }
    });
    const result = await prisma.task.updateMany({
        where: {
            status: { in: ['ready', 'claimed'] },
            type: { not: 'LIST_RESEARCH' },
            NOT: [
                { AND: [{ targetType: 'PlanMove' }, { targetId: todayPlan }] },
                { input: { contains: '"userOrdered":true' } }
            ]
        },
        data: {
            status: 'cancelled',
            claimedAt: null,
            claimedBy: null,
            finishedAt: now,
            error: 'startup_cleanup_open_task'
        }
    });
    if (result.count > 0) {
        logInfo(`Startup recycler cancelled ${result.count} open Task(s) from previous runs.`);
    }
    if (sessions.count > 0) {
        logInfo(`Startup recycler abandoned ${sessions.count} active Session(s) from previous runs.`);
    }
    return { cancelledTasks: result.count, abandonedSessions: sessions.count };
}

// Ensure a Planner Session exists for this run. If session_id was passed and is
// still active, reuse it. Otherwise reuse the most recent active Session whose
// workflow matches this planner mode, or open a new one. The Planner is now the
// authoritative source of session lifecycle for Task-based runs; the older
// start_session / report_session path remains for legacy callers.
async function ensurePlannerSession(mode, providedSessionId) {
    if (providedSessionId) {
        const s = await prisma.session.findUnique({ where: { id: providedSessionId } });
        if (!s) {
            const err = new Error(`plan_tasks: session_id "${providedSessionId}" not found`);
            err.code = -32602;
            throw err;
        }
        if (s.status !== 'active') {
            const err = new Error(`plan_tasks: session "${providedSessionId}" is ${s.status}, not active`);
            err.code = -32602;
            throw err;
        }
        return s;
    }
    const active = await prisma.session.findFirst({
        where: { status: 'active', workflow: mode },
        orderBy: { startedAt: 'desc' }
    });
    if (active) return active;
    const sid = 'ses_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return await prisma.session.create({
        data: { id: sid, workflow: mode, status: 'active', startedAt: new Date() }
    });
}

// Conductor self-feed bridge. The conductor loop calls this when its queue is
// idle. We invoke the planner with NO session_id, so ensurePlannerSession reuses
// the active session (continuing the orchestrator's run) or — once a session's
// budget exhausts and it auto-closes — opens a FRESH session with a fresh budget.
// The planner's own strategy state machine handles the phase transition: it emits
// APPLY_FACTLET while the factlet backlog is high, then switches to client
// enrichment + source discovery once the backlog drops below the pause threshold.
// Returns a compact summary the conductor uses to decide whether to keep going.
async function conductorReplan() {
    const mode = (process.env.PRECRIME_MODE === 'headless') ? 'headless' : 'workflow';
    const objective = process.env.PRECRIME_OBJECTIVE || 'hybrid';
    let data = null;
    try {
        const resp = await pipelinePlanTasks('conductor-replan', { mode, objective });
        const text = resp && resp.result && resp.result.content && resp.result.content[0] && resp.result.content[0].text;
        data = text ? JSON.parse(text) : null;
    } catch (e) {
        logError(`conductorReplan failed: ${e.message}`);
        return { createdTotal: 0, backlogRemaining: null, strategy: null, sessionClosed: false, closeReason: 'replan_error' };
    }
    if (!data) {
        return { createdTotal: 0, backlogRemaining: null, strategy: null, sessionClosed: false, closeReason: 'parse_error' };
    }
    const createdTotal = Object.values(data.counts || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    const ws = data.workflowStrategy || null;
    return {
        createdTotal,
        backlogRemaining: ws ? ws.unprocessedFactletCount : null,
        strategy:         ws ? ws.strategy : null,
        sessionClosed:    !!data.sessionClosed,
        closeReason:      data.closeReason || null
    };
}

// In-process task executor. The conductor calls this for IN_PROCESS_TYPES
// (JUDGE_AFFECTED, SHOW_HOT_LEEDZ) instead of spawning a worker. JUDGE_AFFECTED is
// the hot-leedz maker: it runs judgeAffected() over the affected clients/bookings
// and promotes qualifying bookings to status=hot. Completing it (status=done)
// auto-stamps the source task as judged (see pipelineCompleteTask), so the planner
// stops re-creating it. SHOW_HOT_LEEDZ is a no-op presenter in autonomous mode —
// the hot bookings persist and are visible via status / report_session / the
// show-hot-leedz menu option — so we just mark it done with a summary so it does
// not keep re-gating the planner. Uses the server's configured LLM (e.g. openrouter
// → gemini-flash), NOT a spawned worker.
// Uniform In-Process Node Applet Registry executed by conductor.js.
const APPLETS = {
    REBOOK: async (task) => {
        const { run } = require('./workers/RebookWorker');
        const r = await run(task, { draftOneBooking });
        await pipelineCompleteTask('inproc-rebook', {
            taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error
        });
        return { type: task.type, summary: r.summary };
    },
    JUDGE_AFFECTED: async (task, input) => {
        const clientIds  = Array.isArray(input && input.clientIds)  ? input.clientIds  : [];
        const bookingIds = Array.isArray(input && input.bookingIds) ? input.bookingIds : [];
        let transitions = [];
        let judgedLabels = [];
        if (clientIds.length || bookingIds.length) {
            const result = await judgeAffected({ clientIds, bookingIds, reason: 'judge_affected_task', writeStatus: true });
            transitions = (result && Array.isArray(result.changed)) ? result.changed : [];
            judgedLabels = (result && Array.isArray(result.labels)) ? result.labels : [];
        }
        const changed = transitions.length;
        const nameList = (arr) => {
            const shown = arr.slice(0, 2).map(l => `"${l}"`).join(', ');
            return arr.length > 2 ? `${shown} +${arr.length - 2} more` : shown;
        };
        const summary = changed
            ? transitions.map(t => `"${t.label || t.bookingId}" ${t.from}->${t.to}`).join('; ')
            : (judgedLabels.length ? `${nameList(judgedLabels)}: unchanged` : 'nothing live to judge (past-due or empty)');
        await pipelineCompleteTask('inproc-judge', {
            taskId: task.id, status: 'done',
            output: { clientIds, bookingIds, changed, transitions, summary }
        });
        const hotProduced = transitions.filter(tr => tr && tr.to === 'hot').length;
        return { type: task.type, changed, hotProduced, summary };
    },
    SHOW_HOT_LEEDZ: async (task) => {
        const hotCount = await prisma.booking.count({
            where: { status: 'hot', shared: false, startDate: { gte: new Date() } }
        });
        const summary = `${hotCount} hot booking(s) ready to present (query via status / show-hot-leedz)`;
        await pipelineCompleteTask('inproc-showhot', { taskId: task.id, status: 'done', output: { hotCount, summary } });
        return { type: task.type, hotCount, summary };
    },
    BOUNCE_SWEEP: async (task) => {
        const result = await runBounceSweepOnce();
        await pipelineCompleteTask('inproc-bounce', { taskId: task.id, status: 'done', output: result });
        return { type: task.type, summary: result.summary };
    },
    APPLY_FACTLET: async (task) => {
        const { run } = require('./workers/ApplyFactletWorker');
        const r = await run(task, { pipelineSave });
        await pipelineCompleteTask('inproc-apply', { taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error });
        return { type: task.type, summary: r.summary };
    },
    LAST_30_DAYS: async (task) => {
        const { run } = require('./workers/Last30DaysWorker');
        const r = await run(task, { pipelineSave });
        await pipelineCompleteTask('inproc-l30d', { taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error });
        return { type: task.type, summary: r.summary };
    },
    FIND_CLIENT_SOURCES: async (task) => {
        const { run } = require('./workers/FindClientSourcesWorker');
        const r = await run(task, { pipelineSave });
        await pipelineCompleteTask('inproc-findsrc', { taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error });
        return { type: task.type, summary: r.summary };
    },
    ENRICH_CLIENT: async (task) => {
        const { run } = require('./workers/EnrichClientWorker');
        const r = await run(task, { pipelineSave });
        await pipelineCompleteTask('inproc-enrich', { taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error });
        return { type: task.type, summary: r.summary };
    },
    DRAFT_OUTREACH: async (task) => {
        const { run } = require('./workers/DraftOutreachWorker');
        const r = await run(task, { pipelineSave, pipelineMarkSent });
        await pipelineCompleteTask('inproc-draft', { taskId: task.id, status: r.status || 'done', output: r.output || {}, error: r.error });
        return { type: task.type, summary: r.summary };
    }
};

async function runInProcessTask(task) {
    const input = task.input ? safeJsonParse(task.input) : {};
    const applet = APPLETS[task.type];
    if (!applet) {
        await pipelineCompleteTask('inproc-unknown', { taskId: task.id, status: 'failed', error: `no in-process applet for ${task.type}` });
        return { type: task.type, error: 'no_handler' };
    }
    return await applet(task, input);
}

// SERIALIZE planner passes (2026-07-19). The conductor fires a replan on every
// task completion, so replans OVERLAP; each pass runs the read-then-create dedup
// check before the other commits, and the same Factlet gets TWO APPLY_FACTLET
// workers (measured: 12 duplicate done/done pairs out of 60 tasks in 4h -- ~40%
// of the batch was duplicate LLM spend). One planner pass at a time; an
// overlapping call is a no-op the conductor reads as "0 created this cycle".
let PLAN_TASKS_IN_FLIGHT = false;

// USER-ORDERED TASK (2026-08-04) -- "DRILL_DOWN Rock Dimension" must be ONE
// call, not an argument. plan_tasks is system-wide and budget-gated; when the
// user names ONE client, enqueue creates that task DIRECTLY -- no planner pass,
// no budget gate -- and puts it ON TOP OF THE STACK: createdAt is backdated 1s
// before the oldest ready task of the same type, and dispatch is oldest-first
// within a type (with drills fetched before everything else, see db.js), so the
// user's order is the next task claimed. If the conductor is dormant (interactive
// session where RUN_WORKFLOW was never picked) it is armed with a bounded goal
// (targetHot 1) so the order actually runs instead of sitting in a dead queue.
// ============================================================================
// LIST RESEARCH (2026-12-13). The user asks the chat for a list ("senior centers and care
// facilities in my area with their activities director and email, in TMP.md"). The chat does
// NOT search. research_list turns the request into one LIST_RESEARCH task per area of the
// VALUE_PROP service area (plus one for the user's own past clients); the conductor runs them
// one after another until every area is done; each worker writes its finds to the file through
// list_row. The model never decides when the list is finished: the queue does.
// ============================================================================
const LIST_HEADER = '| Name | Organization | Email | Past client |\n|---|---|---|---|';
const LIST_PAST = 'PAST CLIENTS (your own database, no web)';

function listFilePath(file) {
    const f = String(file || '').trim().replace(/^["']|["']$/g, '');
    if (!f) return null;
    const abs = path.isAbsolute(f) ? f : path.join(PRECRIME_ROOT, f);
    return /\.md$/i.test(abs) ? path.normalize(abs) : null;
}

// ONE SOURCE OF TRUTH: DOCS/VALUE_PROP.md owns geography, zip prefixes, and banned terms.
// Never hardcode city lists here; derive out-of-area checks strictly from VALUE_PROP.
function listOutOfAreaReason(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const prefixes = (VALUE_PROP && VALUE_PROP.serviceZipPrefixes) || [];
    if (prefixes.length) {
        // Match real US ZIP codes ONLY (preceded by state code/name or "zip"), NEVER 5-digit
        // street address house numbers like "14132 Hubbard St, Sylmar" or "10631 Rincon Ave".
        const zipRe = /\b(?:CA|California|AZ|NV|OR|WA|TX|NY|FL|IL|CO|UT|GA|MA|PA|OH|MI|NC|VA|MD|NJ|zip(?:\s*code)?)[:#,\s]+(\d{3})\d{2}(?:-\d{4})?\b/gi;
        let zm;
        while ((zm = zipRe.exec(t)) !== null) {
            if (!prefixes.includes(zm[1])) return `zip outside VALUE_PROP prefixes (${zm[0].trim()})`;
        }
        const allowedStates = classification.statesForZipPrefixes(prefixes);
        if (allowedStates.size) {
            const namedStates = classification.detectTextStates(t);
            if (namedStates.length && !namedStates.some(s => allowedStates.has(s))) {
                return `state outside VALUE_PROP service area (${namedStates.join(',')})`;
            }
        }
    }
    return null;
}

function readListHeader(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return '';
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        const head = [];
        for (const l of lines) {
            if (l.trim().startsWith('|')) break;
            const t = l.replace(/^#+\s*/, '').trim();
            if (t) head.push(t);
        }
        return head.join(' — ').slice(0, 600);
    } catch (_) { return ''; }
}

// The areas to cover, reasoned once from VALUE_PROP's service area by the planner model.
async function listAreas(request) {
    const geo = String((VALUE_PROP && VALUE_PROP.geography) || '').trim();
    const prompt = [
        'You split a vendor\'s service area into the places a researcher covers one at a time.',
        `SERVICE AREA, in the vendor's own words (obey EVERY exclusion strictly): ${geo || 'unknown'}`,
        `WHAT THE VENDOR WANTS LISTED: ${request}`,
        'Group the service area into 18 to 25 logical regional zones / city clusters (NOT 100 tiny micro-neighborhoods) so covering each zone in turn covers the WHOLE service area defined in SERVICE AREA above in ~30 minutes total. Obey ONLY the exclusions written in SERVICE AREA above — never invent extra exclusions.',
        'Answer with ONE JSON array of strings ONLY, no prose, no code fence: ["<area>, CA", ...]'
    ].join('\n');
    const raw = await require('./factlets').llmComplete(prompt, RUNTIME_CONFIG, 6000, 'reason');
    const s = String(raw || '');
    let arr = [];
    try { arr = JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1)); } catch (_) { arr = []; }
    const banned = (VALUE_PROP && VALUE_PROP.bannedTerms) || [];
    const isBanned = (a) => {
        const hay = classification.banText(a);
        return banned.some(t => { const n = classification.banText(t); return n && hay.includes(n); });
    };
    const seen = new Set();
    return (Array.isArray(arr) ? arr : [])
        .map(a => String(a || '').replace(/\s+/g, ' ').trim())
        .filter(a => a && a.length < 80 && !isBanned(a) && !listOutOfAreaReason(a))
        .filter(a => { const k = a.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
        .slice(0, 250);   // a safety bound only: the whole service area must fit (80 cut off Orange County and Santa Barbara)
}

async function pipelineResearchList(id, args) {
    let request = String(args.request || '').trim();
    const file = listFilePath(args.file);
    if (!file) return createErrorResponse(id, -32602, 'research_list needs file: the .md file the user named (for example TMP.md).');
    // TOPIC INHERITANCE (2026-12-14): when the user says "continue your work" or "30 more rows"
    // into an existing list file (TMP.md), inherit the file's title/topic header so workers
    // NEVER lose the original target criteria and dump random venues into the file.
    const fileHeader = readListHeader(file);
    if (fileHeader) {
        const looksLikeContinuation = !request || request.length < 50 || /\b(continue|keep going|resume|finish|more rows|complete rows|keep building|carry on)\b/i.test(request);
        if (looksLikeContinuation) {
            request = request ? `${fileHeader} (User note: ${request})` : fileHeader;
        }
    }
    if (!request) return createErrorResponse(id, -32602, 'research_list needs request: the user\'s own words, what to list.');
    // RESUME: an unfinished list into the same file goes on where it stopped ("keep going", or
    // after a restart). Nothing is queued twice. A different file starts a new list.
    const open = await prisma.task.findMany({ where: { type: 'LIST_RESEARCH', status: { in: ['ready', 'claimed'] } }, select: { input: true } });
    const same = open.filter(t => { try { return String(listFilePath(JSON.parse(t.input).file)).toLowerCase() === file.toLowerCase(); } catch (_) { return false; } });
    if (same.length) {
        const c = conductorStatus();
        const wasArmed = !!(c && c.armed);
        if (!wasArmed) armConductor({ listOnly: true });
        const progress = (await listJobLines())[0] || '';
        logInfo(`research_list: resumed the unfinished list into ${file} (${same.length} areas left)${wasArmed ? '' : '; conductor started for the list'}.`);
        return createUserVisibleResponse(id, [
            `YOUR LIST IS STILL GOING: nothing was queued twice. ${progress}`,
            `Workers ${wasArmed ? 'are on it' : 'started again'}; every find goes into ${path.basename(file)} as it is found. They stop when the last area is done.`,
            'A different list: name a different file.'
        ].join('\n'));
    }
    if (!fs.existsSync(file)) fs.writeFileSync(file, `# ${request.slice(0, 120)}\n\n${LIST_HEADER}\n`, 'utf8');
    const areas = await listAreas(request);
    if (!areas.length) return createErrorResponse(id, -32603, 'research_list: the planner model did not return the areas to cover. Nothing was queued. Ask again.');
    // A new list replaces an unfinished one: its areas not yet started are cancelled.
    const dropped = await prisma.task.updateMany({
        where: { type: 'LIST_RESEARCH', status: 'ready' },
        data: { status: 'cancelled', finishedAt: new Date(), error: 'replaced by a newer list' }
    });
    const job = Date.now().toString(36);
    const all = [LIST_PAST, ...areas];
    const t0 = Date.now();
    for (let i = 0; i < all.length; i++) {
        await prisma.task.create({ data: {
            type: 'LIST_RESEARCH', status: 'ready', targetType: 'List',
            input: JSON.stringify({ job, request, area: all[i], file }),
            createdAt: new Date(t0 + i)   // the conductor takes the oldest first: areas run in this order
        } });
    }
    const c = conductorStatus();
    let note;
    if (c && c.armed) note = c.listOnly ? 'Workers are already running; this list is next.' : 'The run is already going; your list goes ahead of everything else.';
    else { armConductor({ listOnly: true }); note = 'Workers start now and run only your list. They stop when the last area is done.'; }
    logInfo(`research_list: ${all.length} areas queued (job ${job}) for "${request.slice(0, 80)}" -> ${file}${dropped.count ? `; ${dropped.count} unstarted areas of the previous list cancelled` : ''}`);
    return createUserVisibleResponse(id, [
        `LIST QUEUED: ${all.length} areas, one worker per area. ${note}`,
        `Every find goes into ${path.basename(file)} the moment it is found, and is saved as a client.`,
        `Areas: ${all.join('; ')}`,
        ...(dropped.count ? [`(${dropped.count} areas of your previous list, not yet started, were cancelled.)`] : []),
        'Say "status" to see how many areas are done.'
    ].join('\n'));
}

// One find from a list worker: written to the user's file (deduplicated) and saved as a client.
async function pipelineListRow(id, args) {
    const task = args.taskId ? await prisma.task.findUnique({ where: { id: String(args.taskId) } }) : null;
    if (!task || task.type !== 'LIST_RESEARCH') return createErrorResponse(id, -32602, 'list_row is for list workers only.');
    let inp = {};
    try { inp = JSON.parse(task.input || '{}'); } catch (_) {}
    const file = listFilePath(inp.file);
    if (!file) return createErrorResponse(id, -32603, 'list_row: this task has no list file.');
    // The find rides in args.row (the advertised shape); a flat call works too.
    let r = args.row;
    if (typeof r === 'string') { try { r = JSON.parse(r); } catch (_) { r = null; } }
    if (!r || typeof r !== 'object') r = args;
    const cell = (v) => String(v == null ? '' : v).replace(/[|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    const org = cell(r.organization);
    if (!org) return createErrorResponse(id, -32602, 'list_row needs organization (the place, with its city).');
    // GEOGRAPHY GATE FROM VALUE_PROP ONLY (2026-12-14): single source of truth.
    const outReason = listOutOfAreaReason(`${org} ${cell(r.note)}`);
    if (outReason) {
        return createSuccessResponse(id, JSON.stringify({
            result: `REFUSED (${outReason}): ${org}`,
            client: 'not saved (out of area)'
        }));
    }
    // BANNED TERMS GATE (2026-12-14): enforce VALUE_PROP bannedTerms on list rows too.
    const bannedTerms = (VALUE_PROP && VALUE_PROP.bannedTerms) || [];
    if (bannedTerms.length) {
        const hay = classification.banText(`${org} ${cell(r.name)} ${cell(r.note)}`);
        const hit = bannedTerms.find(t => { const n = classification.banText(t); return n && hay.includes(n); });
        if (hit) {
            return createSuccessResponse(id, JSON.stringify({
                result: `REFUSED (banned term "${hit}"): ${org}`,
                client: `not saved (banned term "${hit}")`
            }));
        }
    }
    const name = cell(r.name) || 'not found';
    let email = cell(r.email).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) email = '';
    const notes = [];
    // NEVER A GUESS: an address goes in only if it is written in something this task read.
    if (email && EMAIL_GATE && !require('./spend').sawEmail(task.id, email)) {
        notes.push(`EMAIL REFUSED: ${email} is not written in anything you read, so the row says "not found". Never guess an address.`);
        logInfo(`list_row: task ${task.id} tried ${email}, never seen in anything it read -- refused.`);
        email = '';
    }
    const phone = cell(r.phone);
    // The same client in the database: same email (any letter case), or same company with or
    // without the "(City)" label the list adds.
    const orgBase = org.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    // "Same company" = the stored name starts with this name and the next character is not a
    // letter or digit, spaces skipped ("X (Los Angeles)", "X, 9200 Main St" match X;
    // "Xavier" and "X Gardens" do not).
    let sameOrg = [];
    if (orgBase) {
        try {
            const cands = await prisma.client.findMany({ where: { company: { startsWith: orgBase } }, select: { id: true, company: true }, take: 50 });
            sameOrg = cands.filter(c => !/^[a-z0-9]/i.test(String(c.company).slice(orgBase.length).trimStart())).map(c => c.id);
        } catch (_) { /* exact match below still applies */ }
    }
    const who = [...(email ? [{ email: { contains: email } }] : []), { company: org }, ...(sameOrg.length ? [{ id: { in: sameOrg } }] : [])];
    // Past client: the database's own answer (a booked gig), else the worker's.
    let past = cell(r.pastClient).replace(/\(\s*\)/g, '').trim();
    let known = null;
    try {
        const c = await prisma.client.findFirst({
            where: { OR: who, bookings: { some: { status: 'booked' } } },
            select: { id: true, bookings: { where: { status: 'booked' }, orderBy: { startDate: 'desc' }, take: 1, select: { title: true, startDate: true } } }
        });
        if (c && c.bookings.length) {
            const b = c.bookings[0];
            const what = [b.startDate ? new Date(b.startDate).getFullYear() : '', cell(b.title).slice(0, 50)].filter(Boolean).join(' ');
            past = what ? `YES (${what})` : 'YES';
        }
        known = c || await prisma.client.findFirst({ where: { OR: who }, select: { id: true } });
    } catch (_) { /* the row still goes in */ }

    // Read, decide, write: synchronous, so two workers can never interleave on the file.
    const text = fs.readFileSync(file, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);
    const low = (s) => String(s).toLowerCase();
    const isRow = (l) => l.trim().startsWith('|');
    const sameEmail = email && lines.some(l => isRow(l) && low(l).includes(email));
    // Same place: the organization as written, or the same name under a different "(City)" label.
    const orgKey = (s) => low(s).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const rowOrg = (l) => { const c = l.split('|'); return c.length >= 5 ? orgKey(c[2]) : ''; };
    const at = lines.findIndex(l => isRow(l) && (low(l).includes(low(org)) || rowOrg(l) === orgKey(org))
        && (name === 'not found' || low(l).includes(low(name))));
    let result;
    if (sameEmail) result = 'ALREADY IN THE LIST (same email)';
    else if (at >= 0 && email && /\|\s*not found/i.test(lines[at])) {
        const cells = lines[at].split('|');
        if (cells.length >= 5) {
            cells[3] = ` ${email} `;
            lines[at] = cells.join('|');
            fs.writeFileSync(file, lines.join(eol), 'utf8');
            result = `EMAIL FILLED IN on the existing row for ${org}`;
        } else result = 'ALREADY IN THE LIST';
    } else if (at >= 0) result = 'ALREADY IN THE LIST (same name and organization)';
    else {
        const row = `| ${name} | ${org} | ${email || `not found${phone ? ` (phone ${phone})` : ''}`} | ${past} |`;
        const header = lines.some(l => /^\|\s*name\s*\|/i.test(l.trim())) ? '' : eol + LIST_HEADER.split('\n').join(eol);
        fs.writeFileSync(file, text.trimEnd() + header + eol + row + eol, 'utf8');
        result = `ADDED: ${row}`;
    }
    // Saved as a client too (the normal save path, with all its gates). A role inbox stays in
    // the file but is not saved as the client's email (the save refuses generic inboxes).
    // A client already in the database is never saved a second time.
    let client = 'not saved (already in the list)';
    if (!/^ALREADY/.test(result) && known) client = 'already a client in your database (not saved again)';
    else if (!/^ALREADY/.test(result)) {
        const patch = {
            name: name !== 'not found' ? name : org, company: org,
            ...(email && !require('./factlets').isGenericEmail(email) ? { email } : {}),
            ...(phone ? { phone } : {}),
            ...(cell(r.website) ? { website: cell(r.website) } : {}),
            source: cell(r.source) || cell(r.website) || 'list research',
            ...(cell(r.note) ? { clientNotes: cell(r.note).slice(0, 500) } : {})
        };
        try {
            const r = await pipelineSave(id, null, patch, null, false);
            client = r && r.error ? `not saved: ${r.error.message || 'refused'}` : 'saved';
        } catch (e) { client = `not saved: ${e.message}`; }
    }
    return createSuccessResponse(id, JSON.stringify({ result, client, ...(notes.length ? { notes } : {}) }));
}

// The status report's list line: the newest list's areas, by state.
async function listJobLines() {
    const last = await prisma.task.findFirst({ where: { type: 'LIST_RESEARCH' }, orderBy: { createdAt: 'desc' }, select: { input: true } });
    if (!last) return [];
    let inp = {};
    try { inp = JSON.parse(last.input || '{}'); } catch (_) {}
    if (!inp.job) return [];
    const rows = await prisma.task.groupBy({
        by: ['status'], where: { type: 'LIST_RESEARCH', input: { contains: `"job":"${inp.job}"` } }, _count: { _all: true }
    });
    const n = Object.fromEntries(rows.map(r => [r.status, r._count._all]));
    const total = rows.reduce((a, r) => a + r._count._all, 0) - (n.cancelled || 0);
    const bits = [`${n.done || 0} of ${total} areas done`];
    if (n.claimed) bits.push(`${n.claimed} running`);
    if (n.ready) bits.push(`${n.ready} waiting`);
    if (n.failed) bits.push(`${n.failed} failed`);
    let fileStats = '';
    try {
        const fp = listFilePath(inp.file);
        if (fp && fs.existsSync(fp)) {
            const rows = fs.readFileSync(fp, 'utf8').split(/\r?\n/).filter(l => {
                const t = l.trim();
                return t.startsWith('|') && !/^\|[\s:-]+\|/.test(t) && !/^\|\s*name\s*\|/i.test(t);
            });
            const withEmail = rows.filter(l => /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(l)).length;
            fileStats = ` — ${rows.length} rows (${withEmail} with email)`;
        }
    } catch (_) {}
    return [`LIST into ${path.basename(String(inp.file || ''))}: ${bits.join(', ')}${fileStats}.`, ''];
}

async function pipelineEnqueue(id, args) {
    const type = String(args.type || 'DRILL_DOWN').toUpperCase();
    const ENQUEUE_TYPES = new Set(['REBOOK', 'DRILL_DOWN', 'ENRICH_CLIENT', 'FIND_CLIENT_SOURCES', 'DRAFT_OUTREACH']);
    if (!ENQUEUE_TYPES.has(type)) {
        return createErrorResponse(id, -32602, `enqueue type must be one of: ${[...ENQUEUE_TYPES].join(', ')}.`);
    }
    // Research workers may only LIFO-enqueue DRILL_DOWN (vertical schema-fill), never outreach/rebook.
    if (args._worker && type !== 'DRILL_DOWN') {
        return createErrorResponse(id, -32602, `Worker ${args._worker} may only enqueue DRILL_DOWN (got ${type}).`);
    }
    // REBOOK Applet via enqueueLIFO (max-priority head of conductor queue):
    // handles both explicit `type:"REBOOK"` (scan or draft) and `type:"DRAFT_OUTREACH", rebookings:true`.
    if (type === 'REBOOK' || (type === 'DRAFT_OUTREACH' && (args.rebookings === true || args.rebookings === 'true'))) {
        const action = type === 'DRAFT_OUTREACH' || args.rebookings ? 'draft' : (args.rebookAction || 'scan');
        const taskRow = await enqueueLIFO('REBOOK', {
            targetType: 'PlanMove',
            targetId: todayPlanTargetId(),
            input: { action, preview: !!(args.preview === true || args.preview === 'true'), limit: args.limit, force: args.force }
        });
        const settled = await awaitTask(taskRow.id, 180000);
        let out = {};
        try { out = JSON.parse((settled && settled.output) || '{}'); } catch (_) {}
        if (out.reportText) return createUserVisibleResponse(id, out.reportText);
        return createSuccessResponse(id, JSON.stringify({ status: settled ? settled.status : 'queued', taskId: taskRow.id, ...out }, null, 2));
    }
    if (type === 'DRAFT_OUTREACH') {
        const BATCH_MAX = 15;
        // (1) List file (e.g. file:"TMP.md") -> draft every row with a valid email, no Booking needed.
        if (args.file) {
            const fp = listFilePath(args.file);
            if (!fp || !fs.existsSync(fp)) return createErrorResponse(id, -32602, `DRAFT_OUTREACH file not found: ${args.file}`);
            let targets = parseListFileEmails(fp);
            if (!targets.length) return createUserVisibleResponse(id, `No rows with valid email addresses found in ${path.basename(fp)}.`);
            const lim = Number(args.limit) > 0 ? Number(args.limit) : (args.preview ? 1 : BATCH_MAX);
            const rest = targets.slice(lim);
            targets = targets.slice(0, lim);
            const parts = [];
            for (const row of targets) {
                try { parts.push(await draftOneClient(row, args)); }
                catch (e) { parts.push(`NOT DRAFTED (${row.email}): ${e.message}`); }
            }
            if (rest.length && !args.preview) parts.push(`NOT RUN YET (${rest.length} more): call again with emails ${JSON.stringify(rest.map(r => r.email))}`);
            const made = parts.filter(p => p.startsWith('DRAFTED') || p.startsWith('SAMPLE')).length;
            const noGmail = parts.filter(p => p.startsWith('NOT IN GMAIL'));
            const gmailLine = noGmail.length ? `\nWARNING: ${noGmail.length} written but NOT in Gmail Drafts. Reason: ${(noGmail[0].match(/Gmail draft FAILED \(([^)]*)\)/) || [])[1] || 'see below'}.` : '';
            return createUserVisibleResponse(id, `${made} of ${targets.length}${rest.length && !args.preview ? ` (${rest.length} more left)` : ''} from ${path.basename(fp)} ${args.preview ? 'sampled (nothing saved, nothing in Gmail)' : 'in Gmail Drafts'}.${gmailLine}\n\n` + parts.join('\n\n==========\n\n'));
        }
        // (2) Direct clientIds or emails (no Booking required).
        const directClients = [...new Set([].concat(args.clientIds || [], args.clientId || [], args.emails || [], args.email || []).map(s => String(s).trim()).filter(Boolean))];
        let ids = [...new Set([].concat(args.bookingIds || [], args.bookingId || [], args.rows || []).map(s => String(s).trim()).filter(Boolean))];
        // (2b) allReady:true ("draft outreach for all ready leedz"): pull live OUTREACH-READY ids directly.
        if (!ids.length && !directClients.length && (args.allReady === true || args.allReady === 'true')) {
            await pipelineStatus('internal-allready', { report: true, outreachAll: true });
            ids = LAST_ROWS.ids.slice();
            if (!ids.length) return createUserVisibleResponse(id, 'No OUTREACH-READY leads to draft right now.');
        }
        if (!ids.length && directClients.length) {
            const parts = [];
            const rest = directClients.splice(BATCH_MAX);
            for (const target of directClients) {
                try { parts.push(await draftOneClient(target, args)); }
                catch (e) { parts.push(`NOT DRAFTED (${target}): ${e.message}`); }
            }
            if (rest.length) parts.push(`NOT RUN YET (${rest.length} more): call again with emails/clientIds ${JSON.stringify(rest)}`);
            const made = parts.filter(p => p.startsWith('DRAFTED') || p.startsWith('SAMPLE')).length;
            const noGmail = parts.filter(p => p.startsWith('NOT IN GMAIL'));
            const gmailLine = noGmail.length ? `\nWARNING: ${noGmail.length} written but NOT in Gmail Drafts. Reason: ${(noGmail[0].match(/Gmail draft FAILED \(([^)]*)\)/) || [])[1] || 'see below'}.` : '';
            return createUserVisibleResponse(id, `${made} of ${directClients.length + rest.length} ${args.preview ? 'sampled' : 'in Gmail Drafts'}${rest.length ? ` (${rest.length} not run yet, see the end)` : ''}.${gmailLine}\n\n` + parts.join('\n\n==========\n\n'));
        }
        if (!ids.length) return createErrorResponse(id, -32602, 'enqueue DRAFT_OUTREACH requires bookingIds[], clientIds[], emails[], file, or rebookings:true.');
        // Row numbers ("1", "row 1", "2-5" expanded by the model or not) -> the last printed table's ids.
        const rowExp = expandLastRows(ids);
        if (rowExp.missingRows.length) return createErrorResponse(id, -32602, `Rows ${rowExp.missingRows.join(', ')} are not in the last table shown. Show the table again (status, or the same find search), then draft by row.`);
        ids = rowExp.ids;
        const parts = [];
        const rest = ids.splice(BATCH_MAX);   // ~15s per draft; 15 per call stays under the client tool timeout
        const knownBookings = new Set((await prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true } })).map(b => b.id));
        for (const tid of ids) {
            try { parts.push(knownBookings.has(tid) ? await draftOneBooking(tid, args) : await draftOneClient(tid, args)); }
            catch (e) { parts.push(`NOT DRAFTED (${tid}): ${e.message}`); }
        }
        if (rest.length) parts.push(`NOT RUN YET (${rest.length} more): call again with bookingIds ${JSON.stringify(rest)}`);
        const made = parts.filter(p => p.startsWith('DRAFTED') || p.startsWith('SAMPLE')).length;
        const noGmail = parts.filter(p => p.startsWith('NOT IN GMAIL'));
        const gmailLine = noGmail.length
            ? `\nWARNING: ${noGmail.length} written but NOT in Gmail Drafts, clients NOT marked contacted. Reason: ${(noGmail[0].match(/Gmail draft FAILED \(([^)]*)\)/) || [])[1] || 'see below'}.`
            : '';
        return createUserVisibleResponse(id, `${made} of ${ids.length + rest.length} ${args.preview ? 'sampled' : 'in Gmail Drafts'}${rest.length ? ` (${rest.length} not run yet, see the end)` : ''}.${gmailLine}\n\n` + parts.join('\n\n==========\n\n'));
    }
    return await enqueueClientTask(id, args, type);
}


async function enqueueClientTask(id, args, type) {
    if (!args.bookingId && Array.isArray(args.bookingIds) && args.bookingIds.length) {
        const exp = expandLastRows(args.bookingIds);
        if (exp.missingRows.length) return createErrorResponse(id, -32602, `Rows ${exp.missingRows.join(', ')} are not in the last table shown.`);
        const bids = exp.ids;
        if (bids.length === 1) {
            args = { ...args, bookingId: bids[0], bookingIds: undefined };
        } else if (bids.length > 1) {
            const results = [];
            for (const bid of bids) {
                const sub = await enqueueClientTask(id, { ...args, bookingId: bid, bookingIds: undefined }, type);
                const txt = sub?.result?.content?.[0]?.text || sub?.error?.message || '';
                try { results.push(JSON.parse(txt)); } catch (_) { results.push({ bookingId: bid, raw: txt }); }
            }
            return createSuccessResponse(id, JSON.stringify({ status: 'BATCH_ENQUEUED', count: results.length, results }, null, 2));
        }
    }
    // Expand row numbers ("4", "row 4", "#4") passed in bookingId or client into Booking.id cleanly.
    const rowHint = args.bookingId || (/^(?:row\s*|#)?\d+$/i.test(String(args.client || '').trim()) ? args.client : '');
    if (rowHint) {
        const exp = expandLastRows([rowHint]);
        if (exp.missingRows.length) return createErrorResponse(id, -32602, `Row ${exp.missingRows.join(', ')} is not in the last table shown.`);
        if (exp.sawRowToken && exp.ids[0]) {
            const isBk = await prisma.booking.findUnique({ where: { id: exp.ids[0] }, select: { id: true } });
            if (isBk) args = { ...args, bookingId: exp.ids[0] };
            else { args = { ...args, clientId: exp.ids[0] }; delete args.bookingId; }
        }
    }
    // Booking-targeted vertical DRILL_DOWN (worker or user): if bookingId is passed, drill that exact
    // booking on the LIFO stack so missing schema fields (email, person, zip, time) are filled first.
    if (type === 'DRILL_DOWN' && args.bookingId) {
        const booking = await prisma.booking.findUnique({
            where: { id: String(args.bookingId) },
            include: { client: true }
        });
        if (!booking || !booking.client) {
            return createErrorResponse(id, -32602, `enqueue: no booking with id "${args.bookingId}".`);
        }
        const existingB = await prisma.task.findFirst({
            where: { type: 'DRILL_DOWN', targetType: 'Booking', targetId: booking.id, status: { in: ['ready', 'claimed'] } }
        });
        if (existingB && existingB.status === 'claimed') {
            return createSuccessResponse(id, JSON.stringify({
                status: 'ALREADY_RUNNING', taskId: existingB.id, type, bookingId: booking.id, clientId: booking.clientId,
                hint: 'A worker holds this vertical drill right now.'
            }, null, 2));
        }
        // If user re-drills a previously posted leed (sharedTo === 'leedz_api'), reopen it
        // cleanly while preserving Booking.leedId so resharing updates the existing listing.
        if (!args._worker && booking.shared && booking.sharedTo === 'leedz_api') {
            await prisma.booking.update({
                where: { id: booking.id },
                data: { shared: false, sharedTo: null, sharedAt: null, status: 'brewing' }
            });
            booking.shared = false;
            booking.sharedTo = null;
            booking.status = 'brewing';
        }
        const proc = classifyBookingProcedural(booking, booking.client);
        const derived = (proc && Array.isArray(proc.missing) && proc.missing.length) ? proc.missing : [];
        const needPhone = (!booking.client.phone || /phone/i.test(String(args.reason || ''))) ? ['client_phone'] : [];
        const missing = [...new Set([...(Array.isArray(args.missing) ? args.missing : []), ...derived, ...needPhone])];
        if (!missing.length) missing.push('client_email');
        const row = await enqueueLIFO('DRILL_DOWN', {
            targetType: 'Booking',
            targetId: booking.id,
            dedupTarget: true,
            input: {
                clientId: booking.clientId,
                missing,
                startDate: booking.startDate,
                reason: args.reason || (args._worker ? `worker_vertical:${args._worker}` : 'user_ordered'),
                ...(args._worker ? {} : { userOrdered: true })
            }
        });
        wakeConductor();
        const cond = conductorStatus();
        let conductorNote = 'conductor already running';
        if (!(cond && cond.armed) && !args._worker) {
            armConductor({ targetHot: 1 });
            conductorNote = 'conductor was dormant -- armed (auto-stops after 1 new hot leed)';
        }
        const label = booking.title || booking.client.company || booking.client.name || booking.id;
        logInfo(`enqueue: LIFO DRILL_DOWN for booking "${label}" (${booking.id}) -> ${existingB ? 'bumped to top' : 'pushed to top'} [${row.id}] missing=${missing.join(',')}.`);
        return createSuccessResponse(id, JSON.stringify({
            status: existingB ? 'BUMPED_TO_FRONT' : 'ENQUEUED',
            taskId: row.id, type, targetType: 'Booking', bookingId: booking.id, clientId: booking.clientId, missing,
            position: 'top of LIFO stack (pauses horizontal work until filled)',
            conductor: conductorNote
        }, null, 2));
    }

    // Resolve the target client: exact id wins; else substring match on
    // name/company/email (SQLite LIKE -- case-insensitive for ASCII).
    let client = null;
    if (args.clientId) {
        client = await prisma.client.findUnique({ where: { id: String(args.clientId) } });
        if (!client) return createErrorResponse(id, -32602, `enqueue: no client with id "${args.clientId}".`);
    } else {
        const q = String(args.client || '').trim();
        if (!q) return createErrorResponse(id, -32602, 'enqueue: pass bookingId, clientId, or client:"<name>".');
        const matches = await prisma.client.findMany({
            where: { OR: [
                { name:    { contains: q } },
                { company: { contains: q } },
                { email:   { contains: q } }
            ] },
            take: 6
        });
        if (matches.length === 0) {
            return createErrorResponse(id, -32602, `enqueue: no client matches "${q}".`);
        }
        if (matches.length > 1) {
            return createSuccessResponse(id, JSON.stringify({
                status: 'AMBIGUOUS',
                hint: `${matches.length} clients match "${q}". Re-call enqueue with the intended clientId.`,
                candidates: matches.map(c => ({ id: c.id, name: c.name, company: c.company, email: c.email }))
            }, null, 2));
        }
        client = matches[0];
    }
    const label = client.company || client.name || client.email || client.id;

    // If DRILL_DOWN was requested by clientId/client and the client already has a live future
    // real booking (unshared OR posted leedz_api when user-ordered), target that Booking on LIFO.
    if (type === 'DRILL_DOWN') {
        const liveB = await prisma.booking.findFirst({
            where: {
                clientId: client.id,
                startDate: { gt: new Date() },
                sourceUrl: { not: null },
                OR: [{ shared: false, status: { in: ['cold', 'brewing'] } }, ...(!args._worker ? [{ sharedTo: 'leedz_api' }] : [])]
            },
            orderBy: { startDate: 'asc' }
        });
        if (liveB && !/^(seed:|predicted:|square:forward:)/.test(String(liveB.source || ''))) {
            return await enqueueClientTask(id, { ...args, bookingId: liveB.id }, type);
        }
    }

    // One open user-order per (type, client): a ready duplicate is BUMPED to the
    // front instead of duplicated; a claimed one is already being worked.
    const existing = await prisma.task.findFirst({
        where: { type, targetType: 'Client', targetId: client.id, status: { in: ['ready', 'claimed'] } }
    });
    if (existing && existing.status === 'claimed') {
        return createSuccessResponse(id, JSON.stringify({
            status: 'ALREADY_RUNNING', taskId: existing.id, type, client: label,
            hint: 'A worker holds this task right now -- work_status shows it.'
        }, null, 2));
    }

    const { isGenericEmail } = require('./classification');
    const noPerson = client.company && String(client.name || '').trim().toLowerCase() === String(client.company).trim().toLowerCase();
    const missing = (Array.isArray(args.missing) && args.missing.length) ? args.missing
        : [...(noPerson ? ['client_name_not_person'] : []),
           ...(!client.email ? ['client_email'] : isGenericEmail(client.email) ? ['client_email_generic'] : []),
           'booking'];
    const row = await enqueueLIFO(type, {
        targetType: 'Client',
        targetId: client.id,
        dedupTarget: true,
        input: type === 'DRILL_DOWN'
            ? { clientId: client.id, missing, reason: args.reason || (args._worker ? `worker_vertical:${args._worker}` : 'user_ordered'), ...(args._worker ? {} : { userOrdered: true }) }
            : { clientId: client.id, userOrdered: true }
    });
    wakeConductor();

    // Make sure something will actually dispatch it.
    const cond = conductorStatus();
    let conductorNote = 'conductor already running';
    if (!(cond && cond.armed) && !args._worker) {
        armConductor({ targetHot: 1 });
        conductorNote = 'conductor was dormant -- armed (auto-stops after 1 new hot leed)';
    }
    logInfo(`enqueue: LIFO ${type} for "${label}" (${client.id}) -> ${existing ? 'bumped to front' : 'pushed to front'} [${row.id}]; ${conductorNote}.`);
    return createSuccessResponse(id, JSON.stringify({
        status: existing ? 'BUMPED_TO_FRONT' : 'ENQUEUED',
        taskId: row.id, type, client: label, clientId: client.id,
        position: 'top of LIFO stack (pauses horizontal work until filled)',
        conductor: conductorNote
    }, null, 2));
}

// PLANNER FOCUS (2026-07-19) -- the user's mid-session steering lever. In
// interactive mode "process the factlets, nothing else" becomes
// plan_tasks({ focus:"factlets" }): every replan (including the conductor's
// self-feed) then refuses budget to all NON-factlet task types until the
// unprocessed-factlet backlog drains to the discovery-pause threshold, at which
// point focus auto-clears and normal planning resumes. focus:"none" clears it
// immediately. In-flight tasks are never cancelled -- focus only stops NEW work.
let PLANNER_FOCUS = null;
const FOCUS_ALLOW = {
    factlets: new Set(['APPLY_FACTLET', 'JUDGE_AFFECTED', 'BOUNCE_SWEEP', 'SHOW_HOT_LEEDZ'])
};

async function pipelinePlanTasks(id, args) {
    // Focus is set/cleared BEFORE the reentrancy latch so a user directive lands
    // even when a conductor replan is mid-pass (it applies from the next pass).
    if (id !== 'conductor-replan' && args && args.focus !== undefined) {
        const f = args.focus === null ? 'none' : String(args.focus).toLowerCase();
        if (f === 'none' || f === 'clear') {
            if (PLANNER_FOCUS) logInfo(`planner focus CLEARED by user (was ${PLANNER_FOCUS}).`);
            PLANNER_FOCUS = null;
        } else if (FOCUS_ALLOW[f]) {
            PLANNER_FOCUS = f;
            logInfo(`planner focus SET: ${f} -- only ${[...FOCUS_ALLOW[f]].join('/')} until the backlog drains.`);
        } else {
            return createErrorResponse(id, -32602, `plan_tasks focus must be one of: ${Object.keys(FOCUS_ALLOW).join(', ')}, none.`);
        }
    }
    if (PLAN_TASKS_IN_FLIGHT) {
        return createSuccessResponse(id, JSON.stringify({ counts: {}, skipped: 'plan_in_flight', focus: PLANNER_FOCUS }));
    }
    PLAN_TASKS_IN_FLIGHT = true;
    try { return await pipelinePlanTasksInner(id, args); }
    finally { PLAN_TASKS_IN_FLIGHT = false; }
}

async function pipelinePlanTasksInner(id, args) {
    const mode = args.mode || 'workflow';     // 'workflow' | 'hot_only' | 'headless'

    // ARM the conductor on the orchestrator's first real workflow/headless plan
    // — this is the RUN_WORKFLOW signal. Before this, the conductor sits dormant
    // (no claim, no spawn, no self-feed), so nothing runs until the user chooses
    // to start. 'hot_only' (SHOW_HOT_LEEDZ) does NOT arm the full loop. The
    // conductor's own self-feed replan (id 'conductor-replan') never re-arms.
    if (id !== 'conductor-replan' && (mode === 'workflow' || mode === 'headless')) {
        // args.targetHot (optional int): "loop until N new hot leedz". The conductor counts
        // ->hot promotions and stops self-feed at N. No target => run continuously (until rest).
        armConductor({ targetHot: args.targetHot });
        appendPlan(`## ${hhmm()} -- workflow started` +
            `${Number(args.targetHot) > 0 ? ` (goal: ${args.targetHot} new hot leed${Number(args.targetHot) > 1 ? 'z' : ''})` : ' (continuous)'}. ` +
            `Target dates ${VALUE_PROP.earliestBookingDate || 'any'} to ${VALUE_PROP.latestBookingDate || 'any'}.`);
    }

    // Objective ('marketplace' | 'outreach' | 'hybrid') gates SHARE_BOOKING
    // and DRAFT_OUTREACH independently. Defaults: headless->marketplace,
    // anything else->hybrid. See VALID_OBJECTIVES + normalizeObjective above.
    let objective;
    try {
        objective = normalizeObjective(args.objective, mode);
    } catch (e) {
        return createErrorResponse(id, e.code || -32602, e.message || String(e));
    }
    const wantsMarketplace = (objective === 'marketplace' || objective === 'hybrid');
    const wantsOutreach    = (objective === 'outreach'    || objective === 'hybrid');

    // Planner owns Session lifecycle. Reuse or open as needed.
    let session;
    try {
        session = await ensurePlannerSession(mode, args.session_id || null);
    } catch (e) {
        return createErrorResponse(id, e.code || -32603, e.message || String(e));
    }
    const sessionId = session.id;

    // Persist the resolved objective into Session.metadata so downstream actions
    // (notably share_booking) can defense-in-depth refuse calls that disagree
    // with the active objective. Latest plan_tasks wins; legacy sessions with
    // no recorded objective are treated as permissive by share_booking.
    try {
        let meta = {};
        if (session.metadata) {
            try { meta = JSON.parse(session.metadata) || {}; } catch (_) { meta = {}; }
        }
        if (meta.objective !== objective) {
            meta.objective = objective;
            await prisma.session.update({
                where: { id: sessionId },
                data:  { metadata: JSON.stringify(meta) }
            });
        }
    } catch (e) {
        logInfo(`plan_tasks: could not stamp objective on session ${sessionId}: ${e.message}`);
    }

    // Recycle stale claims before planning so limits reflect true ready state.
    const reclaimed = await reclaimStaleTasks();
    // Expire past-date bookings so they drop out of the live/future-booking set.
    await expirePastBookings();

    const counts = {};
    const created = [];
    const workflowState = (mode === 'workflow' || mode === 'headless')
        ? await computeWorkflowIntakeState()
        : null;
    // FOCUS auto-clear: once the unprocessed-factlet backlog drains to the
    // discovery-pause threshold, the user's "factlets only" directive is
    // satisfied -- release the planner back to normal work automatically.
    if (PLANNER_FOCUS === 'factlets' && workflowState
        && workflowState.unprocessedFactletCount <= workflowState.factletBacklogDiscoveryPause) {
        logInfo(`planner focus AUTO-CLEARED: factlet backlog drained to ${workflowState.unprocessedFactletCount} (<= ${workflowState.factletBacklogDiscoveryPause}). Normal planning resumes.`);
        PLANNER_FOCUS = null;
    }
    // shouldPlanDiscovery gates only the genuinely-unbounded new-input stages
    // (DISCOVER_SOURCES, LAST_30_DAYS): pause open-ended discovery while a
    // factlet backlog is being consumed. ENRICH_CLIENT and SCRAPE_SOURCE are
    // now foundational (budget-capped, always run) and no longer gated here, so
    // shouldPlanClientEnrichment is retained (vestigial) for now rather than
    // deleted -- kept in case enrichment ever needs its own strategy gate again.
    const shouldPlanDiscovery = !workflowState || workflowState.strategy !== 'consume_factlets';
    const shouldPlanClientEnrichment = shouldPlanDiscovery;   // vestigial: no longer gates ENRICH (see Stage 5)

    // Total Tasks of each type already created in THIS Session (any status).
    // Drives the session-budget gate. Refreshed once at planning start; the
    // budget-aware createTask increments it in-memory as we go.
    const sessionCreatedSoFar = {};
    const _grouped = await prisma.task.groupBy({
        by: ['type'],
        where: { sessionId },
        _count: { _all: true }
    });
    for (const g of _grouped) sessionCreatedSoFar[g.type] = g._count._all;

    async function countReady(type) {
        return prisma.task.count({ where: { type, status: { in: ['ready', 'claimed'] } } });
    }

    // How many more Tasks of `type` may be created RIGHT NOW, gated by BOTH
    // tasks.limits (concurrency cap on open Tasks) AND tasks.sessionBudgets
    // (total-creation cap for this Session). Returns the effective max plus
    // diagnostics for inclusion in the response.
    async function createBudget(type) {
        // FOCUS gate: while a user focus is active, non-allowed types get zero
        // budget -- this single choke point is consulted by EVERY planner stage,
        // so no stage needs its own focus check.
        if (PLANNER_FOCUS && !FOCUS_ALLOW[PLANNER_FOCUS].has(type)) {
            return { eff: 0, limRem: 0, budRem: 0, openHave: 0, sessHave: 0, limit: 0, budget: 0, focusSuppressed: true };
        }
        const lim = TASK_TYPE_LIMITS[type] ?? 0;
        const bud = TASK_SESSION_BUDGETS[type] ?? 0;
        const openHave = await countReady(type);
        const sessHave = sessionCreatedSoFar[type] || 0;
        const limRem = Math.max(0, lim - openHave);
        const budRem = Math.max(0, bud - sessHave);
        return { eff: Math.min(limRem, budRem), limRem, budRem, openHave, sessHave, limit: lim, budget: bud };
    }

    // Budget-aware Task creator. Refuses (returns null) when either the open
    // limit or the session budget for `type` is reached. The per-section loops
    // also call createBudget(type) to size their candidate windows, so this
    // double-check is a safety net.
    async function createTask(type, fields) {
        const ck = await createBudget(type);
        if (ck.eff <= 0) return null;
        // Raw insert lives in db.createTaskRow (the shared primitive); this wrapper keeps the
        // budget gate + session accounting, which is the session-scoped state a closure owns.
        const row = await createTaskRow(type, { ...fields, sessionId });
        created.push({ id: row.id, type, targetType: row.targetType, targetId: row.targetId });
        counts[type] = (counts[type] || 0) + 1;
        sessionCreatedSoFar[type] = (sessionCreatedSoFar[type] || 0) + 1;
        return row;
    }

    if (mode === 'hot_only' || args.objective === 'SHOW_HOT_LEEDZ') {
        const ck = await createBudget('SHOW_HOT_LEEDZ');
        const hotExists = await prisma.booking.count({
            where: {
                status: 'hot',
                shared: false,
                startDate: { gte: new Date() }
            }
        });
        let explanation;
        if (hotExists === 0) {
            explanation = 'Hot-only mode: no hot bookings -- nothing to present.';
        } else if (ck.eff <= 0 && ck.budRem === 0) {
            explanation = 'Hot-only mode: SHOW_HOT_LEEDZ session budget exhausted.';
        } else if (ck.eff <= 0) {
            explanation = 'Hot-only mode: SHOW_HOT_LEEDZ task already pending (limit).';
        } else {
            await createTask('SHOW_HOT_LEEDZ', { targetType: 'none' });
            explanation = `Hot-only mode: scheduled SHOW_HOT_LEEDZ for ${hotExists} hot booking(s).`;
        }
        const sum = computeBudgetSummary(sessionCreatedSoFar);
        const closed = await maybeCloseSession();
        // RESPONSE DIET (2026-08-06): same trim as the workflow return below --
        // constants, usage tables, and the per-task array dropped; counts suffice.
        return createSuccessResponse(id, JSON.stringify({
            mode, objective, session_id: sessionId, reclaimed, counts,
            hotBookingCount: hotExists,
            budgetExhausted: sum.budgetExhausted,
            sessionClosed:  closed.sessionClosed,
            closeReason:    closed.closeReason,
            explanation
        }));
    }

    // ACCOUNT-BASED MODE (precrime_config.json mode:"account_based"): non-event / B2B / discovery-call
    // businesses with no Bookings. Any uncontacted Client missing a verified email or rich dossier gets
    // a vertical DRILL_DOWN (targetType:"Client", missing:["client_email","dossier"], NO booking hunt).
    if ((mode === 'workflow' || mode === 'headless') && RUNTIME_CONFIG.pipelineMode === 'account_based') {
        const ckDrill = await createBudget('DRILL_DOWN');
        if (ckDrill.eff > 0) {
            const openC = new Set((await prisma.task.findMany({
                where: { type: 'DRILL_DOWN', targetType: 'Client', status: { in: ['ready', 'claimed'] } },
                select: { targetId: true }
            })).map(t => t.targetId).filter(Boolean));
            const doneCounts = new Map();
            for (const g of await prisma.task.groupBy({
                by: ['targetId'],
                where: { type: 'DRILL_DOWN', targetType: 'Client', status: 'done' },
                _count: { targetId: true }
            })) if (g.targetId) doneCounts.set(g.targetId, g._count.targetId);
            const actedSets = await buildActedVetoSets();
            const candidates = await prisma.client.findMany({
                where: { OR: [{ sentAt: null, OR: [{ draftStatus: null }, { draftStatus: { not: 'sent' } }] }, { sentAt: { lt: new Date(Date.now() - require('./gmailState').followUpConfig().recontactAfterDays * 86400000) } }] },
                orderBy: [{ createdAt: 'desc' }],
                take: 100
            });
            const opts = {
                genericEmailPrefixes: (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [],
                bannedTerms: (VALUE_PROP && VALUE_PROP.bannedTerms) || [],
                recontactAfterDays: require('./gmailState').followUpConfig().recontactAfterDays
            };
            for (const c of candidates) {
                if ((await createBudget('DRILL_DOWN')).eff <= 0) break;
                if (openC.has(c.id) || (doneCounts.get(c.id) || 0) >= 2) continue;
                if (actedVetoHit(actedSets, c)) continue;
                const proc = classification.classifyClientAccountBased(c, opts);
                if (proc.state !== 'brewing' || !proc.missing.length) continue;
                const row = await createTask('DRILL_DOWN', {
                    targetType: 'Client', targetId: c.id,
                    input: { clientId: c.id, missing: proc.missing, accountBased: true, attempt: 1 + (doneCounts.get(c.id) || 0) }
                });
                if (!row) break;
            }
        }
        // Fall through to unified workflow + DailyPlanner so it reads VALUE_PROP
        // and plans hunts for sponsors, foundations, museums, artists, printers, etc.
    }

    // Stage-gated workflow planning. See DOCS/WHAT_I_LEARNED.md for the
    // invariant: "consume evidence -> judge -> if hot interrupt and act ->
    // else enrich -> else scrape/discover". Each gate suppresses lower stages
    // for THIS plan_tasks call so the LLM cannot pull stale work past a hot
    // interrupt or before judging the latest evidence.
    if (mode === 'workflow' || mode === 'headless') {
        const suppressed = new Set();   // task types skipped this pass

        // VERTICAL-FIRST (2026-07-20): an open DRILL_DOWN — a near-hot booking, a
        // bare client, or a demand Signal — is the closest thing to money in the
        // whole system, and drills are the cheapest tokens it spends (1-4 bounded
        // searches vs a scrape worker's open-ended page-chewing). While ANY is
        // open, plan NO new horizontal work: finding a hot leed outranks growing
        // the bushy tree, always. The horizontal stages (scrape / discover /
        // enrich / last30) resume automatically the moment the drill queue
        // drains — no user action, no focus flag to clear. Bird-dog first.
        const openDrills = await prisma.task.count({
            where: { type: 'DRILL_DOWN', status: { in: ['ready', 'claimed'] } }
        });
        if (openDrills > 0) {
            for (const t of ['SCRAPE_SOURCE', 'DISCOVER_SOURCES', 'ENRICH_CLIENT', 'FIND_CLIENT_SOURCES', 'DRILL_CONTAINER', 'LAST_30_DAYS']) {
                suppressed.add(t);
            }
            console.error(`[plan] DRILL-FOCUS — ${openDrills} open DRILL_DOWN task(s); horizontal stages (scrape/discover/enrich/last30) suppressed this pass.`);
        }

        // Current-demand hygiene: drop stale factlets before planning so the
        // backlog reflects only LIVE demand and never re-animates old news.
        try {
            const _p = await pruneStaleFactlets();
            if (_p.deleted) logInfo(`Planner pruned ${_p.deleted} dead factlet(s) before planning${_p.pastEvent ? ` -- ${_p.pastEvent} were about events that already happened (no more spend on them)` : ''}.`);
        } catch (e) {
            logInfo(`Planner factlet prune skipped: ${e.message}`);
        }

        // ---------- Stage 1: DAILY PLANNER -- 1 LLM plan -> REBOOK (LIFO) + moves (FIFO) ----------
        try {
            await planDailyTasks({
                sessionId,
                suppressed,
                logInfo,
                onTaskCreated: (type, row) => {
                    created.push({ id: row.id, type, targetType: row.targetType, targetId: row.targetId });
                    counts[type] = (counts[type] || 0) + 1;
                    sessionCreatedSoFar[type] = (sessionCreatedSoFar[type] || 0) + 1;
                }
            });
            wakeConductor();
        } catch (e) {
            logInfo(`DailyPlanner skipped (non-fatal): ${e.message}`);
        }

        // ---------- Stage 2: JUDGE_AFFECTED for done worker output ----------
        // If any completed worker Task carries affected ids but has not been
        // judged yet, judge it first. While judge work is created OR already
        // open, skip every lower stage: hot interrupt depends on judged state,
        // and creating more workers / discovery before judging produces noise.
        const judgeAlreadyOpen = await countReady('JUDGE_AFFECTED');
        const doneTasks = await prisma.task.findMany({
            where: {
                status: 'done',
                // DRILL_DOWN / DRILL_CONTAINER / MINE_REASON added (2026-11-28): a drill that
                // completed a booking (email + zip + date) was never judged, so it sat brewing.
                type:   { in: ['SCRAPE_SOURCE', 'ENRICH_CLIENT', 'APPLY_FACTLET', 'DRILL_DOWN', 'DRILL_CONTAINER', 'MINE_REASON', 'EVENT_HUNT'] }
            },
            orderBy: { finishedAt: 'desc' },
            take: 50
        });
        const judgeNeededInputs = [];
        // A source already handed to an open judge (the immediate path in complete_task).
        const judgingSources = new Set((await prisma.task.findMany({
            where: { type: 'JUDGE_AFFECTED', status: { in: ['ready', 'claimed'] } }, select: { input: true }
        })).map(t => (safeJsonParse(t.input || '{}') || {}).sourceTaskId).filter(Boolean));
        // Cross-entry dedup: several done worker tasks often name the SAME booking/client
        // (drill + apply + scrape all touching one org). Each source task still gets its own
        // JUDGE task (its judgedAt stamp requires one), but a booking/client is JUDGED by
        // only the FIRST entry of the pass -- later entries carry the leftover novel ids.
        // Before this, the same booking was re-judged once per source task per pass (seen
        // live: identical "Hyatt Vacation Club" judge lines back to back).
        const seenB = new Set(), seenC = new Set();
        for (const t of doneTasks) {
            const out = t.output ? safeJsonParse(t.output) : null;
            if (!out || out.judgedAt || judgingSources.has(t.id)) continue;
            const { clientIds: cIds, bookingIds: bIds } = extractAffectedIds(out);
            if (cIds.length === 0 && bIds.length === 0) continue;
            const novelC = cIds.filter(id => !seenC.has(id));
            const novelB = bIds.filter(id => !seenB.has(id));
            for (const id of novelC) seenC.add(id);
            for (const id of novelB) seenB.add(id);
            judgeNeededInputs.push({ sourceTaskId: t.id, clientIds: novelC, bookingIds: novelB });
        }

        // ---------- Stage 2b: PROACTIVE judge of eligible-but-unjudged bookings ----------
        // The reactive scan above only judges a booking a worker JUST touched. A
        // booking that became hot-eligible some OTHER way -- a noon-default start
        // time, a manual backfill, an enrichment that updated the client but not the
        // booking id -- would never be (re)judged and would sit cold forever despite
        // meeting every gate. THIS is the hole behind "lots of eligible bookings, 0
        // hot". Sweep future-dated, non-hot bookings that already clear the procedural
        // gates (trade + zip + venue + a contact-gated client) and queue them for the
        // same judge. Dedup by a judged-watermark: a booking is skipped if a finished
        // JUDGE_AFFECTED already covered it AT OR AFTER its last change (updatedAt), so
        // we judge each eligible booking once per change -- not on a loop. Bounded by
        // the JUDGE_AFFECTED budget via the shared create loop below.
        try {
            const eligible = await prisma.booking.findMany({
                where: {
                    status:    { not: 'hot' },
                    shared:    false,                  // dismissed/shared bookings are DEAD -- never re-judge
                    startDate: { gt: new Date() },
                    startTime: { not: null },
                    trade:     { not: null },
                    zip:       { not: null },
                    location:  { not: null },
                    client:    { contactGate: true }
                },
                orderBy: { updatedAt: 'desc' },
                take: 200,
                select: { id: true, updatedAt: true }
            });
            if (eligible.length > 0) {
                // Build bookingId -> latest finished-judge time from recent judge tasks.
                const doneJudge = await prisma.task.findMany({
                    where: { type: 'JUDGE_AFFECTED', status: 'done', NOT: { finishedAt: null } },
                    orderBy: { finishedAt: 'desc' }, take: 1000,
                    select: { input: true, finishedAt: true }
                });
                const lastJudged = new Map();
                for (const j of doneJudge) {
                    const inp = j.input ? safeJsonParse(j.input) : null;
                    const bids = inp && Array.isArray(inp.bookingIds) ? inp.bookingIds : [];
                    for (const bid of bids) {
                        if (!lastJudged.has(bid) || lastJudged.get(bid) < j.finishedAt) lastJudged.set(bid, j.finishedAt);
                    }
                }
                const alreadyQueued = new Set(judgeNeededInputs.flatMap(j => j.bookingIds || []));
                const proactiveIds = [];
                for (const b of eligible) {
                    if (alreadyQueued.has(b.id)) continue;
                    const lj = lastJudged.get(b.id);
                    // Skip only if judged since the booking last changed AND since the scoring
                    // criteria last changed. A lens edit bumps SCORING_CRITERIA_CHANGED_AT (set at
                    // startup by the fingerprint check), forcing exactly one re-judge per booking
                    // against the new criteria; afterward the finishedAt watermark resumes.
                    if (lj && +lj >= +b.updatedAt && +lj >= SCORING_CRITERIA_CHANGED_AT) continue;
                    proactiveIds.push(b.id);
                }
                // BATCH (2026-08-06): one task PER BOOKING burned the 150-task session
                // budget on bookkeeping -- judgeAffected has always accepted arrays. 20
                // bookings per task = one in-process claim/complete per 20 verdicts; the
                // per-booking finishedAt watermark above still works because lastJudged
                // is read from input.bookingIds, which stays a per-booking list.
                for (let i = 0; i < proactiveIds.length; i += 20) {
                    judgeNeededInputs.push({ sourceTaskId: 'proactive_eligible', clientIds: [], bookingIds: proactiveIds.slice(i, i + 20) });
                }
            }
        } catch (e) {
            logInfo(`Proactive judge sweep skipped: ${e.message}`);
        }

        let judgePlanned = 0;
        if (judgeNeededInputs.length > 0) {
            const ckJudge = await createBudget('JUDGE_AFFECTED');
            const slots = Math.min(ckJudge.eff, judgeNeededInputs.length);
            for (let i = 0; i < slots; i++) {
                const row = await createTask('JUDGE_AFFECTED', {
                    targetType: 'none',
                    input: judgeNeededInputs[i]
                });
                if (!row) break;
                judgePlanned++;
            }
        }
        if (judgePlanned > 0 || judgeAlreadyOpen > 0) {
            // Spec (DOCS/WHAT_I_LEARNED.md, "Exact Code Changes Required" #4
            // and the funnel-invariant Mental Model): after a higher-priority
            // gate creates or already has open Tasks, skip every lower
            // gate for THIS plan_tasks call. Judge sits at the top of the
            // funnel: hot interrupt depends on judged state, and creating
            // more worker / discovery Tasks before judging current evidence
            // produces noise. Strictly block every stage below.
            suppressed.add('SHOW_HOT_LEEDZ');
            suppressed.add('SHARE_BOOKING');
            suppressed.add('DRAFT_OUTREACH');
            // APPLY_FACTLET is FOUNDATIONAL too (2026-08-05): with a large brewing
            // backlog the proactive judge sweep has a task open on virtually EVERY
            // replan, so gating apply behind judge starved it to zero -- 101 of 145
            // live factlets sat unprocessed and aged out stale while discovery was
            // ALSO paused on that same backlog (squeezed at both ends). Same disease,
            // same cure as ENRICH/SCRAPE below: it is already throttled (concurrency
            // 5, session budget 50), so let it drain evidence every pass.
            // ENRICH_CLIENT and SCRAPE_SOURCE are FOUNDATIONAL stages (like
            // DRILL_DOWN): they promote brewing->hot (find the decision-maker
            // contact) and provide fresh fuel. They are budget-capped, so they
            // must NOT be suppressed by judge -- judge fires almost every cycle,
            // and suppressing them here starved the entire brewing backlog
            // (877 bookings stuck, 0 hot). Only DISCOVER (unbounded new input)
            // stays funnel-gated behind judge.
            suppressed.add('DISCOVER_SOURCES');
        }

        // ---------- Stage 3: Hot Interrupt ----------
        // A hot lead interrupts the workflow. Once judged hot, interactive
        // workflow presents (SHOW_HOT_LEEDZ); headless creates SHARE_BOOKING
        // and/or DRAFT_OUTREACH per objective. Hot work suppresses enrich /
        // scrape / discover for this pass.
        let hotPlanned = 0;
        let hotExists = 0;
        let hotActionOpen = 0;
        const hotStageReachable = !suppressed.has('SHOW_HOT_LEEDZ')
            && !suppressed.has('SHARE_BOOKING')
            && !suppressed.has('DRAFT_OUTREACH');
        if (hotStageReachable) {
            hotExists = await prisma.booking.count({
                where: {
                    status: 'hot',
                    shared: false,
                    startDate: { gte: new Date() }
                }
            });
            hotActionOpen = await prisma.task.count({
                where: {
                    status: { in: ['ready', 'claimed'] },
                    type:   { in: ['SHOW_HOT_LEEDZ', 'SHARE_BOOKING', 'DRAFT_OUTREACH'] }
                }
            });
            if (hotExists > 0) {
                if (mode === 'workflow') {
                    // Interactive workflow -> SHOW_HOT_LEEDZ presenter only.
                    // SHARE_BOOKING / DRAFT_OUTREACH stay user-driven in
                    // interactive mode (init-wizard sends user through the
                    // presenter); planner does not auto-schedule them here.
                    const ckHot = await createBudget('SHOW_HOT_LEEDZ');
                    if (ckHot.eff > 0) {
                        const row = await createTask('SHOW_HOT_LEEDZ', { targetType: 'none' });
                        if (row) hotPlanned++;
                    }
                } else {
                    // Headless: marketplace -> SHARE_BOOKING for hot
                    // future unshared Bookings; outreach -> DRAFT_OUTREACH
                    // for qualified Clients. Hybrid does both.
                    if (wantsMarketplace) {
                        const ckShare = await createBudget('SHARE_BOOKING');
                        if (ckShare.eff > 0) {
                            const plannedB = await prisma.task.findMany({
                                where: {
                                    type: 'SHARE_BOOKING',
                                    targetType: 'Booking',
                                    OR: [
                                        { sessionId },
                                        { status: { in: ['ready', 'claimed'] } }
                                    ]
                                },
                                select: { targetId: true }
                            });
                            const skipB = new Set(plannedB.map(p => p.targetId).filter(Boolean));
                            // share-ready hard gates: hot status, future date, zip
                            // for timezone resolution, description present, and
                            // client must have a real named contact + direct
                            // non-generic email (contactGate). Phone preferred
                            // but checked at share_booking time, not here.
                            const candidates = await prisma.booking.findMany({
                                where: {
                                    status: 'hot',
                                    shared: false,
                                    startDate: { gte: new Date() },
                                    zip: { not: null },
                                    description: { not: null },
                                    client: { contactGate: true }
                                },
                                select: { id: true },
                                take: ckShare.eff + skipB.size
                            });
                            let made = 0;
                            for (const b of candidates) {
                                if (made >= ckShare.eff) break;
                                if (skipB.has(b.id)) continue;
                                const row = await createTask('SHARE_BOOKING', { targetType: 'Booking', targetId: b.id });
                                if (!row) break;
                                made++;
                            }
                            hotPlanned += made;
                        }
                    }
                    if (wantsOutreach) {
                        const ckDraft = await createBudget('DRAFT_OUTREACH');
                        if (ckDraft.eff > 0) {
                            const plannedD = await prisma.task.findMany({
                                where: {
                                    type: 'DRAFT_OUTREACH',
                                    targetType: 'Booking',
                                    OR: [
                                        { sessionId },
                                        { status: { in: ['ready', 'claimed'] } }
                                    ]
                                },
                                select: { targetId: true }
                            });
                            const skipD = new Set(plannedD.map(p => p.targetId).filter(Boolean));
                            // outreach-ready relaxed gates: hot OR brewing (strong
                            // signal but not marketplace-perfect), future event date,
                            // client must have any direct email (address found via
                            // email is why we're writing). Zip NOT required -- finding
                            // the exact venue is often the purpose of the email.
                            const candidates = await prisma.booking.findMany({
                                where: {
                                    status: { in: ['hot', 'brewing'] },
                                    shared: false,
                                    startDate: { gte: new Date() },
                                    client: { email: { not: null } }
                                },
                                orderBy: [{ startDate: 'asc' }],
                                select: { id: true },
                                take: ckDraft.eff + skipD.size
                            });
                            let made = 0;
                            for (const b of candidates) {
                                if (made >= ckDraft.eff) break;
                                if (skipD.has(b.id)) continue;
                                const row = await createTask('DRAFT_OUTREACH', {
                                    targetType: 'Booking',
                                    targetId:   b.id,
                                    input: { targetType: 'Booking', targetId: b.id }
                                });
                                if (!row) break;
                                made++;
                            }
                            hotPlanned += made;
                        }
                    }
                }
            }
            // Spec ("Exact Code Changes Required" #4 + funnel invariant):
            // once hot work was planned, is already open, OR hot Bookings
            // exist, skip open-ended discovery. APPLY_FACTLET no longer pauses
            // here (2026-08-05): an always-hot queue starved evidence consumption
            // exactly like it once starved enrichment -- factlets aged out stale
            // while a handful of hot bookings sat awaiting user action. Apply is
            // budget-capped (5 concurrent / 50 per session) and its judge-needed
            // output is itself capped, so it cannot crowd out the hot action.
            // ENRICH_CLIENT/SCRAPE_SOURCE stay foundational for the same reason.
            // Only DISCOVER pauses for hot action.
            if (hotPlanned > 0 || hotActionOpen > 0 || hotExists > 0) {
                suppressed.add('DISCOVER_SOURCES');
            }
        }

        // ---------- Stage 4: APPLY_FACTLET ----------
        // Consume known evidence. Spec ("Exact Code Changes Required" #4 +
        // funnel invariant): when apply was created OR already open, skip
        // every lower stage including ENRICH_CLIENT -- factlets are known
        // evidence and must be consumed before spending search effort on
        // Client improvement.
        // PER-TARGET DEDUP: same Factlet gets at most one APPLY_FACTLET in
        // this session AND no concurrent APPLY_FACTLET for the same Factlet
        // may exist anywhere.
        if (!suppressed.has('APPLY_FACTLET')) {
            const applyAlreadyOpen = await countReady('APPLY_FACTLET');
            const ckApply = await createBudget('APPLY_FACTLET');
            let applyPlanned = 0;
            if (ckApply.eff > 0) {
                const plannedF = await prisma.task.findMany({
                    where: {
                        type: 'APPLY_FACTLET',
                        targetType: 'Factlet',
                        OR: [
                            { sessionId },
                            { status: { in: ['ready', 'claimed'] } }
                        ]
                    },
                    select: { targetId: true }
                });
                // Factlet-level dedup: a Factlet that already has ANY APPLY_FACTLET
                // task is skipped. Because all of a Factlet's (factlet, client) pairs
                // are created in ONE atomic pass below, factlet-level dedup is enough
                // -- a Factlet is never left half-applied across passes.
                const skipF = new Set(plannedF.map(p => p.targetId).filter(Boolean));
                // Use all live factlets. Pair-level dedup below skips (factlet,client)
                // pairs that already have a task, so partially-applied factlets resume
                // where they left off across plan passes rather than being skipped.
                const staleCutoff = new Date(Date.now() - getFactletStaleDays() * 86400000);
                const allLiveFactletIds = (await prisma.factlet.findMany({
                    where: { createdAt: { gte: staleCutoff }, NOT: { source: { startsWith: 'reason:' } } },
                    orderBy: { createdAt: 'desc' },
                    select: { id: true }
                })).map(f => f.id);
                // BACKLOG-ADVANCE: process NEVER-APPLIED factlets first. The per-call
                // budget is tiny (concurrency 5), so a newest-first scan kept spending
                // it re-serving extra (factlet,client) pairs of already-applied factlets
                // and never reached the untouched ones -- the distinct-applied count
                // (and thus the backlog) stayed frozen. Partition: zero-terminal-task
                // factlets ahead of already-applied ones so each pass advances the
                // backlog; extra pairs of applied factlets are only served once the
                // never-applied set is exhausted.
                const appliedSet = (workflowState && workflowState.terminalAppliedFactletIds) || new Set();
                const orderedFactletIds = allLiveFactletIds.filter(id => !appliedSet.has(id))
                    .concat(allLiveFactletIds.filter(id => appliedSet.has(id)));
                // LIVENESS PRUNE — clients that can still go hot this round are those with a
                // FUTURE booking. A dateless factlet (no booking info) is applied ONLY to those;
                // an event-bearing factlet (factletHasEventSignal) bypasses the prune since it can
                // attach a new future booking. This collapses the per-factlet candidate set —
                // including the market-signal "applies to EVERY client" case — to the live few,
                // which is the bulk of the APPLY_FACTLET burn. (Keep the full DB; prune the WORK.)
                const liveClientIds = new Set(
                    (await prisma.booking.findMany({
                        where: { startDate: { gt: new Date() }, status: { in: ['cold', 'brewing', 'hot'] } },
                        select: { clientId: true }, distinct: ['clientId']
                    })).map(b => b.clientId).filter(Boolean)
                );
                // Load the candidate-client set ONCE for the whole factlet loop -- it is
                // identical per factlet and nothing in this loop mutates clients (it only
                // creates APPLY_FACTLET tasks). Was a full Client+Bookings table load PER
                // factlet (the dominant replan cost).
                const candidateClients = orderedFactletIds.length ? await loadCandidateClients() : [];
                for (const factletId of orderedFactletIds) {
                    if (skipF.has(factletId)) continue; // active task exists -- don't double-plan
                    const factlet = await prisma.factlet.findUnique({ where: { id: factletId } });
                    if (!factlet) continue;
                    // Server pre-filters candidate clients (token/name/host overlap):
                    // each APPLY_FACTLET worker gets exactly ONE (factlet, client) pair
                    // = one small LLM call.
                    const matched = await candidateClientIdsForFactlet(factlet, candidateClients);
                    let candidateIds = matched.ids;
                    // Liveness prune ONLY a BROAD market-signal factlet (applies to ~every
                    // client) to live clients — and only when it carries no date (a dated
                    // broad factlet can still attach a booking). A factlet that SPECIFICALLY
                    // references a client (by name, or by matching its profile/bookings)
                    // reaches that client even when DEAD — that is how a relevant factlet
                    // (e.g. "prom season" → an LA school activities coordinator) RE-INVIGORATES
                    // a dormant client. If a broad prune empties the list, the factlet falls to
                    // one sweep task below → still reaches terminal, so the backlog drains.
                    if (matched.broad && !factletHasEventSignal(factlet)) {
                        candidateIds = candidateIds.filter(cid => liveClientIds.has(cid));
                    }
                    // Pair-level dedup: skip (factlet, client) pairs already served by any
                    // task (any status), so budget-limited passes resume where they left
                    // off. Task.input is a JSON STRING column -- parse it (the old code
                    // read t.input.clientId off the raw string, which never matched, so
                    // this dedup was silently dead).
                    if (candidateIds.length > 0) {
                        const existing = await prisma.task.findMany({
                            where: { type: 'APPLY_FACTLET', targetType: 'Factlet', targetId: factletId },
                            select: { input: true }
                        });
                        const served = new Set();
                        for (const t of existing) {
                            const inp = typeof t.input === 'string' ? safeJsonParse(t.input) : t.input;
                            if (inp && inp.clientId) served.add(inp.clientId);
                            if (inp && Array.isArray(inp.clientIds)) for (const c of inp.clientIds) served.add(c);
                        }
                        candidateIds = candidateIds.filter(cid => !served.has(cid));
                        if (candidateIds.length === 0) continue; // all clients already served
                    }
                    // BATCH (2026-07-19): ONE in-process task per factlet covering up to
                    // APPLY_BATCH clients -- one LLM call applies the factlet to the whole
                    // batch (was one spawned goose agent per pair). Remaining clients are
                    // served next pass via the pair-dedup above. Empty batch = sweep.
                    const APPLY_BATCH = 8;
                    if ((await createBudget('APPLY_FACTLET')).eff <= 0) break;
                    const batch = candidateIds.slice(0, APPLY_BATCH);
                    const row = await createTask('APPLY_FACTLET', {
                        targetType: 'Factlet',
                        targetId:   factletId,
                        input: batch.length ? { clientIds: batch } : { clientIds: [], reason: 'no_candidate_clients' }
                    });
                    if (row) applyPlanned++;
                }
            }
            if (applyPlanned > 0 || applyAlreadyOpen > 0) {
                // Applying known factlets does NOT promote a brewing booking that
                // is missing a contact email -- only ENRICH/FIND does. So apply
                // must not suppress enrichment/scraping (that was a third
                // starvation path). Only DISCOVER waits behind apply.
                suppressed.add('DISCOVER_SOURCES');
            }
            // Backlog: consume_factlets pauses only DISCOVER (unbounded new
            // input). ENRICH/SCRAPE keep their budget-capped slice so the
            // brewing backlog drains even while factlets are being consumed.
            if (workflowState && workflowState.strategy === 'consume_factlets') {
                suppressed.add('DISCOVER_SOURCES');
            }
        }

        // ---------- Stage 4.5: DRILL_DOWN -- actively close near-hot bookings ----------
        // Rank LIVE bookings by closeness (fewest missing hot prerequisites) then
        // urgency (soonest event); schedule a research-only DRILL_DOWN that hunts a
        // booking's SPECIFIC missing fields. Effort is tiered to closeness -- a booking
        // one field from hot gets more attempts than one missing three. This stage does
        // NOT suppress scrape/discovery: foundational input stages must keep running
        // (docs/solutions/logic-errors/planner-priority-inversion-starves-source-stages.md).
        if (!suppressed.has('DRILL_DOWN')) {
            const ckDrillTop = await createBudget('DRILL_DOWN');
            if (ckDrillTop.eff > 0) {
                let nearHot = [];
                try { nearHot = await computeNearHotBookings(); }
                catch (e) { logInfo(`near-hot compute skipped: ${e.message}`); }
                // Finish-one-leed mode: concentrate the budget on the single top booking.
                if (args.focus === 'one_leed' && nearHot.length) nearHot = [nearHot[0]];
                // Skip bookings already mid-drill (this session or open).
                const openDrill = await prisma.task.findMany({
                    where: { type: 'DRILL_DOWN', targetType: 'Booking',
                        OR: [{ sessionId }, { status: { in: ['ready', 'claimed'] } }] },
                    select: { targetId: true }
                });
                const skipB = new Set(openDrill.map(t => t.targetId).filter(Boolean));
                // DOGGED, NOT BLIND (Scott, 2026-12-11: "keep digging until it gets that email").
                // A field gets up to DRILL_TRIES completed hunts, each from a NEW ANGLE (the skill's
                // attempt playbook: 1 the org's own site, 2 the decision-maker by name, 3 the event
                // listing and the organizer's posts), and each attempt is told what the earlier ones
                // already tried. Replaces the 2026-12-10 one-try rule, which gave up after one miss.
                // The same angle twice would pay twice for the same dead end (Katie Hayes, 11:40 and
                // 12:07), so attempts never repeat. The email and the contact name belong to the
                // CLIENT: a hunt on any of the client's bookings counts for all of them.
                // A drill that crashed searched nothing and is not counted; 2 crashes = stop.
                const DRILL_TRIES = 5;
                const CLIENT_FIELDS = new Set(['client_email', 'client_email_generic', 'client_name', 'client_name_not_person']);
                const clientIds = [...new Set(nearHot.map(n => n.clientId).filter(Boolean))];
                const bookingClient = new Map();
                for (const n of nearHot) if (n.clientId) bookingClient.set(n.bookingId, n.clientId);
                if (clientIds.length) {
                    for (const r of await prisma.booking.findMany({
                        where: { clientId: { in: clientIds } }, select: { id: true, clientId: true }
                    })) bookingClient.set(r.id, r.clientId);
                }
                const searched = new Map();        // bookingId -> Map(field -> completed hunts)
                const clientSearched = new Map();  // clientId  -> Map(client field -> completed hunts)
                const crashes = new Map();         // bookingId -> drills that failed
                const priorNotes = new Map();      // bookingId|clientId -> what earlier attempts said
                const priorIds = [...new Set([...bookingClient.keys(), ...nearHot.map(n => n.bookingId)])];
                if (priorIds.length) {
                    for (const t of await prisma.task.findMany({
                        where: { type: 'DRILL_DOWN', targetType: 'Booking', targetId: { in: priorIds },
                                 status: { in: ['done', 'failed'] } },
                        select: { targetId: true, status: true, input: true, output: true },
                        orderBy: { createdAt: 'asc' }
                    })) {
                        if (t.status !== 'done') { crashes.set(t.targetId, (crashes.get(t.targetId) || 0) + 1); continue; }
                        let miss = [];
                        try { miss = (JSON.parse(t.input || '{}').missing) || []; } catch (_) {}
                        const bump = (map, key, fields) => { const m = map.get(key) || new Map(); fields.forEach(x => m.set(x, (m.get(x) || 0) + 1)); map.set(key, m); };
                        bump(searched, t.targetId, miss);
                        const c = bookingClient.get(t.targetId);
                        if (c) bump(clientSearched, c, miss.filter(m => CLIENT_FIELDS.has(m)));
                        let said = '';
                        try { said = (JSON.parse(t.output || '{}').summary) || ''; } catch (_) {}
                        if (said) for (const k of [t.targetId, c].filter(Boolean)) priorNotes.set(k, (priorNotes.get(k) || []).concat(String(said).slice(0, 600)));
                    }
                }
                // Completed hunts for one missing field of this booking (client fields: across the client).
                const huntsFor = (nh, m) => Math.max(((searched.get(nh.bookingId) || new Map()).get(m)) || 0,
                    CLIENT_FIELDS.has(m) && nh.clientId ? (((clientSearched.get(nh.clientId) || new Map()).get(m)) || 0) : 0);
                const alreadySearched = (nh) => nh.missing.length > 0 && nh.missing.every(m => huntsFor(nh, m) >= DRILL_TRIES);
                const skipC = new Set([...skipB].map(b => bookingClient.get(b)).filter(Boolean));
                const clientLevel = (nh) => nh.missing.length && nh.missing.every(m => CLIENT_FIELDS.has(m));
                // Two-tier container fit-gate. Vendor bookings minted by a DRILL_CONTAINER
                // worker carry source="container:<id>". Before we spend an EXPENSIVE spawned
                // DRILL_DOWN worker chasing that vendor's email, run the CHEAP in-process gate
                // (gateContainerVendor -> judgeContainerFit, ~24 tokens): would this vendor
                // plausibly buy VALUE_PROP at this event? Only a YES earns the drill. A genuine
                // NO dismisses the booking cold (never re-drills; the client stays revivable via
                // a new booking). Gate-infra failure (no key / llm down) fails CLOSED on spend --
                // skip the drill this round but do NOT dismiss. Batch-fetch the metadata once.
                const nhMeta = new Map();
                const nhIds = nearHot.map(n => n.bookingId).filter(Boolean);
                if (nhIds.length) {
                    for (const r of await prisma.booking.findMany({
                        where: { id: { in: nhIds } },
                        select: { id: true, source: true, title: true, notes: true,
                            client: { select: { company: true, name: true } } }
                    })) nhMeta.set(r.id, r);
                }
                for (const nh of nearHot) {
                    if ((await createBudget('DRILL_DOWN')).eff <= 0) break;
                    if (skipB.has(nh.bookingId)) continue;
                    if (alreadySearched(nh)) continue;                       // dry ground
                    // THREE TRIES PER FIELD, NOT PER DRILL (2026-12-11): Circa 1200's email was hunted a
                    // 5th time because a second missing field (the person's name) was still open. Only
                    // the fields with tries left go to the worker.
                    const open = nh.missing.filter(m => huntsFor(nh, m) < DRILL_TRIES);
                    if ((crashes.get(nh.bookingId) || 0) >= 2) continue;     // crashed twice: stop
                    if (clientLevel(nh) && nh.clientId) {
                        if (skipC.has(nh.clientId)) continue;
                        skipC.add(nh.clientId);
                    }
                    const meta = nhMeta.get(nh.bookingId);
                    if (meta && typeof meta.source === 'string' && meta.source.startsWith('container:')) {
                        // UNDECIDED IS PERMANENT (2026-08-06): an unclear LLM verdict used to
                        // write NOTHING, so the same vendor was re-gated with a byte-identical
                        // prompt on every planning pass, forever. One unclear answer on
                        // unchanged data will not become clear on retry #40 -- tag the booking
                        // and never gate it again. Infra failures (no key / llm down /
                        // fit_unavailable) still retry: those CAN succeed next cycle.
                        if (meta.notes && meta.notes.includes('[fitgate:undecided]')) continue;
                        const company = (meta.client && (meta.client.company || meta.client.name)) || null;
                        const gate = await gateContainerVendor(company, meta.title);
                        if (!gate.fit) {
                            if (gate.decided) {
                                await prisma.booking.update({ where: { id: nh.bookingId },
                                    data: actedOnData('unfit_vendor') }).catch(() => {});
                            } else if (/^(unclear:|empty_response)/.test(gate.reason || '')) {
                                await prisma.booking.update({ where: { id: nh.bookingId },
                                    data: { notes: `${meta.notes ? meta.notes + ' ' : ''}[fitgate:undecided]` } }).catch(() => {});
                            }
                            logInfo(`container fit-gate: skip drill — ${company || '(no company)'} @ ${meta.title || '(event)'} [${gate.decided ? 'dismissed' : 'deferred'}]: ${gate.reason}`);
                            continue;
                        }
                    }
                    const row = await createTask('DRILL_DOWN', {
                        targetType: 'Booking', targetId: nh.bookingId,
                        input: { clientId: nh.clientId, missing: open.length ? open : nh.missing, startDate: nh.startDate,
                                 attempt: Math.min(DRILL_TRIES, 1 + Math.max(0, ...(open.length ? open : nh.missing).map(m => huntsFor(nh, m)))),
                                 earlierAttempts: [...new Set([...(priorNotes.get(nh.bookingId) || []), ...(priorNotes.get(nh.clientId) || [])])].slice(-5) }
                    });
                    if (!row) break;
                }
            }

            // Catch any bounced clients whose recovery drill crashed/cancelled (conductorFailTask / restart)
            // so a transient search failure never abandons bounce email recovery mid-trail.
            try { await reconcileBounceDrills(); } catch (e) { logInfo(`reconcileBounceDrills skipped: ${e.message}`); }

            // NOTE (2026-12-15): Do NOT auto-queue DRILL_DOWN on bare clients with zero
            // future bookings (`bookings: none`). Previously this swept up hundreds of
            // email-less `list research` facilities and passive venue-directory rows,
            // burning 9-10 Chrome searches each hunting non-existent public events.
            // DRILL_DOWN runs ONLY on: (a) near-hot real dated Bookings above, (b) demand
            // Signals (`pipeline signal`), or (c) explicit user `enqueue` orders (`enqueueLIFO`).
        }

        // ---------- Stage 4.6: DRILL_CONTAINER -- DISABLED (2026-12-14 dead-weight cut) ----------
        // Measured yield: 31 runs -> 0 hot leads; misclassified school festivals as conventions.
        if (false) {
            if ((await createBudget('DRILL_CONTAINER')).eff > 0) {
                const priorContainer = new Set((await prisma.task.findMany({
                    where: { type: 'DRILL_CONTAINER', targetType: 'Booking' },
                    select: { targetId: true }
                })).map(t => t.targetId).filter(Boolean));
                // LIVE bookings: future-dated, not yet acted on. Include client id for inheritance.
                const liveBookings = await prisma.booking.findMany({
                    where: { startDate: { gt: new Date() }, shared: false },
                    select: { id: true, clientId: true, title: true, description: true,
                        location: true, zip: true, startDate: true, startTime: true, source: true }
                });
                for (const b of liveBookings) {
                    // Exhibitor bookings CREATED by a container drill inherit the event's title +
                    // location, so classifyEventClass() would re-label each one 'container' and
                    // drill it again -> exponential fan-out (the San Diego Comic-Con loop that
                    // burned credits). They carry source="container:<id>" and are already-expanded
                    // DIRECT leads -- never re-expand them as containers.
                    if (typeof b.source === 'string' && b.source.startsWith('container:')) continue;
                    // ALLOW-LIST, not deny-list (2026-08-10). This read `if (cls === 'direct')
                    // continue;` -- which skipped 'direct' but let 'private' fall straight
                    // through, so the single most valuable class in the system (rank 0: one
                    // host, one celebration, no competing vendors) was being handed to the
                    // convention lane. Observed live: "Rae Salazar House Party" and "Labor Day
                    // Weekend Party 2026" both classified 'private', both given a
                    // DRILL_CONTAINER worker sent to find their "organizer + vendor list" --
                    // 2 of the only 7 live private bookings in the whole database.
                    // classifyEventClass returns 'private' | 'direct' | 'container'; ONLY a
                    // real container belongs here. DRILL_CONTAINER itself is unchanged.
                    const cls = classification.classifyEventClass(b);
                    if (cls !== 'container') continue;        // private/direct -> normal flow
                    if (priorContainer.has(b.id)) continue;
                    if ((await createBudget('DRILL_CONTAINER')).eff <= 0) break;
                    await createTask('DRILL_CONTAINER', {
                        targetType: 'Booking', targetId: b.id,
                        input: { clientId: b.clientId, containerContext: {
                            title: b.title, location: b.location, zip: b.zip,
                            startDate: b.startDate, startTime: b.startTime } }
                    });
                }
            }
        }

        // ---------- Stages 5–7 (Legacy horizontal fallback: FIND_CLIENT_SOURCES / ENRICH_CLIENT /
        // SCRAPE_SOURCE / DISCOVER_SOURCES) -- DISABLED BY DEFAULT (2026-12-15 architecture cleanup).
        // The daily workflow now runs strictly: REBOOK + DailyPlanner moves (MINE_REASON / EVENT_HUNT /
        // LAST_30_DAYS) -> vertical LIFO DRILL_DOWN -> JUDGE_AFFECTED -> HOT LEEDZ, then stops cleanly
        // instead of burning tokens grinding stale data/sources/ URLs. Set tasks.enableLegacyScrapeFallback=true
        // in precrime_config.json only if you explicitly want the legacy passive scraper loop.
        const enableLegacyScrapeFallback = !!(PRECRIME_CONFIG && PRECRIME_CONFIG.tasks && PRECRIME_CONFIG.tasks.enableLegacyScrapeFallback === true);
        if (enableLegacyScrapeFallback && !suppressed.has('ENRICH_CLIENT')) {
            const enrichOpen = await countReady('ENRICH_CLIENT');
            const findOpen   = await countReady('FIND_CLIENT_SOURCES');
            // Clients already mid-enrichment (open or this-session FIND/ENRICH) are skipped.
            const busy = await prisma.task.findMany({
                where: {
                    type: { in: ['ENRICH_CLIENT', 'FIND_CLIENT_SOURCES'] },
                    targetType: 'Client',
                    OR: [ { sessionId }, { status: { in: ['ready', 'claimed'] } } ]
                },
                select: { targetId: true }
            });
            const skipC = new Set(busy.map(t => t.targetId).filter(Boolean));
            const ckEnrichTop = await createBudget('ENRICH_CLIENT');
            const ckFindTop   = await createBudget('FIND_CLIENT_SOURCES');
            const windowSize = Math.max(ckEnrichTop.eff, ckFindTop.eff) + skipC.size;
            const planCap = Math.max(ckEnrichTop.eff, ckFindTop.eff);
            let clientWorkPlanned = 0;

            // Completed FIND_CLIENT_SOURCES passes per client — one cap so an unfindable
            // contact (or a thin client) can't draw new searches forever.
            const findPasses = await prisma.task.groupBy({
                by: ['targetId'],
                where: { type: 'FIND_CLIENT_SOURCES', targetType: 'Client', status: 'done' },
                _count: { targetId: true }
            });
            const findPassCount = new Map(
                findPasses.filter(r => r.targetId).map(r => [r.targetId, r._count.targetId])
            );
            const MAX_FIND_PASSES = 1;

            // Enrich ONLY LIVE clients — those with a FUTURE booking — and only while
            // the lead is FRESH. Heat-first + fallow (2026-07-13):
            //   - ACTIVITY WINDOW: a client qualifies only if some live booking saw
            //     activity (created OR updated — a fresh factlet bumps updatedAt) within
            //     ACTIVITY_WINDOW_DAYS. Anything older lies FALLOW: zero FIND/ENRICH
            //     spend until a new booking/factlet revives it (annual re-ignition —
            //     the new booking arrives shared=false with a fresh updatedAt).
            //   - HEAT ORDER: clients holding a brewing/hot live booking first, then
            //     newest activity first. The old `lastEnriched asc` (stalest-first) was
            //     literally coldest-first: it ground ~2k stale clients while this week's
            //     discoveries waited in line. Same budget, opposite yield.
            //   - The near-hot decision-maker email chase is NOT routed through FIND
            //     anymore: Stage 4.5 DRILL_DOWN owns it (tiered caps, extract allowed).
            //     FIND is the cheap snippet-only wide net for fresh leads.
            //   - Dismissed (shared=true) and acted-on bookings stay excluded as before.
            const ACTIVITY_WINDOW_DAYS = 14;
            if (windowSize > 0) {
                const activityCutoff = new Date(Date.now() - ACTIVITY_WINDOW_DAYS * 24 * 3600 * 1000);
                const liveBookingWhere = {
                    startDate: { gt: new Date() },
                    status: { in: ['cold', 'brewing', 'hot'] },
                    shared: false
                };
                const liveClients = await prisma.client.findMany({
                    where: {
                        // LIVE and FRESH: at least one non-dismissed future booking touched
                        // inside the window. (updatedAt is stamped on create too, so brand-new
                        // bookings qualify without a separate createdAt check.)
                        bookings: { some: { ...liveBookingWhere, updatedAt: { gte: activityCutoff } } }
                    },
                    // The 14-day window keeps this population small by design; over-fetch and
                    // heat-sort in JS (Prisma can't ORDER BY a bookings aggregate).
                    take: 500,
                    select: { id: true, targetUrls: true, email: true, source: true,
                        bookings: { where: liveBookingWhere, select: { status: true, updatedAt: true,
                            title: true, description: true, location: true, source: true } } }
                });
                // Heat sort: PRIVATE-celebration clients first (a single host's own wedding/
                // birthday/quince/mitzvah -- the ideal client for any vendor), then brewing/
                // hot-bearing, then newest live activity. Precomputed once per client (the
                // class check is regex work; never run it inside a sort comparator).
                const clientHeat = (c) => {
                    let warm = false, newest = 0, priv = false;
                    for (const b of (c.bookings || [])) {
                        if (b.status === 'brewing' || b.status === 'hot') warm = true;
                        if (!priv && classification.classifyEventClass(b) === 'private') priv = true;
                        const t = +new Date(b.updatedAt);
                        if (t > newest) newest = t;
                    }
                    return { warm, newest, priv };
                };
                const heatById = new Map(liveClients.map(c => [c.id, clientHeat(c)]));
                liveClients.sort((a, b) => {
                    const ha = heatById.get(a.id), hb = heatById.get(b.id);
                    if (ha.priv !== hb.priv) return ha.priv ? -1 : 1;
                    if (ha.warm !== hb.warm) return ha.warm ? -1 : 1;
                    return hb.newest - ha.newest;
                });
                for (const c of liveClients) {
                    if (clientWorkPlanned >= planCap) break;
                    if (skipC.has(c.id)) continue;
                    // Stop re-chasing un-promotable live clients: once a client has used
                    // its full FIND budget (MAX_FIND_PASSES passes) and still hasn't
                    // promoted, more enrichment + re-judging just burns budget on the same
                    // dead-end every run (the classic "12 stuck trade-show contacts" loop).
                    // Skip it; its FIND history is retained ~taskRetentionDays, so it gets
                    // a fresh window later in case a real decision-maker contact appears.
                    if ((findPassCount.get(c.id) || 0) >= MAX_FIND_PASSES) continue;
                    const unconsumed = parseClientSourceSummaries(c.targetUrls)
                        .filter(e => e && e.url && e.consumed === false);
                    if (unconsumed.length) {
                        // Consumer: one ENRICH per unconsumed summary, atomic per client. Always
                        // allowed (consuming work already paid for) regardless of the FIND cap.
                        if ((await createBudget('ENRICH_CLIENT')).eff < unconsumed.length) continue;
                        for (const e of unconsumed) {
                            const row = await createTask('ENRICH_CLIENT', {
                                targetType: 'Client', targetId: c.id,
                                input: { url: e.url, summary: e.summary || '' }
                            });
                            if (!row) break;
                        }
                        clientWorkPlanned++;
                    } else if ((findPassCount.get(c.id) || 0) < MAX_FIND_PASSES) {
                        // Producer: general snippet-only source search. The decision-maker
                        // email hunt is DRILL_DOWN's mission (Stage 4.5), not FIND's — the
                        // old focus:'contact_email' variant needed full-page extracts that
                        // FIND no longer performs (snippet-first credit guard).
                        // MOVE 2 (2026-08-08): FIND is the only remaining blanket Tavily
                        // spender (2 searches/run). A live client who ALREADY has an email
                        // doesn't need it -- the judge/drill path owns them from here.
                        // Reserve FIND for live clients still missing contact info.
                        if (c.email) continue;
                        // OWN-BOOK clients are NEVER web-searched (2026-08-09, the Veronica
                        // Esquivias credit burn): a Square/Gmail import is a private person
                        // from the user's own records -- the public web has never heard of
                        // them, and their email often sits on a duplicate row in OUR DB.
                        // Tavily is for organizations discovered in the wild, only.
                        if (/^(square|gmail)/i.test(c.source || '')) continue;
                        if ((await createBudget('FIND_CLIENT_SOURCES')).eff <= 0) continue;
                        const row = await createTask('FIND_CLIENT_SOURCES', { targetType: 'Client', targetId: c.id, input: {} });
                        if (row) clientWorkPlanned++;
                    }
                }
            }
            // Client enrichment does NOT suppress scraping/discovery. Scraping fresh
            // sources is the funnel's fuel and must run ALONGSIDE enrichment, not wait
            // behind it -- otherwise a handful of un-promotable live clients (or a few
            // stuck-claimed enrich tasks) starve SCRAPE_SOURCE/DISCOVER_SOURCES for the
            // whole session, and no new demand ever enters. The Judge/Apply stages above
            // still gate scrape correctly (don't scrape before judging existing evidence).
        }

        // ---------- Stage 6: SCRAPE_SOURCE ----------
        // Scrape existing Sources only when no hot / judge / apply / enrich
        // backlog is gating us. PER-TARGET DEDUP same as other workers.
        // Foundational: SCRAPE runs every cycle (budget-capped) over the bounded
        // ready-source queue (fb/ig only when chromeScrape, one in flight), NOT
        // gated on shouldPlanDiscovery.
        // Scraping the existing queue is fuel, not open-ended discovery -- the
        // unbounded stage (DISCOVER_SOURCES below) stays funnel-gated.
        if (enableLegacyScrapeFallback && !suppressed.has('SCRAPE_SOURCE')) {
            const ckScrape = await createBudget('SCRAPE_SOURCE');
            let scrapePlanned = 0;
            const scrapeOpen = await countReady('SCRAPE_SOURCE');
            if (ckScrape.eff > 0) {
                const planned = await prisma.task.findMany({
                    where: {
                        type: 'SCRAPE_SOURCE',
                        targetType: 'Source',
                        OR: [
                            { sessionId },
                            { status: { in: ['ready', 'claimed'] } }
                        ]
                    },
                    select: { targetId: true, status: true, input: true }
                });
                const skipUrls = planned.map(p => p.targetId).filter(Boolean);
                // A scrape that FAILED in the last 24h without mark_source left no cooldown
                // stamp, so the same URL was re-queued at once (2026-11-28: a 2018 reddit
                // thread, reddit_blocked at 01:38, scraped again at 01:46). Skip those too.
                for (const t of await prisma.task.findMany({
                    where: { type: 'SCRAPE_SOURCE', status: { in: ['failed', 'cancelled'] },
                        createdAt: { gte: new Date(Date.now() - 24 * 3600000) } },
                    select: { targetId: true }
                })) if (t.targetId) skipUrls.push(t.targetId);
                // Is a browser-channel (fb/ig) scrape already queued or running?
                const browserOpen = planned.some(p =>
                    (p.status === 'ready' || p.status === 'claimed') &&
                    /"channel"\s*:\s*"(fb|ig)"/.test(p.input || ''));
                // fb/ig cannot render via Tavily (url-loop) -- they need the user's
                // logged-in Chrome via the mcp-chrome bridge. When precrime_config.json
                // chromeScrape=true (bridge + extension installed), fb/ig sources ARE
                // planned in EVERY mode: the conductor routes them to the fb/ig
                // harvester skills, gives those workers the `chrome` extension, and
                // serializes them to one at a time (single-client bridge; the pipeline
                // owns it -- the orchestrator has no chrome tools). Flag off (default):
                // exclude them ALWAYS so the Planner never emits SCRAPE_SOURCE Tasks
                // that only fail ("FB not viable") and churn every replan. x stays
                // regardless: it has a Tavily site:x.com fallback that works headless.
                // Social demand (ig/tiktok/threads/x) also flows through LAST_30_DAYS.
                // Sources come from the markdown-backed store (the URL is the key).
                // CHANNEL CIRCUIT BREAKER (2026-11-28): reddit answered every read with a login
                // wall / bot block (~3.5 worker-minutes each) and the reserved reddit slot kept
                // re-queuing it. A channel whose last 3 scrapes in 24h ALL failed on access
                // (blocked, login wall, browser unavailable) is skipped until one succeeds or
                // the 24h window passes.
                const ACCESS_FAIL_RE = /blocked|login_wall|browser_unavailable/i;
                const recentScrapes = await prisma.task.findMany({
                    where: { type: 'SCRAPE_SOURCE', status: { in: TASK_TERMINAL_STATUSES },
                        finishedAt: { gte: new Date(Date.now() - 24 * 3600000) } },
                    orderBy: { finishedAt: 'desc' },
                    select: { input: true, status: true, error: true }
                });
                const byChannel = new Map();
                for (const t of recentScrapes) {
                    let ch = null;
                    try { ch = JSON.parse(t.input || '{}').channel || null; } catch (_) {}
                    if (!ch) continue;
                    const arr = byChannel.get(ch) || [];
                    if (arr.length < 3) arr.push(t.status === 'failed' && ACCESS_FAIL_RE.test(t.error || ''));
                    byChannel.set(ch, arr);
                }
                const accessBlocked = [...byChannel].filter(([, a]) => a.length >= 3 && a.every(Boolean)).map(([c]) => c);
                if (accessBlocked.length) logInfo(`scrape circuit breaker: skipping channel(s) ${accessBlocked.join(', ')} (last 3 scrapes in 24h all access-blocked)`);
                const chromeScrape = CHROME_SCRAPE_ACTIVE === true;
                // chromeScrape: keep exactly ONE fb/ig source in flight, planned AHEAD
                // of the web picks (planned first -> earliest createdAt -> dispatched
                // first). The bridge is single-client and the conductor serializes
                // browser workers to one, so one queued task keeps the logged-in
                // Chrome continuously busy from boot -- recency sort alone buries
                // 40 fb/ig sources behind ~280 never-scraped web sources -- while
                // never piling up browser tasks or eating the web scrape slots.
                const browserChannels = ['fb', 'ig'].filter(c => !accessBlocked.includes(c));
                const sources = (chromeScrape && !browserOpen && browserChannels.length)
                    ? sourceStore.readySources({
                          limit: 1, onlyChannels: browserChannels, excludeUrls: skipUrls })
                    : [];
                // PRIVATE-DEMAND RESERVATION (2026-08-10). readySources orders
                // never-scraped-first, which sounds fair but starves the one channel that
                // carries PRIVATE hosts. DISCOVER_SOURCES keeps appending fresh directory/
                // website URLs (theknot profiles, rostercon pages); every new arrival sorts
                // to position 0, while reddit's fixed ~19 subs all carry scrape timestamps
                // and sink. Measured live: 6 hours of scraping = 16 directory + 4 ig, and
                // ZERO reddit -- r/OCParents, r/occlassified and the wedding subs went
                // untouched while the crawler worked convention calendars and planner
                // directories. Those subs are where a person planning their own party
                // actually posts; a vendor directory can never contain one.
                // Reserve ONE slot per pass for reddit, exactly as fb/ig get one above.
                // This is a FLOOR, not a cap -- reddit still competes in the general pool
                // below (readySources marks picks claimed, so it is never double-picked).
                const redditOpen = planned.some(p =>
                    (p.status === 'ready' || p.status === 'claimed') &&
                    /"channel"\s*:\s*"reddit"/.test(p.input || ''));
                if (!redditOpen && !accessBlocked.includes('reddit') && ckScrape.eff > sources.length) {
                    sources.push(...sourceStore.readySources({
                        limit: 1, onlyChannels: ['reddit'], excludeUrls: skipUrls }));
                }
                sources.push(...sourceStore.readySources({
                    limit: Math.max(0, ckScrape.eff - sources.length),
                    excludeChannels: ['fb', 'ig', 'x', ...accessBlocked],
                    excludeUrls: skipUrls
                }));
                for (const s of sources) {
                    if (scrapePlanned >= ckScrape.eff) break;
                    // A stored source that now fails admission (competitor, marketplace,
                    // banned, out of area) is benched, never scraped (urlLedger.js rule).
                    const refusal = admissionHit(s, s.url, null);
                    if (refusal) {
                        sourceStore.markSource(s.url, { clientsFound: 0, failedReason: `admission_refused:${refusal}` });
                        continue;
                    }
                    const row = await createTask('SCRAPE_SOURCE', {
                        targetType: 'Source',
                        targetId:   s.url,
                        input: { url: s.url, channel: s.channel }
                    });
                    if (!row) break;
                    scrapePlanned++;
                }
            }
            // Claimable Sources still pending -> hold off on DISCOVER_SOURCES.
            if (scrapePlanned > 0 || scrapeOpen > 0
                || (workflowState && workflowState.claimableSourceCount > 0)) {
                suppressed.add('DISCOVER_SOURCES');
            }
        }

        // ---------- Stage 7: DISCOVER_SOURCES ----------
        // (2026-08-14, build item #1d) Discovery is queueable plumbing, not a
        // config chore. Two triggers:
        // (a) ADEQUACY AUDIT -- every pass, regardless of funnel busyness
        //     (background discovery, Scott 2026-08-14): a channel that is thin
        //     (few sources ready to scrape) or barren (nothing yielded in the
        //     window) gets ONE goal-directed DISCOVER_SOURCES {channel, goal}.
        //     The goal text names only the GAP; the worker derives WHAT to hunt
        //     from VALUE_PROP at run time -- no business-specific source
        //     categories in code. Worst (fewest-ready) channel first; one open
        //     goal-directed task per channel; createTask keeps it budget-capped.
        // (b) fallback: the original funnel-empty generic discovery, its
        //     suppression rules unchanged.
        // Both respect shouldPlanDiscovery (a user "factlets only" focus pauses
        // discovery entirely -- that is a directive, not funnel busyness).
        if (enableLegacyScrapeFallback && shouldPlanDiscovery && !suppressed.has('DISCOVER_SOURCES')) {
            const AUDIT_MIN_READY = 3;      // fewer scrapeable sources than this = thin
            const AUDIT_WINDOW_DAYS = 14;   // no clients from the channel in this window = barren
            const health = sourceStore.channelHealth(AUDIT_WINDOW_DAYS);
            const openDisc = await prisma.task.findMany({
                where: { type: 'DISCOVER_SOURCES', OR: [
                    { status: { in: ['ready', 'claimed'] } },
                    { createdAt: { gte: new Date(Date.now() - 24 * 3600000) } }
                ] },
                select: { input: true }
            });
            const openChannels = new Set(openDisc.map(t => {
                try { return JSON.parse(t.input || '{}').channel || null; } catch (_) { return null; }
            }).filter(Boolean));
            const gaps = [];
            for (const [ch, h] of Object.entries(health)) {
                if (ch === 'x' || openChannels.has(ch)) continue;
                if (h.ready < AUDIT_MIN_READY) {
                    gaps.push({ ch, why: `only ${h.ready} source(s) ready to scrape `
                        + `(floor ${AUDIT_MIN_READY}; ${h.cooling} cooling, ${h.total} total)` });
                } else if (h.foundInWindow === 0 && h.scrapedInWindow >= AUDIT_MIN_READY) {
                    // Barren only once its sources were actually READ (2026-11-28): while drills
                    // hold scrapes back, an unscraped channel showed 0 found and re-triggered
                    // discovery every pass, piling up sources nobody read.
                    gaps.push({ ch, why: `${h.total} source(s) but 0 clients found in ${AUDIT_WINDOW_DAYS}d` });
                }
            }
            if (gaps.length) {
                gaps.sort((a, b) => health[a.ch].ready - health[b.ch].ready);
                const g = gaps[0];
                const row = await createTask('DISCOVER_SOURCES', {
                    targetType: 'none',
                    input: {
                        channel: g.ch,
                        goal: `Channel "${g.ch}" is inadequate: ${g.why}. Brainstorm from `
                            + `VALUE_PROP and register NEW in-area, buyer-side, `
                            + `demand-bearing ${g.ch} sources.`
                    }
                });
                if (row) {
                    logInfo(`discovery audit: channel "${g.ch}" -- ${g.why}; enqueued goal-directed DISCOVER_SOURCES`);
                    suppressed.add('DISCOVER_SOURCES');   // audit task planned; skip the generic fallback
                }
            }
        }
        if (enableLegacyScrapeFallback && !suppressed.has('DISCOVER_SOURCES') && shouldPlanDiscovery) {
            const ckDisc = await createBudget('DISCOVER_SOURCES');
            if (ckDisc.eff > 0) {
                await createTask('DISCOVER_SOURCES', { targetType: 'none' });
            }
        }

        // ---------- Stage 8: LAST_30_DAYS -- planned by the session's plan of attack ----------
        // No fixed topic list (2026-12-09). The plan's FIRE reasons (people publicly asking for
        // the service right now) each become a LAST_30_DAYS search; see reasons/ReasonPlanner.js.

        // ---------- Stage 9: BOUNCE_SWEEP -- poll Gmail for hard bounces ----------
        // Runs in EVERY mode (bounces must be caught whether discovering or consuming),
        // but COOLDOWN-gated: the self-feed loop replans as often as every 30s, and Gmail
        // must not be polled that fast. Emit at most one BOUNCE_SWEEP per BOUNCE_POLL_COOLDOWN_MS
        // (default 5 min) by checking the newest BOUNCE_SWEEP task's age. In-process + cheap.
        if (id !== 'conductor-replan' || created.length > 0) {
            const latest = await prisma.task.findFirst({
                where: { type: 'BOUNCE_SWEEP' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true }
            });
            const dueMs = Date.now() - BOUNCE_POLL_COOLDOWN_MS;
            const due = !latest || new Date(latest.createdAt).getTime() < dueMs;
            if (due && (await createBudget('BOUNCE_SWEEP')).eff > 0) {
                await createTask('BOUNCE_SWEEP', { targetType: 'none' });
            }
        }
    }

    const sum = computeBudgetSummary(sessionCreatedSoFar);
    const closed = await maybeCloseSession();

    const explanationParts = [
        `Planned ${created.length} task(s) in session ${sessionId}`,
        `${reclaimed} stale claim(s) recycled`
    ];
    if (workflowState) {
        explanationParts.push(
            `strategy=${workflowState.strategy}; unprocessedFactlets=${workflowState.unprocessedFactletCount}`
        );
    }
    if (sum.budgetExhausted.length > 0) {
        explanationParts.push(`budget exhausted for: ${sum.budgetExhausted.join(', ')}`);
    }
    if (closed.sessionClosed) {
        explanationParts.push(`session closed (${closed.closeReason})`);
    }

    // RESPONSE DIET (2026-08-06): this payload is re-billed in the caller's context
    // on every later turn, and the conductor self-feed calls it dozens of times per
    // run. Dropped: `limits` + `sessionBudgets` (process-lifetime CONSTANTS shipped
    // on every call), `budgetUsage` (restated them), `created` (one object per task;
    // `counts` already says what was made), and the indent. Consumers verified:
    // conductorReplan reads counts/workflowStrategy/sessionClosed/closeReason only.
    return createSuccessResponse(id, JSON.stringify({
        mode,
        objective,
        focus:          PLANNER_FOCUS,
        session_id:     sessionId,
        reclaimed,
        counts,
        workflowStrategy: workflowState ? {
            strategy: workflowState.strategy,
            unprocessedFactletCount: workflowState.unprocessedFactletCount,
            liveFactletCount: workflowState.liveFactletCount,
            claimableSourceCount: workflowState.claimableSourceCount,
            factletStaleDays: workflowState.factletStaleDays,
            factletBacklogDiscoveryPause: workflowState.factletBacklogDiscoveryPause
        } : null,
        budgetExhausted: sum.budgetExhausted,
        sessionClosed:  closed.sessionClosed,
        closeReason:    closed.closeReason,
        explanation:    explanationParts.join('; ') + '.'
    }));

    // ---------------- helpers (closures over sessionId / sessionCreatedSoFar) ----------------
    function computeBudgetSummary(_unused) {
        const budgetUsage = {};
        const budgetExhausted = [];
        for (const type of Object.keys(TASK_SESSION_BUDGETS)) {
            const used      = sessionCreatedSoFar[type] || 0;
            const budget    = TASK_SESSION_BUDGETS[type];
            const remaining = Math.max(0, budget - used);
            budgetUsage[type] = { used, budget, remaining };
            if (budget > 0 && remaining === 0) budgetExhausted.push(type);
        }
        return { budgetUsage, budgetExhausted };
    }

    async function maybeCloseSession() {
        // Deterministic close: this plan call created zero new Tasks AND no
        // open (ready/claimed) Task remains for this Session.
        //
        // closeReason is ALWAYS a non-empty string:
        //   - "work_remaining"                              -- session still active
        //   - "budget_exhausted: TYPE_A, TYPE_B"            -- closed; budgets capped these types
        //   - "no_more_work"                                -- closed; nothing to plan, no budget exhausted
        if (created.length > 0) {
            return { sessionClosed: false, closeReason: 'work_remaining' };
        }
        const openInSession = await prisma.task.count({
            where: { sessionId, status: { in: ['ready', 'claimed'] } }
        });
        if (openInSession > 0) {
            return { sessionClosed: false, closeReason: 'work_remaining' };
        }
        const sumNow = computeBudgetSummary();
        const reason = sumNow.budgetExhausted.length > 0
            ? `budget_exhausted: ${sumNow.budgetExhausted.join(', ')}`
            : 'no_more_work';
        await prisma.session.update({
            where: { id: sessionId },
            data:  { status: 'complete', finishedAt: new Date() }
        });
        await prisma.sessionEvent.create({
            data: {
                sessionId,
                action:  'session_closed',
                payload: JSON.stringify({
                    by:               'planner',
                    closeReason:      reason,
                    budgetUsage:      sumNow.budgetUsage,
                    budgetExhausted:  sumNow.budgetExhausted
                })
            }
        }).catch(() => {});
        return { sessionClosed: true, closeReason: reason };
    }
}

async function pipelineClaimTask(id, args) {
    const role      = args.role || 'worker';
    const sessionId = args.session_id || null;
    let rawTypes = args.types;
    if (typeof rawTypes === 'string') {
        const s = rawTypes.trim();
        try { rawTypes = s.startsWith('[') ? JSON.parse(s) : s.split(',').map(x => x.trim()).filter(Boolean); }
        catch (_) { rawTypes = s ? [s] : null; }
    }
    const types = Array.isArray(rawTypes) ? rawTypes.filter(t => TASK_TYPES.has(t)) : null;

    // Recycle stale claims before claiming.
    await reclaimStaleTasks();

    // Atomic claim: SELECT + UPDATE in a transaction, retry on lost race.
    for (let attempt = 0; attempt < 5; attempt++) {
        const typeOrder = (types && types.length > 0) ? types : TASK_CLAIM_PRIORITY;
        let candidate = null;
        for (const type of typeOrder) {
            const where = { status: 'ready', type };
            if (sessionId && type !== 'SHOW_HOT_LEEDZ') where.sessionId = sessionId;
            candidate = await prisma.task.findFirst({
                where,
                orderBy: [{ createdAt: 'asc' }]
            });
            if (candidate) break;
        }
        if (!candidate) {
            // In-band steering (2026-07-14): the interactive presenter's claim with 0 hot
            // leedz was a dead end the weak model spun on -- re-claiming, status-checking,
            // reading skill files -- while the user repeated RUN THE WORKFLOW. The tool
            // response is the ONE channel the model reliably reads, so say what to do
            // next right here instead of relying on prompt prose it may never see.
            const out = { status: 'NO_TASK' };
            if (types && types.includes('SHOW_HOT_LEEDZ')) {
                out.hint = 'No hot leedz are ready. To produce some, fill the pipeline: call '
                    + 'precrime__pipeline({ action:"plan_tasks", mode:"workflow" }) ONCE -- it arms the '
                    + 'background conductor (discover -> scrape -> enrich -> judge). Add targetHot:<N> '
                    + 'to auto-stop after N new hot leedz (omit to run continuously). Do NOT re-claim, '
                    + 'poll, or ask; if the user requests the workflow or gives a goal number, that '
                    + 'plan_tasks call IS the action.';
            }
            return createSuccessResponse(id, JSON.stringify(out, null, 2));
        }
        // updateMany with the previous status acts as a compare-and-swap.
        const upd = await prisma.task.updateMany({
            where: { id: candidate.id, status: 'ready' },
            data: {
                status:    'claimed',
                claimedAt: new Date(),
                claimedBy: role,
                sessionId: candidate.sessionId || sessionId
            }
        });
        if (upd.count === 1) {
            const row = await prisma.task.findUnique({ where: { id: candidate.id } });
            return createSuccessResponse(id, JSON.stringify({
                status: 'CLAIMED',
                task:   taskRowToPacket(row)
            }, null, 2));
        }
        // lost race; loop
    }
    return createSuccessResponse(id, JSON.stringify({ status: 'CONTENTION' }, null, 2));
}

async function pipelineGetTask(id, args) {
    const taskId = args.taskId || args.id;
    if (!taskId) return createErrorResponse(id, -32602, 'get_task requires taskId.');
    const row = await prisma.task.findUnique({ where: { id: taskId } });
    if (!row) return createErrorResponse(id, -32602, `get_task: task "${taskId}" not found.`);
    return createSuccessResponse(id, JSON.stringify(taskRowToPacket(row), null, 2));
}

// Earliest event date worth outreach: the later of NOW and VALUE_PROP '## BOOKING WINDOW'.

// mark_sent -- DETERMINISTIC outreach record. Called by the gmail send tool itself the moment
// an email goes out OR a Gmail draft is created for the recipient -- a draft counts as consumed
// outreach (standing rule 2026-07-19) (NOT dependent on any LLM remembering to save). Given the recipient
// email (and/or an explicit clientId), it marks the matching Client draftStatus="sent" + sentAt,
// and flips that client's live bookings OUT of the hot queue (shared=true, cold) -- the same
// acted-on flag dismiss/share use. This is the "mark data consumed" step: emailed => reset => never
// shown as hot again. Idempotent; a client already "sent" is left as-is (no double work).


// ignore -- the user's PERMANENT BLACKLIST for a specific company or person
// (2026-08-05, "no more Rivian"). Distinct from VALUE_PROP Banned Terms (product
// identity: categories the business never serves) -- this is the operational
// graveyard: contacts dismissed over and over, ghosted outreach, competitors.
// Stored in DOCS/BLACKLIST.md (one term per line), merged into the live banned
// list at boot (runtime.js) AND immediately here, so it needs no restart. Effects:
// existing matching bookings dismissed (acted-on -> cold forever, excluded from
// drills/presenter), their clients' scores zeroed, open tasks cancelled, and every
// FUTURE save containing the term refused by the banned-term gate -- rediscovery-proof.
async function pipelineIgnore(id, args) {
    const term = String((args && (args.term || args.client || args.name)) || '').trim();
    if (term.length < 3) {
        return createErrorResponse(id, -32602,
            'ignore requires term (>= 3 chars): the company/person to permanently blacklist, e.g. { action:"ignore", term:"Rivian" }.');
    }
    // 1. Persist to DOCS/BLACKLIST.md (dedup, case-insensitive) + live-merge.
    try {
        let cur = '';
        try { cur = fs.readFileSync(BLACKLIST_PATH, 'utf8'); } catch (_) {}
        const have = cur.split(/\r?\n/).map(l => l.replace(/^[-*]\s*/, '').trim().toLowerCase());
        if (!have.includes(term.toLowerCase())) {
            fs.appendFileSync(BLACKLIST_PATH, (cur && !cur.endsWith('\n') ? '\n' : '') + term + '\n', 'utf8');
        }
    } catch (e) {
        return createErrorResponse(id, -32603, `ignore: could not write BLACKLIST.md: ${e.message}`);
    }
    if (!Array.isArray(VALUE_PROP.bannedTerms)) VALUE_PROP.bannedTerms = [];
    if (!VALUE_PROP.bannedTerms.some(t => String(t).toLowerCase() === term.toLowerCase())) {
        VALUE_PROP.bannedTerms.push(term);
    }
    // 2. Dismiss every EXISTING booking whose identity matches (SQLite contains is
    //    case-insensitive). Same acted-on write as dismiss_booking: cold forever.
    const matches = await prisma.booking.findMany({
        where: { OR: [
            { title:       { contains: term } },
            { description: { contains: term } },
            { location:    { contains: term } },
            { client: { OR: [ { name: { contains: term } }, { company: { contains: term } } ] } }
        ]},
        select: { id: true, clientId: true }
    });
    const bIds = matches.map(m => m.id);
    const cIds = Array.from(new Set(matches.map(m => m.clientId).filter(Boolean)));
    if (bIds.length) {
        await prisma.booking.updateMany({ where: { id: { in: bIds }, status: { notIn: ['booked'] } }, data: actedOnData('dismissed') });
    }
    if (cIds.length) {
        await prisma.client.updateMany({ where: { id: { in: cIds } }, data: { dossierScore: 0, intelScore: 0 } });
    }
    // 3. Cancel open tasks aimed at any of them -- no more conductor spend.
    let cancelled = { count: 0 };
    if (bIds.length || cIds.length) {
        cancelled = await prisma.task.updateMany({
            where: { status: { in: ['ready', 'claimed'] }, OR: [
                { targetType: 'Booking', targetId: { in: bIds } },
                { targetType: 'Client',  targetId: { in: cIds } }
            ]},
            data: { status: 'cancelled', error: `ignored: ${term}` }
        });
    }
    logInfo(`ignore: "${term}" blacklisted -- ${bIds.length} booking(s) dismissed, ${cIds.length} client(s) reset, ${cancelled.count} open task(s) cancelled.`);
    return createSuccessResponse(id, JSON.stringify({
        ignored: term,
        dismissedBookings: bIds.length,
        clientsReset: cIds.length,
        cancelledOpenTasks: cancelled.count,
        note: `"${term}" is permanently blacklisted (DOCS/BLACKLIST.md). Existing records are dismissed and cold forever, open tasks cancelled, and any future save mentioning it will be refused. Effective immediately, no restart needed.`
    }, null, 2));
}

// BOUNCE RECOVERY HELPERS (2026-12-18):
// Up to 3 distinct DRILL_DOWN angles via LIFO (`EnqueueLIFO`) whenever an address bounces.
// Only deprecates the client (`draftStatus='bounced_dead'`) after all 3 attempts exhaust with 0 valid emails.
const BOUNCE_MAX_ATTEMPTS = 3;

async function pickBounceDrillTarget(clientId) {
    const liveBooking = await prisma.booking.findFirst({
        where: { clientId, shared: false, status: { notIn: ['booked', 'expired'] }, startDate: { gte: new Date() } },
        orderBy: { startDate: 'asc' },
        select: { id: true, startDate: true, title: true }
    });
    if (liveBooking) return { targetType: 'Booking', targetId: liveBooking.id, startDate: liveBooking.startDate };
    return { targetType: 'Client', targetId: clientId, startDate: null };
}

async function hasOpenClientDrill(clientId) {
    const n = await prisma.task.count({
        where: {
            type: 'DRILL_DOWN',
            status: { in: ['ready', 'claimed'] },
            OR: [{ targetType: 'Client', targetId: clientId }, { input: { contains: clientId } }]
        }
    });
    return n > 0;
}

async function deprecateBouncedClient(clientId, bouncedEmails) {
    const c = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, email: true, draftStatus: true, dossier: true } });
    if (!c || c.email || c.draftStatus === 'bounced_dead') return false;
    const stamp = new Date().toISOString().slice(0, 10);
    const list = (bouncedEmails && bouncedEmails.length ? bouncedEmails : require('./classification').bouncedEmailsInDossier(c.dossier));
    const note = `[${stamp}] [PERMANENT] DEPRECATED (NO_VALID_EMAIL): exhausted ${BOUNCE_MAX_ATTEMPTS} email-recovery attempts after bounce (${list.join(', ') || 'unknown'}). Client retired until a valid address is added manually.`;
    const dossier = (c.dossier ? c.dossier + '\n\n' : '') + note;
    await prisma.client.update({ where: { id: c.id }, data: { draftStatus: 'bounced_dead', contactGate: false, dossier } });
    await prisma.booking.updateMany({
        where: { clientId: c.id, status: { notIn: ['booked', 'expired'] }, shared: false },
        data: actedOnData('no_valid_email')
    });
    logInfo(`bounce recovery: deprecated client ${c.id} (bounced_dead) after ${BOUNCE_MAX_ATTEMPTS} failed email-recovery attempts.`);
    return true;
}

async function enqueueBounceDrill(clientId, { attempt, reason, bouncedEmails, earlierAttempts = [] }) {
    if (await hasOpenClientDrill(clientId)) return false;
    const tgt = await pickBounceDrillTarget(clientId);
    await enqueueLIFO('DRILL_DOWN', {
        targetType: tgt.targetType,
        targetId: tgt.targetId,
        input: {
            clientId,
            missing: ['client_email'],
            ...(tgt.startDate ? { startDate: tgt.startDate } : {}),
            attempt,
            maxAttempts: BOUNCE_MAX_ATTEMPTS,
            bouncedEmails: [...new Set(bouncedEmails || [])],
            earlierAttempts: earlierAttempts.slice(-3),
            reason
        }
    });
    return true;
}

async function advanceBounceDrill(taskRow) {
    if (!taskRow || taskRow.type !== 'DRILL_DOWN') return;
    const inp = taskRow.input ? safeJsonParse(taskRow.input) : null;
    if (!inp || !inp.reason || !String(inp.reason).startsWith('bounced:') || !inp.clientId) return;
    const c = await prisma.client.findUnique({ where: { id: inp.clientId }, select: { id: true, email: true, draftStatus: true, dossier: true } });
    if (!c || c.draftStatus === 'bounced_dead') return;
    const { bouncedEmailsInDossier } = require('./classification');
    const bounced = [...new Set([...(inp.bouncedEmails || []), ...bouncedEmailsInDossier(c.dossier)])];
    if (c.email && !bounced.includes(String(c.email).trim().toLowerCase())) return; // Valid replacement email saved!

    const attempt = Math.max(1, parseInt(inp.attempt, 10) || 1);
    const prevNotes = Array.isArray(inp.earlierAttempts) ? inp.earlierAttempts.slice() : [];
    const out = taskRow.output ? safeJsonParse(taskRow.output) : null;
    const summary = (out && out.summary) || taskRow.error || '';
    if (summary) prevNotes.push(`Attempt ${attempt}: ${String(summary).slice(0, 220)}`);

    if (taskRow.status !== 'done') {
        const crashes = await prisma.task.count({
            where: {
                type: 'DRILL_DOWN',
                status: { in: ['failed', 'cancelled'] },
                input: { contains: inp.clientId },
                error: { not: 'superseded' }
            }
        });
        if (crashes <= 2) {
            await enqueueBounceDrill(c.id, { attempt, reason: inp.reason, bouncedEmails: bounced, earlierAttempts: prevNotes });
            return;
        }
    }
    if (attempt < BOUNCE_MAX_ATTEMPTS) {
        await enqueueBounceDrill(c.id, { attempt: attempt + 1, reason: inp.reason, bouncedEmails: bounced, earlierAttempts: prevNotes });
    } else {
        await deprecateBouncedClient(c.id, bounced);
    }
}

async function reconcileBounceDrills() {
    const { bouncedEmailsInDossier } = require('./classification');
    const stuck = await prisma.client.findMany({
        where: { email: null, draftStatus: { notIn: ['bounced_dead', 'sent'] }, dossier: { contains: '[PERMANENT] BOUNCED:' } },
        select: { id: true, dossier: true, sentAt: true }
    });
    for (const c of stuck) {
        if (await hasOpenClientDrill(c.id)) continue;
        const bounced = bouncedEmailsInDossier(c.dossier);
        if (!bounced.length) continue;
        const history = await prisma.task.findMany({
            where: { type: 'DRILL_DOWN', input: { contains: c.id } },
            orderBy: { createdAt: 'desc' },
            take: 6,
            select: { status: true, input: true, output: true, error: true }
        });
        const bounceTasks = history.filter(t => {
            const i = safeJsonParse(t.input || '{}');
            return i && i.reason && String(i.reason).startsWith('bounced:');
        });
        const doneAttempts = bounceTasks.filter(t => t.status === 'done').length;
        const crashes = bounceTasks.filter(t => t.status === 'failed' || t.status === 'cancelled').length;
        if (c.sentAt) {
            await prisma.client.update({ where: { id: c.id }, data: { sentAt: null, draftStatus: 'brewing', contactGate: false } });
        }
        await prisma.booking.updateMany({
            where: { clientId: c.id, status: { notIn: ['booked', 'expired'] }, sharedTo: { in: ['email_user', 'drafted'] } },
            data: { status: 'brewing', shared: false, sharedTo: null, sharedAt: null }
        });
        if (doneAttempts >= BOUNCE_MAX_ATTEMPTS) {
            await deprecateBouncedClient(c.id, bounced);
        } else {
            const nextAttempt = Math.min(BOUNCE_MAX_ATTEMPTS, Math.max(1, doneAttempts + (crashes > 0 && doneAttempts === 0 ? 0 : 1)));
            const notes = bounceTasks.map(t => {
                const o = safeJsonParse(t.output || '{}');
                return (o && o.summary) || t.error || '';
            }).filter(Boolean).slice(0, 3);
            await enqueueBounceDrill(c.id, {
                attempt: doneAttempts > 0 ? Math.min(BOUNCE_MAX_ATTEMPTS, doneAttempts + 1) : 1,
                reason: `bounced:${bounced[0]}`,
                bouncedEmails: bounced,
                earlierAttempts: notes
            });
        }
    }
}

// mark_bounced -- DEAD-FLAG an undeliverable address (standing rule 2026-07-13). Called
// by the BOUNCE_SWEEP task when Gmail reports a hard bounce for an address we emailed.
// Policy = reopen un-won bounced bookings, clear the bad email, and doggedly hunt a valid
// email via LIFO DRILL_DOWN across up to 3 angles; only deprecate after all 3 fail.
async function pipelineMarkBounced(id, args) {
    const email = args && args.email ? String(args.email).trim().toLowerCase() : '';
    if (!email) return createErrorResponse(id, -32602, 'mark_bounced requires email.');
    const { bouncedEmailsInDossier } = require('./classification');
    // Match active email OR uncleaned older bounce with stale sentAt.
    const candidates = await prisma.client.findMany({
        where: {
            OR: [
                { email: { not: null } },
                { AND: [{ email: null }, { dossier: { contains: email } }, { draftStatus: { not: 'bounced_dead' } }] }
            ]
        },
        select: { id: true, email: true, draftStatus: true, sentAt: true, dossier: true }
    });
    const hits = candidates.filter(c => {
        if (c.email && String(c.email).trim().toLowerCase() === email) return true;
        if (!c.email && c.draftStatus !== 'bounced_dead') {
            return bouncedEmailsInDossier(c.dossier).includes(email) && !!c.sentAt;
        }
        return false;
    });
    if (hits.length === 0) {
        return createSuccessResponse(id, JSON.stringify({ marked: 0, note: `no active client with email ${email}` }, null, 2));
    }
    const stamp = new Date().toISOString().slice(0, 10);
    let drills = 0;
    for (const c of hits) {
        const hadEmail = !!(c.email && String(c.email).trim().toLowerCase() === email);
        const note = `[${stamp}] [PERMANENT] BOUNCED: ${email} is undeliverable (mailer-daemon). Email cleared; LIFO DRILL_DOWN queued to find a new contact.`;
        const dossier = hadEmail ? ((c.dossier ? c.dossier + '\n\n' : '') + note) : c.dossier;
        await prisma.client.update({
            where: { id: c.id },
            data: { email: null, contactGate: false, draftStatus: 'brewing', sentAt: null, ...(hadEmail ? { dossier } : {}) }
        });
        // Reopen un-won bookings that only went cold because of this bounced outreach so
        // finding a new valid email puts them right back in HOT LEEDZ (never touch won 'booked' rows).
        await prisma.booking.updateMany({
            where: { clientId: c.id, status: { notIn: ['booked', 'expired'] }, sharedTo: { in: ['email_user', 'drafted'] } },
            data: { status: 'brewing', shared: false, sharedTo: null, sharedAt: null }
        });
        const bounced = [...new Set([...bouncedEmailsInDossier(dossier), email])];
        if (await enqueueBounceDrill(c.id, { attempt: 1, reason: `bounced:${email}`, bouncedEmails: bounced })) {
            drills++;
        }
    }
    logInfo(`mark_bounced: ${email} -> cleared address on ${hits.length} client(s), reopened un-won outreach bookings, queued ${drills} LIFO DRILL_DOWN(s).`);
    return createSuccessResponse(id, JSON.stringify({ marked: hits.length, drillsQueued: drills, bookingsCleared: 0 }, null, 2));
}

// Shared sweep logic: poll Gmail for hard bounces, dead-flag each undeliverable client.
// Used by BOTH the automatic in-process task (cooldown-gated, planner-driven) AND the
// on-demand `bounce_sweep` action below. Never throws -- a missing token / scope returns
// { reason } cleanly so the caller always gets a real, quotable result, never a crash.
let _bounceSweepInFlight = null;
async function runBounceSweepOnce() {
    if (_bounceSweepInFlight) return _bounceSweepInFlight;
    _bounceSweepInFlight = (async () => {
        const { addresses, scanned, reason } = await sweepBounces();
        let flagged = 0;
        for (const email of addresses) {
            const r = await pipelineMarkBounced('inproc-bounce', { email });
            try {
                const txt = r && r.result && r.result.content && r.result.content[0] && r.result.content[0].text;
                flagged += (JSON.parse(txt || '{}').marked || 0);
            } catch (_) {}
        }

        const summary = reason
            ? `bounce sweep skipped: ${reason}`
            : `bounce sweep: scanned ${scanned} daemon msg(s), ${addresses.length} bounced address(es), dead-flagged ${flagged} client(s)`;
        return { addresses, scanned, flagged, reason: reason || null, summary };
    })();
    try { return await _bounceSweepInFlight; }
    finally { _bounceSweepInFlight = null; }
}

// bounce_sweep -- ON-DEMAND, synchronous action (standing rule 2026-07-13, mirrors
// judge_affected's directly-callable pattern). The automatic path is cooldown-gated in
// the planner and silent to the user; "run BOUNCE_SWEEP" typed in chat has no meaning
// there -- the orchestrator would just call plan_tasks and report the generic "queue
// seeded" success WITHOUT knowing whether a sweep actually ran or what it found (a
// tool-honesty violation). This action runs the real sweep NOW and returns the real,
// quotable result -- no queue, no cooldown, no ambiguity about what happened.
async function pipelineBounceSweep(id, args) {
    const taskRow = await enqueueLIFO('BOUNCE_SWEEP', { targetType: 'none' });
    const settled = await awaitTask(taskRow.id, 60000);
    let out = null;
    try { out = JSON.parse((settled && settled.output) || 'null'); } catch (_) {}
    return createSuccessResponse(id, JSON.stringify(out || { status: settled ? settled.status : 'queued', taskId: taskRow.id }, null, 2));
}

async function pipelineCompleteTask(id, args) {
    const taskId = args.taskId || args.id;
    const status = args.status || 'done';
    if (!taskId) return createErrorResponse(id, -32602, 'complete_task requires taskId.');
    if (!['done', 'failed', 'cancelled'].includes(status)) {
        return createErrorResponse(id, -32602, `complete_task status must be done|failed|cancelled (got "${status}").`);
    }
    const row = await prisma.task.findUnique({ where: { id: taskId } });
    if (!row) return createErrorResponse(id, -32602, `Task not found: ${taskId}`);
    if (row.status === 'done' || row.status === 'failed' || row.status === 'cancelled') {
        return createErrorResponse(id, -32602, `Task ${taskId} already terminal (${row.status}).`);
    }
    const output = args.output != null ? JSON.stringify(args.output) : row.output;
    const error  = args.error != null ? String(args.error) : row.error;
    const updated = await prisma.task.update({
        where: { id: taskId },
        data: {
            status,
            output,
            error,
            finishedAt: new Date()
        }
    });
    notifyTaskSettled(updated.id);
    // Progress in the day's plan file (logs/planner_<date>.md): what each hunt and drill found.
    // (The plan-log line for EVENT_HUNT / MINE_REASON / DRILL_DOWN is written by the conductor
    // when the worker exits, with what the task cost: conductor.js logPlanResult.)
    // JUDGE NOW (2026-11-28): a vertical worker that filled a booking's missing fields
    // asks for a judge (needsJudge). Waiting for the next replan left it unjudged while
    // the queue stayed busy; the hot leed is the point of the drill, so judge at once.
    if (updated.status === 'done' && ['DRILL_DOWN', 'DRILL_CONTAINER', 'MINE_REASON', 'EVENT_HUNT'].includes(updated.type)) {
        try {
            const out = output ? safeJsonParse(output) : null;
            if (out && out.needsJudge) {
                const { clientIds, bookingIds } = extractAffectedIds(out);
                if (clientIds.length || bookingIds.length) {
                    await require('./db').createTaskRow('JUDGE_AFFECTED', {
                        sessionId: updated.sessionId || null, targetType: 'none',
                        input: { sourceTaskId: updated.id, clientIds, bookingIds }
                    });
                }
            }
        } catch (e) { logInfo(`complete_task immediate judge failed for ${updated.id}: ${e.message}`); }
    }
    // Dogged bounce email recovery: if a bounce DRILL_DOWN failed or ended without saving a valid
    // non-bounced email, immediately LIFO-queue the next angle (up to attempt 3), or deprecate.
    if (updated.type === 'DRILL_DOWN') {
        try { await advanceBounceDrill(updated); }
        catch (e) { logInfo(`complete_task bounce recovery failed for ${updated.id}: ${e.message}`); }
    }
    // Stamp the source worker Task as judged so pipelinePlanTasks does not
    // re-spawn JUDGE_AFFECTED for it on subsequent passes. Fires only after a
    // successful JUDGE_AFFECTED that carries input.sourceTaskId. Missing /
    // invalid source output is treated as {} so the marker still lands.
    if (updated.type === 'JUDGE_AFFECTED' && updated.status === 'done') {
        const inp = updated.input ? safeJsonParse(updated.input) : null;
        const srcId = inp && inp.sourceTaskId;
        if (srcId) {
            try {
                const srcRow = await prisma.task.findUnique({ where: { id: srcId } });
                if (srcRow) {
                    let srcOut = srcRow.output ? safeJsonParse(srcRow.output) : null;
                    if (!srcOut || typeof srcOut !== 'object') srcOut = {};
                    srcOut.judgedAt       = new Date().toISOString();
                    srcOut.judgedByTaskId = updated.id;
                    await prisma.task.update({
                        where: { id: srcId },
                        data:  { output: JSON.stringify(srcOut) }
                    });
                }
            } catch (e) {
                logInfo(`complete_task judged-stamp failed for task ${updated.id} -> source ${srcId}: ${e.message}`);
            }
        }
    }
    // Audit trail: log task completion into the linked Session's event log so
    // report_session / audit_session can reconstruct the run from Tasks, not
    // just legacy save events.
    if (updated.sessionId) {
        let outSummary = null;
        try { outSummary = output ? JSON.parse(output)?.summary || null : null; } catch (_) { outSummary = null; }
        try {
            await prisma.sessionEvent.create({
                data: {
                    sessionId: updated.sessionId,
                    action:    'task_completed',
                    payload:   JSON.stringify({
                        taskId:     updated.id,
                        type:       updated.type,
                        status:     updated.status,
                        targetType: updated.targetType,
                        targetId:   updated.targetId,
                        summary:    outSummary,
                        error:      updated.error || null
                    })
                }
            });
        } catch (e) {
            // Audit failures must not break the worker. Log and move on.
            logInfo(`complete_task audit log failed for task ${updated.id}: ${e.message}`);
        }
    }
    // RESPONSE DIET (2026-08-06): the old return echoed the FULL task packet --
    // including the worker's own just-submitted output -- straight back into the
    // worker's context (~35k tokens of self-echo across a 50-completion run).
    // The completer already knows what it submitted; it needs the ack only.
    return createSuccessResponse(id, JSON.stringify({
        completed: true,
        taskId:     updated.id,
        status:     updated.status,
        session_id: updated.sessionId || null
    }));
}

async function pipelineTasks(id, args) {
    const where = {};
    if (args.status)     where.status     = args.status;
    if (args.type)       where.type       = args.type;
    if (args.sessionId)  where.sessionId  = args.sessionId;
    if (args.targetType) where.targetType = args.targetType;
    if (args.targetId)   where.targetId   = args.targetId;
    // CONTEXT ECONOMY (2026-07-19): the old default (100 rows, full packets with
    // input/output blobs, pretty-printed) put a single 23k-token result into the
    // interactive orchestrator's context -- a third of its whole window. Default
    // to 20 slim rows, compact JSON; pass full:true for complete packets.
    const limit = Math.min(args.limit || 20, 500);
    const rows = await prisma.task.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        take: limit
    });
    const slim = t => ({ id: t.id, type: t.type, status: t.status, targetType: t.targetType, targetId: t.targetId, error: t.error || undefined });
    return createSuccessResponse(id, JSON.stringify({
        count: rows.length,
        tasks: rows.map(args.full === true ? taskRowToPacket : slim)
    }));
}

// ============================================================================
// RECYCLER -- extracted to recycler.js
// ============================================================================
// Stale Task/Factlet cleanup. pruneStaleFactlets is shared by startup + planner
// + the recycler action; imported by same names. See recycler.js.
const { pruneStaleFactlets, pipelineRecycler } = require('./recycler');

// ============================================================================
// SESSION LIFECYCLE -- extracted to sessionLog.js
// ============================================================================
// The accountability layer (events, summary, watchdog, start/report/audit).
// Imported by same names so call sites (save, source ops, judge, router, and
// the find.js factory wiring below) resolve unchanged. See sessionLog.js.
const { logSessionEvent, enforceSessionWatchdog, pipelineStartSession, pipelineReportSession } = require('./sessionLog');

// ============================================================================
// FIND TOOL HANDLER
// ============================================================================

// Read-only `find` tool handlers live in find.js. The five mcp_server-local
// helpers below are injected; everything else (prisma, response builders) the
// module pulls in itself. See find.js.
const { handleFind } = require('./find').createFindHandlers({
    lastRows: LAST_ROWS,
    logInfo,
    summarizeToolArgs,
    enforceSessionWatchdog,
    getFactletStaleDays,
    findLiveFactletsForClient,
});

// ============================================================================
// TRADES TOOL HANDLER (unchanged from v1)
// ============================================================================

const TRADES_URL = 'https://jjz8op6uy4.execute-api.us-west-2.amazonaws.com/Leedz_Stage_1/getTrades';
const TRADES_CACHE_TTL_MS = 10 * 60 * 1000;
let tradesCache = null;
let tradesCacheAt = 0;

async function handleTrades(id, params) {
    const now = Date.now();
    if (tradesCache && (now - tradesCacheAt) < TRADES_CACHE_TTL_MS) {
        return createSuccessResponse(id, safeJson(tradesCache));
    }
    try {
        const res = await fetch(TRADES_URL);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const trades = Array.isArray(raw)
            ? raw.map(t => t.sk).filter(Boolean).sort()
            : [];
        tradesCache = trades;
        tradesCacheAt = now;
        return createSuccessResponse(id, safeJson(trades));
    } catch (error) {
        logError(`getTrades fetch error: ${error.message}`);
        if (tradesCache) {
            logWarn('Serving stale trades cache due to fetch failure');
            return createSuccessResponse(id, safeJson(tradesCache));
        }
        return createErrorResponse(id, -32603, `getTrades failed and no cache available: ${error.message}`);
    }
}

// ============================================================================
// TOOL CALL ROUTER (3 tools)
// ============================================================================

async function handleToolCall(id, params) {
    try {
        logInfo(`tool call name=${params.name || '[missing]'} args=${JSON.stringify(summarizeToolArgs(params.arguments || {}))}`);
        switch (params.name) {
            case 'pipeline': return await handlePipeline(id, params);
            case 'find':     return await handleFind(id, params);
            case 'trades':   return await handleTrades(id, params);
            default:
                return createErrorResponse(id, -32601, `Unknown tool: ${params.name}`);
        }
    } catch (error) {
        logError(`Tool call error (${params.name}): ${error.message}`);
        return createErrorResponse(id, -32603, `Error: ${error.message}`);
    }
}

// ============================================================================
// REQUEST PROCESSING
// ============================================================================

function handlePromptsList(id) {
    logInfo('Handling prompts/list request');
    return { jsonrpc: '2.0', id: id, result: { prompts: [] } };
}

function handleResourcesList(id) {
    logInfo('Handling resources/list request');
    return { jsonrpc: '2.0', id: id, result: { resources: [] } };
}

async function processJsonRpcRequest(request, scope) {
    const { id, method, params } = request;

    switch (method) {
        case 'initialize':
            return handleInitialize(id);
        case 'tools/list':
            return handleToolsList(id, scope);
        case 'tools/call':
            // A worker (connected with ?scope=<taskType>) never owns the user's row numbers.
            return await handleToolCall(id, scope ? { ...params, _worker: scope } : params);
        case 'prompts/list':
            return handlePromptsList(id);
        case 'resources/list':
            return handleResourcesList(id);
        case 'notifications/initialized':
            return null;
        default:
            // ALL notifications/* are fire-and-forget per the MCP spec: no response,
            // no warning. notifications/cancelled arrives every time a worker abandons
            // an in-flight request (its own LLM timed out, or the conductor killed it)
            // and was spamming the log as "Unknown method" -- pure noise to the user.
            if (typeof method === 'string' && method.startsWith('notifications/')) return null;
            logWarn(`Unknown method: ${method}`);
            return createErrorResponse(id, -32601, 'Method not found');
    }
}

// ============================================================================
// SERVER LIFECYCLE
// ============================================================================

// ============================================================================
// STARTUP MIGRATIONS
// ============================================================================
// Idempotent CREATE TABLE / CREATE INDEX statements run on every MCP boot.
// This handles deployments whose data/myproject.sqlite predates the Source
// table. blank.sqlite and template.sqlite should also be regenerated via
// `npx prisma db push --force-reset` against an absolute file: path on the
// next build cycle, but the safety net below means a stale DB still works.
// ============================================================================

async function ensureTaskTable() {
    try {
        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS Task (
                id          TEXT PRIMARY KEY,
                type        TEXT NOT NULL,
                status      TEXT NOT NULL DEFAULT 'ready',
                sessionId   TEXT,
                targetType  TEXT,
                targetId    TEXT,
                input       TEXT,
                output      TEXT,
                error       TEXT,
                claimedAt   DATETIME,
                claimedBy   TEXT,
                createdAt   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updatedAt   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                finishedAt  DATETIME
            )
        `);
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS Task_status_idx ON Task(status)`);
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS Task_type_idx ON Task(type)`);
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS Task_sessionId_idx ON Task(sessionId)`);
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS Task_target_idx ON Task(targetType, targetId)`);
        logInfo('Task table verified (CREATE IF NOT EXISTS).');
    } catch (err) {
        logError(`ensureTaskTable failed: ${err.message}`);
    }
}

async function startMcpServer() {
    console.error(`[MCP] Starting Pre-Crime MCP server (3 tools)...`);
    console.error(`[MCP] Database: ${dbPath}`);

    logInfo('Starting Pre-Crime MCP server (3 tools)...');
    logInfo(`Database: ${dbPath}`);

    // Run startup migrations before accepting any requests.
    await ensureTaskTable().catch(e => logError(`Startup migration error: ${e.message}`));
    await cleanupOpenTasksOnStartup().catch(e => logError(`Startup recycler error: ${e.message}`));
    await pruneStaleFactlets()
        .then(r => { if (r.deleted) logInfo(`Startup recycler deleted ${r.deleted} stale factlet(s) (older than ${r.cutoffIso}).`); })
        .catch(e => logError(`Startup factlet prune error: ${e.message}`));
    // Load the markdown source files into the in-memory index (single source of truth).
    try {
        const sc = sourceStore.load();
        logInfo(`SourceStore loaded ${sc.total} source(s) from markdown across ${Object.keys(sc.byChannel).length} channel(s).`);
    } catch (e) {
        logError(`SourceStore load error: ${e.message}`);
    }
    // Detect a scoring-lens change (VALUE_PROP / classification / judge / config edit)
    // and, if found, arm a one-time auto re-judge of eligible bookings. No user prompt.
    try { initScoringFingerprint(); }
    catch (e) { logError(`scoring fingerprint init error: ${e.message}`); }

    const PORT = Number(process.env.PRECRIME_PORT) || (PRECRIME_CONFIG.workers && PRECRIME_CONFIG.workers.port) || 5179;   // env override: a test server beside a live one
    const HOST = '127.0.0.1';

    // HTTP Streamable MCP transport. Each POST carries one JSON-RPC request;
    // the response is the JSON-RPC result. No SSE -- all tool calls are sync.
    // Workers connect via type:streamable_http url:http://127.0.0.1:5179/mcp.
    const server = http.createServer(async (req, res) => {
        // Preflight for any browser-based MCP clients.
        if (req.method === 'OPTIONS') {
            res.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id'
            });
            return res.end();
        }

        if (req.method === 'GET' && String(req.url || '').startsWith('/worker')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end('<!doctype html><html><head><title>PRECRIME Background Browser</title></head><body style="font-family:system-ui,sans-serif;color:#555;padding:24px;margin:0;background:#fafafa"><p style="margin:0;font-size:13px">PRECRIME background browser — keep minimized.</p></body></html>');
        }

        if (req.method !== 'POST') {
            res.writeHead(405);
            return res.end('Method Not Allowed');
        }

        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            try {
                const request = JSON.parse(body);
                // Per-worker tool scoping: the conductor appends ?scope=<taskType> to a
                // worker's MCP URL; tools/list uses it to advertise a pruned pipeline schema.
                let scope = null;
                try { scope = new URL(req.url, 'http://localhost').searchParams.get('scope'); } catch (_) {}
                // ?task=<id> (2026-11-28): the conductor puts the worker's own task id on its
                // connection URL. Workers (qwen) called save+completeTask / complete_task WITHOUT
                // a taskId, so the task orphaned and the hunt re-ran. Fill it in when omitted.
                let urlTask = null;
                try { urlTask = new URL(req.url, 'http://localhost').searchParams.get('task'); } catch (_) {}
                if (urlTask && request && request.method === 'tools/call' && request.params
                    && request.params.arguments && typeof request.params.arguments === 'object') {
                    const a = request.params.arguments;
                    if (a.action === 'complete_task' && !a.taskId && !a.id) a.taskId = urlTask;
                    if (a.action === 'list_row') a.taskId = urlTask;   // a list worker writes only for its own task
                    if (a.completeTask && typeof a.completeTask === 'object' && !a.completeTask.taskId) a.completeTask.taskId = urlTask;
                }
                // SEARCH CAP PER HUNT (2026-12-10): every web search and page read a worker makes
                // is counted against its task; past the type's maxSearches the server refuses and
                // tells it to save what it found and complete. The cap is the spend governor.
                let capped = null;
                if (urlTask && scope && request && request.method === 'tools/call' && request.params
                    && request.params.name === 'pipeline' && request.params.arguments
                    && ['web_search', 'browse'].includes(request.params.arguments.action)) {
                    const cap = (require('./workerManifest').WORKER_MANIFEST[scope] || {}).maxSearches;
                    const n = require('./spend').countSearch(urlTask);
                    if (cap && n > cap) capped = createSuccessResponse(request.id, JSON.stringify({ results: [], skipped:
                        `SEARCH CAP: this task has used its ${cap} searches and page reads. Stop searching. Save what you found and complete the task now; a hunt that found nothing completes with what it tried.` }));
                }
                const isCall = urlTask && request && request.method === 'tools/call' && request.params;
                const callArgs = isCall && request.params.arguments && typeof request.params.arguments === 'object' ? request.params.arguments : null;
                let emailGateRes = null;
                if (isCall && scope && EMAIL_GATE && scope !== 'SCRAPE_SOURCE' && request.params.name === 'pipeline'
                    && callArgs && callArgs.action === 'save') {
                    emailGateRes = await gateSavedEmail(urlTask, callArgs);
                }
                const shortCircuitEmail = emailGateRes && emailGateRes.errorOnly
                    ? createSuccessResponse(request.id, JSON.stringify({ saved: false, error: emailGateRes.errorOnly }))
                    : null;
                const response = capped || shortCircuitEmail || await processJsonRpcRequest(request, scope);
                if (isCall && response) {
                    const spendMod = require('./spend');
                    spendMod.noteSeen(urlTask, JSON.stringify(response), spendMod.emailsIn(JSON.stringify(callArgs || {})));
                }
                if (emailGateRes && emailGateRes.warning && response && response.result && Array.isArray(response.result.content)) {
                    response.result.content.push({ type: 'text', text: emailGateRes.warning });
                }

                // Echo or issue Mcp-Session-Id per Streamable HTTP spec.
                const sessionId = req.headers['mcp-session-id'] ||
                    (request.method === 'initialize' ? crypto.randomUUID() : null);
                const headers = { 'Content-Type': 'application/json' };
                if (sessionId) headers['Mcp-Session-Id'] = sessionId;

                if (response) {
                    res.writeHead(200, headers);
                    res.end(safeJson(response));
                } else {
                    // Notification (no response body required).
                    res.writeHead(202, headers);
                    res.end();
                }
            } catch (e) {
                logError(`HTTP handler error: ${e.message}`);
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    error: { code: -32700, message: `Parse error: ${e.message}` },
                    id: null
                }));
            }
        });
    });

    server.listen(PORT, HOST, () => {
        console.error(`[MCP] Listening on http://${HOST}:${PORT}/mcp`);
        logInfo(`HTTP transport ready on :${PORT}`);
        // Start the conductor after the port is bound so workers can connect immediately.
        // Inject conductorReplan (self-feed planner) + runInProcessTask (execute
        // JUDGE_AFFECTED / SHOW_HOT_LEEDZ in-process — the hot-leedz path).
        // The pipeline owns the :12306 bridge in every mode; the conductor's browser
        // gate (conductor.js) serializes fb/ig chrome workers to one at a time.
        startConductor(PRECRIME_CONFIG, {
            replan: conductorReplan,
            runInProcess: runInProcessTask,
            bounceSweep: process.env.PRECRIME_SKIP_BOOT_BOUNCE === '1' ? null : runBounceSweepOnce
        });
    });

    // Release the Chrome bridge before exiting (2026-11-18): it allows one connection and
    // never expires a dead one, so exiting mid-fetch left it stuck and broke the next
    // launch. SIGHUP is what Windows sends when the console window is closed.
    const shutdown = async () => {
        logInfo('Shutting down MCP server...');
        try { await require('./chromeBridge').releaseBridge(); } catch (_) {}
        prisma.$disconnect();
        server.close();
        process.exit(0);
    };
    for (const sig of ['SIGINT', 'SIGHUP', 'SIGTERM']) process.on(sig, shutdown);
}

startMcpServer().catch(err => {
    console.error(`[MCP] FATAL startup error: ${err.message}`);
    process.exit(1);
});
