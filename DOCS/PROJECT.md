# PRECRIME — Project, Ontology, Architecture, Roadmap

*Rewritten 2026-11-22 from every doc that was in DOCS/ (originals in `DOCS/TMP/`). Verified
against the code at that date. Where this file and the code disagree, the code wins and
this file is wrong — fix it.*

---

## 1. What PRECRIME is for (philosophy)

Scott Gross is a live caricature artist in Los Angeles (product identity:
`DOCS/VALUE_PROP.md`). PRECRIME exists to put **his** sales emails in front of the right
people at the right moment, and to sell the leads he can't use on the Leedz marketplace
(theleedz.com).

**The hair-on-fire doctrine.** A woman's hair catches fire at her desk. Email her a bucket
of water at that moment and you make the sale. Five minutes early, a day late, or to the
coworker next to her: no sale. Cold outreach without a demand signal is selling buckets to
people whose hair is not on fire. PRECRIME's job is to predict combustion, or detect it the
moment it happens, and arrive with VALUE_PROP as the bucket.

**Water in a glass, one rim** (Scott, 2026-08-12; governs everything):
- Every client is a glass, created empty. Every relevant fact is weighted water, recorded
  as a Factlet and defensible in the dossier: a scraped date, a found location, a past gig,
  a generated reason ("Halloween is 6 weeks out; they threw a costume party in '24"), a
  predicted recurrence.
- **Predictions may fill timing and likelihood, never facts.** A location or contact is
  scraped, or it stays blank.
- **Outreach happens BEFORE the rim.** Outreach is the tool that fills the blanks you can't
  scrape: whether they want the service, whether they'll pay, the exact venue. The edge is
  timing: email the prom coordinator while the glass is half full and no competitor knows.
- **At the rim, the lead is a commodity.** Complete information means competition, so a
  full lead is SOLD on the Leedz marketplace (`share_booking`).
- **After outreach or a share: done.** No reply tracking, no outcome loop, no booking
  lifecycle. His other tools own the sale. The client row persists because past bookings
  are the best source of future bookings.

**The north star: HOT LEEDZ** (Scott, 2026-12-09). Nothing else matters. A hot leed is a
named decision-maker, a dated event inside the TARGET DATES, and a demand signal, either
**explicit** (someone asks for the service now) or **inferred** (facts stack into an argument
you can say out loud: who hires, the dated event, they hired this kind of entertainment
before, they credit their vendors, the theme fits). Never fabricated; PRECRIME's job is to
find the evidence that makes the prediction good enough to write a well-informed email.

**Mine first, discover second.** About 3,000 existing clients, from four years of Square
payments, Gmail and calendar history, are the most valuable asset. Reasons to re-contact
them come before scraping strangers. Web discovery is the fallback.

**Everything about the seller lives in `DOCS/VALUE_PROP.md`.** Trade, pricing, buyers,
service area, the **TARGET DATES** PRECRIME works on, the emails and the signature. To change
what PRECRIME hunts, edit VALUE_PROP. `precrime_config.json` holds only system settings
(API keys, models, worker limits). No occasion lists, seasons or dates in code.

**Agentic, but every rule that matters lives in code.** The LLM does judgment: is this
buyer real, does this factlet matter, write one paragraph. Control flow, gates and
anything that touches money, email or the DB are procedural. Every time a rule lived only
in skill prose it failed: banned terms, buyers-only, self-exclusion, competitor sellers,
the source admission gate, Gmail draft-only. Each one had to move into a server choke point.

**Portable, no vendor lock-in.** Any orchestrator binary (goose today; claude, hermes)
and any OpenRouter model. Never use `@anthropic-ai/sdk` or the Agent SDK. It is meant to run
on AWS/Linux eventually, and on cheap or free models.

**Hard bans (Scott):** never suggest Thumbtack, GigSalad, The Bash or Bark. Drafting is
user-triggered only, never auto-planned. Never pin a task budget to 0. No reply or outcome
tracking.

---

## 2. Ontology

**Client** — a person or organization who can hire him (a buyer). It has a dossier (text
that only grows), `clientNotes`, an email, a phone, `draftStatus` and `sentAt` (contacted =
done), `dossierScore` and `intelScore`, and `clientClass`:
- `host` throws the party;
- `booker` is an agency, planner or venue coordinator who hires for others (gets the roster pitch).

`name` is the PERSON and `company` the organization. A client saved under its org's name
(name == company, e.g. "Americana at Brand") has no person on file: classify flags
`client_name_not_person`, and DRILL_DOWN finds the person behind the email and saves the full
name (2026-11-30: DNesheiwat@ -> Doris Nesheiwat). The drafter writes "Dear <first>," only
from a saved person name; it never parses names out of email addresses. The status
OUTREACH-READY list holds such clients back ("+ N more waiting for the contact's first
name") until a drill saves the person.

A source is never a client. A convention, venue, directory or event calendar reveals
buyers; it does not buy. A competitor (anyone who SELLS event services) is refused at save,
but buyer roles win ties.

**Booking** — an event attached to a client: `title`, `startDate`, `startTime`,
`location`, `zip`, `status`, `shared`/`sharedTo`/`sharedAt`.
- Real bookings are scraped or imported events.
- Re-engagement rows (title `Re-engagement: <name> (tip|gig)`) are forward-dated
  placeholders minted from Square history so a past client has something to draft
  against. **Their date is fake. Never reason from it** (the 2026-11-22 Mardi-Gras-in-November bug).
- `(seed)` stubs are auto-minted placeholders.
- `status='booked'` = a paid gig (history). It is never demoted or swept.

**Factlet** — one piece of evidence ("water"), with source URL and date. A factlet past its
event date contributes nothing. `APPLY_FACTLET` matches factlets to clients and appends them
to dossiers. Reasons generated by `ReasonGenerator` are factlets with `source: reason:<kind>`.

**Task** — one unit of work (type, targetId, input, status, output, error). The Planner
creates tasks, the Conductor runs them.

**States** (`DOCS/TMP/CLASSIFICATION.md` is the long form). No numeric grades.
- `cold`: new, or already acted on. It can warm again later.
- `brewing`: being enriched, or not yet promotable.
- `hot`: ready to act on.
- `booked` and `contacted` are terminal: never re-promoted, re-enriched or re-presented.

Two actions, two bars, chosen at act time:
- **Outreach** needs only a real person and a real direct email. Demand is not required;
  the email is how you find it.
- **Marketplace share** needs the full addLeed contract (`tn ti lc zp st em dt`), a
  precise location, a future start date and time, and LLM-judged demand. addLeed itself
  enforces this at post time.

The LLM judges whether a lead is real and fits; code checks data completeness.

**HOT** is any one of:
- **A. Explicit demand:** the client asked for the service.
- **B. Predicted from research:** a client with a real email, an event with a location and a
  date, and a VALUE_PROP reason. Guest-facing programming a venue, mall or organization
  hosts for the public (Santa visits, tree lightings, festival days, open houses) counts as
  the reason by itself, and the host is the client. A booking that says it takes no outside
  vendors is never hot.
- **C. Predicted from DB history:** a past client whose history says the event recurs.

The promote gate is `judgeLeedMajority` (`factlets.js`), with rules in `DOCS/PROMPTS.json`
`judge.lines`. Two judge calls run in parallel; if they agree, that verdict stands, and if
not, a third call breaks the tie. Judge calls run at temperature 0. One call at temperature
0 still flipped about 1 verdict in 4 (provider routing), which is why the vote exists.

---

## 3. Architecture

### Two trees
| Tree | Role |
|---|---|
| `C:\Users\Scott\Desktop\WKG\PRECRIME` | Source of truth. Git repo `github.com/scottgrossworks/precrime`, master. `templates/` holds the deployable GOOSE.md, skills, launchers and docs, with `__PROJECT_ROOT__` / `{{TOKENS}}`. |
| `C:\Users\Scott\Desktop\WKG\TDS\precrime` | The live deployment Scott runs. Built by `deploy.js` from PRECRIME. Not a git repo. |
| `C:\Users\Scott\Desktop\WKG\TDS\TMP\` | Masters that `deploy.bat` restores from: VALUE_PROP.md, config, `data/sources/*.md`. Edit them too, or a redeploy reverts you. |

**Workflow:** edit in TDS, `node --check`, test the user's real flow end to end, mirror to
PRECRIME, then commit and push only when Scott says commit. `precrime_config.json` holds
real API keys: never commit it, never print it, never copy it into PRECRIME.

### Shared database
- SQLite at `C:\Users\Scott\Desktop\WKG\SCHEMA\data\leedz.sqlite` (WAL), shared with the INVOICER
  Chrome extension. Canonical schema: `WKG/SCHEMA/schema.prisma`. CRUD core: `WKG/SCHEMA/leedz-db`
  (Prisma 5.22).
- **After a schema change,** run `prisma generate` and copy `node_modules/.prisma/client` into
  `leedz-db/node_modules/.prisma/client`.
- **Running `node server/mcp/mcp_server.js` by hand opens the WRONG DB.** Set `DATABASE_URL`
  first; the launchers do this.
- **Never write datetimes through raw SQL,** or the column ends up holding both integers and
  text and every date query breaks.
- **Never script DB writes without Scott's explicit OK.** Snapshot to `logs/` first.

### Runtime pieces (TDS/precrime)
```
goose.bat ──► kills + restarts server/mcp/mcp_server.js (MCP, streamable_http 127.0.0.1:5179/mcp)
          ──► renders goose config from goose_config.template.yaml, launches goose (interactive chat)
mcp_server.js
  ├─ tools: precrime__pipeline (≈40 actions), precrime__find (clients|bookings|factlets), precrime__trades
  ├─ Planner  (plan_tasks: stage-gated; ReasonPlanner mine-first stage 1 … discovery audit stage 7)
  ├─ Conductor (conductor.js: claims ready Tasks, runs in-process workers or spawns goose workers,
  │             maxWorkers cap, hung kill at 5 min of silence / 15 min hard, tree-kill on Windows)
  ├─ Judge    (judge_affected → classification.js procedural gates + factlets.js judgeLeed LLM)
  └─ gates    (saveClient.js: banned terms, BLACKLIST.md, competitor, service-area zip prefixes,
               self-exclusion; sourceQueue.js add_sources admission gate)
INVOICER tray: mcp_gmail.js --standalone on :7000 (/token) — the Gmail OAuth token (≈1h life)
Chrome bridge: mcp-chrome on :12306 — logged-in Chrome for fb/ig/browse-first fetches
```

**Chrome (`chromeBridge.js`).** Every web search (DuckDuckGo HTML), `browse` and scrape goes
through one serialized queue with per-domain pacing and a 45-minute bot-block cooldown.
Each fetch opens its own background window, reads the page and closes the tab
(`chrome_close_tabs`), whether the fetch worked or failed. Before every open, `urlLedger.js`
refuses banned, competitor, seller-list or out-of-area pages and pages already read in the
ledger window.

**Token guards in the planner and server:**
- `web_search` refuses a query that names the seller's trade or a Competitor Trade (those
  pages are competitors).
- **Scrape circuit breaker:** a channel whose last 3 scrapes in 24h all failed on access
  (blocked, login wall, browser unavailable) is skipped for scraping.
- **Discovery audit** runs at most once per channel per day, and only after enough of the
  channel was actually scraped to call it barren.
- **DRILL_DOWN per-client cap:** when every missing field is the client's email, one
  client is drilled a limited number of times, not once per booking.
- A `signal` note that only says the page couldn't be read is refused.
- A worker that dies after printing its summary is salvaged as done.
- The free-model daily cap (`free-models-per-day`) HALTS the conductor instead of retrying
  each minute. The cap is account-wide: 1,000 requests a day across every `:free` model.
- Time spent dormant (after a goal is reached) does not count toward the run-time ceiling.

**Workers.** `server/mcp/workerManifest.js` is the single source of worker capability.
- **In-process, one LLM call or none:** ENRICH_CLIENT, FIND_CLIENT_SOURCES, APPLY_FACTLET,
  DRAFT_OUTREACH, LAST_30_DAYS (Python CLI; topics come from the plan's `fire` reasons, no
  fixed topic list), BOUNCE_SWEEP, JUDGE_AFFECTED, SquareSync.
- **Spawned goose agents:** SCRAPE_SOURCE (`skills/url-loop.md`), DRILL_DOWN, DRILL_CONTAINER,
  DISCOVER_SOURCES, MINE_REASON, EVENT_HUNT, plus the fb/ig harvesters (one at a time, they own Chrome).
- Spawned workers inherit env; `llm.models.worker` becomes `GOOSE_MODEL` for them.

**Sources** live in `data/sources/<channel>.md`. The server is the only writer, via
`add_sources`. A yield-aware cooldown fallows a source 2 days if it was fertile, 14 if barren.

### The daily plan of attack (2026-12-10)
**THE ETHOS (Scott, 2026-12-10): the brainstorming is the system's job.** Scott does not list
kinds of events, clients or places for the planner, and neither does code or the prompt. The
planner learns the business from VALUE_PROP, knows the calendar, observes the world (the
region's communities, industries, institutions, traditions, this season), learns from what
PRECRIME's own hunts found and missed, and invents the hosts itself, creatively and
specifically. The workers are dogged until they find client + booking = hot leed.
Business-specific granularity (which buyers, which kinds of events) belongs ONLY in
VALUE_PROP, edited by the user. `REASON_PROMPT.json` and `event-hunt.md` must never carry
lists of event types, venues, cultures or cities.

**Strategy -> plan -> tasks.** Every day opens with a written plan, and every move in it
IS one queued task. The first planning pass of the day calls the planner LLM
(`reasons/ReasonGenerator.js` + `REASON_PROMPT.json`), retires the previous session's plan
(its reasons deleted, their unstarted hunts cancelled), and writes
**`logs/planner_<M>-<D>-<YYYY>.md`**:
- **This season in the region:** the marquee events coming to the region inside the target
  dates, with real dates, and the money each sets loose for guest entertainment.
- **Brainstorm (who pays):** for the 4 to 6 richest occasions or events, 3 to 6 specific kinds
  of buyers with a budget, from VALUE_PROP's buyers and the seller's own book outward, and
  where each one's plans show up online before the event. DEPTH OVER BREADTH (2026-12-10): the
  first version asked for 8 hosts for EVERY occasion and got the same family / church / senior
  center template for every holiday; the quota is gone.
- **Calendar:** every holiday and occasion from today to the end of the TARGET DATES. Code
  adds "21 days away (3 weeks)"; the model never does arithmetic.
- **Strategy:** a few sentences on where the hot leedz most likely are in the coming weeks,
  and why today's moves go after them in this order.
- **Today's moves:** `plan.movesPerDay` of them (default 5), the strongest bets only, nearest occasion first, each with its occasion and date, its
  hunter, the WHY (who will need the service, which demand signal) and the precise TASK.
  The planner takes the NEXT step past the calendar. Example: "New Year's Eve, 3 weeks away:
  wineries, breweries, hotels and rooftop bars throwing NYE parties; hosts soliciting photo
  booths or DJs for NYE (they are buying guest entertainment); people asking for NYE
  entertainers in local Facebook groups, Reddit and Nextdoor."
- Then one line per finished EVENT_HUNT, MINE_REASON or DRILL_DOWN with what it found and
  what it cost: "(7 searches, 141k tokens, $0.0049)", and a line each time the workflow starts.

The planner reasons from: today, the TARGET DATES and their Occasions, the VALUE_PROP buyer
slice (including its adjacent vendor trades), **recent hunt and drill results** (14 days), and
**the seller's own book** (gigs booked in the same months last year, with titles,
so the plan names them). Only TODAY's plan is hunted. If the planner's answer is unusable,
nothing is hunted and it retries in 10 minutes; a stale plan never runs.

**The planner model is the strongest one** (`precrime_config.json` `llm.models.reason`,
`anthropic/claude-opus-5.5` since 2026-12-10, about $0.19 a plan). It is one call a day and it
decides where every worker goes, so it is the one place not to save. The cheap flash model it
replaced wrote formulaic plans and got facts wrong (dated Super Bowl LXI Feb 7 and missed that
it is in Inglewood). The planner follows VALUE_PROP's buyer priorities: what it ranks highest
is what the plan chases first.

**The REBOOK list is part of the daily plan (2026-12-10).** `rebook.js`, a plain DB query (no
LLM): past paying gigs ($100+) whose anniversary falls between today and the end of the TARGET
DATES, for addresses not emailed this cycle, soonest first. The plan shows it above the moves;
"draft rebookings" puts the next 10 in Gmail Drafts (they then drop off the list). The planner is
told these clients are handled, so its moves go to NEW clients. Before this, the list existed only
when Claude ran the query by hand.

**One email per client per cycle (2026-12-11).** Before ANY draft (ordered or automatic,
before any LLM spend), the outreach worker checks three records: this client row, every other
row with the same address, and the seller's Gmail Sent folder (`gmailState.lastSentTo`, read-only,
every mailbox). An address emailed within `followUp.recontactAfterDays` (300) gets no draft: no
reply means not interested, and a second email is bombarding. A Gmail send the DB did not know
about (a hand-written email) is written to the client's sentAt, so it drops off every list.
Gmail unreadable = no real draft. The 2026-12-10 follow-up lane (second-try emails, FOLLOW-UP and
NOT SENT sections) was removed by this rule.

**An article attaches only to the clients it names (2026-12-11).** APPLY_FACTLET's prompt leans
relevant, so one listicle of public New Year's events was pasted into 387 unrelated client files.
Hard gate in ApplyFactletWorker (`namesClient`): the factlet text must contain the client's
company, full name, website host, or a non-freemail email domain. 1125 pasted entries were
removed from 404 client files (snapshot taken first).

**Drills dig up to three times, each from a new angle (2026-12-11).** A missing field (the email
above all) gets up to 3 completed DRILL_DOWN hunts. The task carries `attempt` and
`earlierAttempts` (what the earlier hunts reported); drill-down.md gives each attempt its own
angle: 1 the org's own site, 2 the decision-maker by name, 3 the event listing and the
organizer's posts, never repeating a search an earlier attempt made. Replaces the 2026-12-10
one-try rule. Crashed drills do not count; 2 crashes stop it. Seed stubs and Square
re-engagement rows stay out (no real event behind them; sourceUrl gate).
The limit is per field: a drill carries only the fields that still have tries left (Circa 1200's
email was hunted a 5th time because its name field was still open).

**Run state is the status report's first line (2026-12-11).** From the conductor itself:
`NOT RUNNING`, `RUNNING since HH:MM` (workers at work, goal or "runs until you say pause"),
`PAUSED until`, resting until (pacing breather, goes on by itself), or `STOPPED HH:MM: <why>`
(goal reached, you quit, credits exhausted). The run stopped at its goal at 11:15 on Dec 11 and the
report said nothing for an hour.

**Chrome only, no Tavily (2026-12-13).** tools/tavily_lean_mcp.py (extension `web`) serves
`web_search` and `read_page` through the user's Chrome via this server. When Chrome fails the
call returns "skipped" and the worker moves on; there is no paid fallback. Old names
tavily_search / tavily_extract still work.

**Lists go to workers, never the chat (2026-12-13, replaces "the chat does research itself").**
goose.bat loads the chat instructions from goose_chat_prompt.md. Rule R: any request to find or
list organizations or contacts is ONE call, pipeline research_list request=<the user's words>
file=<the .md file they named>. The chat has no web tools (goose_config.template.yaml: web
enabled:false) and never searches. The server:
- asks the reason model once to split VALUE_PROP's service area into areas (cities and
  neighborhoods, every region it names), and queues one LIST_RESEARCH task per area, plus one
  "PAST CLIENTS" task first (the vendor's own booked clients read by meaning, no web);
- starts the conductor if it is dormant, in LIST-ONLY mode: it runs the list areas and nothing
  else (no background work, no replan), and goes dormant when the last area is done
  ("your list is finished"). Already running: the list goes ahead of everything else
  (db.js conductorGetReadyTasks fetches LIST_RESEARCH first);
- each worker (skills/list-research.md, model llm.models.research, else worker; 15 searches,
  20 page reads, 60 turns) writes each find through pipeline list_row the moment it finds it.
  The SERVER writes the row (Name | Organization | Email | Past client), skips duplicates,
  fills in an email on a row that said "not found", refuses an email the task never saw, marks
  past clients from the DB, and saves the client through the normal save path, unless the
  client is already in the DB (same email, or a stored company that starts with the same name
  followed by "(", "," or nothing): then it is never saved twice.
- ONE list worker at a time (conductor.js): every web search goes through one Chrome queue paced
  about 30s per search; a second worker only collected "browser queue busy" refusals. About 3 to
  4 minutes per area, so a full list runs for hours, in the background, to the end.
The status report's second line: "LIST into TMP.md: N of M areas done, ...". Unfinished areas
survive a restart (startup cleanup leaves LIST_RESEARCH queued). research_list on the same file
resumes and queues nothing twice; a list into a different file cancels the unstarted areas of
the previous one and says so. Why: the chat model ends its reply when it
decides it has done enough (about 10 searches, every time, whatever the prompt says); a queue
cannot quit early.
Workers reach the server's own port (env PRECRIME_PORT > config workers.port > 5179), so a
test server beside the live one gets its own workers.

**No email that was never seen (2026-12-11).** A goose worker's save may set a client email only
if that address was written out in something the task was shown: a search result, a page, a record,
its task input, or the client's current email (spend.js keeps the per-task set; every search and
page read goes through this server's Chrome actions). "name [at] domain [dot] com" counts; a search FOR an
address does not. Otherwise the email is dropped, the worker is told, and the task summary starts
"EMAIL REFUSED". Not applied to Claude workers or SCRAPE_SOURCE (they read pages the server never
sees). Cause: kevinarouse@msn.com, saved 4 seconds after an empty search.

**No number = continuous.** "run the workflow" with no number sends targetHot=0 (runs until the
user says pause); menu [1] does the same. A number still stops after that many new hot leedz.

**"Show the plan" shows the plan.** A chat plan_tasks call with no mode and no targetHot is a
request to see the plan and returns `action=plan` (the chat model answered "show the plan" with
plan_tasks focus:none, which re-armed the conductor and printed the status report instead).

**Ignore from chat.** "ignore <name>", or "<client> is not interested / will never hire me"
(PRECRIME_SYS rule (l)) = `action=ignore`: written to DOCS/BLACKLIST.md for good, merged live into
bannedTerms, every matching booking goes cold. "Skip / demote this leed" = `dismiss_booking`, ONE
event; its reply (shown verbatim) says how many live leedz the client still has and how to ignore
the client. A dismissed booking already vetoes the org from HOT (judge acted-on veto), but its
other bookings could still be drilled and enriched; ignore stops that spend.

- **Repeat buyers can be hot.** Contact is per cycle: a client emailed more than
  `followUp.recontactAfterDays` (300) ago is a new cycle and can warm up again. MINE_REASON
  dates a repeat buyer's next occasion from their own book (last time's month and day, their
  venue and zip). Save verifies those values against the client's past bookings (an invented
  date or zip is still dropped) and marks the booking `source: predicted:<reason>`. A
  predicted booking needs no start time for outreach; the judge reads it as demand case C
  (predicted from history). Two bugs fixed on the way: a prediction's date was always dropped
  (the verifier required a start time), and a fully verified patch was thrown away whenever
  nothing failed verification.
- **No re-mining.** The planner sees last year's clients tagged [EMAILED ...: follow-up lane
  owns it] and the follow-up counts; MINE_REASON skips clients emailed in the last 10 months.
  The scorecard's states are HOT, FOUND (with what still keeps it from hot), EMAILED (only
  re-found clients already emailed: not a find), DRY; its header shows follow-ups due.

**Spend governor (2026-12-10). The cost is designed in, not bolted on:**
- **One plan per day.** A restart adopts the plan already made today (no planning call) and
  hunts only the moves not yet hunted. A new plan is made on the first run of a new day.
- **A few strong moves, CONFIGURABLE:** `precrime_config.json` -> `plan.movesPerDay` (default 5)
  sets how many moves the planner picks AND the EVENT_HUNT session budget. Raise it (e.g. 12)
  on a cheap worker model. Restart to apply. The plan itself is made once per calendar day.
- **A hard cap per hunt.** `workerManifest.js` `maxTurns` (EVENT_HUNT, DRILL_DOWN,
  MINE_REASON: 20) is passed to the worker as `--max-turns` (goose and claude), a hard limit
  on its LLM calls. `maxSearches` (EVENT_HUNT, DRILL_DOWN: 8) counts every web search and page
  read the task makes, including those through the web helper (it is given the task id);
  the 9th is refused with "SEARCH CAP: save what you found and complete".
- **Early stop.** `event-hunt.md`: after 4 searches with nothing dated inside the target dates
  and area, the angle is dry; the hunter completes at once. Dry results go back to the
  planner (recent findings), which does not send a hunter there again.
- **Spend recorded with each result** (`spend.js`): searches counted by the server, tokens from
  goose's session store (`precrime-<TYPE>-<taskId>`), $ = tokens x the worker model's price
  from OpenRouter's public model list. Written to the plan log by the conductor when the
  worker exits. (2026-12-10 baseline: a hunt ran 120k to 270k tokens, about $0.004 to $0.009.)
- **Dry ground is never re-drilled.** A DRILL_DOWN that completed and still left a field
  missing searched for it; the booking is drilled again only for a field no completed drill
  has searched. Email and contact name are the client's: searched on one booking, searched for
  all. A crashed drill gets one more try (2 per booking). (Replaced the old tiered cap that
  allowed 6 drills for one missing field; on 2026-12-10 it skipped 20 of 24 near-hot bookings,
  several drilled 3-6 times already.)
- **The plan is on demand, as a scorecard.** Pressing 1 starts the workflow; nothing is
  printed. "show the plan" calls `pipeline plan`: the day's moves found / dry / running /
  waiting, today's worker spend and open hot leedz, a 2-sentence strategy, then one line per
  move with its result and cost (about 1.5k chars: read in seconds, and short enough that the
  cheap chat model prints it whole; it rides in the chat history, never in worker prompts).
  The calendar, brainstorm and each move's why stay in the plan file. The plan is PRECRIME's
  own benchmark for the day.
- **"show the full plan"** (plan --verbose, "show the reasoning") calls `pipeline plan verbose=true`,
  which opens the day's plan file in Notepad: calendar, brainstorm, every move with its why,
  every result. Opened on screen rather than passed through the chat, because the chat model
  shortens long tool results.
- **The plan prints itself.** The plan result carries MCP annotations: the scorecard is
  audience:user, priority 1, so Goose prints it on screen word for word; the chat model gets only
  an audience:assistant note. Told to "output EXACTLY", the chat model had still cut it to one line.
- **"replan"** ("make a new plan") calls `pipeline plan replan=true`: one planning call now, on the
  user's command only. It reads today's results, so the new plan learns from them. Waiting hunts
  of the old plan are cancelled; running ones finish. If the planner fails, today's plan stays.
  The planner call gets 3 minutes (a strong model takes 30-45s); every other LLM call keeps 30s.

| Move kind | Demand signal | Hunter (task type) |
|---|---|---|
| `web` | events, related-vendor solicitations, forum asks | EVENT_HUNT (`skills/event-hunt.md`): web search plus the seller's logged-in Chrome (`browse`) |
| `fire` | explicit: people posting now | LAST_30_DAYS (the move's TASK is the search phrase) |
| `seasonal`, `trajectory`, `referral` | past clients whose next occasion is in the dates | MINE_REASON (the client book) |

EVENT_HUNT saves each real dated event (organizer = client, event = booking with date, venue,
source page) and writes the demand evidence it found, and the slots still empty, into the
booking's `notes`, which the judge reads. A forum ask with no real name behind it becomes a
`signal`, and a DRILL_DOWN worker chases the poster. DRILL_DOWN then finds the contact
person; the judge makes it hot. Hunts run beside drills and ahead of scraping and discovery.

**TARGET DATES are enforced in code** (`classification.js`): an event before From or after To
is cold, is never drilled, never turns hot, and never appears in OUTREACH-READY. Moving the
dates brings it back.

**Logs:** `logs/` holds only run progress (the planner files). Snapshots and old logs live in
`logs/TMP/`.

**VALUE_PROP is the canonical customer list.** Its Buyer Roles and Audience Segments are where the
user is specific and casts a wide net (Scott's lists trade groups, chambers, startup and founder
networks, conferences, firms). It is re-read at every startup; the planner reasons FROM it and
brainstorms beyond it, and EVENT_HUNT gets the Audience Segments too, so an event listed there
(a bridal expo, a trade show) is a buyer even when its guests are vendors.

**In the chat:** "show today's plan" (or "what are you doing today") calls `pipeline plan`, which
returns the latest plan (calendar, strategy, moves) and every hunt result since, with its cost;
the brainstorm stays in the file. Never printed unasked. The launchers wait up to 4 minutes for
the first plan of the day (it takes 25-60 s).

### Interactive CRM flow (what Scott actually uses daily)
1. **Search:** `precrime__find({action:"bookings", filters:{status:"booked", monthIn:[11,12] | startDateGte/Lte | search}})`.
   The **server** returns a numbered table (`find.js numberedTable`); `offset` pages it. The chat
   model must show it verbatim. Row numbers ("draft rows 1-8") resolve on the server to the
   last table the USER saw (status OUTREACH-READY or a find table). Workers connect with
   `?scope=<taskType>` and their tables never change the user's row numbers (2026-11-30: a
   MINE_REASON search between two user calls made "rows 1-8" draft the wrong 8 clients).
2. **Draft:** `precrime__pipeline({action:"enqueue", type:"DRAFT_OUTREACH", bookingIds:[≤10]})`.
   This runs `draftOneBooking` → `workers/DraftOutreachWorker.js` synchronously and returns
   every email, or `NOT DRAFTED` with the reason.
3. **Mark contacted:** `pipeline mark_sent clientIds:[...]`. Drafting also marks contacted,
   but only if the Gmail draft really was created.
4. **Next page:** the same search with `offset`.

### How a draft is built (`DraftOutreachWorker.js` + `DRAFT_PROMPT.json`)
**The email is the output of the system** (2026-12-10). It must get read and turn a hot leed
into a sale, so every email is written for one person, one occasion, one moment.
- **Code** writes the salutation (a name that looks like an organization gets "Hello,") and
  appends `### Signature`.
- **The model writes the whole body** (40-90 words, 2-3 short paragraphs) and the subject. It
  BORROWS from the client's history (every past gig or meeting, said like a person by code:
  "last December", with months since, so it can use an anniversary), from their dossier, and
  from their upcoming event, and ties it to the TRIGGER: the occasion coming up in the TARGET
  DATES, a year since their wedding, their event's date. It describes the service only from
  VALUE_PROP's pitch and why-us lines, picking the one or two that fit.
- **VALUE_PROP `### Sample Email` and `### Event Email` are samples of Scott's voice**, not
  templates: the model may not copy their sentences or details. (The 2026-11-20 fixed template,
  where code pasted the Sample Email's paragraphs 2+ into every email, is gone.)
- **The trigger is picked from facts:** re-hire (a real past paid job), real upcoming event,
  tipper (met as a guest at someone else's party; never mentions the tip), booker.
- **Code fact-checks the email:** every capitalized name and year must be in FACTS or the
  service text; no question marks; the price comes from code; forbidden phrases, "again"
  without a past job, domains, pressure language, the seller's own name, and length (over 110
  words) are all checked. One rewrite is allowed, then NOT DRAFTED. (Fixed 2026-12-10: the
  seller-name and "would love" checks had a `\b` inside a JS template string, which is a
  backspace, so they never fired.)
- **No hidden characters:** invisible Unicode format characters are stripped from the subject
  and body before the Gmail draft is created.
- **Gmail:** the draft goes only to the VALUE_PROP **Email:** account
  (drawingshowscott@gmail.com). If the :7000 token belongs to any other account, it refuses
  and says which account it found. It creates drafts only, never sends.
- **One token per Google account** (2026-11-30). Each Chrome profile's Leedz extension
  posts its own account's token to :7000 every 15 minutes. The token server
  (INVOICER `server/mcp/mcp_gmail.js`) keeps each by account, and PRECRIME asks for
  `GET /token?account=<VALUE_PROP email>` for drafts. Plain `/token`
  still returns the latest token, for INVOICER. If the seller's account has no token, the
  error names the accounts the server holds.
- **Bounce sweep reads every mailbox** (2026-12-02). A bounce lands in the account that
  sent the mail, and the seller sends from more than one. The sweep reads each account the
  token server holds, so a bounce in either inbox clears the dead address.
- **The seller's order wins** (2026-12-02). A draft the seller orders (`enqueue
  DRAFT_OUTREACH` with bookingIds or rows) skips the "already contacted", "generic inbox"
  and "no reason to write" checks, and the model may not SKIP it; his instructions override
  the template's sentence rules, and exact words he gives open the paragraph verbatim.
  Those checks only filter the workflow's own automatic drafts. No email address still
  blocks every draft.
  `PRECRIME_GMAIL_ALLOW_SEND=1` is the only override, and no launcher sets it.

### Models (`precrime_config.json` → `llm`)
`llm.model` is the interactive chat. `llm.models.{judge,gate,apply,reason,draft,worker,last30days}`
are per-role. Unset roles fall back to `llm.model`; there are no hard-coded fallbacks.

Reasoning per role is set in code (`factlets.js REASONING_EFFORT`):
- `draft` is high (4,096-token floor);
- every other role is **off**, retried at low if the model requires reasoning.

Hidden reasoning counts against max_tokens on OpenRouter: a thinking model on a small
budget returns EMPTY. **Test any model change on a real prompt from that role, never a
"say READY" ping.**

Settings as of 2026-11-29 (budget: $2-3 a day of OpenRouter):

| Role | Model |
|---|---|
| chat | `google/gemini-3.1-flash-lite` |
| judge, gate, apply, reason, last30days | `deepseek/deepseek-v4.1-flash` |
| draft | `anthropic/claude-haiku-5.5` |
| worker | `qwen/qwen3.7-flash` (was `nvidia/nemotron-3-ultra-550b-a55b:free` until it hit the free daily cap on 2026-11-29) |

`maxWorkers` is 2. The qwen worker costs about $0.25 an hour of headless run. Free models
allow about 20 requests a minute and 1,000 a day for the whole account. Measured input
tokens per spawned task: SCRAPE about 118k, DRILL 107k, DISCOVER 155k, MINE_REASON 692k
(the biggest cost; it needs a turn cap).

---

## 4. Status (2026-11-22, updated 2026-11-29)

**Works, and tested end to end on 2026-11-22:**
- numbered past-client search with paging;
- batch drafting of up to 10, with a per-row result;
- mark_sent by clientIds;
- the season, event, org-salutation and wrong-Gmail-account fixes;
- APPLY JSON with reasoning off;
- free-model tool calls for workers;
- the conductor's hung-worker tree-kill.

**Proven on 2026-11-29 (headless churn, live run):**
- drills filled real emails and zips (ONE COLORADO, Westside, The Americana, The Grove);
- a re-judge after the rule-B change produced 4 hot leedz in one pass, and the goal stop
  went dormant on its own;
- the scrape circuit breaker tripped on reddit as designed;
- Chrome tabs close after each fetch (live test).

**Not proven:**
- the daily plan of attack and EVENT_HUNT in a live session (2026-12-10: planning calls on a
  copy of the DB produced a 12-move plan, each move one task; no hunt has run yet);
- whole-email drafts in Gmail (2026-12-10: previewed on 3 real clients, not yet sent to Drafts);
- goose chat behaviour on gemini-3.1-flash-lite over a long session.

**Seen 2026-11-29, not fixed:**
- container drills yield nothing, and a school "festival" was classed as a container;
- duplicate clients ("The Grove" / "The Grove LA", "The Americana at Brand" / "Americana at
  Brand");
- the 926 zip prefix admits Dana Point, though VALUE_PROP excludes south of Irvine;
- some sources are labeled with the wrong area (a Tampa group labeled LA, Legoland Carlsbad),
  and one site is listed under both its homepage and its feed;
- theme-park sources (Disney, Universal) are dead ends;
- the hung-worker kill did not fire on a 10.6-minute fb scrape;
- `templates/docs/VALUE_PROP.md` is out of date: it lacks the sections the parser reads
  (Buyer Roles, Audience Segments, Competitor Trades, Booking Window, Sample Email).

**Known open items**
- `Stage 3` in the planner is unreachable at 0 hot. This is accepted: Scott drives outreach
  by hand from the OUTREACH-READY list and past-client searches.
- **#7 (parked): stop minting `(seed)` stubs and fake-dated re-engagement rows.** Work
  tickets belong in the task layer. About 1,478 placeholder rows make reports lie. The
  2026-11-22 season bug came from exactly this.
- Event-as-Client gap: a dateless event or org saved as a Client can't be pruned by date.
- Google Alerts → RSS needs Scott's Google account (the gate and scorer are ready).
- `TDS/precrime/scripts/list_drafts.js` was written by a goose session, not part of the product.
- 2026-12-03 11:30: the TDS drafter files (`DraftOutreachWorker.js`, `DRAFT_PROMPT.json`) were
  overwritten by an older copy, undoing the seller-ordered fix (4053bf2). Restored 2026-12-09.
  Cause unknown.

## 5. Roadmap (in order; do not start the next before the previous is proven on real data)
1. **Prove the daily CRM loop on the cheap models.** Search → draft 10 → mark → next 10,
   every day, with zero wrong drafts. This is the product today.
2. **Prove headless churn:** a 1-hour run produces at least one defensible hot lead or
   outreach-ready past client. Measure it with `token-report.js`.
3. **#7, honest containers:** delete the fake-dated rows. Selection becomes client-centric
   ("why this client, why now": reasons matched to history).
4. **The "why now" daily sweep at full strength** (ReasonGenerator + APPLY matcher), which
   feeds step 1 automatically.
5. **Marketplace sharing at the rim** (`share_booking`), once the outreach loop is
   trustworthy.
6. **Portability:** Linux/AWS, local models.

## 6. Files that are read by code (never move or rename)
`DOCS/VALUE_PROP.md` (identity, TARGET DATES, Sample Email, Event Email, Signature, service area,
forbidden phrases),
`DOCS/SCORING.json`, `DOCS/PROMPTS.json`, `DOCS/PEER_SOURCES.json`, `DOCS/BLACKLIST.md`
(live-watched; deployment data; preserve on rebuild), `server/mcp/workers/*_PROMPT.json`,
`server/mcp/reasons/REASON_PROMPT.json`. All LLM prompts live in JSON next to their consumer
(`promptLoader.fillPrompt`, which uses function replacement so `$` stays safe). Never inline
a prompt in a .js file.
