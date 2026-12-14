'use strict';
// Run: node --test 'hooks/**/*.test.js'
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function run(hook, input, { cwd, home, env } = {}) {
  return spawnSync('node', [path.join(__dirname, hook)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    cwd,
    env: { ...process.env, ...(home ? { HOME: home } : {}), ...env },
  });
}
const blocked = res => /"decision":\s*"block"/.test(res.stdout) || res.status === 2;

test('Grep block message says what unlocks Grep', () => {
  const res = run('lsp-first-guard.js', { tool_name: 'Grep', tool_input: { pattern: 'CashbackHasWallet' }, transcript_path: '' });
  assert.ok(blocked(res));
  assert.match(res.stderr, /unlocks Grep/);
  assert.match(res.stdout, /unlocks Grep/);
});

test('Grep is allowed after one LSP call naming the symbol', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-unlock-'));
  const transcript = path.join(dir, 't.jsonl');
  const entry = { message: { content: [{ type: 'tool_use', name: 'LSP', id: 'a', input: { operation: 'workspaceSymbol', filePath: 'x.ts', line: 1, character: 1, query: 'CashbackHasWallet' } }] } };
  fs.writeFileSync(transcript, JSON.stringify(entry) + '\n');
  const res = run('lsp-first-guard.js', { tool_name: 'Grep', tool_input: { pattern: 'CashbackHasWallet' }, transcript_path: transcript });
  assert.ok(!blocked(res));
});

// Bulk-read circuit breaker. HOME and cwd are temp dirs so the state files are isolated.
function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-home-')));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-cwd-')));
  const hash = crypto.createHash('md5').update(cwd).digest('hex').slice(0, 12);
  fs.mkdirSync(path.join(home, '.claude', 'state'), { recursive: true });
  // Past warmup and surgical mode (nav_count >= 2): the state where reads are otherwise unlimited.
  fs.writeFileSync(path.join(home, '.claude', 'state', 'lsp-ready-' + hash),
    JSON.stringify({ warmup_done: true, nav_count: 5, read_files: [], timestamp: Date.now() }));
  return { home, cwd };
}
const read = (ctx, file_path, extra = {}, env) =>
  run('lsp-first-read-guard.js', { tool_name: 'Read', tool_input: { file_path, ...extra } }, { ...ctx, env });

test('Read: more than 30 distinct files in the window are blocked, including exempt ones', () => {
  const ctx = setup();
  for (let i = 0; i < 30; i++) {
    const f = i % 2 ? `/repo/src/q${i}.graphql` : `/repo/src/a${i}.test.ts`;
    assert.strictEqual(read(ctx, f).status, 0, 'read ' + i);
  }
  const res = read(ctx, '/repo/src/one-more.graphql');
  assert.strictEqual(res.status, 2);
  assert.match(res.stderr, /Bulk read/);
  assert.match(res.stderr, /findReferences/);
});

test('Read: a file already read, and bounded reads, are not counted', () => {
  const ctx = setup();
  for (let i = 0; i < 30; i++) read(ctx, `/repo/src/f${i}.ts`);
  assert.strictEqual(read(ctx, '/repo/src/f3.ts').status, 0);
  assert.strictEqual(read(ctx, '/repo/src/new.ts', { limit: 50 }).status, 0);
  assert.strictEqual(read(ctx, '/Users/x/.claude/skills/a/SKILL.md').status, 0);
});

test('Read: threshold is configurable', () => {
  const ctx = setup();
  const env = { LSP_FIRST_BULK_READS: '2' };
  assert.strictEqual(read(ctx, '/repo/a.graphql', {}, env).status, 0);
  assert.strictEqual(read(ctx, '/repo/b.graphql', {}, env).status, 0);
  assert.strictEqual(read(ctx, '/repo/c.graphql', {}, env).status, 2);
});
