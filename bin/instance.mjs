import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

const lockName = 'serve-lock.sqlite';

export function readBinding(state) {
  try {
    return JSON.parse(state.readText(path.join(state.root, 'instance.json')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

// Keep the lock separate from oauth.sqlite so normal token exchange, enrollment
// and revocation remain available. The OS releases it even on a hard stop.
export function acquireServerLease(state) {
  const file = path.join(state.root, lockName);
  state.prepareDatabase(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw new Error('This state directory is already in use by another server.');
    throw error;
  }
}

function fixedSettings({ root, roots, requireWorkspaceId, skillsConfig, skillsDir, ...settings }) {
  // The retired viewer grants nothing now. Older debates with images disabled still require a new binding.
  // The previous full-engine opt-in is equivalent to the new spelling.
  const { images, visualQaFull, ...current } = settings;
  return {
    ...current,
    ...(images === false && current.codexDebate && { images: false }),
    ...(visualQaFull === true && current.visualQa === undefined && { visualQa: true })
  };
}

function validateExisting(binding) {
  if (!binding || binding.version !== 1 || typeof binding.root !== 'string' ||
      (binding.requireWorkspaceId !== undefined && binding.requireWorkspaceId !== true) ||
      (binding.roots !== undefined && typeof binding.roots !== 'string')) {
    throw new Error('Invalid server binding. Check the private state directory.');
  }
  // Removed directories may no longer exist. Validate the stored paths without
  // opening them or making their availability a condition for removing them.
  const roots = binding.roots?.split('\0') ?? [binding.root];
  if (!roots.includes(binding.root) || roots.some(root => !path.isAbsolute(root)) ||
      new Set(roots).size !== roots.length || (binding.roots !== undefined && roots.length < 2)) {
    throw new Error('Invalid workspace list in the server binding.');
  }
}

// Called with the server lease held. Only the local operator may opt in. There
// is no HTTP/MCP method for changing the scope of an existing registration.
export function prepareBinding(state, requested, updateWorkspaces) {
  const existing = readBinding(state);
  const next = { ...requested };
  if (existing === undefined) {
    if (updateWorkspaces) throw new Error('Workspace updates require an existing state directory. Start without --update-workspaces first.');
    if (fs.readdirSync(state.root).some(name => name !== lockName)) {
      throw new Error('Choose an empty state directory for the first launch.');
    }
  } else {
    validateExisting(existing);
    if (!isDeepStrictEqual(fixedSettings(existing), fixedSettings(requested))) {
      throw new Error('This state directory is bound to another origin, permission set or configuration. Choose a new --state-dir.');
    }
    const changed = existing.root !== requested.root || existing.roots !== requested.roots;
    if (changed && !updateWorkspaces) {
      throw Object.assign(new Error('Workspace list changed. Use --update-workspaces to authorize the new list for all connected clients, or choose a new --state-dir.'), {
        code: 'WORKSPACE_UPDATE_REQUIRED'
      });
    }
    // A cached single-root call must never silently land in a new default project.
    if (changed || existing.requireWorkspaceId) next.requireWorkspaceId = true;
  }

  let committed = isDeepStrictEqual(existing, next);
  function commit() {
    if (committed) return;
    const pending = path.join(state.root, `.instance-${randomUUID()}`);
    state.writeTextExclusive(pending, JSON.stringify(next) + '\n');
    try {
      if (!isDeepStrictEqual(readBinding(state), existing)) {
        throw new Error('Server binding changed during startup. Restart with the current workspace list.');
      }
      fs.renameSync(pending, path.join(state.root, 'instance.json'));
      committed = true;
    } catch (error) {
      state.removeFile(pending);
      throw error;
    }
  }

  // First launch has no prior scope. Bind before creating OAuth files so an
  // interrupted first launch can be retried with the original settings.
  if (existing === undefined) commit();
  return { commit, requireWorkspaceId: next.requireWorkspaceId === true };
}
