# Opt-in Extension & Policy Configuration Reference

All extensions and dynamic policies are **disabled by default**. Configuration files must be:
- Absolute paths to regular single-link files (`nlink === 1`), not symlinks.
- Owned by the current user with mode `0600` (inside `0700` parent directories on POSIX).
- Stored **outside** all registered workspaces and outside the OAuth `--state-dir`.

`FUTURE_WORKER_HOME` defaults to `~/.future-worker` (fallback: `CODEXPRO_HOME`).

---

## Live Bash Policy (`--bash-policy PATH`)

Requires `--write`. Allows switching `bashMode` between `off`, `safe`, and `full` without restarting the server, bouncing Tailscale Funnel, or re-enrolling Gemini OAuth.

`--bash-policy` is intentionally excluded from `instance.json` binding checks, so you can attach it to an existing `--write` state directory without re-enrollment. Legacy `--visual-qa-config` cannot be combined with `--bash-policy` (use `--visual-qa-full`).

```json
{
  "version": 1,
  "bashMode": "safe"
}
```

- **Schema** (`src/runtimePolicy.ts`): strict object with `version: 1` and `bashMode: "off" | "safe" | "full"`.
- **Update atomically**: write to a temp file in the same directory (`0600`), `fsync`, and `rename` over the policy path.
- **Caching & failure behavior**: cached by `(dev, ino, size, mtimeNs, ctimeNs)`. Missing file falls back to the startup Bash flag (`--bash-safe`, `--bash-full`, or `off`). Invalid JSON, schema errors, symlinks, or unsafe permissions **fail closed to `"off"`** and record `policy.invalid_bash_policy` in diagnostics.
- When the server is started without `--write`, `--bash-policy` is rejected at startup and runtime always enforces `"off"`.

---

## Published Skills Catalog (`--skills-config PATH`)

Publishes workspace-local skills containing a valid `SKILL.md` with YAML frontmatter (`name` matching directory name, `description` 1–1024 chars).

```json
{
  "version": 1,
  "skills": [
    {
      "workspaceRoot": "/abs/path/to/project",
      "directory": "skills/my-skill"
    }
  ]
}
```

- **Schema** (`src/extensions/skillsCatalog.ts`): strict object with `version: 1` and `skills` (max 32 entries).
- `workspaceRoot` must resolve to a registered workspace root.
- `directory` is a literal workspace-relative path (no symlinks; `.codex/skills/<name>` and `.agents/skills/<name>` are supported).
- Limits: max 512 files and 16 MiB per skill, 32 MiB total catalog, 64 KiB policy JSON. Secret-like text or leaked absolute paths cause publishing to fail.

---

## Codex Debate (`--codex-debate-config PATH`)

Enables read-only second-opinion code and screenshot review (`codex_debate`, `get_codex_debate`, `cancel_codex_debate`).

```json
{
  "version": 1,
  "binary": "/opt/homebrew/bin/codex",
  "codexHome": "/abs/path/private/codex-debate-home",
  "modelCatalogFile": "/abs/path/private/model-catalog.json",
  "allowedWorkspaces": ["/abs/path/to/project"],
  "defaultModel": "gpt-5-codex",
  "allowedModels": ["gpt-5-codex"],
  "defaultReasoningEffort": "high",
  "allowedReasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
  "timeouts": {
    "defaultMs": 120000,
    "maxMs": 240000
  },
  "maxOutputBytes": 65536
}
```

- **Schema** (`src/extensions/geminiCodexDebate.ts`):
  - `binary`: trusted regular executable (not world/group-writable).
  - `codexHome` *(optional)*: dedicated `0700` directory with `0600` `auth.json` and no user config/instructions/skills (only bundled `.system` skills allowed).
  - `modelCatalogFile` *(optional)*: `0600` JSON with `{ "models": [{ "slug": "..." }] }`.
  - `allowedWorkspaces`: 1–64 absolute paths matching registered roots.
  - `defaultModel` *(optional)* / `allowedModels` *(optional, 1–16)*: must match `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`.
  - `defaultReasoningEffort` *(optional, nullable)* / `allowedReasoningEfforts` *(optional)*: `"low" | "medium" | "high" | "xhigh" | "max"`.
  - `timeouts` *(optional)*: `10000–240000` ms (`defaultMs` defaults to `120000`, `maxMs` to `240000`).
  - `maxOutputBytes` *(optional)*: `4096–98304` bytes (default `65536`).

---

## Codex Tasks & Git Publish (`--codex-task-config PATH`)

Requires `--write`. Enables local Codex implementation delegation, candidate diff preview/apply, and optional branch publishing (`run_codex_task`, `apply_job_changes`, and `git_publish` when configured).

```json
{
  "version": 1,
  "defaultModel": "gpt-6.2-sol",
  "defaultReasoningEffort": "max",
  "workspaces": [
    {
      "root": "/abs/path/to/project",
      "socket": "/abs/path/private/codex-worker.sock",
      "validationPreset": "src-check",
      "gitPublish": {
        "remote": "origin",
        "baseBranch": "main",
        "url": "https://github.com/example/project.git",
        "allowPush": false
      }
    }
  ]
}
```

- **Schema** (`src/extensions/geminiCodexTasks.ts`):
  - `defaultModel` *(optional)*: defaults to `"gpt-6.2-sol"`.
  - `defaultReasoningEffort` *(optional)*: `"low" | "medium" | "high" | "xhigh" | "max" | "ultra"`, defaults to `"max"`.
  - `workspaces`: 1–64 entries mapping a registered `root` to its worker Unix `socket`.
  - `validationPreset` *(optional)*: references a preset ID in `--execution-config`.
  - `gitPublish` *(optional)*: `remote`, literal `baseBranch` (cannot start with `refs/`, `codexpro/`, or `future-worker/`), `url`, and `allowPush` (default `false`).

---

## Isolated VM Execution (`--execution-config PATH` & `--allow-guest-command`)

Enables offline validation presets and verified review diff application (`run_validation_preset`, `apply_vm_review_diff`). Pass `--allow-guest-command` to also register `run_workspace_command`.

```json
{
  "version": 1,
  "runner": "/abs/path/private/vm-runner",
  "presets": [
    {
      "id": "src-check",
      "workspaceRoot": "/abs/path/to/project",
      "kind": "source-check",
      "paths": ["src"]
    }
  ],
  "projects": [
    {
      "workspaceRoot": "/abs/path/to/project",
      "resources": {
        "cpuCount": 2,
        "memoryMiB": 1024,
        "archiveFormat": "gzip"
      }
    }
  ]
}
```

- **Schema** (`src/extensions/geminiJobs.ts`):
  - `presets` (max 128): `id` matches `/^[a-z][a-z0-9_-]{0,63}$/`, `kind` is one of `"unittest" | "pytest" | "ruff" | "npm-test" | "npm-build" | "npm-typecheck" | "source-check"`, `paths` (max 16), optional `pytestOverlay: { version?: 1 | 2, archiveSha256, lockSha256 }`.
  - `projects` *(optional, max 128)*: optional `nodeOverlay: { version: 1, archiveSha256, lockSha256, nodeAbi }` and `resources: { cpuCount: 2..4, memoryMiB: 1024..2048, archiveFormat?: "gzip" | "newc" }`.

---

## Checkpoints & Diagnostics

- `--checkpoint-dir PATH`: private directory separate from workspaces and OAuth state; automatically creates per-workspace subdirectories and enables `checkpoint_list` / `checkpoint_restore` (when `--write` is enabled).
- `--diagnostics-log PATH`: secret-redacted JSONL append log written alongside the Bearer-authenticated backend `GET /healthz` endpoint:

```json
{
  "ok": true,
  "name": "Future Worker",
  "version": "0.3.0",
  "uptime_sec": 120,
  "workspaces": 2,
  "capabilities": {
    "write": true,
    "bash_mode": "full",
    "bash_policy": true,
    "images": true,
    "checkpoints": true,
    "skills": false,
    "visual_qa": true,
    "visual_qa_engine": "full",
    "codex_debate": false,
    "codex_tasks": false,
    "git_publish": false,
    "vm_execution": false
  },
  "jobs": {
    "visual_qa": { "queued": 0, "running": 0 }
  },
  "diagnostics": {
    "counters": {},
    "recent": []
  }
}
```
