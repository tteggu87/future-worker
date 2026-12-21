import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { DEFAULT_BLOCKED_GLOBS, type WorkspaceConfig } from "../config.js";
import { GeminiJobQueue, GEMINI_JOB_ID, type GeminiHostJobProgress, type GeminiJobErrorReporter } from "../extensions/geminiJobQueue.js";
import type { GeminiJobResult } from "../extensions/geminiJobState.js";
import { taskStateDirectory, writePrivateStateFile } from "../extensions/tasksStore.js";
import { readFileImage } from "../fileImages.js";
import { WorkspaceError, displayPath, isSubpath, PathGuard, type Workspace } from "../guard.js";
import { codexProHome, profileIdForRoot, profilePathForRoot } from "../profileStore.js";
import { loadVisualProfile } from "../validationPresets.js";
import { captureBuiltinWeb } from "./builtinWebAdapter.js";
import { captureCommand } from "./commandAdapter.js";
import { diffVisualAsset } from "./diff.js";
import { VisualPublicationPending, VisualPublisher } from "./drivePublisher.js";
import type { ConnectVisualDrive, VisualDriveAsset } from "./driveRclone.js";
import { generateOverviewContactSheet } from "./overview.js";
import { recoverVisualProcesses, resolveVisualExecutable, runVisualCommand, visualProcessEnvironment, VISUAL_CLEANUP_UNCONFIRMED } from "./process.js";
import { visualManifest, visualResultSchema, type VisualAsset, type VisualPreset, type VisualResult, type VisualStage } from "./types.js";
import { normalizeVisualAssets } from "./webp.js";

export const VISUAL_WAIT_MAX_MS = 25_000;
export const VISUAL_JOB_ID = /^visual_[A-Za-z0-9_-]{43}$/;
const OUTPUT_DIR_NAMES = new Set(["dist", "build", ".next"]);
const generatedGlobs = new Set(DEFAULT_BLOCKED_GLOBS.filter(glob => glob.split("/").some(part => OUTPUT_DIR_NAMES.has(part))));
const execute = promisify(execFile);

const jobOutput = z.strictObject({
  jobType: z.literal("visual_qa").optional(),
  preset: z.string().optional(),
  adapter: z.enum(["command", "builtin-web"]).optional(),
  visualResult: visualResultSchema.optional()
});
type JobOutput = z.infer<typeof jobOutput>;
export interface VisualQaOptions {
  preset: string;
  shots?: string[];
  routes?: string[];
  force_build?: boolean;
  publish?: boolean;
  operation_id?: string;
}
interface VisualRequest {
  presetId: string;
  preset: VisualPreset;
  alias: string;
  shots: string[];
  routes?: string[];
  forceBuild: boolean;
  publish: boolean;
}

function externalJob<Job extends { job_id: string }>(job: Job) {
  return { ...job, job_id: `visual_${job.job_id}` };
}

function internalJobId(id: string): string {
  const raw = id.slice("visual_".length);
  if (!VISUAL_JOB_ID.test(id) || !GEMINI_JOB_ID.test(raw)) throw new WorkspaceError("Invalid Visual QA job ID.");
  return raw;
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function approvedSelection(preset: VisualPreset, shots?: string[], routes?: string[]) {
  const unique = (items?: string[]) => !items || new Set(items).size === items.length;
  if (!unique(shots) || !unique(routes)) throw new WorkspaceError("Visual QA selectors must be distinct.");
  if (preset.adapter === "command") {
    if (routes || shots?.some(id => !preset.allowedShots.includes(id))) {
      throw new WorkspaceError("Use shot IDs approved for this command preset.");
    }
    return { shots: [...(shots ?? preset.allowedShots)].sort() };
  }
  const selectedRoutes = preset.routes.filter(route => !routes || routes.includes(route.id));
  if (routes && selectedRoutes.length !== routes.length) throw new WorkspaceError("Use route IDs approved for this browser preset.");
  const allowed = selectedRoutes.flatMap(({ id }) => preset.viewports.map(({ name }) => `${id}-${name}`));
  if (shots?.some(id => !allowed.includes(id))) throw new WorkspaceError("Use shot IDs in the selected browser routes and viewports.");
  return { shots: [...(shots ?? allowed)].sort(), routes: selectedRoutes.map(route => route.id) };
}

function runtimeAudit(assets: VisualAsset[]): VisualResult["runtimeAudit"] {
  const audited = assets.filter(asset => asset.audit);
  return {
    status: audited.length ? "available" : "unavailable",
    consoleErrors: audited.reduce((count, asset) => count + asset.audit!.consoleErrors, 0),
    pageErrors: audited.reduce((count, asset) => count + asset.audit!.pageErrors, 0),
    overflowXRoutes: [...new Set(audited.filter(asset => asset.audit!.overflowX).map(asset => asset.routeId ?? asset.id))]
  };
}

async function gitCommit(config: WorkspaceConfig, root: string, jobDir: string, signal: AbortSignal): Promise<string | null> {
  let scratch: string | undefined;
  try {
    const git = await resolveVisualExecutable(config.gitExecutable ?? "git", root);
    // Git launchers can create caches in HOME or TMPDIR. Keep these out of the capture staging directory.
    scratch = await fsp.mkdtemp(path.join(jobDir, "git-"));
    const { stdout } = await execute(git, ["-C", root, "rev-parse", "--verify", "HEAD"], {
      shell: false, signal, cwd: root, timeout: 2_000, maxBuffer: 4096,
      env: { ...visualProcessEnvironment(root, scratch), GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_OPTIONAL_LOCKS: "0" }
    });
    return /^[a-f0-9]{40}$/.test(stdout.trim()) ? stdout.trim() : null;
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    if (scratch) await fsp.rm(scratch, { recursive: true, force: true });
  }
}

async function treeFingerprint(workspace: Workspace, guard: PathGuard, paths: readonly string[], signal: AbortSignal) {
  const hash = createHash("sha256");
  let remainingBytes = 256 * 1024 * 1024;
  let remainingEntries = 8192;
  async function visit(filename: string, relative: string): Promise<void> {
    signal.throwIfAborted();
    if (--remainingEntries < 0) throw new Error("Fingerprint entry limit.");
    const stat = await fsp.lstat(filename);
    if (await fsp.realpath(filename) !== filename) throw new Error("Fingerprint path changed.");
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([relative, "directory"]));
      for (const name of (await fsp.readdir(filename)).sort()) {
        const child = relative === "." ? name : `${relative}/${name}`;
        if (!guard.isBlockedRelativePath(child)) await visit(path.join(filename, name), child);
      }
      const after = await fsp.lstat(filename);
      if (after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
        throw new Error("Fingerprint directory changed.");
      }
      return;
    }
    const image = await readFileImage(filename, Math.min(remainingBytes, 64 * 1024 * 1024), relative);
    if (!image || await fsp.realpath(filename) !== filename) throw new Error("Fingerprint file changed.");
    remainingBytes -= image.data.length;
    hash.update(JSON.stringify([relative, image.data.length, image.stat.mode])).update(image.data);
  }
  try {
    for (const entry of [...paths].sort()) {
      const { absPath, relPath } = guard.resolve(workspace, entry);
      await visit(absPath, relPath);
    }
    return hash.digest("hex");
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export class VisualQa {
  private readonly publisher: VisualPublisher;
  private readonly queue: GeminiJobQueue<VisualRequest, JobOutput>;
  private readonly buildState: string;
  private readonly guard: PathGuard;
  private readonly generatedGuard: PathGuard;
  private readonly roots: readonly string[];

  constructor(private readonly config: WorkspaceConfig, recordError?: GeminiJobErrorReporter, options?: { connect?: ConnectVisualDrive }) {
    this.roots = config.visualQaRoots ?? [];
    if (!this.roots.length || !this.roots.every(root => config.allowedRoots.includes(root) &&
        config.geminiWritableRoots?.includes(root) && fs.realpathSync.native(root) === root &&
        !config.allowedRoots.some(other => other !== root && isSubpath(other, root)))) {
      throw new WorkspaceError("Visual QA needs explicitly enabled, writable workspace roots.");
    }
    const configuredHome = codexProHome();
    if (config.allowedRoots.some(root => containsPath(root, configuredHome) || containsPath(configuredHome, root))) {
      throw new WorkspaceError("Visual QA state must be outside registered workspaces.");
    }
    if (!fs.existsSync(configuredHome)) {
      fs.mkdirSync(configuredHome, { recursive: true, mode: 0o700 });
    }
    const home = fs.realpathSync.native(configuredHome);
    const homeStat = fs.statSync(home);
    const posix = typeof process.getuid === "function";
    if (!homeStat.isDirectory() || (posix && (homeStat.uid !== process.getuid!() || (homeStat.mode & 0o077))) ||
        config.allowedRoots.some(root => containsPath(root, home) || containsPath(home, root))) {
      throw new WorkspaceError("Visual QA requires a private operator directory outside registered workspaces.");
    }
    const state = taskStateDirectory(path.join(home, "visual-qa"), config.allowedRoots);
    this.buildState = taskStateDirectory(path.join(state, "builds"), config.allowedRoots);
    this.guard = new PathGuard(config);
    this.generatedGuard = new PathGuard({ ...config, blockedGlobs: config.blockedGlobs.filter(glob => !generatedGlobs.has(glob)) });
    this.publisher = new VisualPublisher({ home, allowedRoots: config.allowedRoots, connect: options?.connect });
    const jobState = path.join(state, "jobs");
    this.queue = new GeminiJobQueue(config, {
      name: "Visual QA",
      statePath: jobState,
      allowedWorkspaces: this.roots,
      maxQueueWaitMs: 15 * 60_000,
      waitMaxMs: VISUAL_WAIT_MAX_MS,
      runnerTimeoutMs: request => request.preset.timeoutSec * 1000,
      outputSchema: jobOutput,
      recordError,
      ready: () => true,
      fingerprintInput: ({ presetId, shots, routes, forceBuild, publish }) => ({ presetId, shots, routes, forceBuild, publish }),
      runHost: async (request, jobDir, signal, workspace, progress) => {
        try {
          return { status: "succeeded", visualResult: await this.run(request, jobDir, signal, workspace, progress) };
        } catch (error) {
          if (error instanceof WorkspaceError && error.failureKind === VISUAL_CLEANUP_UNCONFIRMED) {
            return { status: signal.aborted ? "cancelled" : "failed", cleanup_failed: true, message: error.message };
          }
          throw error;
        }
      },
      deferCompletion: error => error instanceof VisualPublicationPending,
      recoverHost: async (record, signal) => {
        const { job_id } = record.result;
        const work = path.join(jobState, "job-" + job_id);
        try { await recoverVisualProcesses(work); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const visualResult = await this.publisher.recover(job_id, signal);
        if (visualResult) return { status: "succeeded", visualResult };
        return { status: "failed", message: "The server stopped during Visual QA. Submit a new operation to capture again." };
      }
    });
  }

  get waitLimit() { return this.queue.waitLimit; }
  activity() { return this.queue.activity(); }
  close() { return this.queue.close(); }
  allows(workspace: Workspace) { return this.roots.includes(workspace.root); }

  available(workspace: Workspace) {
    if (!this.allows(workspace) || this.queue.isClosed()) return false;
    try { return this.listPresets(workspace).length > 0; } catch { return false; }
  }

  private profile(workspace: Workspace) {
    this.queue.assertWorkspace(workspace);
    const profile = loadVisualProfile(this.config, workspace.root);
    for (const root of this.roots) {
      if (root === workspace.root) continue;
      let other;
      try { other = loadVisualProfile(this.config, root); } catch { continue; }
      if (other.visualAlias === profile.visualAlias) throw new WorkspaceError("Visual QA aliases must be unique across approved workspaces.");
    }
    return profile;
  }

  listPresets(workspace: Workspace) {
    this.queue.assertWorkspace(workspace);
    if (!fs.lstatSync(profilePathForRoot(workspace.root), { throwIfNoEntry: false })) return [];
    return Object.entries(this.profile(workspace).visualPresets).map(([id, preset]) => ({ id, suite: preset.suite, adapter: preset.adapter }));
  }

  submit(workspace: Workspace, input: VisualQaOptions) {
    const profile = this.profile(workspace);
    const preset = Object.hasOwn(profile.visualPresets, input.preset) ? profile.visualPresets[input.preset] : undefined;
    if (!preset) throw new WorkspaceError("Use an operator-approved Visual QA preset for this workspace.");
    const selection = approvedSelection(preset, input.shots, input.routes);
    const request = { ...selection, preset, presetId: input.preset, alias: profile.visualAlias,
      forceBuild: input.force_build === true, publish: input.publish !== false };
    const submitted = this.queue.submit(workspace, input.operation_id ?? randomUUID(), request, {
      jobType: "visual_qa", preset: input.preset, adapter: preset.adapter
    });
    return "job_id" in submitted ? externalJob(submitted) : submitted;
  }

  get(workspace: Workspace, jobId: string) { return externalJob(this.queue.get(workspace, internalJobId(jobId))); }
  cancel(workspace: Workspace, jobId: string) { return externalJob(this.queue.cancel(workspace, internalJobId(jobId))); }
  async wait(workspace: Workspace, jobId: string, wait: number, signal?: AbortSignal) {
    return externalJob(await this.queue.wait(workspace, internalJobId(jobId), Math.min(wait, this.waitLimit), signal));
  }
  recent(workspace: Workspace, limit: number, status?: GeminiJobResult["status"]) {
    return this.queue.recent(workspace, limit, status).map(job => ({ ...externalJob(job), jobType: "visual_qa" as const }));
  }
  latest(workspace: Workspace, suite?: string) {
    this.queue.assertWorkspace(workspace);
    return this.publisher.latest(profileIdForRoot(workspace.root), suite);
  }

  private async buildCommand(cmd: readonly string[], cwd: string): Promise<string[]> {
    if (process.platform !== "win32" || cmd.length !== 3 || cmd[0] !== "npm" || cmd[1] !== "run" || cmd[2] !== "build") {
      return [await resolveVisualExecutable(cmd[0]!, cwd), ...cmd.slice(1)];
    }
    const node = await resolveVisualExecutable(process.execPath, cwd);
    const expected = path.join(path.dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
    const npm = await fsp.realpath(expected).catch(() => undefined);
    if (!npm || path.relative(expected, npm) || !(await fsp.stat(npm)).isFile() ||
        this.config.allowedRoots.some(root => isSubpath(node, root) || isSubpath(npm, root))) {
      throw new WorkspaceError("Visual QA requires the npm CLI bundled with the host Node.js installation to run npm build on Windows.");
    }
    return [node, npm, "run", "build"];
  }

  private async build(request: VisualRequest, workspace: Workspace, cwd: string, jobDir: string, key: string, signal: AbortSignal) {
    const { build } = request.preset;
    if (!build) {
      if (request.forceBuild) throw new WorkspaceError("This Visual QA preset has no build command.");
      return false;
    }
    const command = await this.buildCommand(build.cmd, cwd);
    const executable = command[0]!;
    const stat = await fsp.stat(executable);
    const npmStat = command[1] !== build.cmd[1] ? await fsp.stat(command[1]!) : undefined;
    const input = build.fingerprintPaths && await treeFingerprint(workspace, this.guard, build.fingerprintPaths, signal);
    const fingerprint = input && createHash("sha256").update(JSON.stringify({ input, cwd: request.preset.cwd,
      cmd: build.cmd, outputPaths: build.outputPaths, executable, identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs],
      ...(npmStat && { npmCli: [command[1], npmStat.dev, npmStat.ino, npmStat.size, npmStat.mtimeMs, npmStat.ctimeMs] }),
      env: visualProcessEnvironment(cwd, "<private>"), platform: process.platform, arch: process.arch, node: process.version })).digest("hex");
    const receipt = path.join(this.buildState, `${key}-${request.presetId}.json`);
    if (fingerprint && build.outputPaths && !request.forceBuild) {
      const before = await treeFingerprint(workspace, this.generatedGuard, build.outputPaths, signal);
      const saved = before && await readFileImage(receipt, 1024, "build receipt");
      if (saved && saved.data.toString() === `${fingerprint}\n${before}`) return true;
    }
    await fsp.rm(receipt, { force: true });
    await runVisualCommand(command, { cwd, signal, processStateDir: jobDir });
    if (fingerprint && build.outputPaths && build.fingerprintPaths) {
      const after = await treeFingerprint(workspace, this.generatedGuard, build.outputPaths, signal);
      const sameInputs = input === await treeFingerprint(workspace, this.guard, build.fingerprintPaths, signal);
      if (after && sameInputs) writePrivateStateFile(receipt, Buffer.from(`${fingerprint}\n${after}`));
    }
    return false;
  }

  private async run(request: VisualRequest, jobDir: string, signal: AbortSignal, workspace: Workspace, progress: GeminiHostJobProgress) {
    const { preset, alias, shots, routes } = request;
    const { jobId } = progress;
    const setStage: (stage: VisualStage) => void = progress.setStage;
    const workspaceKey = profileIdForRoot(workspace.root);
    return this.publisher.withWorkspaceLock(workspaceKey, signal, async () => {
      setStage("validating");
      const approved = this.profile(workspace);
      const current = Object.hasOwn(approved.visualPresets, request.presetId) && approved.visualPresets[request.presetId];
      if (approved.visualAlias !== alias || JSON.stringify(current) !== JSON.stringify(preset)) {
        throw new WorkspaceError("Visual QA approval changed after submission. Submit a new job.");
      }
      const { absPath: cwd } = this.guard.resolve(workspace, preset.cwd);
      if (await fsp.realpath(cwd) !== cwd || !(await fsp.stat(cwd)).isDirectory()) {
        throw new WorkspaceError("Visual QA requires a real workspace working directory.");
      }
      if (request.publish) await this.publisher.recoverWorkspace(workspaceKey, signal);
      signal.throwIfAborted();
      const directory = await fsp.mkdtemp(path.join(jobDir, "captures-"));
      setStage("building");
      const buildSkipped = await this.build(request, workspace, cwd, jobDir, workspaceKey, signal);
      const commit = await gitCommit(this.config, workspace.root, jobDir, signal);
      setStage("capturing");
      const { metadata } = preset.adapter === "command"
        ? await captureCommand({ preset, cwd, directory, shots, signal, processStateDir: jobDir })
        : await captureBuiltinWeb({ preset, cwd, directory, shots, routeIds: routes, signal, processStateDir: jobDir,
          assertStaticPath: filename => {
            if (!isSubpath(filename, workspace.root)) throw new WorkspaceError("Static path leaves the workspace.");
            const relative = displayPath(filename, workspace.root);
            this.generatedGuard.resolve(workspace, relative);
          } });
      setStage("normalizing");
      const normalized = await normalizeVisualAssets({ directory, expectedShots: shots, adapter: preset.adapter, metadata, signal });
      setStage("diffing");
      const baselines = this.publisher.baselines(workspaceKey, preset.suite);
      const assets: VisualAsset[] = [];
      const artifacts: VisualDriveAsset[] = [];
      const capturedNames = new Set(normalized.map(({ fileName }) => fileName));
      for (const asset of normalized) {
        signal.throwIfAborted();
        const earlier = baselines.flatMap(({ result, directory }) => result.assets.filter(previous => previous.id === asset.id)
          .map(previous => ({ asset: previous, filename: path.join(directory, previous.fileName) })));
        const { name, width, height } = asset.viewport;
        const before = earlier.find(({ asset: previous }) => previous.viewport.name === name && previous.viewport.width === width &&
          previous.viewport.height === height) ?? earlier[0];
        const diffName = `diff-${asset.id}.webp`;
        const diffOutputPath = request.publish && !capturedNames.has(diffName) ? path.join(directory, diffName) : undefined;
        const { diffArtifact, ...compared } = await diffVisualAsset(asset, path.join(directory, asset.fileName), before, signal, diffOutputPath);
        assets.push(compared);
        if (diffArtifact) artifacts.push(diffArtifact);
      }
      const runId = randomUUID();
      const timestamp = new Date().toISOString();
      const runFolder = `${timestamp.slice(0, 10).replaceAll("-", "")}-${timestamp.slice(11, 16).replace(":", "")}-${runId.slice(0, 8)}`;
      const result: VisualResult = { project: alias, suite: preset.suite, adapter: preset.adapter, runId, runFolder,
        gitCommit: commit, buildSkipped, runtimeAudit: runtimeAudit(assets), drive: { status: "skipped" }, assets };
      signal.throwIfAborted();
      await fsp.writeFile(path.join(directory, "manifest.json"), JSON.stringify(visualManifest(result)) + "\n", {
        flag: "wx", mode: 0o600, signal
      });
      if (!request.publish) return result;
      const overview = await generateOverviewContactSheet({ project: alias, suite: preset.suite, directory,
        assets, runtimeAudit: result.runtimeAudit, signal });
      if (overview) artifacts.push(overview);
      setStage("publishing");
      return this.publisher.publish({ workspaceKey, jobId, directory, result, artifacts, signal });
    });
  }
}
