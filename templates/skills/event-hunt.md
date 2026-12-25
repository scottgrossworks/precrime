---
name: {{DEPLOYMENT_NAME}}-event-hunt
description: One-Task EVENT_HUNT worker. Executes ONE web move of the day's plan of attack using web search and the seller's logged-in browser. Saves each real dated event and its organizer, files a signal for each ask it cannot yet attribute, completes, stops. RESEARCH ONLY -- never contacts anyone.
triggers:
  - event hunt
  - EVENT_HUNT worker
---

# event-hunt -- execute one move of the day's plan on the web

Hunt REAL dated events and asks (date, venue, organizer) and save them. A later `DRILL_DOWN` closes missing emails; the judge promotes hot leads. RESEARCH ONLY — never contact anyone. Only advertised tools exist; substitute real values; ONE tool call per message.

## Step 0 -- Read task from ASSIGNED TASK JSON
- `taskId = task.id`; wrong `task.type` -> `complete_task` `failed` `wrong_task_type`, stop.
- `task.input`: `occasion`, `date`, `why` (who pays / demand signal), `hunt` (search assignment; do NOT call `find factlets`).
- `vp = task.vp`: `trade`, `geography`, `buyerRoles`, `audienceSegments`, `notBuyer`, `bannedTerms`, `adjacentVendors`, `targetDates { from, to, occasions }`. Save ONLY events dated between `from` and `to` inside `geography`.

## Step 1 -- Hunt doggedly (up to 16 web calls: searches + page reads)
- **Yield:** Mix ~6–8 `web__web_search` and ~8–10 `web__read_page`/`browse` calls. **Do NOT stop after 1 event** with budget remaining — aim for **4–6 distinct in-window events** or >=12 calls across cities, venues, and calendars.
- **Queries:** Pair specific Greater SoCal cities/counties (Los Angeles, Pasadena, Santa Monica, Burbank, Glendale, Long Beach, Thousand Oaks, Ventura, Anaheim, Irvine, Costa Mesa, Riverside, etc.) with exact month + year (`"December 2026"`, `"January 2027"`, `"February 2027"`).
- **Contactable grounds (in priority order):**
  1. **Direct organizer sites/calendars (best):** hotels/resorts, chambers of commerce, schools/ASB/PTA, houses of worship/nonprofits, shopping centers/malls, senior centers, corporate/association pages (check `/contact`, `/about`, or `/events` on the same domain with 1 `read_page` if email isn't on the event page).
  2. **Logged-in socials (`browse` / `read_page`):** Seller's Chrome is logged into LinkedIn, IG, FB, Nextdoor.
  3. **Ticket platforms (`eventbrite.com`, `allevents.in`, `tock`, `fever`):** Keep ONLY when listing a real org/venue website or organizer contact/email (skip anonymous nightlife promoters/consumer flyers).
  4. **Adjacent entertainment (`vp.adjacentVendors`):** Events booking DJs, photo booths, catering, or rentals in `vp.targetDates`.
- **Unattributable ask** (forum/group post with handle only, actually READ): file a signal:
  `precrime__pipeline({ action:"signal", url:"<post URL>", note:"<VERBATIM ask, date, place, poster>" })`
- **Keep ONLY when inside `vp.geography`, matching `vp.buyerRoles` / `vp.audienceSegments` (not `vp.notBuyer`, zero `vp.bannedTerms`), and ONE holds:**
  - **(a) Published dated event (`HOT` target):** dated inside `vp.targetDates`, guest-facing, organized by a reachable named org/person -> save `Client` + `bookings[]`.
  - **(b) Warm venue / booker with NO 2027 date published yet (`WARM` target):** e.g., a wine bar, private restaurant, cocktail/nightlife venue, athletic/country club, or production agency in `vp.geography` that hosted past Purim parties (2025/2026) or matches `task.input.hunt` -> save the `Client` (`clientClass:"booker"`, omit `bookings[]`, put proof + URL in `dossierAppend`) so it enters `WARM OUTREACH` and `DRILL_DOWN` hunts their email!

## Step 2 -- SAVE IMMEDIATELY AS YOU FIND EACH EVENT (max 6; never hoard)
**REAL EVENTS vs. BOOKER CLIENTS (STRICT):** Never invent synthetic placeholder bookings (no `"Spring/Purim Events"`, `"Corporate Entertainment Booking"`, `"Hotel Events & Entertainment Bookings"`, blank titles, or guessed dates like the 15th). If an agency, production company, hotel, or venue looks like a strong buyer (`clientClass:"booker"`) but has **no published dated event** inside `vp.targetDates`, save ONLY the `Client` (omit `bookings[]`!) so they are outreach-eligible without polluting `HOT LEEDZ`. Only include `bookings[]` for a real, published, dated event inside `vp.targetDates`.

**SAVE-AS-YOU-GO:** Immediately after reading a confirming page, call `precrime__pipeline({ action:"save", judge:false, ... })` (omit `id` and `factletId`). Even without an email, **save the real dated event** (server auto-queues LIFO `DRILL_DOWN`). Verified department emails (`events@`, `activities@`, `programs@`, `bookings@`) on the org's page ARE valid. You may also call `precrime__pipeline({ action:"enqueue", type:"DRILL_DOWN", clientId:"<id>", bookingId:"<id>", missing:["client_email"], reason:"<why>" })` for promising leads.
```
precrime__pipeline({ action:"save", judge:false,
  patch:{ company:"<org>", name:"<named organizer if shown, else org>",
    clientClass:"<"booker" if agency/producer/venue-coord, else "host">",
    email:"<personal OR verified events@/activities@/programs@/bookings@ printed on page; else OMIT>",
    phone:"<if printed; else OMIT>", website:"<org website>",
    segment:"<event type>",
    bookings:[{ title:"<exact published event title>", dateText:"<exact date and time from page>",
      location:"<venue, street, city>", zip:"<5-digit zip if US>",
      description:"<1-2 sentences on event & guest fit>",
      notes:"Demand evidence: <evidence from page + URL>",
      sourceUrl:"<proving URL>" }] }})
```
Fold `completeTask` into your **LAST** save (`bookingIds` can be `[]` when saving Client-only warm/booker venues; STOP after success):
```
precrime__pipeline({ action:"save", judge:false,
  patch:{ ...last event or warm booker client... },
  completeTask:{ taskId, status:"done",
    output:{ clientIds:[<saved clientIds>], bookingIds:[<saved bookingIds>], factletIds:[], sourceIds:[],
      summary:"<move label>: N event(s), K warm venue(s) saved -- <name 1>",
      needsJudge:true } }})
```

## Step 3 -- Completion when 0 events were saved
```
precrime__pipeline({ action:"complete_task", taskId, status:"done",
  output:{ clientIds:[], bookingIds:[], factletIds:[], sourceIds:[],
    summary:"<move label>: 0 events saved after <N> calls (<angles tried>)", needsJudge:false }})
```
Never leave the task open. Then STOP.
