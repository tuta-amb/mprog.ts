import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { authorDirectiveOffsets } from "../../src/author-peer-scope.ts";
import { verbatimAuthorOffset } from "../../src/configured-author-peer.ts";
import { createConfiguredMacroRegistry } from "../../src/configured-host.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { discoverApplication, observeConfiguredProject } from "../../src/configured-project.ts";
import { requireSourceFile } from "../../src/native-project.ts";
import type { QuoteContext } from "../../src/quote-context.ts";
import { config, diskProject, ok, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';

test("configured registry binds generic peers before return trivia with inherited noUnused and reachability checks", (t) => {
  const f = diskProject(t);
  const source = [
    meta,
    'import type {Count} from "counts";',
    "export function identity<T>(v:Quote<T>):Quote<T>{",
    "// @ts-ignore deliberate dormant directive",
    "return quote{~{v}};}",
    "export function okay():Quote<number>{",
    "const n:Count=42;",
    "// @ts-ignore keep this on return",
    "return quote{~{n}};}",
  ].join("\r\n");
  f.write("node_modules/counts/package.json", {
    name: "counts",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts" } },
  });
  f.write("node_modules/counts/index.d.ts", "export type Count=number;");
  const path = f.write("src/ops.tmacro", source);
  const app = f.write(
    "src/app.ts",
    'import {identity,okay} from "./ops.tmacro" with {type:"macro"}; export const value=identity<number>(okay());',
  );
  f.write(
    "base.json",
    config(["src/app.ts"], {
      noUnusedLocals: true,
      noUnusedParameters: true,
      allowUnreachableCode: false,
    }),
  );
  f.write("tsconfig.json", { extends: "./base.json" });
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { program } = session.base;
  const receipt = observeConfiguredProject(session.base);
  const canonical = requireSourceFile(program, path);
  const key = canonical.fileName;
  const file = requireSourceFile(program, canonical.supplementalSourceFileNames?.[0] ?? "");
  const returns = file.statements
    .filter(ts.isFunctionDeclaration)
    .flatMap((fn) => fn.body?.statements.filter(ts.isReturnStatement) ?? []);
  assert.equal(returns.length, 2);
  assert.equal(returns[0].pos, returns[0].parent.getStart() + 1);
  const body = returns[1].parent;
  assert.ok(ts.isBlock(body));
  assert.equal(returns[1].pos, body.statements[0].end);
  const { definitions } = discoverApplication(session);
  assert.equal(definitions.get(key), source);
  let observed = false;
  using registry = createConfiguredMacroRegistry(
    {
      ...session,
      withAuthorPeer(impl, edits, inspect) {
        observed = true;
        assert.equal(impl, file);
        assert.deepEqual(
          edits.map((e) => e.at),
          returns.map((n) => n.pos),
        );
        assert.match(edits[0].text, /let (\$mprog\$context\d+)!: T; void \1;/u);
        return session.withAuthorPeer(impl, edits, (peer) => {
          assert.deepEqual(peer.diagnostics(), []);
          return inspect(peer);
        });
      },
    },
    definitions,
  );
  const module = registry.prepare(key);
  assert.ok(observed);
  assert.match(
    module.invoke("okay", [], {}, { file: app, offset: 0, reservedNames: new Set() }),
    /42/u,
  );
  for (const statement of returns) {
    const codes = session.withAuthorPeer(
      file,
      [{ at: statement.pos, text: "\nlet $w!: {[K in true]: number}; void $w;\n" }],
      (p) => p.diagnostics().map((d) => d.code),
    );
    assert.deepEqual(codes, [2322]);
  }
  assert.deepEqual(observeConfiguredProject(session.base), receipt);
  assert.equal(readFileSync(path, "utf8"), source);
  ok(f.mprog("build", "-p", f.cfg));
  const out = tree(f.path("out"));
  assert.match(out["app.js"].toString(), /42/u);
  for (const bytes of Object.values(out)) {
    assert.doesNotMatch(bytes.toString(), /\$mprog\$context|@mprog\/author-peer/u);
  }
});

test("ordinary native remapping recovers only the suppressed authored diagnostic while a dormant quote and marker literal survive", (t) => {
  const f = diskProject(t);
  const source = [
    meta,
    "export function recovery<T>():Quote<T>{return quote{({",
    " // 🦊 UTF-16",
    " // @ts-ignore example @ts-ignore",
    " n:({}).missing",
    " })} as unknown as Quote<T>;}",
    "export function okay():Quote<string>{",
    " // @ts-ignore",
    ' return quote{"@ts-ignore"};}',
  ].join("\r\n");
  const path = f.write("src/ops.tmacro", source);
  const app = f.write(
    "src/app.ts",
    'import {okay} from "./ops.tmacro" with {type:"macro"}; export const value=okay();',
  );
  f.write("tsconfig.json", config(["src/app.ts"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { program } = session.base;
  const canonical = requireSourceFile(program, path);
  const key = canonical.fileName;
  const impl = requireSourceFile(program, canonical.supplementalSourceFileNames?.[0] ?? "");
  const receipt = observeConfiguredProject(session.base);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  assert.throws(() => session.recoverAuthorDiagnostics(canonical), /supplement/u);
  assert.deepEqual(authorDirectiveOffsets(impl), [
    impl.text.indexOf("@ts-ignore"),
    impl.text.indexOf("@ts-ignore\r\n return"),
  ]);
  const ds = session.recoverAuthorDiagnostics(impl);
  assert.equal(ds.length, 1);
  assert.deepEqual(ds[0], {
    pos: source.indexOf("missing"),
    code: 2339,
    message: "Property 'missing' does not exist on type '{}'.",
  });
  const { definitions } = discoverApplication(session);
  assert.equal(definitions.get(key), source);
  using registry = createConfiguredMacroRegistry(session, definitions);
  assert.match(
    registry
      .prepare(key)
      .invoke("okay", [], {}, { file: app, offset: 0, reservedNames: new Set() }),
    /@ts-ignore/u,
  );
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  assert.deepEqual(observeConfiguredProject(session.base), receipt);
  assert.equal(readFileSync(path, "utf8"), source);
  using planner = openConfiguredProject(f.cfg, []);
  const plain = requireSourceFile(planner.base.program, impl.fileName);
  assert.throws(() => planner.recoverAuthorDiagnostics(plain), /not enabled/u);
  assert.deepEqual(observeConfiguredProject(planner.base), receipt);
  ok(f.mprog("build", "-p", f.cfg));
  assert.match(readFileSync(f.path("out/app.js"), "utf8"), /@ts-ignore/u);
});

test("directive edits and diagnostic offsets require exact and unique native origins in both directions", () => {
  const segment = {
    virtualStart: 0,
    virtualEnd: 1,
    originalStart: 2,
    originalEnd: 3,
    kind: ts.SpanMapKind.Verbatim,
  };
  const offset = (segments: ts.SpanMapSegment[], originalText = "🦊@") => {
    const file = { text: "@@", originalText, spanMap: new ts.SpanMap(segments) };
    return () => verbatimAuthorOffset(file, 0, "virtual");
  };
  assert.deepEqual(offset([segment])(), { v: 0, o: 2 });
  assert.throws(offset([]), /verbatim/u);
  assert.throws(offset([{ ...segment, kind: ts.SpanMapKind.Alias }]), /verbatim/u);
  assert.throws(offset([{ ...segment, originalEnd: 4 }]), /verbatim/u);
  assert.throws(offset([segment], "🦊?"), /verbatim/u);
  const duplicate = [segment, { ...segment, virtualStart: 1, virtualEnd: 2 }];
  assert.throws(offset(duplicate), /ambiguous/u);
  const ambiguous = { text: "@@", originalText: "🦊@", spanMap: new ts.SpanMap(duplicate) };
  assert.throws(() => verbatimAuthorOffset(ambiguous, 2, "original"), /ambiguous/u);
});

test("one configured supplement certifies statement, instance, empty, lexical and type-hole witnesses together", (t) => {
  const f = diskProject(t);
  const source = [
    'import {getTypeArg,type Quote} from "mprog.ts/meta";',
    "export function discard(_n:Quote<number>,fn:Quote<()=>void>):Quote<void>{return quote{void (~{fn}())}}",
    "export function run(fn:Quote<()=>void>):Quote<void>{return quote{~{fn}()}}",
    "export function alias(fn:Quote<()=>void>):Quote<void>{const ref=fn;return quote{void ~{ref}()}}",
    "export function stmt():Quote<number>{return quote{(()=>{let n=0;~{quote{++n}};return n;})()}}",
    "export function make():Quote<object>{return quote{new (class{constructor(public left:number,private right:number){} read(){return this.left+this.right}})(20,22)}}",
    "export function empty():Quote<number[]>{const q=quote{[]};return quote{~{q}.map(x=>x)};}",
    'export function holes<T>():Quote<string>{const a=getTypeArg<T>(), b=getTypeArg<T>();return quote{((_x:~{a}|null,_y:~{b}|null)=>"ok")(null,null)}}',
    'export function kind<T>():Quote<string>{return quote{~{getTypeArg<T>().fields.find(f=>f.name==="x")?.kind ?? "missing"}};}',
  ].join("\n");
  const path = f.write("src/ops.tmacro", source);
  f.write(
    "src/app.ts",
    'import {empty} from "./ops.tmacro" with {type:"macro"};export const result=empty();',
  );
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { noUnusedLocals: true, allowUnreachableCode: false }),
  );
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const receipt = observeConfiguredProject(session.base);
  const key = requireSourceFile(session.base.program, path).fileName;
  const { definitions } = discoverApplication(session);
  assert.equal(definitions.get(key), source);
  const rows = new Map<number, QuoteContext>();
  using registry = createConfiguredMacroRegistry(
    {
      ...session,
      withAuthorPeer(file, edits, inspect) {
        const result = session.withAuthorPeer(file, edits, inspect);
        assert.ok(result instanceof Map);
        for (const [at, row] of result) {
          rows.set(at, row);
        }
        return result;
      },
    },
    definitions,
  );
  registry.prepare(key);
  assert.equal(rows.size, 10);
  for (const row of rows.values()) {
    assert.equal(row.unavailable, undefined, row.at);
  }
  const at = (prefix: string) => {
    const row = rows.get(source.indexOf(prefix));
    assert.ok(row, prefix);
    return row;
  };
  const formal = (prefix: string) => {
    const call = at(prefix).observations.find((o) => o.kind === "call");
    assert.ok(call);
    return call.formal;
  };
  assert.deepEqual(formal("quote{void (~{fn}"), {
    file: key,
    name: "discard",
    index: 1,
    discarded: true,
  });
  assert.deepEqual(formal("quote{~{fn}"), { file: key, name: "run", index: 0, discarded: false });
  assert.equal(formal("quote{void ~{ref}"), undefined);
  assert.equal(at("quote{++n}").contextTarget, "statement");
  assert.equal(at("quote{new").rootOnly, "instance");
  assert.equal(at("quote{[]}").I?.text, "never[]");
  assert.equal(
    at("quote{~{q}").observations.find((o) => o.kind === "parameter")?.recipes?.[0].text,
    "never",
  );
  assert.deepEqual(at("quote{((_x").typeSlots, [0, 1]);
  assert.match(at("quote{~{getTypeArg").I?.text ?? "", /"missing"/u);
  assert.deepEqual(observeConfiguredProject(session.base), receipt);
});
