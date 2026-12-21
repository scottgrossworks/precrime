# PRECRIME — Open TODOs

*Current snapshot as of 2026-12-18. Superseded Dec 13 backlog archived at `DOCS/TMP/TODO_2026-12-13.md`.*

## Near-Term Verification
- **Verify live `goose.bat` overnight run:** confirm uncapped `DailyPlanner` waves auto-continue on `hunter` without stalling, `http://localhost:5179/worker?precrime_worker=1` stays minimized and closes on `quit`, and `status` shows `WORKING` + `DONE TODAY` / `LEFT TO DO` accurately.
- **Verify bounced-contact redrill flow:** confirm clients cleared by `BOUNCE_SWEEP` (now resetting `sentAt: null`) re-promote and draft cleanly once `DRILL_DOWN` finds a replacement email.
- **Monitor `EVENT_HUNT` contactability yield:** measure email-hit rate after prioritizing direct org/venue/calendar pages over anonymous Eventbrite/AllEvents flyers; tune `skills/event-hunt.md` or `skills/drill-down.md` if `DRILL_DOWN` hit rate stays low.

## Product Backlog (When Ready)
- **Marketplace sharing (`share_booking`):** turn on Leedz marketplace posting for full-schema leads at the rim once the daily outreach loop is steady.
- **Vertical list campaigns (`LIST_RESEARCH`):** optional follow-up lists (e.g. `LAWFIRMS.md` HR/operations contacts) and adding high-value corporate verticals to `DOCS/VALUE_PROP.md`.
- **Non-event / `account_based` deployments:** deploy fresh standalone instance (e.g. `MAGSHIM/leedz`) with `mode: "account_based"` when ready.
- **Google Alerts -> RSS feed:** hook up Scott's Google Alerts RSS stream if desired (gate and scorer already exist).
- **Portability:** Linux/AWS deployment and local/cheaper model benchmarking.
