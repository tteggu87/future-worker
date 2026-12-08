# Security

Future Worker exposes one operator-selected project through the Gemini connection. The default grants read access. File edits, image access, and Bash are separate options. Bash runs with the local service account's filesystem and network permissions, so it can act outside the project. Enable it only for a trusted project and client.

Run the gateway on loopback behind your own HTTPS proxy. Keep the OAuth state directory outside the workspace and accessible only to the operator. Keep client secrets and one-time setup keys out of repositories, logs, and shared messages. Data returned to Gemini can include source code, images, and process output. Choose a workspace whose contents the connected Google account is allowed to receive.

Stop the server to end local access immediately. Disconnect the custom app in Gemini when finished with it. Use a new private state directory and re-enroll after changing the workspace, origin, or permissions.
