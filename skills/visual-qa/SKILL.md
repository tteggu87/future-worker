---
name: visual-qa
description: Run approved Visual QA presets (Playwright builtin-web or custom command), verify runtime audits and pixel diffs, and inspect Google Drive published assets.
allowed-tools: list_workspaces open_workspace run_visual_qa get_latest_visual_qa list_workspace_jobs get_workspace_job cancel_workspace_job view_image bash
metadata:
  category: qa
---

# Visual QA

1. Identify the project with `list_workspaces` and check `visual_qa.available`.
2. Call `run_visual_qa` with `workspace_id` and no `preset` to list operator-approved presets (`builtin-web` or `command`).
3. Submit a named preset with a unique `operation_id` (and optional `shots`, `routes`, `force_build`, `publish`, `wait_ms`).
4. If the job is still running, poll `get_workspace_job` with `workspace_id` and `job_id` until it finishes.
5. Review `runtimeAudit` (`consoleErrors`, `pageErrors`, `overflowXRoutes`), per-shot `changed` and `diffRatio`, and Google Drive file IDs/links. Use `get_latest_visual_qa` to retrieve the last published run without recapturing.
6. Use `view_image` to inspect local workspace screenshots directly when image access is enabled.
