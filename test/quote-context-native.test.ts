import assert from "node:assert/strict";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, type Snapshot } from "typescript/sync";
import { hostSources, openHostProject } from "../src/host-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";
import {
  authorQuoteContexts,
  contextOwnerAt,
  renderContextRecipe,
  verifyContextBindings,
  verifyContextObservation,
} from "../src/quote-context.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
function witness(source: string) {
  using project = openHostProject(
    hostSources(new Map([["ops.tmacro", meta + source]])),
    "ops.tmacro",
  );
  assert.deepEqual(
    project.program.getSemanticDiagnostics().map((d) => d.code),
    [],
  );
  return [...authorQuoteContexts(project, project.root).values()];
}
test("a missing construction context differs from a widened inferred primitive", () => {
  const [inner, outer] = witness(
    'export function row():Quote<string>{const q=quote{"m"};return quote{~{q}};}',
  );
  assert.equal(inner.C, undefined);
  assert.equal(inner.I?.text, "string");
  assert.equal(outer.C?.text, "string");
  assert.equal(outer.I?.text, "string");
});
test("native peer expands a primitive alias and preserves the rich inferred record", () => {
  const [row] = witness(
    "type Host=number;export function row():Quote<{read():number}>{const q:Quote<{inner:Host;read():number}>=quote{({inner:42,read(){return this.inner}})};return q;}",
  );
  assert.equal(row.unavailable, undefined);
  assert.match(row.C?.text ?? "", /inner:\s*number/u);
  assert.match(row.I?.text ?? "", /inner:\s*number/u);
});
test("the actual inferred payload can exceed its construction target", () => {
  const [row] = witness(
    "export function row():Quote<{extra:number}>{const q=quote{({inner:42,extra:99,read(){return this.inner??0}})} satisfies Quote<{inner?:number;read():number}>;return q;}",
  );
  assert.equal(row.unavailable, undefined);
  assert.doesNotMatch(row.C?.text ?? "", /extra/u);
  assert.match(row.I?.text ?? "", /extra/u);
});
test("a private nominal owner is not an anonymous portable recipe", () => {
  const [row] = witness(
    "class Host{private brand=1;read(){return this.brand}} export function row():Quote<{read():number}>{const q:Quote<{read():number;map(h:Host):number}>=quote{({read(){return 42},map(h){return h.read()}})};return q;}",
  );
  assert.ok(row.unavailable);
});
test("an active builder slot and its shadowed signature-local binder stay distinct", () => {
  const [row] = witness(
    "export function row<T>(v:Quote<T>):Quote<{read():number}>{const q:Quote<{inner:T;read():number;id<T>(x:T):T}>=quote{({inner:~{v},read(){return 42},id<T>(x:T){return x}})};return q;}",
  );
  assert.equal(row.unavailable, undefined);
  assert.deepEqual(row.slots, ["T"]);
  for (const rec of [row.C, row.I]) {
    assert.ok(rec);
    assert.equal(rec.slots.length, 1);
    assert.equal(rec.text.slice(rec.slots[0].start, rec.slots[0].end), "T");
  }
});
test("a captured overload preserves the actual selected callable declaration slot and parameters", () => {
  const [row] = witness(
    'export function row(pick:Quote<{(x:"m"):"A";(x:string):"B"}>):Quote<{read(x:"m"):string}>{const q=quote{({read(x){return ~{pick}(x)}})} satisfies Quote<{read(x:string):string}>;return q;}',
  );
  assert.equal(row.unavailable, undefined);
  const parameter = row.observations.find((o) => o.kind === "parameter");
  const call = row.observations.find((o) => o.kind === "call");
  assert.equal(parameter?.recipes?.[0].text, "string");
  assert.equal(call?.selected, 1);
  assert.equal(call?.recipes?.[0].text, "string");
  assert.equal(call?.recipes?.[1].text, '"B"');
  assert.match(call?.recipes?.[2].text ?? "", /\(x: "m"\): "A"/u);
});
test("widened literal fragments also determine the surrounding authored overload", () => {
  const [q, use] = witness(
    'export function row(pick:Quote<{(x:"m"):"A";(x:string):"B"}>):Quote<string>{const q=quote{"m"};return quote{~{pick}(~{q})};}',
  );
  assert.equal(q.I?.text, "string");
  assert.equal(q.C, undefined);
  assert.equal(use.I?.text, '"B"');
  assert.equal(use.observations.find((o) => o.kind === "call")?.selected, 1);
});
test("an implicit array or tuple keeps its actual native library proof", () => {
  for (const [decl, expr] of [
    ["number[]", "[1,2]"],
    ["[number,string]", '[1,"x"]'],
  ]) {
    const [row] = witness(`export function row():Quote<${decl}>{return quote{${expr}};}`);
    assert.equal(row.unavailable, undefined);
    assert.ok(row.I?.bindings.length);
  }
});

test("native caller peer verifies the selected overload even when return types are identical", () => {
  const [row] = witness(
    'export function row(pick:Quote<{(v:"m"):string;(v:string):string}>):Quote<string>{const q=quote{"m"};return quote{~{pick}(~{q})};}',
  );
  assert.equal(row.I?.text, "string");
  const [, outer] = witness(
    'export function row(pick:Quote<{(v:"m"):string;(v:string):string}>):Quote<string>{const q=quote{"m"};return quote{~{pick}(~{q})};}',
  );
  const call = outer.observations.find((o) => o.kind === "call");
  assert.ok(call?.recipes);
  for (const [arg, expected] of [
    ['"m" as string', true],
    ['"m"', false],
  ] as const) {
    const filename = `${process.cwd()}/selected-fixture.ts`;
    const actual = `pick(${arg})`;
    const code: string = `function pick(v:"m"):string;function pick(v:string):string;function pick(v:string):string{return v}const out=${actual};${call.recipes.map((r, i) => `let peer${i}:${r.text};`).join("")}`;
    using api = new API();
    using snap: Snapshot = api.createSnapshot({
      fileSystem: createProjectFileSystem([[filename, code]]),
      createPrograms: [
        {
          rootFiles: [filename],
          compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
        },
      ],
    });
    const { checker, program } = snap.getProjects()[0];
    const file = program.getSourceFile(filename);
    assert.ok(file);
    assert.deepEqual(
      program.getSemanticDiagnostics().map((d) => d.code),
      [],
    );
    const peers: ast.TypeNode[] = [];
    file.forEachChild(function visit(n) {
      if (
        ast.isVariableDeclaration(n) &&
        ast.isIdentifier(n.name) &&
        n.name.text.startsWith("peer") &&
        n.type
      ) {
        peers.push(n.type);
      }
      n.forEachChild(visit);
    });
    assert.ok(peers.length === call.recipes.length);
    assert.ok(
      peers.every((peer, i) =>
        verifyContextBindings(checker, program, peer, call.recipes?.[i].bindings ?? []),
      ),
    );
    assert.equal(
      verifyContextObservation(
        checker,
        program,
        file,
        code.indexOf(actual) + actual.length - 1,
        call,
        peers,
      ),
      expected,
    );
  }
});
test("native recipe refuses a caller declaration that shadows its authentic built-in", () => {
  const [row] = witness(
    "export function row():Quote<Set<number>>{return quote{new Set<number>()};}",
  );
  assert.ok(row.I);
  for (const shadow of ["", "class Set<T>{ private content!:T; }"]) {
    const filename = `${process.cwd()}/shadow-fixture.ts`;
    const code: string = `export {};${shadow}let peer:${row.I.text};`;
    using api = new API();
    using snap: Snapshot = api.createSnapshot({
      fileSystem: createProjectFileSystem([[filename, code]]),
      createPrograms: [
        {
          rootFiles: [filename],
          compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
        },
      ],
    });
    const { checker, program } = snap.getProjects()[0];
    const file = program.getSourceFile(filename);
    assert.ok(file);
    assert.deepEqual(
      program.getSemanticDiagnostics().map((d) => d.code),
      [],
    );
    const statement = file.statements.at(-1);
    assert.ok(statement && ast.isVariableStatement(statement));
    const node = statement.declarationList.declarations[0].type;
    assert.ok(node);
    assert.equal(verifyContextBindings(checker, program, node, row.I.bindings), !shadow);
  }
});
test("a native transparent local record alias retains its construction meaning without leaking its name", () => {
  const [row] = witness(
    "type Rich={inner:number;read():number};export function row():Quote<{read():number}>{const q:Quote<Rich>=quote{({inner:42,read(){return this.inner}})};return q;}",
  );
  assert.equal(row.unavailable, undefined);
  assert.match(row.C?.text ?? "", /inner:\s*number/u);
  assert.doesNotMatch(row.C?.text ?? "", /Rich/u);
});
test("native reflected primitive data kind retains its transparent union payload", () => {
  const source =
    'import {getTypeArg,type Quote} from "mprog.ts/meta";export function row<T>():Quote<string>{return quote{~{getTypeArg<T>().kind}}}';
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  const [row] = authorQuoteContexts(host, host.root).values();
  assert.equal(row.unavailable, undefined);
  assert.equal(row.C?.text, "string");
  assert.match(row.I?.text ?? "", /"union"/u);
});
test("an optional native call retains the selected signature of the non-nullable callable", () => {
  const [row] = witness(
    "export function row(fn:Quote<((x:number)=>number)|undefined>):Quote<number|undefined>{return quote{~{fn}?.(42)}}",
  );
  assert.equal(row.unavailable, undefined);
  assert.equal(row.observations.find((o) => o.kind === "call")?.selected, 0);
});
test("an unnameable native anonymous class result can carry a root-only construction certificate", () => {
  const [row] = witness(
    "export function row():Quote<new()=>{x:number}>{return quote{class{x=1;}}}",
  );
  assert.equal(row.unavailable, undefined);
  assert.equal(row.rootOnly, "class");
  assert.equal(row.I, undefined);
  assert.match(row.C?.text ?? "", /new\s*\(\)/u);
});
test("an own generated instance witnesses the selected parameter property, not its equal-typed sibling", () => {
  const source = `${meta}export function make():Quote<object>{return quote{
    new (class{constructor(public left:number,private right:number){}
      read(){return this.left+this.right}})(20,22)
  }}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  assert.deepEqual(host.program.getSemanticDiagnostics(), []);
  const [row] = authorQuoteContexts(host, host.root).values();
  assert.equal(row.rootOnly, "instance");
  assert.equal(row.I, undefined);
  const left = row.observations.find((o) => o.classReceiver?.parameterIndex === 0);
  assert.ok(left);
  const file = host.program.getSourceFile(host.root.path);
  assert.ok(file);
  const peer = ast.getTokenAtPosition(file, file.text.indexOf("left:number") + "left:".length);
  assert.ok(ast.isTypeNode(peer) && peer.kind === ast.SyntaxKind.NumberKeyword);
  for (const [access, matches] of [
    ["this.left", true],
    ["this.right", false],
  ] as const) {
    assert.equal(
      verifyContextObservation(host.checker, host.program, file, file.text.indexOf(access), left, [
        peer,
      ]),
      matches,
    );
  }
});
test("an inert outer unknown target differs from both absent and canonical Quote<unknown> contexts", () => {
  const [a, b, c] = witness(
    "export function row():Quote<number>{const q:unknown=quote{42};const other=quote{42};const last:Quote<unknown>=quote{42};return q as Quote<number>;}",
  );
  assert.equal(a.unavailable, undefined);
  assert.equal(a.contextTarget, "unknown");
  assert.equal(a.C, undefined);
  assert.equal(a.I?.text, "number");
  assert.equal(b.contextTarget, "absent");
  assert.equal(c.contextTarget, "quote");
  assert.equal(c.C?.text, "unknown");
});
test("native member optional chains use the native call-chain flag", () => {
  const [row] = witness(
    "export function row(v:Quote<{method(n:number):number}|undefined>):Quote<number|undefined>{return quote{~{v}?.method(42)}}",
  );
  assert.equal(row.unavailable, undefined);
  assert.equal(row.observations.find((o) => o.kind === "call")?.selected, 0);
});
test("a generated local class binder is a native observation owner, not an unavailable host type", () => {
  const [row] = witness(
    "export function row():Quote<number>{return quote{(()=>{class C{n=40;read(x:typeof this.n){return x}}function add(this:C,v:number){return this.read(this.n)+v}return add.call(new C(),2);})()}}",
  );
  assert.equal(row.unavailable, undefined);
  const owner = row.observations.find((o) => o.kind === "owner");
  assert.ok(owner);
  assert.ok(
    row.observations.some((o) =>
      o.recipes?.some((r) => r.locals?.some((l) => l.owner === owner.owner)),
    ),
  );
});

test("fresh same-shaped generated owner copies cannot satisfy each other's native recipe", () => {
  const [row] = witness(
    "export function row():Quote<number>{return quote{(()=>{class C{n=40}function add(this:C,v:number){return this.n+v}return add.call(new C(),2);})()}}",
  );
  const marker = row.observations.find((o) => o.kind === "owner");
  assert.ok(marker?.owner !== undefined);
  const recipe = row.observations
    .flatMap((o) => o.recipes ?? [])
    .find((r) => r.text === "C" && r.locals?.[0].owner === marker.owner);
  assert.ok(recipe);
  const name = "C$macro1";
  const rendered = renderContextRecipe(recipe, [], new Map([[marker.owner, name]]));
  assert.equal(rendered.text, name);
  const filename = `${process.cwd()}/generated-owner-fixture.ts`;
  const code: string =
    "export {};class C$macro1{n=40}class C$macro2{n=40}let peer:C$macro1;let wrong:C$macro2;";
  using api = new API();
  using snap: Snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[filename, code]]),
    createPrograms: [
      {
        rootFiles: [filename],
        compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
      },
    ],
  });
  const { checker, program } = snap.getProjects()[0];
  const file = program.getSourceFile(filename);
  assert.ok(file);
  const owner = contextOwnerAt(file, code.indexOf(name));
  assert.ok(owner);
  const counterpart = contextOwnerAt(file, code.indexOf("C$macro2"));
  assert.ok(counterpart);
  const statement = file.statements.at(-2);
  assert.ok(statement && ast.isVariableStatement(statement));
  const node = statement.declarationList.declarations[0].type;
  assert.ok(node);
  assert.equal(
    verifyContextBindings(
      checker,
      program,
      node,
      rendered.bindings,
      new Map([[marker.owner, owner]]),
    ),
    true,
  );
  assert.equal(
    verifyContextBindings(
      checker,
      program,
      node,
      rendered.bindings,
      new Map([[marker.owner, counterpart]]),
    ),
    false,
  );
});
test("nested no-parentheses new expressions have distinct native observations", () => {
  const [row] = witness(
    "export function row(factory:Quote<new()=>new()=>{tag:number}>):Quote<{tag:number}>{return quote{new new ~{factory}};}",
  );
  assert.equal(row.unavailable, undefined);
  const calls = row.observations.filter((o) => o.kind === "new");
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].offset, calls[1].offset);
});
test("a direct owned residual property distinguishes author post-check receiver type from actual selected context", () => {
  const files = new Map([
    [
      "ops.tmacro",
      'import type {Quote} from "mprog.ts/meta";import {inspect} from "./inspect.tmacro" with {type:"macro"};export function row():Quote<string>{const q=quote{({inner:42,read(){return inspect(this.inner)},extra:99})} satisfies Quote<{inner?:number;read():string}>;return quote{~{q}.read()}}',
    ],
    [
      "inspect.tmacro",
      'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T>(x:Quote<T>):Quote<string>{return quote{~{getTypeArg<T>().kind}}}',
    ],
  ]);
  using host = openHostProject(hostSources(files), "ops.tmacro");
  const [row] = authorQuoteContexts(host, host.root).values();
  assert.equal(row.unavailable, undefined);
  const obs = row.observations.find((o) => o.kind === "receiver");
  assert.ok(obs?.residualProperty);
  const code: string =
    "declare function inspect<T>(x:T):string;const row=(({inner:42,read(){return inspect(this.inner)},extra:99}) as {inner?:number;read():string}) as {inner:number;read():string;extra:number}; const other={inner:99,read(){return inspect(this.inner)}};";
  const filename = `${process.cwd()}/residual-receiver-fixture.ts`;
  using api = new API();
  using snap: Snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[filename, code]]),
    createPrograms: [
      {
        rootFiles: [filename],
        compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
      },
    ],
  });
  const { checker, program } = snap.getProjects()[0];
  const file = program.getSourceFile(filename);
  assert.ok(file);
  assert.deepEqual(
    program.getSemanticDiagnostics().map((d) => d.code),
    [],
  );
  const receiver = contextOwnerAt(file, code.indexOf("read(){"));
  const member = contextOwnerAt(file, code.indexOf("inner:42"));
  const wrongReceiver = contextOwnerAt(file, code.lastIndexOf("read(){"));
  const wrongMember = contextOwnerAt(file, code.lastIndexOf("inner:99"));
  assert.ok(receiver && member && wrongReceiver && wrongMember);
  let construction: ast.TypeNode | undefined;
  function visit(n: ast.Node) {
    if (ast.isAsExpression(n) && n.type.getText().includes("inner?")) {
      construction = n.type;
    }
    n.forEachChild(visit);
  }
  visit(file);
  assert.ok(construction);
  const { receiverOwner, memberOwner } = obs.residualProperty;
  const owners = new Map([
    [receiverOwner, receiver],
    [memberOwner, member],
  ]);
  const offset = code.indexOf("this.inner");
  assert.equal(
    verifyContextObservation(checker, program, file, offset, obs, [], owners, construction),
    true,
  );
  assert.equal(
    verifyContextObservation(
      checker,
      program,
      file,
      offset,
      obs,
      [],
      new Map(owners).set(receiverOwner, wrongReceiver),
      construction,
    ),
    false,
  );
  assert.equal(
    verifyContextObservation(
      checker,
      program,
      file,
      offset,
      obs,
      [],
      new Map(owners).set(memberOwner, wrongMember),
      construction,
    ),
    false,
  );
  assert.equal(verifyContextObservation(checker, program, file, offset, obs, [], owners), false);
});
test("an open generated class receiver uses its real native lexical owner and member type", () => {
  const [outer, inner] = witness(
    "export function row():Quote<number>{return quote{new(class{n=1;f(){return ~{(()=>quote{this.n})()};}})().f()}}",
  );
  assert.equal(outer.unavailable, undefined);
  assert.equal(inner.unavailable, undefined);
  assert.ok(outer.observations.some((o) => o.classConstruction));
  assert.ok(inner.observations.some((o) => o.classReceiver?.memberIndex === 0));
  assert.equal(inner.I?.text, "number");
});
test("generated receiver observations retain the actual native own member and read type", () => {
  const [, inner] = witness(
    "export function row():Quote<number>{return quote{new(class{n=1;f(){return ~{(()=>quote{this.n})()};}})().f()}}",
  );
  const obs = inner.observations.find((o) => o.classReceiver);
  assert.ok(obs?.recipes?.length);
  for (const [fields, expected] of [
    ["n=1", true],
    ["other=1;n=1", false],
    ['n="wrong"', false],
  ] as const) {
    const filename = `${process.cwd()}/receiver-member-fixture.ts`;
    const code: string = `const result=new(class{${fields};f(){return this.n}})().f();let peer:number;`;
    using api = new API();
    using snap: Snapshot = api.createSnapshot({
      fileSystem: createProjectFileSystem([[filename, code]]),
      createPrograms: [
        {
          rootFiles: [filename],
          compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
        },
      ],
    });
    const { checker, program } = snap.getProjects()[0];
    const file = program.getSourceFile(filename);
    assert.ok(file);
    assert.deepEqual(
      program.getSemanticDiagnostics().map((d) => d.code),
      [],
    );
    const statement = file.statements.at(-1);
    assert.ok(statement && ast.isVariableStatement(statement));
    const peer = statement.declarationList.declarations[0].type;
    assert.ok(peer);
    assert.equal(
      verifyContextObservation(checker, program, file, code.indexOf("this.n"), obs, [peer]),
      expected,
    );
  }
});
test("native data-hole witnesses distinguish checked primitive overloads from quoted syntax and retain regular payloads", () => {
  const source = `${meta}export function row(flag:boolean,len:number,syntax:Quote<number>):Quote<number>{const unused=quote statements { let n=~{len}; };return quote{(~{flag?11:22}+~{11}+~{len}+~{syntax})}}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  const data = new Map<number, import("../src/quote-context.ts").QuoteContext>();
  const root = authorQuoteContexts(host, host.root, data);
  assert.equal(root.size, 1);
  assert.deepEqual(
    [...data.values()].map((d) => d.I?.text),
    ["number", "11 | 22", "11", "number"],
  );
  assert.ok([...data.values()].every((d) => d.contextTarget === "data" && !d.C && !d.unavailable));
  assert.equal([...data.values()][2].dataFresh, false);
});
test("ordinary function.call retains the native empty inferred tuple rather than inventing a rest payload", () => {
  const [row] = witness(
    "function local(v:Quote<number>){return quote{(function(this:{n:number}){return ~{v}+1}).call({n:22})};}export function row():Quote<number>{return local(quote{1})}",
  );
  assert.equal(row.unavailable, undefined);
  assert.ok(
    row.observations
      .find((o) => o.kind === "call")
      ?.recipes?.some((r) => r.text.replace(/\s+/gu, "") === "[]"),
  );
});
test("overflow data literals keep native positive and negative identities", () => {
  const source = `${meta}export function row():Quote<number[]>{return quote{[~{1e309},~{-1e309}]}}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  const data = new Map<number, import("../src/quote-context.ts").QuoteContext>();
  const [row] = authorQuoteContexts(host, host.root, data).values();
  assert.equal(row.unavailable, undefined);
  assert.match(row.I?.text ?? "", /1e309/u);
  assert.deepEqual(
    [...data.values()].map((d) => d.I?.text),
    ["1e309", "-1e309"],
  );
  assert.ok([...data.values()].every((d) => !d.unavailable && d.dataFresh === false));
});
test("an inaccessible native type names the genuine unavailable declaration in its diagnostic", () => {
  const [row] = witness(
    "interface Private{v:number}export function row():Quote<{read():Private}>{return quote{({read(){return {v:7}}})}}",
  );
  assert.match(row.unavailable ?? "", /cannot express.*Private.*nameable/iu);
});
test("private native peer names do not collide with decoded escaped lexical identifiers", () => {
  const source =
    meta +
    String.raw`export function row():Quote<number>{const $mprog$\u0063ontext1=1;
// @ts-ignore intentional unresolved name
const ignored=typeof $mprog$\u0063ontext2;
return quote{42};}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  assert.deepEqual(
    host.program.getSemanticDiagnostics().map((d) => d.code),
    [],
  );
  let inserted = "";
  const [row] = authorQuoteContexts(
    {
      ...host,
      withAuthorPeer(file, edits, inspect) {
        inserted = edits.map((e) => e.text).join("");
        return host.withAuthorPeer(file, edits, inspect);
      },
    },
    host.root,
  ).values();
  assert.equal(row.unavailable, undefined);
  assert.doesNotMatch(inserted, /let \$mprog\$context[12]!:/u);
});
test("a native peer must bind the actual inserted declaration, not a same-named substitute elsewhere", () => {
  const source = `${meta}export function row():Quote<number>{return quote{42+1}}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  const [row] = authorQuoteContexts(
    {
      ...host,
      withAuthorPeer(file, edits, inspect) {
        const [first, ...rest] = edits;
        const text =
          first.text.replace("let $mprog$context1!:", "let $mprog$changed1!:") +
          "\nlet $mprog$context1:number;\n";
        assert.notEqual(text, first.text);
        return host.withAuthorPeer(file, [{ ...first, text }, ...rest], inspect);
      },
    },
    host.root,
  ).values();
  assert.ok(row.unavailable, "a native type at another declaration is not the inserted witness");
});
test("demanded quote recovery reports its actual native unsuppressed diagnostic without poisoning unrelated quotes", () => {
  const source = `${meta}export function recovery<T>():Quote<T>{return quote{({
 // @ts-ignore
 n:({}).missing
 })} as unknown as Quote<T>;}
 export function okay():Quote<number>{return quote{42}}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  assert.deepEqual(
    host.program.getSemanticDiagnostics().map((d) => d.code),
    [],
  );
  const [bad, good] = authorQuoteContexts(host, host.root).values();
  assert.match(bad.unavailable ?? "", /TS2339.*missing/u);
  assert.match(bad.at, /ops\.tmacro:3:\d+/u);
  assert.equal(good.unavailable, undefined);
  assert.deepEqual(
    host.program.getSemanticDiagnostics().map((d) => d.code),
    [],
  );
});

test("only a genuine native statement splice admits its contextual Quote constituent", () => {
  const [outer, inner] = witness(
    "export function row():Quote<number>{return quote{(()=>{let n=0;~{quote{++n}};return n;})()}}",
  );
  assert.equal(outer.unavailable, undefined);
  assert.equal(inner.unavailable, undefined);
  assert.equal(inner.contextTarget, "statement");
  assert.equal(inner.C?.text, "unknown");
  assert.equal(inner.I?.text, "number");

  const [notAStatement, returned] = witness(
    'import type {Statements} from "mprog.ts/meta"; function ordinary(value:Quote<unknown>|Statements|readonly Statements[]) {return value;} export function row():Quote<number>{ordinary(quote{42});return quote{1}}',
  );
  assert.ok(notAStatement.unavailable);
  assert.equal(returned.unavailable, undefined);
});

test("selected TypeScript callable recipes bind equal carrier types to their own authored type holes", () => {
  const source = `${meta}import {getTypeArg} from "mprog.ts/meta";export function row<T>():Quote<string>{const a=getTypeArg<T>(), b=getTypeArg<T>();return quote{((_x:~{a}|null,_y:~{b}|null)=>"ok")(null,null)}}`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  const [row] = authorQuoteContexts(host, host.root).values();
  assert.equal(row.unavailable, undefined);
  assert.deepEqual(row.typeSlots, [0, 1]);
  const selected = row.observations.find((o) => o.kind === "call")?.recipes?.at(-1);
  assert.ok(selected);
  assert.deepEqual(
    selected.slots.map((s) => s.name),
    [0, 1],
  );
  const rendered = renderContextRecipe(selected, [
    { name: 0, recipe: { text: "number", origin: { scalar: "number" } } },
    { name: 1, recipe: { text: "string", origin: { scalar: "string" } } },
  ]);
  assert.match(rendered.text, /_x:\s*\(number\)\s*\|\s*null/u);
  assert.match(rendered.text, /_y:\s*\(string\)\s*\|\s*null/u);
  assert.doesNotMatch(rendered.text, /__tmacro/u);

  // Equal static carriers must not let a different authored ordinal supply a token.
  const typeHoles = new Map(host.root.projection.typeHoles);
  const [first, second] = typeHoles.keys();
  const wrong = typeHoles.get(second);
  assert.ok(wrong);
  typeHoles.set(first, wrong);
  const [damaged] = authorQuoteContexts(host, {
    ...host.root,
    projection: { ...host.root.projection, typeHoles },
  }).values();
  assert.ok(damaged.unavailable);
});

test("root and scalar peers print private reflected literal unions at the authentic lexical site", () => {
  const source = `${meta}import {getTypeArg} from "mprog.ts/meta";
    type Kind = "wrong local owner";
    export function read<T>():Quote<string> {
      return quote{~{getTypeArg<T>().fields.find(f=>f.name==="x")?.kind ?? "missing"}};
    }`;
  using host = openHostProject(hostSources(new Map([["ops.tmacro", source]])), "ops.tmacro");
  assert.deepEqual(host.program.getSemanticDiagnostics(), []);
  const data = new Map<number, import("../src/quote-context.ts").QuoteContext>();
  const [root] = authorQuoteContexts(host, host.root, data).values();
  assert.equal(root.unavailable, undefined);
  const [operand] = data.values();
  assert.equal(operand.unavailable, undefined);
  assert.equal(root.C?.text, "string");
  for (const value of [root, operand]) {
    assert.ok(value.I);
    assert.match(value.I.text, /"missing"/u);
    assert.match(value.I.text, /"intersection"/u);
    assert.match(value.I.text, /"unknown"/u);
    assert.doesNotMatch(value.I.text, /Kind|wrong local owner/u);
    assert.deepEqual(value.I.bindings, []);
  }
});

test("only a direct syntax parameter of the owning builder identifies a captured callable", () => {
  const [owned, helper, overloaded] = witness(
    "export function apply(fn:Quote<(x:number)=>number>):Quote<number>{return quote{~{fn}(42)}}" +
      "function internal(fn:Quote<(x:number)=>number>):Quote<number>{return quote{~{fn}(42)}}" +
      "export function overload(fn:Quote<{():number;(x:number):number}>):Quote<number>{return quote{~{fn}(42)}}",
  );
  const formal = (row: typeof owned) => {
    assert.equal(row.unavailable, undefined);
    const call = row.observations.find((o) => o.kind === "call");
    assert.ok(call);
    return call.formal;
  };
  assert.deepEqual(formal(owned), {
    file: "ops.tmacro",
    name: "apply",
    index: 0,
    discarded: false,
  });
  assert.equal(formal(helper), undefined);
  assert.equal(formal(overloaded), undefined);
});
