import { randomUUID } from "node:crypto";
import { copyFile, mkdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

const fixture = await realpath(new URL("../", import.meta.url));
const output = path.join(fixture, "dist");
await mkdir(output, { recursive: true });
if (await realpath(output) !== output) throw new Error("dist must be the fixture's own directory.");
const temporary = path.join(output, `.index-${randomUUID()}.tmp`);
try {
  await copyFile(new URL("../app/index.html", import.meta.url), temporary);
  await rename(temporary, path.join(output, "index.html"));
} finally {
  await rm(temporary, { force: true });
}
console.log("Visual QA fixture built.");
