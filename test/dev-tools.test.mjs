import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';
import { PathGuard } from '../dist/guard.js';
import { searchWorkspaceStructured } from '../dist/analysis/index.js';

async function withServer(setupOptions, verify) {
  const scratch = await mkdtemp(join(tmpdir(), 'future-worker-dev-'));
  const root = join(scratch, 'app');
  const second = join(scratch, 'lib');
  const checkpointsDir = join(scratch, 'checkpoints');
  try {
    await mkdir(root);
    await mkdir(join(root, 'src'));
    await mkdir(second);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2) + '\n');
    await writeFile(join(root, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
    await writeFile(join(root, 'src', 'index.ts'), 'import { add } from "./math.js";\nexport const total = add(1, 2);\n');
    await writeFile(join(second, 'README.md'), '# Library\n\n## API\n\nHello.\n');

    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: root, stdio: 'ignore' });

    const canonicalRoot = realpathSync.native(root);
    const canonicalSecond = realpathSync.native(second);
    const opts = typeof setupOptions === 'function'
      ? setupOptions({ root: canonicalRoot, second: canonicalSecond, checkpointsDir })
      : { root: canonicalRoot, write: false, bashFull: false, ...setupOptions };
    const backend = await startBackend(opts);
    const client = new Client({ name: 'future-worker-dev-test', version: '0.1.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
      }));
      await verify({ client, root: canonicalRoot, second: canonicalSecond, checkpointsDir });
    } finally {
      await client.close();
      await backend.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

test('batch read, outline mode, inspect_workspace, and multi-workspace selection work', async () => {
  await withServer(({ root, second }) => ({
    root, roots: [root, second], write: false, bashFull: false
  }), async ({ client }) => {
    const listed = await call(client, 'list_workspaces');
    assert.equal(listed.isError, undefined);
    assert.equal(listed.structuredContent.available_roots.length, 2);

    const app = await call(client, 'open_workspace', { project: 'app', include_tree: true });
    assert.equal(app.isError, undefined);
    const appId = app.structuredContent.workspace_id;

    const batch = await call(client, 'read', {
      workspace_id: appId,
      files: [
        { path: 'src/math.ts', mode: 'outline' },
        { path: 'src/index.ts', start_line: 1, end_line: 2 }
      ]
    });
    assert.equal(batch.isError, undefined);
    assert.equal(batch.structuredContent.files.length, 2);
    assert.match(batch.content[0].text, /export function add/);
    assert.match(batch.content[0].text, /export const total/);

    const analysis = await call(client, 'inspect_workspace', { workspace_id: appId });
    assert.equal(analysis.isError, undefined);
    assert.ok(analysis.structuredContent.languages.includes('typescript'));
    assert.ok(analysis.structuredContent.symbols.some(s => s.name === 'add'));
    assert.ok(analysis.structuredContent.relationships.some(r => r.from === 'src/index.ts' && r.to === 'src/math.ts'));
  });
});

test('apply_patch, git status/diff/log/impact, and checkpoint list/restore work end-to-end', async () => {
  await withServer(({ root, checkpointsDir }) => ({
    root, write: true, bashFull: false,
    checkpoints: [{ root, directory: checkpointsDir }],
    checkpointRestoreRoots: [root]
  }), async ({ client, root }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;

    const batch = await call(client, 'read', {
      workspace_id,
      files: [{ path: 'src/math.ts' }, { path: 'src/index.ts' }]
    });
    const [mathFile, indexFile] = batch.structuredContent.files;

    const patched = await call(client, 'apply_patch', {
      workspace_id,
      changes: [
        {
          path: 'src/math.ts',
          expected_sha256: mathFile.sha256,
          edits: [{ old_text: 'return a + b;', new_text: 'return a + b + 1;' }]
        },
        {
          path: 'src/index.ts',
          expected_sha256: indexFile.sha256,
          edits: [{ old_text: 'add(1, 2)', new_text: 'add(2, 3)' }]
        }
      ]
    });
    assert.equal(patched.isError, undefined);
    assert.match(patched.structuredContent.checkpoint_id, /^cp_[a-f0-9]{24}$/);
    assert.match(await readFile(join(root, 'src', 'math.ts'), 'utf8'), /a \+ b \+ 1/);

    const git = await call(client, 'git', { workspace_id, include: ['status', 'diff', 'log', 'impact'] });
    assert.equal(git.isError, undefined);
    assert.match(git.content[0].text, /src\/math\.ts/);
    assert.match(git.content[0].text, /Initial commit/);

    const { tools } = await client.listTools();
    const checkpointListTool = tools.find(t => t.name === 'checkpoint_list');
    assert.ok(checkpointListTool, 'Expected checkpoint_list to be registered');
    assert.equal(checkpointListTool.annotations?.readOnlyHint, true);
    assert.equal(checkpointListTool.annotations?.destructiveHint, false);

    const cpListReadOnly = await call(client, 'checkpoint_list', { workspace_id });
    assert.equal(cpListReadOnly.isError, undefined);
    assert.equal(cpListReadOnly.structuredContent.checkpoints.length, 1);

    const cpList = await call(client, 'checkpoint', { workspace_id, action: 'list' });
    assert.equal(cpList.isError, undefined);
    assert.equal(cpList.structuredContent.checkpoints.length, 1);
    assert.equal(cpListReadOnly.structuredContent.checkpoints[0].checkpoint_id, cpList.structuredContent.checkpoints[0].checkpoint_id);
    const cpId = cpList.structuredContent.checkpoints[0].checkpoint_id;

    // Cross-action validation
    assert.equal((await call(client, 'checkpoint', { workspace_id, action: 'list', checkpoint_id: cpId })).isError, true);
    assert.equal((await call(client, 'checkpoint', { workspace_id, action: 'restore' })).isError, true);
    assert.equal((await call(client, 'checkpoint', { workspace_id, action: 'restore', checkpoint_id: cpId, limit: 5 })).isError, true);

    const preview = await call(client, 'checkpoint', { workspace_id, action: 'restore', checkpoint_id: cpId, dry_run: true });
    assert.equal(preview.isError, undefined);
    assert.equal(preview.structuredContent.dry_run, true);
    assert.match(preview.structuredContent.fingerprint, /^[a-f0-9]{64}$/);

    const restored = await call(client, 'checkpoint', {
      workspace_id,
      action: 'restore',
      checkpoint_id: cpId,
      dry_run: false,
      preview_fingerprint: preview.structuredContent.fingerprint
    });
    assert.equal(restored.isError, undefined);
    assert.equal(await readFile(join(root, 'src', 'math.ts'), 'utf8'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');

    // Secret-guard diagnostics report file, 1-based line, and rule without leaking the secret value
    const fakeSecret = ['sk', 'diagtest1234567890'].join('-');
    const mathAgain = await call(client, 'read', { workspace_id, path: 'src/math.ts' });
    const blockedSecret = await call(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'src/math.ts',
        expected_sha256: mathAgain.structuredContent.sha256,
        edits: [{ old_text: 'return a + b;', new_text: `return a + b; // ${fakeSecret}` }]
      }]
    });
    assert.equal(blockedSecret.isError, true);
    assert.match(blockedSecret.content[0].text, /Secret-looking patched content is blocked \(src\/math\.ts:2, rule: openai_key\)/);
    assert.equal(blockedSecret.content[0].text.includes(fakeSecret), false);

    // Multi-rule ordering reports the earliest line even when a later-declared rule matches first
    const assignKey = ['api', 'token'].join('_');
    const fakeAssignVal = ['tok', 'earliestline1234567890'].join('_');
    const blockedEarliest = await call(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'src/math.ts',
        expected_sha256: mathAgain.structuredContent.sha256,
        edits: [{
          old_text: 'export function add(a: number, b: number) {\n  return a + b;\n}',
          new_text: `const ${assignKey} = "${fakeAssignVal}";\nexport function add(a: number, b: number) {\n  return a + b; // ${fakeSecret}\n}`
        }]
      }]
    });
    assert.equal(blockedEarliest.isError, true);
    assert.match(blockedEarliest.content[0].text, /Secret-looking patched content is blocked \(src\/math\.ts:1, rule: token_assignment\)/);
    assert.equal(blockedEarliest.content[0].text.includes(fakeAssignVal), false);
  });
});

test('safe bash allows allowlisted commands and blocks arbitrary shell commands', async () => {
  await withServer(({ root }) => ({
    root, write: true, bashMode: 'safe', bashFull: false
  }), async ({ client }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;

    const allowed = await call(client, 'bash', { workspace_id, command: 'npm test' });
    assert.equal(allowed.isError, undefined);
    assert.equal(allowed.structuredContent.exitCode, 0);

    const blocked = await call(client, 'bash', { workspace_id, command: 'echo hi && pwd' });
    assert.equal(blocked.isError, true);
  });
});

test('inspect_workspace summary mode, late import resolution, prioritized git diff, and write secret diagnostics', async () => {
  await withServer(({ root }) => ({
    root, write: true, bashFull: false
  }), async ({ client, root }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;

    // 1. Summary mode skips extraction completely
    const summary = await call(client, 'inspect_workspace', { workspace_id, detail: 'summary' });
    assert.equal(summary.isError, undefined);
    assert.equal(summary.structuredContent.coverage.analyzedFiles, 0);
    assert.equal(summary.structuredContent.symbols.length, 0);
    assert.equal(summary.structuredContent.relationships.length, 0);
    assert.ok(summary.structuredContent.areas.length > 0);
    assert.ok(summary.structuredContent.languages.includes('typescript'));

    // 2. Late import resolution with cached unchanged importer
    await writeFile(
      join(root, 'src', 'late.ts'),
      'import { greet } from "./lateTarget.js";\nexport const msg = greet();\n'
    );
    const beforeTarget = await call(client, 'inspect_workspace', { workspace_id, detail: 'full' });
    assert.equal(beforeTarget.isError, undefined);
    assert.equal(
      beforeTarget.structuredContent.relationships.some(r => r.from === 'src/late.ts' && r.to === 'src/lateTarget.ts'),
      false
    );
    // Add target without modifying src/late.ts (which stays cached in fileExtractionCache)
    await writeFile(join(root, 'src', 'lateTarget.ts'), 'export function greet() { return "hi"; }\n');
    const afterTarget = await call(client, 'inspect_workspace', { workspace_id, detail: 'full' });
    assert.equal(afterTarget.isError, undefined);
    assert.ok(
      afterTarget.structuredContent.relationships.some(r => r.from === 'src/late.ts' && r.to === 'src/lateTarget.ts')
    );

    // 3. Prioritized git diff defers lockfile previews while keeping --numstat and honoring explicit path
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    execFileSync('git', ['add', 'package-lock.json'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add lockfile'], { cwd: root, stdio: 'ignore' });
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"demo":{"version":"1.0.0"}}}\n');
    await writeFile(join(root, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b + 42;\n}\n');

    const prioritizedDiff = await call(client, 'git', { workspace_id, include: ['diff'] });
    assert.equal(prioritizedDiff.isError, undefined);
    assert.match(prioritizedDiff.content[0].text, /return a \+ b \+ 42;/);
    assert.match(prioritizedDiff.content[0].text, /Deferred low-priority diff previews \(1\): package-lock\.json/);
    assert.equal(prioritizedDiff.content[0].text.includes('"version":"1.0.0"'), false);

    const explicitLockDiff = await call(client, 'git', { workspace_id, include: ['diff'], path: 'package-lock.json' });
    assert.equal(explicitLockDiff.isError, undefined);
    assert.match(explicitLockDiff.content[0].text, /"version":"1\.0\.0"/);
    assert.equal(explicitLockDiff.content[0].text.includes('Deferred low-priority diff previews'), false);

    // 4. write secret-guard reports (path:line, rule) without leaking the secret value
    const fakeSecret = ['sk', 'writetest1234567890'].join('-');
    const blockedWrite = await call(client, 'write', {
      workspace_id,
      path: 'src/secret-check.ts',
      content: `const safe = 1;\nconst leak = "${fakeSecret}";\n`
    });
    assert.equal(blockedWrite.isError, true);
    assert.match(blockedWrite.content[0].text, /Secret-looking content is blocked from write \(src\/secret-check\.ts:2, rule: openai_key\)/);
    assert.equal(blockedWrite.content[0].text.includes(fakeSecret), false);

    // 5. Relationship-only request must not poison the full-mode cache (P0 regression)
    const relOnly = await call(client, 'inspect_workspace', {
      workspace_id,
      include_symbols: false,
      include_relationships: true
    });
    assert.equal(relOnly.isError, undefined);
    assert.equal(relOnly.structuredContent.symbols.length, 0);
    assert.equal(relOnly.structuredContent.coverage.symbolCount, 0);
    assert.ok(relOnly.structuredContent.relationships.length > 0);

    const fullAfterRelOnly = await call(client, 'inspect_workspace', { workspace_id, detail: 'full' });
    assert.equal(fullAfterRelOnly.isError, undefined);
    assert.ok(fullAfterRelOnly.structuredContent.symbols.some(s => s.name === 'add'));
    assert.ok(fullAfterRelOnly.structuredContent.coverage.symbolCount > 0);

    // 6. Warm summary after full inspection must preserve summary coverage semantics (P1 regression)
    const warmSummary = await call(client, 'inspect_workspace', { workspace_id, detail: 'summary' });
    assert.equal(warmSummary.isError, undefined);
    assert.equal(warmSummary.structuredContent.symbols.length, 0);
    assert.equal(warmSummary.structuredContent.relationships.length, 0);
    assert.equal(warmSummary.structuredContent.coverage.analyzedFiles, 0);
    assert.equal(warmSummary.structuredContent.coverage.scannedBytes, 0);
    assert.equal(warmSummary.structuredContent.coverage.symbolCount, 0);
    assert.equal(warmSummary.structuredContent.coverage.relationshipCount, 0);

    // 7. Text-intent structured search reports actual scanned files & bytes (P1 regression)
    const textSearch = await call(client, 'search', { workspace_id, query: 'return', intent: 'text' });
    assert.equal(textSearch.isError, undefined);
    assert.ok(textSearch.structuredContent.analysis.coverage.analyzedFiles > 0);
    assert.ok(textSearch.structuredContent.analysis.coverage.scannedBytes > 0);
    assert.match(textSearch.content[0].text, /Analysis — text/);

    // 8. Lexical-only search omits structured summary, while symbol/regex-fallback surface analysis status in text
    const lexicalOnly = await call(client, 'search', { workspace_id, query: 'add' });
    assert.equal(lexicalOnly.isError, undefined);
    assert.equal(lexicalOnly.content[0].text.includes('Analysis —'), false);

    const symbolSearch = await call(client, 'search', { workspace_id, query: 'add', intent: 'symbol' });
    assert.equal(symbolSearch.isError, undefined);
    assert.match(symbolSearch.content[0].text, /Analysis — symbol/);
    assert.match(symbolSearch.content[0].text, /Definitions — src\/math\.ts:/);

    const impactSearch = await call(client, 'search', { workspace_id, query: 'add', intent: 'impact' });
    assert.equal(impactSearch.isError, undefined);
    assert.match(impactSearch.content[0].text, /Analysis — impact/);
    assert.match(impactSearch.content[0].text, /Definitions — src\/math\.ts:/);
    assert.match(impactSearch.content[0].text, /References — src\/index\.ts:/);

    const regexStructured = await call(client, 'search', { workspace_id, query: 'add', regex: true, intent: 'symbol' });
    if (!regexStructured.isError) {
      assert.match(regexStructured.content[0].text, /Analysis — .*lexical results only/);
      assert.match(regexStructured.content[0].text, /Warning — /);
    }

    // 9. importantFiles ranks scope-root AGENTS.md, manifests, README.md, and configs ahead of nested docs/*/README.md
    await mkdir(join(root, 'docs', 'adr'), { recursive: true });
    await mkdir(join(root, 'docs', 'archive'), { recursive: true });
    await mkdir(join(root, 'packages', 'web', 'docs'), { recursive: true });
    await writeFile(join(root, 'AGENTS.md'), '# Agents\n');
    await writeFile(join(root, 'README.md'), '# Root\n');
    await writeFile(join(root, 'tsconfig.json'), '{}\n');
    await writeFile(join(root, 'docs', 'adr', 'README.md'), '# ADR\n');
    await writeFile(join(root, 'docs', 'archive', 'README.md'), '# Archive\n');
    await writeFile(join(root, 'packages', 'web', 'AGENTS.md'), '# Web Agents\n');
    await writeFile(join(root, 'packages', 'web', 'package.json'), '{"name":"web"}\n');
    await writeFile(join(root, 'packages', 'web', 'docs', 'README.md'), '# Web Docs\n');

    const rootRanked = await call(client, 'inspect_workspace', { workspace_id, detail: 'summary' });
    assert.equal(rootRanked.isError, undefined);
    const rootImportant = rootRanked.structuredContent.important_files;
    assert.equal(rootImportant[0], 'AGENTS.md');
    assert.ok(rootImportant.indexOf('package.json') < rootImportant.indexOf('docs/adr/README.md'));
    assert.ok(rootImportant.indexOf('README.md') < rootImportant.indexOf('docs/adr/README.md'));
    assert.ok(rootImportant.indexOf('tsconfig.json') < rootImportant.indexOf('docs/adr/README.md'));
    assert.ok(rootImportant.indexOf('packages/web/package.json') < rootImportant.indexOf('docs/adr/README.md'));

    const subRanked = await call(client, 'inspect_workspace', { workspace_id, path: 'packages/web', detail: 'summary' });
    assert.equal(subRanked.isError, undefined);
    const subImportant = subRanked.structuredContent.important_files;
    assert.equal(subImportant[0], 'packages/web/AGENTS.md');
    assert.equal(subImportant[1], 'packages/web/package.json');
    assert.ok(subImportant.indexOf('packages/web/package.json') < subImportant.indexOf('packages/web/docs/README.md'));
  });
});

test('structured search continues past batch 1 even when selection budget is reached', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'future-worker-batch-'));
  const root = join(scratch, 'app');
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    // Create 45 files so eligibleFiles hits maxAnalyzedFiles=40 (selectionBudgetReached=true),
    // with the needle placed in batch 2 (index >= 32 and < 40)
    for (let i = 0; i < 45; i += 1) {
      await writeFile(
        join(root, 'src', `batch_${String(i).padStart(2, '0')}.ts`),
        i === 35 ? 'export const needle = "FOUND_UNDER_SELECTION_LIMIT";\n' : `export const filler_${i} = ${i};\n`
      );
    }
    const canonicalRoot = realpathSync.native(root);
    const config = {
      allowedRoots: [canonicalRoot],
      blockedGlobs: [],
      maxReadBytes: 1024 * 1024,
      maxOutputBytes: 65536,
      maxSearchResults: 200,
      analysisLimits: {
        maxInventoryFiles: 200,
        maxAnalyzedFiles: 40,
        maxScannedBytes: 4 * 1024 * 1024,
        maxSymbols: 1000,
        maxRelationships: 1000
      }
    };
    const guard = new PathGuard(config);
    const workspace = { id: 'ws_batch_limit', root: canonicalRoot, openedAt: new Date().toISOString() };
    const res = await searchWorkspaceStructured(config, guard, workspace, {
      query: 'FOUND_UNDER_SELECTION_LIMIT',
      intent: 'text'
    });
    assert.ok(res.warnings.some(w => w.includes('file or byte limit')));
    assert.ok(res.matches.some(m => m.path === 'src/batch_35.ts'));
    assert.equal(res.coverage.analyzedFiles, 40);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
