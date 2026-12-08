# Security

Future Worker exposes one operator-selected project through the Gemini connection. The default grants read access. File edits, image access, and Bash have separate permissions. Bash runs with the local service account’s filesystem and network permissions, so it can act outside the project. Enable it only for a trusted project and client.

The gateway listens on loopback. Tailscale Funnel or your HTTPS proxy makes its MCP and OAuth endpoints publicly reachable. Workspace access requires a valid OAuth bearer token. With Tailscale, Future Worker uses the selected free public port and runs one foreground Funnel for the life of its launcher. Your tailnet administrator manages which devices may use Funnel.

Keep the OAuth state directory outside the workspace and accessible only to the operator. Keep client secrets and setup keys out of repositories, logs, and shared messages. Data returned to Gemini can include source code, images, and process output. Choose a workspace whose contents the connected Google account is allowed to receive.

Drive visual QA requires file edit and full Bash access plus an operator-supplied configuration. It runs the specified project scripts and uploads their verified WebP captures to the configured Drive folder. Use a dedicated folder and grant access only to the Google accounts that should see the captures. Future Worker keeps the folder sharing settings in effect. Keep the rclone configuration and visual QA settings in one private directory outside the project and the Gemini OAuth state.

Stop the launcher or server to end access and stop the Funnel it started. Disconnect the custom app in Gemini when finished. Use a new private state directory and enroll again after changing the workspace, origin, or permissions.
