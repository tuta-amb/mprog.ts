import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import { API, ModuleKind } from "typescript/sync";
import { runConfiguredBuild, runConfiguredPlan } from "../src/build-worker.ts";
import { CaptureLedger } from "../src/capture.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";
import { emitsSourceMaps } from "../src/source-map-provenance.ts";
import { isReply, isRequest } from "../src/worker-protocol.ts";
import { config, diskProject } from "./support/configured-project.ts";

test("both configured IPC boundaries require exact UTF-16 coverage and a closed run schema", () => {
  const target = join(tmpdir(), "macro map", "a.ts");
  const donor = join(tmpdir(), "macro map", "b.ts");
  const empty = join(tmpdir(), "macro map", "empty.ts");
  const cfg = join(tmpdir(), "macro map", "tsconfig.json");
  const expanded = [
    [target, "🦊!"],
    [donor, "fox"],
    [empty, ""],
  ];
  const revision = "a".repeat(64);
  function accepts(provenance: unknown, valid: boolean) {
    const candidate = { revision, expanded, provenance };
    assert.equal(isReply({ v: 1, kind: "configured-result", rounds: 1, ...candidate }), valid);
    assert.equal(
      isRequest({
        v: 1,
        kind: "plan-configured",
        config: cfg,
        removedPaths: [],
        build: true,
        candidate,
      }),
      valid,
    );
  }
  accepts(
    [
      [target, [[2], [1, donor, 2]]],
      [empty, []],
    ],
    true,
  );
  accepts([], true);
  assert.equal(
    isReply({
      v: 1,
      kind: "configured-result",
      revision,
      rounds: 1,
      expanded: new Array<unknown>(1),
      provenance: [],
    }),
    false,
    "a missing file-table entry is not a checked source",
  );
  accepts(undefined, true); // Builds without maps need no projection.
  for (const invalid of [
    null,
    {},
    [target],
    [[target]],
    [[target, [], "extra"]],
    [[cfg, []]],
    [["relative", [[3]]]],
    [[target + "\0", [[3]]]],
    [
      [target, [[3]]],
      [target, [[3]]],
    ],
    [[target, []]],
    [[target, [[2]]]],
    [[target, [[4]]]],
    [[empty, [[1]]]],
    ...[
      [],
      [0],
      [-1],
      [1.5],
      [Infinity],
      [Number.MAX_SAFE_INTEGER + 1],
      [3, donor],
      [3, donor, 1, {}],
      [3, donor, -1],
      [3, donor, 2.5],
      [3, donor, Number.MAX_SAFE_INTEGER],
      [3, "relative", 0],
      [3, donor + "\0", 0],
      { length: 3, file: donor, original: 0, birth: 42 },
    ].map((run) => [[target, [run]]]),
  ]) {
    accepts(invalid, false);
  }
});

test("only native modes that can emit maps require projection", () => {
  for (const [options, expected] of [
    [{}, false],
    [{ sourceMap: true }, true],
    [{ inlineSourceMap: true }, true],
    [{ declaration: true, declarationMap: true, emitDeclarationOnly: true }, true],
    [{ declaration: true, sourceMap: true, emitDeclarationOnly: true }, false],
    [{ declaration: true, inlineSourceMap: true, emitDeclarationOnly: true }, false],
    [{ declaration: true, declarationMap: true, sourceMap: true, noEmit: true }, false],
  ] as const) {
    assert.equal(emitsSourceMaps(options), expected, JSON.stringify(options));
  }
});

test("the capture ledger omits only true identity; restored, same-byte foreign, generated and empty runs", () => {
  const source = "/donor.ts";
  const target = "/recipient.ts";
  const untouched = "/empty.ts";
  const from = "// 🦊\r\n'same';";
  const into = "'same';";
  using api = new API();
  const originals = { [source]: from, [target]: into, [untouched]: "" };
  using snap = api.createSnapshot({
    fileSystem: createProjectFileSystem(Object.entries(originals)),
    createPrograms: [
      {
        rootFiles: Object.keys(originals),
        compilerOptions: { module: ModuleKind.ESNext, types: [], target: ts.ScriptTarget.ES2022 },
      },
    ],
  });
  const project = firstProject(snap);
  const ledger = new CaptureLedger();
  for (const name of Object.keys(originals)) {
    ledger.verify(name, requireSourceFile(project.program, name), project.checker);
  }
  const original = requireSourceFile(project.program, source);
  const offset = from.indexOf("'same'");
  const literal = ts.getTokenAtPosition(original, offset);
  assert.ok(ts.isStringLiteral(literal));
  const capture = ledger.capture(source, literal, project.checker);
  const copy = {
    text: capture.text,
    occurrences: [{ start: 0, end: capture.text.length, capture }],
  };
  assert.deepEqual(ledger.provenance(originals), []);
  ledger.apply(source, [{ start: offset, end: literal.end, ...copy }]);
  assert.deepEqual(
    ledger.provenance(originals),
    [],
    "new binder birth is not a new source coordinate",
  );
  ledger.apply(target, [{ start: 0, end: capture.text.length, ...copy }]);
  assert.deepEqual(ledger.provenance(originals), [
    [
      target,
      [
        [6, source, offset],
        [1, target, 6],
      ],
    ],
  ]);
  ledger.apply(target, [{ start: 6, end: 7, text: ";" }]);
  ledger.apply(target, [{ start: 7, end: 7, text: " " }]);
  ledger.apply(source, [{ start: 0, end: from.length, text: "" }]);
  assert.deepEqual(ledger.provenance({ ...originals, [source]: "", [target]: into + " " }), [
    [source, []],
    [target, [[6, source, offset], [2]]],
  ]);
  assert.throws(() => ledger.provenance({ [target]: into }), /coverage|length/iu);
});

test("the actual configured worker transports both copies of a saved foreign operand, not generated scaffolding", async (t) => {
  const f = diskProject(t);
  const macro =
    'import type {Quote} from "mprog.ts/meta"; let held:Quote<number>|undefined;\n' +
    "export function save(x:Quote<number>):Quote<number>{held=x; return quote{0};}\n" +
    'export function twice():Quote<number>{const copy=held;if(!copy)throw Error("not saved");return quote{~{copy}+~{copy}};}';
  f.write("src/ops.tmacro", macro);
  const donor =
    'import {save} from "./ops.tmacro" with {type:"macro"};\r\n// 🦊\r\nexport const a=save(89712);';
  const target =
    'import {twice} from "./ops.tmacro" with {type:"macro"};\r\nexport const b=twice();';
  // Native TypeScript decodes away the BOM before assigning source offsets.
  const source = toRootedFilePath(f.write("src/a.ts", `\ufeff${donor}`), undefined);
  const file = toRootedFilePath(f.write("src/b.ts", target), undefined);
  f.write("src/c.ts", "export const untouched=1;");
  const inputs = ["src/a.ts", "src/b.ts", "src/c.ts", "src/ops.tmacro"];
  f.write("tsconfig.json", config(inputs, { sourceMap: true }));
  const admit = await runConfiguredPlan({ config: f.cfg, removedPaths: [], build: false });
  assert.equal(admit.kind, "expansion");
  const result = await runConfiguredBuild({
    config: f.cfg,
    removedPaths: [],
    expectedRevision: admit.revision,
  });
  assert.ok(result.provenance, "a map-bearing configured expansion must return origin runs");
  // Deliberately invalid coverage would be accepted here if the supervisor dropped
  // provenance while forwarding the worker's candidate to a fresh planner.
  await assert.rejects(
    runConfiguredPlan({
      config: f.cfg,
      removedPaths: [],
      build: false,
      candidate: { ...result, provenance: [[file, []]] },
    }),
    /optional checked source candidate/u,
  );
  const rows = new Map(result.provenance);
  assert.deepEqual([...rows.keys()].sort(), [source, file].sort());
  const texts = new Map(result.expanded);
  assert.doesNotMatch(texts.get(source) ?? "", /89712/u);
  const final = texts.get(file);
  assert.ok(final);
  const runs = rows.get(file);
  assert.ok(runs);
  let position = 0;
  const authored = new Map<string, string>([
    [source, donor],
    [file, target],
  ]);
  const copies: number[] = [];
  for (const run of runs) {
    const segment = final.slice(position, position + run[0]);
    if (run.length === 3) {
      const original = authored.get(run[1]);
      assert.ok(original !== undefined);
      assert.equal(segment, original.slice(run[2], run[2] + run[0]));
      if (run[1] === source) {
        assert.equal(segment, "89712");
        copies.push(run[2]);
      }
    }
    position += run[0];
  }
  assert.equal(position, final.length);
  assert.deepEqual(copies, [donor.indexOf("89712"), donor.indexOf("89712")]);
  assert.ok(
    runs.some((run) => run.length === 1),
    "synthesized text has no authored anchor",
  );
});

test("an unchanged application beside a checked macro library explicitly reports identity only for map-bearing modes", async (t) => {
  const f = diskProject(t);
  f.write("src/plain.ts", "export const n=0;");
  f.write(
    "src/lib.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function answer():Quote<number>{return quote{42};}',
  );
  for (const [options, expected] of [
    [{ sourceMap: true }, []],
    [{ declarationMap: true, emitDeclarationOnly: true }, []],
    [{ sourceMap: true, emitDeclarationOnly: true }, undefined],
    [{ sourceMap: true, noEmit: true }, undefined],
  ] as const) {
    f.write("tsconfig.json", config(["src/plain.ts", "src/lib.tmacro"], options));
    const first = await runConfiguredPlan({ config: f.cfg, removedPaths: [], build: false });
    assert.equal(first.kind, "expansion");
    const result = await runConfiguredBuild({
      config: f.cfg,
      removedPaths: [],
      expectedRevision: first.revision,
    });
    assert.deepEqual(result.provenance, expected, JSON.stringify(options));
  }
});
