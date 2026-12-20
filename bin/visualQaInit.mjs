import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { acquireLease, readGeminiPrivateFile } from '../dist/extensions/geminiJobState.js';
import { taskStateDirectory, writePrivateStateFile } from '../dist/extensions/tasksStore.js';
import { readFileImage } from '../dist/fileImages.js';
import { futureWorkerHome, profileIdForRoot, profilePathForRoot, saveWorkspaceProfile } from '../dist/profileStore.js';
import {
  findVisualRcloneConfig, findVisualRcloneExecutable, loadVisualDriveBinding, visualDriveBindingSchema
} from '../dist/visualQa/driveRclone.js';
import { visualIdSchema, visualPresetRegistrySchema } from '../dist/visualQa/types.js';

const usage = `Usage: future-worker visual-qa-init --workspace PATH
  [--remote gdrive:future-worker] [--folder-id DRIVE_FOLDER_ID] [--rclone-config PATH]
  [--alias PROJECT_ALIAS] [--preset PRESET_NAME] [--non-interactive]`;

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function canonicalForCreation(filename) {
  try {
    return fs.realpathSync.native(filename);
  } catch (error) {
    const parent = path.dirname(filename);
    if (parent === filename || error.code !== 'ENOENT' || fs.lstatSync(filename, { throwIfNoEntry: false })) throw error;
    return path.join(canonicalForCreation(parent), path.basename(filename));
  }
}

function privateHome(root) {
  const input = futureWorkerHome();
  const home = canonicalForCreation(input);
  if ([input, home].some(candidate => contains(root, candidate) || contains(candidate, root))) {
    throw new Error('Choose a Future Worker home separate from the workspace.');
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(home);
  if (!stat.isDirectory() || (typeof process.getuid === 'function' &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('Visual QA requires a private, operator-owned Future Worker home.');
  }
  return home;
}

function checkedId(value, option) {
  if (!visualIdSchema.safeParse(value).success) {
    throw new Error(`${option} must be a portable lowercase identifier using letters, digits, hyphens, or underscores.`);
  }
  return value;
}

function defaultAlias(root) {
  const name = path.basename(root).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 96);
  return visualIdSchema.safeParse(name).success ? name : `workspace-${profileIdForRoot(root).slice(0, 8)}`;
}

function existingBinding(filename) {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('The Visual Drive binding must be a private, regular binding.json file.');
  return loadVisualDriveBinding(filename);
}

async function promptBinding(options, current) {
  if ((options.remote ?? current?.remote) && (options['folder-id'] ?? current?.folderId)) return;
  if (!options['non-interactive'] && process.stdin.isTTY && process.stdout.isTTY) {
    const prompts = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!(options.remote ?? current?.remote)) {
        options.remote = (await prompts.question('rclone Drive remote and folder path [gdrive:future-worker]: ')).trim() || 'gdrive:future-worker';
      }
      if (!(options['folder-id'] ?? current?.folderId)) {
        options['folder-id'] = (await prompts.question('Google Drive folder ID: ')).trim();
      }
    } finally {
      prompts.close();
    }
  }
  if (!(options.remote ?? current?.remote) || !(options['folder-id'] ?? current?.folderId)) {
    throw new Error('Supply --remote and --folder-id or reuse an existing Visual Drive binding.');
  }
}

async function defaultPreset(root, name) {
  let hasBuildScript;
  try {
    const image = await readFileImage(path.join(root, 'package.json'), 1024 * 1024, 'package.json');
    const pkg = image && JSON.parse(image.data.toString('utf8'));
    hasBuildScript = typeof pkg?.scripts?.build === 'string' && Boolean(pkg.scripts.build.trim());
  } catch {
    throw new Error('Could not read a regular workspace package.json with valid JSON.');
  }
  const output = ['dist', 'build'].find(name => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory());
  return {
    suite: name,
    adapter: 'builtin-web',
    ...(hasBuildScript && { build: { cmd: ['npm', 'run', 'build'] } }),
    server: { staticDir: output ?? (hasBuildScript ? 'dist' : '.') },
    routes: [{ id: 'home', path: '/', fullPage: true }],
    viewports: [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 }
    ]
  };
}

function existingProfile(filename, root) {
  try {
    if (!fs.lstatSync(filename).isFile()) throw new Error();
    const profile = JSON.parse(readGeminiPrivateFile(filename, 64 * 1024, () => new Error()));
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (profile.root && profile.root !== root)) throw new Error();
    return profile;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('The existing workspace profile must be a valid, private, operator-owned profile for this workspace.');
  }
}

async function driveDiagnostics(binding, root, directory, home) {
  let binary;
  try { binary = findVisualRcloneExecutable([root]); } catch { /* Report unavailable below. */ }
  console.log(binary ? 'rclone: available' : 'rclone: executable unavailable on the host PATH');
  try {
    await findVisualRcloneConfig(binding, [root], AbortSignal.timeout(5_000), directory, home, binary);
    console.log('rclone.conf: private configuration available (0600 on POSIX)');
  } catch {
    console.log('rclone.conf: unavailable; check the path, ownership, and 0600 permissions');
  }
}

async function browserDiagnostics() {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { /* Optional dependency. */ }
  if (!chromium) {
    console.log('Playwright: unavailable\nChromium: cannot check without Playwright');
    return;
  }
  console.log('Playwright: installed');
  try {
    const browser = await chromium.launch({ timeout: 3_000, args: ['--disable-background-networking'] });
    await browser.close();
    console.log('Chromium: available');
  } catch (error) {
    console.log(error.message.includes("Executable doesn't exist")
      ? 'Chromium: unavailable; install with npx playwright install chromium'
      : 'Chromium: startup check failed; verify the browser installation and host dependencies');
  }
}

async function imageDiagnostics() {
  try {
    await import('sharp');
    console.log('sharp: available (Overview and Diff images enabled)');
  } catch {
    console.log('sharp: unavailable (Overview and Diff images disabled)');
  }
}

function commandPath(filename) {
  return process.platform === 'win32' ? `'${filename.replaceAll("'", "''")}'` : `"${filename.replace(/[\\$"`]/g, '\\$&')}"`;
}

export async function visualQaInit(args) {
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, remote: { type: 'string' }, 'folder-id': { type: 'string' },
    'rclone-config': { type: 'string' }, alias: { type: 'string' }, preset: { type: 'string' },
    'non-interactive': { type: 'boolean' }, help: { type: 'boolean' }
  } });
  if (values.help) return console.log(usage);
  if (!values.workspace) throw new Error('--workspace is required for visual-qa-init.');
  let root;
  try {
    root = fs.realpathSync.native(values.workspace);
    if (!fs.statSync(root).isDirectory() || /[\x00-\x1f\x7f]/.test(root) ||
        root === path.parse(root).root || (process.platform === 'win32' && !/^[a-z]:\\.+/i.test(root)) ||
        contains(root, fs.realpathSync.native(homedir()))) throw new Error();
  } catch {
    throw new Error('Choose an existing local project directory.');
  }
  const presetName = checkedId(values.preset ?? 'main', '--preset');
  const alias = values.alias === undefined ? undefined : checkedId(values.alias, '--alias');
  if (values['rclone-config'] === '') throw new Error('--rclone-config requires a file path.');
  const preset = await defaultPreset(root, presetName);
  const home = privateHome(root);
  const directory = taskStateDirectory(path.join(home, 'visual-drive'), [root]);
  const bindingPath = path.join(directory, 'binding.json');
  await promptBinding(values, existingBinding(bindingPath));

  const release = acquireLease(directory, () => new Error('Another visual-qa-init is updating the Visual Drive binding. Try again.'));
  let binding;
  let profilePath;
  try {
    const current = existingBinding(bindingPath);
    const requested = visualDriveBindingSchema.safeParse({
      schemaVersion: 1, sink: 'gdrive-rclone',
      remote: values.remote ?? current?.remote,
      folderId: values['folder-id'] ?? current?.folderId,
      rcloneConfig: values['rclone-config'] === undefined ? current?.rcloneConfig : path.resolve(values['rclone-config']),
      defaultRetention: current?.defaultRetention ?? 5
    });
    if (!requested.success) throw new Error('Check --remote (for example gdrive:future-worker), --folder-id, and --rclone-config.');
    binding = requested.data;
    if (binding.rcloneConfig && contains(root, canonicalForCreation(binding.rcloneConfig))) {
      throw new Error('The rclone configuration must be outside the workspace.');
    }
    profilePath = profilePathForRoot(root);
    taskStateDirectory(path.dirname(profilePath), [root]);
    const { updatedAt: _previousUpdate, ...profile } = existingProfile(profilePath, root);
    const visualPresets = { ...profile.visualPresets };
    if (!Object.hasOwn(visualPresets, presetName)) visualPresets[presetName] = preset;
    const parsed = visualPresetRegistrySchema.safeParse(visualPresets);
    if (!parsed.success) throw new Error('Check the preset definitions in the existing workspace profile.');
    saveWorkspaceProfile(root, {
      ...profile,
      visualAlias: checkedId(alias ?? profile.visualAlias ?? defaultAlias(root), '--alias'),
      visualPresets: parsed.data
    });
    writePrivateStateFile(bindingPath, Buffer.from(`${JSON.stringify(binding, null, 2)}\n`));
  } finally {
    release();
  }

  console.log(`Visual Drive binding: ${bindingPath}`);
  console.log(`Workspace profile: ${profilePath} (preset ${presetName})`);
  await Promise.all([driveDiagnostics(binding, root, directory, home), browserDiagnostics(), imageDiagnostics()]);
  console.log(`npm start -- serve --workspace ${commandPath(root)} --tailscale --write --visual-qa`);
}
