# Future Worker contributor guide

[README.md](README.md) owns installation and usage. [SECURITY.md](SECURITY.md) owns workspace permissions and credential handling. [LICENSE](LICENSE) owns redistribution terms.

- `bin/` starts the service, runs launcher setup, and manages the foreground HTTPS ingress.
- `gateway/` handles OAuth and private state. `src/` implements the workspace tools and local MCP transport.
- `test/` and `gateway/*.test.mjs` cover local behavior with temporary state and fixture ingress. [The browser example](examples/visual-qa/) demonstrates capture and image QA.

Run `npm ci` and `npm test` before publishing changes. The test command compiles the runtime and exercises permissions, OAuth, launcher behavior, and ingress ownership. Report the platform and any check that could not run.
