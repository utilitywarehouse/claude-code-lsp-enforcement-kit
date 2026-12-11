#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { buildWarmupInstructions, buildFileWarmupCall } = require('./lib/lsp-suggestions');

/**
 * Build a copy-pasteable warmup call parametrized by the exact file the
 * agent is about to Read. This is project-agnostic: it uses the file path
 * from the hook input instead of guessing a symbol name from the filename,
 * so it works in any project regardless of export conventions.
 */
function buildConcreteCall(filePath) {
  const call = buildFileWarmupCall(filePath, '  ');
  if (!call) return '';
  return `\nCONCRETE CALL FOR THIS FILE (works in any project):\n${call}\n`;
}

const STATE_DIR = path.join(os.homedir(), '.claude', 'state');
const CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|vue|svelte|cpp|c|h|hpp)$/i;
const ALLOW_NON_CODE_EXT = /\.(md|txt|log|json|jsonc|yaml|yml|env|csv|toml|xml|sql|sh|css|scss|html|lock|ini|conf|cfg)$/i;
const ALLOW_CONFIG_PATTERNS = /(\.config\.|tsconfig|next\.config|vite\.config|webpack\.config|rollup\.config|babel\.config|jest\.config|vitest\.config|tailwind\.config|postcss\.config|eslint|prettier|package\.json|pnpm-lock|yarn\.lock)/i;
const ALLOW_PATH_PATTERNS = /(^|\/)(\.task|\.claude|\.git|node_modules|build|dist|out|public|scripts|docs?|knowledge-vault|supabase\/migrations|coverage|\.next|\.turbo|__tests__|__mocks__)(\/|$)/i;
const ALLOW_TEST_PATTERNS = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|py)$/i;

// Gate thresholds. Override per machine with LSP_FIRST_FREE_READS,
// LSP_FIRST_WARN_AT and LSP_FIRST_REQUIRE_NAV_2_AT (positive integers).
// Defaults leave room for a 2-3 file task (a component, its test, its
// index) to finish without LSP navigation, while a wider exploration still
// hits Gate 4/5.
function envInt(name, fallback) {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const FLAG_EXPIRY_MS = 24 * 60 * 60 * 1000;
const FREE_READS = envInt('LSP_FIRST_FREE_READS', 3);
const WARN_AT = envInt('LSP_FIRST_WARN_AT', FREE_READS + 1);
const REQUIRE_NAV_2_AT = envInt('LSP_FIRST_REQUIRE_NAV_2_AT', 8);
// A Read bounded to this many lines is a surgical view (the shape LSP
// navigation produces) and skips Gates 4/5 without counting as a free Read.
const SURGICAL_READ_MAX_LINES = 200;

// Bulk-read circuit breaker. Surgical mode (2+ nav calls) makes Reads
// unlimited and exempts many paths (.graphql, tests, mocks, scripts), so a
// loop reading thousands of files to "search" them passes every gate above.
// Block when more than BULK_MAX distinct files are Read (unbounded) within
// BULK_WINDOW_MS. Override with LSP_FIRST_BULK_READS / LSP_FIRST_BULK_WINDOW_S.
const BULK_MAX = envInt('LSP_FIRST_BULK_READS', 30);
const BULK_WINDOW_MS = envInt('LSP_FIRST_BULK_WINDOW_S', 120) * 1000;
const BULK_EXEMPT_PATH = /(^|\/)\.claude(\/|$)/;

function getReadLogPath() {
  const cwd = process.cwd();
  const hash = crypto.createHash('md5').update(cwd).digest('hex').slice(0, 12);
  return path.join(STATE_DIR, `lsp-reads-${hash}`);
}

// Append-only log ("<ms>\t<path>" per allowed Read): O_APPEND writes of a
// short line are atomic, so parallel hook processes (Promise.all of Reads)
// don't lose each other's entries the way a read-modify-write JSON would.
// Returns true when this Read must be blocked. Blocked Reads aren't logged,
// so the window drains once the agent stops.
function bulkReadExceeded(filePath) {
  const logPath = getReadLogPath();
  const cutoff = Date.now() - BULK_WINDOW_MS;
  let recent = [];
  try {
    recent = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
      .map(l => { const i = l.indexOf('\t'); return [Number(l.slice(0, i)), l.slice(i + 1)]; })
      .filter(([t]) => t >= cutoff);
  } catch {}
  const distinct = new Set(recent.map(([, p]) => p));
  if (!distinct.has(filePath) && distinct.size >= BULK_MAX) return distinct.size;
  try {
    ensureStateDir();
    // Rewrite pruned when the log grows, so it can't grow without bound.
    if (recent.length > BULK_MAX * 4) fs.writeFileSync(logPath, recent.map(([t, p]) => `${t}\t${p}\n`).join(''));
    fs.appendFileSync(logPath, `${Date.now()}\t${filePath}\n`);
  } catch {}
  return false;
}

function getFlagPath() {
  const cwd = process.cwd();
  const hash = crypto.createHash('md5').update(cwd).digest('hex').slice(0, 12);
  return path.join(STATE_DIR, `lsp-ready-${hash}`);
}

function ensureStateDir() {
  try { if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true }); } catch {}
}

function readFlag(fp) {
  try {
    if (!fs.existsSync(fp)) return null;
    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (Date.now() - (d.timestamp || 0) > FLAG_EXPIRY_MS) return null;
    return d;
  } catch { return null; }
}

function writeFlag(fp, flag) {
  try { ensureStateDir(); fs.writeFileSync(fp, JSON.stringify(flag)); } catch {}
}

function emitWarning(msg) { console.log(JSON.stringify({ systemMessage: msg })); }
function emitBlock(msg) { process.stderr.write(msg); process.exit(2); }

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { raw += d; });
process.stdin.on('end', () => {
  let data;
  try { data = JSON.parse(raw); } catch { process.exit(0); }
  if (data.tool_name !== 'Read') process.exit(0);

  // String coercion: non-string input would throw on .trim() and fail-open.
  const filePath = String(data.tool_input?.file_path ?? '').trim();
  if (!filePath) process.exit(0);

  // Runs before the exemptions below: graphql, tests, mocks etc. count too.
  const readLimit = Number(data.tool_input?.limit);
  const isBounded = Number.isFinite(readLimit) && readLimit > 0 && readLimit <= SURGICAL_READ_MAX_LINES;
  if (!isBounded && !BULK_EXEMPT_PATH.test(filePath)) {
    const n = bulkReadExceeded(filePath);
    if (n) {
      emitBlock(
        `⛔ LSP-FIRST BLOCK (Bulk read)\n\n` +
        `${n} distinct files were Read in the last ${BULK_WINDOW_MS / 1000}s. Don't read files to search them.\n` +
        `Instead:\n` +
        `  - Who uses a symbol: LSP findReferences (workspaceSymbol first if you have no position).\n` +
        `  - Text/completeness check: one LSP call naming the symbol, then Grep is allowed for it.\n` +
        `  - Only files you need: Read them one by one, or with a bounded limit (<= ${SURGICAL_READ_MAX_LINES} lines).\n` +
        `The window drains after ${BULK_WINDOW_MS / 1000}s without bulk reads.\n\n` +
        `Blocked: ${filePath}\n`
      );
    }
  }

  if (ALLOW_NON_CODE_EXT.test(filePath)) process.exit(0);
  if (ALLOW_CONFIG_PATTERNS.test(path.basename(filePath))) process.exit(0);
  if (ALLOW_PATH_PATTERNS.test(filePath)) process.exit(0);
  if (ALLOW_TEST_PATTERNS.test(filePath)) process.exit(0);
  if (!CODE_EXTENSIONS.test(filePath)) process.exit(0);

  const flagPath = getFlagPath();
  const flag = readFlag(flagPath);

  if (!flag || !flag.warmup_done) {
    const warmupLines = buildWarmupInstructions('  ').join('\n');
    const concrete = buildConcreteCall(filePath);
    emitBlock(
      `⛔ LSP-FIRST BLOCK (Gate 1 — Warmup Required)\n\n` +
      `Read on code file requires prior LSP warmup.\n\n` +
      `WARMUP PROTOCOL — call one of these first:\n` +
      `${warmupLines}\n` +
      concrete +
      `\nAfter warmup: ${FREE_READS} free Reads, then need LSP navigation.\n\n` +
      `Blocked: ${filePath}\n`
    );
  }

  // Bounded Read (explicit small `limit`): surgical, so past warmup it
  // bypasses the count-based gates.
  const limit = Number(data.tool_input?.limit);
  if (Number.isFinite(limit) && limit > 0 && limit <= SURGICAL_READ_MAX_LINES) process.exit(0);

  const readFiles = Array.isArray(flag.read_files) ? flag.read_files : [];
  const navCount = flag.nav_count || 0;
  const alreadyRead = readFiles.includes(filePath);
  const nextReadNum = alreadyRead ? readFiles.length : readFiles.length + 1;

  if (navCount >= 2 || alreadyRead) {
    if (!alreadyRead) {
      readFiles.push(filePath);
      flag.read_files = readFiles;
      flag.read_count = readFiles.length;
      flag.timestamp = Date.now();
      writeFlag(flagPath, flag);
    }
    process.exit(0);
  }

  if (nextReadNum <= FREE_READS) {
    readFiles.push(filePath);
    flag.read_files = readFiles;
    flag.read_count = readFiles.length;
    flag.timestamp = Date.now();
    writeFlag(flagPath, flag);
    process.exit(0);
  }

  if (nextReadNum === WARN_AT && navCount === 0) {
    emitWarning(
      `⚠️ LSP-FIRST WARNING (Read ${nextReadNum}) — consider LSP navigation.\n` +
      `Use find_workspace_symbols / find_references before more Reads.\n` +
      `Next Read will be BLOCKED unless you use at least 1 LSP nav call.\n` +
      `After 2 nav calls, all Reads are unlimited (surgical mode).`
    );
    readFiles.push(filePath);
    flag.read_files = readFiles;
    flag.read_count = readFiles.length;
    flag.timestamp = Date.now();
    writeFlag(flagPath, flag);
    process.exit(0);
  }

  if (nextReadNum < REQUIRE_NAV_2_AT && navCount < 1) {
    emitBlock(
      `⛔ LSP-FIRST BLOCK (Gate 4 — LSP Navigation Required)\n\n` +
      `Read #${nextReadNum} requires at least 1 LSP navigation call.\n` +
      `After 1 nav call, Reads ${WARN_AT + 1}-${REQUIRE_NAV_2_AT - 1} unlock. After 2, unlimited.\n` +
      buildConcreteCall(filePath) +
      `\nBlocked: ${filePath}\n`
    );
  }

  if (nextReadNum >= REQUIRE_NAV_2_AT && navCount < 2) {
    emitBlock(
      `⛔ LSP-FIRST BLOCK (Gate 5 — Surgical Mode Required)\n\n` +
      `Read #${nextReadNum} requires at least 2 LSP navigation calls.\n` +
      `Current: ${navCount} nav calls. Need 2.\n` +
      buildConcreteCall(filePath) +
      `\nBlocked: ${filePath}\n`
    );
  }

  readFiles.push(filePath);
  flag.read_files = readFiles;
  flag.read_count = readFiles.length;
  flag.timestamp = Date.now();
  writeFlag(flagPath, flag);
  process.exit(0);
});
