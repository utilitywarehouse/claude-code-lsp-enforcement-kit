'use strict';

/**
 * Plain-assert smoke tests for lsp-suggestions.js.
 * Run with: node hooks/lib/lsp-suggestions.test.js
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const MODULE_PATH = path.join(__dirname, 'lsp-suggestions.js');
const lib = require(MODULE_PATH);

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.log(`FAIL: ${name}`);
    console.log(`  ${err.message}`);
    process.exitCode = 1;
  }
}

// ── No MCP, ever ────────────────────────────────────────────────────────────
// Policy (lsp-bypass-handoff.md, cbc-mono): no MCP server — cclsp, Serena,
// or otherwise — is ever suggested. This module has no provider registry,
// no mcpServers detection, nothing mcp__*-namespaced. These tests assert
// that absence directly, so a future edit can't quietly reintroduce it.

test('buildSuggestion never mentions MCP, cclsp, or Serena', () => {
  const out = lib.buildSuggestion('UserService', 'symbol_search', '  ');
  assert.doesNotMatch(out, /mcp__|cclsp|serena|MCP/i);
  assert.match(out, /LSP tool/);
});

test('buildWarmupInstructions never mentions MCP, cclsp, or Serena', () => {
  const out = lib.buildWarmupInstructions('  ').join('\n');
  assert.doesNotMatch(out, /mcp__|cclsp|serena|MCP|install/i);
});

test('buildFileWarmupCall never mentions MCP, cclsp, or Serena', () => {
  const out = lib.buildFileWarmupCall('src/page.tsx', '  ');
  assert.doesNotMatch(out, /mcp__|cclsp|serena|MCP/i);
  assert.match(out, /documentSymbol/);
});

test('buildStructuredBlockResponse suggestions are all tool "LSP", never an mcp__ tool name', () => {
  const resp = lib.buildStructuredBlockResponse({
    hook: 'test', symbols: ['UserService', 'handleSubmit'], intent: 'symbol_search', reason: 'r',
  });
  assert.equal(resp.suggestions.length, 2);
  for (const s of resp.suggestions) {
    assert.equal(s.tool, 'LSP');
    assert.doesNotMatch(JSON.stringify(s), /mcp__/i);
  }
});

test('module exports nothing provider-shaped (no PROVIDERS, detectProviders, isLspProviderTool)', () => {
  assert.equal(lib.PROVIDERS, undefined);
  assert.equal(lib.detectProviders, undefined);
  assert.equal(lib.isLspProviderTool, undefined);
  assert.equal(lib.getTrackerToolNameRegex, undefined);
});

// ── buildSuggestion: intent → native operation ─────────────────────────────

test('buildSuggestion maps each intent to the right native operation', () => {
  assert.match(lib.buildSuggestion('x', 'symbol_search', ''), /workspaceSymbol/);
  assert.match(lib.buildSuggestion('x', 'references', ''), /findReferences/);
  assert.match(lib.buildSuggestion('x', 'implementation', ''), /goToImplementation/);
  assert.match(lib.buildSuggestion('x', 'callsite', ''), /incomingCalls/);
  assert.match(lib.buildSuggestion('x', 'definition', ''), /goToDefinition/);
});

// ── classifySymbolShape ─────────────────────────────────────────────────────

test('classifySymbolShape recognizes a declaration-shaped occurrence', () => {
  assert.equal(lib.classifySymbolShape('grep -rn "func handleSubmit" .', 'handleSubmit'), 'declaration');
  assert.equal(lib.classifySymbolShape('type UserService struct {}', 'UserService'), 'declaration');
});

test('classifySymbolShape recognizes a call-site-shaped occurrence', () => {
  assert.equal(lib.classifySymbolShape('grep -rn "handleSubmit(" .', 'handleSubmit'), 'callsite');
});

test('classifySymbolShape falls back to bare for an ambiguous occurrence', () => {
  assert.equal(lib.classifySymbolShape('grep -rn "handleSubmit" .', 'handleSubmit'), 'bare');
});

test('REQUIRED_OPS_BY_SHAPE maps each shape to the right native operation(s)', () => {
  assert.deepEqual(lib.REQUIRED_OPS_BY_SHAPE.declaration, ['goToDefinition', 'documentSymbol']);
  assert.deepEqual(lib.REQUIRED_OPS_BY_SHAPE.callsite, ['incomingCalls']);
  assert.deepEqual(lib.REQUIRED_OPS_BY_SHAPE.bare, ['goToDefinition', 'findReferences', 'goToImplementation', 'workspaceSymbol']);
});

// ── findDeclarationOrCallsite: whole-string pre-check ──────────────────────
// Ported to close the gap documented in lsp-bypass-handoff.md (session
// c4724c36 L989/L1002 and others): multi-word declaration forms like
// `"func handleSubmit"` or `"type UserService struct"` contain a space and
// never survive a hook's own single-token bare-identifier extractor.

const isPlausibleIdentifier = (s) => /^[A-Za-z][A-Za-z0-9]{3,}$/.test(s) && /[A-Z]/.test(s.slice(1)) || /^[A-Z][a-zA-Z0-9]{3,}$/.test(s);

test('findDeclarationOrCallsite finds a Go-style func declaration', () => {
  const r = lib.findDeclarationOrCallsite('grep -n "func validateAccess" resolver.go', isPlausibleIdentifier);
  assert.deepEqual(r, { identifier: 'validateAccess', shape: 'declaration' });
});

test('findDeclarationOrCallsite finds a type/struct/interface declaration', () => {
  const r = lib.findDeclarationOrCallsite("sed -n '/type TopupAPIClient interface/,/^}/p' resolver.go", isPlausibleIdentifier);
  assert.deepEqual(r, { identifier: 'TopupAPIClient', shape: 'declaration' });
});

test('findDeclarationOrCallsite finds a call-site', () => {
  const r = lib.findDeclarationOrCallsite('grep -n "CbcInitiatePayment(ctx" generated.go', isPlausibleIdentifier);
  assert.deepEqual(r, { identifier: 'CbcInitiatePayment', shape: 'callsite' });
});

test('findDeclarationOrCallsite rejects a generic keyword call like "if ("', () => {
  const r = lib.findDeclarationOrCallsite('grep -n "if (foo) {" main.go', isPlausibleIdentifier);
  assert.equal(r, null);
});

test('findDeclarationOrCallsite returns null when looksLikeSymbol rejects the match', () => {
  const r = lib.findDeclarationOrCallsite('grep -n "func Test" resolver_test.go', () => false);
  assert.equal(r, null);
});

// ── isLspSatisfied ──────────────────────────────────────────────────────────

function withTranscript(lines, fn) {
  const tmpFile = path.join(os.tmpdir(), `lsp-transcript-test-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(tmpFile, lines.map(JSON.stringify).join('\n'));
  try {
    return fn(tmpFile);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

test('isLspSatisfied is false with no transcript', () => {
  assert.equal(lib.isLspSatisfied('', 'UserService', ['workspaceSymbol']), false);
});

test('isLspSatisfied is true when a matching LSP tool_use carries the identifier (workspaceSymbol query)', () => {
  const satisfied = withTranscript(
    [{ message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'LSP', input: { operation: 'workspaceSymbol', filePath: 'a.ts', line: 1, character: 1, query: 'UserService' } }] } }],
    (transcriptPath) => lib.isLspSatisfied(transcriptPath, 'UserService', ['workspaceSymbol']),
  );
  assert.equal(satisfied, true);
});

test('isLspSatisfied is true when the identifier appears only in the paired tool_result', () => {
  const satisfied = withTranscript(
    [
      { message: { content: [{ type: 'tool_use', id: 'tu_2', name: 'LSP', input: { operation: 'findReferences', filePath: 'a.ts', line: 10, character: 5 } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'Found 3 references to handleSubmit in form-actions.ts' }] } },
    ],
    (transcriptPath) => lib.isLspSatisfied(transcriptPath, 'handleSubmit', ['findReferences']),
  );
  assert.equal(satisfied, true);
});

test('isLspSatisfied is false when the operation does not match the required set', () => {
  const satisfied = withTranscript(
    [
      { message: { content: [{ type: 'tool_use', id: 'tu_3', name: 'LSP', input: { operation: 'hover', filePath: 'a.ts', line: 10, character: 5 } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: 'handleSubmit: (e: Event) => void' }] } },
    ],
    (transcriptPath) => lib.isLspSatisfied(transcriptPath, 'handleSubmit', ['findReferences']),
  );
  assert.equal(satisfied, false);
});

test('isLspSatisfied is false when the identifier never appears', () => {
  const satisfied = withTranscript(
    [
      { message: { content: [{ type: 'tool_use', id: 'tu_4', name: 'LSP', input: { operation: 'findReferences', filePath: 'a.ts', line: 10, character: 5 } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 'tu_4', content: 'Found 0 references' }] } },
    ],
    (transcriptPath) => lib.isLspSatisfied(transcriptPath, 'someOtherSymbol', ['findReferences']),
  );
  assert.equal(satisfied, false);
});

test('isLspSatisfied ignores a non-LSP tool_use (e.g. an mcp__ tool would not satisfy anything)', () => {
  const satisfied = withTranscript(
    [
      { message: { content: [{ type: 'tool_use', id: 'tu_5', name: 'mcp__cclsp__find_references', input: { query: 'handleSubmit' } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 'tu_5', content: 'Found 3 references to handleSubmit' }] } },
    ],
    (transcriptPath) => lib.isLspSatisfied(transcriptPath, 'handleSubmit', ['findReferences']),
  );
  assert.equal(satisfied, false);
});

// ── subagent transcripts count (the hook is given the session file only) ──

function withSession(sessionLines, agentFiles, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-session-test-'));
  const sessionPath = path.join(dir, 'abc123.jsonl');
  fs.writeFileSync(sessionPath, sessionLines.map(JSON.stringify).join('\n'));
  if (agentFiles) {
    const subDir = path.join(dir, 'abc123', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    for (const [name, lines] of Object.entries(agentFiles)) {
      fs.writeFileSync(path.join(subDir, name), lines.map(JSON.stringify).join('\n'));
    }
  }
  try {
    return fn(sessionPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const lspQuery = (id, query) => ({ message: { content: [{ type: 'tool_use', id, name: 'LSP', input: { operation: 'workspaceSymbol', filePath: 'a.ts', line: 1, character: 1, query } }] } });

test('isLspSatisfied sees an LSP call made in a subagent transcript', () => {
  const satisfied = withSession(
    [{ message: { content: [{ type: 'text', text: 'parent has no LSP call' }] } }],
    { 'agent-1.jsonl': [lspQuery('tu_a1', 'CashbackHasWallet')] },
    (sessionPath) => lib.isLspSatisfied(sessionPath, 'CashbackHasWallet', ['workspaceSymbol']),
  );
  assert.equal(satisfied, true);
});

test('isLspSatisfied stays false when the subagent looked up a different symbol', () => {
  const satisfied = withSession(
    [],
    { 'agent-1.jsonl': [lspQuery('tu_a2', 'SomethingElse')] },
    (sessionPath) => lib.isLspSatisfied(sessionPath, 'CashbackHasWallet', ['workspaceSymbol']),
  );
  assert.equal(satisfied, false);
});

test('isLspSatisfied is false with no subagents directory and no LSP call', () => {
  const satisfied = withSession(
    [{ message: { content: [{ type: 'text', text: 'nothing' }] } }],
    null,
    (sessionPath) => lib.isLspSatisfied(sessionPath, 'CashbackHasWallet', ['workspaceSymbol']),
  );
  assert.equal(satisfied, false);
});

test('isLspSatisfied still works when the given path is itself a subagent transcript', () => {
  const satisfied = withSession(
    [],
    { 'agent-1.jsonl': [lspQuery('tu_a3', 'CashbackHasWallet')] },
    (sessionPath) => {
      const agentPath = path.join(path.dirname(sessionPath), 'abc123', 'subagents', 'agent-1.jsonl');
      return lib.isLspSatisfied(agentPath, 'CashbackHasWallet', ['workspaceSymbol']);
    },
  );
  assert.equal(satisfied, true);
});

test('isLspSatisfied only reads the newest subagent transcripts', () => {
  const agents = {};
  for (let i = 0; i < 7; i++) agents[`agent-${i}.jsonl`] = [lspQuery(`tu_${i}`, i === 0 ? 'OldestOnly' : 'Filler' + i)];
  const satisfied = withSession([], agents, (sessionPath) => {
    const subDir = path.join(path.dirname(sessionPath), 'abc123', 'subagents');
    fs.utimesSync(path.join(subDir, 'agent-0.jsonl'), new Date(1000), new Date(1000)); // oldest
    return lib.isLspSatisfied(sessionPath, 'OldestOnly', ['workspaceSymbol']);
  });
  assert.equal(satisfied, false);
});

test('resolveKnownPosition finds a position surfaced in a subagent transcript', () => {
  // resolveKnownPosition reads the real source file to compute the column,
  // so the fixture needs a file on disk.
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-src-test-'));
  const srcFile = path.join(srcDir, 'a.ts');
  fs.writeFileSync(srcFile, ['// header', 'export function handleSubmit() {}', ''].join('\n'));
  try {
    const known = withSession(
      [],
      { 'agent-1.jsonl': [
        { message: { content: [{ type: 'tool_use', id: 'tu_k', name: 'LSP', input: { operation: 'documentSymbol', filePath: srcFile, line: 1, character: 1 } }] } },
        { message: { content: [{ type: 'tool_result', tool_use_id: 'tu_k', content: 'Document symbols:\nhandleSubmit (Function) - Line 2' }] } },
      ] },
      (sessionPath) => lib.resolveKnownPosition(sessionPath, 'handleSubmit', srcFile),
    );
    assert.equal(known.line, 2);
    assert.equal(known.filePath, srcFile);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});

// ── resolveAnchorFile / buildSuggestion anchor resolution ──────────────────
// A grep/glob/bash block naming workspaceSymbol as an option is otherwise
// unusable advice: the native tool requires a real filePath even for a
// workspace-wide query, and left to the agent that becomes a multi-turn
// Bash `find` hunt for any valid file (observed directly: `filePath: "."`
// rejected, then a `.mod` file rejected as "no LSP server for this file
// type", before a real source file was found three tool calls later).
// These tests cover the fix: resolving one anchor file server-side, so
// the suggestion is a single copy-pasteable call instead of a starting
// point for that hunt.

function withTempDir(build, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-anchor-test-'));
  try {
    build(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('resolveAnchorFile finds a real source file under a directory hint', () => {
  const found = withTempDir(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'internal'));
      fs.writeFileSync(path.join(dir, 'internal', 'service.go'), 'package internal\n');
    },
    (dir) => lib.resolveAnchorFile(dir),
  );
  assert.match(found, /service\.go$/);
});

test('resolveAnchorFile skips node_modules/.git/vendor and non-source files', () => {
  const found = withTempDir(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'node_modules'));
      fs.writeFileSync(path.join(dir, 'node_modules', 'ignored.js'), '');
      fs.writeFileSync(path.join(dir, 'README.md'), '');
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), '');
    },
    (dir) => lib.resolveAnchorFile(dir),
  );
  assert.match(found, /index\.ts$/);
});

test('resolveAnchorFile returns null (not throw) when nothing matches within the bound', () => {
  const found = withTempDir(
    (dir) => { fs.writeFileSync(path.join(dir, 'README.md'), ''); },
    (dir) => lib.resolveAnchorFile(dir),
  );
  assert.equal(found, null);
});

test('resolveAnchorFile falls back to cwd for a missing/empty hint', () => {
  // No assertion on the exact path — just that it doesn't throw and
  // returns something resolvable from this repo's own source tree.
  const found = lib.resolveAnchorFile(undefined);
  assert.equal(typeof found, 'string');
});

test('buildSuggestion gives a copy-pasteable workspaceSymbol call when an anchor resolves', () => {
  const out = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'withdrawal.go'), 'package service\n'),
    (dir) => lib.buildSuggestion('GetWithdrawalDetails', 'symbol_search', '  ', dir),
  );
  assert.match(out, /operation "workspaceSymbol"/);
  assert.match(out, /filePath "/);
  assert.match(out, /query "GetWithdrawalDetails"/);
});

test('buildSuggestion falls back to advisory phrasing when no anchor can be resolved', () => {
  const out = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'README.md'), ''),
    (dir) => lib.buildSuggestion('GetWithdrawalDetails', 'symbol_search', '  ', dir),
  );
  assert.doesNotMatch(out, /operation "workspaceSymbol"/);
  assert.match(out, /LSP tool — operation: workspaceSymbol/);
});

test('buildSuggestion for a "bare" intent still names all four ops, but recommends workspaceSymbol with a concrete call', () => {
  const out = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'main.go'), 'package main\n'),
    (dir) => lib.buildSuggestion('someSymbol', 'bare', '  ', dir),
  );
  assert.match(out, /goToDefinition or findReferences or goToImplementation or workspaceSymbol/);
  assert.match(out, /operation "workspaceSymbol"/);
  assert.match(out, /recommended first/);
});

test('buildSuggestion for definition/callsite/references intents stays advisory-only (no fabricated position)', () => {
  const out = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'main.go'), 'package main\n'),
    (dir) => lib.buildSuggestion('handleSubmit', 'definition', '  ', dir),
  );
  assert.doesNotMatch(out, /operation "workspaceSymbol"/);
  assert.match(out, /goToDefinition or documentSymbol/);
});

// ── resolveKnownPosition: chain a prior LSP result into an exact position ──
// goToDefinition/findReferences/etc. need a real line+character, which a
// hook never has from a Grep/Bash pattern alone. But once *any* prior LSP
// call this session already surfaced the symbol's file:line — even for a
// different operation than the one now being suggested — that's enough to
// hand back a fully concrete call instead of making the agent Read the
// file and guess a column (observed directly: a first findReferences
// attempt failed with "no identifier found" on a guessed column).

test('resolveKnownPosition resolves an exact position from a prior workspaceSymbol result (multi-file listing)', () => {
  const result = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'withdrawal.go'), [
      'package service',
      '',
      'func (s *Service) GetWithdrawalDetails(ctx context.Context) error {',
      '\treturn nil',
      '}',
    ].join('\n')),
    (dir) => withTranscript(
      [{ message: { content: [{
        type: 'tool_result', tool_use_id: 'tu_1',
        content: `Found 1 symbol in workspace:\n\n${dir}/withdrawal.go:\n  GetWithdrawalDetails (Function) - Line 3 in service`,
      }] } }],
      (transcriptPath) => lib.resolveKnownPosition(transcriptPath, 'GetWithdrawalDetails'),
    ),
  );
  assert.equal(result.line, 3);
  assert.match(result.filePath, /withdrawal\.go$/);
  assert.equal(result.character, 19); // 1-based column of "GetWithdrawalDetails" on that line
});

test('resolveKnownPosition resolves from a single-file documentSymbol result using filePathHint', () => {
  const result = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'a.ts'), 'const x = 1;\nfunction handleSubmit() {}\n'),
    (dir) => withTranscript(
      [{ message: { content: [{
        type: 'tool_result', tool_use_id: 'tu_2',
        content: 'handleSubmit (Function) - Line 2',
      }] } }],
      (transcriptPath) => lib.resolveKnownPosition(transcriptPath, 'handleSubmit', path.join(dir, 'a.ts')),
    ),
  );
  assert.equal(result.line, 2);
  assert.equal(result.character, 10);
});

test('resolveKnownPosition returns null when no prior result mentions the symbol', () => {
  const result = withTranscript(
    [{ message: { content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: 'Found 0 symbols' }] } }],
    (transcriptPath) => lib.resolveKnownPosition(transcriptPath, 'NeverMentioned'),
  );
  assert.equal(result, null);
});

test('buildSuggestion uses a chained exact position for a positional op when available, over advisory text', () => {
  const out = withTempDir(
    (dir) => fs.writeFileSync(path.join(dir, 'withdrawal.go'), [
      'package service',
      '',
      'func (s *Service) GetWithdrawalDetails(ctx context.Context) error {',
      '\treturn nil',
      '}',
    ].join('\n')),
    (dir) => withTranscript(
      [{ message: { content: [{
        type: 'tool_result', tool_use_id: 'tu_4',
        content: `Found 1 symbol in workspace:\n\n${dir}/withdrawal.go:\n  GetWithdrawalDetails (Function) - Line 3 in service`,
      }] } }],
      (transcriptPath) => lib.buildSuggestion('GetWithdrawalDetails', 'references', '  ', undefined, transcriptPath),
    ),
  );
  assert.match(out, /operation "findReferences"/);
  assert.match(out, /line 3/);
  assert.match(out, /character 19/);
  assert.doesNotMatch(out, /LSP tool — operation: findReferences \(for/);
});

// ── buildWarmupInstructions: any LSP call satisfies Gate 1, not just documentSymbol ──

test('buildWarmupInstructions says any successful LSP call satisfies warmup, not just documentSymbol', () => {
  const out = lib.buildWarmupInstructions('  ').join('\n');
  assert.match(out, /[Aa]ny successful LSP call/);
  assert.match(out, /documentSymbol/); // still offered as the cheapest fallback option
});
