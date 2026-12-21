import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startBackend } from '../dist/http.js';

const cli = fileURLToPath(new URL('../bin/future-worker.mjs', import.meta.url));
const origin = 'https://skills-worker.example.test';
const resource = origin + '/mcp';
const redirect = ['https:/', 'oauth-redirect.googleusercontent.com', 'r', 'future-worker-skills-test'].join('/');
const random = () => randomBytes(32).toString('base64url');
const runCli = args => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 60_000, windowsHide: true });

async function freePort() {
  const reserved = createServer();
  reserved.listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const { port } = reserved.address();
  await new Promise(resolve => reserved.close(resolve));
  return port;
}

async function connectClient(url, token) {
  const client = new Client({ name: 'test-skills-pull', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  });
  await client.connect(transport);
  return {
    client,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    close: () => client.close()
  };
}

async function makeSkill(baseDir, dirName, skillMd, extraFiles = {}) {
  const dir = path.join(baseDir, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), skillMd, 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('Zero-Pollution Pull: global --skills-dir, workspace override, optional workspace_id, fuzzy matching, and fault isolation', async t => {
  const rootTmp = await mkdtemp(path.join(os.tmpdir(), 'fw-skills-pull-'));
  const realTmp = fs.realpathSync.native(rootTmp);
  const wsA = path.join(realTmp, 'project-a');
  const wsB = path.join(realTmp, 'project-b');
  const skillsDir = path.join(realTmp, 'global-skills');
  const cfgDir = path.join(realTmp, 'private-cfg');
  t.after(() => rm(realTmp, { recursive: true, force: true, maxRetries: 3 }));

  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(skillsDir), mkdir(cfgDir, { mode: 0o700 })]);

  // Global skills
  await makeSkill(
    skillsDir,
    'gemini-frontend-design',
    `---\nname: gemini-frontend-design\ndescription: Design bold editorial web interfaces.\n---\n\n# Frontend Design\nGlobal frontend design instructions.\n`,
    { 'references/tokens.md': '# Tokens\nPrimary ink #111111.\n' }
  );
  await makeSkill(
    skillsDir,
    'visual-qa',
    `---\nname: visual-qa\ndescription: Run browser visual QA checks.\n---\n\n# Visual QA\nGlobal visual QA guide.\n`,
    { 'scripts/check.mjs': 'console.log("SCRIPT_OK:" + process.env.FW_SKILLS_DIR);\n' }
  );
  await makeSkill(
    skillsDir,
    'shared-lint',
    `---\nname: shared-lint\ndescription: Global default linter skill.\n---\n\n# Shared Lint (Global)\n`
  );
  await makeSkill(
    skillsDir,
    'alpha-review',
    `---\nname: alpha-review\ndescription: Alpha code review checklist.\n---\n\n# Alpha Review\n`
  );
  await makeSkill(
    skillsDir,
    'alpha-release',
    `---\nname: alpha-release\ndescription: Alpha release procedure.\n---\n\n# Alpha Release\n`
  );
  const longSkillDescription = [
    'Coordinate multi-step deployment workflows across staging and production clusters,',
    'validate release manifests, verify rollback snapshots, and notify downstream owners',
    'before promoting immutable artifacts with tail-marker-should-be-clipped.'
  ].join('\n  ');
  await makeSkill(
    skillsDir,
    'verbose-ops',
    `---\nname: verbose-ops\ndescription: |\n  ${longSkillDescription}\n---\n\n# Verbose Ops\n`
  );

  // Invalid global skill (contains secret) should be skipped without breaking valid skills
  const secretLine = ['CONNECTOR_TOKEN', 'example7'].join('=');
  await makeSkill(
    skillsDir,
    'broken-secret-skill',
    `---\nname: broken-secret-skill\ndescription: Should be skipped.\n---\n\n${secretLine}\n`
  );
  // Directory without SKILL.md should be ignored
  await mkdir(path.join(skillsDir, 'not-a-skill'), { recursive: true });
  await writeFile(path.join(skillsDir, 'not-a-skill', 'README.md'), 'just notes\n');

  // Workspace skill in project-a that overrides global shared-lint
  await makeSkill(
    path.join(wsA, 'skills'),
    'shared-lint',
    `---\nname: shared-lint\ndescription: Project-A custom linter rules.\n---\n\n# Shared Lint (Workspace A)\n`
  );
  await makeSkill(
    path.join(wsA, 'skills'),
    'project-a-only',
    `---\nname: project-a-only\ndescription: Private workflow for project A.\n---\n\n# Project A Only\n`
  );

  const catalogPath = path.join(cfgDir, 'skills.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      skills: [
        { workspaceRoot: wsA, directory: 'skills/shared-lint' },
        { workspaceRoot: wsA, directory: 'skills/project-a-only' }
      ]
    }, null, 2),
    { mode: 0o600 }
  );
  if (process.platform !== 'win32') await chmod(catalogPath, 0o600);

  const backend = await startBackend({
    root: wsA,
    roots: [wsA, wsB],
    write: true,
    bashFull: true,
    skillsDir,
    skillCatalogFile: catalogPath
  });
  t.after(() => backend.close());

  // /healthz confirms skills + skills_dir enabled
  const healthRes = await fetch(`http://127.0.0.1:${backend.port}/healthz`, {
    headers: { authorization: `Bearer ${backend.token}` }
  });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.capabilities.skills, true);
  assert.equal(health.capabilities.skills_dir, true);

  const conn = await connectClient(`http://127.0.0.1:${backend.port}/mcp`, backend.token);
  t.after(() => conn.close());

  // 1. Zero-Pollution: load_skill description must NOT list individual skill names/descriptions
  const { tools } = await conn.client.listTools();
  const loadSkillTool = tools.find(tool => tool.name === 'load_skill');
  assert.ok(loadSkillTool, 'load_skill must be registered');
  assert.doesNotMatch(loadSkillTool.description, /gemini-frontend-design|visual-qa|shared-lint|project-a-only/);

  // 2. Zero-Pollution: list_workspaces must NOT dump global skills; open_workspace defaults include_skills=false
  const listed = await conn.call('list_workspaces');
  assert.equal(listed.isError, undefined);
  assert.doesNotMatch(listed.content[0].text, /gemini-frontend-design|visual-qa/);
  const [projA, projB] = listed.structuredContent.available_roots;

  const openedDefault = await conn.call('open_workspace', { workspace_id: projA.workspace_id });
  assert.equal(openedDefault.isError, undefined);
  assert.equal(openedDefault.structuredContent.published_skills, undefined);
  assert.doesNotMatch(openedDefault.content[0].text, /## Published skills/);

  const openedWithSkills = await conn.call('open_workspace', { workspace_id: projA.workspace_id, include_skills: true });
  assert.equal(openedWithSkills.isError, undefined);
  assert.ok(openedWithSkills.structuredContent.published_skills.some(s => s.name === 'gemini-frontend-design' && s.scope === 'global'));
  assert.ok(openedWithSkills.structuredContent.published_skills.some(s => s.name === 'project-a-only' && s.scope === 'workspace'));
  // Long multiline skill descriptions are collapsed and clipped in listing text, while structuredContent keeps full text
  const openVerboseLine = openedWithSkills.content[0].text.split('\n').find(line => line.startsWith('- verbose-ops: '));
  assert.ok(openVerboseLine, 'open_workspace should list verbose-ops');
  assert.ok(openVerboseLine.endsWith('…'), `expected truncated description, got: ${openVerboseLine}`);
  assert.ok(Array.from(openVerboseLine.slice('- verbose-ops: '.length)).length <= 180);
  assert.doesNotMatch(openVerboseLine, /tail-marker-should-be-clipped/);
  const openVerboseStructured = openedWithSkills.structuredContent.published_skills.find(s => s.name === 'verbose-ops');
  assert.match(openVerboseStructured.description, /tail-marker-should-be-clipped/);

  // 3. Multi-workspace isolation when workspace_id is omitted: only global skills visible
  const globalList = await conn.call('load_skill', {});
  assert.equal(globalList.isError, undefined);
  const globalVerboseLine = globalList.content[0].text.split('\n').find(line => line.startsWith('- verbose-ops [global]: '));
  assert.ok(globalVerboseLine, 'load_skill({}) should list verbose-ops');
  assert.ok(globalVerboseLine.endsWith('…'), `expected truncated description, got: ${globalVerboseLine}`);
  assert.ok(Array.from(globalVerboseLine.slice('- verbose-ops [global]: '.length)).length <= 180);
  assert.doesNotMatch(globalVerboseLine, /tail-marker-should-be-clipped/);
  assert.match(globalList.structuredContent.skills.find(s => s.name === 'verbose-ops').description, /tail-marker-should-be-clipped/);
  const globalNames = globalList.structuredContent.skills.map(s => s.name);
  assert.ok(globalNames.includes('gemini-frontend-design'));
  assert.ok(globalNames.includes('visual-qa'));
  assert.ok(globalNames.includes('shared-lint'));
  assert.equal(globalNames.includes('project-a-only'), false, 'workspace skill must not leak without workspace_id');
  assert.equal(globalNames.includes('broken-secret-skill'), false, 'invalid global skill must be skipped');

  // Workspace override: with projA workspace_id, shared-lint resolves to workspace version; with projB, global version
  const wsALint = await conn.call('load_skill', { workspace_id: projA.workspace_id, name: 'shared-lint' });
  assert.equal(wsALint.isError, undefined);
  assert.equal(wsALint.structuredContent.skill.source, 'workspace');
  assert.equal(wsALint.structuredContent.match_kind, 'exact');
  assert.match(wsALint.content[0].text, /Shared Lint \(Workspace A\)/);

  const wsBLint = await conn.call('load_skill', { workspace_id: projB.workspace_id, name: 'shared-lint' });
  assert.equal(wsBLint.isError, undefined);
  assert.equal(wsBLint.structuredContent.skill.source, 'global');
  assert.match(wsBLint.content[0].text, /Shared Lint \(Global\)/);

  // 4. Fuzzy matching (suffix, separator normalization, typo, ambiguity, missing)
  const suffixMatch = await conn.call('load_skill', { name: 'frontend-design', list_files: true });
  assert.equal(suffixMatch.isError, undefined);
  assert.equal(suffixMatch.structuredContent.match_kind, 'fuzzy');
  assert.equal(suffixMatch.structuredContent.skill.name, 'gemini-frontend-design');
  assert.match(suffixMatch.content[0].text, /\[Resolved "frontend-design" -> "gemini-frontend-design" \(global\)\]/);
  assert.match(suffixMatch.content[0].text, /references\/tokens\.md/);

  // Load supporting file via fuzzy name
  const refFile = await conn.call('load_skill', { name: 'frontend-design', subpath: 'references/tokens.md' });
  assert.equal(refFile.isError, undefined);
  assert.match(refFile.content[0].text, /Primary ink #111111/);

  // Separator normalization: visual_qa -> visual-qa + scripts hint in Full Bash
  const normMatch = await conn.call('load_skill', { name: 'visual_qa' });
  assert.equal(normMatch.isError, undefined);
  assert.equal(normMatch.structuredContent.match_kind, 'fuzzy');
  assert.equal(normMatch.structuredContent.skill.name, 'visual-qa');
  assert.equal(normMatch.structuredContent.skill.has_scripts, true);
  assert.match(normMatch.content[0].text, /Skill scripts root: "\$FW_SKILLS_DIR\/visual-qa"/);

  // Typo fallback via Levenshtein distance
  const typoMatch = await conn.call('load_skill', { name: 'gemini-frontnd-design' });
  assert.equal(typoMatch.isError, undefined);
  assert.equal(typoMatch.structuredContent.match_kind, 'fuzzy');
  assert.equal(typoMatch.structuredContent.skill.name, 'gemini-frontend-design');

  // Ambiguous fuzzy match returns helpful error listing candidates
  const ambiguous = await conn.call('load_skill', { name: 'alpha' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Multiple skills match "alpha"/);
  assert.match(ambiguous.content[0].text, /alpha-review/);
  assert.match(ambiguous.content[0].text, /alpha-release/);

  // Non-existent skill lists available names
  const missing = await conn.call('load_skill', { name: 'nonexistent-xyz' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /not found/i);
  assert.match(missing.content[0].text, /gemini-frontend-design/);

  // 5. Bash FW_SKILLS_DIR injection & path redaction
  const runScript = await conn.call('bash', {
    workspace_id: projA.workspace_id,
    command: 'node "$FW_SKILLS_DIR/visual-qa/scripts/check.mjs"'
  });
  assert.equal(runScript.isError, undefined, runScript.content[0].text);
  // Output executes using real path, then host skillsDir path is redacted to [skills]
  assert.match(runScript.content[0].text, /SCRIPT_OK:\[skills\]/);
  assert.doesNotMatch(runScript.content[0].text, new RegExp(skillsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('Hot Reload: adding, editing, and removing skills in --skills-dir and --skills-config reflects immediately without restart', async t => {
  const rootTmp = await mkdtemp(path.join(os.tmpdir(), 'fw-skills-hot-'));
  const realTmp = fs.realpathSync.native(rootTmp);
  const ws = path.join(realTmp, 'app');
  const skillsDir = path.join(realTmp, 'skills-hub');
  const cfgDir = path.join(realTmp, 'cfg');
  t.after(() => rm(realTmp, { recursive: true, force: true, maxRetries: 3 }));

  await Promise.all([mkdir(ws), mkdir(skillsDir), mkdir(cfgDir, { mode: 0o700 })]);
  await makeSkill(skillsDir, 'alpha', `---\nname: alpha\ndescription: Alpha v1\n---\n\nVersion One\n`);
  await makeSkill(path.join(ws, 'skills'), 'ws-skill', `---\nname: ws-skill\ndescription: WS v1\n---\n\nWorkspace Version One\n`);

  const catalogPath = path.join(cfgDir, 'skills.json');
  await writeFile(
    catalogPath,
    JSON.stringify({ version: 1, skills: [{ workspaceRoot: ws, directory: 'skills/ws-skill' }] }),
    { mode: 0o600 }
  );
  if (process.platform !== 'win32') await chmod(catalogPath, 0o600);

  const backend = await startBackend({
    root: ws,
    write: false,
    bashFull: false,
    skillsDir,
    skillCatalogFile: catalogPath
  });
  t.after(() => backend.close());

  const conn = await connectClient(`http://127.0.0.1:${backend.port}/mcp`, backend.token);
  t.after(() => conn.close());

  // Initial state
  const v1 = await conn.call('load_skill', { name: 'alpha' });
  assert.equal(v1.isError, undefined);
  assert.match(v1.content[0].text, /Version One/);

  // 1. Add a brand new global skill live
  await makeSkill(skillsDir, 'beta-new', `---\nname: beta-new\ndescription: Newly added skill\n---\n\nHot Added Beta\n`);
  const beta = await conn.call('load_skill', { name: 'beta-new' });
  assert.equal(beta.isError, undefined);
  assert.match(beta.content[0].text, /Hot Added Beta/);

  // 2. Edit existing global skill live
  await writeFile(path.join(skillsDir, 'alpha', 'SKILL.md'), `---\nname: alpha\ndescription: Alpha v2\n---\n\nVersion Two Updated\n`);
  const v2 = await conn.call('load_skill', { name: 'alpha' });
  assert.equal(v2.isError, undefined);
  assert.match(v2.content[0].text, /Version Two Updated/);

  // 3. Edit workspace skill live
  await writeFile(path.join(ws, 'skills', 'ws-skill', 'SKILL.md'), `---\nname: ws-skill\ndescription: WS v2\n---\n\nWorkspace Version Two\n`);
  const wsV2 = await conn.call('load_skill', { name: 'ws-skill' });
  assert.equal(wsV2.isError, undefined);
  assert.match(wsV2.content[0].text, /Workspace Version Two/);

  // 4. Delete global skill live
  await rm(path.join(skillsDir, 'beta-new'), { recursive: true, force: true });
  const deleted = await conn.call('load_skill', { name: 'beta-new' });
  assert.equal(deleted.isError, true);
  assert.match(deleted.content[0].text, /not found/i);

  // 5. Removing the entire --skills-dir after startup must NOT break unrelated MCP tools (no HTTP 500)
  await rm(skillsDir, { recursive: true, force: true });
  const workspacesStillWork = await conn.call('list_workspaces');
  assert.equal(workspacesStillWork.isError, undefined);
  const missingGlobalAfterRemoval = await conn.call('load_skill', { name: 'alpha' });
  assert.equal(missingGlobalAfterRemoval.isError, true);
  assert.match(missingGlobalAfterRemoval.content[0].text, /not found/i);
});

test('OAuth binding separation: enabling or changing --skills-dir preserves existing OAuth grant without re-enrollment', { timeout: 180_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-skills-oauth-'));
  const realDir = fs.realpathSync.native(dir);
  const state = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA, 'FutureWorker-SkillsTest-' + randomUUID())
    : path.join(realDir, 'state');
  const ws = path.join(realDir, 'project');
  const skillsDirA = path.join(realDir, 'skills-a');
  const skillsDirB = path.join(realDir, 'skills-b');
  t.after(async () => {
    await rm(state, { force: true, recursive: true, maxRetries: 3 });
    await rm(realDir, { force: true, recursive: true, maxRetries: 3 });
  });

  await Promise.all([mkdir(ws), mkdir(skillsDirA), mkdir(skillsDirB)]);
  await makeSkill(skillsDirA, 'dir-a-skill', `---\nname: dir-a-skill\ndescription: Skill from dir A\n---\n\nFrom Dir A\n`);
  await makeSkill(skillsDirB, 'dir-b-skill', `---\nname: dir-b-skill\ndescription: Skill from dir B\n---\n\nFrom Dir B\n`);

  const port = await freePort();
  const local = 'http://127.0.0.1:' + port;

  async function serve(extraArgs, verify) {
    const args = ['serve', '--origin', origin, '--port', String(port), '--state-dir', state, '--workspace', ws, ...extraArgs];
    const child = spawn(process.execPath, [cli, ...args], { windowsHide: true });
    const exit = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', part => { stderr += part; });
    try {
      let output = '';
      for await (const chunk of child.stdout) {
        output += chunk;
        if (output.includes('Gemini MCP URL ' + resource)) break;
      }
      assert.ok(output.includes('Gemini MCP URL ' + resource), 'Startup failed: ' + stderr);
      await verify();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exit;
    }
  }

  async function enroll() {
    const { stdout } = await runCli(['enroll', '--state-dir', state, '--origin', origin, '--redirect-uri', redirect]);
    const { clientId, clientSecret, setupKey } = JSON.parse(stdout);
    const verifier = random();
    const nonce = random();
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirect, resource, state: nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
    });
    const page = await fetch(local + '/oauth/authorize?' + query, { redirect: 'manual' });
    assert.equal(page.status, 200);
    const ticket = (await page.text()).match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.ok(ticket);
    const consent = await fetch(local + '/oauth/consent', {
      method: 'POST', headers: { origin }, body: new URLSearchParams({ ticket, key: setupKey }), redirect: 'manual'
    });
    assert.equal(consent.status, 200);
    const callback = new URL((await consent.text()).match(/href="([^"]+)"/)[1].replaceAll('&amp;', '&'));
    const tokenRes = await fetch(local + '/oauth/token', {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, resource,
        grant_type: 'authorization_code', redirect_uri: redirect,
        code: callback.searchParams.get('code'), code_verifier: verifier
      })
    });
    assert.equal(tokenRes.status, 200);
    return (await tokenRes.json()).access_token;
  }

  let accessToken;

  // Launch 1: no --skills-dir, enroll once
  await serve([], async () => {
    accessToken = await enroll();
    const conn = await connectClient(local + '/mcp', accessToken);
    try {
      const { tools } = await conn.client.listTools();
      assert.equal(tools.some(tool => tool.name === 'load_skill'), false);
    } finally {
      await conn.close();
    }
  });

  // Launch 2: same --state-dir, add --skills-dir A (NO re-enrollment!)
  await serve(['--skills-dir', skillsDirA], async () => {
    const conn = await connectClient(local + '/mcp', accessToken);
    try {
      const res = await conn.call('load_skill', { name: 'dir-a-skill' });
      assert.equal(res.isError, undefined, res.content[0].text);
      assert.match(res.content[0].text, /From Dir A/);
    } finally {
      await conn.close();
    }
  });

  // Launch 3: same --state-dir, switch to --skills-dir B (still NO re-enrollment!)
  await serve(['--skills-dir', skillsDirB], async () => {
    const conn = await connectClient(local + '/mcp', accessToken);
    try {
      const res = await conn.call('load_skill', { name: 'dir-b-skill' });
      assert.equal(res.isError, undefined, res.content[0].text);
      assert.match(res.content[0].text, /From Dir B/);
    } finally {
      await conn.close();
    }
  });

  // Launch 4: CLI rejects symlinked or workspace-overlapping skills dir
  const nestedSkills = path.join(ws, 'nested-skills');
  await mkdir(nestedSkills);
  await assert.rejects(
    runCli(['serve', '--origin', origin, '--port', String(port), '--state-dir', state, '--workspace', ws, '--skills-dir', nestedSkills]),
    error => error.code === 1 && /separate from registered workspaces/i.test(error.stderr)
  );
  if (process.platform !== 'win32') {
    const linkDir = path.join(realDir, 'skills-link');
    await symlink(skillsDirA, linkDir);
    await assert.rejects(
      runCli(['serve', '--origin', origin, '--port', String(port), '--state-dir', state, '--workspace', ws, '--skills-dir', linkDir]),
      error => error.code === 1 && /real directory|symbolic link/i.test(error.stderr)
    );
  }
});

test('Global skills accept Retina @2x assets, _meta folders, and re.compile scripts while still excluding @-prefixed private files', async t => {
  const { loadPublishedSkills } = await import('../dist/extensions/skillsCatalog.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-skills-retina-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  const skillsDir = path.join(dir, 'skills');
  await mkdir(ws);
  await mkdir(path.join(skillsDir, 'retina-skill', 'assets', '_meta'), { recursive: true });
  await mkdir(path.join(skillsDir, 'retina-skill', 'scripts'), { recursive: true });
  await writeFile(
    path.join(skillsDir, 'retina-skill', 'SKILL.md'),
    '---\nname: retina-skill\ndescription: Skill with Retina assets and regex helpers.\n---\n# Retina\n'
  );
  await writeFile(path.join(skillsDir, 'retina-skill', 'assets', 'hero@2x.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await writeFile(path.join(skillsDir, 'retina-skill', 'assets', 'preview-loop.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff]));
  await writeFile(path.join(skillsDir, 'retina-skill', 'assets', '_meta', 'index.md'), '# Meta\n');
  const secKey = ['SECRET', 'TOKEN'].join('_');
  const compileFn = ['re', 'compile'].join('.');
  await writeFile(
    path.join(skillsDir, 'retina-skill', 'scripts', 'helper.py'),
    `import re\n${secKey} = ${compileFn}(r"\\w+")\n`
  );

  await mkdir(path.join(skillsDir, 'private-at-skill'), { recursive: true });
  await writeFile(
    path.join(skillsDir, 'private-at-skill', 'SKILL.md'),
    '---\nname: private-at-skill\ndescription: Skill with private @ file excluded.\n---\n'
  );
  await writeFile(path.join(skillsDir, 'private-at-skill', 'secret@prod.txt'), 'not allowed\n');

  const catalog = loadPublishedSkills({
    allowedRoots: [ws],
    blockedGlobs: [],
    skillsDir
  });
  const listed = catalog.list().skills;
  assert.deepEqual(listed.map(s => s.frontmatter.name), ['private-at-skill', 'retina-skill']);
  assert.equal(catalog.warnings.length, 0);
  const retina = listed.find(s => s.frontmatter.name === 'retina-skill');
  assert.ok(retina.resources.some(r => r.uri.endsWith('/assets/hero@2x.png')));
  assert.equal(retina.resources.some(r => r.uri.endsWith('/assets/preview-loop.mp4')), false);
  assert.ok(retina.resources.some(r => r.uri.endsWith('/assets/_meta/index.md')));
  assert.ok(retina.resources.some(r => r.uri.endsWith('/scripts/helper.py')));
  const priv = listed.find(s => s.frontmatter.name === 'private-at-skill');
  assert.equal(priv.resources.some(r => r.uri.includes('secret@prod.txt')), false);
});

test('globalAllowlist in --skills-config filters global skills and hot-reloads without restart', async t => {
  const { loadPublishedSkills } = await import('../dist/extensions/skillsCatalog.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-skills-allowlist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  const skillsDir = path.join(dir, 'skills');
  const policyFile = path.join(dir, 'skills-config.json');
  await mkdir(ws);
  for (const name of ['alpha-skill', 'beta-skill', 'gamma-skill']) {
    await mkdir(path.join(skillsDir, name), { recursive: true });
    await writeFile(
      path.join(skillsDir, name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Description for ${name}.\n---\n# ${name}\n`
    );
  }
  await writeFile(policyFile, JSON.stringify({ version: 1, globalAllowlist: ['alpha-skill', 'gamma-skill'] }), { mode: 0o600 });

  const cfg = { allowedRoots: [ws], blockedGlobs: [], skillsDir, skillCatalogFile: policyFile };
  const first = loadPublishedSkills(cfg);
  assert.deepEqual(first.list().skills.map(s => s.frontmatter.name), ['alpha-skill', 'gamma-skill']);

  // Hot-reload: narrow to single skill
  await new Promise(resolve => setTimeout(resolve, 25));
  await writeFile(policyFile, JSON.stringify({ version: 1, globalAllowlist: ['beta-skill'] }), { mode: 0o600 });
  const second = loadPublishedSkills(cfg);
  assert.deepEqual(second.list().skills.map(s => s.frontmatter.name), ['beta-skill']);

  // Empty allowlist hides all global skills
  await new Promise(resolve => setTimeout(resolve, 25));
  await writeFile(policyFile, JSON.stringify({ version: 1, globalAllowlist: [] }), { mode: 0o600 });
  const third = loadPublishedSkills(cfg);
  assert.deepEqual(third.list().skills.map(s => s.frontmatter.name), []);
});

test('load_skill listing surfaces skipped global skill warnings in text and structuredContent', async t => {
  const dir = fs.realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'fw-skills-warnings-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = path.join(dir, 'ws');
  const skillsDir = path.join(dir, 'skills');
  await mkdir(ws);
  await mkdir(path.join(skillsDir, 'good-skill'), { recursive: true });
  await writeFile(
    path.join(skillsDir, 'good-skill', 'SKILL.md'),
    '---\nname: good-skill\ndescription: Valid skill.\n---\n# Good\n'
  );
  await mkdir(path.join(skillsDir, 'broken-skill'), { recursive: true });
  await writeFile(
    path.join(skillsDir, 'broken-skill', 'SKILL.md'),
    '---\nname: broken-skill\ndescription: Skill with malformed png.\n---\n# Broken\n'
  );
  await writeFile(path.join(skillsDir, 'broken-skill', 'bad.png'), 'not-a-real-png');

  const backend = await startBackend({ root: ws, write: false, bashFull: false, skillsDir });
  t.after(() => backend.close());
  const conn = await connectClient(`http://127.0.0.1:${backend.port}/mcp`, backend.token);
  t.after(() => conn.close());

  const listed = await conn.call('load_skill', {});
  assert.equal(listed.isError, undefined);
  assert.deepEqual(listed.structuredContent.skills.map(s => s.name), ['good-skill']);
  assert.equal(listed.structuredContent.warnings.length, 1);
  assert.equal(listed.structuredContent.warnings[0].directory, 'broken-skill');
  assert.match(listed.content[0].text, /## Skipped skills \(1\)/);
  assert.match(listed.content[0].text, /broken-skill/);
});
