# Security

Future Worker exposes one operator-selected project through the Gemini connection. The default grants read access. File edits, image access, and Bash have separate permissions. Bash runs with the local service account’s filesystem and network permissions, so it can act outside the project. Enable it only for a trusted project and client.

The gateway listens on loopback. Tailscale Funnel or your HTTPS proxy makes its MCP and OAuth endpoints publicly reachable. Workspace access requires a valid OAuth bearer token. With Tailscale, Future Worker uses the selected free public port and runs one foreground Funnel for the life of its launcher. Your tailnet administrator manages which devices may use Funnel.

Keep the OAuth state directory outside the workspace and accessible only to the operator. Keep client secrets and setup keys out of repositories, logs, and shared messages. Data returned to Gemini can include source code, images, and process output. Choose a workspace whose contents the connected Google account is allowed to receive.

Stop the launcher or server to end access and stop the Funnel it started. Disconnect the custom app in Gemini when finished. Use a new private state directory and enroll again after changing the workspace, origin, or permissions.
