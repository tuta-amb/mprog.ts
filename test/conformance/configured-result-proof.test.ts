import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openConfiguredProject } from "../../src/configured-native.ts";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  put,
  rejected,
  tree,
} from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const operations = (retain: boolean) =>
  `${meta} export function id<T>(x:Quote<T>):Quote<T>{return x;} export function drop<T>(x:Quote<T>):Quote<number>{return quote{${retain ? "(~{x},0)" : "0"}};}`;

const structuralView =
  "export function view<T extends object>(v:Quote<T>):Quote<T>{return quote{({...~{v}, implementationDetail:true})};}";

function checkDetached(f: DiskProject, dir: string, source: string) {
  const detached = join(f.elsewhere, "published");
  put(join(f.elsewhere, "package.json"), { type: "module" });
  for (const [name, bytes] of Object.entries(tree(f.path(dir)))) {
    if (name.endsWith(".d.ts")) {
      put(join(detached, name), bytes.toString());
    }
  }
  const consumer = put(join(f.elsewhere, "consumer.mts"), source);
  ok(
    f.node(
      fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json"))),
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--module",
      "nodenext",
      consumer,
    ),
  );
}

test("configured result publication proofs retain native ownership with inherited external map roots", (t) => {
  const f = diskProject(t);
  const options = config(["src/app.ts", "src/ops.tmacro"], {
    sourceMap: true,
    lib: ["es2022", "dom"],
  });
  const inherited = {
    compilerOptions: {
      sourceRoot: "https://example.invalid/source/",
      mapRoot: "https://example.invalid/maps/",
      sourceMap: true,
    },
  };
  const appConfig = { ...options, extends: "./base.json" };
  f.write("base.json", inherited);
  f.write("tsconfig.json", config(["src/app.ts", "src/ops.tmacro"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true));
  const source =
    'import {id} from "./ops.tmacro" with {type:"macro"};\nconst π={fn(n:number){return n+1;}}; export const value=id(π);\nconsole.log(value.fn(5));\n';
  f.write("src/app.ts", source);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/app.js"))).trim(), "6");
  f.write("tsconfig.json", appConfig);
  assert.match(ok(f.mprog("expand", f.path("src/app.ts"), "-p", f.cfg)), /const value/u);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const beforeReceipt = tree(f.path(".mprog"));
  assert.ok(before["app.js.map"]);
  assert.match(
    before["app.js"].toString(),
    /sourceMappingURL=https:\/\/example\.invalid\/maps\/app\.js\.map/u,
  );

  // A hosted mapRoot without a portable sourceRoot makes native TS point
  // at a private file: URL. Never publish those transformed bytes.
  f.write("base.json", {
    compilerOptions: { sourceMap: true, mapRoot: inherited.compilerOptions.mapRoot },
  });
  rejected(
    f.mprog("build", "-p", f.cfg),
    /source.?root|portab|absolute.*source|local.*(?:source|path|file)|file:/iu,
  );
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), beforeReceipt);
  f.write("base.json", inherited);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, noEmit: true },
  });
  ok(f.native("--noEmit"));
  using session = openConfiguredProject(f.cfg, []);
  using proof = session.open([], "authoring", true);
  const native = session.select(proof).program;
  const output = native.getDeclarationEmit([f.path("src/app.ts")]);
  assert.deepEqual(output.diagnostics, []);
  const encoded = [...output.outputFiles].find(([file]) => file.endsWith(".d.ts.map"));
  assert.ok(encoded, "native proof must emit its own declaration map");
  const [mapPath, { text }] = encoded;
  const map = JSON.parse(text);
  assert.equal(map.sourceRoot ?? "", "");
  assert.equal(map.sources.length, 1);
  assert.match(map.sources[0], /app\.ts$/u);
  const actual = native.getSourceFile(resolve(dirname(mapPath), map.sources[0]));
  assert.ok(actual, "proof sources must resolve locally in the selected native project");
  assert.equal(actual.path, native.getSourceFile(f.path("src/app.ts"))?.path);
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), beforeReceipt);
  assert.equal(readFileSync(f.path("src/app.ts"), "utf8"), source);
  assert.deepEqual(JSON.parse(readFileSync(f.path("base.json"), "utf8")), inherited);

  // Requesting JS maps does not request a JS product in declaration-only
  // mode. Retain previously published JS and JS maps, even when declaration
  // bytes change. A genuinely requested declaration map is composed below.
  f.write("src/app.ts", `${source}export const extra = 42 as const;\n`);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, emitDeclarationOnly: true },
  });
  ok(f.native("--outDir", f.path("stock-declarations")));
  assert.ok(!Object.keys(tree(f.path("stock-declarations"))).some((file) => file.endsWith(".map")));
  ok(f.mprog("build", "-p", f.cfg));
  const declarations = tree(f.path("out"));
  assert.equal(declarations["app.js"].toString(), before["app.js"].toString());
  assert.match(declarations["app.d.ts"].toString(), /extra: 42;/u);
  assert.deepEqual(declarations["app.js.map"], before["app.js.map"]);
  assert.equal(declarations["app.d.ts.map"], undefined);
  f.write(
    "tsconfig.json",
    config(["src/app.ts", "src/ops.tmacro"], {
      lib: ["es2022", "dom"],
      emitDeclarationOnly: true,
      inlineSourceMap: true,
      inlineSources: true,
    }),
  );
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(tree(f.path("out")), declarations);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: {
      ...appConfig.compilerOptions,
      emitDeclarationOnly: true,
      declarationMap: true,
    },
  });
  ok(f.mprog("build", "-p", f.cfg));
  const mapped = tree(f.path("out"));
  assert.deepEqual(mapped["app.js"], before["app.js"]);
  assert.deepEqual(mapped["app.js.map"], before["app.js.map"]);
  assert.match(
    mapped["app.d.ts"].toString(),
    /sourceMappingURL=https:\/\/example\.invalid\/maps\/app\.d\.ts\.map/u,
  );
  assert.equal(
    JSON.parse(mapped["app.d.ts.map"].toString()).sourceRoot,
    inherited.compilerOptions.sourceRoot,
  );
  const receipt = tree(f.path(".mprog"));
  assert.equal(Object.keys(receipt).length, 1);
  const names = JSON.parse(Object.values(receipt)[0].toString()).files.map(
    ([file]: [string, string]) => file,
  );
  assert.deepEqual(names.sort(), ["app.d.ts", "app.d.ts.map", "app.js", "app.js.map"]);

  // A native options error, not a generic transformed-map refusal. Nothing
  // new may be written after this genuine failure, including the receipt.
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, inlineSourceMap: true },
  });
  rejected(f.mprog("build", "-p", f.cfg), /TS5053|cannot be specified with/iu);
  assert.deepEqual(tree(f.path("out")), mapped);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("configured final result selection reopens the authored native graph after removing macro roots", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts", "src/ops.tmacro"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true));
  f.write(
    "src/model.ts",
    `import {id,drop} from "./ops.tmacro" with {type:"macro"};
    const choices={idle:{pipeline:{read(n:number){return n+1;}}},active:{pipeline:{read(n:number){return n+20;}}}};
    let state:"idle"|"active"="idle";drop(state="active");
    const chosen=id(choices[state]);export const pipeline=chosen.pipeline;`,
  );
  f.write("src/app.ts", 'import {pipeline} from "./model.js";\nconsole.log(pipeline.read(5));');
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/app.js"))).trim(), "25");
  const before = tree(f.path("out"));
  f.write("src/ops.tmacro", operations(false));
  rejected(f.mprog("build", "-p", f.cfg), /selected native method|native result|published/u);
  assert.deepEqual(tree(f.path("out")), before);
});

for (const [label, imports, type, argument, value] of [
  ["Date", "", "Date", "new Date(6)", "d.getTime()"],
  ["namespace", 'import * as M from "./model.js";', "M.Model", "new M.Model()", "d.read()"],
  [
    "import type",
    'import {make} from "./model.js";',
    'import("./model.js").Model',
    "make()",
    "d.read()",
  ],
]) {
  for (const declarationDir of [undefined, "out/types"]) {
    test(`configured value-query proof keeps ${label} binding with declarationDir ${declarationDir}`, (t) => {
      const f = diskProject(t);
      const roots = ["src/main.ts", "src/ops.tmacro", "src/other.ts"];
      f.write(
        "tsconfig.json",
        config(roots, {
          lib: ["es2022", "dom"],
          ...(declarationDir && { declarationDir }),
        }),
      );
      f.write("src/ops.tmacro", operations(true) + structuralView);
      f.write(
        "src/model.ts",
        'import {id} from "./ops.tmacro" with {type:"macro"}; export class Model {private readonly n=id(6);read(){return this.n}} export function make(){return new Model()}',
      );
      f.write("src/other.ts", "export class Model {private readonly n=6;read(){return this.n}}");
      f.write(
        "src/main.ts",
        `import {view as id} from "./ops.tmacro" with {type:"macro"};
          ${imports}
          const val={fn(d:${type}){return ${value}},field:(d:${type})=>${value}};
          export const out=id(val);
          console.log(out.fn(${argument})+out.field(${argument}),Object.hasOwn(out,"implementationDetail"));`,
      );
      ok(f.native("--noEmit"));
      ok(f.mprog("build", "-p", f.cfg));
      assert.equal(ok(f.node(f.path("out/main.js"))).trim(), "12 true");
      const dir = declarationDir ?? "out";
      assert.match(readFileSync(f.path(`${dir}/main.d.ts`), "utf8"), /out: \(?typeof val\)?;/u);
      checkDetached(
        f,
        dir,
        `${imports.replaceAll("./model.js", "./published/model.js")}
          import {out} from "./published/main.js";
          import {Model as Other} from "./published/other.js";
          type Narrow=${type.replaceAll("./model.js", "./published/model.js")} & {extra:number};
          const n:number=out.fn(${argument})+out.field(${argument});
          const method:typeof out.fn=(d:Narrow)=>d.extra;
          // @ts-expect-error Function properties remain contravariant.
          const field:typeof out.field=(d:Narrow)=>d.extra;
          // @ts-expect-error The other class has a distinct private member.
          out.fn(${imports ? "new Other()" : "6"});
          // @ts-expect-error The actual implementation property is outside the public seal.
          out.implementationDetail;`,
      );
    });
  }
}

test("configured publication cannot substitute an identically spelled private declaration", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true) + structuralView);
  const nominal = "export class Token {private readonly brand=1;read(){return this.brand}}";
  f.write("src/hot.ts", nominal);
  f.write("src/cold.ts", nominal);
  f.write(
    "src/main.ts",
    `import {view as id,drop} from "./ops.tmacro" with {type:"macro"};
      import {Token as Hot} from "./hot.js";import {Token as Cold} from "./cold.js";
      const rows={hot:{fn(n:Hot){return n.read()+1}},cold:{fn(n:Cold){return n.read()-1}}};
      let mode:"cold"|"hot"="cold";drop(mode="hot");const val=rows[mode];export const out=id(val);`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "--eval",
        `
      import {out} from ${JSON.stringify(pathToFileURL(f.path("out/main.js")).href)};
      import {Token} from ${JSON.stringify(pathToFileURL(f.path("out/hot.js")).href)};
      console.log(out.fn(new Token()));`,
      ),
    ).trim(),
    "2",
  );
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  // The authored program still checks. The macro cannot discard the selection
  // of the actual private declaration and certify it with equivalent spelling.
  f.write("src/ops.tmacro", operations(false) + structuralView);
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /Macro expansion changed|Cannot verify|native result/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("configured exact object results keep native direct and sequenced rest-tuple declarations", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/main.ts", "src/ops.tmacro"], {
      lib: ["es2022", "dom"],
      noUnusedLocals: true,
    }),
  );
  f.write(
    "src/ops.tmacro",
    operations(true) +
      "export function seq<T>(effect:Quote<number>,v:Quote<T>):Quote<T>{return quote{(~{effect},~{v})};}",
  );
  const body = `
    import {id,seq} from "./ops.tmacro" with {type:"macro"};
    const local={
      dates(...values:[first:Date,...tail:Date[]]){return values.length;},
      pair(options:[amount:number,label:string]){return options[0]+options[1].length;}
    };
    let runs=0;
    export const direct=id(local),sequenced=seq(++runs,local);
    console.log(direct.dates(new Date(),new Date()),sequenced.pair([4,"a"]),runs);`;
  f.write("src/main.ts", body);
  ok(f.native("--noEmit"));
  ok(f.native("--emitDeclarationOnly", "--outDir", f.path("stock")));
  const native = readFileSync(f.path("stock/main.d.ts"), "utf8");
  // A direct assertion is a genuine native serialization counterexample,
  // even though its public object type is the same.
  f.write("src/main.ts", body.replace("direct=id(local)", "direct=(id(local) as typeof local)"));
  ok(f.native("--emitDeclarationOnly", "--outDir", f.path("forced")));
  assert.notEqual(readFileSync(f.path("forced/main.d.ts"), "utf8"), native);
  f.write("src/main.ts", body);
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/main.js"))).trim(), "2 5 1");
  const declaration = readFileSync(f.path("out/main.d.ts"), "utf8");
  // Erasing the macro-only import can leave an empty native export.
  const declarations = (text: string) =>
    text
      .split(/\r?\n/u)
      .filter((line) => line !== "export {};")
      .join("\n");
  assert.equal(declarations(declaration), declarations(native));
  checkDetached(
    f,
    "out",
    `import {direct,sequenced} from "./published/main.js";
      const n:number=direct.dates(new Date(),new Date())+sequenced.pair([4,"a"]);
      // @ts-expect-error The first required tuple entry is not optional.
      direct.dates();
      // @ts-expect-error The labeled rest members retain their native Date type.
      sequenced.dates(new Date(),4);
      // @ts-expect-error The pair's second entry remains a string.
      direct.pair([4,9]);`,
  );
});

test("configured exact object selection still rejects a discarded authored receiver", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/main.ts", "src/ops.tmacro"], {
      lib: ["es2022", "dom"],
      noUnusedLocals: true,
    }),
  );
  f.write("src/ops.tmacro", operations(true));
  f.write(
    "src/main.ts",
    `import {id,drop} from "./ops.tmacro" with {type:"macro"};
      const variants={idle:{read(){return 11}},active:{read(){return 42}}};
      let state:"idle"|"active"="idle";drop(state="active");
      const chosen=variants[state];export const api=id(chosen);
      console.log(api.read());`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/main.js"))).trim(), "42");
  checkDetached(f, "out", 'import {api} from "./published/main.js";const n:number=api.read();');
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  f.write("src/ops.tmacro", operations(false));
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /selected native method|signature|instantiation/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("configured native computed members preserve instantiated types and reject a hidden build capability", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true));
  const source = `
    import {id} from "./ops.tmacro" with {type:"macro"};
    export const key=Symbol("native-key");
    const make=<T>(value:T)=>({[key]:value});
    const row=make(42);export const out=id(row);
    console.log(out[key]);`;
  f.write("src/main.ts", source);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/main.js"))).trim(), "42");
  checkDetached(
    f,
    "out",
    `import {key,out} from "./published/main.js";
      const value:number=out[key];
      // @ts-expect-error The instantiated computed member is not a string.
      const wrong:string=out[key];`,
  );
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  // The property declaration has no annotated type: only its instantiated
  // native property symbol exposes this type argument of make().
  f.write(
    "src/main.ts",
    'import type {Quote as Hidden} from "mprog.ts/meta";\n' +
      source.replace(
        "const row=make(42);export const out=id(row);\n    console.log(out[key]);",
        "const row=make(null as unknown as Hidden<number>);id(row);",
      ),
  );
  f.write(
    "src/ops.tmacro",
    meta +
      'export function id<T>(v:Quote<T>):Quote<T>{throw new Error("UNEXPECTED_BUILDER_EXECUTION");}',
  );
  ok(f.native("--noEmit"));
  const error = rejected(f.mprog("build", "-p", f.cfg), /A build-only type escapes/u);
  assert.doesNotMatch(error, /UNEXPECTED_BUILDER_EXECUTION/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});
