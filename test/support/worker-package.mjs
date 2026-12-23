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
    async (cases) => {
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
            "./addons": { "node-addons": "./on.js", default: "./off.js" },
            "./sync": { "module-sync": "./on.js", default: "./off.cjs" },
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
        ["on", "on"],
        ["off", "off"],
      ]) {
        await writeFile(
          join(helper, file + ".js"),
          `export const value = ${JSON.stringify(value)}; export default value;`,
        );
      }
      // This real fallback remains require-able when require(esm) is disabled.
      await writeFile(join(helper, "off.cjs"), 'exports.value = "off";');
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
      import addons from "worker-condition-probe/addons";
      import {value as sync} from "worker-condition-probe/sync";
      export const value = [first, second, addons, sync].join("/");`,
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
      export function moduleCondition():Quote<string> {
        const value=process.getBuiltinModule("node:module").createRequire(${JSON.stringify(select)})("worker-condition-probe/sync").value;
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
      const oracle = join(dir, "native.mjs");
      const launcher = join(dir, "api.mjs");
      const apiSource = `
      if (process.send) throw Error("launcher eval replayed in worker");
      const {compileProject}=await import("mprog.ts");
      const {readFileSync}=await import("node:fs");
      const files=Object.fromEntries(["app.ts","observe.tmacro"].map(k=>[k,readFileSync(k,"utf8")]));
      const {js}=await compileProject({entry:"app.ts",files});
      const app=await import("data:text/javascript,"+encodeURIComponent(js["app.js"]));
      process.stdout.write(JSON.stringify(app.default));`;
      await writeFile(oracle, 'import {value} from "./select.mjs"; process.stdout.write(value);');
      await writeFile(launcher, apiSource);
      const cliArgs = [join(installed, bin), "build", "app.ts", "--root", "."];
      let buildId = 0;
      async function observation(job, cli) {
        if (!cli) {
          return JSON.parse(job.stdout);
        }
        return (await import(pathToFileURL(join(dir, "dist/app.js")).href + `?build=${++buildId}`))
          .default;
      }
      function check(job, [value, worker], expected) {
        assert.equal(value, expected);
        assert.ok(Number.isSafeInteger(worker) && worker > 1);
        assert.notEqual(worker, job.pid, "installed macro unexpectedly ran in the launcher itself");
      }
      // Compare exports actually loaded by an installed ESM package, not an
      // inferred option set. In particular CLI flags override inherited NODE_OPTIONS.
      for (const [label, args, env, cli, expected] of [
        ["default CLI", [], undefined, true, "default/default/on/on"],
        [
          "named CLI conditions",
          ["--conditions", "development", "--conditions=qa=west"],
          undefined,
          true,
          "development/qa-west/on/on",
        ],
        [
          "optional print before an API condition",
          ["-p", "--conditions=development", "-C", "qa=west"],
          undefined,
          false,
          "development/qa-west/on/on",
        ],
        ["CLI enables node-addons", ["--addons"], "--no-addons", true, "default/default/on/on"],
        ["API disables node-addons", ["--no-addons"], "--addons", false, "default/default/off/on"],
        [
          "API enables module-sync",
          ["--require-module"],
          "--no-require-module",
          false,
          "default/default/on/on",
        ],
        [
          "CLI enables module-sync via legacy alias",
          ["--experimental_require_module"],
          "--no-require-module",
          true,
          "default/default/on/on",
        ],
      ]) {
        await cases.test(label, async () => {
          const native = run([...args, oracle], env);
          assert.equal(native.stdout, expected);
          const job = run([...args, ...(cli ? cliArgs : [launcher])], env);
          check(job, await observation(job, cli), native.stdout);
        });
      }
      await cases.test("CLI disables module-sync and loads the installed fallback", async () => {
        const flags = ["--no-require-module"];
        const env = "--require-module";
        assert.equal(run([...flags, oracle], env).stdout, "default/default/on/off");
        await writeFile(
          join(dir, "sync.ts"),
          'import {moduleCondition,hostPid} from "./observe.tmacro" with {type:"macro"}; export default [moduleCondition(),hostPid()];',
        );
        const job = run([...flags, join(installed, bin), "build", "sync.ts", "--root", "."], env);
        const emitted = await import(pathToFileURL(join(dir, "dist/sync.js")).href);
        check(job, emitted.default, "off");
      });
      // Unsupported config forms fail *before* the project's initializer. An
      // optional print switch must never swallow the following config option.
      const config = join(dir, "node-flags.json");
      await writeFile(config, JSON.stringify({ nodeOptions: { conditions: ["development"] } }));
      for (const [label, args, cli] of [
        ["config from CLI", ["--experimental-config-file=" + config], true],
        ["optional print before API config", ["--print", "--config-file=" + config], false],
      ]) {
        await cases.test(label, async () => {
          await rm(initialized, { force: true });
          assert.equal(run([...args, oracle]).stdout, "development/default/on/on");
          const job = launch([...args, ...(cli ? cliArgs : [launcher])]);
          assert.notEqual(job.status, null);
          assert.notEqual(job.status, 0, "unsupported config silently accepted");
          assert.match(
            job.stderr,
            /unsupported|not supported|cannot (?:preserve|forward|represent)/iu,
          );
          assert.match(job.stderr, /config|condition/iu);
          assert.equal(existsSync(initialized), false, "reject before initializing the project");
        });
      }
      const evaluated = run(
        ["-C", "qa=west", "--input-type=module", "--eval", apiSource],
        "--conditions=development",
      );
      check(evaluated, JSON.parse(evaluated.stdout), "development/qa-west/on/on");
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
        const p = spawnSync(
          process.execPath,
          [join(installed, bin), verb, "app.ts", "--root", "."],
          {
            cwd: dir,
            encoding: "utf8",
            timeout: 30_000,
            windowsHide: true,
          },
        );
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
