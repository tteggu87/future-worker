---
name: visual-qa
description: Run approved Visual QA presets, check the runtime audit, and review Google Drive links to the overview, changed-shot diffs, and individual captures.
allowed-tools: list_workspaces open_workspace run_visual_qa get_latest_visual_qa list_workspace_jobs get_workspace_job cancel_workspace_job
metadata:
  category: qa
---

# Visual QA

1. Identify the project with `list_workspaces` and check `visual_qa.available`.
2. Call `run_visual_qa` with `workspace_id` and no `preset` to list operator-approved presets (`builtin-web` or `command`).
3. Submit a named preset with a fresh `operation_id`. Reuse that ID when retrying the same submission. Publication is enabled by default. The call waits up to 25 seconds, and `wait_ms: 0` returns immediately.
4. If the job is still running, call `get_workspace_job` with the returned `workspace_id` and `job_id` to retrieve the result.
5. Check `runtimeAudit` for `consoleErrors`, `pageErrors`, and `overflowXRoutes`. Report an unavailable audit explicitly. Use each shot’s `changed` and `diffRatio` to identify changes and include the Drive folder, `Drive path`, and available image links in the report.
6. Open `00-overview-<project>.webp` for the full run. Open a changed shot’s `diff-<shot>.webp` to compare before, after, and highlighted changes, or open the individual shot link for detail. In Gemini web, use **Add files → Add from Drive** to attach the WebPs before asking for pixel-level verification.
7. Use `get_latest_visual_qa` to retrieve the last published run without recapturing.
