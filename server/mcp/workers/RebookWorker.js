// ============================================================================
// RebookWorker.js -- In-process REBOOK Applet in the unified conductor queue.
//
// Two modes via task.input.action:
//   - "scan"  (default, 100% procedural, 0 LLM calls): finds past paying clients
//             (booked >= $100) whose annual occasion falls inside VALUE_PROP
//             target dates and who have not been emailed this cycle.
//   - "draft" (invoked via enqueueLIFO when user says "draft rebookings"):
//             drafts up to `limit` (default 10) due rebookings into Gmail Drafts
//             using DraftOutreachWorker (1 LLM call per email for paragraph 1).
// ============================================================================
'use strict';

const { prisma } = require('../db');
const { VALUE_PROP } = require('../runtime');
const { rebookList, rebookInstructions } = require('../rebook');

async function run(task, deps = {}) {
    let inp = {};
    try { inp = typeof task.input === 'string' ? JSON.parse(task.input) : (task.input || {}); } catch (_) {}
    const action = inp.action || 'scan';
    const due = await rebookList(prisma, VALUE_PROP && VALUE_PROP.latestBookingDate);

    if (action === 'draft') {
        if (!due.length) {
            const reportText = 'REBOOK list is empty: every past client with an occasion ahead has been emailed this season.';
            return {
                status: 'done',
                summary: reportText,
                output: { action: 'draft', made: 0, total: 0, remaining: 0, reportText }
            };
        }
        const lim = Number(inp.limit) > 0 ? Math.min(15, Number(inp.limit)) : 10;
        const batch = due.slice(0, lim);
        const parts = [];
        for (const r of batch) {
            try {
                parts.push(await deps.draftOneBooking(r.bookingId, { ...inp, instructions: rebookInstructions(r) }));
            } catch (e) {
                parts.push(`NOT DRAFTED (${r.name}): ${e.message}`);
            }
        }
        const made = parts.filter(p => p.startsWith('DRAFTED') || p.startsWith('SAMPLE')).length;
        const left = Math.max(0, due.length - batch.length);
        const head = `${made} of ${batch.length} rebooking emails ${inp.preview ? 'sampled (nothing saved, nothing in Gmail)' : 'in Gmail Drafts'}${left ? ` (${left} more: say "draft rebookings" again)` : ''}.`;
        const reportText = head + '\n\n' + parts.join('\n\n==========\n\n');
        return {
            status: 'done',
            summary: head,
            output: {
                action: 'draft',
                made,
                total: batch.length,
                remaining: left,
                clientIds: batch.map(r => r.clientId).filter(Boolean),
                bookingIds: batch.map(r => r.bookingId).filter(Boolean),
                reportText
            }
        };
    }

    // Default: procedural scan (0 LLM tokens)
    const rows = due.map(r => ({
        bookingId: r.bookingId,
        clientId: r.clientId,
        name: r.name,
        company: r.company,
        email: r.email,
        title: r.title,
        lastDate: r.lastDate ? new Date(r.lastDate).toISOString().slice(0, 10) : null,
        nextDate: r.nextDate ? new Date(r.nextDate).toISOString().slice(0, 10) : null,
        paid: r.paid
    }));
    const summary = rows.length
        ? `REBOOK scan: ${rows.length} past paying client(s) due this season (${rows.slice(0, 4).map(r => r.name).join(', ')}${rows.length > 4 ? '...' : ''})`
        : 'REBOOK scan: 0 past paying clients due right now';
    return {
        status: 'done',
        summary,
        output: { action: 'scan', count: rows.length, due: rows }
    };
}

module.exports = { run };
