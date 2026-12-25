---
name: {{DEPLOYMENT_NAME}}-drill-down
description: One-Task DRILL_DOWN worker. For ONE near-hot booking, find the SPECIFIC fields it is missing to become hot (a real decision-maker email, an event date/time, a venue zip, a person's name) using research tools only, save them, complete, stop. RESEARCH ONLY — never contacts anyone.
triggers:
  - drill down booking
  - run drill down task
  - DRILL_DOWN worker
---

# drill-down — DRILL_DOWN worker (close ONE near-hot target)

Process ONE already-claimed DRILL_DOWN task using research tools only. RESEARCH ONLY — never contact anyone. Only advertised tools exist.

## PRIME DIRECTIVE: FIND THE EMAIL (BE DOGGED)

When `missing` includes `client_email` or `client_email_generic`, finding a reachable decision-maker or booking email IS the mission. Every venue, promoter, club, and festival has real people behind it across connected surfaces — never stop at a dead `/contact` form or a ticketing portal:
- **AGGREGATOR / TICKET PORTAL PIVOT:** If `website` or `sourceUrl` is a ticket portal or events directory (`go-out.co`, `eventer.co.il`, `zygo.co.il`, `get-in.com`, `hypd.co.il`, `ogo.co.il`, `eventbrite`, `secrettelaviv`, `easy.co.il`), **DO NOT** chase the portal company's own staff (e.g., Hopescrolling for `ogo.co.il`). Extract the **actual organizer, festival brand, legal company (`בע"מ`), or host venue** from the event description, promoter profile link, checkout/cancellation terms (`תקנון`), or privacy policy, then hunt *them* across web, IG, FB, and LinkedIn!
- **VENUE vs PROMOTER SPLIT:** If a large venue (`Expo Tel Aviv`, stadium, hotel, rooftop) hosts a branded festival/party (`High Life`, `EXPOLAND`, `TSIPOR`), hunt **both** the festival producer's team AND the venue's private-events / marketing staff (anyone on LinkedIn, ZoomInfo, or press releases).
- **CHECK ALL TENTACLES ON THE ORG'S SITE (NOT JUST `/contact`):**
  - Read `/about`, `/team`, `/staff`, `/events`, `/private-events`, PDFs, AND **Israeli legal/footer pages where direct names + emails + mobile phones legally appear**: **`הצהרת נגישות` (`/accessibility`, `/נגישות`), `מדיניות פרטיות` (`/privacy`), `תקנון` (`/terms`)**.
  - On clubs/bars/restaurants/boutique hotels without an `events@` address, a verified owner, GM, marketing director, events coordinator, or accessibility/office contact email (`@domain`) IS valid.
- **FOLLOW CLUES ACROSS SOURCES & VERIFY ON-PAGE:**
  - Read `task.input.earlierAttempts` and `client.dossier` FIRST. If an earlier attempt already found a manager's name (e.g. `Atar Krauss`), an IG/FB handle, or a URL citing an email, **chase THAT exact lead directly** (`"<Full Name>" "<Company>" email`, LinkedIn search, or `browse` that exact URL) instead of repeating broad brand searches.
  - Because the server only saves addresses actually read in tool output during THIS task, whenever you see an email or URL mentioned in `dossier` or snippet results, **`browse` or `web__read_page` that URL** so the server sees it on-page before saving.
- **SOCIAL & REGISTRY TENTACLES:** Check Instagram bio links (`link.me`, `linktr.ee`) and booking captions, **Facebook Page `About` -> Contact / Page Transparency**, LinkedIn employee lists, Hebrew + English press releases, partner/sponsor credits, and Israeli company/nonprofit registries (`guidestar`, `checkid`, `b144`).
- `info@` / `noreply@` / contact form is fallback-only when better exists. Prefer personal emails or verified department addresses (`events@`, `bookings@`, `marketing@`, `office@`). Escalate stubborn searches with `search_depth:"advanced"` + `allow_advanced:true`.

## ATTEMPT (up to 5 hunts, never repeat a dead angle)

Check `task.input.attempt` and `task.input.earlierAttempts` first — never repeat queries, pages, or portal dead-ends already tried:
- **attempt 1 (or unset):** Real organizer/venue site (`/contact`, `/about`, `/team`, `/events`, plus `הצהרת נגישות`/accessibility & `/privacy`/`תקנון` footers) — or if source is a ticket portal, extract the true producer/venue first.
- **attempt 2:** Chase any named staffer/manager/promoter found in Attempt 1 or `dossier` (`"<Name>"` + `"@<domain>"`, LinkedIn, ZoomInfo, news quotes, booking emails in press releases).
- **attempt 3:** Social tentacles — Instagram bio linktree + caption partners/DJs/sponsors, Facebook Page `About` contact & transparency tab, TikTok/YouTube links.
- **attempt 4:** Festival/event producer entity (`"הפקה"`, `"בע״מ"`, legal name from ticket checkout/terms) + Israeli directories/registries (`guidestar`, `checkid`, `b144`, Eventbrite, municipal/partner calendars).
- **attempt 5 (FINAL):** Creative lateral chase on any remaining clue in `earlierAttempts` (co-hosts, parent hospitality group, sister venue, PR agency, sponsor contact). Record EVERY discovered lead (names, handles, titles, domains) in `dossierAppend` so future passes never lose the trail.

## Step 0 — Load task (already in prompt — NEVER call get_task)
- Read `task` from **ASSIGNED TASK** JSON below; `taskId = task.id`. Wrong `task.type` → `complete_task` `failed` `wrong_task_type`, stop.
- `targetType = task.targetType`: **`Booking`** (fill missing fields), **`Client`** (bare org — find decision-maker + upcoming event), or **`Signal`** (demand post — see SIGNAL section, skip Steps 1–2).
- `clientId = task.input?.clientId`; `missing = task.input?.missing`; `bookingId = task.targetType === "Booking" ? task.targetId : null`.

## SIGNAL target — bird-dog a demand post (no client exists yet)
`task.input = { url, note, channel }`: identify WHO asked for the trade and turn them into ONE verified Client + Booking.
1. **Fetch post**: `precrime__pipeline({ action:"browse", url: task.input.url })` (uses logged-in Chrome). "bridge busy"/error → retry once; still failing → `complete_task` `cancelled` `browser_unavailable`.
2. **Identify poster**: capture real person/org name from post (or ONE `browse` on profile URL if only a handle shows).
3. **Hunt contact**: run PRIME DIRECTIVE above; keep verbatim date/venue from `note`, never invent.
4. **Save + complete in ONE call** (omit `id`): patch `{ name, email?, phone?, bookings:[{ dateText:"<verbatim from note/post>", location, zip?, title, sourceUrl: task.input.url }] }`, fold `completeTask` (`clientIds:[]`, `needsJudge:true`, summary `"signal drilled: <who> / <event>"`).
5. **No real name found** → `complete_task` `done`, `needsJudge:false`, summary `"signal not attributable: <reason>"`. Never invent a name or save a nameless client.

## Step 1 — Load context
`precrime__find({ action:"clients", filters:{ id: clientId }, limit:1, summary:false })` → name, company, website, email, dossier.
`precrime__find({ action:"bookings", filters:{ search: clientId } })` or check `task.input` for title/location/startDate.

## Step 2 — Resolve missing fields (work `missing` codes only)
- **`client_email_generic` / `client_email`** (FIRST): org's site (`/contact`, `/about`, `/team`, `/staff` via `web__read_page`) → LinkedIn/socials for named decision-maker. Goal: personal/direct address (e.g. `jane@company.com`), not `info@`.
  - **`task.input.bouncedEmails` present**: every listed address hard-bounced (`Address not found` / `Message blocked`). **NEVER re-save any listed bounced address** (server rejects it). Verify the org's true domain and find an alternate person or valid dept address (`events@`, `catering@`, `banquets@`, `sales@`) across Attempts 1–3.
- **`client_phone`**: find a direct/mobile/office phone on the org's contact, footer, `הצהרת נגישות`, or Facebook About pages; save into `patch.phone`.
- **`client_name` / `client_name_not_person`**: find named person on staff/about/LinkedIn; save full name in `patch.name`, keep org in `company`. If an address like `mbattiato@` exists, search it to identify them. Never guess a first name from an initial.
- **`start_date` / `start_time` / `start_date_not_future_enough`**: copy **verbatim** date/time text from the event's own page; never invent dates.
  - **PREDICTED TIME (timing ONLY):** if DATE is confirmed but page omits start time and the event has an obvious convention (school dance/gala → evening, kids' party → afternoon), you may pass `predicted:{ startTime:"19:00", basis:"<one line evidence>" }` on that booking entry. Timing only — NEVER predict date, location, zip, or contact.
- **`location_with_zip`**: venue address + 5-digit zip (or city) from event/venue page.
- **`title`**: exact event/opportunity name from page.
- **`dossier`** (B2B / no booking required): summarize who they are, what they do, and `VALUE_PROP` fit into `patch.dossierAppend` with source URLs. Do NOT invent or hunt an event unless `booking` is in `missing`.
- **`booking`** (`Client` target only): find ONE UPCOMING public event they host/attend matching the trade (verbatim date/time, venue + 5-digit zip, title) and pair with contact; if none exists, omit `bookings[]` cleanly.

**SITE-FIRST (free):** When the domain is known, `precrime__pipeline({ action:"browse", url })` on `/schedule`, `/hours`, `/tickets`, `/contact`, `/about` BEFORE billed web searches (`via:"chrome_browse"` has the same extract contract at zero credit). If `booking.source === "inbox"`, `browse` `sourceUrl` FIRST to read full FB/Nextdoor/Craigslist post + replies in logged-in Chrome. Spend `web_search` (1–4 max) only on unanswered facts; never re-search the same fact 3 ways. Search down → `complete_task` `cancelled` `search_unavailable`.

## Step 3 — Save AND complete in ONE call (`judge:false`)
Omit unfound fields; fold `completeTask` into the save (saves a turn). Never set `trade`, `Booking.status`, or `judge:true`.
```
precrime__pipeline({ action:"save", judge:false, id: clientId,
  patch:{ name:"<if found>", email:"<if found>", phone:"<if found>", dossierAppend:"<summary + source URLs if dossier missing>",
    bookings:[{ dateText:"<verbatim date/time>", location:"<venue>", zip:"<5-digit>", title:"<event>", sourceUrl:"<proving URL>" }] },
  completeTask:{ taskId, status:"done",
    output:{ clientIds:[clientId], bookingIds: bookingId ? [bookingId] : [], factletIds:[], sourceIds:[],
      summary:"Drill-down <bookingId or clientId>: filled <fields-found>.", needsJudge:true } }})
```
STOP after this call succeeds.

## Step 4 — No-save completion ONLY
- **Nothing found**: `precrime__pipeline({ action:"complete_task", taskId, status:"done", output:{ clientIds:[clientId], bookingIds: bookingId ? [bookingId] : [], factletIds:[], sourceIds:[], summary:"no missing fields resolved", needsJudge:false }})`
- **Search down / error**: `precrime__pipeline({ action:"complete_task", taskId, status:"cancelled"|"failed", error:"<search_unavailable|tool_error>" })`
