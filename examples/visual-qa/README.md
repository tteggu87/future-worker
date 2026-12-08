# Local screenshot example

Build a sample site, check it in Chromium, and save desktop and mobile WebP images in this workspace. Future Worker returns existing workspace images through `view_image`. The example does not publish to Google Drive or fetch a latest result from Drive.

In this directory, install Playwright and its Chromium browser under the account that runs Future Worker.

```sh
npm ci && npm exec -- playwright install chromium --only-shell
```

Use this directory as the workspace when starting Future Worker with `--write --bash-full --images`. In Gemini, run `npm run build` and `npm run check:visual` as separate Bash calls. Then pass the two `shots[].path` values from the report to `view_image`.

Captures go under `qa-shots/` in a new directory per run. The report checks horizontal overflow, image loads, visible content, and browser errors. Run `npm run check:visual -- --broken` to see a failing run that still saves the captures.

To check image recognition, inspect the generated files and privately record both randomly drawn markers. Ask Gemini to read the markers without sharing their values. If the Gemini web client cannot see MCP-returned images, attach both WebPs in the chat and repeat the check. A file path or hash confirms which image was returned. A correctly read marker confirms that Gemini read the pixels.
