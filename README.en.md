<p align="center">
  <img src="assets/logo.webp" alt="Future Worker — Local Workspace Bridge for Gemini" width="100%" />
</p>

<p align="center">
  <strong>A secure local MCP workspace bridge for Gemini web — with multi-workspace tools, safe Bash, rollback checkpoints, and Google Drive Visual QA.</strong>
</p>

<p align="center">
  <a href="README.md">한국어</a> ·
  <a href="#key-capabilities">Capabilities</a> ·
  <a href="#quick-start-tailscale">Quick Start</a> ·
  <a href="#permission-tiers">Permissions</a> ·
  <a href="#chat-mode-vs-task-mode--examples">Chat vs Task · Examples</a> ·
  <a href="#google-drive-visual-qa">Visual QA</a> ·
  <a href="#cli--opt-in-extensions">Extensions</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-111827?style=flat-square" alt="macOS and Windows" />
  <img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth%202.0-4285F4?style=flat-square" alt="MCP + OAuth 2.0" />
  <img src="https://img.shields.io/badge/License-MIT-6366F1?style=flat-square" alt="MIT License" />
</p>

---

**Future Worker** connects Gemini web (`Custom apps`) to your local repositories with strict, operator-controlled boundaries. Explore codebases, apply verified multi-file patches, roll back edits via checkpoints, run allowlisted or full shell commands, and perform **Visual QA** by analyzing real rendered screenshots through Google Drive.

<p align="center">
  <img src="assets/architecture.webp" alt="Future Worker Architecture — MCP Workspace Bridge" width="100%" />
</p>

## Key Capabilities

| Area | Tools & Highlights |
| --- | --- |
| **Multi-Workspace & Discovery** | `list_workspaces`, compound bootstrap `open_workspace` (`include_inspect`, `include_git_status`, `include_git_log`, `read_files`), `tree`, ripgrep multi-query (`queries[]`), `include_sha256`, and structured `search` (`auto`/`text`/`symbol`/`references`/`impact`), repository & symbol map `inspect_workspace` |
| **Precision Reads & Atomic Edits** | Batch & `outline` mode `read`, unified atomic `apply_patch` (create, full replace, and partial edits across up to 32 files with SHA-256 preimage verification), automatic secret redaction |
| **Rollback & Git** | Protected mutation journal via `status` (`checkpoints`) and dry-run preview via `checkpoint` (`restore`), unified `git` (`status`/`diff`/`log`/`impact`), published skills via `load_skill` |
| **Tiered Bash Execution** | Allowlisted **Safe Bash** (`--bash-safe`) and full host shell **Full Bash** (`--bash-full`), both supporting ordered batches (`commands[]`, up to 8 commands) and async background execution (`background: true`, up to 10 min, polled via `status` and cancelled via `workspace_job`) |
| **Visual QA & Google Drive** | Capture runs via `visual_qa` (`run`), read-only `status` (`visual_qa_presets`/`visual_qa_latest`/`jobs`/`job`), job cancellation via `workspace_job` (`cancel`), Playwright `builtin-web` and `command` adapters, runtime audit, and Drive links to the overview, diffs, and individual captures |
| **Operations & Opt-in Extensions** | Bearer-authenticated `/healthz` + JSONL diagnostics, bundled skills (`skills/visual-qa`, `skills/gemini-frontend-design`), opt-in Codex Debate, Codex Tasks (+Git Publish), and isolated VM validation |

Choose a supported `kind` in `status` to read state from enabled backends. Supply `workspace_id` for every lookup except checkpoints in a single-workspace connection that allows implicit selection. The existing read actions in `checkpoint`, `visual_qa`, and `workspace_job` remain supported for compatibility.

---

### Reading large files

With just a path, `read` returns the whole file when it fits. For longer files it samples the beginning, middle and end, up to 21 lines each. An ellipsis separates excerpts. Use `mode` to select `head`, `middle`, `tail`, `overview`, sequential `lines` or an `outline`. For example, `{"around_line":420,"line_count":11}` requests line 420 with five lines on either side. Use `line_count: 1` for that line alone.

For disjoint excerpts, pass `{"ranges":[{"start_line":1,"end_line":5},{"start_line":400,"end_line":410}]}`. Line numbers start at 1. Both endpoints are inclusive. With `files`, set selectors per entry. Request up to 32 ranges in total. Each file is checked for sensitive values and hashed once. Check for clipped lines before editing.

The preview limit is 64,000 bytes. The per-file scan limit defaults to 8 MiB. Set `FUTURE_WORKER_MAX_READ_SCAN_BYTES` before launch to adjust it up to 32 MiB. Batch requests share 8 MiB, so use a single `path` for larger files. Text search and partial edits use the same per-file scan limit.

Search shows context near hits on long lines. Check the matching line with `read` and `around_line` (or pass `include_sha256: true` to `search`), then supply the current SHA-256 and path to `apply_patch.changes[]`. For example, `{"start_line":420,"end_line":420,"old_text":"Draft","new_text":"Ready"}` inside `edits[]` restricts an exact replacement to line 420. A single `apply_patch` call can mix file creations (`expected_sha256: null` + `content`), full replacements (`expected_sha256` + `content`), and partial edits (`expected_sha256` + `edits`) across up to 32 files atomically. Each edit uses the line numbers after previous edits. Work from bottom to top to keep earlier lines stable. Workspace search, full writes and input payloads retain their budgets. Large changes can return partial previews.

Checkpoint retention normally uses up to 50 MiB per workspace. A restore can use up to 66 MiB for the pinned backup and inverse copy. Keep a compatible reader while checkpoints over 5 MiB remain.

## Requirements

- **OS**: macOS or Windows
- **Runtime**: **Node.js 24+** (plus **Git for Windows** if using Bash on Windows)
- **Gemini**: An account with **Custom apps** enabled ([Gemini requirements](https://support.google.com/gemini/answer/17209137?hl=en))
- **Tunnel**: **Tailscale** signed in for Funnel, or your own public HTTPS reverse proxy

```sh
git clone https://github.com/tteggu87/future-worker.git
cd future-worker
```

Or download and extract the [latest release archive](https://github.com/tteggu87/future-worker/releases/latest).

---

## Quick Start (Tailscale)

1. In the Tailscale admin console, enable **MagicDNS** and **HTTPS Certificates** under **DNS**, and grant this device **Funnel** access under **Access controls**. ([Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations))
2. Launch [`Future Worker.command`](Future%20Worker.command) on macOS (`bash "Future Worker.command"` if Finder blocks it) or [`Future Worker.bat`](Future%20Worker.bat) on Windows. The launcher installs dependencies and builds automatically.
3. Enter or drag your project folder, choose a **permission tier** (defaults to `1` read-only), and pick a public HTTPS port (defaults to `443`).
4. In **Gemini web → Settings → Connected Apps → Custom apps**, add the printed `/mcp` URL. Open **Advanced features**, paste the **OAuth redirect URI** into the launcher, enter the printed **Client ID** and **Client secret**, and submit the **One-time setup key** within 10 minutes.
5. Select the app in a Gemini chat and ask: `Call list_workspaces.`

Keep the launcher window open while using Gemini. Press `Ctrl+C` to stop Future Worker and its foreground Funnel cleanly.

---

## Permission Tiers

| Tier | Mode | Allowed Capabilities | CLI Flags |
| :---: | --- | --- | --- |
| **`1` / `read`** | **Read-only** *(default)* | Multi-workspace discovery, `tree`, `search`, `inspect_workspace`, batch/outline `read`, `git`, `load_skill` | *(default)* |
| **`2` / `edit`** | **Edit files** | Atomic multi-file `apply_patch` (create, replace, partial edit), checkpoint rollback | `--write` |
| **`s` / `safe`** | **Edit + Safe Bash** | Everything in `2` plus allowlisted build, test, lint, and typecheck commands | `--write --bash-safe` |
| **`f` / `full`** | **Edit + Full Bash** | Everything in `2` plus unrestricted shell commands as your local account | `--write --bash-full` |

> **Legacy numeric inputs:** Entering legacy `4` maps safely to **Safe Bash** (`s`). Entering legacy `3` does not immediately enable Full Bash; it prompts once for exact uppercase `FULL` confirmation (or `s` for Safe Bash, or Enter to re-select).

### Change projects without reconnecting Gemini

Every client enrolled in this state directory receives the new list with its existing permissions. Finish active work and stop the server first. In the single-project launcher, select the same permissions and port, then type `UPDATE` to replace the **whole list** with the selected project. Press Enter to cancel.

For the CLI, use your original options with `--update-workspaces` once and include **every project to keep**. For example, for a server already using the default Tailscale port and only `--write`:

```sh
npm start -- serve --tailscale --state-dir "/private/operator-state" --write \
  --update-workspaces --workspace "/projects/app" --workspace "/projects/docs"
```

Restart normally with the new list thereafter. Ask Gemini to call `list_workspaces`. After a change use the returned `workspace_id` even for a single project. Previous IDs for removed projects no longer work. Project files stay on disk.

A new origin, access level, checkpoint directory or extension configuration still needs a fresh `--state-dir` and enrollment (`--skills-dir` and `--skills-config` can be added or updated without re-enrollment). Use separate connections for different groups of clients.

---

## Chat Mode vs Task Mode & Examples

Choose the right Gemini web surface depending on the workflow:

| Mode | Best For | Why |
| --- | --- | --- |
| **Chat Mode** | **Deep reviews**, architecture discussions, code/PR audits, debugging root causes, quick lookups | Fast back-and-forth conversation for thorough analysis and design decisions |
| **Task Mode** *(Gemini Web)* | **Multi-file repository work**, autonomous **Claude Code / Antigravity-style** coding loops (explore → patch → build/test → Visual QA) | Built for multi-step tool orchestration and long-running end-to-end engineering tasks |

> **Tip**: Use **Gemini Web Task Mode** when you want Future Worker to act like an autonomous coding agent across multiple files, tests, and Visual QA runs. Use **Chat Mode** when you want interactive deep code review or architectural critique.

### Real-World Prompt Examples

**1. Chat Mode — Deep Code & Security Review**
```text
@future-worker
Trace the webhook handler end-to-end using inspect_workspace and search.
Review it deeply for idempotency gaps, signature verification issues, and edge-case error handling, then summarize concrete fixes.
```

**2. Task Mode — Autonomous Multi-File Feature Implementation + Test Loop**
```text
@future-worker
Implement a dark mode toggle across the app:
1. Inspect the existing theme/state architecture first.
2. Apply the required edits across components, styles, and tests using apply_patch.
3. Run npm run build and npm test, iterating until everything passes cleanly.
```

**3. Task Mode — Frontend Fix + Google Drive Visual QA Verification**
```text
@future-worker
Fix the horizontal overflow on the mobile navigation bar.
Rebuild the app, run visual_qa (action='run') to publish desktop and mobile captures to Google Drive,
verify runtimeAudit reports zero overflow issues, and share the Drive links.
```

**4. Task Mode — Multi-Workspace Comparison & Porting (`--workspace` × 2+)**
```text
@future-worker
Check the connected repositories with list_workspaces, port the search module from the source repo
to fit the target repo's structure, verify with npm test, and summarize all changes.
```

---

## Google Drive Visual QA

Start with `--write --visual-qa` to run operator-approved presets and publish captures to Google Drive. The `builtin-web` adapter captures pages in Playwright. The `command` adapter runs an approved project capture command.

<p align="center">
  <img src="assets/visual-qa-loop.webp" alt="Autonomous UI Fix & Visual QA Loop" width="100%" />
</p>

### Set up Visual QA

1. Run `npm ci && npm run build` in the Future Worker repository. For `builtin-web`, install Chromium there with `npx playwright install chromium`.
2. Create a `future-worker` folder in Google Drive and copy the ID after `/folders/` in its URL. Install rclone 1.67 or later and configure a `gdrive` remote with `rclone config --config "/abs/path/rclone.conf"`. Store the file outside all workspaces with mode `600` on macOS. [Install rclone](https://rclone.org/install/)
3. Run the commands below. `visual-qa-init` saves the Drive binding and a desktop and mobile `builtin-web` preset under `~/.future-worker`. Its output checks rclone, Playwright, Chromium, and `sharp`.

```sh
npm start -- visual-qa-init --workspace "/abs/path/project" \
  --remote gdrive:future-worker --folder-id "DRIVE_FOLDER_ID" \
  --rclone-config "/abs/path/rclone.conf" --non-interactive

npm start -- serve --workspace "/abs/path/project" --tailscale --write --visual-qa
```

When adding Visual QA to an existing connection, enroll Gemini with a fresh `--state-dir`. If you bring your own HTTPS proxy with `--origin`, give OAuth a separate `--state-dir` from the Visual QA settings. To try the workflow on a sample site, use the example project as the workspace. [Visual QA example](examples/visual-qa/)

### Review the results

Call `status` (`kind: "visual_qa_presets"`) to list approved presets, then submit a named preset to `visual_qa` (`action: "run"`). The call waits up to 25 seconds by default. If the job is still running, pass the returned job ID to `status` (`kind: "job"`). The completed response gives you a `Drive path` and clickable links to the folder and individual captures.

- Open `00-overview-<project>.webp` for the resolutions, change status, and runtime issues across all shots.
- When a changed shot includes `diff-<shot>.webp`, open it to compare the before and after captures and see the highlighted changes. Overview and diff images require `sharp`.
- Check `runtimeAudit` for console errors, page errors, and horizontal overflow. To have Gemini inspect pixels, attach the relevant WebP files from Drive. Call `status` (`kind: "visual_qa_latest"`) to reopen the last published run without recapturing.

---

## CLI & Opt-in Extensions

### Terminal & Reverse Proxy Usage

```sh
npm ci && npm run build

# Tailscale Funnel (multi-workspace + Safe Bash + checkpoints)
npm start -- serve \
  --workspace "/abs/path/project-a" \
  --workspace "/abs/path/project-b" \
  --tailscale --write --bash-safe \
  --checkpoint-dir "/abs/path/private-checkpoints"

npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"

# Or bring your own HTTPS proxy forwarding to http://127.0.0.1:8798
npm start -- serve --workspace "/abs/path/project" --origin https://worker.example.com --write --bash-safe
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

### Opt-in Power-User Extensions (Disabled by Default)

All extensions require private operator-owned JSON configs stored outside workspaces and OAuth state:

| CLI Flag | Capability |
| --- | --- |
| `--checkpoint-dir PATH` | Rollback journal (`status` `checkpoints`, `checkpoint` `restore`); auto-isolated per workspace |
| `--skills-dir PATH` | Global skills directory (e.g. `~/.agents/skills`) loaded on explicit `load_skill` calls with zero-pollution pull, hot reload, fuzzy name matching, and `$FW_SKILLS_DIR` in Bash *(no OAuth re-enrollment)* |
| `--skills-config PATH` | Published workspace skill catalog (bundled: `skills/visual-qa/`, `skills/gemini-frontend-design/`) |
| `--diagnostics-log PATH` | Secret-redacted JSONL diagnostics alongside Bearer-authenticated `/healthz` |
| `--codex-debate-config PATH` | Read-only second-opinion code & screenshot review (`codex_debate`, `get_codex_debate`, `cancel_codex_debate`) |
| `--codex-task-config PATH` | Local Codex implementation delegation, preview/apply, and optional Git publish (`run_codex_task`, `apply_job_changes`, `git_publish`; requires `--write`) |
| `--execution-config PATH` | Offline isolated VM validation presets and verified diff application (`run_validation_preset`, `apply_vm_review_diff`; add `--allow-guest-command` to enable `run_workspace_command`) |

---

## Security & License

- See [SECURITY.md](SECURITY.md) for access boundaries, OAuth state isolation, and extension threat models.
- **License**: [MIT](LICENSE)
