import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ast from "typescript/ast";
import { API } from "typescript/sync";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

test("configured covariance follows the selected package, physical type owner and original formal across aliases", (t) => {
  const f = diskProject(t);
  const packet = "export interface Packet{n:number}";
  f.write("node_modules/shape/package.json", {
    type: "module",
    name: "shape",
    exports: {
      ".": { development: "./dev.d.ts", default: "./prod.d.ts" },
      "./prod": "./prod.d.ts",
    },
  });
  const devType = f.write("node_modules/shape/dev.d.ts", packet);
  const prodType = f.write("node_modules/shape/prod.d.ts", packet);
  f.write("node_modules/condition-macros/package.json", {
    name: "condition-macros",
    type: "module",
    exports: { ".": { development: "./dev.tmacro", default: "./prod.tmacro" } },
  });
  const macro = (swap: string) => `
import {getTypeArg,type Quote} from "mprog.ts/meta";
export function consume<T>(fn:Quote<(v:T)=>void>,decoy:Quote<(v:T)=>void>,v:Quote<T>):Quote<void>{
  const type=getTypeArg<T>(); ${swap}return quote{void (~{fn})((~{v}) as ~{type})}
}`;
  const dev = f.write("node_modules/condition-macros/dev.tmacro", macro(""));
  const prod = f.write("node_modules/condition-macros/prod.tmacro", macro("fn=decoy;"));
  const configure = (conditions: string[]) =>
    f.write(
      "tsconfig.json",
      config(["src/main.mts"], {
        customConditions: conditions,
        paths: { "@ops": ["./node_modules/condition-macros/dev.tmacro"] },
        sourceMap: true,
      }),
    );
  configure(["development"]);
  const nearer = f.write("src/tsconfig.json", {
    extends: "../tsconfig.json",
    compilerOptions: { customConditions: [] },
    files: ["main.mts"],
    include: [],
  });
  const header = `
import {consume as first} from "condition-macros" with {type:"macro"};
import {consume as second} from "@ops" with {type:"macro"};
import type {Packet} from "shape";
import type {Packet as OtherPacket} from "shape/prod";
const out:number[]=[];
const cb=(v:Packet):number=>out.push(v.n);
const foil=(v:Packet):number=>out.push(-1);
`;
  const caller = (body: string) => f.write("src/main.mts", header + body);
  const good =
    "first<Packet>(cb,foil,{n:10});second<Packet>(v=>out.push(v.n),foil,{n:32});export const result=out;";
  const entry = caller(good);
  const physical = (path: string) => realpathSync.native(path);
  // A nearest-project guess would select the other type and macro body.
  {
    using api = new API({ cwd: f.elsewhere, runExternalCode: true });
    using snapshot = api.createSnapshot({ openFiles: [entry], ensurePrograms: true });
    const selected = snapshot.getDefaultProjectForFile(entry)?.configFileName;
    assert.ok(selected);
    assert.equal(physical(selected), physical(nearer));
  }
  function nativeOwners(selectedMacro: string, selectedType: string) {
    ok(f.native("--noEmit"));
    inspect(f, (p) => {
      const actual = p.program.getSourceFile(entry);
      assert.ok(actual);
      const owner = (specifier: string) => {
        const ref = actual.imports.find((n) => ast.isStringLiteral(n) && n.text === specifier);
        assert.ok(ref && ast.isStringLiteral(ref));
        const selected = p.program.getResolvedModuleFromModuleSpecifier(ref)?.resolvedFileName;
        assert.ok(selected);
        return physical(selected);
      };
      assert.equal(owner("condition-macros"), physical(selectedMacro));
      assert.equal(owner("@ops"), physical(dev));
      assert.equal(owner("shape"), physical(selectedType));
      assert.equal(owner("shape/prod"), physical(prodType));
    });
  }
  nativeOwners(dev, devType);
  const development = () => f.node("--conditions=development", cli, "build", "-p", f.cfg);
  ok(development());
  const output = pathToFileURL(f.path("out/main.mjs")).href;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--conditions=development",
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(output)})).result))`,
        ),
      ),
    ),
    [10, 32],
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];

  // Native structural assignment alone accepts OtherPacket, but the
  // covariance exception must not substitute its different declaration.
  caller(
    "const wrong=(v:OtherPacket):number=>out.push(v.n);first<Packet>(wrong,foil,{n:42});export const result=out;",
  );
  nativeOwners(dev, devType);
  assert.match(rejected(development(), /native call observation changed/u), /dev\.tmacro:/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);

  // A changed condition now selects the other real macro with the same
  // public export. That body attempts to use the wrong formal's capture.
  configure([]);
  caller(good);
  nativeOwners(prod, prodType);
  assert.match(
    rejected(f.mprog("build", "-p", f.cfg), /native call observation changed/u),
    /prod\.tmacro:/u,
  );
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});
