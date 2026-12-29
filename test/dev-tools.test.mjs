import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startBackend } from '../dist/http.js';
import { createFutureWorkerServer } from '../dist/mcp.js';
import { PathGuard } from '../dist/guard.js';
import { readGitLogStructured, readGitReviewDiff } from '../dist/gitOps.js';
import { classifyFileRole, isManifestFile } from '../dist/analysis/classify.js';
import { searchWorkspaceStructured } from '../dist/analysis/index.js';

async function withServer(setupOptions, verify, { inMemory = false } = {}) {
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
    const backend = inMemory ? createFutureWorkerServer(opts) : await startBackend(opts);
    const client = new Client({ name: 'future-worker-dev-test', version: '0.1.0' });
    try {
      if (inMemory) {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await backend.connect(serverTransport);
        await client.connect(clientTransport);
      } else {
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
        }));
      }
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

test('checkpoint status supports implicit single-workspace selection and rejects unrelated options', async () => {
  await withServer(({ root, checkpointsDir }) => ({
    root, write: true, bashFull: false, checkpoints: [{ root, directory: checkpointsDir }]
  }), async ({ client }) => {
    const { tools } = await client.listTools();
    const status = tools.find(t => t.name === 'status');
    assert.equal(status.title, 'Workspace Status');
    assert.deepEqual(status.annotations, { readOnlyHint: true, openWorldHint: false, destructiveHint: false });
    assert.deepEqual(status.inputSchema.properties.kind.enum, ['checkpoints']);
    assert.ok(!status.inputSchema.required.includes('workspace_id'));
    assert.ok(!tools.some(t => t.name === 'checkpoint_list'));
    const readOnly = await call(client, 'status', { kind: 'checkpoints', limit: 30 });
    const legacy = await call(client, 'checkpoint', { action: 'list', limit: 30 });
    assert.equal(readOnly.isError, undefined);
    assert.deepEqual(readOnly.structuredContent, legacy.structuredContent);
    assert.deepEqual(readOnly.content, legacy.content);
    for (const unexpected of [{ suite: 'demo' }, { job_id: 'job_0123456789abcdef' }, { status: 'running' }, { wait_ms: 0 }]) {
      const response = await call(client, 'status', { kind: 'checkpoints', ...unexpected });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, new RegExp(Object.keys(unexpected)[0]));
    }
    assert.equal((await call(client, 'status', { kind: 'checkpoints', limit: 31 })).isError, true);
  }, { inMemory: true });
});

test('checkpoint status requires an explicit workspace in multi-root connections and respects checkpoint availability', async () => {
  await withServer(({ root, second, checkpointsDir }) => ({
    root, roots: [root, second], write: true, bashFull: false,
    writableRoots: [root], checkpoints: [{ root, directory: checkpointsDir }]
  }), async ({ client }) => {
    const { tools } = await client.listTools();
    const status = tools.find(t => t.name === 'status');
    assert.ok(status.inputSchema.required.includes('workspace_id'));
    const { structuredContent: { available_roots } } = await call(client, 'list_workspaces');
    const app = available_roots.find(root => root.name === 'app');
    const lib = available_roots.find(root => root.name === 'lib');
    assert.equal((await call(client, 'status', { kind: 'checkpoints' })).isError, true);
    const allowed = await call(client, 'status', { kind: 'checkpoints', workspace_id: app.workspace_id });
    assert.equal(allowed.isError, undefined);
    assert.deepEqual(allowed.structuredContent.checkpoints, []);
    const denied = await call(client, 'status', { kind: 'checkpoints', workspace_id: lib.workspace_id });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /Checkpoints are unavailable/);
  }, { inMemory: true });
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

    const cpListReadOnly = await call(client, 'status', { kind: 'checkpoints' });
    assert.equal(cpListReadOnly.isError, undefined);
    assert.equal(cpListReadOnly.structuredContent.checkpoints.length, 1);
    assert.equal(cpListReadOnly.structuredContent.workspace_id, workspace_id);

    const cpList = await call(client, 'checkpoint', { workspace_id, action: 'list' });
    assert.equal(cpList.isError, undefined);
    assert.equal(cpList.structuredContent.checkpoints.length, 1);
    assert.deepEqual(cpListReadOnly.structuredContent, cpList.structuredContent);
    assert.deepEqual(cpListReadOnly.content, cpList.content);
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

    // 4. apply_patch secret-guard reports (path:line, rule) without leaking the secret value
    const fakeSecret = ['sk', 'writetest1234567890'].join('-');
    const blockedWrite = await call(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'src/secret-check.ts',
        expected_sha256: null,
        content: `const safe = 1;\nconst leak = "${fakeSecret}";\n`
      }]
    });
    assert.equal(blockedWrite.isError, true);
    assert.match(blockedWrite.content[0].text, /Secret-looking patched content is blocked \(src\/secret-check\.ts:2, rule: openai_key\)/);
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
    assert.equal(symbolSearch.structuredContent.analysis.status, 'ok');
    assert.match(symbolSearch.content[0].text, /^Analysis — symbol/);
    assert.match(symbolSearch.content[0].text, /Definitions\nsrc\/math\.ts:\d+: export function add/);

    const impactSearch = await call(client, 'search', { workspace_id, query: 'add', intent: 'impact' });
    assert.equal(impactSearch.isError, undefined);
    assert.equal(impactSearch.structuredContent.analysis.status, 'ok');
    assert.match(impactSearch.content[0].text, /^Analysis — impact/);
    assert.match(impactSearch.content[0].text, /Definitions\nsrc\/math\.ts:/);
    assert.match(impactSearch.content[0].text, /References\nsrc\/index\.ts:/);

    const regexStructured = await call(client, 'search', { workspace_id, query: 'add', regex: true, intent: 'symbol' });
    if (!regexStructured.isError) {
      assert.equal(regexStructured.structuredContent.analysis.status, 'lexical_fallback');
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

test('manifest classification and important file highlights preserve diversity and overflow', async () => {
  for (const manifest of [
    'package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml',
    'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Package.swift',
    'Gemfile', 'composer.json', 'Makefile', 'CMakeLists.txt',
    'deno.json', 'deno.jsonc', 'flake.nix', 'app.csproj', 'app.sln'
  ]) {
    assert.equal(isManifestFile(`packages/example/${manifest}`), true, manifest);
    assert.equal(classifyFileRole(`packages/example/${manifest}`), 'config', manifest);
  }
  assert.equal(isManifestFile('tsconfig.json'), false);
  assert.equal(classifyFileRole('tsconfig.json'), 'config');

  await withServer({}, async ({ client, root }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;
    const fixture = [
      'AGENTS.md', 'README.md', 'tsconfig.json',
      'packages/a/app.csproj', 'packages/a/deno.json', 'packages/a/Gemfile',
      'packages/a/package.json', 'packages/b/deno.jsonc', 'packages/c/flake.nix',
      'packages/a/AGENTS.md', 'packages/a/README.md',
      'config/AGENTS.md', 'config/README.md',
      ...Array.from({ length: 10 }, (_, i) => `docs/doc-${i}/README.md`)
    ];
    for (const file of fixture) {
      const parts = file.split('/');
      await mkdir(join(root, ...parts.slice(0, -1)), { recursive: true });
      await writeFile(join(root, ...parts), 'example\n');
    }
    const inspect = (path) => call(client, 'inspect_workspace', { workspace_id, path, detail: 'summary' });
    const result = await inspect('.');
    assert.equal(result.isError, undefined);
    const { important_files: important, files, project_types } = result.structuredContent;
    assert.deepEqual(new Set(important), new Set(['package.json', ...fixture]));
    assert.equal(important.length, fixture.length + 1);
    assert.equal(important[0], 'AGENTS.md');
    const highlights = important.slice(0, 10);
    assert.equal(highlights.filter(file => file.startsWith('packages/a/')).length, 2);
    assert.ok(highlights.includes('packages/b/deno.jsonc'));
    assert.ok(highlights.includes('packages/c/flake.nix'));
    assert.equal(highlights.filter(file => /\/(README|AGENTS)\.md$/.test(file)).length, 2);
    assert.ok(highlights.includes('config/AGENTS.md'));
    assert.ok(highlights.includes('config/README.md'));
    assert.equal(files.find(file => file.path === 'config/README.md').role, 'config');
    assert.equal(files.find(file => file.path === 'packages/a/app.csproj').role, 'config');
    assert.ok(project_types.includes('dotnet'));
    assert.ok(project_types.includes('deno'));
    const overflow = important.slice(10);
    assert.ok(overflow.indexOf('packages/a/Gemfile') < overflow.indexOf('docs/doc-0/README.md'));

    // When the diversity pass yields nine candidates, the next sorted overflow
    // candidate must occupy slot ten, and every subsequent candidate is retained.
    await rm(join(root, 'tsconfig.json'));
    const sparse = await inspect('.');
    assert.equal(sparse.isError, undefined);
    assert.equal(sparse.structuredContent.important_files[9], overflow[0]);
    assert.deepEqual(sparse.structuredContent.important_files.slice(10), overflow.slice(1));
    assert.deepEqual(new Set(sparse.structuredContent.important_files), new Set(important.filter(file => file !== 'tsconfig.json')));

    const scoped = await inspect('packages/a');
    assert.equal(scoped.isError, undefined);
    assert.equal(scoped.structuredContent.important_files[0], 'packages/a/AGENTS.md');
    assert.deepEqual(new Set(scoped.structuredContent.important_files.slice(1)), new Set(fixture.filter(file =>
      file.startsWith('packages/a/') && !file.endsWith('/AGENTS.md')
    )));
  }, { inMemory: true });
});

test('detailed important file ranking uses incoming dependencies without changing warm summary ranking', async () => {
  await withServer({}, async ({ client, root }) => {
    const listed = await call(client, 'list_workspaces');
    const workspace_id = listed.structuredContent.available_roots[0].workspace_id;
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'alpha.ts'), 'export const alpha = 1;\n');
    await writeFile(join(root, 'config', 'zeta.ts'), 'export const zeta = 2;\n');
    await writeFile(join(root, 'src', 'uses-config.ts'), 'import { zeta } from "../config/zeta.js";\nexport const result = zeta;\n');

    const full = await call(client, 'inspect_workspace', { workspace_id, detail: 'full' });
    assert.equal(full.isError, undefined);
    assert.ok(full.structuredContent.relationships.some(r => r.to === 'config/zeta.ts'));
    assert.deepEqual(full.structuredContent.important_files.filter(file => file.startsWith('config/')), ['config/zeta.ts', 'config/alpha.ts']);
    const summary = await call(client, 'inspect_workspace', { workspace_id, detail: 'summary' });
    assert.equal(summary.isError, undefined);
    assert.equal(summary.structuredContent.cache.hit, true);
    assert.deepEqual(summary.structuredContent.important_files.filter(file => file.startsWith('config/')), ['config/alpha.ts', 'config/zeta.ts']);
  }, { inMemory: true });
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
    assert.equal(res.status, 'partial');
    assert.ok(res.matches.some(m => m.path === 'src/batch_35.ts'));
    assert.equal(res.coverage.analyzedFiles, 40);
    const regex = await searchWorkspaceStructured(config, guard, workspace, { query: 'needle', regex: true });
    assert.equal(regex.status, 'lexical_fallback');
    assert.ok(regex.warnings.length > 0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('structured search renders one bounded grouped view and preserves lexical text for incomplete or filtered results', async () => {
  await withServer({}, async ({ client, root }) => {
    const workspace_id = (await call(client, 'list_workspaces')).structuredContent.available_roots[0].workspace_id;
    const lexical = await call(client, 'search', { workspace_id, query: 'add' });
    assert.equal(lexical.isError, undefined);
    assert.equal(lexical.structuredContent.analysis, undefined);
    assert.equal(lexical.content[0].text, [
      ...lexical.structuredContent.matches.map(match => `${match.path}:${match.line}: ${match.text}`),
      'For surrounding lines use read with the matching path and around_line set to the line number.'
    ].join('\n'));

    for (const intent of ['symbol', 'impact']) {
      const result = await call(client, 'search', { workspace_id, query: 'add', intent });
      assert.equal(result.isError, undefined);
      assert.equal(result.structuredContent.analysis.status, 'ok');
      assert.deepEqual(result.structuredContent.matches, lexical.structuredContent.matches);
      assert.ok(result.content[0].text.startsWith(`Analysis — ${intent}\nReturned — `));
      assert.match(result.content[0].text, /Definitions\nsrc\/math\.ts:1: export function add/);
      assert.match(result.content[0].text, /References\nsrc\/index\.ts:1: import/);
      assert.match(result.content[0].text, /For surrounding lines use read/);
      for (const match of lexical.structuredContent.matches) {
        assert.equal(result.content[0].text.split(`${match.path}:${match.line}:`).length - 1, 1);
      }
    }

    for (const filter of [{ glob: '**/index.ts' }, { include_hidden: true }, { include_ignored: true }]) {
      const args = { workspace_id, query: 'add', ...filter };
      const plain = await call(client, 'search', args);
      const grouped = await call(client, 'search', { ...args, intent: 'symbol' });
      assert.equal(grouped.structuredContent.analysis.status, 'ok');
      assert.ok(grouped.content[0].text.startsWith(`${plain.content[0].text}\n\nAnalysis — symbol`));
    }

    const empty = { workspace_id, query: 'absentNeedle' };
    const plainEmpty = await call(client, 'search', empty);
    const groupedEmpty = await call(client, 'search', { ...empty, intent: 'symbol' });
    assert.equal(groupedEmpty.structuredContent.analysis.status, 'ok');
    assert.equal(groupedEmpty.structuredContent.analysis.matches.length, 0);
    assert.ok(groupedEmpty.content[0].text.startsWith(`${plainEmpty.content[0].text}\n\nAnalysis — symbol`));

    await writeFile(join(root, 'src', 'many.ts'), `   // repeatedNeedle ${'한'.repeat(200)}\n`.repeat(50));
    const repeated = { workspace_id, query: 'repeatedNeedle' };
    const bounded = await call(client, 'search', { ...repeated, intent: 'text' });
    assert.equal(bounded.structuredContent.analysis.status, 'ok');
    assert.ok(bounded.content[0].text.startsWith('Analysis — text'));
    assert.ok(Buffer.byteLength(bounded.content[0].text) <= 6 * 1024);
    assert.match(bounded.content[0].text, /For surrounding lines use read/);

    const exposedPrefix = ['sk', 'ab'].join('-');
    await writeFile(join(root, 'src', 'redacted.ts'), `${'// redactNeedle'.padEnd(394, ' ')}${exposedPrefix}cdef1234567890\n`);
    const redacted = await call(client, 'search', { workspace_id, query: 'redactNeedle', intent: 'text' });
    assert.equal(redacted.structuredContent.analysis.status, 'ok');
    assert.ok(!redacted.content[0].text.includes(exposedPrefix));
    assert.ok(!redacted.structuredContent.analysis.matches[0].text.includes(exposedPrefix));

    const plainPartial = await call(client, 'search', { ...repeated, max_results: 1 });
    const partial = await call(client, 'search', { ...repeated, max_results: 1, intent: 'text' });
    assert.equal(partial.structuredContent.analysis.status, 'partial');
    assert.ok(partial.content[0].text.startsWith(`${plainPartial.content[0].text}\n\nAnalysis — text (partial)`));
    assert.equal(partial.content[0].text.split('Warning — ').length - 1, 1);

    // Whitespace is a valid lexical query, but it is rejected by structured analysis.
    const whitespace = { workspace_id, query: '   ' };
    const plainWhitespace = await call(client, 'search', whitespace);
    const failed = await call(client, 'search', { ...whitespace, intent: 'text' });
    assert.equal(failed.structuredContent.analysis.status, 'error');
    assert.ok(failed.content[0].text.startsWith(`${plainWhitespace.content[0].text}\n\nAnalysis — text (error`));
    assert.match(failed.content[0].text, /Warning — Repository analysis unavailable/);
  }, { inMemory: true });
});

test('disabled structured search reports its status and retains lexical matches', async () => {
  await withServer({ analysisEnabled: false }, async ({ client }) => {
    const workspace_id = (await call(client, 'list_workspaces')).structuredContent.available_roots[0].workspace_id;
    const args = { workspace_id, query: 'add' };
    const lexical = await call(client, 'search', args);
    const structured = await call(client, 'search', { ...args, intent: 'symbol' });
    assert.equal(structured.isError, undefined);
    assert.equal(structured.structuredContent.analysis.status, 'disabled');
    assert.deepEqual(structured.structuredContent.matches, lexical.structuredContent.matches);
    assert.ok(structured.content[0].text.startsWith(`${lexical.content[0].text}\n\nAnalysis — symbol (disabled`));
    assert.equal(structured.content[0].text.split('Warning — ').length - 1, 1);
    assert.match(structured.content[0].text, /Warning — Repository analysis is disabled by configuration/);
  }, { inMemory: true });
});

test('open_workspace compound context and search multi-query + include_sha256 support one-shot exploration and patching', async () => {
  await withServer({ write: true }, async ({ client, root }) => {
    await writeFile(join(root, 'AGENTS.md'), '# Agent Guide\nKeep edits atomic.\n');
    const workspace_id = (await call(client, 'list_workspaces')).structuredContent.available_roots[0].workspace_id;

    // 1. open_workspace bundles AGENTS.md, git status/log, summary inspect, and read_files in one call.
    const opened = await call(client, 'open_workspace', {
      workspace_id,
      include_agents: true,
      include_git_status: true,
      include_git_log: 3,
      include_inspect: 'summary',
      read_files: ['package.json', { path: 'src/math.ts', mode: 'outline' }]
    });
    assert.equal(opened.isError, undefined, opened.content[0].text);
    assert.match(opened.content[0].text, /## Workspace instructions \(AGENTS\.md\)/);
    assert.match(opened.content[0].text, /## Git status/);
    assert.match(opened.content[0].text, /## Git log/);
    assert.match(opened.content[0].text, /## Workspace Analysis/);
    assert.match(opened.content[0].text, /## Read files/);
    assert.equal(opened.structuredContent.agents_text.includes('Keep edits atomic.'), true);
    assert.equal(opened.structuredContent.git_log.available, true);
    assert.ok(opened.structuredContent.git_log.commits.length >= 1);
    assert.equal(opened.structuredContent.inspect.scope, undefined);
    assert.equal(opened.structuredContent.inspect.path, '.');
    assert.ok(opened.structuredContent.inspect.important_files.includes('AGENTS.md'));
    assert.equal(opened.structuredContent.read_files.files.length, 2);
    assert.equal(opened.structuredContent.read_files.files[0].path, 'package.json');
    assert.equal(opened.structuredContent.read_files.files[0].status, 'ok');
    assert.equal(opened.structuredContent.read_files.files[1].path, 'src/math.ts');
    assert.equal(opened.structuredContent.read_files.files[1].status, 'ok');
    assert.match(opened.structuredContent.read_files.files[1].sha256, /^[a-f0-9]{64}$/);

    // 2. search supports multi-query batch + include_sha256 and feeds directly into apply_patch without an extra read.
    const multi = await call(client, 'search', {
      workspace_id,
      queries: ['export function add', 'export const total'],
      include_sha256: true
    });
    assert.equal(multi.isError, undefined, multi.content[0].text);
    assert.equal(multi.structuredContent.queries.length, 2);
    assert.ok(multi.structuredContent.queries[0].matches.some(m => m.path === 'src/math.ts'));
    assert.ok(multi.structuredContent.queries[1].matches.some(m => m.path === 'src/index.ts'));
    assert.match(multi.structuredContent.file_sha256['src/math.ts'], /^[a-f0-9]{64}$/);
    assert.match(multi.structuredContent.file_sha256['src/index.ts'], /^[a-f0-9]{64}$/);
    assert.match(multi.content[0].text, /## Query 1: export function add/);
    assert.match(multi.content[0].text, /## Query 2: export const total/);
    assert.match(multi.content[0].text, /## File SHA-256/);

    // Direct apply_patch using the SHA-256 returned by search.
    const directPatch = await call(client, 'apply_patch', {
      workspace_id,
      changes: [{
        path: 'src/math.ts',
        expected_sha256: multi.structuredContent.file_sha256['src/math.ts'],
        edits: [{ old_text: 'return a + b;', new_text: 'return (a + b);' }]
      }]
    });
    assert.equal(directPatch.isError, undefined, directPatch.content[0].text);
    assert.equal(directPatch.structuredContent.files[0].status, 'updated');

    // 3. Invalid search selector combinations are rejected cleanly.
    const both = await call(client, 'search', { workspace_id, query: 'add', queries: ['add'] });
    assert.equal(both.isError, true);
    const neither = await call(client, 'search', { workspace_id });
    assert.equal(neither.isError, true);
    const symbolAndQueries = await call(client, 'search', { workspace_id, symbol: 'add', queries: ['add'] });
    assert.equal(symbolAndQueries.isError, true);
  }, { inMemory: true });
});

test('git log accepts UTC Z commit dates and shared gitOps helpers prioritize lockfile diffs', async () => {
  await withServer({ write: true }, async ({ client, root }) => {
    const workspace_id = (await call(client, 'list_workspaces')).structuredContent.available_roots[0].workspace_id;

    // Author a commit explicitly in UTC so git %cI emits trailing 'Z'.
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    execFileSync('git', ['add', 'package-lock.json'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'UTC commit check'], {
      cwd: root,
      stdio: 'ignore',
      env: { ...process.env, TZ: 'UTC', GIT_AUTHOR_DATE: '2026-12-29T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-29T00:00:00Z' }
    });

    const gitRes = await call(client, 'git', { workspace_id, include: ['log'], limit: 2 });
    assert.equal(gitRes.isError, undefined, gitRes.content[0].text);
    assert.equal(gitRes.structuredContent.log.available, true);
    assert.equal(gitRes.structuredContent.log.commits[0].subject, 'UTC commit check');
    assert.match(gitRes.structuredContent.log.commits[0].date, /Z$/);

    const opened = await call(client, 'open_workspace', { workspace_id, include_git_log: 2, include_tree: false });
    assert.equal(opened.isError, undefined, opened.content[0].text);
    assert.equal(opened.structuredContent.git_log.available, true);
    assert.equal(opened.structuredContent.git_log.commits[0].subject, 'UTC commit check');

    // Directly exercise Windows-shared gitOps helpers on all platforms.
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"demo":{"version":"2.0.0"}}}\n');
    await writeFile(join(root, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b + 99;\n}\n');
    const config = {
      root,
      allowedRoots: [root],
      blockedGlobs: [],
      maxOutputBytes: 64 * 1024,
      maxReadBytes: 64 * 1024,
      maxWriteBytes: 64 * 1024,
      bashMode: 'off',
      writeMode: 'off',
      geminiProfile: true,
      exposeAbsolutePaths: false
    };
    const workspace = { id: workspace_id, name: 'app', root };
    const guard = new PathGuard(config);

    const structuredLog = readGitLogStructured(config, workspace, 2);
    assert.equal(structuredLog.available, true);
    assert.equal(structuredLog.commits.length, 2);
    assert.equal(structuredLog.commits[0].subject, 'UTC commit check');
    assert.match(structuredLog.commits[0].date, /Z$/);
    assert.equal(structuredLog.commits[1].subject, 'Initial commit');

    // Non-git directory returns unavailable cleanly; empty git repo returns available with 0 commits.
    const emptyRepo = join(root, '..', 'empty-git-repo');
    const nonGitDir = join(root, '..', 'plain-dir');
    await mkdir(emptyRepo);
    await mkdir(nonGitDir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: emptyRepo, stdio: 'ignore' });
    const emptyLog = readGitLogStructured({ ...config, root: emptyRepo, allowedRoots: [emptyRepo] }, { id: 'empty', name: 'empty', root: emptyRepo }, 5);
    assert.deepEqual(emptyLog, { available: true, commits: [] });
    const nonGitLog = readGitLogStructured({ ...config, root: nonGitDir, allowedRoots: [nonGitDir] }, { id: 'plain', name: 'plain', root: nonGitDir }, 5);
    assert.equal(nonGitLog.available, false);
    assert.deepEqual(nonGitLog.commits, []);

    const diffRes = await readGitReviewDiff(config, guard, workspace);
    assert.equal(diffRes.error, undefined);
    assert.match(diffRes.diff, /return a \+ b \+ 99;/);
    assert.match(diffRes.diff, /Deferred low-priority diff previews \(1\): package-lock\.json/);
    assert.equal(diffRes.diff.includes('"version":"2.0.0"'), false);

    const explicitLock = await readGitReviewDiff(config, guard, workspace, 'package-lock.json');
    assert.equal(explicitLock.error, undefined);
    assert.match(explicitLock.diff, /"version":"2\.0\.0"/);
    assert.equal(explicitLock.diff.includes('Deferred low-priority diff previews'), false);

    // Blocked files (e.g., tracked .env) are excluded from readGitReviewDiff even when unscoped without lockfile deferral.
    await writeFile(join(root, '.env'), 'PUBLIC_FLAG=one\n');
    execFileSync('git', ['add', '.env'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Track env fixture'], { cwd: root, stdio: 'ignore' });
    await writeFile(join(root, '.env'), 'PUBLIC_FLAG=two\n');
    const blockedGuard = new PathGuard({ ...config, blockedGlobs: ['**/.env', '**/.env.*'] });
    const filteredDiff = await readGitReviewDiff({ ...config, blockedGlobs: ['**/.env', '**/.env.*'] }, blockedGuard, workspace);
    assert.equal(filteredDiff.error, undefined);
    assert.match(filteredDiff.diff, /return a \+ b \+ 99;/);
    assert.equal(filteredDiff.diff.includes('PUBLIC_FLAG'), false);
    assert.equal(filteredDiff.diff.includes('.env'), false);
  }, { inMemory: true });
});
