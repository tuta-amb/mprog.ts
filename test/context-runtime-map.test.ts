/** Exercise the boundary between erased C context candidates and D's runtime
 * imports / checked source-map ledger with two real native project revisions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { CaptureLedger } from "../src/capture.ts";
import { runtimeReference } from "../src/configured-runtime.ts";
import { renderQuoteContexts } from "../src/context-render.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";
import { captureExpression, createRuntime } from "../src/runtime.ts";

const app = "/app.ts";
const donor = "/donor.ts";
const literal = '"🦊"';
const original = `import {helper} from "./donor.js"; const local=${literal};\r\nexport const result=0;`;
const foreign = `export const helper: number=42;\r\nexport const saved=${literal};`;
const closed = (text: string) => ({ text, slots: [], bindings: [] });

function verifyMappedQuote(explicit: boolean) {
  using api = new API();
  const snapshot = (source: string) =>
    api.createSnapshot({
      fileSystem: createProjectFileSystem([
        [app, source],
        [donor, foreign],
      ]),
      createPrograms: [
        {
          rootFiles: [app, donor],
          compilerOptions: {
            strict: true,
            types: [],
            target: ts.ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
          },
        },
      ],
    });
  using before = snapshot(original);
  const p = firstProject(before);
  assert.deepEqual(p.program.getSemanticDiagnostics(), []);
  const home = requireSourceFile(p.program, app);
  const away = requireSourceFile(p.program, donor);
  const ledger = new CaptureLedger();
  ledger.verify(app, home, p.checker);
  ledger.verify(donor, away, p.checker);
  const imports = ts.getTokenAtPosition(home, original.indexOf("helper")).parent;
  assert.ok(ts.isImportSpecifier(imports));
  const ref = runtimeReference(p, imports, "authored import");
  const capture = (file: ts.SourceFile, text: string) =>
    ledger.capture(file.fileName, ts.getTokenAtPosition(file, file.text.indexOf(text)), p.checker);
  const local = captureExpression(capture(home, literal));
  const saved = captureExpression(capture(away, literal));
  const typeCopy = capture(away, "number");
  const rt = createRuntime({
    typeArgs: {
      T: {
        name: "number",
        syntax: "number",
        kind: "number",
        fields: [],
        members: [],
        finiteRecord: false,
        reify: () => ({
          text: typeCopy.text,
          origin: { slot: 0, path: [] },
          copy: { offset: 0, capture: typeCopy },
        }),
      },
    },
  });
  const context = {
    at: "leaf",
    C: closed("number"),
    I: { ...closed("T"), slots: [{ name: explicit ? 0 : "T", start: 0, end: 1 }] },
    slots: explicit ? [] : ["T"],
    typeSlots: explicit ? [0] : undefined,
    observations: [],
  };
  const binding = {
    role: "runtime" as const,
    id: "helper",
    name: "helper",
    start: 0,
    end: 6,
    runtime: { ref },
  };
  const helper = explicit
    ? rt.quote("expr", ["helper as ", ""], [() => rt.getTypeArg("T")], ["type"], {
        chunks: [[binding], []],
        context,
      })
    : rt.quote("expr", ["helper"], [], [], { chunks: [[binding]], context });
  const parts = [local, helper, saved, helper, saved];
  const result = rt.renderAnnotated(
    rt.quote(
      "expr",
      ["[", ", ", ", ", ", ", ", ", "]"],
      parts.map((q) => () => q),
      undefined,
      {
        context: { at: "outer", I: closed("unknown[]"), slots: [], observations: [] },
      },
    ),
  );
  const candidate = renderQuoteContexts(result, ["construction", "inferred", "inferred"]);
  const aliases = candidate.runtimeImports?.map(({ start, end, ref: observed }, i) => {
    assert.equal(observed, ref);
    const alias = candidate.text.slice(start, end);
    assert.equal(alias, `$mprog$runtime${i + 1}`);
    return alias;
  });
  assert.ok(aliases && aliases.length === 2);
  const suffix = `\nimport { ${aliases.map((a) => `helper as ${a}`).join(", ")} } from "./donor.js";`;
  const start = original.lastIndexOf("0");
  const final = original.slice(0, start) + candidate.text + original.slice(start + 1) + suffix;
  ledger.apply(app, [
    { start, end: start + 1, text: candidate.text, occurrences: candidate.occurrences },
    { start: original.length, end: original.length, text: suffix },
  ]);
  using after = snapshot(final);
  const checked = firstProject(after);
  assert.deepEqual(checked.program.getSemanticDiagnostics(), []);
  const file = requireSourceFile(checked.program, app);
  ledger.verify(app, file, checked.checker);
  for (const occurrence of candidate.runtimeImports ?? []) {
    const symbol = checked.checker.getSymbolAtLocation(
      ts.getTokenAtPosition(file, start + occurrence.start),
    );
    assert.ok(symbol);
    const owner = checked.checker.getAliasedSymbol(symbol).declarations[0].resolve();
    assert.equal(owner?.getSourceFile().fileName, ref.target);
    assert.equal(owner?.getText(), "helper: number=42");
  }
  // The actual operands have identical text; source spelling cannot choose
  // the right donor. Even cloned copies of one capture get fresh identities.
  const origins = new Map<number, readonly [string, number]>();
  function exact(at: number, length: number, path: string, originalOffset: number) {
    for (let i = 0; i < length; i++) {
      origins.set(at + i, [path, originalOffset + i]);
    }
  }
  const copies = [...candidate.text.matchAll(/"🦊"/gu)].map((m) => m.index);
  assert.equal(copies.length, 3);
  exact(copies[0], literal.length, app, original.indexOf(literal));
  for (const at of copies.slice(1)) {
    exact(at, literal.length, donor, foreign.indexOf(literal));
  }
  assert.notEqual(ledger.identity(app, start + copies[1]), ledger.identity(app, start + copies[2]));
  for (const b of candidate.boundaries.slice(0, 2)) {
    assert.ok(b.I);
    assert.equal(candidate.text.slice(b.I.start, b.I.end), "(number)");
    exact(b.I.start + 1, typeCopy.text.length, donor, foreign.indexOf("number"));
    if (explicit) {
      const raw = candidate.text.slice(b.raw.start, b.raw.end);
      assert.match(raw, /^\$mprog\$runtime\d+ as \(number\)$/u);
      exact(
        b.raw.start + raw.indexOf("number"),
        typeCopy.text.length,
        donor,
        foreign.indexOf("number"),
      );
    }
  }
  // Printed C and outer I, runtime aliases, delimiters and synthetic imports
  // must all be unmapped, even where they spell an existing source token.
  const [[mapped, runs]] = ledger.provenance({ [app]: final, [donor]: foreign });
  assert.equal(mapped, app);
  let offset = 0;
  for (const run of runs) {
    for (let i = 0; i < run[0]; i++, offset++) {
      let expected: readonly [string, number] | undefined;
      if (offset < start) {
        expected = [app, offset];
      } else if (offset < start + candidate.text.length) {
        expected = origins.get(offset - start);
      } else if (offset === start + candidate.text.length) {
        expected = [app, start + 1]; // the authored trailing semicolon
      }
      assert.deepEqual(
        run.length === 3 ? [run[1], run[2] + i] : undefined,
        expected,
        `UTF-16 offset ${offset}`,
      );
    }
  }
  assert.equal(offset, final.length);
  rt.close();
}

test("erased quote contexts preserve native runtime owners and only genuine caller UTF-16 origins", () => {
  verifyMappedQuote(false);
});

test("explicit contextual type-hole slots preserve both actual donor type copies and runtime import coordinates", () => {
  verifyMappedQuote(true);
});
