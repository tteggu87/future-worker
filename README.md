# Future Worker

[한국어](README.ko.md)

A self-hosted Gemini connector for a local project, with optional edits, Bash, and screenshot QA.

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

By default, Gemini can list, browse, search, and read files. Use the launcher’s permissions menu or pass `--write` for edits, `--images` for workspace images, or `--write --bash-full` for shell commands with your local account’s permissions. [Security and access boundaries](SECURITY.md)

The [local screenshot example](examples/visual-qa/) uses Bash and Playwright to save desktop and mobile WebP captures in the project folder. Ask Gemini to open them with `view_image`. If the images do not appear, attach the WebP files in Gemini web. Future Worker has no Google Drive upload or latest-result lookup for screenshots.

## License

[MIT](LICENSE)
