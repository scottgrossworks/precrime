# {{DEPLOYMENT_NAME}} -- Value Proposition Reference

This document is the Composer's reference. The enrichment agent reads it before writing any outreach draft.
**Complete this document before running the pipeline.** The quality of this document directly determines the quality of every draft.

---

## THE PRODUCT

**[YOUR PRODUCT NAME]**
**Trade:** [LEEDZ TRADE CATEGORY -- must match a name returned by precrime__trades()]
**Seller:** [YOUR NAME] -- [YOUR COMPANY]
**Email:** [YOUR EMAIL]
**Website:** [YOUR WEBSITE]
**Geography:** [GEOGRAPHY SERVED]
**Pricing:** [PRICING]

---

## PRICING

<!-- Your rate card, in plain bullets. Two jobs:
     1. The outreach drafter quotes from it.
     2. Payment-history importers (e.g. Square) read a payment AMOUNT and infer
        WHAT it was for, so they can predict when to contact that buyer again.
     Fill in the rate lines first, then write the amount bands that follow from
     them. Bands must not overlap and should cover every amount you ever take. -->

- **Hourly rate:** [$X/hr]
- **Commission (repeat customer):** [$X]
- **Commission (typical):** [$X]
- **Normal tip range:** [$X to $Y]
- **Card surcharge:** [X%]
- [Deposit / payment terms]

- [$A-$B] -> tip
- [$C-$D] -> typically a commission
- [$E+] -> multi-hour event; hours ~= amount / [surcharge] / [hourly rate]

---

## SIGNATURE

<!-- REQUIRED STRICT FORMAT.
     This top-level heading is the canonical signature source.
     Put only the literal email signature lines below. No sample email, no prose,
     no greeting. Everything until the next `---` is mirrored into Config and
     appended verbatim by outreach drafting. Lines still containing `[YOUR ...]`
     placeholders are treated as unset.

     Startup also accepts legacy nested headings like `### Signature`, but new
     deployments should use this exact `## SIGNATURE` block. -->

[YOUR NAME]
[YOUR COMPANY]
[YOUR EMAIL]
[YOUR PHONE]
[YOUR WEBSITE]

---

## THE PITCH (2-3 sentences)

*[Describe the product in 2-3 sentences. What it is, what problem it solves, who it's for.]*

---

## WHY US -- DIFFERENTIATORS

*[List 3-5 specific differentiators. Not "professional" or "experienced" -- name facts.]*

---

## TARGET DATES

The ONLY dates PRECRIME works on. Every session it plans its hunts from today to **To**.

**From:** [YYYY-MM-DD]

**To:** [YYYY-MM-DD]

### Occasions

- [the holidays, seasons or months inside these dates you most want to book]

---

## WHO BUYS THIS

THIS IS YOUR CANONICAL CUSTOMER LIST. Be specific and cast a wide net: every kind of buyer and
every kind of event you work. PRECRIME reasons FROM this list every time it starts (and
brainstorms beyond it); it never works from a list hard-coded anywhere else. Edit it any time.

### Buyer Roles

- [every kind of person who hires you, e.g. "Corporate event planners", "Parents planning milestone parties", "Trade association event organizers"]

### Audience Segments

- [every kind of event you work, e.g. "Holiday parties (corporate)", "Weddings", "Trade show booths", "Chamber of commerce mixers"]

### Who Is Not A Buyer

- [events and buyers you never work]

### Competitor Trades

- [other event vendors: never a client, but a host hiring one for an event is buying guest entertainment]

---

## THE SALE -- HOW TO MAKE IT

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     Describe the sales motion:
     - What makes a prospect warm vs cold?
     - What's the typical objection and how do you answer it?
     - What's the ideal first conversation ask? (demo, call, trial, quote)
     - What urgency levers exist? (seasonal, compliance, competitor moves)
     - What does a "yes" look like? (booking, signed contract, meeting scheduled)
-->

*[Complete this section with the actual sales motion for your product]*

---

## PAIN POINTS WE ADDRESS

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     For each pain point:
     - Name the pain clearly
     - Describe the emotional weight of it (what does it feel like to have this problem?)
     - Explain how your product addresses it specifically
     - If you have metrics, case studies, or testimonials -- add them here
     Example:

     ### Pain: [Name the pain]
     [What does this feel like from the buyer's perspective?]
     **How the product helps:** [specific capability or outcome]
     **Evidence:** [metric, testimonial, case study -- no invented stats]
-->

### Pain 1: [Name it]
*[Complete manually]*

### Pain 2: [Name it]
*[Complete manually]*

### Pain 3: [Name it]
*[Complete manually]*

---

## OBJECTIONS AND RESPONSES

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     Common objections you hear and your best answers.
     The Composer uses this to preemptively address concerns in the draft.

     ### "We already have [X]"
     [Your response]

     ### "We don't have budget right now"
     [Your response]

     ### "Send me more information"
     [Your response -- usually: ask for a 15-minute call instead]
-->

*[Complete manually]*

---

## PROOF POINTS

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     Real evidence. No invented facts, metrics, or unnamed customers.
     - Named client results (if you have permission to share)
     - Before/after stories
     - Testimonial quotes
     - Industry recognition, certifications, awards
     - Years in business, volume served
-->

*[Complete manually -- only use facts you can verify]*

---

## COMPETITIVE LANDSCAPE

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     Who else does the buyer consider?
     How are you different from them?
     When should you mention competitors vs. not?
-->

*[Complete manually]*

---

## OUTREACH EXAMPLES (GOOD DRAFTS)

<!-- FILL IN THIS SECTION MANUALLY
     ==============================
     Add 2-3 real examples of outreach drafts that worked (got replies).
     The Composer will use these as style reference.
     Format: [Client type] -> [Draft text]
-->

*[Add working examples here -- these are the single highest-value content in this document]*

---

## RELEVANCE SIGNALS

The enrichment agent and harvesters use these to filter articles, posts, and scraped content. Fill in after you know your audience.

### Relevant -- High Signal (strong buying intent)

*[List phrases or topics that indicate someone needs your product RIGHT NOW.
Example: "looking for [your service]", "need [your product type]", "[specific buying phrase for your audience"]*

### Relevant -- Medium Signal (context, not urgent)

*[Topics that are relevant background but not an active buying signal.
Example: "planning a corporate event", "event entertainment ideas"]*

### Relevant -- Timing Signals

*[Words that suggest a deadline or booking window is open.
Example: "save the date", "planning for", "event is in [month]"]*

### Not Relevant -- Skip These

*[Topics that look adjacent but aren't. Keeps the relevance filter tight.
Example: "digital art commission", "graphic design job posting"]*

### Banned Terms

<!-- HARD blocklist, enforced PROCEDURALLY by the server at save time (saveClient.js) --
     this is not advisory prose. Any NEW client or booking whose name, company, segment,
     title, description, or location contains one of these terms (case-insensitive
     substring) is refused and never enters the database. Use it for categories you have
     permanently rejected (e.g. after deleting them: they stay deleted). One term per
     bullet; keep terms specific -- every save is substring-matched against them. -->

*[List permanently banned terms, one per bullet, e.g.:]*
*[- comic con]*

---

## SERVICE AREA DETAILS

<!-- MACHINE-ENFORCED geography. The parser extracts every bare 5-digit zip AND every
     "900xx"-style 3-digit prefix written in this section into serviceZipPrefixes.
     When the list is non-empty the server enforces it PROCEDURALLY: pipeline.save
     refuses new bookings (and all-out-of-area new clients) whose zip starts outside
     these prefixes, and the judge forces such bookings COLD FOREVER (reason
     out_of_area) on every re-judge sweep. Bookings with no zip are exempt here but
     can never go hot (location_with_zip) and the LLM judge also receives Geography.
     Leave the section empty to disable zip-based enforcement. -->

*[Describe the service area, then list allowed zips or prefixes, e.g.:]*
*[**Zip prefixes (machine-enforced):** 900xx 913xx 914xx]*

---

## SOURCE DISCOVERY

Everything an agent needs to CONSTRUCT a source-finding prompt should be above —
Trade, Geography, Buyer Roles, Audience Segments, Relevance Signals. Fill those in well
and an agent can discover real sources, validate them, and add them to the per-channel
seed files; the harvesters scrape them and the wizard's `import_sources` loads new entries.

**Channels to mine** (each has a seed file under `skills/`):
- RSS / blogs — `skills/rss-factlet-harvester/rss_sources.md`
- Facebook pages / groups — `skills/fb-factlet-harvester/fb_sources.md`
- Instagram handles / hashtags — `skills/ig-factlet-harvester/ig_sources.md`
- Reddit subreddits — `skills/reddit-factlet-harvester/reddit_sources.md`
- X / Twitter accounts — `skills/x-factlet-harvester/x_sources.md`
- Directories / listings — `skills/source-discovery/discovered_directories.md`

**What a good source looks like:** a place where your Buyer Roles announce or plan your
Audience Segment events within your Geography — where FUTURE events surface *with a date and
an organizer contact*. Prefer sources that pair an event with who to contact.

**Query patterns to construct** (fill from Trade + Geography + Audience Segments):
- `<audience segment> <city/zip> <year>`
- `<buyer role> <city> seeking <trade> / vendors`
- `<city> festivals fairs <year> vendor application` / `<venue> event calendar`
- `"<audience segment>" site:eventbrite.com OR site:facebook.com/events <city>`

**Rule:** validate before adding — the handle / feed / subreddit must exist, be active, and
match the Trade + Geography. A hallucinated source is worse than none.

---

<!-- INSTRUCTIONS FOR COMPLETING THIS DOCUMENT
     ==========================================
     Priority order for completion:

     1. OUTREACH EXAMPLES -- fill these in first if you have any
        Real working drafts are better than any instruction.

     2. DIFFERENTIATORS -- what makes you different?
        Be specific. "Professional" is not a differentiator. "Warner Bros. veteran,
        12-15 faces/hour" is a differentiator.

     3. PAIN POINTS -- what problems do you solve?
        Name the emotional experience of the problem, not just the functional one.

     4. THE SALE -- what happens after the first email?
        If you don't know the sales motion, the Composer can't close.

     5. PROOF POINTS -- evidence only, no invented stats.
        One real testimonial is worth 10 marketing bullets.

     The enrichment agent reads this file at Step 5 (Compose).
     The more specific and honest this document is, the better the drafts.
-->
