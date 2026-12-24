import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
const header = `
  import {seven} from "./value.tmacro" with {type:"macro"};
  export const answer=seven();
  declare global {var myProjectCounter:13;}
`;
const aliases = "type World=(typeof globalThis); type Env=World;";
const exact = `
  type Equal<A,B>=(<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2)?true:false;
  type Assert<T extends true>=T;
`;
function fixture(t: TestContext, differentNames = false) {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./authortypes"] }),
  );
  for (const [dir, edition] of [
    ["authortypes", "author"],
    ["node_modules/@types", "consumer"],
  ]) {
    f.write(
      `${dir}/edition/index.d.ts`,
      `declare var unselectedFarAway:"${edition}";${differentNames ? `declare var ${edition}Only:1;` : ""}`,
    );
  }
  f.write(
    "src/value.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote {7};}',
  );
  return f;
}
function detached(f: DiskProject, output: string, check: string) {
  const file = f.write(
    "detached.mts",
    `import type * as P from "./${output}/app.js";\n${exact}\n${check}`,
  );
  const cfg = f.write("detached.json", {
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      types: ["edition"],
      lib: ["es2022"],
    },
    files: [file],
  });
  ok(f.node(tsc, "-p", cfg));
}
test("a private alias chain does not widen an indexed lookup or keyof to the entire global value surface", (t) => {
  const f = fixture(t);
  const expected = "type Check=Assert<Equal<P.API,13>>;";
  f.write("src/app.ts", `${header}export type API=(typeof globalThis)["myProjectCounter"];`);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", expected);

  f.write(
    "src/app.ts",
    `${header}${aliases} type Unused=typeof globalThis;
    export type API=Env["myProjectCounter"]; export type Keys=keyof Env;
    ${exact}type Check=Assert<Equal<API,13>>;type Key=Assert<"unselectedFarAway" extends Keys?true:false>;`,
  );
  ok(f.native("--outDir", f.path("stock")));
  const check = `${expected}type Key=Assert<"unselectedFarAway" extends P.Keys?true:false>;
    // @ts-expect-error: the helper did not become an export
    type Hidden=P.Env;`;
  detached(f, "stock", check);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", check);
  ok(
    f.node(
      f.write(
        "run.mjs",
        'import {answer} from "./out/app.js";if(answer!==7)throw Error(String(answer));',
      ),
    ),
  );
});

test("a shadowed globalThis in a private alias keeps its ordinary native binding", (t) => {
  const f = fixture(t, true);
  f.write(
    "src/app.ts",
    `${header}declare const globalThis:{readonly myProjectCounter:13};${aliases}
    export type API=Env["myProjectCounter"];export type Keys=keyof Env;`,
  );
  const check =
    'type Count=Assert<Equal<P.API,13>>;type Keys=Assert<Equal<P.Keys,"myProjectCounter">>;';
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", check);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", check);
});

test("private aliases retain genuine changes to an observable ambient supplier", async (t) => {
  const f = fixture(t);
  f.write("src/app.ts", header);
  ok(f.mprog("build", "-p", f.cfg));
  const output = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  for (const [reason, expose, path, author = "Public"] of [
    ["an exported alias", "export type Public=Env;", '["unselectedFarAway"]'],
    ["an export list", "export type {Env as Public};", '["unselectedFarAway"]', "Env"],
    [
      "an ordinary public property",
      "export interface Public {world:Env;}",
      '["world"]["unselectedFarAway"]',
    ],
    [
      "a private value's return type",
      "declare function scope():Env;export type Public=ReturnType<typeof scope>;",
      '["unselectedFarAway"]',
    ],
    ["the unstable selected member", 'export type Public=Env["unselectedFarAway"];', ""],
  ] as const) {
    await t.test(reason, () => {
      f.write(
        "src/app.ts",
        `${header}${aliases}${expose}${exact}type Check=Assert<Equal<${author}${path},"author">>;`,
      );
      ok(f.native("--outDir", f.path("stock")));
      detached(f, "stock", `type Check=Assert<Equal<P.Public${path},"consumer">>;`);
      rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
      assert.deepEqual(tree(f.path("out")), output);
      assert.deepEqual(tree(f.path(".mprog")), receipt);
    });
  }
});
test("keyof through a private alias still exposes a genuine change of global keys", (t) => {
  const f = fixture(t, true);
  f.write(
    "src/app.ts",
    `${header}${aliases}export type Keys=keyof Env;
    ${exact}type Before=Assert<"authorOnly" extends Keys?true:false>;type BeforeOther=Assert<"consumerOnly" extends Keys?false:true>;`,
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(
    f,
    "stock",
    'type After=Assert<"consumerOnly" extends P.Keys?true:false>;type AfterOther=Assert<"authorOnly" extends P.Keys?false:true>;',
  );
  rejected(
    f.mprog("build", "-p", f.cfg),
    /standalone declaration proof.*globalThis owner.*value names/u,
  );
});
