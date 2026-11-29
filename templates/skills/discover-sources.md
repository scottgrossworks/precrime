---
name: {{DEPLOYMENT_NAME}}-discover-sources
description: One-Task DISCOVER_SOURCES worker. Read VALUE_PROP, run a few bounded Tavily searches for NEW scrape sources that match the trade/buyers/geography across ALL channels (incl. RSS feeds + social + directories — the channels recursion never grows), register them via add_sources, complete, stop. This is the cold-start engine: with an empty source list and a clear VALUE_PROP it goes out and finds the first sources.
triggers:
  - discover sources
  - run discover sources task
  - DISCOVER_SOURCES worker
---

# discover-sources — DISCOVER_SOURCES worker (source finder)

Process ONE already-claimed DISCOVER_SOURCES task. Find NEW places to scrape that fit
the product, and register them. You add SOURCES (feeds, accounts, directories, pages),
never clients/bookings/factlets. Mechanical: read VALUE_PROP → search → classify →
add_sources → complete. You never save clients/bookings. Only the tools advertised to you exist.

## Step 0 — Load task
- `taskId = env.PRECRIME_TASK_ID`. Missing → complete `failed` `missing_task_id`, stop.
- Read the **ASSIGNED TASK** JSON block in these instructions as `task` (do NOT call get_task). If `task.type` is not `DISCOVER_SOURCES` → complete `failed` `wrong_task_type`, stop.
- **GOAL-DIRECTED mode:** if `task.input.channel` is set, the planner's adequacy audit
  found that channel thin or barren — `task.input.goal` states the gap. Aim EVERY query
  at that one channel. The goal names only the gap; WHAT to hunt (which niches, which
  calendars, which groups) you derive from VALUE_PROP in Step 1, same as always.
  No `task.input.channel` → normal all-channel sweep.

## Step 1 — Read VALUE_PROP (what to search for)
`precrime__pipeline({action:"get_config"})` — returns the full VALUE_PROP profile (trade, geography, buyerRoles, audienceSegments, pitch). You have no shell tool; get_config is the only read you need.
Pull out, for query building:
- **trade** (from VALUE_PROP) — also available via `precrime__trades` if you want the canonical name
- **buyer types** the pitch names (parties, schools, corporate, conventions, festivals, fairs, brand activations, weddings, …)
- **geography** (cities/regions)
Do NOT invent a business it isn't. Search for who books THIS trade in THIS area.
NEVER put the trade name (or a synonym for it) in a search query: "<region> <trade> blog" finds COMPETITORS (other sellers of this trade), not buyers. Query the BUYERS, their segments and their events; the trade only guides which buyers you pick.

## Step 2 — Build 3–5 bounded queries across channels
Aim each query at SOURCE-BEARING pages (feeds, accounts, directories, listings) — NOT
individual leads. Deliberately cover the channels recursion never finds: **RSS feeds,
social handles, directories.** Combine trade/buyer/geography from Step 1. Templates:
- **rss / blog (PRIORITIZE — feeds are chronically under-discovered; spend 2+ queries here when `data/sources/rss.md` is thin):** hunt ACTUAL feed URLs, not just pages. `<region> <buyer type> blog inurl:feed OR inurl:rss` · `<segment> events OR wedding OR party blog "/feed/"` · `<region> <segment> party OR event planning blog rss` · `<buyer type> newsletter OR blog subscribe rss`. Most event/wedding/party blogs are WordPress and expose their feed at `<site>/feed/` — if a query surfaces a promising blog HOME page but no explicit feed link, register the blog URL with `/feed/` appended as an `rss` source (the scorer skips a feed that 404s, so a wrong guess is harmless).
- **directory:** `<region> event vendor directory`  ·  `<region> <buyer type> association OR vendors list`
- **reddit:** `site:reddit.com <region> events OR <buyer type>`
- **fb:** `site:facebook.com groups <region> <buyer type> OR events` — public groups/pages
  where buyers announce events and ask for vendors
- **ig:** `site:instagram.com <region> <buyer type>`
- **x:** `site:x.com <region> <buyer type> OR events`
Pick the 3–5 that best fit the VALUE_PROP. Keep it bounded — this is a sweep, not a crawl.

**GEOGRAPHY IS MANDATORY in every query.** `<region>` comes from VALUE_PROP Geography and
MUST appear in each query — never run a geography-less sweep. Register ONLY sources that
serve the VALUE_PROP region: skip other metros' pages outright, and for national/multi-city
directories register only the region-specific URL (e.g. the site's `<region>` page), never
the national root or another city's page. An out-of-area source poisons every downstream
scrape it feeds.

## Step 3 — Search
Run `tavily__tavily_search` per query (default depth, small count, e.g. max_results 5).
Tavily unavailable → complete `cancelled` `tavily_unavailable`, stop. Collect candidate
URLs from results (and any feed/handle URLs surfaced). Skip login walls and obvious junk.

## Step 4 — Classify channel + register (add_sources)
Classify each URL to a channel by these rules (first match wins):
- contains `/feed`, `/rss`, `feeds.`, or ends `.xml` → **rss**
- `reddit.com` → **reddit**   ·   `instagram.com` → **ig**   ·   `x.com`/`twitter.com` → **x**   ·   `facebook.com` → **fb** (pages/groups; the browser-driven fb lane scrapes them)
- a vendor/association/listing/directory page → **directory**
- a `/blog` or WordPress-style blog → **blog**
- anything else (a normal site/page) → **website**
For social handles, the bare handle is fine (`@name`, `r/sub`) — the server normalizes.
Register everything in ONE call (the server is the sole writer; it appends to
`data/sources/<channel>.md`, dedups on URL, and the new sources are immediately scrapeable):
```
precrime__pipeline({ action:"add_sources", entries:[
  { url:"<url>", channel:"<channel>", label:"<short name>" },
  ...
]})
```
Quote the returned `{ added, duplicates, invalid }` in your summary.
The server enforces an ADMISSION GATE on every entry (live URL, in-area, buyer-side,
not banned; rss must actually be a feed). Rejections come back in `invalid[]` with a
reason — expected behavior, do NOT retry a rejected URL or argue with the gate.

## Step 5 — Complete
Found sources:
```
precrime__pipeline({ action:"complete_task", taskId, status:"done",
  output:{ clientIds:[], bookingIds:[], factletIds:[], sourceIds:[],
    summary:"Discovered <added> new source(s) across <channels> (dupes <duplicates>).", needsJudge:false }})
```
Nothing usable: `status:"done"`, summary `"no new sources found"`.
Tavily down / error: `status:"cancelled"|"failed"`, `error:"<tavily_unavailable|tool_error>"`,
summary `"DISCOVER_SOURCES failed: <reason>."`.
Never leave a claimed task open. Then STOP.
