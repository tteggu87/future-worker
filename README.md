# Future Worker

A self-hosted Gemini connector for a local project, with optional edits, Bash, and screenshot QA.

## Install

Use Node.js 24 on macOS or Windows and a Gemini account with Custom apps access. For Funnel, install Tailscale on the Future Worker machine. For Bash on Windows, install Git for Windows. [Gemini account requirements](https://support.google.com/gemini/answer/17209137?hl=en)

Download and extract the [latest release source archive](https://github.com/tteggu87/future-worker/releases/latest), or clone the repository.

```sh
git clone https://github.com/tteggu87/future-worker.git && cd future-worker
```

## Connect with Tailscale

1. Sign in to Tailscale on the machine running Future Worker. In the Tailscale admin console, enable **MagicDNS** and **HTTPS Certificates** under **DNS**. Under **Access controls**, grant **Funnel** access to this machine. If these settings are managed for you, ask your tailnet admin. Funnel gives Gemini a public HTTPS URL. Serve is limited to your tailnet. The launcher uses your existing policy settings. [Tailscale Funnel setup](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) · [Funnel policy setup](https://tailscale.com/docs/features/tailscale-funnel#funnel-node-attribute)
2. Open [Future Worker.command](Future%20Worker.command) on macOS or [Future Worker.bat](Future%20Worker.bat) on Windows. The launcher installs dependencies as needed and builds Future Worker. Choose your local project folder, permissions, and public HTTPS port. Read-only access and port `443` are the defaults. If Finder cannot open the launcher, run `bash "Future Worker.command"` from the extracted folder.
3. Copy the printed URL ending in `/mcp`. In Gemini web, open **Settings → Connected Apps → Custom apps**, add the URL, and open **Advanced features**. Copy the displayed OAuth redirect URI into the launcher. [Gemini Custom apps setup](https://support.google.com/gemini/answer/17209137?hl=en)
4. Enter the printed client ID and secret in Gemini. Submit the one-time setup key on Future Worker’s consent page within 10 minutes, then click **Continue to Gemini**.
5. Select the app in a Gemini chat and ask, “Call `list_workspaces`.” Keep the launcher open while you use Gemini. Press **Ctrl+C** to stop Future Worker and its foreground Funnel. When restarting with the same settings, press **Enter** at the redirect URI prompt to reuse your enrollment.

An occupied public port, including one used by Serve, stops setup. Leave an existing service in place and choose another Tailscale machine or an available Funnel port (`8443` or `10000`). For Gemini, prefer `443` on a separate machine when available. Gemini support on the alternate public ports has not been verified. [Tailscale port requirements](https://tailscale.com/docs/reference/tailscale-cli/funnel#use-https-and-http-servers)

### Connect from a terminal

Build once in the repository if you are skipping the launcher.

```sh
npm ci && npm run build
```

Start Future Worker. On Windows, use a project path such as `C:\Projects\my-project`.

```sh
npm start -- serve --workspace "/absolute/path/to/project" --tailscale
```

Paste the printed MCP URL into Gemini. In a second terminal, register the redirect URI from **Advanced features**.

```sh
npm start -- enroll --tailscale --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

If you selected a different public port, pass the same `--funnel-port` to both commands. Use `--port` on `serve` to choose a different local gateway port, which defaults to `8798`.

A new Funnel hostname can take up to 10 minutes to resolve publicly. If Gemini cannot reach it yet, keep the launcher open and retry. [Tailscale DNS propagation](https://tailscale.com/docs/features/tailscale-funnel#dns-propagation)

Future Worker stores Funnel OAuth state in `~/.future-worker-funnel` on macOS or `%LOCALAPPDATA%\FutureWorker-Funnel` on Windows. To change the workspace, origin, or access permissions, pass a new `--state-dir` to both commands and enroll again. Keep it outside the workspace. On Windows, use a direct child of `%LOCALAPPDATA%`.

### Use your own HTTPS proxy

Point your public hostname at `http://127.0.0.1:8798` on the Future Worker machine. Forward all paths for MCP and OAuth, preserve authorization headers, and allow streamed responses. [Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/)

```sh
npm start -- serve --workspace "/absolute/path/to/project" --origin https://worker.example.com
```

Enter `https://worker.example.com/mcp` in Gemini, using your own hostname. Register the redirect URI in a second terminal.

```sh
npm start -- enroll --origin https://worker.example.com --redirect-uri "PASTE_GEMINI_REDIRECT_URI"
```

Manual HTTPS state defaults to `~/.future-worker` on macOS or `%LOCALAPPDATA%\FutureWorker` on Windows.

## Edit, build, and inspect images

The default connection can list, browse, search, and read files. Use the launcher’s permissions menu or add `--write` to allow edits, `--images` to read workspace images, and `--write --bash-full` to run shell commands with your local account’s permissions. [Security and access boundaries](SECURITY.md)

Try the [Visual QA example](examples/visual-qa/) to build a small site, capture desktop and mobile screenshots, and ask Gemini to inspect them. Attach the WebP files in Gemini web if your client does not show the returned images.

Run `npm test` to exercise the server locally.

## License

Future Worker builds on [CodexPro](https://github.com/rebel0789/codexpro) and retains its [MIT license](LICENSE).
