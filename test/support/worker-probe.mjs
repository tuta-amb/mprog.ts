/** Trusted fixture code. Run only through a real macro, except the bounded
 * helper process. The production compiler knows nothing about these files. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function logFromBuilder(label) {
  console.log(`${label}: console`);
  writeSync(1, `${label}: fd1\n`);
  writeSync(2, `${label}: fd2\n`);
}

export function mark(file) {
  writeFileSync(file, "ran");
}

// Synchronous by design: no abort listener, timer or message on the builder's
// event loop can resume it. Only the test's independent rescue path may throw.
const gate = new Int32Array(new SharedArrayBuffer(4));
function waitWhile(dir, blocked) {
  const rescue = join(dir, "rescue");
  // This outermost fail-safe is longer than the test deadline. If the entire
  // test process disappears, its detached fixture cannot run indefinitely.
  const expires = Date.now() + 60_000;
  while (blocked()) {
    if (Date.now() >= expires || !existsSync(dir) || existsSync(rescue)) {
      throw new Error("test watchdog released a blocked builder");
    }
    Atomics.wait(gate, 0, 0, 20);
  }
}

export function enterOuter(dir) {
  const supervisor = Number(readFileSync(join(dir, "supervisor"), "utf8"));
  if (!supervisor || supervisor === process.pid) {
    throw new Error("builder ran on the supervisor; refusing to block the test runner");
  }
  writeFileSync(join(dir, "worker"), String(process.pid));
  waitWhile(dir, () => !existsSync(join(dir, "continue")));
}

export function occupyWorker(dir) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), dir], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (!child.pid) {
    throw new Error("could not start the controlled helper");
  }
  writeFileSync(join(dir, "helper"), String(child.pid));
  try {
    waitWhile(dir, () => true);
  } finally {
    // A correct cancellation terminates the worker and its child without ever
    // running this code. On a broken implementation the test can still unwind.
    child.kill();
  }
  throw new Error("unreachable builder return");
}

export function tryNested(dir, cli, api) {
  const options = { cwd: dir, encoding: "utf8", timeout: 15_000, windowsHide: true };
  // An ordinary helper process inherits the worker marker. Do not reach into
  // the compiler to fabricate it; the same code outside a build is allowed.
  const check = spawnSync(process.execPath, [cli, "check", "nested.ts", "--root", "."], options);
  const call = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { compileProject } from ${JSON.stringify(api)};
       import { readFileSync } from "node:fs";
       const files=Object.fromEntries(["nested.ts","nested.tmacro"].map(k=>[k,readFileSync(k,"utf8")]));
       try { await compileProject({entry:"nested.ts",files}); }
       catch(e) { process.stderr.write(e.message); process.exitCode=1; }`,
    ],
    options,
  );
  const outcomes = [check, call].map((run) => {
    if (run.error) {
      throw run.error;
    }
    return { code: run.status, stderr: run.stderr };
  });
  writeFileSync(join(dir, "nested-results"), JSON.stringify(outcomes));
}

if (import.meta.main) {
  const dir = process.argv[2];
  writeFileSync(join(dir, "helper-ready"), "started");
  // No timer-based success: the test must observe this process stop *before*
  // requesting rescue. A finite last resort also covers a dead test supervisor.
  const expires = Date.now() + 60_000;
  const tick = setInterval(() => {
    if (Date.now() >= expires || !existsSync(dir) || existsSync(join(dir, "rescue"))) {
      clearInterval(tick);
    }
  }, 40);
}
