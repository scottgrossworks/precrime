// ============================================================================
// find.js -- read-only query handlers for the `find` MCP tool.
//
// Extracted from mcp_server.js. These are pure query/serialize handlers over
// Prisma; they hold no module state. Five mcp_server-local helpers are injected
// (logging, arg-summary, the save-or-terminate watchdog, factlet staleness, and
// live-factlet lookup) so this module stays decoupled from the server graph.
//
// Usage:
//   const { handleFind } = require('./find').createFindHandlers({
//     logInfo, summarizeToolArgs, enforceSessionWatchdog,
//     getFactletStaleDays, findLiveFactletsForClient,
//   });
// ============================================================================

const { prisma } = require('./db');
const { createErrorResponse, createSuccessResponse, createUserVisibleResponse, safeJson } = require('./responses');

function createFindHandlers(deps) {
    const {
        logInfo,
        summarizeToolArgs,
        enforceSessionWatchdog,
        getFactletStaleDays,
        findLiveFactletsForClient,
        lastRows,
    } = deps;

    async function handleFind(id, params) {
        const args = params.arguments || {};
        const action = args.action;

        logInfo(`find action=${action || '[missing]'} args=${JSON.stringify(summarizeToolArgs(args))}`);

        // 3-min save-or-terminate watchdog -- find is read-only, always check.
        const wd = await enforceSessionWatchdog(id);
        if (wd.terminated) return wd.errorResponse;

        switch (action) {
            case 'clients':  return await findClients(id, args);
            case 'bookings': return await findBookings(id, args, !params._worker);
            case 'factlets': return await findFactlets(id, args);
            case 'drafts':   return await findDrafts(id, args);
            default:
                return createErrorResponse(id, -32602, `Unknown find action: "${action}". Must be: clients, bookings, factlets, drafts.`);
        }
    }

    // TOKEN CAPS (2026-08-06): a find result lands in an LLM session transcript and
    // is RE-BILLED on every later turn of that session. Uncapped limits + full
    // unclipped rows (5-20KB dossiers) let one call pull 100k+ tokens into context.
    // Every limit is ceilinged at 50 and the fat text fields on full (summary:false)
    // rows are tail/head-clipped. dossierLimit=0 disables the dossier clip (same
    // contract as the next/save paths' clipClientForResponse).
    const capLimit = (v, dflt) => Math.min(Math.max(1, parseInt(v, 10) || dflt), 50);
    function clipFullClient(c, dossierLimit) {
        if (!c || typeof c !== 'object') return c;
        const dLim = (dossierLimit === undefined || dossierLimit === null) ? 2000 : Number(dossierLimit);
        if (dLim > 0 && typeof c.dossier === 'string' && c.dossier.length > dLim) c.dossier = '…' + c.dossier.slice(-dLim);
        if (typeof c.draft === 'string' && c.draft.length > 1500) c.draft = c.draft.slice(0, 1500) + '…';
        if (typeof c.clientNotes === 'string' && c.clientNotes.length > 600) c.clientNotes = c.clientNotes.slice(0, 600) + '…';
        return c;
    }

    // Shortest distance in days between two (month,day) pairs, ignoring year and
    // wrapping the year boundary (Dec 30 vs Jan 5 = 6, not 360). Reference year
    // 2001 (non-leap) sidesteps Feb 29 for every date except Feb 29 itself, which
    // Date() silently rolls into Mar 1 -- an acceptable one-day skew once every 4
    // years for a "within N days" proximity filter, not worth the added complexity.
    function dayOfYearUTC(mo, day) {
        return Math.round((Date.UTC(2001, mo - 1, day) - Date.UTC(2001, 0, 1)) / 86400000) + 1;
    }
    function cyclicMonthDayDistance(mo1, day1, mo2, day2) {
        const diff = Math.abs(dayOfYearUTC(mo1, day1) - dayOfYearUTC(mo2, day2));
        return Math.min(diff, 365 - diff);
    }

    async function findClients(id, args) {
        const filters = args.filters || {};
        const limit = capLimit(args.limit, 10);
        const useSummary = args.summary !== false;
        let where = {};

        if (filters.id) {
            where.id = filters.id;
        } else if (filters.search) {
            where.OR = [
                { name: { contains: filters.search } },
                { email: { contains: filters.search } },
                { company: { contains: filters.search } }
            ];
        } else {
            if (filters.name)    where.name    = { contains: filters.name };
            if (filters.email)   where.email   = filters.email;
            // filters.company uses fuzzy contains for general search.
            // Pass filters.exactCompany for dedup lookups that need exact (case-insensitive) match.
            if (filters.exactCompany) where.company = filters.exactCompany; // exact, SQLite LIKE is case-insensitive
            else if (filters.company) where.company = { contains: filters.company };
            if (filters.segment) where.segment = { contains: filters.segment };
        }

        if (filters.draftStatus) where.draftStatus = filters.draftStatus;

        // Client.source is the PROVENANCE key -- and the only DURABLE one: it is set
        // once at create and is NOT in pipelineSave's updatable clientFields, so no
        // later worker can overwrite it (segment CAN be overwritten). Filtering on it
        // is how a whole import cohort is recovered later, e.g.
        // find({action:"clients", filters:{source:"square:"}}) -> every Square customer.
        // Applied outside the id/search/else chain so it composes with any of them.
        if (filters.source) where.source = { contains: filters.source };

        if (filters.warmthScore !== undefined) {
            where.warmthScore = parseInt(filters.warmthScore, 10);
        } else if (filters.minWarmthScore !== undefined || filters.maxWarmthScore !== undefined) {
            where.warmthScore = {};
            if (filters.minWarmthScore !== undefined) where.warmthScore.gte = parseInt(filters.minWarmthScore, 10);
            if (filters.maxWarmthScore !== undefined) where.warmthScore.lte = parseInt(filters.maxWarmthScore, 10);
        }

        const queryOpts = { where, take: limit, orderBy: { dossierScore: 'desc' } };

        if (useSummary) {
            queryOpts.select = {
                id: true, name: true, company: true, segment: true,
                email: true, phone: true, website: true,
                dossierScore: true, contactGate: true, intelScore: true,
                warmthScore: true, draftStatus: true, lastEnriched: true, source: true,
                // WHAT THE CLIENT IS WORTH. Without this the summary answered "who is
                // this?" but never "what have they paid us / what are we chasing?" --
                // a client looked up by name showed no money at all. Newest 5 bookings,
                // four fields each: the money question answered in the same call.
                bookings: {
                    select: { id: true, title: true, status: true, startDate: true, totalAmount: true },
                    orderBy: { startDate: 'desc' },
                    take: 5
                }
            };
        }

        const clients = await prisma.client.findMany(queryOpts);
        if (!useSummary) clients.forEach(c => clipFullClient(c, args.dossierLimit));
        return createSuccessResponse(id, JSON.stringify(clients));
    }

    // remember=false for a worker (?scope=...): only the user's own tables set row numbers.
    async function findBookings(id, args, remember = true) {
        const filters = args.filters || {};
        const limit = capLimit(args.limit, 20);
        const where = {};

        let resolvedId = filters.id ? String(filters.id).trim() : '';
        const rowM = resolvedId.match(/^(?:row\s*|#)?(\d+)$/i);
        if (rowM && lastRows && Array.isArray(lastRows.ids)) {
            const idx = Number(rowM[1]) - 1;
            if (lastRows.ids[idx]) resolvedId = lastRows.ids[idx];
        }
        if (resolvedId)     where.id     = resolvedId;
        if (filters.status) where.status = filters.status;
        if (filters.trade)  where.trade  = filters.trade;
        // Provenance, same purpose as the Client filter above: "square:payment:" recovers
        // every imported payment record.
        if (filters.source) where.source = { contains: filters.source };
        if (filters.shared !== undefined) where.shared = !!filters.shared;
        if (filters.sharedTo) where.sharedTo = String(filters.sharedTo);
        if (filters.future === true) where.startDate = { gte: new Date() };
        if (filters.startDateGte) {
            where.startDate = Object.assign(where.startDate || {}, { gte: new Date(filters.startDateGte) });
        }
        if (filters.startDateLte) {      // "clients from 2024" = Gte 2024-01-01 + Lte 2024-12-31
            where.startDate = Object.assign(where.startDate || {}, { lte: new Date(filters.startDateLte + (String(filters.startDateLte).length === 10 ? 'T23:59:59Z' : '')) });
        }

        if (filters.search) {
            where.OR = [
                { title:       { contains: filters.search } },
                { description: { contains: filters.search } },
                { notes:       { contains: filters.search } },
                { location:    { contains: filters.search } },
                { client: { is: { name:    { contains: filters.search } } } },   // "search Snapchat" finds the client too
                { client: { is: { company: { contains: filters.search } } } },
                { client: { is: { email:   { contains: filters.search } } } }
            ];
        }

        // CALENDAR FILTERS (2026-08-07): "show me every Sept/Oct booking, any year"
        // and "what anniversaries are coming up" were UNANSWERABLE before this --
        // Prisma has no month/day-of-year predicate, so there was no tool call that
        // could satisfy the question. The model, given no way to answer, fabricated
        // three different wrong tables rather than saying so. Resolved in JS over a
        // lean {id,startDate} scan (cheap even at thousands of rows) so accuracy
        // never depends on the LLM doing date arithmetic in its head.
        //   monthIn: [9,10]              -- literal calendar month match, any year
        //   anniversaryWithinDays: N     -- within N days of TODAY's month/day,
        //                                    cyclic (wraps Dec->Jan), sorted soonest first
        // Not combinable with filters.id (a single-record lookup); calendar filters
        // are list queries by nature.
        if (!filters.id && ((Array.isArray(filters.monthIn) && filters.monthIn.length) || filters.anniversaryWithinDays != null)) {
            // CALENDAR QUERIES MEAN GIGS ACTUALLY WORKED (2026-11-20). These filters exist to
            // answer "which clients hired me in Nov/Dec" / "whose anniversary is coming up" --
            // the user's own history (and MINE_REASON's hunt for past buyers). Without a status
            // they returned every row in those months: asked for past Nov/Dec clients, the user
            // got 675 rows of which only 80 were gigs he worked; the rest were scraped
            // prospects (out-of-state comic-cons, expo exhibitors) presented as people who
            // hired him. Default to status 'booked' (a paid gig). Pass status to override.
            if (!filters.status) where.status = 'booked';
            const leanWhere = { ...where, startDate: { not: null } };
            const rows = await prisma.booking.findMany({ where: leanWhere, select: { id: true, startDate: true } });
            const wantMonths = new Set((filters.monthIn || []).map(m => parseInt(m, 10)));
            const withinDays = filters.anniversaryWithinDays != null ? Number(filters.anniversaryWithinDays) : null;
            const today = new Date();
            const todayMo = today.getUTCMonth() + 1, todayDay = today.getUTCDate();
            const scored = [];
            for (const r of rows) {
                const d = new Date(r.startDate);
                const mo = d.getUTCMonth() + 1, day = d.getUTCDate();
                const dist = cyclicMonthDayDistance(mo, day, todayMo, todayDay);
                const hit = (wantMonths.size && wantMonths.has(mo)) || (withinDays != null && dist <= withinDays);
                if (hit) scored.push({ id: r.id, mo, day, dist, t: d.getTime() });
            }
            // Anniversary mode: soonest first. Plain month mode: calendar order
            // (month, then day) so a "Sept/Oct" list reads chronologically.
            scored.sort((a, b) => (withinDays != null ? (a.dist - b.dist) : (a.mo - b.mo || a.day - b.day)) || a.t - b.t || (a.id < b.id ? -1 : 1));
            const totalMatched = scored.length;
            // Compact numbered table, so the whole list fits: up to 200 rows, not the 50 cap.
            const calLimit = Math.min(Math.max(1, parseInt(args.limit, 10) || 200), 200);
            const offset = Math.max(0, parseInt(args.offset, 10) || 0);   // next page: offset 200
            const orderedIds = scored.slice(offset, offset + calLimit).map(s => s.id);
            where.id = { in: orderedIds };
            const calRows = await prisma.booking.findMany({
                where,
                include: { client: { select: { id: true, name: true, company: true, email: true, phone: true, segment: true } } }
            });
            const byId = new Map(calRows.map(r => [r.id, r]));
            const ordered = orderedIds.map(i => byId.get(i)).filter(Boolean);
            // Truncation is now VISIBLE instead of silent (yesterday's limit cap
            // could otherwise hide it exactly the way it did here): append one
            // marker row rather than changing the response from array to object,
            // so every existing caller that iterates a bare array is unaffected.
            return createUserVisibleResponse(id, await numberedTable(ordered, totalMatched, offset, remember));
        }

        // PAST-CLIENT SEARCHES BY ANY CRITERIA (2026-11-21) get the same server-numbered
        // table as the month search: "clients from 2024", "corporate parties", "Pasadena".
        // Before, only monthIn was numbered; every other search returned JSON and the model
        // built its own table (renumbered, rows dropped). status 'booked' = the user's own
        // gigs; table:true forces it for any list. Worker lookups (hot/brewing/search by id)
        // keep the JSON they read.
        if (!filters.id && (where.status === 'booked' || args.table === true)) {
            const tblLimit = Math.min(Math.max(1, parseInt(args.limit, 10) || 200), 1000);
            const offset = Math.max(0, parseInt(args.offset, 10) || 0);
            const totalMatched = await prisma.booking.count({ where });
            const ordered = await prisma.booking.findMany({
                where, orderBy: [{ startDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }], take: tblLimit, skip: offset,
                include: { client: { select: { id: true, name: true, company: true, email: true, phone: true, segment: true } } }
            });
            if (args.compact === true) return createSuccessResponse(id, compactPastClients(ordered, totalMatched, offset));
            return createUserVisibleResponse(id, await numberedTable(ordered, totalMatched, offset, remember));
        }

        const clientSelect = resolvedId
            ? { id: true, name: true, company: true, email: true, phone: true, website: true, segment: true, clientNotes: true, draftStatus: true, sentAt: true, dossier: true }
            : { id: true, name: true, company: true, email: true, phone: true, segment: true };
        const bookings = await prisma.booking.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: { client: { select: clientSelect } }
        });
        if (resolvedId && bookings.length === 0) {
            const client = await prisma.client.findUnique({
                where: { id: resolvedId },
                include: { bookings: { orderBy: { startDate: 'asc' }, take: 10 } }
            });
            if (client) {
                clipFullClient(client, args.dossierLimit);
                return createSuccessResponse(id, safeJson([client]));
            }
        }
        if (resolvedId) {
            for (const b of bookings) if (b.client) clipFullClient(b.client, args.dossierLimit);
        }
        return createSuccessResponse(id, safeJson(bookings));
    }

    // NUMBERED BY THE SERVER (2026-11-20). The user works these lists row by row
    // ("draft 6-10", "mark 1-5 sent"). The model used to renumber them itself and
    // silently dropped 11 of 41 rows, so "row 23" meant a different client each time.
    // Rows are now fixed here, with the ids, and shown verbatim.
    async function numberedTable(ordered, totalMatched, offset = 0, remember = true) {
            if (!ordered.length) return 'NO ROWS MATCH this search. Tell the user exactly that; do not invent rows.';
            const sentRows = await prisma.client.findMany({
                where: { id: { in: ordered.filter(r => r.clientId).map(r => r.clientId) } },
                select: { id: true, sentAt: true, draftStatus: true }
            });
            const sent = new Map(sentRows.map(c => [c.id, c]));
            const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
            const lines = ordered.filter(r => !r._truncated).map((r, i) => {
                r.row = offset + i + 1;
                const c = r.client || {}, s = sent.get(r.clientId) || {};
                const mail = !c.email || !String(c.email).includes('@') ? 'no email'
                    : (s.sentAt || s.draftStatus === 'sent') ? `contacted ${s.sentAt ? new Date(s.sentAt).toISOString().slice(0, 10) : ''}`.trim()
                    : 'ready';
                return `| ${r.row} | ${r.startDate ? new Date(r.startDate).toISOString().slice(0, 10) : ''} | ${cut(c.company && c.company !== c.name ? `${c.name || ""} (${c.company})` : c.name, 48)} | ${cut(r.title, 44)} | ${mail} | ${r.id} | ${r.clientId || ''} |`;
            });
            // Remember row -> bookingId so "draft rows 6-10" resolves on the SERVER (mcp_server
            // DRAFT_OUTREACH), never by the chat model re-reading the table.
            if (lastRows && remember) {
                if (offset === 0) lastRows.ids = [];
                for (const r of ordered.filter(x => !x._truncated)) lastRows.ids[r.row - 1] = r.id;
            }
            const last = offset + lines.length;
            const tail = totalMatched > last ? `\n${totalMatched} rows match; these are rows ${offset + 1}-${last}. Say "next rows" for more.` : '';
            // Printed to the user by the client itself (createUserVisibleResponse): table only.
            const table = `| # | Date | Client | Event | Email | bookingId | clientId |\n|---|---|---|---|---|---|---|\n${lines.join('\n')}${tail}`;
            // Table only: the old 58KB JSON dump is what made the model build its own,
            // shorter, wrong table. Details of any row: find bookings filters.id.
            return table;
    }

    // COMPACT (2026-12-13): the chat's research read of every past client. One line per client
    // (latest booking), the real email, no ids, not remembered for row-number drafting. The full
    // 7-column table of all 519 bookings filled the chat model's context and it quit early.
    function compactPastClients(ordered, totalMatched, offset) {
        const cut = (v, n) => { v = String(v || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
        const byClient = new Map();
        for (const r of ordered) {
            const k = r.clientId || r.id;
            const prev = byClient.get(k);
            if (!prev || (r.startDate && (!prev.startDate || r.startDate > prev.startDate))) byClient.set(k, r);
        }
        const lines = [...byClient.values()].map(r => {
            const c = r.client || {};
            const who = c.company && c.company !== c.name ? `${c.name || ''} (${c.company})` : (c.name || '');
            return `${r.startDate ? new Date(r.startDate).toISOString().slice(0, 10) : ''} | ${cut(who, 60)} | ${cut(r.title, 50)} | ${c.email || ''}`;
        });
        const last = offset + ordered.length;
        const tail = totalMatched > last ? `\n${totalMatched} bookings match; read the rest with offset=${last}.` : '';
        return `PAST CLIENTS (${lines.length}, one line each, latest booking): date | client (organization) | event | email\n${lines.join('\n')}${tail}`;
    }

    async function findFactlets(id, args) {
        const filters = args.filters || {};

        if (filters.id) {
            const factlet = await prisma.factlet.findUnique({ where: { id: filters.id } });
            return createSuccessResponse(id, JSON.stringify(factlet ? [factlet] : [], null, 2));
        }

        // If clientId is provided, return live Factlets relevant to that client via
        // cheap content/source overlap on name / company / website host. No join
        // table -- there is no longer a per-link "applied" pointer to read.
        // List responses are capped + content-clipped: factlet content can be 3KB
        // each and these lists were previously unbounded (no take at all).
        const clipF = f => ({ ...f, content: String(f.content || '').slice(0, 300) });
        if (filters.clientId) {
            const client = await prisma.client.findUnique({ where: { id: filters.clientId } });
            if (!client) {
                return createErrorResponse(id, -32602, `findFactlets: no client with id "${filters.clientId}".`);
            }
            const staleDays = await getFactletStaleDays();
            const factlets = await findLiveFactletsForClient(client, staleDays);
            return createSuccessResponse(id, JSON.stringify(factlets.slice(0, capLimit(args.limit, 25)).map(clipF)));
        }

        // Otherwise, global factlet query (queue checking)
        if (!filters.sinceTimestamp) {
            return createErrorResponse(id, -32602, 'factlets action requires filters.sinceTimestamp or filters.clientId.');
        }

        const factlets = await prisma.factlet.findMany({
            where: { createdAt: { gt: new Date(filters.sinceTimestamp) } },
            orderBy: { createdAt: 'asc' },
            take: capLimit(args.limit, 25)
        });
        return createSuccessResponse(id, JSON.stringify(factlets.map(clipF)));
    }

    async function findDrafts(id, args) {
        const limit = capLimit(args.limit, 10);
        const useSummary = args.summary !== false;
        const filters = args.filters || {};

        const where = { draftStatus: 'ready' };
        if (filters.minScore !== undefined) {
            where.dossierScore = { gte: parseInt(filters.minScore, 10) };
        }

        const queryOpts = {
            where,
            orderBy: { dossierScore: 'desc' },
            take: limit
        };

        if (useSummary) {
            queryOpts.select = {
                id: true, name: true, company: true, segment: true,
                email: true, dossierScore: true, contactGate: true,
                warmthScore: true, draftStatus: true, lastEnriched: true
            };
        }

        const clients = await prisma.client.findMany(queryOpts);
        if (!useSummary) clients.forEach(c => clipFullClient(c, args.dossierLimit));
        return createSuccessResponse(id, JSON.stringify(clients));
    }

    return { handleFind, findClients, findBookings, findFactlets, findDrafts };
}

module.exports = { createFindHandlers };
