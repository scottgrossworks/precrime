// ============================================================================
// workerManifest.js -- THE single source of worker capability (2026-08-06).
// One entry per spawnable task type: which skill file runs it, which goose
// extensions its recipe ships, which pipeline actions its pruned tool schema
// advertises, and which precrime tools it sees at all.
//
// This truth previously lived in FOUR unlinked places -- db.js WORKER_SKILL_MAP,
// conductor.js recipeExtLines, toolDefs.js SCOPE_ACTIONS/SCOPE_TOOLS, and the
// skill prose -- and drifted: ENRICH workers shipped a tavily schema their skill
// explicitly forbids using (re-billed every turn of up to 50 sessions), and the
// fb/ig harvesters were instructed to read shared rule files with no extension
// capable of opening a file. db.js, conductor.js, and toolDefs.js now all DERIVE
// their structures from this one table; edit capability HERE and nowhere else.
//
// skill:null = in-process type kept only so its (dead) tool scope stays defined.
// ============================================================================
'use strict';

const SAVE_COMPLETE = ['save', 'complete_task'];

const WORKER_MANIFEST = {
    SCRAPE_SOURCE: {
        skill: 'url-loop.md',
        extensions: ['developer', 'web', 'rss'],
        actions: ['save', 'complete_task', 'mark_source', 'add_sources', 'signal', 'browse', 'enqueue'],
        tools: ['pipeline'],
        // fb/ig sources swap in a harvester skill + the chrome bridge. `developer`
        // ships too (drift fix 2026-08-06): the harvester skills INSTRUCT reading
        // shared/factlet-rules.md, booking-detect.md, classify-contact.md and
        // previously had no tool that could open a file -- the canonical shared
        // rules were silently unreachable.
        browser: {
            skills: { fb: 'fb-factlet-harvester/SKILL.md', ig: 'ig-factlet-harvester/SKILL.md' },
            // NO 'chrome' extension (2026-11-18). Raw chrome_navigate ACTIVATES the tab and
            // focuses the window, so every fb/ig scrape yanked the cursor out of whatever the
            // user was typing, and the single-client bridge made workers fight the server
            // for it ("Already connected" orphans). Workers now read pages through the
            // pipeline `browse` action: server-side, ONE background tab, paced, serialized.
            extensions: ['developer']
        }
    },
    DRILL_DOWN:          { skill: 'drill-down.md',          extensions: ['web'], actions: [...SAVE_COMPLETE, 'browse', 'enqueue'], tools: ['pipeline', 'find'], maxTurns: 28, maxSearches: 18, model: 'worker' },
    DRILL_CONTAINER:     { skill: 'drill-container.md',     extensions: ['web'], actions: SAVE_COMPLETE,                tools: ['pipeline', 'find'] },
    DISCOVER_SOURCES:    { skill: 'discover-sources.md',    extensions: ['web'], actions: ['get_config', 'complete_task', 'add_sources'], tools: ['pipeline', 'trades'] },
    // MINE_REASON (2026-08-08): the curiosity worker -- given one recontact
    // REASON, hunt backwards through the existing client/booking DB until the
    // affected clients are found. Deliberately a SPAWNED goose session (the
    // multi-turn query loop IS the work) and deliberately ships NO tavily
    // extension: it structurally cannot spend a web-search credit.
    MINE_REASON:         { skill: 'mine-reason.md',         extensions: [],         actions: [...SAVE_COMPLETE, 'enqueue'],      tools: ['pipeline', 'find'], maxTurns: 30, model: 'hunter' },
    // EVENT_HUNT (2026-12-09): the OUTWARD twin of MINE_REASON. Given one event move in
    // task.input, search the web and logged-in Chrome for REAL dated events inside TARGET DATES
    // and save each organizer + event. DRILL_DOWN then finds the contact; the judge makes it hot.
    // maxSearches counts searches + page reads combined (16 = ~6-8 searches + 8-10 page reads).
    EVENT_HUNT:          { skill: 'event-hunt.md',          extensions: ['web'], actions: [...SAVE_COMPLETE, 'browse', 'signal', 'enqueue'], tools: ['pipeline', 'find'], maxTurns: 30, maxSearches: 16, model: 'hunter' },
    // LIST_RESEARCH (2026-12-13): a list the user asked for in the chat. pipeline research_list
    // queues one task per area of the service area; the conductor runs them one after another
    // until every area is done. Each worker writes its finds to the user's file through list_row
    // (the server writes the file and saves the client). model: the llm.models key it runs on
    // (falls back to llm.models.worker).
    LIST_RESEARCH:       { skill: 'list-research.md',       extensions: ['web'], actions: ['list_row', 'complete_task'], tools: ['pipeline', 'find'], maxTurns: 60, maxSearches: 35, model: 'research' },
    // skill:null = IN-PROCESS (never spawns, never connects with ?scope=); the
    // entry is kept so the scope table stays total over historical task types.
    // FIND/ENRICH/DRAFT converted 2026-08-06 (workers/FindClientSourcesWorker.js,
    // EnrichClientWorker.js, DraftOutreachWorker.js): their skills were straight-
    // line procedures with at most one LLM decision -- a full goose session per
    // run was pure overhead. APPLY converted 2026-07-19.
    ENRICH_CLIENT:       { skill: null, extensions: [], actions: SAVE_COMPLETE,                         tools: ['pipeline', 'find'] },
    FIND_CLIENT_SOURCES: { skill: null, extensions: [], actions: SAVE_COMPLETE,                         tools: ['pipeline', 'find'] },
    DRAFT_OUTREACH:      { skill: null, extensions: [], actions: ['get_config', 'save', 'complete_task'], tools: ['pipeline', 'find'] },
    APPLY_FACTLET:       { skill: null, extensions: [], actions: SAVE_COMPLETE,                         tools: ['pipeline', 'find'] },
    REBOOK:              { skill: null, extensions: [], actions: SAVE_COMPLETE,                         tools: ['pipeline', 'find'] }
};

module.exports = { WORKER_MANIFEST };
