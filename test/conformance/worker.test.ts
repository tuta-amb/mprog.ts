import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileProject } from "../../src/api.ts";
import { buildFixture } from "../support/build-fixture.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const api = new URL("../../src/api.ts", import.meta.url).href;
const probe = fileURLToPath(new URL("../support/worker-probe.mjs", import.meta.url));
const meta = 'import type {Quote} from "mprog.ts/meta";';
const app = 'import {outer} from "./op.tmacro" with {type:"macro"}; export default outer();';
const project = (macro: string) => ({
  entry: "main.ts",
  files: { "main.ts": app, "op.tmacro": macro },
});

function fixtureModule(methods: string, body: string) {
  return `${meta}
    declare const process: {getBuiltinModule(n: "node:module"): {
      createRequire(path: string): (name: string) => {${methods}}
    }};
    const probe = process.getBuiltinModule("node:module").createRequire(${JSON.stringify(probe)})(${JSON.stringify(probe)});
    ${body}`;
}

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mprog worker "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  return dir;
}

test("expand reserves stdout for source, even when trusted code writes directly to fd 1", (t) => {
  const quiet = buildFixture(
    t,
    project(`${meta}
    export function outer(): Quote<number> { return quote {42}; }`).files,
  );
  const loud = buildFixture(
    t,
    project(
      fixtureModule(
        "logFromBuilder(s:string):void",
        `
    probe.logFromBuilder("init");
    export function outer(): Quote<number> { probe.logFromBuilder("call"); return quote {42}; }`,
      ),
    ).files,
  );
  const baseline = quiet.expand();
  const noisy = loud.expand();
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.equal(noisy.status, 0, noisy.stderr);
  assert.equal(
    noisy.stdout,
    baseline.stdout,
    "redirected expand output must be valid, unchanged source",
  );
  const lines = noisy.stderr.split(/\r?\n/u);
  for (const stage of ["init", "call"]) {
    for (const stream of ["console", "fd1", "fd2"]) {
      assert.equal(lines.filter((line) => line === `${stage}: ${stream}`).length, 1);
    }
  }
});

test("a failed expand keeps diagnostics and builder logs but emits no source bytes", (t) => {
  const run = buildFixture(
    t,
    project(
      fixtureModule(
        "logFromBuilder(s:string):void",
        `
    export function outer(): Quote<number> { probe.logFromBuilder("call"); throw Error("intentional builder failure"); }`,
      ),
    ).files,
  ).expand();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /intentional builder failure/u);
  assert.match(run.stderr, /main\.ts/u);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /call: fd1/u);
});

test("a pre-aborted public build never initializes the macro module", async (t) => {
  const file = join(directory(t), "initialized");
  const signal = AbortSignal.abort();
  const options = {
    ...project(
      fixtureModule(
        "mark(path:string):void",
        `
    probe.mark(${JSON.stringify(file)});
    export function outer(): Quote<number> { return quote {42}; }`,
      ),
    ),
    signal,
  };
  await assert.rejects(compileProject(options), /abort|cancel/iu);
  assert.equal(existsSync(file), false);
});

test("invalid API wall deadlines fail before evaluating a builder", async (t) => {
  const marker = join(directory(t), "initialized");
  const input = project(
    fixtureModule(
      "mark(path:string):void",
      `
    probe.mark(${JSON.stringify(marker)});
    export function outer(): Quote<number> {return quote {42};}
  `,
    ),
  );
  for (const timeoutMs of [0, -1, 0.5, Number.NaN, Infinity, 2 ** 31]) {
    const options = { ...input, timeoutMs };
    await assert.rejects(async () => compileProject(options), /timeout|deadline/iu);
  }
  assert.equal(existsSync(marker), false);
});

test("normal synchronous builder composition returns a fragment, not a promise", async () => {
  const result = await compileProject(
    project(`${meta}
    export function inner(n:number): Quote<number> { return quote { ~{n} }; }
    export function outer(): Quote<number> {
      const fragment = inner(21);
      return quote { ~{fragment} * 2 };
    }`),
  );
  const evaluated = await import(
    `data:text/javascript,${encodeURIComponent(result.js["main.js"])}`
  );
  assert.equal(evaluated.default, 42);
});

test("a worker-originated public CLI or API build is rejected without initializing the nested project", async (t) => {
  const dir = directory(t);
  const marker = join(dir, "nested-initializer");
  writeFileSync(
    join(dir, "nested.ts"),
    'import {inner} from "./nested.tmacro" with {type:"macro"}; export default inner();',
  );
  writeFileSync(
    join(dir, "nested.tmacro"),
    fixtureModule(
      "mark(path:string):void",
      `
    probe.mark(${JSON.stringify(marker)}); export function inner(): Quote<number> {return quote {1};}`,
    ),
  );
  await compileProject(
    project(
      fixtureModule(
        "tryNested(dir:string, cli:string, api:string):void",
        `
    export function outer(): Quote<number> {
      probe.tryNested(${JSON.stringify(dir)}, ${JSON.stringify(cli)}, ${JSON.stringify(api)});
      return quote {42};
    }`,
      ),
    ),
  );
  const outcomes: { code: number | null; stderr: string }[] = JSON.parse(
    readFileSync(join(dir, "nested-results"), "utf8"),
  );
  assert.equal(outcomes.length, 2);
  for (const run of outcomes) {
    assert.ok(
      run.code !== null && run.code !== 0,
      "both public entry points must reject during an outer build",
    );
    assert.match(
      run.stderr,
      /(?:nested|recursive|reentrant)[\s_-]+(?:explicit[\s_-]+)?(?:build|compil)|(?:inside|within|already)[^\n]*\bworker\b/iu,
    );
  }
  assert.equal(existsSync(marker), false, "reject before evaluating nested project code");
});

function blockingModule(dir: string) {
  const at = JSON.stringify(dir);
  return fixtureModule(
    "enterOuter(dir:string):void; occupyWorker(dir:string):never",
    `
    export function inner(): Quote<number> { return probe.occupyWorker(${at}); }
    export function outer(): Quote<number> { probe.enterOuter(${at}); return inner(); }`,
  );
}

async function until(ready: () => boolean, ms: number, description: string) {
  const deadline = performance.now() + ms;
  while (!ready()) {
    assert.ok(performance.now() < deadline, `test watchdog: ${description}`);
    await delay(20);
  }
}

async function bounded<T>(work: Promise<T>, ms: number, description: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_ok, reject) => {
        timer = setTimeout(() => reject(new Error(`test watchdog: ${description}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function stopped(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  try {
    process.kill(pid, 0); // Existence check only, never signal a PID read from disk.
    // On a minimal Linux runner PID 1 may reap adopted zombies asynchronously.
    // A zombie is no longer executing or holding file descriptors.
    return process.platform === "linux" && /\) Z /u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "ENOENT") {
      return true;
    }
    throw error;
  }
}

async function stoppedFixtureProcesses(dir: string) {
  for (const name of ["worker", "helper"]) {
    const file = join(dir, name);
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8"));
      await until(() => stopped(pid), 6000, `owned ${name} ${pid} is still alive`);
    }
  }
}

test("abort stops active synchronous nested work and its child, without cancelling an independent build", {
  timeout: 60_000,
}, async (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "supervisor"), String(process.pid));
  const controller = new AbortController();
  const options = { ...project(blockingModule(dir)), signal: controller.signal };
  let early: string | undefined;
  const ended = compileProject(options).then(
    () => {
      early = "build unexpectedly succeeded";
      return early;
    },
    (error: unknown) => {
      early = error instanceof Error ? error.message : String(error);
      return early;
    },
  );
  try {
    await until(
      () => {
        if (early !== undefined) {
          throw new Error(`build ended before the outer builder entered: ${early}`);
        }
        return existsSync(join(dir, "worker"));
      },
      25_000,
      "waiting for a real outer invocation",
    );
    // Delay *this supervisor's* event loop until the inner builder gets far
    // enough to start a child. It must not need an acknowledgement for a
    // synchronous nested call. Its innermost progress may still be in flight.
    writeFileSync(join(dir, "continue"), "");
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const end = performance.now() + 6000;
    while (!existsSync(join(dir, "helper-ready"))) {
      assert.ok(performance.now() < end, "inner call waited for the blocked supervisor");
      Atomics.wait(gate, 0, 0, 20);
    }
    const good = compileProject(
      project(`${meta}
      export function outer(): Quote<number> {return quote {42};}`),
    );
    controller.abort();
    const [reason, other] = await bounded(Promise.all([ended, good]), 18_000, "abort/other build");
    assert.match(reason, /abort|cancel/iu);
    assert.match(
      reason,
      /main\.ts/u,
      "use the last observed enclosing caller, not a guessed innermost frame",
    );
    assert.doesNotMatch(reason, /watchdog/u);
    assert.match(other.js["main.js"], /\b42\b/u);
    await stoppedFixtureProcesses(dir);
  } finally {
    // A baseline without a separate worker already refused the blocking
    // fixture. A faulty worker can unwind without leaving live test processes.
    writeFileSync(join(dir, "rescue"), "");
    controller.abort();
    await bounded(ended, 10_000, "release the controlled builder");
    await stoppedFixtureProcesses(dir);
  }
});

test("native abort cannot be suppressed by an earlier observer while a real builder is busy", {
  timeout: 30_000,
}, async (t) => {
  const dir = directory(t);
  const entered = join(dir, "entered");
  const escaped = join(dir, "escaped");
  const controller = new AbortController();
  let observations = 0;
  function observer(event: Event) {
    observations++;
    event.stopImmediatePropagation();
  }
  controller.signal.addEventListener("abort", observer);
  const outcome = compileProject({
    ...project(
      fixtureModule(
        "mark(path:string):void",
        `
    export function outer(): Quote<number> {
      probe.mark(${JSON.stringify(entered)});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3000);
      probe.mark(${JSON.stringify(escaped)});
      return quote {42};
    }`,
      ),
    ),
    signal: controller.signal,
    timeoutMs: 20_000,
  }).then(
    () => "unexpected success",
    (err: unknown) => String(err),
  );
  try {
    await until(() => existsSync(entered), 15_000, "worker never entered the finite busy builder");
    controller.abort();
    assert.match(await bounded(outcome, 8000, "abort a busy worker"), /abort|cancel/iu);
    assert.equal(
      existsSync(escaped),
      false,
      "not enough to reject after the busy builder finishes",
    );
    assert.equal(observations, 1);
    assert.deepEqual(
      getEventListeners(controller.signal, "abort"),
      [observer],
      "remove only the build's own subscription",
    );
  } finally {
    controller.abort();
    await outcome;
    controller.signal.removeEventListener("abort", observer);
  }
});

test("a structural signal's final aborted state vetoes an otherwise complete result", async () => {
  const external = () => {};
  const listeners = new Set([external]);
  const signal = {
    aborted: false,
    addEventListener(_type: "abort", listener: () => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: "abort", listener: () => void) {
      listeners.delete(listener);
    },
  };
  const result = compileProject({
    entry: "app.ts",
    files: { "app.ts": "export default 42;" },
    signal,
  });
  assert.equal(listeners.size, 2);
  // A structural adapter can observe cancellation before delivering its event.
  signal.aborted = true;
  await assert.rejects(result, /abort|cancel/iu);
  assert.deepEqual([...listeners], [external]);
});

test("a real CLI wall deadline preserves the last good build and unrelated files", {
  timeout: 60_000,
}, async (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "main.ts"), app);
  const definition = join(dir, "op.tmacro");
  writeFileSync(definition, `${meta} export function outer(): Quote<number> {return quote {42};}`);
  const opts = { cwd: dir, encoding: "utf8" as const, timeout: 25_000, windowsHide: true };
  const start = performance.now();
  const good = spawnSync(process.execPath, [cli, "build", "main.ts", "--root", "."], opts);
  // Account for a cold native compiler on slower hosted runners. Success below
  // requires proof that the actual initializer reached its blocking child.
  const timeoutMs = Math.min(22_000, Math.max(8000, Math.ceil((performance.now() - start) * 3)));
  assert.ifError(good.error);
  assert.equal(good.status, 0, good.stderr);
  const out = join(dir, "dist");
  const before = readFileSync(join(out, "main.js"));
  writeFileSync(join(out, "user.txt"), "keep");
  writeFileSync(
    definition,
    fixtureModule(
      "enterOuter(dir:string):void; occupyWorker(dir:string):void",
      `
    probe.enterOuter(${JSON.stringify(dir)});
    probe.occupyWorker(${JSON.stringify(dir)});
    export function outer(): Quote<number> {return quote {42};}
  `,
    ),
  );
  writeFileSync(join(dir, "continue"), "");
  const job = spawn(
    process.execPath,
    [cli, "build", "main.ts", "--root", ".", "--timeout-ms", String(timeoutMs)],
    {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const closed = once(job, "close");
  let stderr = "";
  let stdout = "";
  job.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  job.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  assert.ok(job.pid);
  writeFileSync(join(dir, "supervisor"), String(job.pid));
  try {
    const [status] = await bounded(closed, timeoutMs + 10_000, "CLI wall deadline");
    assert.equal(status, 1, stderr); // A build failure, not unknown option/usage.
    assert.match(stderr, /timed?\s*out|timeout|deadline/iu);
    assert.doesNotMatch(stderr, /unknown option|test watchdog/iu);
    assert.ok(
      existsSync(join(dir, "helper-ready")),
      "deadline must stop the actual initializer, not merely a slow worker startup",
    );
    assert.match(stderr, /main\.ts:\d+:\d+/u);
    assert.equal(stdout, "");
    assert.deepEqual(readFileSync(join(out, "main.js")), before);
    assert.equal(readFileSync(join(out, "user.txt"), "utf8"), "keep");
    assert.deepEqual(readdirSync(out).sort(), ["main.js", "user.txt"]);
    await stoppedFixtureProcesses(dir);
  } finally {
    writeFileSync(join(dir, "rescue"), "");
    try {
      await bounded(closed, 6000, "CLI fixture cleanup");
    } catch {
      job.kill("SIGKILL"); // Only the direct CLI we spawned, after releasing its fixture.
      await bounded(closed, 6000, "direct CLI close");
    } finally {
      await stoppedFixtureProcesses(dir);
    }
  }
});
