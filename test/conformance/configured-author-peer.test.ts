import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { peerKey, sealAuthorPeer } from "../../src/author-peer-transport.ts";
import { discoverConfiguredProject } from "../../src/build-worker.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { requireSourceFile } from "../../src/native-project.ts";
import { config, diskProject, ok, tree } from "../support/configured-project.ts";

test("two configured author peers preserve a genuine generic mapped scope without leaking into native publish or the next sibling", (t) => {
  const f = diskProject(t);
  const source = [
    'import type {Quote} from "mprog.ts/meta";',
    'import type {Model} from "@model";',
    "// 🦊 keeps offsets in UTF-16",
    "export function identity<T extends Model>(v: T): Quote<number | string> {",
    "  const stable: T = v;",
    "  void stable;",
    "  return quote { 42 };",
    "}",
    "",
  ].join("\r\n");
  f.write(
    "base.json",
    config(["src/app.ts"], {
      noUnusedLocals: true,
      allowUnreachableCode: false,
      paths: { "@model": ["./src/model.ts"] },
      types: ["edition"],
      typeRoots: ["./author"],
    }),
  );
  f.write("tsconfig.json", { extends: "./base.json" });
  f.write("author/edition/index.d.ts", "interface Ambient {tag: string;}");
  f.write("src/model.ts", "export interface Model extends Ambient {count:number}");
  const original = f.write("src/identity.tmacro", source);
  f.write(
    "src/app.ts",
    'import {identity} from "./identity.tmacro" with {type:"macro"};export const n=identity({tag:"yes", count:0});',
  );
  ok(f.native());
  const outputs = tree(f.path("out"));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const canonical = requireSourceFile(session.base.program, original);
  const target = requireSourceFile(
    session.base.program,
    canonical.supplementalSourceFileNames?.[0] ?? "",
  );
  const fn = target.statements.find(ts.isFunctionDeclaration);
  const first = fn?.body?.statements[0];
  const last = fn?.body?.statements[1];
  assert.ok(fn?.typeParameters?.[0] && first && last);
  const at = first.end;
  assert.equal(session.base.program.getSemanticDiagnostics([target.fileName]).length, 0);
  const inserted =
    "\nlet $mprog$context1!: T; void $mprog$context1;\nlet $mprog$width!: number | string; void $mprog$width;\n";
  const firstProof = session.withAuthorPeer(target, [{ at, text: inserted }], (peer) => {
    assert.equal("emit" in peer, false);
    assert.equal("emit" in peer.program, false);
    const checked = peer.source.statements.find(ts.isFunctionDeclaration);
    const annotation = checked?.body?.statements[1];
    assert.ok(checked?.typeParameters?.[0] && annotation && ts.isVariableStatement(annotation));
    const node = annotation.declarationList.declarations[0];
    assert.ok(node.type);
    assert.equal(
      peer.checker.getTypeFromTypeNode(node.type),
      peer.checker.getTypeAtLocation(checked.typeParameters[0]),
    );
    const width = checked.body?.statements[3];
    const returned = checked.body?.statements.find(ts.isReturnStatement)?.expression;
    assert.ok(width && ts.isVariableStatement(width) && returned && ts.isCallExpression(returned));
    const wide = width.declarationList.declarations[0].type;
    const signature = peer.checker.getResolvedSignature(returned);
    const context = peer.checker.getContextualType(returned);
    assert.ok(wide && context?.isTypeReference());
    assert.equal(signature.declaration?.resolve()?.getSourceFile(), peer.source);
    const declared = peer.checker.getTypeFromTypeNode(wide);
    assert.equal(peer.checker.getTypeArguments(context)[0], declared);
    const inferred = peer.checker.getTypeArgumentsForResolvedSignature(signature)[0];
    assert.ok(
      inferred && inferred !== declared && peer.checker.isTypeAssignableTo(inferred, declared),
    );
    assert.deepEqual(peer.diagnostics(), []);
    assert.equal(peer.source.fileName, target.fileName);
    assert.equal(peer.source.canonicalSourceFileName, canonical.fileName);
    const token = last.getStart() + 1;
    const pos = token + inserted.length;
    assert.deepEqual(
      peer.source.spanMap?.virtualToOriginalPosition(pos),
      target.spanMap?.virtualToOriginalPosition(token),
    );
    assert.equal(
      peer.source.spanMap?.virtualToOriginalPosition(at + 5).fidelity,
      ts.SpanMapFidelity.None,
    );
    return "checked";
  });
  assert.equal(firstProof, "checked");
  const invalid = "\nlet $mprog$context2!: {[K in true]: number}; void $mprog$context2;\n";
  session.withAuthorPeer(target, [{ at, text: invalid }], (peer) => {
    assert.ok(!peer.source.text.includes("$mprog$context1"));
    const start = at + invalid.indexOf("true");
    assert.deepEqual(
      peer.diagnostics().map((d) => [d.code, d.pos, d.end]),
      [[2322, start, start + 4]],
    );
  });
  assert.ok(!target.text.includes("$mprog$context"));
  assert.equal(canonical.originalText, source);
  assert.deepEqual(session.base.program.getSemanticDiagnostics([target.fileName]), []);
  assert.equal(readFileSync(original, "utf8"), source);
  assert.deepEqual(tree(f.path("out")), outputs);
});

test("proof-disabled sessions and native originals cannot be used as supplement handles", (t) => {
  const f = diskProject(t);
  const original = f.write(
    "src/v.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function make():Quote<number>{return quote {1};}',
  );
  f.write("tsconfig.json", config(["src/v.tmacro"]));
  using ordinary = openConfiguredProject(f.cfg, []);
  const origin = requireSourceFile(ordinary.base.program, original);
  const supp = requireSourceFile(
    ordinary.base.program,
    origin.supplementalSourceFileNames?.[0] ?? "",
  );
  assert.throws(
    () =>
      ordinary.withAuthorPeer(
        supp,
        [{ at: 1, text: "\nlet $mprog$context1: number;\n" }],
        () => null,
      ),
    /not enabled/u,
  );
  using worker = openConfiguredProject(f.cfg, [], "author-peers");
  assert.throws(
    () =>
      worker.withAuthorPeer(
        origin,
        [{ at: 1, text: "\nlet $mprog$context1: number;\n" }],
        () => null,
      ),
    /supplement/u,
  );
  assert.throws(
    () =>
      worker.withAuthorPeer(
        supp,
        [{ at: 1, text: "\nlet $mprog$context1: number;\n" }],
        () => null,
      ),
    /supplement/u,
  );
});

test("a native peer cannot introduce another dependency, executable interval, or binding that changes the original lexical scope", (t) => {
  const f = diskProject(t);
  const original = f.write(
    "src/v.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function make():Quote<number>{const already=1;return quote {1};}',
  );
  f.write("src/other.ts", "export interface Other {n:number}");
  f.write("tsconfig.json", config(["src/v.tmacro"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const canonical = requireSourceFile(session.base.program, original);
  const supplement = requireSourceFile(
    session.base.program,
    canonical.supplementalSourceFileNames?.[0] ?? "",
  );
  const at = supplement.statements.find(ts.isFunctionDeclaration)?.body?.statements[0].end;
  assert.ok(at);
  for (const [start, text, reason] of [
    [
      at,
      '\nlet $mprog$context1: import("./other.js").Other;\n',
      /source membership|resolved import/u,
    ],
    [at, '\nthrow new Error("not an annotation");\n', /annotation/u],
    [at, "\nlet already: string;\n", /binding/u],
    [at - 3, "\nlet $mprog$context1: string;\n", /boundary/u],
  ] as const) {
    let used = false;
    assert.throws(
      () =>
        session.withAuthorPeer(supplement, [{ at: start, text }], () => {
          used = true;
        }),
      reason,
    );
    assert.equal(used, false);
  }
  const originalDiagnostics = session.base.program.getSemanticDiagnostics([supplement.fileName]);
  const sentinel = new Error("callback aborted");
  assert.throws(
    () =>
      session.withAuthorPeer(supplement, [{ at, text: "\ntype $mprog$context1=1;\n" }], () => {
        throw sentinel;
      }),
    (e) => e === sentinel,
  );
  session.withAuthorPeer(
    supplement,
    [{ at, text: "\nlet $mprog$context2!: number; void $mprog$context2;\n" }],
    (p) => {
      assert.deepEqual(p.diagnostics(), originalDiagnostics);
      assert.ok(!p.source.text.includes("$mprog$context1"));
    },
  );
});

test("an inherited caller credential cannot activate a private mapper in a normal configured session or the worker's fresh session", (t) => {
  const f = diskProject(t);
  const original = f.write(
    "src/v.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function make():Quote<number>{return quote {1};}',
  );
  f.write("tsconfig.json", config(["src/v.tmacro"]));
  const key = peerKey();
  const env = "MPROG_INTERNAL_AUTHOR_PEER_KEY";
  const old = process.env[env];
  try {
    process.env[env] = key.toString("hex");
    for (const role of [undefined, "author-peers"] as const) {
      using session = openConfiguredProject(f.cfg, [], role);
      assert.equal(process.env[env], key.toString("hex"));
      const src = requireSourceFile(session.base.program, original);
      const supp = requireSourceFile(
        session.base.program,
        src.supplementalSourceFileNames?.[0] ?? "",
      );
      const edits = [{ at: 0, text: "let $mprog$context1: number;\n" }];
      const overlay = sealAuthorPeer(
        key,
        {
          file: src.fileName,
          config: session.base.configFileName ?? "",
          supplement: supp.fileName,
        },
        src.originalText,
        src.text,
        supp.text,
        edits,
      );
      using sibling = session.open([[src.fileName, overlay]]);
      const checked = requireSourceFile(session.select(sibling).program, supp.fileName);
      assert.ok(!checked.text.includes(edits[0].text));
      assert.equal(checked.originalText, overlay);
    }
  } finally {
    if (old === undefined) {
      delete process.env[env];
    } else {
      process.env[env] = old;
    }
  }
});

test("an outer annotation after a block does not move that block's closing boundary for an inner witness", (t) => {
  const f = diskProject(t);
  const src = f.write(
    "src/v.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function make():Quote<number>{ {const x=1; void x;} return quote{1};}',
  );
  f.write("tsconfig.json", config(["src/v.tmacro"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const original = requireSourceFile(session.base.program, src);
  const target = requireSourceFile(
    session.base.program,
    original.supplementalSourceFileNames?.[0] ?? "",
  );
  const block = target.statements.find(ts.isFunctionDeclaration)?.body?.statements[0];
  assert.ok(block && ts.isBlock(block));
  const inner = block.statements[0].end;
  session.withAuthorPeer(
    target,
    [
      { at: inner, text: "\nlet $inner!: typeof x; void $inner;\n" },
      { at: block.end, text: "\nlet $outer!: number; void $outer;\n" },
    ],
    (peer) => {
      assert.deepEqual(peer.diagnostics(), []);
    },
  );
  assert.throws(
    () =>
      session.withAuthorPeer(
        target,
        [
          {
            at: inner,
            text: "\nlet $hidden!: { [K in\n// @ts-ignore\ntrue]: number }; void $hidden;\n",
          },
        ],
        () => false,
      ),
    /suppression/u,
  );
});

test("positional project discovery never forwards an inherited author-peer credential to its native mapper", async (t) => {
  const f = diskProject(t);
  const entry = f.write("src/app.ts", 'import "./v.tmacro";');
  f.write("src/v.tmacro", "export const value=1;");
  f.write("tsconfig.json", {
    ...config(["src/app.ts"]),
    contentMappers: [{ package: "probe-mapper", extensions: [".tmacro"] }],
  });
  f.write("node_modules/probe-mapper/package.json", {
    name: "probe-mapper",
    version: "1.0.0",
    type: "module",
    typescript: {
      contentMapper: { exec: ["node", "mapper.mjs"], extensions: [".tmacro"], compilerOptions: [] },
    },
  });
  const observed = f.path("discovery.txt");
  const mapperURL = new URL("../../dist/mapper.js", import.meta.url).href;
  f.write(
    "node_modules/probe-mapper/mapper.mjs",
    `import {writeFileSync} from "node:fs";import {serveMapper} from ${JSON.stringify(mapperURL)};writeFileSync(${JSON.stringify(observed)},process.env.MPROG_INTERNAL_AUTHOR_PEER_KEY===undefined?"disabled":"enabled");serveMapper();`,
  );
  const env = "MPROG_INTERNAL_AUTHOR_PEER_KEY";
  const previous = process.env[env];
  try {
    process.env[env] = "0".repeat(64);
    assert.ok((await discoverConfiguredProject(entry)).endsWith("tsconfig.json"));
    assert.equal(readFileSync(observed, "utf8"), "disabled");
    assert.equal(process.env[env], "0".repeat(64));
  } finally {
    if (previous === undefined) {
      delete process.env[env];
    } else {
      process.env[env] = previous;
    }
  }
});

for (const [label, body, diagnostic, position, name] of [
  ["unresolved native type", "const bad:Missing=1; void bad;", 2304, 1, "Missing"],
  [
    "suppressed Unicode-escaped unresolved type",
    "// @ts-ignore\nconst bad:\\u004dissing=1;\nvoid bad;",
    0,
    1,
    "Missing",
  ],
] as const) {
  test(`a peer binder cannot repair an authored ${label}`, (t) => {
    const f = diskProject(t);
    const src = f.write(
      "src/v.tmacro",
      'import type {Quote} from "mprog.ts/meta";\nexport function make():Quote<number>{\n' +
        body +
        "\nreturn quote {1};}",
    );
    f.write("tsconfig.json", config(["src/v.tmacro"]));
    using session = openConfiguredProject(f.cfg, [], "author-peers");
    const c = requireSourceFile(session.base.program, src);
    const target = requireSourceFile(
      session.base.program,
      c.supplementalSourceFileNames?.[0] ?? "",
    );
    const stmt = target.statements.find(ts.isFunctionDeclaration)?.body?.statements[position];
    assert.ok(stmt);
    const codes = session.base.program.getSemanticDiagnostics([target.fileName]).map((d) => d.code);
    assert.deepEqual(codes, diagnostic ? [diagnostic] : []);
    assert.throws(
      () =>
        session.withAuthorPeer(
          target,
          [{ at: stmt.end, text: `\ntype ${name}=number;\n` }],
          () => true,
        ),
      /original.*diagnostic|binding/u,
    );
    assert.deepEqual(
      session.base.program.getSemanticDiagnostics([target.fileName]).map((d) => d.code),
      codes,
    );
  });
}

for (const [label, directive, where, refusal] of [
  ["the original line directive would move onto the witness", "// @ts-ignore", "start", true],
  ["a witness would share the suppressed original line", "// @ts-ignore", "same-line", true],
  ["a block directive would move to the witness", "/* @ts-ignore */", "start", true],
  [
    "ordinary explanatory comment text is not a line directive",
    "// Example: @ts-ignore is discouraged.",
    "start",
    false,
  ],
  ["a filewide suppression hides all original checking", "// @ts-nocheck", "later", true],
  [
    "an unrelated genuine directive keeps its original native target",
    "// @ts-ignore",
    "later",
    false,
  ],
  ["literal directive text is not a diagnostic directive", 'void "@ts-ignore";', "start", false],
] as const) {
  test(`a native authoring witness is unsuppressed: ${label}`, (t) => {
    const f = diskProject(t);
    const head = directive === "// @ts-nocheck" ? directive + "\n" : "";
    const prefix = head ? "" : directive + "\n";
    const src = f.write(
      "src/v.tmacro",
      head +
        'import type {Quote} from "mprog.ts/meta";\nexport function make():Quote<number>{\nconst stable=1;\n' +
        prefix +
        "void stable;\nconst other=stable;\nvoid other;\nreturn quote {1};}",
    );
    f.write("tsconfig.json", config(["src/v.tmacro"]));
    using session = openConfiguredProject(f.cfg, [], "author-peers");
    const c = requireSourceFile(session.base.program, src);
    const target = requireSourceFile(
      session.base.program,
      c.supplementalSourceFileNames?.[0] ?? "",
    );
    const body = target.statements.find(ts.isFunctionDeclaration)?.body;
    const stable = body?.statements.find((s) => s.getText() === "void stable;");
    const later = body?.statements.find((s) => s.getText() === "void other;");
    assert.ok(stable && later);
    assert.deepEqual(session.base.program.getSemanticDiagnostics([target.fileName]), []);
    let at = stable.getStart();
    if (where === "same-line") {
      at = stable.end;
    }
    if (where === "later") {
      at = later.end;
    }
    const text =
      (where === "same-line" ? " " : "\n") + "let $w!: {[K in true]: number}; void $w;\n";
    const inspect = () =>
      session.withAuthorPeer(target, [{ at, text }], (p) => p.diagnostics().map((d) => d.code));
    if (refusal) {
      assert.throws(inspect, /suppression/u);
    } else {
      assert.deepEqual(inspect(), [2322]);
    }
  });
}

test("an unchanged diagnostic in another configured source is not mistaken for an annotation diagnostic", (t) => {
  const f = diskProject(t);
  const src = f.write(
    "src/v.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function make():Quote<number>{const value=1; return quote{1};}',
  );
  f.write("src/deferred.ts", "export const error:string=42;");
  f.write("tsconfig.json", config(["src/v.tmacro", "src/deferred.ts"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const c = requireSourceFile(session.base.program, src);
  const target = requireSourceFile(session.base.program, c.supplementalSourceFileNames?.[0] ?? "");
  const at = target.statements.find(ts.isFunctionDeclaration)?.body?.statements[0].end;
  assert.ok(at);
  const original = session.base.program.getSemanticDiagnostics();
  assert.deepEqual(
    original.map((d) => [d.code, d.fileName?.endsWith("/deferred.ts")]),
    [[2322, true]],
  );
  session.withAuthorPeer(
    target,
    [{ at, text: "\nlet $w!: {[K in true]:number}; void $w;\n" }],
    (p) => {
      assert.deepEqual(
        p.diagnostics().map((d) => [d.code, d.fileName]),
        [[2322, c.fileName]],
      );
    },
  );
  assert.deepEqual(session.base.program.getSemanticDiagnostics(), original);
});
