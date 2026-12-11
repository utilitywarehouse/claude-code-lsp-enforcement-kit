'use strict';
// Run: node --test 'hooks/**/*.test.js'
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

function run(hook, toolName, toolInput) {
  const res = spawnSync('node', [path.join(__dirname, hook)], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, transcript_path: '' }),
    encoding: 'utf8',
  });
  // Blocks are signalled with a JSON {decision:"block"} on stdout (exit 0).
  return /"decision":\s*"block"/.test(res.stdout) || res.status === 2 ? 'block' : 'allow';
}
const grep = input => run('lsp-first-guard.js', 'Grep', input);
const bash = command => run('bash-grep-block.js', 'Bash', { command });

test('Grep tool: GraphQL searches are allowed', () => {
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', glob: '*.graphql' }), 'allow');
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', glob: '**/*.gql' }), 'allow');
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', path: 'schema/wallet.graphql' }), 'allow');
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', type: 'graphql' }), 'allow');
});

test('Grep tool: code searches stay blocked', () => {
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', glob: '*.ts' }), 'block');
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet' }), 'block');
  assert.strictEqual(grep({ pattern: 'CashbackHasWallet', type: 'ts' }), 'block');
});

test('Bash rg/grep: GraphQL-only searches are allowed', () => {
  assert.strictEqual(bash("rg -g '*.graphql' CashbackHasWallet src"), 'allow');
  assert.strictEqual(bash("rg --glob='*.gql' CashbackHasWallet src"), 'allow');
  assert.strictEqual(bash('rg -t graphql cbcGetWallet src'), 'allow');
  assert.strictEqual(bash('rg --type graphql cbcGetWallet src'), 'allow');
  assert.strictEqual(bash('rg CashbackHasWallet src/schema/wallet.graphql'), 'allow');
  assert.strictEqual(bash("grep -rn --include='*.graphql' CashbackHasWallet src"), 'allow');
  assert.strictEqual(bash("rg -g '*.graphql' CashbackHasWallet src | head -20"), 'allow');
});

// NOTE: the pattern comes first in the blocked cases below. The existing
// pattern extraction in bash-grep-block.js picks up a quoted -g glob as the
// "pattern" when it precedes the real one (`rg -g '*.ts' Foo`), which lets
// that form through regardless of this change.
test('Bash rg/grep: code searches stay blocked', () => {
  assert.strictEqual(bash('rg CashbackHasWallet src'), 'block');
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.ts' src"), 'block');
});

test('Bash rg/grep: mixed filters and paths stay blocked', () => {
  assert.strictEqual(bash("rg CashbackHasWallet -t graphql -g '*.ts'"), 'block');
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.graphql' -g '*.ts' src"), 'block');
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.graphql' src/wallet.ts"), 'block');
  assert.strictEqual(bash('rg CashbackHasWallet src/a.graphql src/b.ts'), 'block');
});

test('Bash: compound commands are not exempted', () => {
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.graphql' src && rg CashbackHasWallet src"), 'block');
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.graphql' src; rg CashbackHasWallet src"), 'block');
  assert.strictEqual(bash("rg CashbackHasWallet -g '*.graphql' src | xargs rg CashbackHasWallet"), 'block');
});
