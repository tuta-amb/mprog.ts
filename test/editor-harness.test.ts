import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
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
    const proc = spawn(process.execPath, ["-e", wrapper, peer, "0"], {
      cwd: root,
      stdio: "pipe",
      windowsHide: true,
    });
    let observedClose = false;
    proc.once("close", () => {
      observedClose = true;
    });
    const editor = await openEditor(root, () => proc);
    await editor.close();
    assert.ok(observedClose, "must wait for the wrapper’s actual Node close event");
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

test("slow successful shutdown acknowledgement is not mistaken for a stuck pipe", {
  timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "mprog editor late reply "));
  try {
    const editor = await openEditor(root, () =>
      spawn(process.execPath, [peer, "late-ack"], { cwd: root, stdio: "pipe", windowsHide: true }),
    );
    await editor.close();
    assert.equal(await readFile(join(root, "teardown"), "utf8"), "exit + EOF");
  } finally {
    await removeEditorFixture(root);
  }
});

for (const [mode, limit, stage, prior] of [
  ["late-ack", "acknowledgementMs", "shutdown acknowledgement", "shutdown requested"],
  ["linger-after-exit", "exitMs", "language-server process exit", "exit sent"],
] as const) {
  test(`a stalled ${stage} reports the last milestone and reaps the server`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "mprog editor stall "));
    t.after(() => removeEditorFixture(root));
    const proc = spawn(process.execPath, [peer, mode], {
      cwd: root,
      stdio: "pipe",
      windowsHide: true,
    });
    const editor = await openEditor(root, () => proc, { [limit]: 150 });
    await assert.rejects(editor.close(), (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`waiting for ${stage} (pid ${proc.pid};`), error.message);
      assert.ok(error.message.includes(prior), error.message);
      return true;
    });
    assert.ok(proc.exitCode !== null || proc.signalCode !== null);
  });
}

for (const mustTimeOut of [false, true]) {
  const expected = mustTimeOut ? "reports the pipe-drain deadline" : "waits for the event";
  test(`withheld close notification after process exit: the client ${expected}`, {
    timeout: 15_000,
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "mprog editor deferred close "));
    t.after(() => removeEditorFixture(root));
    const proc = spawn(process.execPath, [peer, "0"], {
      cwd: root,
      stdio: "pipe",
      windowsHide: true,
    });
    const editor = await openEditor(root, () => proc, mustTimeOut ? { pipeDrainMs: 150 } : {});

    // Fault injection at the Node event boundary, not an assertion about OS
    // handle inheritance. The genuine peer exits and all physical stdio closes.
    // Hold *only* delivery of its real close event (and its original arguments)
    // to observers. Listening for exit instead of close must fail this control.
    const emit = proc.emit.bind(proc);
    const actualClose = new Promise<() => void>((observed) => {
      t.mock.method(proc, "emit", (event: string | symbol, ...args: unknown[]) => {
        if (event === "close") {
          observed(() => emit(event, ...args));
          return true;
        }
        return emit(event, ...args);
      });
    });
    let settled = false;
    const closing = editor
      .close()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    const release = await actualClose;
    try {
      assert.equal(proc.exitCode, 0, "the actual peer has already exited cleanly");
      await nextTurn(); // Allow any promise reactions to process exit to finish.
      assert.equal(settled, false, "exit alone must never complete editor teardown");
      if (mustTimeOut) {
        await delay(350); // Outlast the 150 ms drain deadline while delivery stays gated.
      }
    } finally {
      release();
    }
    const outcome = await closing;
    assert.equal(await readFile(join(root, "teardown"), "utf8"), "exit + EOF");
    if (mustTimeOut) {
      assert.ok(outcome instanceof Error);
      assert.match(outcome.message, /waiting for inherited language-server stdio to close/);
      assert.match(outcome.message, /process exited \(0\)/);
    } else {
      assert.equal(outcome, undefined);
    }
  });
}
