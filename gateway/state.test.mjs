import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openPrivateState } from "./state.mjs";

function withPrivateState(use) {
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : tmpdir();
  const requested = path.join(base, `FutureWorker-Test-${randomUUID()}`);
  try {
    return use(openPrivateState(requested, { create: true }));
  } finally {
    fs.rmSync(requested, { recursive: true, force: true });
  }
}

test("private state rejects aliases, overwrites, and paths outside the state", () => {
  withPrivateState(state => {
    const folder = path.join(state.root, "clients");
    state.makeDirectory(folder);
    const file = path.join(folder, "client.json");
    assert.throws(() => state.readText(file), { code: "ENOENT" });
    state.writeTextExclusive(file, '{"sample":true}');
    assert.throws(() => state.writeTextExclusive(file, '{"sample":false}'), { code: "EEXIST" });
    assert.equal(state.readText(file), '{"sample":true}');
    assert.throws(() => state.readText(path.join(state.root, "..", "outside")), /outside its root/i);

    const alias = path.join(folder, "client-alias.json");
    fs.linkSync(file, alias);
    assert.throws(() => state.readText(alias), /one link|owned by this user and private/i);
    assert.throws(() => state.removeFile(file), /one link|owned by this user and private/i);
    fs.unlinkSync(alias);
    state.removeFile(file);
    assert.throws(() => state.readText(file), { code: "ENOENT" });
  });
});

test("database preparation rejects a linked SQLite sidecar", () => {
  withPrivateState(state => {
    const db = path.join(state.root, "oauth.sqlite");
    state.prepareDatabase(db);
    state.prepareDatabase(db);
    const sidecar = db + "-journal";
    const target = path.join(state.root, "target");
    state.writeTextExclusive(target, "");
    fs.linkSync(target, sidecar);
    assert.throws(() => state.prepareDatabase(db), /one link|owned by this user and private/i);
  });
});

test("POSIX state refuses permissions for other users and symlinked directories", {
  skip: process.platform === "win32"
}, () => {
  withPrivateState(state => {
    const folder = path.join(state.root, "clients");
    const alias = path.join(state.root, "alias");
    state.makeDirectory(folder);
    fs.symlinkSync(folder, alias);
    assert.throws(() => state.checkDirectory(alias), /owned by this user and private/i);
    const file = path.join(folder, "client.json");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    assert.throws(() => state.readText(file), /owned by this user and private/i);
  });
});
