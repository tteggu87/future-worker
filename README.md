# Future Worker

A self-hosted Gemini connector for a local project, with optional edits, Bash, and screenshot QA.

## Install

Use Node.js 24 on macOS, a Gemini account with Custom apps access, and a public HTTPS hostname you control. [Gemini Custom apps setup and account requirements](https://support.google.com/gemini/answer/17209137?hl=en)

```sh
git clone https://github.com/tteggu87/future-worker.git && cd future-worker && npm ci && npm run build
```

## Connect Gemini

1. Route the HTTPS hostname to `http://127.0.0.1:8798` on the machine running Future Worker. Forward every path so Gemini can reach both MCP and OAuth. Preserve authorization headers and allow streamed responses. With Cloudflare Tunnel, use that loopback URL as the service address for a published application. [Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/)
2. Start the server with the matching public origin and the absolute path to your project.

   ```sh
   npm start -- serve --workspace /absolute/path/to/project --origin https://worker.example.com
   ```

3. In Gemini web, go to **Settings → Connected Apps → Custom apps**. Add `https://worker.example.com/mcp`. Open **Advanced features** and copy the OAuth redirect URI Gemini displays.
4. Leave the server running and enroll the client from a second terminal in the repository.

   ```sh
   npm start -- enroll --origin https://worker.example.com --redirect-uri 'PASTE_GEMINI_REDIRECT_URI'
   ```

5. The enrollment command prints a client ID, secret, and one-time setup key. Enter the ID and secret in Gemini and continue to Future Worker's consent page. Enter the setup key within 10 minutes, then click **Continue to Gemini** to complete enrollment.
6. Select the app in a Gemini chat and ask, “Call `list_workspaces`.” It should return the single project you configured.

Set `--port` on `serve` and update your proxy to use another port. OAuth state lives in `~/.future-worker` by default. To change the workspace, public origin, or access permissions, use a new private `--state-dir` outside the workspace and pass it to both `serve` and `enroll`.

## Edit, build, and inspect images

The default connection can list, browse, search, and read files. Add `--write` to edit files, `--images` to read workspace images, and `--write --bash-full` to run shell commands with your local account's permissions. Enable Bash for a project and client you trust. [Security and access boundaries](SECURITY.md)

Try the [Visual QA example](examples/visual-qa/) to build a small site, capture desktop and mobile screenshots, and ask Gemini to inspect them. Attach the WebP files in Gemini web if your client does not show the returned images.

Run `npm test` to exercise the server locally.

## License

Future Worker builds on [CodexPro](https://github.com/rebel0789/codexpro) and retains its [MIT license](LICENSE).
