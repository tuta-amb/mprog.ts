import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openEditor, removeEditorFixture } from "./support/editor-client.ts";

const peer = fileURLToPath(new URL("./support/closing-editor.ts", import.meta.url));

test("editor teardown flushes exit, sends EOF and waits for the process behind a stdio-inheriting wrapper", {
  timeout: 12000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "mprog editor lifecycle "));
  try {
    // TypeScript's Windows launcher waits for the native child with inherited
    // stdio. Exercise that topology on every platform, not just on Windows CI.
    const wrapper =
      'require("node:child_process").execFileSync(process.execPath, process.argv.slice(1), {stdio:"inherit"}); require("node:fs").writeFileSync("wrapper-done","reaped");';
    const editor = await openEditor(root, () =>
      spawn(process.execPath, ["-e", wrapper, peer, "0"], {
        cwd: root,
        stdio: "pipe",
        windowsHide: true,
      }),
    );
    await editor.close();
    assert.equal(await readFile(join(root, "wrapper-done"), "utf8"), "reaped");
    assert.equal(await readFile(join(root, "teardown"), "utf8"), "exit + EOF");
  } finally {
    await removeEditorFixture(root);
  }
});

test("editor teardown reports a failed exit after reaping the child", {
  timeout: 12000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "mprog editor failure "));
  try {
    const editor = await openEditor(root, () =>
      spawn(process.execPath, [peer, "1"], { cwd: root, stdio: "pipe", windowsHide: true }),
    );
    await assert.rejects(editor.close(), /exited with 1: context canceled/);
    assert.equal(await readFile(join(root, "teardown"), "utf8"), "exit + EOF");
  } finally {
    await removeEditorFixture(root);
  }
});

test("a refused shutdown reaps the peer and its pipes before returning the protocol error", {
  timeout: 12000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "mprog editor refusal "));
  try {
    const proc = spawn(process.execPath, [peer, "refuse-shutdown"], {
      cwd: root,
      stdio: "pipe",
      windowsHide: true,
    });
    let closed = false;
    proc.once("close", () => {
      closed = true;
    });
    const editor = await openEditor(root, () => proc);
    await assert.rejects(editor.close(), /controlled shutdown refusal/);
    assert.ok(closed, "the process and inherited stdio must be closed, even on protocol failure");
  } finally {
    await removeEditorFixture(root);
  }
});
