import assert from 'node:assert/strict';
import { chmod, chown, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  isTrustedRipgrepDirectory,
  isTrustedRipgrepExecutable,
  withGuardedRipgrep
} from '../dist/guardedRipgrep.js';
import { startBackend } from '../dist/http.js';
import { searchBackendStatus } from '../dist/searchOps.js';

test('guarded ripgrep trust rules allow macOS Homebrew admin-group 0775 dirs while keeping executables strict', () => {
  const darwin = { platform: 'darwin', uid: 501 };
  // macOS Homebrew directories (0775 owned by operator or root, group admin/wheel).
  assert.equal(isTrustedRipgrepDirectory({ uid: 501, gid: 80, mode: 0o040775 }, darwin), true);
  assert.equal(isTrustedRipgrepDirectory({ uid: 0, gid: 80, mode: 0o040775 }, darwin), true);
  assert.equal(isTrustedRipgrepDirectory({ uid: 501, gid: 0, mode: 0o040775 }, darwin), true);
  // Executables stay strict: 0555/0755 allowed for operator or root, group/world-writable rejected.
  assert.equal(isTrustedRipgrepExecutable({ uid: 501, gid: 80, mode: 0o100555 }, darwin), true);
  assert.equal(isTrustedRipgrepExecutable({ uid: 501, gid: 80, mode: 0o100755 }, darwin), true);
  assert.equal(isTrustedRipgrepExecutable({ uid: 0, gid: 0, mode: 0o100555 }, darwin), true);
  assert.equal(isTrustedRipgrepExecutable({ uid: 501, gid: 80, mode: 0o100775 }, darwin), false);
  // Foreign-owned executables are rejected; foreign-owned 0755 dirs (no group/world write) remain allowed,
  // while foreign-owned group-writable 0775 dirs are rejected.
  assert.equal(isTrustedRipgrepExecutable({ uid: 502, gid: 80, mode: 0o100555 }, darwin), false);
  assert.equal(isTrustedRipgrepDirectory({ uid: 502, gid: 80, mode: 0o040755 }, darwin), true);
  assert.equal(isTrustedRipgrepDirectory({ uid: 502, gid: 80, mode: 0o040775 }, darwin), false);
  // Shared non-admin groups and world-writable bits stay rejected.
  assert.equal(isTrustedRipgrepDirectory({ uid: 501, gid: 20, mode: 0o040775 }, darwin), false);
  assert.equal(isTrustedRipgrepExecutable({ uid: 501, gid: 20, mode: 0o100775 }, darwin), false);
  assert.equal(isTrustedRipgrepDirectory({ uid: 501, gid: 80, mode: 0o040777 }, darwin), false);
  assert.equal(isTrustedRipgrepExecutable({ uid: 501, gid: 80, mode: 0o100777 }, darwin), false);
  // Root sticky temp directories pass directory checks, never executable checks.
  assert.equal(isTrustedRipgrepDirectory({ uid: 0, gid: 0, mode: 0o041777 }, darwin), true);
  assert.equal(isTrustedRipgrepExecutable({ uid: 0, gid: 0, mode: 0o101777 }, darwin), false);
  // Non-macOS POSIX platforms do not treat gid 80 as a trusted admin group.
  const linux = { platform: 'linux', uid: 1000 };
  assert.equal(isTrustedRipgrepDirectory({ uid: 1000, gid: 80, mode: 0o040775 }, linux), false);
  assert.equal(isTrustedRipgrepExecutable({ uid: 1000, gid: 80, mode: 0o100775 }, linux), false);
  assert.equal(isTrustedRipgrepDirectory({ uid: 1000, gid: 1000, mode: 0o040755 }, linux), true);
  assert.equal(isTrustedRipgrepExecutable({ uid: 1000, gid: 1000, mode: 0o100755 }, linux), true);
  assert.equal(isTrustedRipgrepDirectory({ uid: 0, gid: 0, mode: 0o041777 }, linux), true);
  assert.equal(isTrustedRipgrepDirectory({ uid: 999, gid: 999, mode: 0o040777 }, { platform: 'win32' }), true);
});

test('guarded ripgrep enforces override precedence, symlink chains, Homebrew layout, and host regex search', async t => {
  const prevRg = process.env.FUTURE_WORKER_RIPGREP;
  const prevLegacyRg = process.env.CODEXPRO_GEMINI_RIPGREP;
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'fw-guarded-rg-')));
  const workspaceRoot = join(temp, 'workspace');
  await mkdir(workspaceRoot);
  const restoreEnv = () => {
    if (prevRg === undefined) delete process.env.FUTURE_WORKER_RIPGREP;
    else process.env.FUTURE_WORKER_RIPGREP = prevRg;
    if (prevLegacyRg === undefined) delete process.env.CODEXPRO_GEMINI_RIPGREP;
    else process.env.CODEXPRO_GEMINI_RIPGREP = prevLegacyRg;
  };
  t.after(async () => {
    restoreEnv();
    await rm(temp, { recursive: true, force: true });
  });

  if (process.platform !== 'win32') {
    delete process.env.CODEXPRO_GEMINI_RIPGREP;

    const safeDir = join(temp, 'safe-dir');
    const safeBin = join(safeDir, 'rg');
    await mkdir(safeDir);
    await chmod(safeDir, 0o755);
    await writeFile(safeBin, '#!/bin/sh\nexit 0\n');
    await chmod(safeBin, 0o555);

    // Empty FUTURE_WORKER_RIPGREP falls back to CODEXPRO_GEMINI_RIPGREP.
    process.env.FUTURE_WORKER_RIPGREP = '   ';
    process.env.CODEXPRO_GEMINI_RIPGREP = safeBin;
    assert.equal(
      await withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      await realpath(safeBin)
    );
    delete process.env.CODEXPRO_GEMINI_RIPGREP;

    // Relative override is rejected without leaking paths.
    process.env.FUTURE_WORKER_RIPGREP = 'relative/rg';
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /must be an absolute path/
    );

    // Override inside workspace is rejected without leaking the workspace path.
    const workspaceBin = join(workspaceRoot, 'rg');
    await writeFile(workspaceBin, '#!/bin/sh\nexit 0\n');
    await chmod(workspaceBin, 0o555);
    process.env.FUTURE_WORKER_RIPGREP = workspaceBin;
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      error => {
        assert.match(error.message, /outside registered workspaces/);
        assert.ok(!error.message.includes(workspaceRoot));
        return true;
      }
    );

    // Missing executable reports missing ripgrep.
    process.env.FUTURE_WORKER_RIPGREP = join(temp, 'missing-rg');
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /Regex search requires ripgrep \(rg\)/
    );

    // World-writable parent directory reports untrusted permissions clearly.
    const worldDir = join(temp, 'world-dir');
    const worldDirBin = join(worldDir, 'rg');
    await mkdir(worldDir);
    await writeFile(worldDirBin, '#!/bin/sh\nexit 0\n');
    await chmod(worldDirBin, 0o755);
    await chmod(worldDir, 0o777);
    process.env.FUTURE_WORKER_RIPGREP = worldDirBin;
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /untrusted ownership or write permissions/
    );

    // World-writable executable itself is rejected with the same diagnostic.
    const worldBin = join(safeDir, 'world-rg');
    await writeFile(worldBin, '#!/bin/sh\nexit 0\n');
    await chmod(worldBin, 0o777);
    process.env.FUTURE_WORKER_RIPGREP = worldBin;
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /untrusted ownership or write permissions/
    );

    // Intermediate symlink inside a world-writable directory pointing to a safe binary is rejected.
    const untrustedLink = join(worldDir, 'link-to-safe-rg');
    await symlink(safeBin, untrustedLink);
    process.env.FUTURE_WORKER_RIPGREP = untrustedLink;
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /untrusted ownership or write permissions/
    );

    // Intermediate directory symlink reaching a world-writable ancestor is rejected.
    const dirAliasToWorld = join(safeDir, 'alias-world');
    await symlink(worldDir, dirAliasToWorld);
    process.env.FUTURE_WORKER_RIPGREP = join(dirAliasToWorld, 'link-to-safe-rg');
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /untrusted ownership or write permissions/
    );

    // Intermediate executable symlink hopping through a workspace directory to a safe binary is rejected.
    const wsLink = join(workspaceRoot, 'hop-rg');
    await symlink(safeBin, wsLink);
    const outerLink = join(safeDir, 'via-workspace-rg');
    await symlink(wsLink, outerLink);
    process.env.FUTURE_WORKER_RIPGREP = outerLink;
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /outside registered workspaces/
    );

    // Intermediate directory symlink entering a workspace before leaving to a safe binary is rejected.
    const dirAliasToWorkspace = join(safeDir, 'alias-ws');
    await symlink(workspaceRoot, dirAliasToWorkspace);
    process.env.FUTURE_WORKER_RIPGREP = join(dirAliasToWorkspace, 'hop-rg');
    await assert.rejects(
      () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
      /outside registered workspaces/
    );

    // macOS Homebrew layout: 0775 admin-grouped bin and Cellar directories with symlinked 0555 rg.
    if (process.platform === 'darwin' && typeof process.getuid === 'function' && process.getgroups?.().includes(80)) {
      const brewRoot = join(temp, 'homebrew');
      const brewBin = join(brewRoot, 'bin');
      const cellar = join(brewRoot, 'Cellar');
      const cellarBin = join(cellar, 'ripgrep', '16.0.0', 'bin');
      const realRg = join(cellarBin, 'rg');
      const linkedRg = join(brewBin, 'rg');
      await mkdir(brewBin, { recursive: true });
      await mkdir(cellarBin, { recursive: true });
      await writeFile(realRg, '#!/bin/sh\nexit 0\n');
      await chmod(realRg, 0o555);
      await symlink(realRg, linkedRg);
      await chown(brewBin, process.getuid(), 80);
      await chmod(brewBin, 0o775);
      await chown(cellar, process.getuid(), 80);
      await chmod(cellar, 0o775);

      process.env.FUTURE_WORKER_RIPGREP = linkedRg;
      const resolved = await withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable);
      assert.equal(resolved, await realpath(realRg));

      // Changing the group to a non-admin group (such as staff) while keeping 0775 must fail.
      const primaryGid = process.getgid?.();
      if (primaryGid !== undefined && primaryGid !== 0 && primaryGid !== 80) {
        await chown(brewBin, process.getuid(), primaryGid);
        await chmod(brewBin, 0o775);
        await assert.rejects(
          () => withGuardedRipgrep([workspaceRoot], 'needle', async runner => runner.executable),
          /untrusted ownership or write permissions/
        );
      }
    }
  }

  // End-to-end MCP regex search when rg is installed on the host.
  restoreEnv();

  const backendStatus = await searchBackendStatus();
  if (backendStatus.ripgrep_available) {
    const projectRoot = join(temp, 'project');
    await mkdir(projectRoot);
    await writeFile(join(projectRoot, 'sample.txt'), 'alpha 123\nbeta 456\n');
    const backend = await startBackend({ root: projectRoot, write: false, bashFull: false });
    const client = new Client({ name: 'guarded-ripgrep', version: '1' });
    t.after(async () => {
      await client.close();
      await backend.close();
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backend.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${backend.token}` } }
    }));
    const { available_roots } = (await client.callTool({ name: 'list_workspaces' })).structuredContent;
    const workspace_id = available_roots[0].workspace_id;
    const result = await client.callTool({
      name: 'search',
      arguments: { workspace_id, query: 'beta\\s+\\d+', regex: true }
    });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(
      result.structuredContent.matches.map(m => [m.path, m.line]),
      [['sample.txt', 2]]
    );
  }
});
