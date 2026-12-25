// ============================================================================
// factlets.js -- the in-process JUDGE CORE (scoring + promote-gate).
//
// Factlet freshness/demand scoring, client + booking target scoring, the single
// LLM promote-gate (judgeLeed/_llmComplete), and VALUE_PROP demand-term matching.
// Pure-ish: requires db/runtime/classification directly, no injected deps. The
// orchestration that drives these (judgeAffected, computeNearHotBookings) stays
// in mcp_server.js and calls this module by the same exported names.
// ============================================================================

const { prisma } = require('./db');
const { RUNTIME_CONFIG, VALUE_PROP, SCORING, PROMPTS } = require('./runtime');
const classification = require('./classification');
const { fillPrompt } = require('./promptLoader');
const GATE_PROMPT = require('./GATE_PROMPT.json');   // container-fit gate prompt: edit the JSON, not this file

let GENERIC_EMAIL_PREFIXES = new Set();

function isGenericEmail(email) {
    if (!email) return false;
    const prefix = email.split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
    return GENERIC_EMAIL_PREFIXES.has(prefix);
}


// =============================================================================
// SCORING POLICY LOADED FROM DOCS/SCORING.json AT STARTUP
// =============================================================================
// Single source of truth. Edit DOCS/SCORING.json (constants, gates, weights),
// restart the server. Nothing in this JS file hardcodes a scoring number.

const FACTLET_THRESHOLD = SCORING.factlet.threshold;
const FACTLET_POINTS_PER = SCORING.factlet.pointsPerFreshFactlet;
const DRAFT_THRESHOLD_CLIENT = SCORING.client.draftThreshold;
GENERIC_EMAIL_PREFIXES = new Set(SCORING.booking.genericEmailPrefixes || []);



function getFactletStaleDays() {
    return RUNTIME_CONFIG.factletStaleDays;
}

// Find live (non-stale) Factlet rows directly relevant to this Client (and optionally
// Booking) via content/source overlap. Excludes internal planner `reason:` rows so only
// real gathered evidence ("water in the glass") counts toward the dossier and judge.
async function findLiveFactletsForClient(client, staleDays, booking = null) {
    if (!client) return [];
    const cutoff = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000);
    const tokens = [];
    function addTok(s) {
        if (!s) return;
        const t = String(s).trim();
        if (t.length < 4) return;
        tokens.push(t.toLowerCase());
    }
    addTok(client.name);
    addTok(client.company);
    if (client.website) {
        try {
            const u = new URL(client.website.startsWith('http') ? client.website : 'https://' + client.website);
            addTok(u.hostname.replace(/^www\./, ''));
        } catch (_) { /* ignore unparseable */ }
    }
    if (booking) {
        if (booking.title && !/^\s*(\(seed\)|re-?engagement)/i.test(booking.title)) addTok(booking.title);
        if (booking.sourceUrl) addTok(booking.sourceUrl);
    }
    if (tokens.length === 0) return [];

    // Pull only fresh real evidence Factlets (exclude internal planner reason:* rows).
    const fresh = await prisma.factlet.findMany({
        where: { createdAt: { gte: cutoff }, NOT: { source: { startsWith: 'reason:' } } },
        orderBy: { createdAt: 'desc' },
        take: 500
    });
    return fresh.filter(f => {
        if (factletEventPassed(f)) return false;
        const hay = ((f.content || '') + ' ' + (f.source || '')).toLowerCase();
        return tokens.some(tok => hay.includes(tok));
    });
}

const VALUE_PROP_TOKEN_STOPWORDS = new Set([
    'about', 'after', 'again', 'against', 'also', 'and', 'because', 'before',
    'being', 'between', 'business', 'client', 'clients', 'company', 'could',
    'event', 'events', 'from', 'have', 'into', 'local', 'market', 'offer',
    'party', 'people', 'service', 'services', 'that', 'their', 'them', 'there',
    'these', 'they', 'this', 'through', 'vendor', 'vendors', 'were', 'what',
    'when', 'where', 'which', 'with', 'would', 'your'
]);

function normalizeDemandText(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function collectValuePropDemandTerms(booking, cfg) {
    const phrases = new Set();
    const tokens = new Set();

    function addPhrase(value) {
        const normalized = normalizeDemandText(value);
        if (!normalized || normalized.length < 4) return;
        phrases.add(normalized);
        for (const tok of normalized.split(/\s+/)) {
            if (tok.length >= 4 && !VALUE_PROP_TOKEN_STOPWORDS.has(tok)) tokens.add(tok);
        }
    }

    addPhrase(booking?.trade);
    addPhrase(cfg?.defaultTrade);

    const description = normalizeDemandText(cfg?.businessDescription);
    if (description) {
        for (const tok of description.split(/\s+/)) {
            if (tok.length >= 5 && !VALUE_PROP_TOKEN_STOPWORDS.has(tok)) tokens.add(tok);
        }
    }

    return { phrases: Array.from(phrases), tokens: Array.from(tokens) };
}

function factletMentionsValueProp(factlet, booking, cfg) {
    const terms = collectValuePropDemandTerms(booking, cfg);
    if (terms.phrases.length === 0 && terms.tokens.length === 0) return false;

    const hay = normalizeDemandText(`${factlet?.content || ''} ${factlet?.source || ''}`);
    if (!hay) return false;

    if (terms.phrases.some(phrase => hay.includes(phrase))) return true;

    let hits = 0;
    for (const tok of terms.tokens) {
        if (hay.includes(tok)) hits++;
        if (hits >= 2) return true;
    }
    return false;
}

// A factlet whose EVENT DATE has passed is dead evidence ("World Cup is over") and must
// score ZERO immediately -- age-decay alone let it keep points for staleDays (60d) after
// the event, which held dossierScore hot long after the opportunity died. Detection is
// conservative: only kill when the text carries a concrete, year-bearing date signal and
// the LATEST such reference is in the past (1-day grace). A month+day with NO year is
// ambiguous (could be the upcoming occurrence) -> never kill on it. No date signal -> keep.
const _FACTLET_MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function factletEventPassed(f) {
    const text = `${(f && f.content) || ''} ${(f && f.source) || ''}`;
    if (!text.trim()) return false;
    let latest = null;   // latest CONCRETE date reference (day- or month-level)
    const bump = (d) => { if (d && !isNaN(d.getTime()) && (!latest || d > latest)) latest = d; };
    let m;
    // month-name day[-endDay][, year] -- "June 14, 2026" / "Jul 4 2025" / "July 10-11, 2026"
    // (2026-08-08 World Cup incident: date RANGES like "July 18-19, 2026" previously
    // parsed as a year-less "July 18" and bailed, keeping dead Fan Zone factlets alive.)
    const mdRe = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?(?:,?\s*(20\d{2}))?\b/gi;
    while ((m = mdRe.exec(text)) !== null) {
        const day = parseInt(m[2], 10);
        if (day < 1 || day > 31) continue;
        if (!m[4]) return false;   // year-less date is ambiguous -> conservative: keep the factlet
        const endDay = m[3] ? parseInt(m[3], 10) : day;
        bump(new Date(parseInt(m[4], 10), _FACTLET_MON[m[1].slice(0, 3).toLowerCase()],
                      (endDay >= day && endDay <= 31) ? endDay : day));
    }
    // month-name year with NO day -- "in July 2026" -> the event window is that month;
    // dead once the month ends.
    const myRe = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(20\d{2})\b/gi;
    while ((m = myRe.exec(text)) !== null) {
        bump(new Date(parseInt(m[2], 10), _FACTLET_MON[m[1].slice(0, 3).toLowerCase()] + 1, 0));
    }
    // numeric m/d/yyyy -- e.g. "6/14/2026"
    const numRe = /\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g;
    while ((m = numRe.exec(text)) !== null) {
        const mon = parseInt(m[1], 10) - 1, day = parseInt(m[2], 10);
        if (mon >= 0 && mon < 12 && day >= 1 && day <= 31) bump(new Date(parseInt(m[3], 10), mon, day));
    }
    // bare year -- "World Cup 2025" -- FALLBACK ONLY, when no concrete date exists.
    // It used to bump unconditionally, so the "2026" inside "July 10-11, 2026"
    // dragged the deadline to Dec 31 and kept every finished 2026 event alive all year.
    if (!latest) {
        const yrRe = /\b(20\d{2})\b/g;
        while ((m = yrRe.exec(text)) !== null) bump(new Date(parseInt(m[1], 10), 11, 31));
    }
    if (!latest) return false;
    return latest.getTime() < Date.now() - 24 * 60 * 60 * 1000;
}

function computeFactletStats(factletRows, staleDays, opts = {}) {
    const now = Date.now();
    let score = 0;
    let freshCount = 0;
    let demandScore = 0;
    let demandFreshCount = 0;
    const demandFactletIds = [];
    for (const f of factletRows) {
        if (!f || !f.createdAt) continue;
        if (factletEventPassed(f)) continue;   // event over -> zero points, no demand credit
        const ageDays = (now - new Date(f.createdAt).getTime()) / (1000 * 60 * 60 * 24);
        const weight = Math.max(0, 1 - ageDays / staleDays);
        if (weight > 0) freshCount++;
        score += weight;

        if (weight > 0 && factletMentionsValueProp(f, opts.booking || null, opts.config || null)) {
            demandFreshCount++;
            demandScore += weight;
            if (f.id) demandFactletIds.push(f.id);
        }
    }
    return { score, count: factletRows.length, freshCount, demandScore, demandFreshCount, demandFactletIds };
}

function computeFactletPointScore(stats) {
    const demandPoints = SCORING.factlet.pointsPerDemandFactlet || (FACTLET_POINTS_PER * 3);
    const demandBonus = Math.max(0, demandPoints - FACTLET_POINTS_PER);
    return Math.round((stats.score * FACTLET_POINTS_PER) + (stats.demandScore * demandBonus));
}

async function computeClientScore(clientId, intelOverride, opts = {}) {
    // opts.client / opts.liveFactlets let a caller that ALREADY loaded this client and
    // its live factlets (computeBookingTargetScore) skip the duplicate findUnique +
    // factlet findMany. Standalone callers pass no opts -> full fetch. Behavior-identical:
    // nothing mutates the client row or factlet set between the caller's load and here.
    const client = opts.client || await prisma.client.findUnique({ where: { id: clientId } });
    if (!client) return null;

    const staleDays = await getFactletStaleDays();
    // Live Factlet relevance via cheap content/source overlap on the Client's
    // stable identifiers (name / company / website host). No join table.
    const liveFactlets = opts.liveFactlets || await findLiveFactletsForClient(client, staleDays);
    const cfg = RUNTIME_CONFIG;
    const fs = computeFactletStats(liveFactlets, staleDays, { config: cfg });

    const hasName         = !!(client.name && client.name.trim());
    const email           = (client.email || '').trim();
    const generic         = email ? isGenericEmail(email) : false;
    const hasDirectEmail  = !!(email && !generic);
    const contactGate     = hasName && hasDirectEmail;

    const intelScore    = (intelOverride !== null && intelOverride !== undefined) ? intelOverride : (client.intelScore || 0);
    const dossierScore  = intelScore + computeFactletPointScore(fs);
    const draftReady    = contactGate && dossierScore >= DRAFT_THRESHOLD_CLIENT;

    const updateData = { dossierScore, contactGate };
    if (intelOverride !== null && intelOverride !== undefined) updateData.intelScore = intelOverride;
    await prisma.client.update({
        where: { id: clientId },
        data:  updateData
    });

    let action = null;
    if (!draftReady) {
        if (!hasName)      action = 'CHASE_CONTACT: no named person.';
        else if (!email)   action = 'CHASE_CONTACT: no email.';
        else if (generic)  action = `CHASE_CONTACT: ${email} is a generic inbox. Find ${client.name}'s direct email.`;
        else               action = `THIN_DOSSIER: dossierScore ${dossierScore} < ${DRAFT_THRESHOLD_CLIENT}. Need more fresh relevant factlets.`;
    }

    return {
        targetType: 'client',
        targetId:   clientId,
        total:      dossierScore,
        shareReady: false,
        draftReady,
        components: {
            contactGate,
            intelScore,
            factletScore:      Math.round(fs.score * 100) / 100,
            factletCount:      fs.count,
            factletFreshCount: fs.freshCount,
            factletStaleDays:  staleDays,
            dossierScore,
            contactEmail:      email,
            contactGeneric:    generic
        },
        action
    };
}


// Generic one-shot LLM completion. Provider, base URL, and model are all
// configurable (Config.llmProvider / llmBaseUrl / llmModel) so deployments can
// point at OpenRouter and trial cheap models. Returns the text, or null on failure.
// LLM_TIMEOUT_MS: this call is AWAITED INLINE in the conductor's main dispatch loop
// (JUDGE_AFFECTED is not backgrounded -- it gates the planner). Node's fetch has NO
// default timeout, so an unresponsive endpoint would freeze the ENTIRE conductor --
// every claim, every spawn, every self-feed replan -- indefinitely behind this one
// call. Observed live 2026-07-13: 4 ready tasks (JUDGE_AFFECTED, SCRAPE_SOURCE x2,
// BOUNCE_SWEEP) sat unclaimed 24+ minutes with maxWorkers=10 wide open -- the
// dispatch loop had stalled on exactly this kind of unbounded call. Bounded here so
// a hung provider fails in 20s (existing catch -> null -> judgeLeed returns
// 'judge_unavailable'/brewing) instead of hanging the whole system forever.
// 30s (was 20s, 2026-08-06): reasoning models (gpt-oss-120b et al.) spend seconds
// thinking before the first output token even on fast providers; 20s produced
// steady spurious timeouts. Still bounded -- the inline-gating rationale above holds.
const LLM_TIMEOUT_MS = 30000;
// Per-role reasoning effort for OpenRouter (2026-08-10). Roles NOT listed default
// to 'low' -- correct for judge/gate/reason, which ask short questions and would
// otherwise spend their whole token budget thinking (see _llmComplete). The two
// long-form roles are listed explicitly:
//   draft -- the outreach email. Lowest volume in the system (user-triggered only,
//            a handful per session) and the ONLY output a customer ever reads, so
//            it gets the most thinking. Cheapest possible place to buy quality.
//   apply -- factlet/enrichment JSON. Structured extraction; needs enough room to
//            reason then emit valid JSON, which is exactly what it kept failing at.
// 2026-11-22: every role except draft now asks for reasoning OFF. deepseek-v4.1-flash at
// 'medium' spent all 2048 tokens thinking on a real apply prompt and returned EMPTY
// (finish=length, 2048 reasoning tokens) -> every APPLY_FACTLET "unparseable". With
// reasoning off: valid JSON in 3s, $0.0004. A model that cannot disable reasoning answers
// HTTP 400 ("Reasoning is mandatory") -- _llmComplete retries that once at 'low'.
const REASONING_EFFORT = { draft: 'high' };

// role (2026-08-06): optional key into cfg.llmModels ({judge, gate, apply, draft,
// reason} from precrime_config.json llm.models) so the ~150 one-word judge/gate
// calls per session can run a dirt-cheap model while long-form apply/draft keeps
// the good one. Unset roles fall back to cfg.llmModel -- behavior unchanged until
// the user fills the map.
async function _llmComplete(prompt, cfg, maxTokens = 64, role = null) {
    if (!cfg || !cfg.llmApiKey) return null;
    // The daily planner (role "reason") writes a long plan on a strong model: 30s is too short
    // (claude-opus-5.5 took ~30s, 2026-12-10). One call a day, so a long wait costs nothing.
    const timeoutMs = role === "reason" ? 180000 : LLM_TIMEOUT_MS;
    const provider = (cfg.llmProvider || 'anthropic').toLowerCase();
    // Model resolution is CONFIG-ONLY: llm.models.<role> override, else llm.model.
    // NO hardcoded fallback model (removed 2026-08-08) -- an unconfigured model is
    // a loud error, never a silent call to some model the user did not choose.
    const model = (role && cfg.llmModels && cfg.llmModels[role]) || cfg.llmModel || null;
    if (!model) {
        console.error(`[judge-llm] NO MODEL CONFIGURED -- set llm.model (or llm.models.${role || '<role>'}) in precrime_config.json. Refusing to guess a model.`);
        return null;
    }
    try {
        if (provider === 'anthropic') {
            const res = await fetch((cfg.llmBaseUrl || 'https://api.anthropic.com') + '/v1/messages', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-api-key': cfg.llmApiKey,
                    'anthropic-version': cfg.llmAnthropicVersion || '2023-06-01'
                },
                body: JSON.stringify({
                    model,
                    max_tokens: maxTokens,
                    messages: [{ role: 'user', content: prompt }]
                }),
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) { console.error(`[judge-llm] http ${res.status}`); return null; }
            const j = await res.json();
            return (j.content && j.content[0] && j.content[0].text || '').trim();
        }
        // openai-compatible (openai, openrouter, local). Append /v1/chat/completions
        // unless the configured base already ends in /v1 (avoids a double /v1).
        const base = (cfg.llmBaseUrl || 'https://api.openai.com').replace(/\/+$/, '');
        const url = /\/v1$/.test(base) ? base + '/chat/completions' : base + '/v1/chat/completions';
        const headers = { 'content-type': 'application/json', 'authorization': `Bearer ${cfg.llmApiKey}` };
        if (provider === 'openrouter') {
            headers['HTTP-Referer'] = 'https://www.theleedz.com';
            headers['X-Title'] = 'PRECRIME';
        }
        // REASONING-MODEL COMPAT (2026-08-06, gpt-oss-120b incident): on OpenRouter,
        // max_tokens caps TOTAL output INCLUDING hidden reasoning tokens. Callers here
        // pass tiny budgets sized for the visible answer (judge passes 24-64), so a
        // reasoning model burned the whole budget thinking and returned EMPTY/truncated
        // content -- every judge call "malformed", every apply truncated mid-JSON.
        // Two-part fix: floor the budget at 512 (non-reasoning models stop early; cost
        // unchanged), and ask for low reasoning effort (ignored by models without it).
        // REASONING EFFORT IS PER-ROLE (2026-08-10). 'low' used to be blanket-applied to
        // every OpenRouter call. That was right for the reason it was added -- judge/gate
        // ask a ONE-WORD question on a 24-64 token budget, and a reasoning model spent the
        // whole budget thinking and returned empty (the gpt-oss-120b incident) -- but it
        // was silently also applied to the two LONG-FORM roles. So the outreach writer was
        // a reasoning model instructed not to think, and `apply` (structured JSON) kept
        // coming back "unparseable": both were being starved, not misconfigured.
        // Short verdict roles stay cheap and fast; thinking roles get to think.
        const effort = REASONING_EFFORT[role] || 'off';
        // Reasoning tokens count toward max_tokens on OpenRouter, so raising effort
        // WITHOUT raising headroom just relocates the original bug -- the model thinks
        // until the budget is gone and the visible answer truncates mid-sentence. Each
        // effort tier carries its own floor; callers asking for more still win.
        const floor = effort === 'high' ? 4096 : (effort === 'medium' ? 2048 : 512);
        const body = {
            model,
            max_tokens: Math.max(maxTokens || 0, floor),
            messages: [{ role: 'user', content: prompt }],
            // DETERMINISTIC verdicts (2026-11-28): no temperature meant the provider default
            // (~1.0), so the same booking flipped hot/brewing between identical judge passes.
            // Draft keeps the default (wording variety is wanted there).
            ...(role === 'draft' ? {} : { temperature: 0 })
        };
        if (provider === 'openrouter') body.reasoning = effort === 'off' ? { enabled: false } : { effort };
        const post = () => fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
        let res = await post();
        if (res.status === 400 && effort === 'off' && provider === 'openrouter') {   // reasoning mandatory for this model
            body.reasoning = { effort: 'low' };
            res = await post();
        }
        if (!res.ok) { console.error(`[judge-llm] http ${res.status}`); return null; }
        const j = await res.json();
        return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '').trim();
    } catch (e) {
        console.error(`[judge-llm] error (${e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : 'error'}):`, e.message);
        return null;
    }
}

// The headless objective picks the LLM bar. Interactive (no single objective)
// uses the lower outreach bar so the user sees every candidate.
function bookingActionToMode(defaultBookingAction) {
    return defaultBookingAction === 'leedz_api' ? 'marketplace' : 'outreach';
}

// The ONLY LLM call in classification: the promote-gate from a procedurally
// hot-eligible booking to hot. Restored Water-in-a-Glass ontology (2026-12-14):
// feeds the reasoning model ALL gathered evidence -- live Factlets, Client.dossier,
// real past paid gigs, and Booking details -- so it determines whether the water
// level is high enough for promotion. Prompt lives in DOCS/PROMPTS.json.
async function judgeLeed(vp, dossier, booking, mode, cfg, evidence = {}) {
    if (!cfg || !cfg.llmApiKey) return { state: 'brewing', reason: 'no_llm_key' };
    const modeGuidance = (PROMPTS.judgeMode && (PROMPTS.judgeMode[mode] || PROMPTS.judgeMode.outreach)) || '';
    const isoDate = booking.startDate ? new Date(booking.startDate).toISOString().slice(0, 10) : '';
    const stPredicted = String(booking.notes || '').includes('[predicted:startTime]');
    const cleanNotes = String(booking.notes || '').replace(/\s*\[judge:[^\]]*\]/g, '').trim();
    const bookingLine = `title ${booking.title || ''} | date ${isoDate} | startTime ${booking.startTime || ''}${stPredicted ? ' (PREDICTED)' : ''} | location ${booking.location || ''} | trade ${booking.trade || ''} | notes ${cleanNotes.slice(0, 600)}`;
    const liveFactlets = Array.isArray(evidence.liveFactlets) ? evidence.liveFactlets : [];
    const pastGigs = Array.isArray(evidence.pastGigs) ? evidence.pastGigs : [];
    const factletText = liveFactlets.length
        ? liveFactlets.slice(0, 10).map(f => `- [${f.createdAt ? new Date(f.createdAt).toISOString().slice(0, 10) : '?'}] (${f.source || 'web'}): ${String(f.content || '').replace(/\s+/g, ' ').slice(0, 260)}`).join('\n')
        : '(none)';
    const historyText = pastGigs.length
        ? pastGigs.slice(0, 6).map(g => `- ${g.startDate ? new Date(g.startDate).toISOString().slice(0, 10) : '?'}: ${g.title || '(gig)'}${Number(g.totalAmount || 0) >= 26 ? ` ($${Math.round(Number(g.totalAmount))})` : ''}`).join('\n')
        : '(no past paid gigs on record)';
    const dossierStr = String(dossier || '').trim();
    const waterSummary = `Live factlets: ${liveFactlets.length} | Past paid gigs: ${pastGigs.length} | Dossier length: ${dossierStr.length} chars | Client: ${(evidence.clientLabel || '(unknown)')}`;
    const judgeVp = {
        trade: vp.trade, pitch: vp.pitch, buyerRoles: vp.buyerRoles,
        audienceSegments: vp.audienceSegments, notBuyer: vp.notBuyer,
        relevanceSignals: vp.relevanceSignals,
        geography: vp.geography || '',
        serviceZipPrefixes: vp.serviceZipPrefixes || []
    };
    const prompt = (PROMPTS.judge && Array.isArray(PROMPTS.judge.lines) ? PROMPTS.judge.lines.join('\n') : '')
        .replace('{valueProp}', JSON.stringify(judgeVp))
        .replace('{waterSummary}', waterSummary)
        .replace('{liveFactlets}', factletText)
        .replace('{pastHistory}', historyText)
        .replace('{dossier}', (dossierStr || '(empty dossier)').slice(-2500))
        .replace('{bookingLine}', bookingLine)
        .replace('{modeGuidance}', modeGuidance);

    const out = await _llmComplete(prompt, cfg, 160, 'judge');
    if (out === null) return { state: 'brewing', reason: 'judge_unavailable' };
    const word = out.trim().toLowerCase();
    if (word.startsWith('hot')) return { state: 'hot', reason: out.trim().slice(0, 220) };
    return { state: 'brewing', reason: out.trim().slice(0, 220) || 'judge_not_hot' };
}

// MAJORITY OF 3 (2026-11-28, Scott): identical judge passes disagreed on 4-6 of 22 borderline
// bookings even at temperature 0 (provider routing), so one call made hot a coin flip. Two
// calls in parallel; when they agree that is the verdict, otherwise a third breaks the tie.
// Unavailable votes never promote: an infra failure still ends brewing.
async function judgeLeedMajority(vp, dossier, booking, mode, cfg, evidence = {}) {
    const [a, b] = await Promise.all([
        judgeLeed(vp, dossier, booking, mode, cfg, evidence),
        judgeLeed(vp, dossier, booking, mode, cfg, evidence)
    ]);
    if (a.state === b.state) return a;
    const c = await judgeLeed(vp, dossier, booking, mode, cfg, evidence);
    const hot = [a, b, c].filter(v => v.state === 'hot');
    return hot.length >= 2 ? hot[0] : ([a, b, c].find(v => v.state !== 'hot') || c);
}

// CHEAP per-exhibitor fit gate for container expansion (call (a) of the two-tier drill).
// Before spending an EXPENSIVE DRILL_DOWN worker researching a scraped exhibitor, ask the
// LLM one short question: would THIS company plausibly buy VALUE_PROP at THIS show? ~24
// tokens out. Not-fit exhibitors are dismissed so zero research is wasted on them. Defaults
// to fit=false on any failure -- never spend the expensive drill on an unverified company.
// Returns { fit: boolean, reason: string }.
// Two-tier container gate, call (a): would THIS vendor/company plausibly buy VALUE_PROP
// at THIS event? Cheap in-process LLM (~24 tokens) so the EXPENSIVE spawned DRILL_DOWN
// worker (call (b)) only runs for a YES. Returns { fit, reason, decided }: `decided` is
// TRUE only when the LLM actually answered -- infra failures (no key / llm down / no
// company) return decided:false so callers can fail-closed on SPEND without dismissing
// the booking as a genuine no-fit.
async function judgeContainerFit(vp, company, show, cfg) {
    if (!cfg || !cfg.llmApiKey) return { fit: false, reason: 'no_llm_key', decided: false };
    if (!company) return { fit: false, reason: 'no_company', decided: false };
    // TOKEN DIET (2026-08-06): same diet judgeLeed got at line ~361 -- the old
    // full pretty-printed VP dump (~625 tokens, ~30% indentation) shipped the
    // signature, zip lists, and forbidden phrases into a YES/NO question, and a
    // long SERVICE AREA list pushed the actual fit criteria past the 2500 cut.
    // ~6 compact fields is everything a fit verdict uses (~60 tokens).
    const gateVp = {
        trade: vp.trade, pitch: vp.pitch, buyerRoles: vp.buyerRoles,
        audienceSegments: vp.audienceSegments, notBuyer: vp.notBuyer
    };
    const prompt = fillPrompt(GATE_PROMPT.lines, {
        gateVp:  JSON.stringify(gateVp),
        show:    show || '(event)',
        company: company
    });
    const out = await _llmComplete(prompt, cfg, 24, 'gate');
    if (out === null) return { fit: false, reason: 'fit_unavailable', decided: false };
    const word = out.trim().toLowerCase();
    // A DECIDED verdict requires the model to actually answer yes/no. An empty or ambiguous
    // completion is NOT a confident NO — a flaky/terse model response must never permanently
    // dismiss a booking. Only yes/no counts as decided; anything else is undecided, so the
    // caller skips the drill this round WITHOUT dismissing (fail-closed on spend, not on data).
    if (word.startsWith('yes')) return { fit: true,  reason: out.trim().slice(0, 120), decided: true };
    if (word.startsWith('no'))  return { fit: false, reason: out.trim().slice(0, 120), decided: true };
    return { fit: false, reason: word ? ('unclear: ' + out.trim().slice(0, 100)) : 'empty_response', decided: false };
}

// Planner-facing convenience: gate a container-spawned vendor booking using the loaded
// VALUE_PROP + RUNTIME_CONFIG, so callers don't thread the LLM plumbing (mirrors how
// computeBookingTargetScore owns its own cfg). Keeps every LLM detail inside factlets.js.
async function gateContainerVendor(company, show) {
    return judgeContainerFit(VALUE_PROP, company, show, RUNTIME_CONFIG);
}

async function computeBookingTargetScore(bookingId, opts = {}) {
    const booking = await prisma.booking.findUnique({
        where: { id: bookingId },
        include: { client: true }
    });
    if (!booking) return null;

    const client = booking.client;
    const cfg = RUNTIME_CONFIG;
    const staleDays = getFactletStaleDays();

    // WATER-IN-A-GLASS RESTORATION (2026-12-14): load all fresh, non-expired Factlets
    // relevant to this Client or Booking PLUS the Client's real past paid gigs, and hand
    // them straight to the reasoning Judge so Factlets directly drive promotion.
    const liveFactlets = client ? await findLiveFactletsForClient(client, staleDays, booking) : [];
    const fs = computeFactletStats(liveFactlets, staleDays, { booking, config: cfg });
    const pastGigs = client ? await prisma.booking.findMany({
        where: { clientId: client.id, status: 'booked', startDate: { lt: new Date() } },
        orderBy: { startDate: 'desc' },
        take: 6,
        select: { title: true, startDate: true, totalAmount: true }
    }) : [];

    // Procedural classification first (deterministic, no LLM): cold / brewing /
    // hot_eligible. See DOCS/CLASSIFICATION.md and classification.js.
    const futureMinHours = (SCORING.classification && SCORING.classification.futureMinHours) ?? 12;
    const mode = bookingActionToMode(cfg && cfg.defaultBookingAction);
    const defaultTrade = (VALUE_PROP && VALUE_PROP.trade) || (cfg && cfg.defaultTrade) || '';
    const proc = classification.classify(client, booking, {
        futureMinHours, mode, defaultTrade,
        allowReshare: !!opts.allowReshare,
        genericEmailPrefixes: (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [],
        bannedTerms: (VALUE_PROP && VALUE_PROP.bannedTerms) || [],
        serviceZipPrefixes: (VALUE_PROP && VALUE_PROP.serviceZipPrefixes) || [],
        earliestBookingDate: (VALUE_PROP && VALUE_PROP.earliestBookingDate) || '',
        latestBookingDate: (VALUE_PROP && VALUE_PROP.latestBookingDate) || '',
        orgNameTokens: (SCORING.classification && SCORING.classification.orgNameTokens) || [],
        recontactAfterDays: require('./gmailState').followUpConfig().recontactAfterDays
    });

    let status = proc.state === 'hot_eligible' ? 'brewing' : proc.state;
    let reason = proc.reason || (proc.missing && proc.missing.length ? `missing: ${proc.missing.join(', ')}` : null);
    let judgeTag = null;

    // Hard disproof veto (code, not prose): if the booking's own notes explicitly state
    // there is NO demand evidence or NO outside vendors, never promote to hot.
    const DISPROOF_RE = /\b(no outside vendors?|no vendor booths?|staff[- ]run only|no direct .{0,25}hiring evidence|no demand evidence found|does not hire outside)\b/i;
    const rawNotes = String(booking.notes || '').replace(/\s*\[judge:[^\]]*\]/g, '');
    if (proc.state === 'hot_eligible' && DISPROOF_RE.test(rawNotes)) {
        status = 'brewing';
        reason = 'disproof_in_notes: record states no outside vendors or no demand evidence';
        judgeTag = `[judge: brewing] ${reason}`;
    } else if (proc.state === 'hot_eligible') {
        const clientLabel = [client && client.name, client && client.company].filter(Boolean).join(' / ');
        const verdict = await judgeLeedMajority(VALUE_PROP, (client && client.dossier) || '', booking, mode, cfg, {
            liveFactlets, pastGigs, clientLabel
        });
        status = verdict.state;          // 'hot' or 'brewing'
        reason = verdict.reason || reason;
        judgeTag = `[judge: ${status}] ${String(reason || '').slice(0, 180)}`;
    }

    if (client) await computeClientScore(client.id, null, { client, liveFactlets });

    // Persist status change (and judge verdict tag when status changed or first judged).
    if (opts.writeStatus !== false && status !== booking.status) {
        const updateData = { status };
        if (judgeTag) {
            const baseNotes = rawNotes.trim();
            updateData.notes = baseNotes ? `${baseNotes} ${judgeTag}`.slice(0, 2000) : judgeTag;
        }
        await prisma.booking.update({ where: { id: bookingId }, data: updateData });
    }

    return {
        targetType: 'booking',
        targetId:   bookingId,
        status,
        reason,
        components: {
            procedural:        proc,
            factletCount:      fs.count,
            factletFreshCount: fs.freshCount,
            factletStaleDays:  staleDays
        }
    };
}

// Token-free procedural state for a booking: just the deterministic classify() gates
// (real future date, venue+zip, real NAMED non-generic contact, not acted-on), with NO
// LLM call and NO DB write. Returns the procedural verdict
//   { state: 'cold' | 'brewing' | 'hot_eligible', missing[] }.
// Caller passes the already-loaded booking + its client (avoids a fetch). This is the
// cheap half of computeBookingTargetScore -- the procedural rescore uses it to DEMOTE
// hot bookings that no longer pass the gates (legacy/mis-scored cleanup) without paying
// for the LLM promote-judge. It never returns 'hot' (only the LLM promotes hot_eligible).
function classifyBookingProcedural(booking, client) {
    const cfg = RUNTIME_CONFIG;
    const futureMinHours = (SCORING.classification && SCORING.classification.futureMinHours) ?? 12;
    const mode = bookingActionToMode(cfg && cfg.defaultBookingAction);
    const defaultTrade = (VALUE_PROP && VALUE_PROP.trade) || (cfg && cfg.defaultTrade) || '';
    return classification.classify(client, booking, {
        futureMinHours, mode, defaultTrade,
        genericEmailPrefixes: (SCORING.booking && SCORING.booking.genericEmailPrefixes) || [],
        bannedTerms: (VALUE_PROP && VALUE_PROP.bannedTerms) || [],   // banned categories are cold forever (retro-enforced in classify)
        serviceZipPrefixes: (VALUE_PROP && VALUE_PROP.serviceZipPrefixes) || [],   // out-of-area zips are cold forever (same choke point)
        earliestBookingDate: (VALUE_PROP && VALUE_PROP.earliestBookingDate) || '',  // VALUE_PROP TARGET DATES From
        latestBookingDate: (VALUE_PROP && VALUE_PROP.latestBookingDate) || '',      // VALUE_PROP TARGET DATES To
        orgNameTokens: (SCORING.classification && SCORING.classification.orgNameTokens) || [],
        recontactAfterDays: require('./gmailState').followUpConfig().recontactAfterDays   // contact is per cycle
    });
}

module.exports = {
    llmComplete: _llmComplete,
    isGenericEmail,
    getFactletStaleDays,
    findLiveFactletsForClient,
    computeClientScore,
    computeBookingTargetScore,
    judgeContainerFit,
    gateContainerVendor,
    classifyBookingProcedural,
    judgeLeed,
    judgeLeedMajority,
    bookingActionToMode,
    factletMentionsValueProp,
    factletEventPassed,
    collectValuePropDemandTerms,
    normalizeDemandText,
    VALUE_PROP_TOKEN_STOPWORDS,
};
