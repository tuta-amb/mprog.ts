import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Reuse the existing genuine tarball install. No source paths or symlinks to
 * the compiler are available to the consumer or to its spawned worker. */
export async function checkInstalledWorker(t, { consumer, installed, work, npm, node }) {
  const bin = JSON.parse(await readFile(join(installed, "package.json"), "utf8")).bin.mprog;
  await t.test("public signal and timeout need no DOM or Node ambient types", async () => {
    const dir = join(consumer, "worker types");
    await mkdir(dir);
    await writeFile(
      join(dir, "types.ts"),
      `
      import type {CompilerOptions} from "mprog.ts";
      declare const signal: {
        readonly aborted: boolean;
        addEventListener(type:"abort", listener:()=>void):void;
        removeEventListener(type:"abort", listener:()=>void):void;
      };
      export const options: CompilerOptions = {entry:"app.ts", files:{}, timeoutMs:5000, signal};
    `,
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "ES2022",
          module: "NodeNext",
          lib: ["ES2022"],
          types: [],
          skipLibCheck: false,
        },
        files: ["types.ts"],
      }),
    );
    node([join(consumer, "node_modules/typescript/bin/tsc"), "-p", "."], dir);
  });
  await t.test(
    "installed CLI and API worker preserve native ESM conditions, never launcher eval",
    async () => {
      const dir = join(consumer, "worker project");
      await mkdir(dir);
      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            types: [],
            outDir: "dist",
          },
          contentMappers: [{ package: "mprog.ts", extensions: [".tmacro"] }],
          include: ["app.ts", "observe.tmacro"],
        }),
      );
      const helper = join(work, "condition helper");
      await mkdir(helper);
      await writeFile(
        join(helper, "package.json"),
        JSON.stringify({
          name: "worker-condition-probe",
          version: "1.0.0",
          type: "module",
          exports: {
            ".": {
              import: { development: "./dev.js", default: "./normal.js" },
              require: "./wrong.js",
            },
            "./second": {
              import: { "qa=west": "./qa.js", default: "./normal.js" },
              require: "./wrong.js",
            },
          },
        }),
      );
      for (const [file, value] of [
        ["dev", "development"],
        ["normal", "default"],
        ["qa", "qa-west"],
        ["wrong", "wrong-loader"],
      ]) {
        await writeFile(join(helper, file + ".js"), `export default ${JSON.stringify(value)};`);
      }
      const [packed] = JSON.parse(
        npm(["pack", "--ignore-scripts", "--json", "--pack-destination", work], helper),
      );
      npm(
        [
          "install",
          "--offline",
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          join(work, packed.filename),
        ],
        consumer,
      );
      const select = join(dir, "select.mjs");
      const initialized = join(dir, "initializer-ran");
      // The macro's synchronous host adapter loads *this* ESM file. Its static
      // imports resolve the helper under the import branch, not a require guess.
      await writeFile(
        select,
        `
      import first from "worker-condition-probe";
      import second from "worker-condition-probe/second";
      export const value = first + "/" + second;`,
      );
      await writeFile(
        join(dir, "observe.tmacro"),
        `
      import type {Quote} from "mprog.ts/meta";
      declare const process: {pid:number, getBuiltinModule(n:"node:module"):{
        createRequire(path:string):(module:string)=>{value:string}
      }; getBuiltinModule(n:"node:fs"):{writeFileSync(path:string,data:string):void}};
      process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(initialized)},"started");
      export function selected():Quote<string> {
        const value=process.getBuiltinModule("node:module").createRequire(${JSON.stringify(select)})("./select.mjs").value;
        return quote {~{value}};
      }
      export function hostPid():Quote<number> {return quote {~{process.pid}};}`,
      );
      await writeFile(
        join(dir, "app.ts"),
        `
      import {selected,hostPid} from "./observe.tmacro" with {type:"macro"};
      export default [selected(),hostPid()] as const;`,
      );

      const workerPids = [];
      function launch(args, nodeOptions) {
        const p = spawnSync(process.execPath, args, {
          cwd: dir,
          // An absent value is omitted by spawn. An explicitly empty
          // NODE_OPTIONS would override conditions in a Node 24 config file.
          env: { ...process.env, NODE_OPTIONS: nodeOptions },
          encoding: "utf8",
          windowsHide: true,
          timeout: 30_000,
        });
        assert.ifError(p.error);
        return p;
      }
      function run(args, nodeOptions) {
        const p = launch(args, nodeOptions);
        assert.equal(p.status, 0, p.stderr);
        return p;
      }
      for (const [i, [args, value]] of [
        [[], "default/default"],
        [["--conditions", "development", "--conditions=qa=west"], "development/qa-west"],
      ].entries()) {
        const p = run([...args, join(installed, bin), "build", "app.ts"]);
        const emitted = await import(pathToFileURL(join(dir, "dist/app.js")).href + `?build=${i}`);
        assert.equal(emitted.default[0], value);
        workerPids.push([emitted.default[1], p.pid]);
      }
      // Node accepts conditions supplied by a config file. A supervisor that
      // doesn't support that launch mode must reject *before* initializing a
      // builder, not silently compile against a different default export.
      const config = join(dir, "node-flags.json");
      await writeFile(config, JSON.stringify({ nodeOptions: { conditions: ["development"] } }));
      await rm(initialized);
      const oracle = run([
        "--experimental-config-file=" + config,
        "--input-type=module",
        "--eval",
        'import {value} from "./select.mjs"; process.stdout.write(value)',
      ]);
      assert.equal(
        oracle.stdout,
        "development/default",
        "the native ESM control must actually select development",
      );
      const configured = launch([
        "--experimental-config-file=" + config,
        join(installed, bin),
        "build",
        "app.ts",
      ]);
      if (configured.status === 0) {
        const emitted = await import(
          pathToFileURL(join(dir, "dist/app.js")).href + "?build=config"
        );
        assert.equal(emitted.default[0], "development/default");
        workerPids.push([emitted.default[1], configured.pid]);
      } else {
        assert.ok(configured.status !== null);
        assert.match(
          configured.stderr,
          /unsupported|not supported|cannot (?:preserve|forward|represent)/iu,
        );
        assert.match(configured.stderr, /config|condition/iu);
        assert.equal(existsSync(initialized), false);
      }
      const p = run(
        [
          "-C",
          "qa=west",
          "--input-type=module",
          "--eval",
          `
      if (process.send) throw Error("launcher eval replayed in worker");
      const {compileProject}=await import("mprog.ts");
      const {readFileSync}=await import("node:fs");
      const files=Object.fromEntries(["app.ts","observe.tmacro"].map(k=>[k,readFileSync(k,"utf8")]));
      const {js}=await compileProject({entry:"app.ts",files});
      const app=await import("data:text/javascript,"+encodeURIComponent(js["app.js"]));
      process.stdout.write(JSON.stringify(app.default));`,
        ],
        "--conditions=development",
      );
      const [value, worker] = JSON.parse(p.stdout);
      assert.equal(value, "development/qa-west");
      workerPids.push([worker, p.pid]);
      for (const [actual, supervisor] of workerPids) {
        assert.ok(Number.isSafeInteger(actual) && actual > 1);
        assert.notEqual(
          actual,
          supervisor,
          "installed macro unexpectedly ran in the launcher itself",
        );
      }
    },
  );
  await t.test(
    "installed expand leaves raw logs on stderr and application logging untouched",
    async () => {
      const dir = join(consumer, "worker streams");
      await mkdir(dir);
      await writeFile(
        join(dir, "app.ts"),
        'import {answer} from "./answer.tmacro" with {type:"macro"}; console.log("application",answer());',
      );
      const definition = join(dir, "answer.tmacro");
      const author =
        'import type {Quote} from "mprog.ts/meta"; export function answer():Quote<number>{return quote {42};}';
      const logging =
        'declare const process:{getBuiltinModule(name:"node:fs"):{writeSync(fd:number,text:string):void}}; const fs=process.getBuiltinModule("node:fs"); fs.writeSync(1,"raw stdout\\n"); fs.writeSync(2,"raw stderr\\n");';
      function command(verb) {
        const p = spawnSync(process.execPath, [join(installed, bin), verb, "app.ts"], {
          cwd: dir,
          encoding: "utf8",
          timeout: 30_000,
          windowsHide: true,
        });
        assert.ifError(p.error);
        return p;
      }
      await writeFile(definition, author);
      const quiet = command("expand");
      assert.equal(quiet.status, 0, quiet.stderr);
      await writeFile(definition, author + logging);
      const loud = command("expand");
      assert.equal(loud.status, 0, loud.stderr);
      assert.equal(loud.stdout, quiet.stdout);
      assert.match(loud.stderr, /raw stdout\r?\nraw stderr/u);
      const build = command("build");
      assert.equal(build.status, 0, build.stderr);
      assert.equal(build.stdout.trim(), "raw stdout");
      assert.equal(node(["dist/app.js"], dir).trim(), "application 42");
      await writeFile(definition, author + logging + 'throw Error("late packed failure");');
      const failed = command("expand");
      assert.equal(failed.status, 1, failed.stderr);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /raw stdout/u);
      assert.match(failed.stderr, /late packed failure/u);
    },
  );
}
