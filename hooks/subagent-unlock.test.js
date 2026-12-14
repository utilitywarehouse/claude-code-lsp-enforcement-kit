'use strict';
// Run: node --test 'hooks/**/*.test.js'
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function grepWithTranscript(transcriptPath) {
  const res = spawnSync('node', [path.join(__dirname, 'lsp-first-guard.js')], {
    input: JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'CashbackHasWallet', glob: '*.ts' }, transcript_path: transcriptPath }),
    encoding: 'utf8',
  });
  return /"decision":\s*"block"/.test(res.stdout) || res.status === 2 ? 'block' : 'allow';
}

function fixture(withAgentLspCall) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-guard-subagent-'));
  const session = path.join(dir, 'abc123.jsonl');
  fs.writeFileSync(session, JSON.stringify({ message: { content: [{ type: 'text', text: 'no lsp here' }] } }));
  if (withAgentLspCall) {
    const sub = path.join(dir, 'abc123', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const call = { message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'LSP', input: { operation: 'workspaceSymbol', filePath: 'a.ts', line: 1, character: 1, query: 'CashbackHasWallet' } }] } };
    fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), JSON.stringify(call));
  }
  return { dir, session };
}

test('Grep guard: an LSP call in a subagent transcript unlocks the search', () => {
  const { dir, session } = fixture(true);
  try { assert.strictEqual(grepWithTranscript(session), 'allow'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Grep guard: without any LSP call the search stays blocked', () => {
  const { dir, session } = fixture(false);
  try { assert.strictEqual(grepWithTranscript(session), 'block'); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
