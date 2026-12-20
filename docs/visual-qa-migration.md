# Visual QA Migration Guide (`--visual-qa-config` → `--visual-qa-full`)

The legacy single-workspace script engine (`--visual-qa-config`) is **deprecated**. New setups and multi-workspace sessions should use the full Visual QA engine (`--visual-qa-full`).

## Why Migrate

| Capability | Legacy (`--visual-qa-config`) | Full (`--visual-qa-full`) |
| --- | --- | --- |
| Workspaces | Single workspace only | Multiple workspaces |
| Required Bash flag | `--write --bash-full` | `--write` (compatible with `--bash-policy`) |
| Job queue & retries | In-memory only | Disk-backed queue (`list_workspace_jobs`, `get_workspace_job`, `cancel_workspace_job`) |
| Adapters | `capture_script` npm script | `builtin-web` (Playwright) and `command` |
| WebP & diffing | Script-managed | Normalized WebP, SHA-256, optional `sharp` pixel `diffRatio` |
| Runtime audit | Script-managed | Built-in `consoleErrors`, `pageErrors`, `overflowXRoutes` |
| Drive retention | Basic folder upload | Durable publish journal, atomic pointer updates, retention policy |

## Required Private Files

All files must be owned by the current user, non-symlink regular files (`nlink === 1`), mode `0600` inside `0700` directories on POSIX, and stored outside every registered workspace and outside the OAuth state directory.

`FUTURE_WORKER_HOME` defaults to `~/.future-worker` (fallback env var: `CODEXPRO_HOME`).

### 1. Workspace Visual Profile

Path: `<FUTURE_WORKER_HOME>/profiles/<profileId>.json`

Compute `<profileId>` as the first 24 lowercase hex characters of `SHA-256(realpath(workspaceRoot))`:

```sh
node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const root = fs.realpathSync.native(process.argv[1]);
console.log(crypto.createHash("sha256").update(root).digest("hex").slice(0, 24));
' "/abs/path/to/project"
```

#### Option A: `builtin-web` Adapter (Recommended)

```json
{
  "version": 1,
  "root": "/abs/path/to/project",
  "visualAlias": "example-app",
  "visualPresets": {
    "web": {
      "adapter": "builtin-web",
      "suite": "main",
      "cwd": ".",
      "timeoutSec": 180,
      "build": {
        "cmd": ["npm", "run", "build"],
        "fingerprintPaths": ["src", "index.html", "package.json"],
        "outputPaths": ["dist"]
      },
      "server": {
        "staticDir": "dist"
      },
      "routes": [
        { "id": "home", "path": "/", "waitForNetworkIdle": true }
      ],
      "viewports": [
        { "name": "desktop", "width": 1280, "height": 720 },
        { "name": "mobile", "width": 390, "height": 844 }
      ]
    }
  }
}
```

You can also start a dev/preview server instead of `staticDir`:

```json
"server": {
  "cmd": ["npm", "run", "preview", "--", "--port", "4173"],
  "readyPath": "/",
  "timeoutSec": 30
}
```

#### Option B: `command` Adapter (Migrating Existing Capture Scripts)

```json
{
  "version": 1,
  "root": "/abs/path/to/project",
  "visualAlias": "example-app",
  "visualPresets": {
    "script": {
      "adapter": "command",
      "suite": "main",
      "cwd": ".",
      "timeoutSec": 180,
      "build": {
        "cmd": ["npm", "run", "build"]
      },
      "command": {
        "cmd": ["npm", "run", "check:visual"]
      },
      "allowedShots": ["desktop", "mobile"]
    }
  }
}
```

Command adapters receive `FUTURE_WORKER_VISUAL_OUT_DIR` (and `CODEXPRO_VISUAL_OUT_DIR` for compatibility) pointing to an empty staging directory, and optionally `FUTURE_WORKER_VISUAL_SHOTS` / `CODEXPRO_VISUAL_SHOTS` as a comma-separated shot list.

#### Validation Constraints (`src/visualQa/types.ts`)
- Max 64 presets per workspace, max 32 shots per preset (`routes.length * viewports.length <= 32`).
- `visualAlias`, `suite`, preset IDs, route IDs, viewport names, and shot IDs match `/^[a-z0-9][a-z0-9_-]*$/` (max 96 chars, no reserved Windows names).
- Max viewport dimensions: `4096 × 4096`, max pixels: `8,000,000`.
- Normalized WebP output: max `256 KiB` per image, quality `85`.

### 2. Google Drive Binding

Path: `<FUTURE_WORKER_HOME>/visual-qa/binding.json` (mode `0600`)

```json
{
  "schemaVersion": 1,
  "sink": "gdrive-rclone",
  "remote": "gdrive:future-worker",
  "folderId": "YOUR_DRIVE_FOLDER_ID",
  "defaultRetention": 5
}
```

- `remote`: `<remoteName>:<folderPath>` (no dots in path segments).
- `folderId`: dedicated Drive folder ID (`5–200` chars, not `appDataFolder`).
- `defaultRetention`: integer `1–50` (default `5`).

### 3. `rclone` Configuration

Store `rclone.conf` outside every registered workspace with mode `0600` (`nlink === 1`), and pass it via `RCLONE_CONFIG` (or keep it in your private default rclone config path). Install `rclone` outside workspaces on `PATH`.

## Migration Checklist

1. Install optional dependencies if needed (`playwright` for `builtin-web`, `sharp` for pixel `diffRatio`; without `sharp`, hash diffing is still used).
2. Create `<FUTURE_WORKER_HOME>/profiles/<profileId>.json` (`0600`) from your existing `visual-qa.json` (`project` → `visualAlias`, `build_script` → `build.cmd`, `capture_script` → `command.cmd` or replace with `builtin-web`).
3. Create `<FUTURE_WORKER_HOME>/visual-qa/binding.json` (`0600`) from `drive.remote` and `drive.folder_id`.
4. Ensure `rclone.conf` is mode `0600` and outside all workspaces.
5. Start Future Worker with a new `--state-dir` replacing `--visual-qa-config` with `--visual-qa-full`:

```sh
npm start -- serve \
  --workspace "/abs/path/to/project" \
  --tailscale --write --images --visual-qa-full \
  --bash-policy "/abs/path/private/bash-policy.json"
```

6. Run `run_visual_qa` and verify `get_latest_visual_qa` / `list_workspace_jobs` return the expected preset and Drive links before removing the legacy `visual-qa.json`.
