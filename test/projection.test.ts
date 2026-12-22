import assert from "node:assert/strict";
import test from "node:test";
import * as ast from "typescript/ast";
import { API } from "typescript/sync";
import { lowerMacro, originalRange, projectMacro } from "../src/projection.ts";

test("maps editor edits, including after surrogate pairs, to unchanged source", () => {
  const source =
    "/* 😀 */ export function get(n: number) { return quote { (p: Person) => p.name.slice(0, ~{n}) }; }";
  const p = projectMacro(source);
  assert.deepEqual(p.diagnostics, []);
  const generated = p.text.indexOf("p.name");
  const span = p.spans.find(
    (s) => s.generatedStart <= generated && generated < s.generatedStart + s.length,
  );
  assert.ok(span, "the native token must map to its original source");
  assert.equal(span.sourceStart + generated - span.generatedStart, source.indexOf("p.name"));
  assert.equal(span.stage, 1);
  for (const s of p.spans) {
    assert.equal(
      p.text.slice(s.generatedStart, s.generatedStart + s.length),
      source.slice(s.sourceStart, s.sourceStart + s.length),
    );
  }
});
test("safely copies strings, regexes, comments and template chunks but visits template substitutions", () => {
  const source =
    // biome-ignore lint/suspicious/noTemplateCurlyInString: The reader must see the interpolation marker unchanged inside this fixture.
    'const x = "quote { ignored }"; /* quote { } */ const f = () => quote { [ /[}~{]/u, `raw quote { ~{ ${~{x}} }`, "~{x}" ] };';
  const p = projectMacro(source);
  assert.equal(p.quotes.length, 1);
  assert.equal(p.quotes[0].holes.length, 1);
  assert.deepEqual(p.diagnostics, []);
});
test("projects nested quote/splice stages without consuming surrounding braces", () => {
  const src = "const q = quote { (x: number) => ~{[1].map(n => quote { x + ~{n} })[0]!} };";
  const p = projectMacro(src);
  assert.equal(p.quotes.length, 2);
  assert.equal(p.quotes[0].holes.length, 1);
  assert.equal(p.quotes[1].holes.length, 1);
  for (const [piece, stage] of [
    ["x +", 1],
    ["n =>", 0],
    ["(x:", 1],
  ] as const) {
    const pos = src.indexOf(piece);
    assert.ok(
      p.spans.some(
        (s) => s.sourceStart <= pos && pos < s.sourceStart + s.length && s.stage === stage,
      ),
      piece,
    );
  }
});
test("the TS body shape distinguishes expression and statement fragments and splice positions", () => {
  const src =
    "const q = quote { function ~{id}(o: unknown): asserts o is ~{typ}[] { if (true) { ~{checks}; } } }; const q2=quote { if (false) throw 42; };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes.map((q) => q.kind),
    ["expr", "stmt"],
  );
  assert.deepEqual(
    p.quotes[0].holes.map((h) => h.category),
    ["ident", "type", "stmt"],
  );
});
test("incomplete delimiters get localized diagnostics and preserve the member-access prefix", () => {
  const src = "export const q=quote { (x: Person)=>x.na";
  const p = projectMacro(src);
  assert.ok(p.text.includes("x.na"));
  assert.equal(p.diagnostics[0]?.start, src.indexOf("quote"));
  assert.throws(() => lowerMacro(src), /unclosed|unterminated/i);
});
test("lowering never rewrites a name by spelling: symbol edits and the injected runtime are explicit", () => {
  const src =
    'function f<T>(n:number){const t=Reflect.getTypeArg<T>(); const b=~n; return quote { [~{n}, "Reflect.getTypeArg<T>()", /[}]/] };}';
  assert.ok(
    lowerMacro(src).includes("const t=Reflect.getTypeArg<T>()"),
    "a local Reflect is ordinary TypeScript",
  );
  const call = "Reflect.getTypeArg<T>()";
  const start = src.indexOf(call);
  const res = lowerMacro(src, {
    runtimeName: "localRt",
    edits: [{ start, end: start + call.length, text: 'localRt.getTypeArg("T")' }],
  });
  assert.match(res, /localRt\.getTypeArg\("T"\)/);
  assert.match(res, /localRt\.quote\(/);
  assert.match(res, /const b=~n/);
  assert.ok(res.includes("Reflect.getTypeArg<T>()"));
});
test("implementationEnd excludes every synthetic ambient helper, even at EOF", () => {
  const p = projectMacro("export const f=()=>quote { 42 }");
  assert.ok(p.text.slice(0, p.implementationEnd).endsWith("))"));
  assert.ok(!p.text.slice(0, p.implementationEnd).includes("declare namespace Reflect"));
});
test("quote in a declaration name is ordinary TypeScript", () => {
  const src =
    "interface quote { value: number } class Other { quote() {} } const make = () => quote { 3 };";
  assert.equal(projectMacro(src).quotes.length, 1);
});
test("a regexp after a statement block is distinct from division after an object literal", () => {
  const src =
    "const f=()=>quote { (()=>{ if (true) {} /[}]/.test('}'); const n = +{} / 3; return ~{3}; })() };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.quotes[0].end, src.lastIndexOf("}") + 1);
  assert.equal(p.quotes[0].holes.length, 1);
});

test("complete native parses distinguish trailing punctuation from statement boundaries", () => {
  const p = projectMacro(
    "const a=quote { {value:1}; /* end */ }; const b=quote statements { f(); }; const c=quote { f();; };",
  );
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes.map((q) => q.kind),
    ["expr", "stmt", "stmt"],
  );
  const run = (source: string) =>
    Function(
      "__rt",
      lowerMacro("return " + source),
    )({ quote: (kind: string, chunks: string[]) => [kind, chunks.join("")] });
  assert.deepEqual(run("quote { 21 * 2; // end\n}"), ["expr", " 21 * 2  // end\n"]);
});

test("native grammar picks the slash goal inside a quote, not in the superficially similar TS block", () => {
  const expr = "const a = quote { function f(){} / ~{n} };";
  const stmt = "const a = quote { function f(){} /[}]/.test('}'); ~{work}; };";
  for (const [src, kind] of [
    [expr, "expr"],
    [stmt, "stmt"],
  ] as const) {
    const p = projectMacro(src);
    assert.deepEqual(p.diagnostics, []);
    assert.equal(p.quotes[0]?.kind, kind);
    assert.equal(p.quotes[0]?.end, src.lastIndexOf("}") + 1);
    assert.equal(p.quotes[0]?.holes.length, 1);
  }
});

test("only contiguous holes, not spaced or commented unary-not, change the native operand", () => {
  const src = "const q=quote { [~ {x:2}, ~/* note */{x:4}, ~{n}] };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes[0]?.holes.map((h) => src.slice(h.start, h.end)),
    ["~{n}"],
  );
});

test("a native recovery tree never becomes executable; error locations stay in the original source", () => {
  for (const code of [
    "quote { 1 + }",
    "quote statements { const x=; }",
    "quote { ~{} }",
    "quote { ~{n;} }",
    "quote { [1, }",
  ]) {
    const src = "/*🌲*/ const q=" + code + ";";
    const p = projectMacro(src);
    assert.ok(
      p.diagnostics.some((d) => d.start >= src.indexOf("{") && d.start <= src.length),
      code,
    );
    assert.throws(() => lowerMacro(src), SyntaxError, code);
  }
});

test("a slash after a completed declaration belongs to a regexp; carried quote markers do not leak out", () => {
  for (const decl of ["function finished() {}", "class Finished {}", "if (true) {}"]) {
    const src = decl + " /[quote { }]/u.test('ok'); const x = quote { 1 };";
    const p = projectMacro(src);
    assert.deepEqual(p.diagnostics, []);
    assert.deepEqual(
      p.quotes.map((q) => src.slice(q.start, q.end)),
      ["quote { 1 }"],
    );
  }
});

test("quote begins like an ordinary identifier after ASI, regardless of witness scaffolding", () => {
  const src = "sideEffect()\nquote { 42 }\nsideEffect()\nquote { function ~{ident}() {} }";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.quotes.length, 2);
  for (const line of p.text
    .slice(0, p.implementationEnd)
    .split("\n")
    .filter((line) => line.includes("()=>{"))) {
    assert.doesNotMatch(line, /^\(/, "a synthesized call must not eat the previous statement");
  }
});

test("a comma expression in a splice is still one helper operand", () => {
  const original = "const q = quote { 1 + ~{before(), 42} };";
  const p = projectMacro(original);
  assert.deepEqual(p.diagnostics, []);
  assert.match(p.text, /expr\(\(before\(\), 42/);
});

test("zero-width edits cannot target either side of a synthetic seam", () => {
  const source = "const q=quote { 42 };";
  const p = projectMacro(source);
  const first = p.spans[0];
  const seam = first.generatedStart + first.length;
  assert.equal(originalRange(p, seam, 0), undefined);
  assert.equal(originalRange(p, seam, -1), undefined);
  assert.equal(originalRange(p, 0.5, 1), undefined);
  assert.equal(originalRange(p, 0, Infinity), undefined);
  assert.deepEqual(originalRange(p, 0, 0), { start: 0, end: 0 });
  assert.deepEqual(originalRange(p, p.implementationEnd, 0), {
    start: source.length,
    end: source.length,
  });
  const raw = p.text.indexOf("42");
  assert.deepEqual(originalRange(p, raw, 2), {
    start: source.indexOf("42"),
    end: source.indexOf("42") + 2,
  });
});

test("escaped identifiers cannot impersonate a helper or a position-keyed hole", () => {
  const src = String.raw`const __tmacr\u006f_quote = 0; const x = 1; const v=quote { x + ~{x} };`;
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.ok(p.text.includes("declare function __tmacro__quote<"));
  assert.deepEqual(
    p.quotes[0]?.holes.map((h) => h.category),
    ["expr"],
  );
});

test("only an actual statement-list element can receive a sequence", () => {
  const src =
    "const q = quote statements { if (ready) ~{action}; else skip(); for (;;) ~{action}; while (ready) { ~{actions}; } };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes[0]?.holes.map((h) => h.category),
    ["expr", "expr", "stmt"],
  );
});

test("a parseable sentinel name is not proof of a complete expression slot", () => {
  for (const body of [
    "const { ~{key}: item } = value;",
    "done: while (true) { break ~{label}; }",
    "type X = typeof ~{operand};",
    "type X = Namespace.~{member};",
  ]) {
    const src = "const q=quote statements { " + body + " };";
    const p = projectMacro(src);
    assert.ok(
      p.diagnostics.some((d) => d.start === src.indexOf("~{")),
      body,
    );
    assert.throws(() => lowerMacro(src), SyntaxError, body);
  }
});

test("punctuation can touch a keyword without merging it with a generated operand", () => {
  const src = "const q=quote { (value: unknown)=>typeof~{some} };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.doesNotMatch(p.text, /typeof__tmacro_/);
  assert.equal(p.quotes[0]?.holes[0]?.category, "expr");
});

test("constructing a spliced constructor projects new against the constructor, not the helper", () => {
  const p = projectMacro("const q=quote { new ~{ctor}(42) };");
  assert.deepEqual(p.diagnostics, []);
  using api = new API();
  using lease = api.createSourceFile("view.ts", p.text.slice(0, p.implementationEnd));
  const constructors: ast.NewExpression[] = [];
  function walk(n: ast.Node) {
    if (ast.isNewExpression(n)) {
      constructors.push(n);
    }
    n.forEachChild(walk);
  }
  walk(lease.sourceFile);
  assert.equal(constructors.length, 1);
  const ctor = constructors[0];
  assert.equal(ctor.arguments?.[0]?.getText(), "42");
  assert.ok(
    ast.isParenthesizedExpression(ctor.expression) &&
      ast.isCallExpression(ctor.expression.expression),
    "the type-checking helper computes the value; new does not construct that helper",
  );
});

test("an earlier quote can change a later slash's native lexical goal", () => {
  const src = "const k = quote { 8 } / quote { 2 };";
  // A parse of the raw extension text sees a recovery statement block and a
  // regexp, not a quotient. Reusing this provisional decision would lose RHS.
  using api = new API();
  using before = api.createSourceFile("raw.ts", src);
  const regex: string[] = [];
  function visit(n: ast.Node) {
    if (ast.isRegularExpressionLiteral(n)) {
      regex.push(n.getText());
    }
    n.forEachChild(visit);
  }
  visit(before.sourceFile);
  assert.deepEqual(regex, ["/ quote { 2 }"]);
  const view = projectMacro(src);
  assert.deepEqual(view.diagnostics, []);
  assert.deepEqual(
    view.quotes.map((r) => src.slice(r.start, r.end)),
    ["quote { 8 }", "quote { 2 }"],
  );
  const result = Function(
    "__rt",
    lowerMacro(src) + "; return k;",
  )({
    quote: (_kind: string, chunks: string[]) => Number(chunks[0]),
  });
  assert.equal(result, 4);
});
