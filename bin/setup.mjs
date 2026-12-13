import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';

const permissions = {
  '1': { write: false, bashFull: false, images: false },
  '2': { write: true, bashFull: false, images: true },
  '3': { write: true, bashFull: true, images: true },
  '4': { write: true, bashMode: 'safe', bashFull: false, images: true }
};

function stripQuotes(value) {
  const trimmed = value.trim();
  return /^(['"]).*\1$/s.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

function workspacePath(answer) {
  const value = stripQuotes(answer);
  if (process.platform === 'win32' || existsSync(value)) return value;
  // A path dragged into Terminal may contain shell-escaped spaces and punctuation.
  return value.replace(/\\([\s\-!"#$&'()*,:;<=>?[\]`{|}~\\])/g, '$1');
}

export async function runSetup({ start, enroll, input = process.stdin, output = process.stdout }) {
  const prompts = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
  const stopping = new AbortController();
  const { signal } = stopping;
  const stop = () => stopping.abort();
  const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  const say = line => output.write(line + '\n');
  const ask = question => prompts.question(question, { signal });
  prompts.once('SIGINT', stop);
  prompts.once('close', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  let runtime;
  let funnelError;
  try {
    say('Future Worker · Tailscale setup');
    say('Choose one local project to connect to Gemini.');
    let workspace;
    while (!workspace) {
      const selected = workspacePath(await ask('Project folder (paste or drag an absolute path): '));
      if (path.isAbsolute(selected)) workspace = selected;
      else say('Enter an absolute folder path.');
    }

    say('\nWorkspace access');
    say('  1  Read, search, and browse (default)');
    say('  2  Read, edit, and view screenshots');
    say('  3  Edit, view screenshots, and run full Bash as your local account');
    say('  4  Edit, view screenshots, and run safe allowlisted Bash checks');
    let access;
    while (!access) {
      const selected = (await ask('Choose 1, 2, or 3 (or 4 for safe Bash) [1]: ')).trim() || '1';
      if (Object.hasOwn(permissions, selected)) access = permissions[selected];
      else say('Choose one of the listed options.');
    }

    let publicPort;
    while (!publicPort) {
      const selected = (await ask('Funnel HTTPS port (443, 8443, or 10000) [443]: ')).trim() || '443';
      if (['443', '8443', '10000'].includes(selected)) publicPort = Number(selected);
      else say('Choose 443, 8443, or 10000.');
    }
    const selection = { workspace, ...access, publicPort, signal };
    try {
      runtime = await start(selection);
    } catch (error) {
      if (error.code !== 'WORKSPACE_UPDATE_REQUIRED') throw error;
      say('This replaces the entire project list for every client using this Gemini connection.');
      say(`New project: ${JSON.stringify(workspace)}. Existing permissions will apply.`);
      if ((await ask('Type UPDATE to keep the registration and replace the list, or Enter to cancel: ')).trim() !== 'UPDATE') {
        say('Workspace list unchanged.');
        return;
      }
      runtime = await start({ ...selection, updateWorkspaces: true });
    }
    runtime.done.then(outcome => {
      if (!signal.aborted && (outcome?.error || outcome?.signal || (outcome?.code ?? 0) !== 0)) {
        funnelError = outcome?.error ?? new Error('Tailscale Funnel stopped. Reopen this launcher to reconnect.');
      }
      stop();
    }, error => {
      if (!signal.aborted) funnelError = error;
      stop();
    });

    if (!signal.aborted) {
      if (runtime.updateWorkspaces) {
        say('Workspace list updated. Keep your Gemini app and ask it to call list_workspaces. Press Enter below.');
      } else {
        say('\nIn Gemini web, open Settings → Connected Apps → Custom apps.');
        say(`Add ${runtime.origin}/mcp. In Advanced features, copy the OAuth redirect URI.`);
      }
      while (!signal.aborted) {
        const redirectUri = stripQuotes(await ask('Paste the Gemini redirect URI, or press Enter if already connected: '));
        if (!redirectUri) break;
        try {
          const credential = await enroll({ origin: runtime.origin, stateDir: runtime.stateDir, redirectUri });
          if (signal.aborted) break;
          say(`\nClient ID: ${credential.clientId}`);
          say(`Client secret: ${credential.clientSecret}`);
          say(`One-time setup key: ${credential.setupKey}`);
          say('Enter the ID and secret in Gemini. Submit the setup key within 10 minutes, then choose Continue to Gemini.');
          break;
        } catch (error) {
          if (!signal.aborted) say(`Could not enroll Gemini: ${error.message}`);
        }
      }
    }
    if (!signal.aborted) say('\nFuture Worker is running. Keep this window open. Press Ctrl+C to stop.');
    await stopped;
  } catch (error) {
    if (!signal.aborted || error?.name !== 'AbortError') throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    prompts.close();
    await runtime?.close();
  }
  if (funnelError) throw funnelError;
}
