# PRECRIME — Project, Ontology & Architecture

*Updated 2026-12-18 and verified against live code (`TDS/precrime` / `PRECRIME`). Where this file and the code disagree, the code wins — fix this file.*

---

## 1. Philosophy & North Star

PRECRIME is an autonomous predictive lead-generation and outreach engine. All business truth (seller identity, trade, buyers, pricing, service area, **TARGET DATES**, voice samples, and signature) lives in `DOCS/VALUE_PROP.md`. `precrime_config.json` holds only runtime settings (API keys, models, DB path, pacing, mode). No occasion lists, seasons, or cities are hardcoded in code.

**The hair-on-fire doctrine.** Cold outreach without a demand signal sells buckets to people whose hair isn't on fire. PRECRIME predicts or detects combustion and arrives with `VALUE_PROP.md` as the bucket.

**Water in a glass, one rim:**
- Every `Client` starts as an empty glass. Every real piece of external evidence is a `Factlet` attached to their dossier.
- **Predictions may fill timing and likelihood, never facts.** A venue, date, or email is scraped/verified or stays blank.
- **Outreach happens before the rim.** Emailing a decision-maker while the glass is half full beats competition and fills in the unscrapable blanks.
- **At the rim, a full-schema lead is also marketplace-shareable** (`share_booking` via Leedz `addLeed`).
- **After outreach or a share: done.** No reply tracking or CRM deal-stage loop; the client row persists because past buyers are the best source of future bookings.

**The north star: HOT LEEDZ.** A hot lead is a decision-maker with a contactable email, a dated event inside **TARGET DATES**, and an explicit or rationally inferred demand signal from `VALUE_PROP.md`.

**Mine first, discover second.** Past paying clients from Square/Gmail/Calendar history come before cold web hunts.

**Agentic judgment, procedural choke points.** LLMs decide relevance, brainstorm moves, hunt pages, and write emails. Code enforces every hard invariant: deduplication, service area, `TARGET DATES`, banned terms, competitors, self-exclusion, seen-email verification, Gmail draft-only, and configurable per-cycle recontact limits (`recontactAfterDays: 45`).

**Portable, no vendor lock-in.** Any CLI orchestrator (Goose today) and any OpenRouter model. Never bind to a single vendor SDK.

**Hard bans:** Never suggest Thumbtack, GigSalad, The Bash, or Bark. Drafting is user-triggered only (never auto-planned). Never pin task budgets to 0. Zero Tavily or paid search APIs.

---

## 2. Clean Ontology

### Entities (`WKG/SCHEMA/schema.prisma`)
- **Client** — A buyer (person or organization), never a directory, calendar, or competitor seller. Holds `name` (person), `company` (org), `email`, `phone`, `dossier` (append-only evidence log), `clientClass` (`host` or `booker`), `draftStatus`, and `sentAt`.
  - **Email-first dedup (`saveClient.js`):** Matching by normalized email precedes name/company lookup, preventing duplicate client rows.
  - **Contact salutation (`classification.js`):** Shared `firstNameFromEmail()` and `isDeptEmailAddress()` infer clear first names from personal addresses (`Beatriz.Barnett@` -> `Beatriz`, `ingrid@` -> `Ingrid`) and allow verified department inboxes (`events@`, `activities@`, `director@`), while opaque personal handles (`nnguyen@`) stay flagged `client_name_not_person` for `DRILL_DOWN`.
- **Booking** — A dated event attached to a `Client` (`title`, `startDate`, `startTime`, `location`, `zip`, `sourceUrl`, `notes`, `status`, `shared*`).
  - **Same-day consolidation & blank guard (`saveClient.js`):** Saving a second event for the same client on the same `YYYY-MM-DD` merges into the existing booking instead of spawning duplicates. New bookings with neither `title` nor `startDate` are skipped.
  - **Dismiss vs. ignore (`judge.js`):** Dismissing a booking (`sharedTo: 'dismissed'`) vetoes duplicate copies of *that* dismissed event title (e.g. `"LA Auto Show"`), never the vendor/domain for unrelated future events. Use `"ignore <name>"` (`BLACKLIST.md`) to permanently blacklist an entire org.
  - `status='booked'` is historical paid gig archive — never demoted or swept.
- **Factlet** — Pure external harvested evidence ("water") with source URL and date. Planner moves are NOT stored in `Factlet`; `Factlet` is evidence only. `APPLY_FACTLET` attaches a factlet only when `namesClient` verifies the text actually names the client (company, full name, website host, or non-freemail domain).
- **Task** — One unit of work (`type`, `targetId`, `input`, `status`, `output`, `error`) in the conductor queue.

### States & Unified `HOT LEEDZ` List
Booking states follow one lifecycle (no numeric grades):
- `cold` — New, outside `TARGET DATES`, dismissed, or already acted on.
- `brewing` — Valid in-window event being enriched/drilled.
- `hot` — Promoted by `judgeLeedMajority` (`factlets.js` + `DOCS/PROMPTS.json`: 2 parallel temp-0 calls, 3rd tie-breaker). In outreach mode, `startTime` and 5-digit `zip` are not hard blockers; `share_booking` (`mode === 'marketplace'`) enforces the strict full `addLeed` contract (`tn ti lc zp st em dt`).
- `contacted` / `booked` — Terminal for the current cycle.

Interactive `status` presents **ONE** deduplicated, heat-ranked **`HOT LEEDZ`** list (1 row per client/email, filtered through `buildActedVetoSets()` so already-contacted addresses/orgs never reappear):
- **`[HOT]`** on top — full-schema judged leads (real event, date, location, contactable email, LLM-verified demand signal).
- **`[READY]`** directly underneath — contactable in-window leads ready for outreach before every schema slot is filled.
- A summary footer notes any leads still waiting on a missing person name (`DRILL_DOWN`).

### Deployment Modes (`precrime_config.json` -> `mode`)
- **`event_based` (default):** Client + dated future `Booking` inside `TARGET DATES`.
- **`account_based`:** For non-event B2B / discovery-call pipelines (no `Booking` required). `classifyClientAccountBased` evaluates each `Client` on contactable email + `dossier` depth, queues client-only `DRILL_DOWN` (`missing: ['client_email', 'dossier']`), and lists contactable clients directly in `HOT LEEDZ`.

---

## 3. Architecture

### Two Trees & Shared Database
| Path | Role |
|---|---|
| `C:\Users\Scott\Desktop\WKG\PRECRIME` | Source of truth (git `master`). `templates/` holds deployable docs, skills, and launchers. |
| `C:\Users\Scott\Desktop\WKG\TDS\precrime` | Live deployment built via `deploy.js`. Not a git repo. |
| `C:\Users\Scott\Desktop\WKG\SCHEMA\data\leedz.sqlite` | Live SQLite DB (WAL), shared with the INVOICER Chrome extension via `WKG/SCHEMA/leedz-db` (Prisma 5.22). |

- Edit in `TDS/precrime`, syntax-check and verify on isolated snapshots, mirror to `PRECRIME`, commit only on explicit user approval. Never commit or print `precrime_config.json`.
- Always set `DATABASE_URL` (handled by `goose.bat`); never run raw SQL writes on datetime columns; snapshot live SQLite before any direct DB write.

### Runtime Topology
```
goose.bat ──► restarts server/mcp/mcp_server.js (MCP streamable_http 127.0.0.1:5179/mcp)
          ──► launches Goose interactive chat (no web tools; delegates to precrime MCP)
mcp_server.js
  ├─ Tools: precrime__pipeline, precrime__find, precrime__trades
  ├─ DailyPlanner (server/mcp/DailyPlanner.js) — 1-call strategist -> direct Task queue
  ├─ Conductor (server/mcp/conductor.js) — FIFO/LIFO queue runner, wakeConductor/awaitTask,
  │            in-process APPLETS + Goose subprocess workers, hung-worker tree-kill
  ├─ Judge (classification.js procedural gates + factlets.js judgeLeedMajority)
  └─ Gates (saveClient.js, urlLedger.js, spend.js seen-email check, BLACKLIST.md)
Web layer: tools/web_mcp.py (extension `web`) -> :5179 -> Chrome bridge :12306 (zero Tavily)
Gmail token: INVOICER mcp_gmail.js --standalone on :7000 (per-account OAuth token, draft-only)
```

### Daily Strategist (`DailyPlanner.js`)
Replaces the retired `ReasonGenerator` + `ReasonPlanner` pair with an **uncapped, continuous wave planner** designed for unattended runs on budget OpenRouter models without frontier babysitting:
1. **No move-count cap (`REASON_PROMPT.json`):** The planner is never forced into an arbitrary fixed quota or truncated by `movesPerDay` — it emits **every** genuinely strong, distinct move warranted by `VALUE_PROP.md`, calendar/TARGET DATES, multi-year seasonal gig history (`lastYearBook`), and recent hunt outcomes (more during peak holiday windows, fewer on quiet weeks).
2. **Tiered continuous waves:**
   - **First plan of the day (or explicit `"replan"`):** Runs once on `llm.models.reason` (`anthropic/claude-opus-5.5`, 14k max tokens). `"replan"` uses `user-replan`, immediately arming the conductor and starting the new wave.
   - **Mid-wave restart / open drills:** Adopts any open `PlanMove` tasks or open vertical `DRILL_DOWN`s from today without re-calling the planner.
   - **Wave complete -> auto-continue:** Once every move in the wave and all its vertical `DRILL_DOWN`s finish, `DailyPlanner` automatically plans the next continuous wave on `llm.models.hunter` (`anthropic/claude-haiku-5.5`, reading recent results to avoid dry holes) and keeps running until you say `pause` / `quit` (or hit an explicit `targetHot > 0`).
3. Writes `logs/planner_<M>-<D>-<YYYY>.md` (season, brainstorm, calendar, strategy, moves, and live spend/result log).
4. Enqueues tasks directly:
   - `REBOOK` (`enqueueLIFO`) — scans past paid gigs ($100+) whose anniversary falls inside `TARGET DATES` and haven't been emailed this cycle.
   - `EVENT_HUNT` (`web` moves), `LAST_30_DAYS` (`fire` moves), `MINE_REASON` (`seasonal`/`trajectory`/`referral` moves) (`enqueueFIFO`, full move context in `task.input`).
5. Legacy passive scraping stages (`FIND_CLIENT_SOURCES`, `ENRICH_CLIENT`, `SCRAPE_SOURCE`, `DISCOVER_SOURCES`) and `DRILL_CONTAINER` are disabled by default (`tasks.enableLegacyScrapeFallback: false`).

### Queue Primitives & Vertical-Over-Horizontal Execution
- **`enqueueFIFO` / `enqueueLIFO` (`db.js`):** Urgent tasks (`REBOOK`, vertical `DRILL_DOWN`) push to the head of the queue (`_priority: "lifo"`) and immediately call `wakeConductor()`.
- **Vertical freeze (`db.js` `conductorGetReadyTasks`):** Whenever any LIFO `DRILL_DOWN` is `ready` or `claimed`, horizontal hunts (`EVENT_HUNT`, `MINE_REASON`, etc.) pause until the vertical drill finishes filling the promising lead's missing schema fields (newer LIFO drills can still stack on top).
- **Auto-LIFO reflex (`saveClient.js`):** Saving a real in-window future booking (`sourceUrl` present, passes `VALUE_PROP` gates) with missing schema automatically pushes a LIFO `DRILL_DOWN`. Workers (`EVENT_HUNT`, `MINE_REASON`, `DRILL_DOWN`, `SCRAPE_SOURCE`) can also explicitly enqueue `DRILL_DOWN` via `pipeline enqueue`.
- **Bounded retries:** Each missing field gets up to 3 completed `DRILL_DOWN` attempts from distinct angles (`attempt` + `earlierAttempts` passed in `task.input`); bare email-less clients with zero future bookings are not auto-drilled in `event_based` mode.

### Uniform Applet & Worker Model (`workerManifest.js`)
`server/mcp/workerManifest.js` is the single source of truth for worker capabilities, extensions, actions, turn/search caps, and model keys:
- **In-process Node `APPLETS` (`mcp_server.js`):** `REBOOK` (`RebookWorker.js`), `DRAFT_OUTREACH` (`DraftOutreachWorker.js`), `JUDGE_AFFECTED`, `APPLY_FACTLET`, `BOUNCE_SWEEP`, `LAST_30_DAYS`, `SHOW_HOT_LEEDZ`, `FIND_CLIENT_SOURCES`, `ENRICH_CLIENT`. Zero subprocess startup overhead.
- **Multi-turn Goose subprocesses:**
  - `EVENT_HUNT` (`skills/event-hunt.md`, `model: hunter`, `maxTurns: 30`, `maxSearches: 16`) — searches open web + logged-in Chrome for dated in-window events, prioritizing contactable org/venue/calendar pages over anonymous consumer flyers, saving as it goes (target 4–6 real events per move).
  - `DRILL_DOWN` (`skills/drill-down.md`, `model: hunter`, `maxTurns: 20`, `maxSearches: 10`) — fills missing contact name, direct email, venue, or dossier.
  - `MINE_REASON` (`skills/mine-reason.md`, no web tools, `maxTurns: 20`) — mines existing client history for repeat buyers.
  - `LIST_RESEARCH` (`skills/list-research.md`, `model: research`, `maxTurns: 60`, `maxSearches: 35`) — interactive special-project list builder (`pipeline research_list`): splits the service area into city/neighborhood tasks (plus `PAST CLIENTS` first), runs 1 worker at a time in the background, streams deduplicated rows directly to the target `.md` file via `pipeline list_row`, and saves each find as a `Client`. Survives restarts.

### Chrome Bridge & Web Hygiene (`chromeBridge.js`, `urlLedger.js`, `spend.js`)
- All `web_search` (DuckDuckGo HTML) and `read_page` / `browse` calls go through `tools/web_mcp.py` -> `:5179` -> Chrome bridge `:12306` on one serialized queue with per-domain pacing (`browsePacingMs: 30000`, ±30% jitter) and a 45-minute bot-block cooldown.
- Chrome fetches reuse **one persistent minimized anchor window** (`http://localhost:5179/worker?precrime_worker=1`, served locally by `mcp_server.js` — `localhost`, not `127.0.0.1`, to satisfy `mcp-chrome` match patterns) positioned in the upper-right corner (`420x300`, `SW_SHOWMINNOACTIVE`), opening and closing background tabs inside it without stealing focus, and auto-closing the anchor window on shutdown.
- `urlLedger.js` blocks banned/competitor/out-of-area/already-read URLs before fetch.
- **Seen-email gate (`spend.js`):** Goose workers may only save email addresses that actually appeared in search results, read pages, DB records, or task input — hallucinated addresses are stripped.

---

## 4. Interactive CRM & Outreach Drafting

- **Compact `status` & row resolution:** `status` prints live state (`WORKING` with active worker names/elapsed times, or `IDLE` once today's plan is done), `DONE TODAY` (moves, drills, events, emails, spend), `LEFT TO DO` (excluding 0-token housekeeping ticks), `HOT LEEDZ` (server-numbered `LAST_ROWS.ids`), and a 1-line `DB` footer. Worker sessions connect with `?scope=<taskType>` so background work never scrambles user row numbers.
- **Drafting:**
  - `"draft outreach for all ready leedz"` -> `pipeline enqueue type=DRAFT_OUTREACH allReady=true` (pulls directly from live actionable `HOT LEEDZ`).
  - `"draft rows 1-5"` or `"draft outreach for <bookingId>"` -> synchronous `DraftOutreachWorker.js`.
  - `"draft rebookings"` -> `REBOOK` applet drafts due past-client anniversaries in batches.
- **Email construction (`DraftOutreachWorker.js` + `DRAFT_PROMPT.json`):**
  - Code builds the salutation (saved person name, inferred `firstNameFromEmail()`, or `"Hello,"` for verified department inboxes) and appends `VALUE_PROP.md` `### Signature`.
  - Model writes a 40–90 word tailored body and subject using real history/event facts and `VALUE_PROP.md` voice samples (never fixed copy-paste templates).
  - Code fact-checks names, years, forbidden phrases, word count, and hidden Unicode, and **hard-blocks any `BLOCKED:` / `SKIP:` / `REFUSED:` model output** from ever entering Gmail Drafts or marking a client contacted.
- **Contact hygiene:**
  - **One email per cycle (`followUp.recontactAfterDays: 45`):** Before drafting, checks client `sentAt`, sibling rows with the same email, and Gmail Sent across every connected account on `:7000` (syncing hand-sent emails back into `sentAt`). Pass `force: true` in interactive mode to override immediately on demand.
  - **Gmail draft-only:** Writes only to the `VALUE_PROP.md` `Email:` account (`GET /token?account=<email>`). Never sends unless `PRECRIME_GMAIL_ALLOW_SEND=1` (unset in all launchers).
  - **Bounce sweep (`bounceSweep.js` + `pipelineMarkBounced`):** Reads all connected mailboxes on `:7000` (catching standard DSN bounces and plain-text `"has been blocked"` notices), clears `email`, resets `draftStatus: 'brewing'` and `sentAt: null`, logs the bounce to `dossier`, and queues a `DRILL_DOWN` for a replacement contact.
  - **Ignore / Dismiss:** `"ignore <name>"` appends to `DOCS/BLACKLIST.md` and cools all matching bookings; `"skip <bookingId>"` dismisses one booking.

---

## 5. Current Models & Spend Control (`precrime_config.json`)

| Role | Model | Purpose |
|---|---|---|
| `model` (chat) | `anthropic/claude-haiku-5.5` | Interactive Goose session |
| `reason` | `anthropic/claude-opus-5.5` | `DailyPlanner` first plan of the day / explicit `replan` |
| `hunter` | `anthropic/claude-haiku-5.5` | `EVENT_HUNT`, `DRILL_DOWN`, and continuous follow-up waves |
| `research` | `anthropic/claude-haiku-5.5` | `LIST_RESEARCH` background list workers |
| `draft` | `anthropic/claude-haiku-5.5` | `DraftOutreachWorker` (high reasoning effort) |
| `judge`, `gate`, `apply`, `last30days` | `deepseek/deepseek-v4.1-flash` | High-volume classification, factlet matching, fire scans |
| `worker` | `qwen/qwen3.7-flash` | Default fallback for other spawned workers |

- `workers.maxWorkers: 2` (1 at a time for `LIST_RESEARCH` due to Chrome queue pacing).
- `spend.js` logs search counts, Goose session tokens, and OpenRouter `$` cost into `logs/planner_<date>.md` after every finished worker.
- Reasoning effort is configured per role in `server/mcp/factlets.js` (`REASONING_EFFORT`) so `max_tokens` headroom stays coupled to hidden reasoning tokens.

---

## 6. Files Read Directly by Code (Never Move or Rename)

- `DOCS/VALUE_PROP.md` — Seller identity, `TARGET DATES`, service area, buyer roles, audience segments, competitor trades, `Sample Email`, `Event Email`, `Signature`, forbidden phrases (re-read at startup).
- `DOCS/SCORING.json` — Generic email prefixes, scoring/gate lists.
- `DOCS/PROMPTS.json` — Judge, gate, apply, and enrichment prompts.
- `DOCS/PEER_SOURCES.json` — Peer source rules.
- `DOCS/BLACKLIST.md` — Live-watched ignored entities (deployment data; preserve on rebuild).
- `server/mcp/workers/*_PROMPT.json` and `server/mcp/reasons/REASON_PROMPT.json` — Externalized LLM prompts loaded via `promptLoader.fillPrompt` (never inline prompts in `.js` files).
