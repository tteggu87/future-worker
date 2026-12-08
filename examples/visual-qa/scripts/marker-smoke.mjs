import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("../", import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), "future-worker-marker-smoke-"));
try {
  for (const directory of ["app", "scripts"]) {
    await cp(path.join(fixture, directory), path.join(temp, directory), { recursive: true });
  }
  await symlink(path.join(fixture, "node_modules"), path.join(temp, "node_modules"), "junction");
  const index = path.join(temp, "app", "index.html");
  const html = await readFile(index, "utf8");
  const check = () => {
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: temp });
    const child = spawnSync(process.execPath, ["scripts/visual-qa.mjs"], { cwd: temp, encoding: "utf8", timeout: 30_000 });
    if (child.error) throw child.error;
    assert.ok(child.stdout, child.stderr);
    return { status: child.status, report: JSON.parse(child.stdout) };
  };

  const ordinary = check();
  assert.equal(ordinary.status, 0);
  assert.equal(ordinary.report.shots.length, 2);
  assert.ok(ordinary.report.shots.every((shot) => shot.markerCaptured));

  // The browser still hits the underlying canvas because this cover ignores pointer events.
  await writeFile(index, html.replace("</html>", `<script>(() => {
    const marker = document.querySelector("#visual-marker");
    const rect = marker.getBoundingClientRect();
    const cover = document.createElement("div");
    Object.assign(cover.style, { position: "fixed", left: rect.left + "px", top: rect.top + "px",
      width: rect.width + "px", height: rect.height + "px", pointerEvents: "none", background: "white", zIndex: "5" });
    document.body.append(cover);
  })();</script></html>`));
  const covered = check();
  assert.equal(covered.status, 1);
  assert.equal(covered.report.shots.length, 2);
  assert.ok(covered.report.shots.every((shot) => shot.markerDrawn && shot.markerVisible && !shot.markerCaptured));
  console.log("Visual QA rejects a covered marker in both saved captures.");
} finally {
  await rm(temp, { recursive: true, force: true });
}
