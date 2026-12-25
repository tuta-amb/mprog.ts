import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileProject } from "../../src/api.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const spine = "export type Spine<T>=readonly [T,Spine<readonly [T]>];";
const counter =
  'import type {Quote} from "mprog.ts/meta"; export function seven():Quote<number>{return quote {7};}';
const trigger = 'import {seven} from "./value.tmacro" with {type:"macro"};seven();';

test("a recursive native application is observable without enumerating its infinite tuple", async () => {
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "value.tmacro": counter,
      "main.ts":
        trigger +
        spine +
        "export type API=Spine<number>; declare const v:API; const n:number=v[1][1][0][0][0];",
    },
  });
  assert.match(result.expanded["main.ts"], /Spine<number>/u);
  assert.doesNotMatch(result.js["main.js"], /seven\(/u);
});

test("a branching recursive substitution may use an actual imported tuple constructor", async () => {
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "value.tmacro": counter,
      "pair.ts": "export type Pair<T>=readonly [T,T];",
      "main.ts":
        trigger +
        `import type {Pair as Two} from "./pair.ts";
      export type Fork<T>=readonly [T,Fork<Two<T>>];
      declare const value:Fork<7>; const n:7=value[1][1][0][0][1];`,
    },
  });
  assert.doesNotMatch(result.js["main.js"], /seven\(/u);
});

test("a tagged recursive union retains its real native arms", async () => {
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "value.tmacro": counter,
      "main.ts":
        trigger +
        `export type List<T>=false|readonly [T,List<readonly [T]>];
      export type Public=List<number>; declare const value:Public;
      if(value && value[1]) { const n:number=value[1][0][0]; }`,
    },
  });
  assert.match(result.expanded["main.ts"], /List<number>/u);
});

for (const retain of [false, true]) {
  test(`a ${retain ? "retained" : "discarded"} assignment preserves only its actual recursive alias argument`, async () => {
    const files = {
      "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
        export function step<T>(value:Quote<T>):Quote<number>{return quote {${retain ? "(~{value},0)" : "0"} };}`,
      "main.ts": `import {step} from "./ops.tmacro" with {type:"macro"};${spine}
        declare const versions:{a:Spine<1>;b:Spine<2>};
        let state:"a"|"b"="a";step(state="b");export const chosen=versions[state];`,
    };
    const run = () => compileProject({ entry: "main.ts", files });
    if (retain) {
      assert.match((await run()).expanded["main.ts"], /versions\[state\]/u);
    } else {
      await assert.rejects(
        run,
        /main\.ts:\d+:\d+:.*(?:published declaration type|exported inferred type|native)/iu,
      );
    }
  });
}

test("recursive publication still checks the actual boxed scalar and keeps its last good output", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./authortypes"] }),
  );
  const where = [
    ["authortypes", "author"],
    ["node_modules/@types", "consumer"],
  ] as const;
  for (const [dir, edition] of where) {
    f.write(`${dir}/edition/index.d.ts`, `interface String {readonly other:"${edition}";}`);
  }
  f.write("src/value.tmacro", counter);
  const box = "type Box<T>=readonly [T];";
  const finite = `${"Box<".repeat(7)}boolean${">".repeat(7)}`;
  f.write("src/app.ts", trigger + box + `export type Stable=${finite};`);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const previous = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  for (const [dir, edition] of where) {
    f.write(`${dir}/edition/index.d.ts`, `interface Number {readonly edition:"${edition}";}`);
  }
  const body =
    spine + 'export type API=Spine<number>;const native:API[1][0][0]["edition"]="author";';
  f.write("src/app.ts", body);
  ok(f.native("--outDir", f.path("stock")));
  const probe = f.write(
    "probe.mts",
    'import type {API} from "./stock/app.js";const native:API[1][0][0]["edition"]="consumer";',
  );
  const consumer = f.write("probe.json", {
    compilerOptions: {
      strict: true,
      lib: ["es2022"],
      module: "nodenext",
      noEmit: true,
      types: ["edition"],
    },
    files: [probe],
  });
  const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
  ok(f.node(tsc, "-p", consumer));
  f.write("src/app.ts", trigger + body);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner.*Number/u);
  assert.deepEqual(tree(f.path("out")), previous);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("a dependent fresh tuple cycle that has no closed observation gets a source diagnostic", async () => {
  const files = {
    "value.tmacro": counter,
    "main.ts":
      trigger +
      "type Pair<T>=readonly [T,T]; export type Growing<T>=readonly [T extends string?1:2,Growing<Pair<T>>];export type Public=Growing<number>;",
  };
  await assert.rejects(
    () => compileProject({ entry: "main.ts", files }),
    /main\.ts:\d+:\d+: Cannot certify the recursively expanding native type 'Growing'/u,
  );
});

test("deep finite alias arguments remain ordinary checked application types", async () => {
  const depth = 18;
  const nested = `${"Box<".repeat(depth)}7${">".repeat(depth)}`;
  const selection = `value${"[0]".repeat(depth)}`;
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "value.tmacro": counter,
      "main.ts":
        trigger +
        `type Box<T>=readonly[T];export type Public=${nested};declare const value:Public;const n:7=${selection};`,
    },
  });
  assert.match(result.expanded["main.ts"], /type Public=Box<Box</u);
  assert.doesNotMatch(result.js["main.js"], /seven\(/u);
});

test("a finite public tuple can share its nested native target without overflowing", async () => {
  const depth = 15;
  const layers = Array.from(
    { length: depth },
    (_, i) => `type L${i + 1}=Pair<L${i},L${i}>;const n${i + 1}:L${i + 1}=[n${i},n${i}];`,
  ).join("");
  const { js } = await compileProject({
    entry: "main.ts",
    files: {
      "value.tmacro": counter,
      "main.ts":
        'import {seven} from "./value.tmacro" with {type:"macro"};' +
        "type Pair<A,B>=readonly[A,B];type L0=7;const n0:L0=7;" +
        layers +
        `export type Public=L${depth};const value:Public=n${depth};const n:7=value${"[0]".repeat(depth)};export const answer=n+seven();`,
    },
  });
  const app = await import(`data:text/javascript,${encodeURIComponent(js["main.js"])}`);
  assert.equal(app.answer, 14);
});
