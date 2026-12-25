import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const ops = `${meta}
  export function run(effect:Quote<()=>void>):Quote<void> { return quote { ~{effect}() }; }
  export function keep<T>(value:Quote<T>):Quote<T> { return value; }
  export function stop(f:Quote<()=>never>):Quote<never> { return quote { ~{f}() }; }`;
const relay = `
  export function relay(effect:Quote<()=>void>):Quote<void> {
    return quote { (() => { const before = 0
      run(~{effect}) })() };
  }`;
const stock = `
  function run(effect:()=>void):void { effect() }
  function keep<T>(value:T):T { return value }
  function stop(f:()=>never):never { return f() }
  function relay(effect:()=>void):void { const before = 0
    run(effect) }`;
const tsc = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));

function parity(t: TestContext, body: string, expected: string, withRelay = false) {
  const native = buildFixture(t, { "main.ts": stock + "\n" + body });
  const compiled = spawnSync(
    process.execPath,
    [tsc, "--strict", "--target", "es2023", "--module", "nodenext", "--outDir", "dist", "main.ts"],
    { cwd: native.root, encoding: "utf8", timeout: 30_000, windowsHide: true },
  );
  assert.ifError(compiled.error);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  const golden = native.app();
  assert.equal(golden.status, 0, golden.stderr);
  assert.equal(golden.stdout.trim(), expected);

  const names = withRelay ? "run, keep, stop, relay" : "run, keep, stop";
  const marked = `import {${names}} from "./ops.tmacro" with {type:"macro"};`;
  const macro = buildFixture(t, {
    "ops.tmacro": ops + (withRelay ? relay : ""),
    "main.ts": marked + "\n" + body,
  });
  const built = macro.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = macro.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, golden.stdout);
}

test("a semicolonless preceding call and the generated statement remain two calls", (t) => {
  parity(
    t,
    `const xs:number[]=[]
xs.push(1)
run(()=>{xs.push(2)})
console.log(xs.join(','))`,
    "1,2",
  );
});

test("the leading macro in a member or callable chain stays a separate statement", (t) => {
  parity(
    t,
    `const xs:number[]=[]
xs.push(1) // an astral marker: 🌱
keep(xs).push(2)
keep(()=>xs.push(3))()
const accept = (value:void) => xs.push(5)
accept
(run(()=>{xs.push(4)}));
(run(()=>{xs.push(6)}))
console.log(xs.join(','))`,
    "1,2,3,4,5,6",
  );
});

test("a separator never displaces an unbraced body or the dangling else", (t) => {
  parity(
    t,
    `const xs:number[]=[]
if (false)
  run(()=>{xs.push(-1)})
else
  run(()=>{xs.push(1)})
let i=0
while (++i < 2)
  run(()=>{xs.push(2)})
tag: run(()=>{xs.push(3)})
switch (i) {
  case 2:
    xs.push(4)
    run(()=>{xs.push(5)})
    break
  default:
    run(()=>{xs.push(-2)})
}
console.log(xs.join(','))`,
    "1,2,3,4,5",
  );
});

test("a residual or copied call can need its own separator inside a pending result", (t) => {
  parity(
    t,
    `const xs:number[]=[]
run(()=>{
  xs.push(1)
  run(()=>{xs.push(2)})
})
relay(()=>{xs.push(3)})
console.log(xs.join(','))`,
    "1,2,3",
    true,
  );
});

test("a direct never result still narrows after a semicolonless preceding statement", (t) => {
  parity(
    t,
    `const xs:number[]=[]
function die():never { throw Error("stopped") }
function upper(s?:string) {
  if (!s) {
    xs.push(1)
    stop(die)
  }
  return s.toUpperCase()
}
try { upper() } catch (error) { if (error instanceof Error) console.log(error.message) }
console.log(upper("ok"),xs.join(','))`,
    "stopped\nOK 1",
  );
});

test("a check-only keyof probe sees the original statement's flow, not the preceding if arm", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `import {type Quote, getTypeArg} from "mprog.ts/meta";
      export function inspect<T>(): Quote<void> {
        const t = getTypeArg<T>();
        if (!t.finiteRecord) throw Error("A closed remap lost its native keys");
        console.log(t.fields.map(f=>f.name).sort().join(","));
        return quote {void 0};
      }`,
    "main.ts": [
      'import {inspect} from "./ops.tmacro" with {type:"macro"};',
      "type Bucket<V extends string> = {[K in V as Uppercase<K>]: number}",
      'function choose():"a"|"b" {return "a"}',
      "const side = choose()",
      'function before() { return (_value:unknown) => { throw Error("wrong statement") } }',
      'if (side === "a") before()',
      "inspect<Bucket<typeof side>>()",
      'console.log("done")',
    ].join("\n"),
  });
  const result = app.build();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "A,B");
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "done");
});

test("native inline caller capture retains void across unreachable and reachable statement contexts", (t) => {
  parity(
    t,
    `const xs:number[]=[]
function named(){xs.push(2)}
if(false) run(()=>{xs.push(-1)})
while(false) run(function(){xs.push(-2)})
if(true) run(()=>{xs.push(1)})
if(false) run(named)
run(named)
console.log(xs.join(','))`,
    "1,2",
  );
});
