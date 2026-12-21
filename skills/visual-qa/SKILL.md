---
name: visual-qa
description: Run approved Visual QA presets, check the runtime audit, and review Google Drive links to the overview, changed-shot diffs, and individual captures.
allowed-tools: list_workspaces open_workspace status visual_qa
metadata:
  category: qa
---

# Visual QA

1. Identify the project with `list_workspaces` and check `visual_qa.available`.
2. Call `status` with `kind: "visual_qa_presets"` and `workspace_id` to list operator-approved presets (`builtin-web` or `command`).
3. Call `visual_qa` with `action: "run"`, `workspace_id`, a named `preset`, and a fresh `operation_id`. Reuse that ID when retrying the same submission. Publication is enabled by default. The call waits up to 25 seconds, and `wait_ms: 0` returns immediately.
4. If the job is still running, call `status` with `kind: "job"`, the returned `workspace_id`, and `job_id` to retrieve the result.
5. Check `runtimeAudit` for `consoleErrors`, `pageErrors`, and `overflowXRoutes`. Report an unavailable audit explicitly. Use each shot’s `changed` and `diffRatio` to identify changes and include the Drive folder, `Drive path`, and available image links in the report.
6. Open `00-overview-<project>.webp` for the full run. Open a changed shot’s `diff-<shot>.webp` to compare before, after, and highlighted changes, or open the individual shot link for detail. In Gemini web, use **Add files → Add from Drive** to attach the WebPs before asking for pixel-level verification.
7. Use `status` with `kind: "visual_qa_latest"` and `workspace_id` to retrieve the last published run without recapturing.
