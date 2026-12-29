import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GIT_AUTH_COMPAT_ENV } from "../compat.js";
import { fileDigest, inspectFile, readFileImage } from "../fileImages.js";
import { withFileWriteLocks } from "../fsOps.js";
import { WorkspaceError, isSubpath, type Workspace } from "../guard.js";
import { validGeminiSnapshotTarget } from "./geminiJobQueue.js";
import { CODEX_TASK_JOB_ID, validateGitPublishTarget, type GitPublishSettings } from "./geminiCodexTasks.js";
import { MAX_GEMINI_SNAPSHOT_FILE_BYTES } from "./geminiSnapshot.js";
import { validateObjectStore } from "./geminiWorkspace.js";
import { type PublishGit, isolatedGit } from "./gitPublishProcess.js";

export interface GitCommitIntent { base_oid: string; commit_oid: string; branch: string }
export interface GitPublishChange { path: string; expected_sha256: string | null; sha256: string; content?: string }
export interface PublishAppliedGitJobOptions {
  workspace: Workspace;
  allowedRoots?: readonly string[];
  privateDir: string;
  jobId: string;
  target: GitPublishSettings;
  changes: readonly GitPublishChange[];
  message: string;
  timestamp: number;
  push: boolean;
  previous?: GitCommitIntent & { committed?: boolean; pushed?: boolean };
  onPrepared(intent: GitCommitIntent): void | Promise<void>;
  onCommitted(intent: GitCommitIntent): void | Promise<void>;
  signal?: AbortSignal;
}

const hashPattern = /^[a-f0-9]{64}$/;
const repoError = () => new WorkspaceError("Git publication requires a local, canonical Git checkout with a matching configured upstream.", "git_repository_error");
const conflict = (message: string) => new WorkspaceError(message, "git_publish_conflict");
const utf8 = (bytes: Buffer) => bytes.toString("utf8").trimEnd();

async function ownedDirectory(directory: string) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) ||
      await fs.realpath(directory) !== directory) throw repoError();
}

async function metadataText(file: string) {
  const image = await readFileImage(file, 64 * 1024, "Git metadata");
  if (!image || image.stat.uid !== process.getuid?.() || (image.stat.mode & 0o022) ||
      await fs.realpath(file) !== file) throw repoError();
  return utf8(image.data);
}

async function checkMetadataPath(directory: string, relative: string) {
  const parts = relative.split("/");
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const st = await inspectFile(current);
    if (!st) return;
    if (st.uid !== process.getuid?.() || (st.mode & 0o022) ||
        (index < parts.length - 1 ? !st.isDirectory() : (!st.isFile() || st.nlink !== 1)) ||
        await fs.realpath(current) !== current) throw repoError();
  }
}

async function checkRefPaths(directory: string, ref: string) {
  await checkMetadataPath(directory, ref);
  await checkMetadataPath(directory, "logs/" + ref);
  await checkMetadataPath(directory, "packed-refs");
}

async function gitDirectories(root: string, signal?: AbortSignal) {
  await ownedDirectory(root);
  const dot = path.join(root, ".git");
  let common = dot;
  const stat = await fs.lstat(dot).catch(() => undefined);
  if (!stat) throw repoError();
  if (!stat.isDirectory()) {
    const line = await metadataText(dot);
    const match = /^gitdir: ([^\r\n]+)$/.exec(line);
    if (!match) throw repoError();
    const admin = path.resolve(root, match[1]!);
    await ownedDirectory(admin);
    common = path.resolve(admin, await metadataText(path.join(admin, "commondir")));
    if (path.dirname(admin) !== path.join(common, "worktrees") ||
        path.resolve(admin, await metadataText(path.join(admin, "gitdir"))) !== dot) throw repoError();
  }
  await ownedDirectory(common);
  const objects = path.join(common, "objects");
  const refs = path.join(common, "refs");
  await ownedDirectory(objects);
  await ownedDirectory(refs);
  await metadataText(path.join(common, "config"));
  await validateObjectStore(objects, performance.now() + 20_000, signal, true);
  for (const entry of ["shallow", "info/grafts", "objects/info/alternates", "objects/info/http-alternates"]) {
    if (await fs.lstat(path.join(common, entry)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    })) throw repoError();
  }
  return { common, objects };
}

function checkedChanges(root: string, changes: readonly GitPublishChange[]) {
  if (!changes.length || changes.length > 32) throw repoError();
  const seen = new Set<string>();
  return changes.map(change => {
    const key = change.path.normalize("NFC").toLowerCase();
    if (seen.has(key) || change.path === "." || !validGeminiSnapshotTarget(change.path) ||
        !hashPattern.test(change.sha256) || (change.expected_sha256 !== null && !hashPattern.test(change.expected_sha256))) throw repoError();
    seen.add(key);
    return path.join(root, change.path);
  });
}

async function liveFile(root: string, change: GitPublishChange) {
  const file = path.join(root, change.path);
  const fail = () => conflict("A reviewed file changed after it was applied. Review a new task before Git publication.");
  if (await fs.realpath(file).catch(() => undefined) !== file) throw fail();
  let parent = root;
  for (const part of change.path.split("/").slice(0, -1)) {
    parent = path.join(parent, part);
    if (await inspectFile(path.join(parent, ".git"))) {
      throw conflict("A reviewed path crosses a nested Git repository. Publish it from its own registered root.");
    }
  }
  const image = await readFileImage(file, MAX_GEMINI_SNAPSHOT_FILE_BYTES, change.path);
  if (!image || fileDigest(image.data) !== change.sha256 || await fs.realpath(file).catch(() => undefined) !== file ||
      (change.content !== undefined && !Buffer.from(change.content, "utf8").equals(image.data))) throw fail();
  return image;
}

function checkedOid(value: string, digits: number) {
  if (value.length !== digits || !/^[0-9a-f]+$/.test(value)) throw repoError();
  return value;
}

async function resolveRef(git: PublishGit, common: string, ref: string, digits: number) {
  const { code, bytes } = await git(["--git-dir", common, "rev-parse", "--verify", "-q", "--end-of-options", ref], { allowedCodes: [0, 1] });
  return code === 1 ? undefined : checkedOid(utf8(bytes), digits);
}

async function verifySourceRemote(git: PublishGit, common: string, target: GitPublishSettings) {
  const config = path.join(common, "config");
  const values = async (key: string) => {
    const r = await git(["config", "--no-includes", "--null", "--file", config, "--get-all", key], { allowedCodes: [0, 1] });
    return r.bytes.toString("utf8").split("\0").filter(Boolean);
  };
  const urls = await values("remote." + target.remote + ".url");
  const push = await values("remote." + target.remote + ".pushurl");
  if ((await values("extensions.refstorage")).some(value => value.toLowerCase() !== "files")) {
    throw new WorkspaceError("Git publication requires the files ref backend.", "git_repository_error");
  }
  if (urls.length !== 1 || urls[0] !== target.url || push.length > 1 || (push.length === 1 && push[0] !== target.url)) {
    throw conflict("The configured repository remote differs from the operator's Git publication target.");
  }
}

async function verifyLocalDestination(git: PublishGit, url: string) {
  const config = path.join(url, "config");
  const { bytes } = await git(["config", "--no-includes", "--null", "--file", config, "--name-only", "--list"]);
  const keys = bytes.toString("utf8").split("\0").filter(Boolean);
  const allowed = new Set(["core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates", "core.ignorecase", "core.precomposeunicode", "extensions.objectformat"]);
  if (keys.some(key => !allowed.has(key.toLowerCase()))) throw new WorkspaceError("Use a dedicated bare Git destination with standard storage configuration.", "git_repository_error");
  const bare = await git(["config", "--no-includes", "--file", config, "--bool", "core.bare"]);
  if (utf8(bare.bytes) !== "true") throw repoError();
}

async function networkOptions(target: GitPublishSettings) {
  const local = path.isAbsolute(target.url);
  const args = ["-c", "protocol.allow=never", "-c", "protocol." + (local ? "file" : "https") + ".allow=always",
    "-c", "http.followRedirects=false", "-c", "credential.interactive=false"];
  if (!local && new URL(target.url).hostname === "github.com") {
    for (const binary of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]) {
      const resolved = await fs.realpath(binary).catch(() => undefined);
      if (!resolved || !/^\/[A-Za-z0-9/._+@-]+$/.test(resolved)) continue;
      const stat = await fs.stat(resolved);
      if (!stat.isFile() || (stat.mode & 0o022) || ![0, process.getuid?.()].includes(stat.uid)) continue;
      args.push("-c", `credential.helper=!HOME="$${GIT_AUTH_COMPAT_ENV}" ` + resolved + " auth git-credential");
      break;
    }
  }
  if (!local && process.platform === "darwin") {
    args.push("-c", `credential.helper=!HOME="$${GIT_AUTH_COMPAT_ENV}" /usr/bin/git credential-osxkeychain`);
  }
  return args;
}

async function assertBranchNotCheckedOut(git: PublishGit, common: string, ref: string) {
  const result = await git(["--git-dir", common, "worktree", "list", "--porcelain", "-z"]);
  if (result.bytes.toString("utf8").split("\0").includes("branch " + ref)) {
    throw conflict("The job branch is checked out. Close that checkout before creating its ref.");
  }
}

export async function publishAppliedGitJob(options: PublishAppliedGitJobOptions): Promise<GitCommitIntent & { pushed: boolean }> {
  const { workspace, target, jobId, message, timestamp, previous, signal } = options;
  if (process.platform === "win32" || !CODEX_TASK_JOB_ID.test(jobId) || !message.trim() ||
      Buffer.byteLength(message) > 4096 || /[\x00-\x08\x0b-\x1f\x7f]/.test(message) ||
      !Number.isSafeInteger(timestamp) || timestamp < 1 || (options.push && !target.allowPush)) throw repoError();
  const roots = options.allowedRoots ?? [workspace.root];
  validateGitPublishTarget(target, roots);
  await ownedDirectory(options.privateDir);
  if (roots.some(r => isSubpath(options.privateDir, r) || isSubpath(r, options.privateDir))) throw repoError();
  const { common, objects } = await gitDirectories(workspace.root, signal);
  const filenames = checkedChanges(workspace.root, options.changes);
  const branch = "future-worker/" + jobId;
  const ref = "refs/heads/" + branch;
  return withFileWriteLocks([path.join(common, "refs", "heads", branch), ...filenames], async () => {
    const dir = await fs.mkdtemp(path.join(options.privateDir, "git-"));
    try {
      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: dir, LANG: "C", LC_ALL: "C", TMPDIR: dir,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GH_PROMPT_DISABLED: "1",
        GIT_AUTHOR_NAME: "Future Worker", GIT_COMMITTER_NAME: "Future Worker", GIT_AUTHOR_EMAIL: "future-worker@localhost",
        GIT_COMMITTER_EMAIL: "future-worker@localhost", GIT_AUTHOR_DATE: "@" + timestamp + " +0000",
        GIT_COMMITTER_DATE: "@" + timestamp + " +0000"
      };
      const run = isolatedGit(dir, env);
      const git: PublishGit = (args, opt) => run(args, { signal, ...opt });
      await verifySourceRemote(git, common, target);
      const format = utf8((await git(["--git-dir", common, "rev-parse", "--show-object-format"])).bytes);
      if (!["sha1", "sha256"].includes(format)) throw repoError();
      const digits = format === "sha1" ? 40 : 64;
      const zero = "0".repeat(digits);
      const tracking = "refs/remotes/" + target.remote + "/" + target.baseBranch;
      await checkMetadataPath(common, tracking);
      await checkRefPaths(common, ref);
      const base = previous ? checkedOid(previous.base_oid, digits) : await resolveRef(git, common, tracking, digits);
      if (!base) throw conflict("The approved remote-tracking base is missing. Fetch the upstream locally and retry.");
      if (previous && previous.branch !== branch) throw repoError();
      const bare = path.join(dir, "stage.git");
      await git(["init", "--quiet", "--bare", "--template=", "--object-format=" + format, bare]);
      const scratch = isolatedGit(dir, { ...env, GIT_OBJECT_DIRECTORY: objects, GIT_INDEX_FILE: path.join(dir, "index") });
      const stage: PublishGit = (args, opt) => scratch(["--git-dir", bare, ...args], { signal, ...opt });
      if (utf8((await stage(["cat-file", "-t", base])).bytes) !== "commit") throw repoError();

      const destination = await resolveRef(git, common, ref, digits);
      if (destination && (!previous || destination !== previous.commit_oid)) throw conflict("The local job branch already points to another commit.");
      if (previous?.committed && !destination) throw conflict("The recorded local job branch was removed.");
      const canReplay = !!previous && destination === previous.commit_oid;
      let transport: PublishGit | undefined;
      let remoteState: Map<string, string> | undefined;
      const baseRef = "refs/heads/" + target.baseBranch;
      async function readRemote() {
        if (!transport) throw repoError();
        const response = await transport(["ls-remote", "--refs", "--", target.url, baseRef, ref]);
        const refs = new Map<string, string>();
        for (const row of response.bytes.toString("utf8").trim().split("\n").filter(Boolean)) {
          const [oid, name] = row.split("\t");
          if (!name || !oid || ![baseRef, ref].includes(name) || refs.has(name)) throw repoError();
          refs.set(name, checkedOid(oid, digits));
        }
        return refs;
      }
      if (options.push) {
        const local = path.isAbsolute(target.url);
        if (local) {
          await verifyLocalDestination(git, target.url);
          await checkMetadataPath(target.url, baseRef);
          await checkRefPaths(target.url, ref);
          await validateObjectStore(path.join(target.url, "objects"), performance.now() + 20_000, signal, true);
        }
        const remoteArgs = await networkOptions(target);
        const network = isolatedGit(dir, { ...env, GIT_OBJECT_DIRECTORY: objects, GIT_ALLOW_PROTOCOL: local ? "file" : "https",
          GH_CONFIG_DIR: path.join(os.homedir(), ".config", "gh"), [GIT_AUTH_COMPAT_ENV]: os.homedir() });
        transport = args => network(["--git-dir", bare, ...remoteArgs, ...args], { signal, network: true });
        remoteState = await readRemote();
        if (canReplay && remoteState.get(ref) === previous!.commit_oid) {
          await options.onCommitted(previous!);
          return { base_oid: base, commit_oid: previous!.commit_oid, branch, pushed: true };
        }
        if (previous?.pushed || remoteState.has(ref) || remoteState.get(baseRef) !== base) {
          throw conflict("The remote job branch exists, changed, or its base advanced. No remote ref was updated.");
        }
      }
      if (canReplay && !options.push) {
        await options.onCommitted(previous!);
        return { base_oid: base, commit_oid: previous!.commit_oid, branch, pushed: previous?.pushed === true };
      }

      await stage(["read-tree", base]);
      const expected = new Map<string, string>();
      for (const change of options.changes) {
        const image = await liveFile(workspace.root, change);
        const list = await stage(["ls-tree", "-z", base, "--", change.path]);
        let old = zero;
        let oldMode = "000000";
        if (list.bytes.length) {
          const match = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/u.exec(list.bytes.toString("utf8"));
          if (!match || match[3] !== change.path) throw conflict("A reviewed path is not a regular file in the upstream base.");
          oldMode = match[1]!;
          old = checkedOid(match[2]!, digits);
          const oldBytes = (await stage(["cat-file", "blob", old], { byteLimit: MAX_GEMINI_SNAPSHOT_FILE_BYTES })).bytes;
          if (fileDigest(oldBytes) !== change.expected_sha256) throw conflict("The upstream file differs from the reviewed preimage. Rebase the task before publishing.");
        } else if (change.expected_sha256 !== null) throw conflict("A reviewed file is absent in the upstream base.");
        const mode = change.expected_sha256 === null ? "100644" : oldMode;
        if (mode !== ((image.stat.mode & 0o111) ? "100755" : "100644")) throw conflict("The executable mode differs from the reviewed base.");
        const oid = checkedOid(utf8((await stage(["hash-object", "-w", "--no-filters", "--stdin"], { input: image.data })).bytes), digits);
        await stage(["update-index", "--add", "--cacheinfo", mode, oid, change.path]);
        expected.set(change.path, ":" + oldMode + " " + mode + " " + old + " " + oid + " " + (change.expected_sha256 === null ? "A" : "M"));
      }
      const tree = checkedOid(utf8((await stage(["write-tree"])).bytes), digits);
      const raw = (await stage(["diff-tree", "-r", "--no-commit-id", "--raw", "-z", "--no-renames", "--no-abbrev", base + "^{tree}", tree])).bytes.toString("utf8").split("\0");
      if (raw.pop() !== "" || raw.length !== expected.size * 2) throw conflict("The staged Git tree contains an incomplete or unexpected change.");
      for (let pos = 0; pos < raw.length; pos += 2) {
        const name = raw[pos + 1]!;
        if (expected.get(name) !== raw[pos]) throw conflict("The final tree differs from the reviewed file list.");
        expected.delete(name);
      }
      const oid = checkedOid(utf8((await stage(["commit-tree", tree, "-p", base, "-F", "-"], {
        input: Buffer.from(message.trim() + "\n")
      })).bytes), digits);
      if (previous && oid !== previous.commit_oid) throw conflict("The recovered Git commit differs from the recorded publication intent.");
      const result = { base_oid: base, commit_oid: oid, branch };
      if (!previous) await options.onPrepared(result);
      for (const change of options.changes) await liveFile(workspace.root, change);
      if (!destination) {
        await assertBranchNotCheckedOut(git, common, ref);
        await checkRefPaths(common, ref);
        await git(["--git-dir", common, "update-ref", "--no-deref", ref, oid, zero]);
      }
      await options.onCommitted(result);
      if (transport) {
        const latest = await readRemote();
        if (latest.get(baseRef) !== base || latest.has(ref)) throw conflict("The remote base or job branch changed before publication.");
        for (const change of options.changes) await liveFile(workspace.root, change);
        const args = ["push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no",
          "--force-with-lease=" + ref + ":"];
        if (path.isAbsolute(target.url)) {
          await checkRefPaths(target.url, ref);
          args.push("--receive-pack=/usr/bin/git -c core.hooksPath=/dev/null -c gc.auto=0 receive-pack");
        }
        await transport([...args, "--", target.url, oid + ":" + ref]);
        if ((await readRemote()).get(ref) !== oid) throw conflict("The remote did not confirm the exact recorded commit. Retry this job to reconcile its receipt.");
      }
      return { ...result, pushed: !!transport };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
