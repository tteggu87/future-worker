# Future Worker

[한국어](README.md) · [Google Drive visual QA](#google-drive-visual-qa)

Connect Gemini web to a local project for file search and reading, with optional edits, Bash, and visual QA that publishes screenshots to Google Drive.

## Install

Use Node.js 24 on macOS or Windows and a Gemini account with Custom apps access. Install Tailscale for Funnel and Git for Windows if you plan to use Bash on Windows. [Gemini account requirements](https://support.google.com/gemini/answer/17209137?hl=en)

Extract the [latest release source archive](https://github.com/tteggu87/future-worker/releases/latest) or clone the repository.

```sh
git clone https://github.com/tteggu87/future-worker.git && cd future-worker
```

## Connect with Tailscale

1. Sign in to Tailscale on the machine running Future Worker. In the admin console, enable **MagicDNS** and **HTTPS Certificates** under **DNS**, then grant the machine **Funnel** access under **Access controls**. Ask your tailnet admin if you need access. Funnel gives Gemini a public HTTPS URL. Serve is limited to your tailnet. [Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) · [Funnel access policy](https://tailscale.com/docs/features/tailscale-funnel#funnel-node-attribute)
2. Open [Future Worker.command](Future%20Worker.command) on macOS or [Future Worker.bat](Future%20Worker.bat) on Windows. The launcher installs dependencies as needed and builds Future Worker. Choose the project folder, permissions, and public HTTPS port. The defaults are read-only access and port `443`. If Finder cannot open the launcher, run `bash "Future Worker.command"` from the extracted folder.
3. In Gemini web, go to **Settings → Connected Apps → Custom apps** and add the printed `/mcp` URL. Open **Advanced features** and paste the OAuth redirect URI into the launcher. [Gemini Custom apps setup](https://support.google.com/gemini/answer/17209137?hl=en)
4. Enter the printed client ID and secret in Gemini. On the consent page, submit the one-time setup key within 10 minutes and click **Continue to Gemini**.
5. Select the app in a Gemini chat and ask, “Call `list_workspaces`.”

The launcher uses the existing tailnet policy. Keep it open while you use Gemini. **Ctrl+C** stops Future Worker and the Funnel it started. When restarting with the same settings, press **Enter** at the redirect URI prompt to reuse your enrollment.

If Serve or Funnel already uses the port, setup stops. Keep the existing service and prefer port `443` on another machine. Funnel also allows `8443` and `10000`, which are unverified with Gemini. [Tailscale port requirements](https://tailscale.com/docs/reference/tailscale-cli/funnel#use-https-and-http-servers)

A new Funnel hostname can take up to 10 minutes to resolve publicly. Keep the launcher open and retry if Gemini cannot reach it. [Tailscale DNS propagation](https://tailscale.com/docs/features/tailscale-funnel#dns-propagation)

### Connect from a terminal

Build once if you are skipping the launcher.

```sh
npm ci && npm run build
```

Run `npm start -- setup` for guided setup or start the server directly. On Windows, use a project path such as `C:\Projects\my-project`.

```sh
npm start -- serve --workspace "/absolute/path/to/project" --tailscale
```

Add the printed URL in Gemini. In a second terminal, enroll with the redirect URI from **Advanced features**.

```sh
npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

Pass the same `--funnel-port` to both commands when using an alternate public port. To change the local gateway port from `8798`, pass `--port` to `serve`.

Funnel OAuth state defaults to `~/.future-worker-funnel` on macOS and `%LOCALAPPDATA%\FutureWorker-Funnel` on Windows. If the workspace, origin, or permissions change, set a new `--state-dir` on both commands and enroll again. Keep it outside the workspace and directly under `%LOCALAPPDATA%` on Windows.

### Use your own HTTPS proxy

Forward all paths from your public HTTPS hostname to `http://127.0.0.1:8798`. Preserve authorization headers and streamed responses for MCP and OAuth. [Cloudflare Tunnel example](https://developers.cloudflare.com/tunnel/get-started/)

```sh
npm start -- serve --workspace "/absolute/path/to/project" --origin https://worker.example.com
```

Add `https://worker.example.com/mcp` in Gemini with your own hostname. Enroll with the redirect URI in a second terminal.

```sh
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

Manual HTTPS state defaults to `~/.future-worker` on macOS or `%LOCALAPPDATA%\FutureWorker` on Windows.

## Edit, build, and inspect images

By default, Gemini can list and switch workspaces (`list_workspaces`, `open_workspace`), browse trees, run structured/ripgrep `search`, build repository maps (`inspect_workspace`), read files in batch or outline mode (`read`), inspect `git` (`status`, `diff`, `log`, `impact`), and load published skills (`load_skill`). Use the launcher’s permissions menu or pass:

- `--write` for verified file mutations (`write`, `edit`, multi-file `apply_patch`) and optional rollback journals (`--checkpoint-dir` for `checkpoint_list` / `checkpoint_restore`)
- `--images` for workspace image inspection (`view_image`, `inspect_image`)
- `--write --bash-safe` for allowlisted build/test/lint checks, or `--write --bash-full` for unrestricted shell commands with your local account’s permissions
- Repeatable `--workspace PATH` flags to expose multiple projects in one session, plus `--skills-config`, `--diagnostics-log`, and Bearer-authenticated `/healthz`

[Security and access boundaries](SECURITY.md)

## Google Drive visual QA

`run_visual_qa` runs the approved build and capture scripts, uploads screenshots to Google Drive, and returns image and folder links. `get_latest_visual_qa` returns the most recently published result. Start with the [visual QA example](examples/visual-qa/) or use your own script that follows the [capture report format](examples/visual-qa/#capture-report).

1. Install the project dependencies and Chromium as described in the example. From the Future Worker repository, run `npm ci && npm run build`, then run `npm start -- visual-qa-init`. It prints the paths for the two configuration files.
2. Create a folder named `future-worker` in My Drive and copy the ID after `/folders/` in its URL. [Install rclone 1.67 or later](https://rclone.org/install/), run `rclone config --config "/absolute/path/to/rclone.conf"` with the path printed above, and create a remote named `gdrive` of type **Google Drive**. Sign in as an account with write access to the folder. [rclone Google Drive setup](https://rclone.org/drive/)
3. Save the following as `visual-qa.json` at the printed path. Replace the folder ID and configuration path. In Windows JSON paths, escape backslashes. On macOS, set both files to mode `600`.

   ```json
   {
     "project": "example-app",
     "preset": "browser",
     "build_script": "build",
     "capture_script": "check:visual",
     "drive": {
       "remote": "gdrive:future-worker",
       "folder_id": "YOUR_DRIVE_FOLDER_ID",
       "config": "/absolute/path/to/rclone.conf"
     }
   }
   ```

   Keep both files in the same private directory, outside the project and Gemini OAuth state directory. Use one Future Worker instance per project/preset destination in Drive.

4. Stop the existing launcher, if it is running. Start setup with a new OAuth state directory, select the project and access level `3`, and enroll in Gemini again. On Windows, put the new OAuth directory directly under `%LOCALAPPDATA%`. For `serve`, pass `--visual-qa-config` with `--write --bash-full`.

   ```sh
   npm start -- setup --visual-qa-config "/absolute/path/to/visual-qa.json" --state-dir "/absolute/path/to/new-oauth-state"
   ```

5. In Gemini, select the app. Ask it to call `run_visual_qa` with `operation_id` set to `home-review-001` and show the Drive folder and image links. Use a fresh ID for each new run.

   If the result is `running`, call `run_visual_qa` again with the same ID. Set `wait_ms` from `0` to `8000` to control how long each call waits. The run continues in the background for up to 90 seconds if Gemini disconnects. If restarting Future Worker interrupts the run, retry with the same ID.

   Ask for `get_latest_visual_qa` to retrieve the last published result.

Visual QA runs the approved scripts with full Bash access. The Drive workflow works without `--images`. Drive links follow the folder's sharing permissions. For pixel-level review in Gemini, attach the WebP files with **Add files → Add from Drive**, or download them from Drive and upload them to the chat. [Gemini file attachments](https://support.google.com/gemini/answer/14903178)

For screenshots stored in the project, follow the example's [local capture instructions](examples/visual-qa/#local-screenshots) and use `view_image` or attach the WebP files in Gemini.

Pass `--visual-qa-full` (with `--write`) to enable the full disk-backed Visual QA engine (`builtin-web` Playwright and `command` adapters, WebP normalization, pixel `diffRatio`, console/page/overflow `runtimeAudit`, Drive retention, and `list_workspace_jobs` / `get_workspace_job` / `cancel_workspace_job`). `playwright` and `sharp` are optional dependencies.

## Opt-in power-user extensions

All advanced extensions are disabled by default and require explicit private configuration files outside the workspace:

- `--codex-debate-config PATH`: Read-only second-opinion code & screenshot review (`codex_debate`, `get_codex_debate`, `cancel_codex_debate`)
- `--codex-task-config PATH` (requires `--write`): Local Codex implementation delegation, preview/apply, and optional Git publish (`run_codex_task`, `apply_job_changes`, `git_publish`)
- `--execution-config PATH`: Offline isolated VM validation presets, workspace commands, and verified diff application (`run_validation_preset`, `run_workspace_command`, `apply_vm_review_diff`)

## License

[MIT](LICENSE)
