/*
 * precrime_rss_scorer.js
 *
 * MCP Server for Pre-Crime Enrichment — RSS Article Scorer
 *
 * ONE tool: get_top_articles
 * - Fetches RSS feeds from configured sources
 * - Scores articles based on keyword matching
 * - Returns top N articles (URLs + metadata) for factlet evaluation
 *
 * NO DATABASE - Just scoring and URL delivery
 * Config: rss_config.json (generated from deployment manifest)
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import Parser from 'rss-parser';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load configuration (scoring params, keywords, blacklist)
const CONFIG = JSON.parse(readFileSync(join(__dirname, 'rss_config.json'), 'utf8'));
// Descriptive UA (2026-08-14, build item #2): reddit search feeds throttle the
// default 'rss-parser' UA hard (429). Reddit's own guidance: unique descriptive UA.
const parser = new Parser({ headers: { 'User-Agent': 'precrime-rss-scorer/1.0 (demand-sensing RSS reader)' } });

// Load feeds from the skill's human-editable source list.
// Single source of truth — never duplicate feed lists into JSON.
// Format per line: <url> | <name> | <category>   (# comments ignored)
function loadFeedsFromSkill() {
  // Source lists are deployment data now: data/sources/rss.md (was skills/...).
  const SOURCES_PATH = join(__dirname, '../../data/sources/rss.md');
  let raw;
  try {
    raw = readFileSync(SOURCES_PATH, 'utf8');
  } catch {
    return [];  // no feeds yet -- discovery will populate data/sources/rss.md
  }
  const feeds = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split('|').map(s => s.trim());
    if (parts.length < 1 || !parts[0]) continue;
    feeds.push({
      url: parts[0],
      name: parts[1] || parts[0],
      category: parts[2] || 'general',
      keywords: []  // per-feed keywords deprecated — global keywords handle scoring
    });
  }
  return feeds;
}
CONFIG.feeds = loadFeedsFromSkill();

// Approach A: scoring keywords are derived from VALUE_PROP.md at startup (the single source of
// truth) -- NOT a hardcoded list in rss_config.json. Edit VALUE_PROP.md, restart the scorer, and
// the keywords follow. Pulls the buying-occasion / audience / buyer terms straight from the doc.
// Falls back to rss_config.json's keywords.global only if VALUE_PROP is missing or too sparse.
function loadKeywordsFromValueProp() {
  try {
    const raw = readFileSync(join(__dirname, '../../DOCS/VALUE_PROP.md'), 'utf8');
    const after = raw.split(/^###\s+Audience Segments\s*$/mi)[1] || '';
    const block = after.split(/^#{1,6}\s/m)[0];               // stop at the next heading
    return block.split(/\r?\n/)
      .map(l => (l.match(/^\s*-\s+(.+?)\s*$/) || [])[1])       // bullet text only
      .filter(Boolean)
      // TERMS, not whole bullets (2026-11-28): "weddings and wedding receptions" or
      // "milestone birthdays (all ages)" never occur verbatim in an article, so every feed
      // scored ~0 and nothing passed the threshold. Split each bullet on "and"/"or",
      // drop parentheticals, singularize each word, dedupe. kwRe matches singular OR plural.
      .flatMap(s => s.toLowerCase().replace(/\([^)]*\)/g, ' ').split(/\s+and\s+|\s+or\s+|\s*&\s*/))
      .map(t => t.replace(/\s+/g, ' ').trim().split(' ').map(singular).join(' '))
      .filter(t => t.length >= 4 && !['state', 'county', 'city', 'local', 'father'].includes(t))
      .filter((t, i, arr) => arr.indexOf(t) === i);
  } catch { return []; }
}
function singular(w) {
  if (/[^aeiou]ies$/.test(w)) return w.slice(0, -3) + 'y';      // parties -> party
  if (/(ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);    // lunches -> lunch
  if (/[^su]s$/.test(w) && w.length > 4) return w.slice(0, -1);  // weddings -> wedding (not campus)
  return w;
}
// Whole-word, regex-safe matcher accepting each word's plural ("party" hits "parties",
// "prom" hits "proms" but never "promotion"; a "(" in a term is literal).
const kwRe = (kw) => new RegExp('\\b' + kw.toLowerCase().split(' ').map(w => {
  const e = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return /[^aeiou]y$/.test(w) ? e.slice(0, -1) + '(?:y|ies)' : e + '(?:s|es)?';
}).join('\\s+') + '\\b', 'gi');
const vpKeywords = loadKeywordsFromValueProp();
if (vpKeywords.length) CONFIG.keywords.global = vpKeywords;
CONFIG._keywordSource = vpKeywords.length ? 'VALUE_PROP.md' : 'rss_config.json fallback';

console.error('='.repeat(60));
console.error('Pre-Crime RSS Scorer MCP Server');
console.error('='.repeat(60));
console.error(`Feeds loaded from data/sources/rss.md: ${CONFIG.feeds.length}`);
console.error(`Global keywords (${CONFIG._keywordSource}): ${CONFIG.keywords.global.length}`);
console.error(`Relevance threshold: ${CONFIG.processing.relevanceThreshold} points`);
console.error('='.repeat(60));


function cleanAndTrim(content) {
  if (!content) return { trimmed: '', original: 0, final: 0 };

  const originalLength = content.length;
  let text = content;

  text = text.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  text = text.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');

  const boilerplatePatterns = [
    /follow us on (twitter|facebook|instagram|linkedin|social media)/gi,
    /subscribe to our (newsletter|channel|feed)/gi,
    /sign up for (our |the )?(newsletter|updates|email)/gi,
    /share this article/gi,
    /related articles?:/gi,
    /recommended for you/gi,
    /you may also like/gi,
    /advertisement/gi,
    /sponsored content/gi,
    /read more:/gi,
    /continue reading/gi,
    /click here to/gi,
    /\[ad_\d+\]/gi,
  ];

  boilerplatePatterns.forEach(pattern => { text = text.replace(pattern, ''); });

  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
             .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  text = text.replace(/\s+/g, ' ').trim();

  const charLimit = CONFIG.processing.contentCharLimit || 600;
  if (text.length > charLimit) {
    const cutPoint = text.lastIndexOf('.', charLimit);
    text = (cutPoint > charLimit * 0.8) ? text.substring(0, cutPoint + 1) : text.substring(0, charLimit);
  }

  return { trimmed: text, original: originalLength, final: text.length };
}


function filterAndScoreItems(items, feedConfig) {
  const nonVideoItems = items.filter(item => !(item.link || '').includes('-video'));

  const blacklist = CONFIG.blacklist || [];
  const nonDealsItems = nonVideoItems.filter(item => {
    const title = (item.title || '').toLowerCase();
    const link  = (item.link  || '').toLowerCase();
    return !blacklist.some(p => title.includes(p) || link.includes(p));
  });

  const oneYearAgo = new Date();
  oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
  const recentItems = nonDealsItems.filter(item => {
    if (!item.pubDate) return true;
    return new Date(item.pubDate) >= oneYearAgo;
  });

  const sc = CONFIG.scoring || {
    globalKeywordWeight: 1, feedKeywordWeight: 2, multiplier: 1,
    maxKeywordMatches: 5, recencyBonus: 10, fullContentBonus: 5
  };

  const scoredItems = recentItems.map(item => {
    const text = `${item.title} ${item.contentSnippet || ''}`.toLowerCase();
    let score = 0;

    (CONFIG.keywords?.global || []).forEach(kw => {
      const matches = Math.min((text.match(kwRe(kw)) || []).length, sc.maxKeywordMatches);
      score += matches * sc.globalKeywordWeight * sc.multiplier;
    });

    (feedConfig.keywords || []).forEach(kw => {
      const matches = Math.min((text.match(kwRe(kw)) || []).length, sc.maxKeywordMatches);
      score += matches * sc.feedKeywordWeight * sc.multiplier;
    });

    if (item.pubDate && (Date.now() - new Date(item.pubDate).getTime()) < 86400000) {
      score += sc.recencyBonus;
    }

    const hasFullContent = item.content && item.content.length > 500;
    if (hasFullContent) score += sc.fullContentBonus;

    let trimmedContent = undefined;
    let contentStats = null;
    if (hasFullContent) {
      const r = cleanAndTrim(item.content);
      trimmedContent = r.trimmed;
      contentStats = { original: r.original, final: r.final, reduction: Math.round((1 - r.final / r.original) * 100) };
    }

    return {
      url: item.link, title: item.title, pubDate: item.pubDate,
      feedName: feedConfig.name, category: feedConfig.category, score,
      snippet: (item.contentSnippet || '').substring(0, 200),
      hasFullContent, content: trimmedContent, contentStats
    };
  });

  return scoredItems.sort((a, b) => b.score - a.score);
}


async function fetchFeed(feedConfig) {
  try {
    return await parser.parseURL(feedConfig.url);
  } catch (error) {
    console.error(`Error fetching feed ${feedConfig.name}: ${error.message}`);
    return null;
  }
}


// When feedUrlOverride is a non-empty string, fetch ONLY that one feed and
// score it with the global keyword list (per-feed keywords deprecated). Lets
// the SCRAPE_SOURCE worker process one runtime-discovered feed at a time --
// the runtime queue is the markdown-backed source store (data/sources/rss.md),
// which the main server reads and is the sole writer to.
async function getTopArticles(limit = 6, feedUrlOverride = null) {
  const startTime = Date.now();
  const allArticles = [];
  const feedsToProcess = (feedUrlOverride && typeof feedUrlOverride === 'string')
    ? [{ url: feedUrlOverride, name: feedUrlOverride, category: 'override', keywords: [] }]
    : CONFIG.feeds;
  const totalFeeds = feedsToProcess.length;

  // Diagnostics — populated so the caller can tell WHY 0 articles came back
  // (threshold too high vs. feeds all fetch-failing vs. no feeds configured).
  const diag = {
    feedsTotal: totalFeeds,
    feedsFetched: 0,
    feedsFailed: 0,
    itemsSeen: 0,
    maxScoreSeen: 0,
    maxScoreTitle: null,
    maxScoreFeed: null
  };

  const modeLabel = feedUrlOverride ? `override feedUrl=${feedUrlOverride}` : 'configured feeds';
  console.error(`\nProcessing ${totalFeeds} feeds (${modeLabel}), target: ${limit} articles (threshold=${CONFIG.processing.relevanceThreshold})`);

  for (let i = 0; i < feedsToProcess.length; i++) {
    const feedConfig = feedsToProcess[i];
    try {
      console.error(`[${i+1}/${totalFeeds}] ${feedConfig.name}...`);
      // 2s gap between feeds (2026-08-14): several feeds now live on the same
      // host (reddit search feeds); back-to-back fetches trip its rate limit.
      if (i > 0) await new Promise(r => setTimeout(r, 2000));
      const feed = await fetchFeed(feedConfig);
      if (!feed) { diag.feedsFailed++; continue; }
      diag.feedsFetched++;

      const scoredItems = filterAndScoreItems(feed.items, feedConfig);
      diag.itemsSeen += scoredItems.length;

      // Track the single highest-scoring article across ALL feeds — even if it
      // doesn't clear the threshold. This is the #1 signal for tuning.
      if (scoredItems.length > 0 && scoredItems[0].score > diag.maxScoreSeen) {
        diag.maxScoreSeen  = scoredItems[0].score;
        diag.maxScoreTitle = (scoredItems[0].title || '').substring(0, 80);
        diag.maxScoreFeed  = feedConfig.name;
      }

      const relevantItems = scoredItems.filter(item => item.score >= CONFIG.processing.relevanceThreshold);
      allArticles.push(...relevantItems);

      console.error(`  ✓ ${relevantItems.length} above threshold (max=${scoredItems[0]?.score ?? 0})`);

      if (CONFIG.processing.earlyExitEnabled) {
        const top = allArticles.sort((a, b) => b.score - a.score).slice(0, CONFIG.processing.earlyExitCount);
        if (top.length >= CONFIG.processing.earlyExitCount &&
            top.every(a => a.score >= CONFIG.processing.earlyExitMinScore)) {
          console.error(`EARLY EXIT after ${i+1} feeds`);
          break;
        }
      }
    } catch (error) {
      diag.feedsFailed++;
      console.error(`  ✗ Error: ${error.message}`);
    }
  }

  const sorted = allArticles.sort((a, b) => b.score - a.score);
  const maxPerFeed = CONFIG.processing.maxArticlesPerFeed;
  let result = sorted;

  if (maxPerFeed) {
    const counts = {};
    result = sorted.filter(a => {
      counts[a.feedName] = (counts[a.feedName] || 0) + 1;
      return counts[a.feedName] <= maxPerFeed;
    });
  }

  const final = result.slice(0, limit);
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.error(`Done in ${elapsed}s — returning ${final.length} articles`);

  // When zero articles came back, print a concrete diagnostic line so the
  // caller can tell whether to lower the threshold, fix dead feeds, or
  // add keywords — instead of the generic "feeds may need new sources or
  // the MCP server may need a restart" guess.
  if (final.length === 0) {
    const threshold = CONFIG.processing.relevanceThreshold;
    console.error(`  ZERO_ARTICLES_DIAG: feeds=${diag.feedsFetched}/${diag.feedsTotal} fetched (${diag.feedsFailed} failed), items_scored=${diag.itemsSeen}, max_score=${diag.maxScoreSeen} (threshold=${threshold})`);
    if (diag.feedsTotal === 0) {
      console.error(`  LIKELY CAUSE: no feeds configured. Add entries to data/sources/rss.md and restart.`);
    } else if (diag.feedsFetched === 0) {
      console.error(`  LIKELY CAUSE: every feed failed to fetch. Check network, or feed URLs may have moved. See errors above.`);
    } else if (diag.itemsSeen === 0) {
      console.error(`  LIKELY CAUSE: feeds fetched but returned no items. Feeds may be empty or blocked by blacklist/recency filter.`);
    } else if (diag.maxScoreSeen < threshold) {
      console.error(`  LIKELY CAUSE: threshold too high. Top article scored ${diag.maxScoreSeen} ("${diag.maxScoreTitle}" from ${diag.maxScoreFeed}). Lower relevanceThreshold in rss_config.json or expand keywords.global.`);
    } else {
      console.error(`  LIKELY CAUSE: unknown — items passed threshold during loop but none survived maxArticlesPerFeed filter.`);
    }
  }

  // Attach diag to the array as a non-enumerable property for the MCP response
  Object.defineProperty(final, '_diag', { value: diag, enumerable: false });
  return final;
}


const server = new Server(
  { name: 'precrime-rss-scorer', version: '2.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'get_top_articles',
    description: 'Get top scored RSS articles. Optional args: limit (number, default 6); feedUrl (string -- when present, fetch and score only that ONE feed instead of the configured list, used by the SCRAPE_SOURCE worker for runtime-discovered RSS Sources). Any extra args are ignored.',
    inputSchema: {
      type: 'object',
      properties: {
        limit:   { type: 'number',  description: 'Max articles to return (default 6).' },
        feedUrl: { type: 'string',  description: 'When set, fetch only this single feed. Lets the SCRAPE_SOURCE worker scrape one Source.channel="rss" row from the SQLite Source queue.' }
      },
      additionalProperties: true
    }
  }]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'get_top_articles') {
   try {
    const args = request.params.arguments || {};
    const rawLimit = args.limit;
    const limit = Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0 ? Number(rawLimit) : 6;
    const feedUrlOverride = (typeof args.feedUrl === 'string' && args.feedUrl.trim()) ? args.feedUrl.trim() : null;
    const articles = await getTopArticles(limit, feedUrlOverride);
    // If no articles came back, include the diag hint in the response so the
    // agent can report a specific cause rather than guessing "feeds may need
    // new sources or the MCP server may need a restart".
    if (articles.length === 0 && articles._diag) {
      const d = articles._diag;
      const threshold = CONFIG.processing.relevanceThreshold;
      let cause;
      if (d.feedsTotal === 0)           cause = 'no feeds configured (edit data/sources/rss.md)';
      else if (d.feedsFetched === 0)    cause = `all ${d.feedsTotal} feeds failed to fetch`;
      else if (d.itemsSeen === 0)       cause = 'feeds fetched but produced no items (blacklist or recency filter rejected all)';
      else if (d.maxScoreSeen < threshold) cause = `threshold too high — top article scored ${d.maxScoreSeen} (threshold=${threshold}). Lower relevanceThreshold in rss_config.json.`;
      else                              cause = 'items passed threshold but were filtered by maxArticlesPerFeed';
      return { content: [{ type: 'text', text: JSON.stringify({
        articles: [],
        diag: { ...d, threshold, cause }
      }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(articles) }] };
   } catch (err) {
    return { content: [{ type: 'text', text: JSON.stringify({ articles: [], error: err.message || String(err) }) }] };
   }
  }
  return { content: [{ type: 'text', text: JSON.stringify({ articles: [], error: `Unknown tool: ${request.params.name}` }) }] };
});

const transport = new StdioServerTransport();
server.connect(transport);
console.error('Pre-Crime RSS Scorer MCP Server running');
