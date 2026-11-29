# PRECRIME DOCS — start here

Read in this order, then read the code:

1. `AGENT_RULES.md` — how to work on this project, and the record of how previous agents
   failed. Non-negotiable.
2. `PROJECT.md` — philosophy, ontology, architecture, current status, roadmap.
3. `VALUE_PROP.md` — who Scott is and what he sells, the Sample Email, the Signature, the
   service area. **Read by code**: the parser in `server/mcp/value_prop.js` and every
   gate and drafter.

Files here that code reads at startup (never move, rename or "clean up"):
`VALUE_PROP.md`, `SCORING.json`, `PROMPTS.json`, `PEER_SOURCES.json`
(+ `BLACKLIST.md` in the deployment).

`TMP/` is an archive of superseded docs (old handoffs, plans, wiki, status logs). It is
history, not truth. Don't use it as a source of facts. `TMP/CLASSIFICATION.md` is the long
form of the cold/brewing/hot rules summarised in PROJECT.md §2, if you need the detail.

Then: `git log --oneline -30` in this repo. Commit messages are the changelog.
