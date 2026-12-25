#!/usr/bin/env node
/**
 * Pre-Crime — Deployment Generator
 *
 * Reads a deployment manifest JSON and produces a fully scaffolded
 * LeedzEngine workspace: directories, MCP config, RSS config,
 * all 5 skill playbook files with tokens substituted, and doc stubs.
 *
 * Usage:
 *   node deploy.js --manifest <path/to/manifest.json> [--output <dir>]
 *
 * If --output is omitted, uses manifest.deployment.rootDir.
 *
 * No npm packages required — only Node.js built-ins.
 */

'use strict';

const fs            = require('fs');
const path          = require('path');
const { execSync }  = require('child_process');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args      = process.argv.slice(2);
const get       = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null; };
const noInstall = args.includes('--no-install');
const noDb      = args.includes('--nodb');   // ship no database file (build.bat -nodb)

const manifestArg = get('--manifest');
if (!manifestArg) {
  console.error('Usage: node deploy.js --manifest <manifest.json> [--output <dir>]');
  process.exit(1);
}

const manifestPath = path.resolve(manifestArg);
if (!fs.existsSync(manifestPath)) {
  console.error(`Manifest not found: ${manifestPath}`);
  process.exit(1);
}

const manifest   = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const outputArg  = get('--output');
const outputDir  = path.resolve(outputArg || manifest.deployment.rootDir);
const PRECRIME   = __dirname;
const TMPL       = path.join(PRECRIME, 'templates');
const DATA       = path.join(PRECRIME, 'data');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkdir(p) { fs.mkdirSync(p, { recursive: true }); }

function write(filePath, content) {
  mkdir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, 'utf8');
  console.log(`  ✓ ${path.relative(outputDir, filePath)}`);
}

function copyFile(src, dst) {
  mkdir(path.dirname(dst));
  fs.copyFileSync(src, dst);
  console.log(`  ✓ ${path.relative(outputDir, dst)}`);
}

// Recursively copy a directory, skipping noise (.git, venv, caches, scratch).
// Returns the number of files copied so the caller can report / FATAL on empty.
function copyDirFiltered(src, dst, skip = new Set()) {
  let n = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      n += copyDirFiltered(s, d, skip);
    } else if (entry.isFile()) {
      mkdir(path.dirname(d));
      fs.copyFileSync(s, d);
      n++;
    }
  }
  return n;
}

function substitute(content, tokens) {
  let out = content;
  for (const [k, v] of Object.entries(tokens)) {
    out = out.split(k).join(v);
  }
  return out;
}

function stripHtmlComments(content) {
  // Remove deployer CUSTOMIZATION NOTES blocks — not needed at runtime, pure token waste
  return content.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n');
}

function copyTemplate(tmplRel, outRel, tokens) {
  const src = path.join(TMPL, tmplRel);
  if (!fs.existsSync(src)) { console.warn(`  ⚠ template missing: ${tmplRel}`); return; }
  write(path.join(outputDir, outRel), stripHtmlComments(substitute(fs.readFileSync(src, 'utf8'), tokens)));
}

// ---------------------------------------------------------------------------
// Build token map from manifest
// ---------------------------------------------------------------------------

function buildTokens(m) {
  const s  = m.seller   || {};
  const p  = m.product  || {};
  const a  = m.audience || {};
  const o  = m.outreachRules     || {};
  const rs = m.relevanceSignals  || {};
  const ws = m.warmthScoring     || {};
  const ec = m.evaluatorCriteria || [];
  const d  = m.deployment        || {};

  // Audience
  const segments = a.segments || [];
  const audienceDesc  = segments.map(sg => `${sg.label} (${(sg.targetRoles||[]).join(', ')})`).join('; ') || '(define audience.segments in manifest)';
  const targetRoles   = [...new Set(segments.flatMap(sg => sg.targetRoles || []))].join(', ') || '(define targetRoles in manifest)';
  const allEvents     = [...new Set(segments.flatMap(sg => sg.events     || []))].join(', ') || '(define events in manifest)';

  // Seasonal windows summary
  const seasonalSummary = segments.flatMap(sg => (sg.seasonalWindows || []).map(sw =>
    `- **${sw.name}** (${sg.label}): outreach months ${(sw.months||[]).join(',')} — event ${(sw.event_months||[]).join(',')}, book ${sw.lead_weeks||'?'}w out`
  )).join('\n') || '- (define seasonalWindows in manifest)';

  // Differentiators
  const diffs = (p.differentiators || []).map((d, i) => `${i+1}. ${d}`).join('\n') || '(define product.differentiators in manifest)';

  // Relevance signals
  const relHigh   = (rs.high    || []).map(x => `- "${x}"`).join('\n') || '- (define relevanceSignals.high in manifest)';
  const relMedium = (rs.medium  || []).map(x => `- "${x}"`).join('\n') || '- (define relevanceSignals.medium in manifest)';
  const relTiming = (rs.timing  || []).map(x => `- "${x}"`).join('\n') || '- (define relevanceSignals.timing in manifest)';
  const relNot    = (rs.not     || []).map(x => `- ${x}`).join('\n')   || '- (define relevanceSignals.not in manifest)';

  // Factlet topics
  const factletRelevant = (m.factletTopics    || []).map(x => `- ${x}`).join('\n') || '- (define factletTopics in manifest)';
  const factletNot      = (m.factletNotTopics || []).map(x => `- ${x}`).join('\n') || '- (define factletNotTopics in manifest)';

  // Warmth scoring table
  let scoringTable = '(define warmthScoring.categories in manifest)';
  if (ws.categories && ws.categories.length) {
    const header = '| Category | Max | 0 | 1 | 2 |\n|----------|-----|---|---|---|';
    const rows   = ws.categories.map(c => {
      const cr = c.criteria || {};
      return `| **${c.name}** | ${c.max} | ${cr['0']||''} | ${cr['1']||''} | ${c.max > 1 ? (cr['2']||'—') : '—'} |`;
    }).join('\n');
    scoringTable = header + '\n' + rows;
  }
  const hardGates = (ws.hardGates || []).map(g => `- ${g}`).join('\n') || '- No email → warmthScore = 0';

  // Evaluator criteria
  let evalCriteria = '(define evaluatorCriteria array in manifest)';
  if (ec.length) {
    evalCriteria = ec.map((c, i) =>
      `### ${i+1}. ${c.name}\n${c.description}\n\nPASS: ${c.passExample || '(define)'}\n\nFAIL: ${c.failExample || '(define)'}`
    ).join('\n\n');
  }

  // Outreach rules
  const forbidden = (o.forbidden || []).map(f => `- "${f}"`).join('\n') || '- "I hope this finds you well"\n- "I\'m reaching out because"\n- "I would love the opportunity"';

  // FB sources
  const fbSources = (m.fbSources || []).join('\n') || '# Add Facebook page URLs here — one per line\n# Active, public pages only';

  // DB path
  const dbFile    = d.dbFile || `data/${(d.name || 'project').toLowerCase()}.sqlite`;
  const dbAbsPath = path.join(outputDir, dbFile);

  return {
    '{{DEPLOYMENT_NAME}}':        d.name || 'Unnamed',
    '{{SELLER_NAME}}':            s.name || '',
    '{{SELLER_COMPANY}}':         s.company || '',
    '{{SELLER_EMAIL}}':           s.email || '',
    '{{SELLER_WEBSITE}}':         s.website || '',
    '{{SELLER_PHONE}}':           s.phone || '',
    '{{PRODUCT_NAME}}':           p.name || '',
    '{{PRODUCT_DESCRIPTION}}':    p.description || '',
    '{{PRODUCT_DIFFERENTIATORS}}': diffs,
    '{{GEOGRAPHY}}':              p.geography || 'Not specified',
    '{{PRICING}}':                p.pricing || 'See seller',
    '{{AUDIENCE_DESCRIPTION}}':   audienceDesc,
    '{{TARGET_ROLES}}':           targetRoles,
    '{{ALL_EVENTS}}':             allEvents,
    '{{SEASONAL_WINDOWS}}':       seasonalSummary,
    '{{RELEVANT_SIGNALS_HIGH}}':  relHigh,
    '{{RELEVANT_SIGNALS_MEDIUM}}': relMedium,
    '{{TIMING_SIGNALS}}':         relTiming,
    '{{NOT_RELEVANT_TOPICS}}':    relNot,
    '{{FACTLET_RELEVANT_TOPICS}}': factletRelevant,
    '{{FACTLET_NOT_TOPICS}}':     factletNot,
    '{{WARMTH_SCORING_TABLE}}':   scoringTable,
    '{{WARMTH_HARD_GATES}}':      hardGates,
    '{{EVALUATOR_CRITERIA}}':     evalCriteria,
    '{{OUTREACH_MAX_WORDS}}':     String(o.maxWords || 150),
    '{{OUTREACH_TONE}}':          o.tone || 'confident, direct, human',
    '{{OUTREACH_OPEN_RULE}}':     o.openWith  || "Lead with THEIR world — never with your name or product name",
    '{{OUTREACH_CLOSE_RULE}}':    o.closeWith || "Close with a command, not a hope",
    '{{OUTREACH_FORBIDDEN}}':     forbidden,
    '{{FB_SOURCES_LIST}}':        fbSources,
    '{{RUN_MODE}}':               (m.bookingConfig && m.bookingConfig.runMode) || 'hybrid',
    '{{DB_RELATIVE_PATH}}':       dbFile.replace(/\\/g, '/'),
    '{{DB_ABS_PATH}}':            dbAbsPath.replace(/\\/g, '/'),
    '{{PROJECT_ROOT}}':           outputDir.replace(/\\/g, '/'),
    '{{TODAY}}':                  new Date().toISOString().split('T')[0],
  };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

console.log(`\nPre-Crime Deployment Generator`);
console.log(`Manifest : ${manifestPath}`);
console.log(`Output   : ${outputDir}\n`);

// 1. Create directory tree
const dirs = [
  outputDir,
  path.join(outputDir, 'data'),
  path.join(outputDir, 'DOCS'),
  path.join(outputDir, 'skills', 'fb-factlet-harvester'),
  path.join(outputDir, 'logs'),
  path.join(outputDir, 'server', 'mcp'),
  path.join(outputDir, 'server', 'prisma'),
  path.join(outputDir, 'rss', 'rss-scorer-mcp'),
  path.join(outputDir, 'reddit'),
  path.join(outputDir, 'ig'),
  path.join(outputDir, 'skills', 'reddit-factlet-harvester'),
  path.join(outputDir, 'skills', 'ig-factlet-harvester'),
  path.join(outputDir, 'skills', 'x-factlet-harvester'),
  path.join(outputDir, 'skills', 'source-discovery'),
  path.join(outputDir, 'tools'),
];
dirs.forEach(mkdir);
console.log('Directories created.');

// 2. Copy the built-in PRECRIME MCP server source into the generated workspace
const mcpSrc = path.join(PRECRIME, 'server', 'mcp', 'mcp_server.js');
const mcpDst = path.join(outputDir, 'server', 'mcp', 'mcp_server.js');
if (fs.existsSync(mcpSrc)) {
  copyFile(mcpSrc, mcpDst);
} else {
  console.warn(`  ⚠ MCP server source missing: ${mcpSrc}`);
  console.warn('    Copy server/mcp/mcp_server.js into the generated workspace manually.');
}

// 2.1 Local modules required by mcp_server.js at startup (classification, verify,
// value_prop, db, sourceStore, conductor). Without ALL of these the MCP server
// crashes on startup ("Cannot find module") and the :5179 extension never connects.
// Keep this list in sync with the require('./...') lines at the top of mcp_server.js.
// textSanitize.js, bounceSweep.js, chromeBridge.js added 2026-08-03: all three are
// require()d at runtime (saveClient -> textSanitize; mcp_server -> bounceSweep;
// conductor/browse -> chromeBridge) but were absent from this list, so every deploy
// shipped a tree that threw MODULE_NOT_FOUND on the first save / bounce poll / browse.
for (const mod of ['classification.js', 'value_prop.js', 'conductor.js', 'db.js', 'verify.js', 'sourceStore.js', 'dates.js', 'responses.js', 'runtime.js', 'find.js', 'share.js', 'toolDefs.js', 'factlets.js', 'GATE_PROMPT.json', 'LEED_PROMPT.json', 'logging.js', 'sessionLog.js', 'recycler.js', 'judge.js', 'saveClient.js', 'factletMatch.js', 'sourceQueue.js', 'textSanitize.js', 'bounceSweep.js', 'chromeBridge.js', 'workerManifest.js', 'promptLoader.js', 'urlLedger.js', 'planLog.js', 'spend.js', 'gmailState.js', 'rebook.js', 'DailyPlanner.js']) {
  const src = path.join(PRECRIME, 'server', 'mcp', mod);
  if (fs.existsSync(src)) {
    copyFile(src, path.join(outputDir, 'server', 'mcp', mod));
  } else {
    console.error(`  ✗ FATAL: server/mcp/${mod} missing — mcp_server.js requires it and will not start`);
    process.exit(1);
  }
}

// 2.0b Copy server/mcp/reasons/ (REASON_PROMPT.json used by DailyPlanner.js).
{
  const rs = path.join(PRECRIME, 'server', 'mcp', 'reasons');
  if (!fs.existsSync(rs)) { console.error('  ✗ FATAL: server/mcp/reasons/ missing'); process.exit(1); }
  for (const f of fs.readdirSync(rs)) copyFile(path.join(rs, f), path.join(outputDir, 'server', 'mcp', 'reasons', f));
}

// 2.1a Copy server/mcp/workers/ (procedural in-process workers). mcp_server.js requires
// ./workers/last30daysTopics and ./workers/Last30DaysWorker for the in-process LAST_30_DAYS
// path; without them the server crashes on startup. Whole dir so future workers ship too.
const workersSrc = path.join(PRECRIME, 'server', 'mcp', 'workers');
const workersDst = path.join(outputDir, 'server', 'mcp', 'workers');
if (fs.existsSync(workersSrc)) {
  const wn = copyDirFiltered(workersSrc, workersDst);
  console.log(`  + server/mcp/workers/ (${wn} file(s))`);
} else {
  console.error('  ✗ FATAL: server/mcp/workers/ missing — mcp_server.js requires it and will not start');
  process.exit(1);
}

// 2a. Copy gmail MCP server (mcp_gmail.js + gmail_mcp_config.json).
// Provides gmail_send tool. Receives OAuth token from Chrome extension on port 3001.
const gmailSrc    = path.join(PRECRIME, 'server', 'mcp', 'mcp_gmail.js');
const gmailDst    = path.join(outputDir, 'server', 'mcp', 'mcp_gmail.js');
const gmailCfgSrc = path.join(PRECRIME, 'server', 'mcp', 'gmail_mcp_config.json');
const gmailCfgDst = path.join(outputDir, 'server', 'mcp', 'gmail_mcp_config.json');
if (fs.existsSync(gmailSrc)) {
  copyFile(gmailSrc, gmailDst);
} else {
  console.warn(`  ⚠ mcp_gmail.js missing: ${gmailSrc}`);
  console.warn('    Gmail send will be unavailable in the deployment.');
}
if (fs.existsSync(gmailCfgSrc)) {
  copyFile(gmailCfgSrc, gmailCfgDst);
} else {
  console.warn(`  ⚠ gmail_mcp_config.json missing: ${gmailCfgSrc}`);
}

// 2b. (removed) sync-config.js retired -- runtime config is now an in-memory
// struct built at server startup from VALUE_PROP.md + precrime_config.json.

// 2c. Copy server/package.json
const pkgSrc = path.join(PRECRIME, 'server', 'package.json');
const pkgDst = path.join(outputDir, 'server', 'package.json');
if (fs.existsSync(pkgSrc)) {
  copyFile(pkgSrc, pkgDst);
} else {
  console.warn(`  ⚠ server/package.json missing: ${pkgSrc}`);
}

// 2d. Copy server/prisma/schema.prisma
// NOTE (SCHEMA unification 2026-07-20): server/prisma/schema.prisma is a marked
// COPY of the canonical schema at C:\Users\Scott\Desktop\WKG\SCHEMA\schema.prisma.
// Runtime DB access goes through the shared leedz-db package (server/mcp/db.js
// requires it; LEEDZ_DB_PATH env var overrides the location on a target machine
// where the WKG\SCHEMA path differs). See SCHEMA\PLAN.md.
const schemaSrc = path.join(PRECRIME, 'server', 'prisma', 'schema.prisma');
const schemaDst = path.join(outputDir, 'server', 'prisma', 'schema.prisma');
if (fs.existsSync(schemaSrc)) {
  copyFile(schemaSrc, schemaDst);
} else {
  console.warn(`  ⚠ server/prisma/schema.prisma missing: ${schemaSrc}`);
}

// 2d.1 Copy server/config/precrime_config.js — runtime config loader (required by mcp_server.js)
const cfgLoaderSrc = path.join(PRECRIME, 'server', 'config', 'precrime_config.js');
const cfgLoaderDst = path.join(outputDir, 'server', 'config', 'precrime_config.js');
if (fs.existsSync(cfgLoaderSrc)) {
  copyFile(cfgLoaderSrc, cfgLoaderDst);
} else {
  console.error(`  ✗ FATAL: server/config/precrime_config.js missing — mcp_server will not start`);
  process.exit(1);
}

// 2d.2 Copy scripts/bootstrap_config.js — regenerates .mcp.json / goose config from precrime_config.json
const bootSrc = path.join(PRECRIME, 'scripts', 'bootstrap_config.js');
const bootDst = path.join(outputDir, 'scripts', 'bootstrap_config.js');
if (fs.existsSync(bootSrc)) {
  copyFile(bootSrc, bootDst);
} else {
  console.warn(`  ⚠ scripts/bootstrap_config.js missing`);
}

// 2d.2b Copy scripts/preflight.js -- goose.bat runs it before launch (Chrome bridge, Gmail, LLM credit).
// FATAL if missing: a launcher that calls a script the build did not ship fails on every start.
const pfSrc = path.join(PRECRIME, 'scripts', 'preflight.js');
const pfDst = path.join(outputDir, 'scripts', 'preflight.js');
if (fs.existsSync(pfSrc)) {
  copyFile(pfSrc, pfDst);
} else {
  console.error(`  ✗ FATAL: scripts/preflight.js missing — goose.bat calls it and will fail on every launch`);
  process.exit(1);
}

// 2d.3 Ship precrime_config.json (starter with empty apiKey strings — user fills locally)
const cfgSampleSrc = path.join(PRECRIME, 'precrime_config.sample.json');
const cfgDst       = path.join(outputDir, 'precrime_config.json');
const cfgSampleDst = path.join(outputDir, 'precrime_config.sample.json');
if (fs.existsSync(cfgSampleSrc)) {
  copyFile(cfgSampleSrc, cfgSampleDst);
  if (!fs.existsSync(cfgDst)) {
    // Stamp deploymentName from manifest so the starter file matches this build
    const starter = JSON.parse(fs.readFileSync(cfgSampleSrc, 'utf8'));
    starter.deploymentName = manifest.deployment.name || starter.deploymentName || 'MyProject';
    starter.databaseFile   = manifest.deployment.dbFile || starter.databaseFile || 'data/myproject.sqlite';
    fs.writeFileSync(cfgDst, JSON.stringify(starter, null, 2));
    console.log('  ✓ precrime_config.json (starter — fill apiKeys before running)');
  }
} else {
  console.error('  ✗ FATAL: precrime_config.sample.json missing — cannot ship config file');
  process.exit(1);
}

// 2d.4 Ship token-report.js (per-worker-type token + cost report; reads goose's sessions.db).
const tokenReportSrc = path.join(PRECRIME, 'token-report.js');
if (fs.existsSync(tokenReportSrc)) {
  copyFile(tokenReportSrc, path.join(outputDir, 'token-report.js'));
  console.log('  + token-report.js');
} else {
  console.warn('  ⚠ token-report.js missing — token/cost report will be absent from the deploy');
}

// 2e. npm install + prisma generate in generated workspace
if (!noInstall) {
  console.log('\nInstalling server dependencies (npm install)...');
  try {
    execSync('npm install', { cwd: path.join(outputDir, 'server'), stdio: 'inherit' });
  } catch (e) {
    console.error('\nFATAL: npm install failed. Fix npm/Node and retry.');
    process.exit(1);
  }

  console.log('\nGenerating Prisma client (npx prisma generate)...');
  try {
    execSync('npx prisma generate', { cwd: path.join(outputDir, 'server'), stdio: 'inherit' });
  } catch (e) {
    console.error('\nFATAL: prisma generate failed. Check schema.prisma and retry.');
    process.exit(1);
  }
} else {
  console.log('\n[--no-install] Skipping npm install + prisma generate (run setup.bat on target)');
}

// 2f. Copy RSS scorer (index.js + package.json) and install its deps
const rssSrc    = path.join(PRECRIME, 'rss', 'rss-scorer-mcp', 'index.js');
const rssDst    = path.join(outputDir, 'rss', 'rss-scorer-mcp', 'index.js');
const rssPkgSrc = path.join(PRECRIME, 'rss', 'rss-scorer-mcp', 'package.json');
const rssPkgDst = path.join(outputDir, 'rss', 'rss-scorer-mcp', 'package.json');

if (fs.existsSync(rssSrc)) {
  copyFile(rssSrc, rssDst);
} else {
  console.warn(`  ⚠ RSS scorer source missing: ${rssSrc}`);
}
if (fs.existsSync(rssPkgSrc)) {
  copyFile(rssPkgSrc, rssPkgDst);
}

if (!noInstall) {
  console.log('\nInstalling RSS scorer dependencies (npm install)...');
  try {
    execSync('npm install', { cwd: path.join(outputDir, 'rss', 'rss-scorer-mcp'), stdio: 'inherit' });
  } catch (e) {
    console.warn('  ⚠ RSS npm install failed — run manually: cd rss/rss-scorer-mcp && npm install');
  }
} else {
  console.log('[--no-install] Skipping RSS npm install');
}

// 2g. Copy tools/ — explicit allowlist of files wired into the runtime
// (.mcp.json + templates/goose_config.template.yaml). Standalone harvesters
// (ig_harvest.py, reddit_harvest.py) and *.legacy.* files are excluded.
const ACTIVE_TOOLS = [
  'web_mcp.py',           // Chrome-only web search & page read MCP server (registered as `web`)
  'web_trim.py',          // imported by web_mcp.py at runtime
  'leedz_proxy_mcp.py'    // Leedz proxy MCP server (registered as `leedz`)
];
const toolsSrc = path.join(PRECRIME, 'tools');
if (fs.existsSync(toolsSrc)) {
  for (const toolFile of ACTIVE_TOOLS) {
    const srcPath = path.join(toolsSrc, toolFile);
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      console.error(`  ✗ FATAL: active tool missing from PRECRIME/tools/: ${toolFile}`);
      process.exit(1);
    }
    copyFile(srcPath, path.join(outputDir, 'tools', toolFile));
  }
} else {
  console.error('  ✗ FATAL: PRECRIME/tools/ directory missing');
  process.exit(1);
}

// 2h. Copy the last30days research tool (powers the LAST_30_DAYS worker via
// `python last30days/skills/last30days/scripts/last30days.py`). Pure-stdlib
// (pyproject dependencies = []), so no pip install — shipping the code is enough.
// Copy only the skills/ subtree (the runnable script + lib); skip .git/venv/
// caches/scratch/tests. FATAL if missing or empty — LAST_30_DAYS can't run without it.
const l30Src = path.join(PRECRIME, 'last30days', 'skills');
const l30Dst = path.join(outputDir, 'last30days', 'skills');
if (fs.existsSync(l30Src)) {
  const skip = new Set(['.git', 'venv', '.venv', '__pycache__', 'node_modules', 'TMP', '.pytest_cache']);
  const copied = copyDirFiltered(l30Src, l30Dst, skip);
  if (copied === 0) {
    console.error('  ✗ FATAL: PRECRIME/last30days/skills/ is empty — LAST_30_DAYS will not run');
    process.exit(1);
  }
  console.log(`  ✓ last30days/skills/ — ${copied} files (LAST_30_DAYS research tool)`);
} else {
  console.error(`  ✗ FATAL: PRECRIME/last30days/skills/ missing — LAST_30_DAYS worker cannot run`);
  process.exit(1);
}

// 3. Copy blank template DB — schema is already applied, no prisma db push needed at runtime
const dbFile = (manifest.deployment.dbFile || `data/${(manifest.deployment.name||'project').toLowerCase()}.sqlite`);
const dbDest = path.join(outputDir, dbFile);
mkdir(path.dirname(dbDest));
const blankDb = path.join(PRECRIME, 'data', 'blank.sqlite');
if (noDb) {
  console.log('  = no database shipped (--nodb)');
} else if (fs.existsSync(blankDb)) {
  fs.copyFileSync(blankDb, dbDest);
  console.log(`  ✓ ${dbFile} — blank DB with schema copied`);
} else {
  console.warn(`  ⚠ data/blank.sqlite not found — DB will need prisma db push at runtime`);
  console.log(`  ✓ data/ directory ready — ${dbFile} will need prisma db push`);
}

// 3. Build tokens
const tokens = buildTokens(manifest);

// 4a. (removed) DATABASE_URL is set as process.env by precrime.bat at runtime, not via server/.env.

// 4b. DB already shipped as blank.sqlite — no prisma db push needed.
// (Config-table seeding removed: there is no Config table. Identity comes from
//  DOCS/VALUE_PROP.md and LLM/runtime from precrime_config.json, both read into
//  an in-memory struct at server startup.)
if (!noInstall) {

  // 4c. Prune devDependencies (removes prisma CLI + its engine binaries — not needed at runtime)
  console.log('\nPruning devDependencies (npm prune --production)...');
  try {
    execSync('npm prune --production', { cwd: path.join(outputDir, 'server'), stdio: 'inherit' });
  } catch (e) {
    console.warn('  ⚠ npm prune failed — zip will be larger than necessary');
  }
} else {
  console.log('[--no-install] Skipping prisma db push + npm prune + configSeed (run setup.bat on target)');
}

// 4. Generate mcp_server_config.json (logging + MCP metadata only — DB path is set via DATABASE_URL env var by precrime.bat)
const mcpServerCfg = {
  mcp:     { name: `${manifest.deployment.name}-mcp`, version: '2.0.0', protocolVersion: '2025-06-18' },
  logging: { level: 'info', file: './mcp_server.log' }
};
write(path.join(outputDir, 'server', 'mcp', 'mcp_server_config.json'), JSON.stringify(mcpServerCfg, null, 2));

// 5. Generate .mcp.json
copyTemplate('mcp.json', '.mcp.json', tokens);

// 6. Generate rss_config.json (merge base template + manifest keywords)
// NOTE: feeds are loaded by the RSS server from data/sources/rss.md (deployment
// data), NOT from this JSON. Any `feeds` field here is ignored at runtime.
const baseRssCfgPath = path.join(TMPL, 'rss_config.json');
let rssCfg = JSON.parse(fs.readFileSync(baseRssCfgPath, 'utf8'));
const mc = manifest.rssConfig || {};
if (mc.additionalKeywords && mc.additionalKeywords.length) {
  rssCfg.keywords.global.push(...mc.additionalKeywords);
  rssCfg.keywords.global = [...new Set(rssCfg.keywords.global)];
}
write(path.join(outputDir, 'rss', 'rss-scorer-mcp', 'rss_config.json'), JSON.stringify(rssCfg, null, 2));

// 6b. Generate reddit_config.json (merge base template + manifest subreddits)
const baseRedditCfgPath = path.join(TMPL, 'reddit_config.json');
if (fs.existsSync(baseRedditCfgPath)) {
  let redditCfg = JSON.parse(fs.readFileSync(baseRedditCfgPath, 'utf8'));
  const rc = manifest.redditConfig || {};
  if (rc.additionalKeywords && rc.additionalKeywords.length) {
    redditCfg.globalKeywords.push(...rc.additionalKeywords);
    redditCfg.globalKeywords = [...new Set(redditCfg.globalKeywords)];
  }
  if (rc.subreddits && rc.subreddits.length) {
    redditCfg.subreddits.push(...rc.subreddits);
  }
  write(path.join(outputDir, 'reddit', 'reddit_config.json'), JSON.stringify(redditCfg, null, 2));
}

// 6c. Generate ig_config.json (merge base template + manifest igConfig)
const baseIgCfgPath = path.join(TMPL, 'ig_config.json');
if (fs.existsSync(baseIgCfgPath)) {
  let igCfg = JSON.parse(fs.readFileSync(baseIgCfgPath, 'utf8'));
  const ic = manifest.igConfig || {};
  if (ic.accounts && ic.accounts.length) {
    igCfg.accounts.push(...ic.accounts);
  }
  if (ic.hashtags && ic.hashtags.length) {
    igCfg.hashtags.push(...ic.hashtags);
  }
  write(path.join(outputDir, 'ig', 'ig_config.json'), JSON.stringify(igCfg, null, 2));
}

// 7. Copy + substitute skill templates
//
// Packaged set is the Planner/Worker/Judge/Presenter architecture only:
//   - init-wizard          (router)
//   - headless_flow        (Planner-driven orchestrator)
//   - url-loop / enrichment-agent / apply-factlet / show-hot-leedz   (one-Task workers)
//   - share-skill / outreach-drafter                                 (share/draft helpers)
//   - client-finder, shared/*                                        (helpers called by workers)
// Plus per-channel _sources.md / discovered_directories.md seed files that
// init-wizard.md Step 1.5 imports once at startup via pipeline.import_sources.
//
// Browser-channel SCRAPE_SOURCE workers (fb/ig/x): one-Task workers dispatched
// by channel from headless_flow / init-wizard. fb/ig need an interactive browser
// MCP; x has a Tavily fallback so it also runs headless. reddit needs no browser
// (handled by url-loop's default web branch), so it has no SKILL.md.
// last-30-days.md: LAST_30_DAYS seeder -- runs last30days on VALUE_PROP topics and
// feeds add_sources + factlets (see DOCS/wiki/concepts/recursive-loop.md).
//
// Intentionally NOT packaged (orphaned by the new architecture; only legacy
// docs referenced them):
//   marketplace_flow.md  hybrid_flow.md  outreach_flow.md
//   source-discovery.md (top-level skill)
//   client-seeder.md  draft-checker.md  relevance-judge.md  value-prop-validator.md
console.log('\nSkill playbooks:');
[
  ['skills/init-wizard.md',                   'skills/init-wizard.md'],
  ['skills/headless_flow.md',                 'skills/headless_flow.md'],
  ['skills/url-loop.md',                      'skills/url-loop.md'],
  ['skills/find-client-sources.md',           'skills/find-client-sources.md'],
  ['skills/discover-sources.md',              'skills/discover-sources.md'],
  ['skills/drill-down.md',                    'skills/drill-down.md'],
  ['skills/drill-container.md',               'skills/drill-container.md'],
  ['skills/enrichment-agent.md',              'skills/enrichment-agent.md'],
  ['skills/apply-factlet.md',                 'skills/apply-factlet.md'],
  ['skills/show-hot-leedz.md',                'skills/show-hot-leedz.md'],
  ['skills/share-skill.md',                   'skills/share-skill.md'],
  ['skills/outreach-drafter.md',              'skills/outreach-drafter.md'],
  ['skills/client-finder.md',                 'skills/client-finder.md'],
  ['skills/last-30-days.md',                  'skills/last-30-days.md'],
  ['skills/mine-reason.md',                   'skills/mine-reason.md'],
  ['skills/event-hunt.md',                    'skills/event-hunt.md'],
  ['skills/list-research.md',                 'skills/list-research.md'],
  // Browser-channel SCRAPE_SOURCE workers (dispatched by channel):
  ['skills/fb-factlet-harvester/SKILL.md',    'skills/fb-factlet-harvester/SKILL.md'],
  ['skills/ig-factlet-harvester/SKILL.md',    'skills/ig-factlet-harvester/SKILL.md'],
  ['skills/x-factlet-harvester/SKILL.md',     'skills/x-factlet-harvester/SKILL.md'],
  // Source lists are DEPLOYMENT DATA, not skill content: ship EMPTY placeholders
  // under data/sources/. Each deployment grows its own list (the server is the
  // sole writer and appends discoveries); the build never ships business-specific
  // sources and never overwrites a deployment's grown list. The runtime store
  // (server/mcp/sourceStore.js) reads data/sources/<channel>.md.
  ['skills/shared/booking-detect.md',        'skills/shared/booking-detect.md'],
  ['skills/shared/classify-contact.md',      'skills/shared/classify-contact.md'],
  ['skills/shared/factlet-rules.md',         'skills/shared/factlet-rules.md'],
].forEach(([src, dst]) => copyTemplate(src, dst, tokens));

// Source lists are DEPLOYMENT DATA the running system grows -- NEVER overwrite a populated one.
// A rebuild must not wipe the deployment's scrape queue (same class of bug as the VALUE_PROP
// clobber). Ship the empty placeholder ONLY when the target is absent or still has no URLs.
for (const ch of ['directory', 'rss', 'fb', 'ig', 'reddit', 'x', 'website', 'blog']) {
  const rel = `data/sources/${ch}.md`;
  const dstPath = path.join(outputDir, rel);
  let populated = false;
  try { populated = fs.existsSync(dstPath) && /^https?:\/\//m.test(fs.readFileSync(dstPath, 'utf8')); } catch (_) {}
  if (populated) console.log(`  = ${rel} preserved (has URLs — not overwritten)`);
  else copyTemplate(rel, rel, tokens);
}

// 8. Copy + substitute doc stubs.
// MCP_REWRITE.md is a historical engineering design doc and does NOT ship in the distribution.
// It lives in PRECRIME/templates/docs/ for source-tree reference only.
console.log('\nDocs:');
[
  ['docs/CLAUDE.md',       'DOCS/CLAUDE.md'],
  ['docs/SCORING.json',    'DOCS/SCORING.json'],
  ['docs/PROMPTS.json',    'DOCS/PROMPTS.json'],       // server-side LLM judge prompts (loaded at startup)
  ['docs/PEER_SOURCES.json','DOCS/PEER_SOURCES.json'], // topic->peer-source table + engagement knobs
  ['docs/SUMMARY.md',      'DOCS/SUMMARY.md'],
  ['docs/FOUNDATION.md',   'DOCS/FOUNDATION.md'],
].forEach(([src, dst]) => copyTemplate(src, dst, tokens));

// VALUE_PROP.md is USER-FILLED business config (pitch, signature, RATE, relevance signals),
// NOT code. Ship the blank template ONLY on a first deploy -- when the target is absent or still
// the unfilled "[YOUR ...]" placeholder. NEVER overwrite a filled-in one: a rebuild must not wipe
// the deployment's business config (this clobbered a live deployment on 2026-07-09).
const vpDst = path.join(outputDir, 'DOCS', 'VALUE_PROP.md');
const vpUnfilled = !fs.existsSync(vpDst) || /\[YOUR /i.test(fs.readFileSync(vpDst, 'utf8'));
if (vpUnfilled) {
  copyTemplate('docs/VALUE_PROP.md', 'DOCS/VALUE_PROP.md', tokens);
} else {
  console.log('  = DOCS/VALUE_PROP.md preserved (filled-in — not overwritten by deploy)');
}

// 8b. Write CLAUDE.md + GOOSE.md to workspace root (agents auto-load from cwd)
copyTemplate('CLAUDE.md', 'CLAUDE.md', tokens);
copyTemplate('GOOSE.md', 'GOOSE.md', tokens);

// 8c. (removed) .env / .env.sample no longer shipped — precrime_config.json is the sole user-facing config.

// 9. Create empty run log
write(path.join(outputDir, 'logs', 'ROUNDUP.md'),
  `# ${manifest.deployment.name} — Enrichment Run Log\n\nNo runs yet.\n`);

// ---------------------------------------------------------------------------
// Checklist
// ---------------------------------------------------------------------------
console.log(`
${'='.repeat(65)}
DEPLOYMENT READY — ${outputDir}
${'='.repeat(65)}

Next steps:
  1. Fill in DOCS/VALUE_PROP.md (drives draft quality + source discovery)
  2. Review and tune skill files in skills/
  3. (Optional) Seed scrape sources by hand in data/sources/<channel>.md
     (directory|rss|fb|ig|reddit|x|website|blog) -- one URL per line. These
     grow automatically as DISCOVER_SOURCES + recursion find more.
  4. Unzip on target machine → cd precrime → precrime

${'='.repeat(65)}
`);
