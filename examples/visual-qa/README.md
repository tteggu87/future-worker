# Screenshot QA example

Build a sample site, check it in Chromium, and capture desktop and mobile WebP images. The example checks horizontal overflow, image loads, visible content, and browser errors.

## Prepare the example

In this directory, install Playwright and its Chromium browser under the account that runs Future Worker.

```sh
npm ci && npm exec -- playwright install chromium --only-shell
```

## Publish to Google Drive

Use this directory as the Future Worker project. Follow the [English Drive setup guide](../../README.en.md#google-drive-visual-qa) or the [Korean guide](../../README.md#google-drive로-화면-검사). In your `visual-qa.json`, set `build_script` to `build` and `capture_script` to `check:visual`. Start with permission `3` in the launcher, or use `--write --bash-full` on `serve`.

Ask Gemini to call `run_visual_qa` with a fresh `operation_id` and show the Drive folder and screenshot links. Reuse the operation ID if you retry the same run. Ask for `get_latest_visual_qa` to retrieve the last published result without running the scripts again. Open the links with an account that has access to the Drive folder. To ask Gemini about the image contents, add the WebPs through **Add files → Add from Drive**, or download them and attach the files to the chat. [Gemini file attachments](https://support.google.com/gemini/answer/14903178)

## Capture report

To use your own project, set `capture_script` to its npm script that writes WebP images under the project root. The script should print a JSON report with `status` set to `passed` or `failed`. Each item in `shots` includes a workspace-relative `path`, the file size in `bytes`, and its lowercase hex `sha256` digest. The example also emits the viewport and other findings. `build_script` is optional.

## Local screenshots

Use this directory as the workspace when starting Future Worker with `--write --bash-full --images`. In Gemini, ask Bash to run `npm run build` and `npm run check:visual` as separate calls. Pass the two `shots[].path` values from the report to `view_image` or attach both WebPs in Gemini web.

The script saves captures under `qa-shots/`, in a fresh directory for each run. Use `npm run check:visual -- --broken` to see a failing check that still saves the captures.

To check whether Gemini can read the pixels, open the images and record the two randomly drawn markers. Ask Gemini to read them without sharing the values, then compare the answers with the markers you recorded.
