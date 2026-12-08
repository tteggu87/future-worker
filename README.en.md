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

```mermaid
flowchart LR
  G["Gemini Web<br/>(Custom App)"] -- "HTTPS + OAuth 2.0" --> T["Tailscale Funnel<br/>or HTTPS Proxy"]
  T -- "Loopback :8798" --> GW["OAuth Gateway<br/>(SQLite + 1-Time Setup Key)"]
  GW -- "Internal Bearer" --> MCP["Future Worker MCP Backend<br/>(Multi-Workspace · Checkpoints · Job Queue)"]
  MCP --> WS["Local Repositories<br/>(Read · Patch · Git · Bash)"]
  MCP --> VQA["Visual QA Engine<br/>(Playwright / Scripts · WebP)"]
  VQA -- "rclone" --> GD["Google Drive<br/>(Private Run Folder)"]
```

## Key Capabilities

| Area | Tools & Highlights |
| --- | --- |
| **Multi-Workspace & Discovery** | `list_workspaces`, `open_workspace`, `workspace_snapshot`, `tree`, ripgrep structured `search` (`auto`/`text`/`symbol`/`references`/`impact`), repository & symbol map `inspect_workspace` |
| **Precision Reads & Atomic Edits** | Batch & `outline` mode `read`, SHA-256 preimage-verified `write` / `edit` / multi-file `apply_patch`, automatic secret redaction |
| **Rollback & Git** | Protected mutation journal with dry-run preview `checkpoint_list` / `checkpoint_restore`, unified `git` (`status`/`diff`/`log`/`impact`), published skills via `load_skill` |
| **Tiered Bash Execution** | Allowlisted **Safe Bash** (`--bash-safe`, with batch check execution) and full host shell **Full Bash** (`--bash-full`) |
| **Visual QA & Google Drive** | `run_visual_qa` / `get_latest_visual_qa` / persistent job queue (`list_workspace_jobs`, `get_workspace_job`, `cancel_workspace_job`), Playwright `builtin-web` & `command` adapters, WebP normalization & `diffRatio`, console/overflow `runtimeAudit`, local `view_image` / `inspect_image` |
| **Operations & Opt-in Extensions** | Bearer-authenticated `/healthz` + JSONL diagnostics, bundled skills (`skills/visual-qa`, `skills/gemini-frontend-design`), opt-in Codex Debate, Codex Tasks (+Git Publish), and isolated VM validation |

---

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
| **`1`** | **Read-only** *(default)* | Multi-workspace discovery, `tree`, `search`, `inspect_workspace`, batch/outline `read`, `git`, `load_skill` | *(default)* |
| **`2`** | **Edit + Images** | `write` / `edit` / `apply_patch`, checkpoint rollback, local image inspection (`view_image` / `inspect_image`) | `--write --images` |
| **`4`** | **Edit + Images + Safe Bash** | Everything in `2` + allowlisted build/test/lint/typecheck checks only *(blocks arbitrary shell)* | `--write --images --bash-safe` |
| **`3`** | **Edit + Images + Full Bash** | Everything in `2` + unrestricted shell commands as your local account | `--write --images --bash-full` |

Changing workspaces, origins, or permissions requires a fresh `--state-dir` and re-enrollment; `instance.json` cryptographically binds your active settings.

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
Rebuild the app, run run_visual_qa to publish desktop and mobile captures to Google Drive,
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

### Full Visual QA Engine (`--visual-qa-full`)
Pass `--write --visual-qa-full` to enable the disk-backed Visual QA engine (`builtin-web` Playwright and `command` adapters, WebP normalization, pixel `diffRatio`, console/page/overflow `runtimeAudit`, Drive retention, and `list_workspace_jobs` / `get_workspace_job` / `cancel_workspace_job`). `playwright` and `sharp` are optional dependencies; without `sharp`, captures fall back gracefully to zero-dep WebP validation and hash diffing.

### Script-Based Legacy Visual QA (`--visual-qa-config`)
For single-workspace script capture using the [visual QA example](examples/visual-qa/):

1. Run `npm ci && npm run build`, then `npm start -- visual-qa-init` to create a private config directory.
2. Create a `future-worker` folder in Google Drive, install [rclone 1.67+](https://rclone.org/install/), and run `rclone config --config "/abs/path/rclone.conf"` to configure a `gdrive` remote.
3. Save `visual-qa.json` (mode `600` on macOS) and launch with tier `3` and a fresh `--state-dir`:

```sh
npm start -- setup --visual-qa-config "/abs/path/visual-qa.json" --state-dir "/abs/path/new-oauth-state"
```

---

## CLI & Opt-in Extensions

### Terminal & Reverse Proxy Usage

```sh
npm ci && npm run build

# Tailscale Funnel (multi-workspace + Safe Bash + checkpoints)
npm start -- serve \
  --workspace "/abs/path/project-a" \
  --workspace "/abs/path/project-b" \
  --tailscale --write --images --bash-safe \
  --checkpoint-dir "/abs/path/private-checkpoints"

npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"

# Or bring your own HTTPS proxy forwarding to http://127.0.0.1:8798
npm start -- serve --workspace "/abs/path/project" --origin https://worker.example.com --write --images --bash-safe
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

### Opt-in Power-User Extensions (Disabled by Default)

All extensions require private operator-owned JSON configs stored outside workspaces and OAuth state:

| CLI Flag | Capability |
| --- | --- |
| `--checkpoint-dir PATH` | Rollback journal (`checkpoint_list`, `checkpoint_restore`); auto-isolated per workspace |
| `--skills-config PATH` | Published workspace skill catalog (bundled: `skills/visual-qa/`, `skills/gemini-frontend-design/`) |
| `--diagnostics-log PATH` | Secret-redacted JSONL diagnostics alongside Bearer-authenticated `/healthz` |
| `--codex-debate-config PATH` | Read-only second-opinion code & screenshot review (`codex_debate`, `get_codex_debate`, `cancel_codex_debate`) |
| `--codex-task-config PATH` | Local Codex implementation delegation, preview/apply, and optional Git publish (`run_codex_task`, `apply_job_changes`, `git_publish`; requires `--write`) |
| `--execution-config PATH` | Offline isolated VM validation presets and verified diff application (`run_validation_preset`, `apply_vm_review_diff`; add `--allow-guest-command` to enable `run_workspace_command`) |

---

## Security & License

- See [SECURITY.md](SECURITY.md) for access boundaries, OAuth state isolation, and extension threat models.
- **License**: [MIT](LICENSE)
