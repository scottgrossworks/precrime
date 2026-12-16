// ============================================================================
// planLog.js -- the session's PLAN OF ATTACK, in plain words, one file per day:
//   logs/planner_<M>-<D>-<YYYY>.md   (e.g. planner_12-9-2026.md)
// The reason generator writes what it decided to hunt and why; finished hunts append
// what they found. Append-only, so the file reads top to bottom as the day's story.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');

function logsDir() {
    return process.env.PRECRIME_LOG_DIR
        ? path.resolve(process.env.PRECRIME_LOG_DIR)
        : path.resolve(__dirname, '..', '..', 'logs');
}

function planFile(d = new Date()) {
    return path.join(logsDir(), `planner_${d.getMonth() + 1}-${d.getDate()}-${d.getFullYear()}.md`);
}

function hhmm(d = new Date()) {
    return d.toTimeString().slice(0, 5);
}

// Append text to today's plan file, creating it with a title the first time. Never throws:
// a log that cannot be written must not stop the run.
function appendPlan(text) {
    try {
        const dir = logsDir();
        fs.mkdirSync(dir, { recursive: true });
        const f = planFile();
        if (!fs.existsSync(f)) {
            const d = new Date();
            fs.writeFileSync(f, `# PRECRIME plan of attack, ${d.toDateString()}\n`, 'utf8');
        }
        fs.appendFileSync(f, `\n${String(text).trim()}\n`, 'utf8');
    } catch (_) { /* logging only */ }
}

module.exports = { appendPlan, planFile, hhmm };
