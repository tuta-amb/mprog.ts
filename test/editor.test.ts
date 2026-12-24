import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformMacro } from "../src/mapper.ts";
import {
  type CompletionList,
  openEditor,
  type Position,
  removeEditorFixture,
} from "./support/editor-client.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

/** Compare the original document, not the LSP server's choice of URI escaping.
 * Fold only a Windows drive letter: even Windows can use case-sensitive folders. */
function refersToFile(uri: string, file: string, windows = process.platform === "win32"): boolean {
  // A virtual document can have the same path but a different query or fragment.
  if (/[?#]/.test(uri)) {
    return false;
  }
  let path: string;
  try {
    path = fileURLToPath(uri, { windows });
  } catch {
    return false;
  } // Non-file URI, malformed escape, encoded path separator, etc.
  const drive = (p: string) => (windows ? p.replace(/^[a-z]:/i, (d) => d.toUpperCase()) : p);
  return drive(path) === drive(file);
}

test("definition URIs may encode a Windows drive or punctuation, never a different document", () => {
  const file = String.raw`D:\work!\Case #.tmacro`;
  const uri = "file:///d%3A/work%21/Case%20%23.tmacro";
  assert.ok(refersToFile(uri, file, true));
  for (const other of [
    uri.replace("d%3A", "e%3A"),
    uri.replace("work", "Work"),
    uri.replace("Case", "case"),
    uri + ".0.ts",
    uri + "?virtual",
    uri + "#supplemental",
    uri.replace("file:", "mprog:"),
    uri.replace("work%21/", "work%21%2F"),
  ]) {
    assert.equal(refersToFile(other, file, true), false, other);
  }
  const unc = String.raw`\\server\Share\Case.tmacro`;
  assert.ok(refersToFile("file://server/Share/Case.tmacro", unc, true));
  assert.equal(refersToFile("file://elsewhere/Share/Case.tmacro", unc, true), false);
  assert.ok(refersToFile("file:///D:/work%21/Case.tmacro", "/D:/work!/Case.tmacro", false));
  assert.equal(
    refersToFile("file:///d:/work%21/Case.tmacro", "/D:/work!/Case.tmacro", false),
    false,
  );
});

function pos(text: string, offset: number): Position {
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
}

function offset(text: string, p: Position) {
  const lines = text.split("\n");
  assert.ok(
    Number.isInteger(p.line) && p.line >= 0 && p.line < lines.length,
    "edit outside the original document",
  );
  const line = lines[p.line].replace(/\r$/, "");
  assert.ok(
    Number.isInteger(p.character) && p.character >= 0 && p.character <= line.length,
    "edit outside the original line",
  );
  return lines.slice(0, p.line).reduce((n, line) => n + line.length + 1, 0) + p.character;
}

/** Apply the native response to the user's buffer, including any secondary edits.
 * Never manufacture a replacement range from the expected completion word. */
function accept(text: string, list: CompletionList, label: string, start: number, end: number) {
  const item = list.items.find((x) => x.label === label);
  assert.ok(item, `missing completion ${label}; got ${list.items.map((x) => x.label).join(", ")}`);
  const range = item.textEdit?.replace ?? item.textEdit?.range ?? list.itemDefaults?.editRange;
  assert.ok(range, "the native server must actually supply an edit range");
  const replace = "replace" in range ? range.replace : range;
  assert.deepEqual(replace, { start: pos(text, start), end: pos(text, end) });
  const insert = item.textEdit?.insert ?? ("insert" in range ? range.insert : undefined);
  // These fixtures request completion at the end of the token.
  if (insert) {
    assert.deepEqual(insert, replace);
  }
  const edits = [
    ...(item.additionalTextEdits ?? []),
    {
      range: replace,
      newText: item.textEdit?.newText ?? item.textEditText ?? item.insertText ?? item.label,
    },
  ]
    .map((e) => ({
      start: offset(text, e.range.start),
      end: offset(text, e.range.end),
      text: e.newText,
    }))
    .sort((a, b) => b.start - a.start);
  let right = text.length;
  let result = text;
  for (const edit of edits) {
    assert.ok(edit.start <= edit.end && edit.end <= right, "reversed or overlapping native edits");
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    right = edit.start;
  }
  return result;
}

/** A real consumer project: its own mapper configuration, unlocked editor buffers,
 * and an initializer that would leave evidence on disk if a macro were loaded. */
async function project(
  t: TestContext,
  source: string,
  caller: string,
  siblings: Readonly<Record<string, string>> = {},
) {
  // Node and the native LSP can spell this same directory as "!" and "%21".
  const root = await mkdtemp(join(tmpdir(), "mprog editor! "));
  const file = join(root, "definition.tmacro");
  const callerPath = join(root, "app.ts");
  const uri = pathToFileURL(file).href;
  const callerUri = pathToFileURL(callerPath).href;
  let editor: Awaited<ReturnType<typeof openEditor>> | undefined;
  t.after(async () => {
    try {
      await editor?.close();
    } finally {
      await removeEditorFixture(root);
    }
  });
  await mkdir(join(root, "node_modules"));
  await symlink(packageRoot, join(root, "node_modules", "mprog.ts"), "junction");
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "es2022",
        module: "esnext",
        moduleResolution: "bundler",
        noEmit: true,
        types: [],
      },
      contentMappers: [{ package: "mprog.ts", extensions: [".tmacro"] }],
      include: ["*.ts", "*.tmacro"],
    }),
  );
  await writeFile(join(root, "probe.d.mts"), "export {};\n");
  await writeFile(
    join(root, "probe.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(new URL("./initializer-ran", import.meta.url), "ran");',
      'throw new Error("Macro dependency executed during editing");',
    ].join("\n"),
  );
  for (const [name, content] of Object.entries(siblings)) {
    await writeFile(join(root, name), content);
  }
  await writeFile(file, source);
  await writeFile(callerPath, caller);
  editor = await openEditor(root);
  await editor.open(callerUri, caller);
  return {
    editor,
    uri,
    callerUri,
    file,
    didExecute: () => existsSync(join(root, "initializer-ran")),
  };
}

test("native edits fix an unsaved unfinished quote in original UTF-16 coordinates", {
  timeout: 30000,
}, async (t) => {
  const disk = [
    'import type { Quote as Expr } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    'throw new Error("Macro body loaded during editing");',
    "interface Person { name: string; age: number }",
    "export function getter(): Expr<(p: Person) => string> {",
    "  return quote { p => /* 🌱 */ p.age.toString() };",
    "}",
    "",
  ].join("\r\n");
  const caller =
    'import { getter } from "./definition.tmacro" with {type:"macro"};\n' +
    'export const name: string = getter()({name:"Jules",age:32});\n';
  const { editor, uri, callerUri, file, didExecute } = await project(t, disk, caller);
  // Disk text deliberately differs from both editor versions.
  const draft = disk.slice(0, disk.indexOf("p.age")) + "p.na";
  await editor.open(uri, draft, "tmacro");
  const start = draft.length - "na".length;
  const completion = await editor.completions(uri, pos(draft, draft.length));
  const accepted = accept(draft, completion, "name", start, draft.length);
  assert.equal(accepted, draft + "me");
  assert.ok((await editor.diagnostics(uri)).some((d) => /unclosed quote/i.test(d.message)));
  await editor.change(uri, accepted, 2);
  const complete = accepted + " };\r\n}\r\n";
  await editor.change(uri, complete, 3);
  assert.deepEqual(
    await editor.diagnostics(uri),
    [],
    "completed quote should typecheck in its supplemental view",
  );
  assert.deepEqual(
    await editor.diagnostics(callerUri),
    [],
    "caller should see the erased return type",
  );
  const locs = await editor.definitions(callerUri, pos(caller, caller.lastIndexOf("getter") + 2));
  const locations = Array.isArray(locs) ? locs : [locs].filter((location) => location !== null);
  const detail = `expected the original document ${uri}; native definitions: ${JSON.stringify(locs)}`;
  assert.ok(locations.length, detail);
  const def = complete.indexOf("getter");
  for (const loc of locations) {
    assert.ok(refersToFile(loc.uri, file), detail);
    assert.deepEqual(
      loc.range,
      { start: pos(complete, def), end: pos(complete, def + "getter".length) },
      detail,
    );
  }
  const wrong = complete.replace("p.name", "p.missing");
  await editor.change(uri, wrong, 4);
  const missing = (await editor.diagnostics(uri)).find((d) => d.code === 2339);
  assert.ok(missing, "native missing-property error must come back to the original file");
  assert.deepEqual(missing.range, {
    start: pos(wrong, start),
    end: pos(wrong, start + "missing".length),
  });
  assert.equal(await readFile(file, "utf8"), disk, "all changes were in unsaved buffers");
  assert.equal(didExecute(), false);
});

test("the native caller gets erased syntax inputs, author docs and modes; the splice gets reflection completions", {
  timeout: 30000,
}, async (t) => {
  const source = [
    'import { getTypeArg, type Quote as Expr } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    'throw new Error("Macro body loaded during editing");',
    "/** Scale an input by a constant.",
    " * @param value The input expression.",
    " * @param factor The multiplier.",
    " */",
    "export function scale(value: Expr<number>, factor: number): Expr<number> {",
    "  return quote { ~{value} * ~{factor} };",
    "}",
    "export function fieldCount<T>(): Expr<number> {",
    "  const shape = getTypeArg<T>();",
    "  return quote { ~{shape.fields.length} };",
    "}",
    "",
  ].join("\r\n");
  const caller =
    'import { scale } from "./definition.tmacro" with {type:"macro"};\n' +
    "export const result: number = scale(21, 2);\n";
  const { editor, uri, callerUri, didExecute } = await project(t, source, caller);
  await editor.open(uri, source, "tmacro");
  assert.deepEqual(await editor.diagnostics(uri), [], "macro authors see real fragment types");
  assert.deepEqual(
    await editor.diagnostics(callerUri),
    [],
    "caller sees numbers rather than Expr<number>",
  );
  const info = await editor.signatureHelp(callerUri, pos(caller, caller.indexOf(", 2)") + 2));
  const signature = info?.signatures[info.activeSignature ?? 0];
  assert.ok(signature, "a typed caller should have native signature help");
  assert.match(signature.label, /scale\(value: number, factor: number\): number/);
  assert.match(JSON.stringify(signature.documentation), /Scale an input/);
  const doc = signature.parameters?.map((p) => JSON.stringify(p.documentation));
  assert.match(doc?.[0] ?? "", /The input expression/);
  assert.match(doc?.[0] ?? "", /syntax \(unevaluated\)/i);
  assert.match(doc?.[1] ?? "", /The multiplier/);
  assert.match(doc?.[1] ?? "", /constant data/i);
  const wrong = caller.replace("scale(21, 2)", 'scale("oops", 2)');
  await editor.change(callerUri, wrong, 2);
  const error = (await editor.diagnostics(callerUri)).find((d) => d.code === 2345);
  assert.ok(error, "signature erasure must not widen the call to any");
  const bad = wrong.indexOf('"oops"');
  assert.deepEqual(error.range, { start: pos(wrong, bad), end: pos(wrong, bad + '"oops"'.length) });
  const partial = source.replace("shape.fields", "shape.fi");
  await editor.change(uri, partial, 2);
  const start = partial.indexOf("shape.fi") + "shape.".length;
  const list = await editor.completions(uri, pos(partial, start + 2));
  const accepted = accept(partial, list, "fields", start, start + 2);
  assert.equal(accepted, source);
  await editor.change(uri, accepted, 3);
  assert.deepEqual(await editor.diagnostics(uri), []);
  // At the exact boundary of a synthetic wrapper, TS can return a standard
  // word completion without an explicit range. It must still resolve in the
  // splice's builder scope (not as a target property or a generated helper).
  const atBoundary = source.replace("shape.fields.length", "shape.fi");
  await editor.change(uri, atBoundary, 4);
  const boundaryItems = await editor.completions(
    uri,
    pos(atBoundary, atBoundary.indexOf("shape.fi") + "shape.fi".length),
  );
  assert.ok(boundaryItems.items.some((x) => x.label === "fields"));
  // An invalid result contract cannot be called through the old signature or
  // through a more permissive implementation view, even in a live workspace.
  const invalid = source.replace("factor: number): Expr<number>", "factor: number): number");
  await editor.change(uri, invalid, 5);
  await editor.change(callerUri, caller, 3);
  const contract = (await editor.diagnostics(uri)).find((d) =>
    /direct Quote|must return.*Quote/.test(d.message),
  );
  assert.ok(contract, "report the contract error at the original definition");
  const badResult = invalid.indexOf("): number {") + 3;
  assert.deepEqual(contract.range, {
    start: pos(invalid, badResult),
    end: pos(invalid, badResult + "number".length),
  });
  assert.ok(
    (await editor.diagnostics(callerUri)).some((d) => d.code === 2305),
    "caller cannot import an invalid macro",
  );
  assert.equal(didExecute(), false);
});

test("a saved change to an unopened macro updates its open caller via a registered file watch", {
  timeout: 30000,
}, async (t) => {
  const source = [
    'import type { Quote } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function value(): Quote<number> { return quote { 1 }; }",
    "",
  ].join("\n");
  const caller =
    'import { value } from "./definition.tmacro" with {type:"macro"};\n' +
    "export const result: number = value();\n";
  const { editor, callerUri, file, didExecute } = await project(t, source, caller);
  assert.deepEqual(await editor.diagnostics(callerUri), []);
  await editor.changeOnDisk(
    file,
    source.replace("Quote<number>", "Quote<string>").replace("{ 1 }", '{ "one" }'),
  );
  assert.ok(
    (await editor.diagnostics(callerUri)).some((d) => d.code === 2322),
    "the stored macro changed from number to string while its caller stayed open",
  );
  await editor.changeOnDisk(file, source);
  assert.deepEqual(
    await editor.diagnostics(callerUri),
    [],
    "restoring the saved ABI clears the error",
  );
  assert.equal(didExecute(), false);
});

test("an invalid contract never exposes an implementation as its caller view", () => {
  const source = [
    'import type { Quote } from "mprog.ts/meta";',
    'const before = quote { "🌱" };',
    "export function bad(input: string): number { return input.length; }",
  ].join("\r\n");
  const result = transformMacro(source);
  assert.match(result.text, /export\s*\{\s*\}/);
  assert.doesNotMatch(result.text, /\bbad\b|\bbefore\b/);
  assert.deepEqual(
    result.mappings,
    [],
    "invalid canonical module has no editable implementation or helpers",
  );
  assert.ok(
    result.supplemental?.[0]?.text.includes("return input.length"),
    "the author keeps their implementation",
  );
  assert.ok(
    result.diagnostics?.some(
      (d) => /Quote/.test(d.messageText) && source.slice(d.start, d.start + d.length) === "number",
    ),
    "contract error belongs on its original annotation",
  );
});

test("only verbatim text is editable, including the raw spelling of a navigable export", () => {
  const name = String.raw`sc\u0061le`;
  const source = [
    'import type { Quote as Expr } from "mprog.ts/meta";',
    "/** 🌱 */",
    `export function ${name}(value: Expr<number>): Expr<number> {`,
    "  return quote { ~{value} + 1 };",
    "}",
  ].join("\r\n");
  const mapped = transformMacro(source);
  assert.deepEqual(mapped.diagnostics, []);
  for (const view of [mapped, ...(mapped.supplemental ?? [])]) {
    let previousEnd = 0;
    for (const [v, vl, s, sl, kind] of view.mappings) {
      assert.ok(v >= previousEnd && vl > 0 && v + vl <= view.text.length);
      assert.ok(s >= 0 && s + sl <= source.length);
      assert.equal(kind, 0);
      assert.equal(vl, sl);
      assert.equal(view.text.slice(v, v + vl), source.slice(s, s + sl));
      for (const token of ["quote {", "~{"]) {
        const at = source.indexOf(token);
        assert.ok(at < s || at >= s + sl, "a quote/splice delimiter is not an editable TS token");
      }
      previousEnd = v + vl;
    }
  }
  assert.ok(
    mapped.mappings.some(
      ([v, vl, s]) => mapped.text.slice(v, v + vl) === name && s === source.indexOf(name),
    ),
    "escaped export should navigate to the actual source token",
  );
});

test("mapped completions retain string names after filtering mixed reflected fields", {
  timeout: 30000,
}, async (t) => {
  const filter = ".filter(f => f.name !== undefined)";
  const complete = [
    'import {getTypeArg, type Quote} from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function keys<T>(): Quote<string> {",
    "  const t = getTypeArg<T>();",
    "  if (t.finiteRecord) { const finiteKeys: string[] = t.fields.map(f => f.name); void finiteKeys; }",
    `  const words: string[] = t.fields${filter}.map(f => f.name.toUpperCase());`,
    '  return quote { ~{words.join(",")} };',
    "}",
    "",
  ].join("\r\n");
  const caller =
    'import {keys} from "./definition.tmacro" with {type:"macro"}; export const k = keys<{x: number}>();';
  const { editor, uri, didExecute } = await project(t, complete, caller);
  const partial = complete.replace("toUpperCase", "toUp");
  await editor.open(uri, partial, "tmacro");
  const start = partial.indexOf("toUp");
  const items = await editor.completions(uri, pos(partial, start + "toUp".length));
  const applied = accept(partial, items, "toUpperCase", start, start + "toUp".length);
  assert.equal(applied, complete);
  await editor.change(uri, applied, 2);
  assert.deepEqual(
    await editor.diagnostics(uri),
    [],
    "both the filter and finite-record branch must narrow",
  );
  const mixed = applied.replace(filter, "");
  await editor.change(uri, mixed, 3);
  const missing = (await editor.diagnostics(uri)).filter((d) => d.code === 18048);
  const access = mixed.indexOf("f.name.toUpperCase");
  assert.deepEqual(
    missing.map((d) => d.range),
    [{ start: pos(mixed, access), end: pos(mixed, access + "f.name".length) }],
  );
  assert.equal(didExecute(), false);
});

test("a quoted imported macro has native alias completion, declaration and argument diagnostics", {
  timeout: 30000,
}, async (t) => {
  const dependency = [
    'import type { Quote } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function addOne(n: Quote<number>): Quote<number> { return quote { ~{n} + 1 }; }",
  ].join("\r\n");
  const outer = [
    'import { addOne as selected } from "./child.tmacro" with { type: "macro" };',
    'import type { Quote } from "mprog.ts/meta";',
    "export function answer(): Quote<number> { return quote { /* 🦊 */ selected(41) }; }",
  ].join("\r\n");
  const caller =
    'import { answer } from "./definition.tmacro" with {type:"macro"};\nexport const n: number = answer();';
  const { editor, uri, callerUri, file, didExecute } = await project(t, outer, caller, {
    "child.tmacro": dependency,
  });
  await editor.open(uri, outer, "tmacro");
  assert.deepEqual(await editor.diagnostics(uri), []);
  assert.deepEqual(await editor.diagnostics(callerUri), []);
  const start = outer.lastIndexOf("selected");
  const loc = await editor.definitions(uri, pos(outer, start + 3));
  const definitions = Array.isArray(loc) ? loc : [loc].filter((target) => target !== null);
  assert.ok(definitions.length, "a residual call must navigate to the authored dependency");
  const child = new URL("child.tmacro", uri);
  const decl = dependency.indexOf("function addOne") + "function ".length;
  for (const target of definitions) {
    assert.ok(refersToFile(target.uri, fileURLToPath(child)), JSON.stringify(target));
    assert.deepEqual(target.range, {
      start: pos(dependency, decl),
      end: pos(dependency, decl + "addOne".length),
    });
  }
  const partial = outer.replace("selected(41)", "sele(41)");
  await editor.change(uri, partial, 2);
  const completion = await editor.completions(uri, pos(partial, start + "sele".length));
  const completed = accept(partial, completion, "selected", start, start + "sele".length);
  assert.equal(completed, outer);
  const bad = outer.replace("selected(41)", 'selected("four")');
  await editor.change(uri, bad, 3);
  const arg = bad.indexOf('"four"');
  const error = (await editor.diagnostics(uri)).find((item) => item.code === 2345);
  assert.ok(error, "the imported macro's erased numeric parameter is checked in the quote");
  assert.deepEqual(error.range, { start: pos(bad, arg), end: pos(bad, arg + '"four"'.length) });
  assert.equal(await readFile(file, "utf8"), outer);
  assert.equal(await readFile(child, "utf8"), dependency);
  assert.equal(
    didExecute(),
    false,
    "neither editing nor navigation executes the build-time dependency",
  );
});

test("stock LSP requires an explicit assertion annotation and keeps independent errors", {
  timeout: 30000,
}, async (t) => {
  const source = [
    'import type { Quote } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function validator<T>(): Quote<(v: unknown) => asserts v is T> {",
    '  throw new Error("builder invoked during editing");',
    "}",
  ].join("\r\n");
  const caller = [
    'import { validator } from "./definition.tmacro" with {type:"macro"};',
    "type Assert<T> = (v: unknown) => asserts v is T;",
    "declare let input: unknown;",
    "const check = validator<string>();",
    "check(input);",
    "input.toUpperCase();",
    'export const unrelated: number = "oops";',
  ].join("\r\n");
  const { editor, callerUri, file, didExecute } = await project(t, source, caller);
  const before = await editor.diagnostics(callerUri);
  const diagnostic = before.find((d) => d.code === 2775);
  assert.ok(diagnostic);
  assert.deepEqual(diagnostic.range.start, pos(caller, caller.indexOf("check(input)")));
  assert.ok(
    before.some((d) => d.code === 18046),
    "input is still unknown",
  );
  const unrelated = before.find((d) => d.code === 2322);
  assert.ok(unrelated);
  assert.deepEqual(unrelated.range.start, pos(caller, caller.indexOf("unrelated")));
  await editor.change(
    callerUri,
    caller.replace("const check =", "const check: Assert<string> ="),
    2,
  );
  assert.deepEqual(await editor.diagnostics(callerUri), [unrelated]);
  assert.deepEqual(await readFile(fileURLToPath(callerUri)), Buffer.from(caller));
  assert.deepEqual(await readFile(file), Buffer.from(source));
  assert.equal(didExecute(), false);
});

test("a marked imported macro has a genuine build-stage signature, not its application ABI", {
  timeout: 30000,
}, async (t) => {
  const dependency = [
    'import type { Quote } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function child<T>(arg: Quote<T>): Quote<T> { return arg; }",
  ].join("\r\n");
  const outer = [
    'import { child as selected } from "./child.tmacro" with { type: "macro" };',
    'import type { Quote } from "mprog.ts/meta";',
    "export function answer(): Quote<number> {",
    "  const q: Quote<number> = /* 🦊 */ selected<number>(quote {41});",
    "  const alias: typeof selected = selected;",
    "  const specialize: typeof selected<number> = selected<number>;",
    "  const length: typeof selected.length = selected.length;",
    "  const pair = {selected};",
    "  const paired: Quote<number> = pair.selected<number>(q);",
    "  const q2: Quote<number> = specialize(alias<number>(q));",
    "  const ordinary = (selected: (x: number) => number) => selected(1);",
    "  return quote { selected<number>(~{q2}) + ~{ordinary(x => x) + length} + ~{paired} };",
    "}",
  ].join("\r\n");
  const caller =
    'import { answer } from "./definition.tmacro" with {type:"macro"};\nexport const n: number = answer();';
  const { editor, uri, callerUri, file, didExecute } = await project(t, outer, caller, {
    "child.tmacro": dependency,
  });
  await editor.open(uri, outer, "tmacro");
  assert.deepEqual(await editor.diagnostics(uri), []);
  assert.deepEqual(await editor.diagnostics(callerUri), []);
  const member = caller.replace("answer();", "answer.");
  await editor.change(callerUri, member, 2);
  const valueMembers = await editor.completions(callerUri, pos(member, member.length));
  assert.ok(valueMembers.items.some((item) => item.label === "name"));
  assert.ok(valueMembers.items.every((item) => !item.label.includes("$mprog$")));
  await editor.change(callerUri, caller, 3);
  const reference = outer.indexOf("selected<number>");
  const hover = await editor.hover(uri, pos(outer, reference + 3));
  assert.match(JSON.stringify(hover?.contents), /Quote<T>/u);
  assert.deepEqual(hover?.range, {
    start: pos(outer, reference),
    end: pos(outer, reference + "selected".length),
  });
  const defs = await editor.definitions(uri, pos(outer, reference + 3));
  const locations = Array.isArray(defs) ? defs : [defs].filter(Boolean);
  assert.ok(
    locations.some((d) => d && refersToFile(d.uri, fileURLToPath(new URL("child.tmacro", uri)))),
  );
  const partial = outer.replace("selected<number>(quote {41})", "sele<number>(quote {41})");
  await editor.change(uri, partial, 2);
  const completion = await editor.completions(uri, pos(partial, reference + "sele".length));
  assert.equal(
    accept(partial, completion, "selected", reference, reference + "sele".length),
    outer,
  );
  const bad = outer.replace("selected<number>(quote {41})", "selected<number>(41)");
  await editor.change(uri, bad, 3);
  const start = bad.indexOf("(41)") + 1;
  assert.ok(
    (await editor.diagnostics(uri)).some(
      (d) => d.code === 2345 && d.range.start.line === pos(bad, start).line,
    ),
    "the true builder signature rejects raw data in a Quote parameter",
  );
  assert.equal(await readFile(file, "utf8"), outer);
  assert.equal(didExecute(), false);
});

test("same-module builder calls and residual quotes use native opposite signatures", {
  timeout: 30000,
}, async (t) => {
  const source = [
    'import type { Quote } from "mprog.ts/meta";',
    'import "./probe.mjs";',
    "export function local(n: Quote<number>): Quote<number> { return n; }",
    "export function answer(): Quote<number> {",
    "  const saved: Quote<number> = local(quote {3});",
    "  return quote { /* 🦊 */ local(~{saved}) };",
    "}",
  ].join("\r\n");
  const caller =
    'import { answer } from "./definition.tmacro" with {type:"macro"};\nexport const n: number = answer();';
  const { editor, uri, callerUri, didExecute } = await project(t, source, caller);
  await editor.open(uri, source, "tmacro");
  assert.deepEqual(await editor.diagnostics(uri), []);
  assert.deepEqual(await editor.diagnostics(callerUri), []);
  const at = source.lastIndexOf("local(");
  const hover = await editor.hover(uri, pos(source, at + 2));
  assert.match(JSON.stringify(hover?.contents), /\(n: number\) => number/u);
  assert.deepEqual(hover?.range, { start: pos(source, at), end: pos(source, at + "local".length) });
  const definitions = await editor.definitions(uri, pos(source, at + 2));
  const locations = Array.isArray(definitions) ? definitions : [definitions].filter(Boolean);
  const original = source.indexOf("function local") + "function ".length;
  assert.ok(
    locations.some(
      (d) =>
        d &&
        refersToFile(d.uri, fileURLToPath(uri)) &&
        d.range.start.line === pos(source, original).line,
    ),
  );
  const bad = source.replace("local(~{saved})", 'local("bad")');
  await editor.change(uri, bad, 2);
  const badAt = bad.indexOf('"bad"');
  assert.ok(
    (await editor.diagnostics(uri)).some(
      (d) =>
        d.code === 2345 &&
        d.range.start.line === pos(bad, badAt).line &&
        d.range.start.character === pos(bad, badAt).character,
    ),
  );
  assert.equal(didExecute(), false);
});

test("a marked alias qualified as a type retains native namespace syntax and diagnostics", {
  timeout: 30000,
}, async (t) => {
  const child =
    'import type {Quote} from "mprog.ts/meta";export function named():Quote<number>{return quote{1}}';
  const outer = [
    'import {named as selected} from "./child.tmacro" with {type:"macro"};',
    'import type {Quote} from "mprog.ts/meta";',
    "type Missing=selected.DoesNotExist;",
    "export function outer():Quote<number>{const proof:Missing|undefined=undefined;void proof;return selected();}",
  ].join("\r\n");
  const caller =
    'import {outer} from "./definition.tmacro" with{type:"macro"};export const n: number=outer();';
  const { editor, uri, didExecute } = await project(t, outer, caller, { "child.tmacro": child });
  await editor.open(uri, outer, "tmacro");
  const diagnostics = await editor.diagnostics(uri);
  const at = outer.indexOf("DoesNotExist");
  assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics));
  assert.match(diagnostics[0].message, /DoesNotExist/u);
  assert.deepEqual(diagnostics[0].range, {
    start: pos(outer, at),
    end: pos(outer, at + "DoesNotExist".length),
  });
  assert.equal(didExecute(), false);
});

test("native editor casts keep semicolonless host and quoted calls in their statements", {
  timeout: 30_000,
}, async (t) => {
  const source = [
    'import type {Quote} from "mprog.ts/meta";',
    'import "./probe.mjs";',
    'import {child} from "./child.tmacro" with {type:"macro"};',
    "export function local(n: Quote<number>): Quote<number> {return n;}",
    "export function answer(): Quote<number> {",
    "  void 0",
    "  child(quote{1})",
    "  return quote{(() => { const b = 2",
    "    local(b)",
    "    return b })()}",
    "}",
  ].join("\r\n");
  const caller = 'import {answer} from "./definition.tmacro" with {type:"macro"}; answer();';
  const child =
    'import type {Quote} from "mprog.ts/meta"; export function child(n:Quote<number>):Quote<number>{return n;}';
  const { editor, uri, callerUri, didExecute } = await project(t, source, caller, {
    "child.tmacro": child,
  });
  await editor.open(uri, source, "tmacro");
  assert.deepEqual(await editor.diagnostics(uri), []);
  assert.deepEqual(await editor.diagnostics(callerUri), []);
  const bad = source.replace("local(b)", 'local("bad")');
  await editor.change(uri, bad, 2);
  const at = bad.indexOf('"bad"');
  const errors = await editor.diagnostics(uri);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].code, 2345);
  assert.deepEqual(errors[0].range.start, pos(bad, at));
  assert.equal(didExecute(), false);
});
