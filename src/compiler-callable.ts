import * as ts from "typescript/ast";
import {
  type API,
  type Checker,
  NodeBuilderFlags,
  SignatureKind,
  type Snapshot,
  SymbolFlags,
} from "typescript/sync";
import { portableTypeRecipe, retainsCallableIdentity } from "./compiler-result.ts";
import { firstProject, type ProjectSelector } from "./native-project.ts";

/** A native type query is erased. A runtime typeof expression is not. */
export function owningTypeQuery(identifier: ts.Identifier): ts.TypeQueryNode | undefined {
  let name: ts.EntityName = identifier;
  while (ts.isQualifiedName(name.parent) && name.parent.left === name) {
    name = name.parent;
  }
  return ts.isTypeQueryNode(name.parent) && name.parent.exprName === name ? name.parent : undefined;
}

export interface CallableUse {
  readonly local: ts.Identifier;
  readonly query: ts.TypeQueryNode;
  readonly importStart: number;
}

interface Witness {
  readonly use: CallableUse;
  readonly declaration: ts.Node;
  readonly probe: string;
  readonly type: string;
}
function callableWitnesses(
  api: API,
  checker: Checker,
  uses: readonly CallableUse[],
  reserved: ReadonlySet<string>,
): Witness[] {
  const locals = new Set<string>();
  const probes: Witness[] = [];
  let serial = 0;
  for (const use of uses) {
    if (locals.has(use.local.text)) {
      continue;
    }
    locals.add(use.local.text);
    const type = checker.getTypeAtLocation(use.local);
    const signatures = checker.getSignaturesOfType(type, SignatureKind.Call);
    const sig = signatures[0];
    const declaration = sig?.declaration?.resolve();
    if (signatures.length !== 1 || checker.isUnknownSignature(sig) || !declaration) {
      throw new Error("Cannot preserve the marked function's public callable signature");
    }
    const node = checker.signatureToSignatureDeclaration(
      sig,
      ts.SyntaxKind.FunctionType,
      use.local,
      NodeBuilderFlags.NoTruncation,
    );
    if (!node || !portableTypeRecipe(node)) {
      throw new Error("Cannot preserve the erased macro callable with application-visible types");
    }
    let probe: string;
    do {
      probe = `__mprog_callable_${serial++}`;
    } while (
      reserved.has(probe) ||
      checker.resolveName(
        probe,
        SymbolFlags.Value | SymbolFlags.Type | SymbolFlags.Alias,
        use.local,
      )
    );
    probes.push({ use, declaration, probe, type: api.printer.printNode(node) });
  }
  return probes;
}

const ambientCallable = (name: string, type: string) => `declare const ${name}: ${type};`;

/** Original import and check-only ambient callable coexist in this checker. */
function verifiesCallable(checker: Checker, file: ts.SourceFile, { use, probe }: Witness): boolean {
  const value = SymbolFlags.Value | SymbolFlags.Alias;
  const a = checker.resolveName(use.local.text, value, file);
  const b = checker.resolveName(probe, value, file);
  return (
    !!a &&
    !!b &&
    retainsCallableIdentity(
      checker,
      checker.getTypeOfSymbolAtLocation(a, file),
      checker.getTypeOfSymbolAtLocation(b, file),
      file,
    )
  );
}

interface CallableFile {
  readonly source: ts.SourceFile;
  readonly uses: readonly CallableUse[];
  readonly reserved: ReadonlySet<string>;
}

/** Certify proposed ambient declarations without changing caller lookups.
 * Then use the original import's local spelling so existing type queries
 * (including local type arguments) need no textual substitution. */
export function erasedCallableDeclarations(
  api: API,
  checker: Checker,
  files: readonly CallableFile[],
  open: (overlays: ReadonlyMap<string, string>) => Snapshot,
  checkedText: (source: ts.SourceFile) => string | undefined,
  at: (source: ts.Node, message: string) => Error,
  certified: (use: CallableUse, declaration: ts.Node) => void,
  select: ProjectSelector = firstProject,
) {
  const result = new Map<string, Map<number, string>>();
  const overlays = new Map<string, string>();
  const pending = files.flatMap(({ source, uses, reserved }) => {
    if (!uses.length) {
      return [];
    }
    let witnesses: Witness[];
    try {
      witnesses = callableWitnesses(api, checker, uses, reserved);
    } catch (e) {
      throw at(uses[0].query, e instanceof Error ? e.message : String(e));
    }
    let text = (checkedText(source) ?? source.text) + "\n";
    const ranges = witnesses.map((w) => {
      const start = text.length;
      text += ambientCallable(w.probe, w.type) + "\n";
      return { w, start, end: text.length };
    });
    overlays.set(source.fileName, text);
    return [{ source, ranges }];
  });
  if (!pending.length) {
    return result;
  }
  using snapshot = open(overlays);
  const project = select(snapshot);
  for (const { source, ranges } of pending) {
    const checked = project.program.getSourceFile(source.fileName);
    if (!checked) {
      throw at(ranges[0].w.use.query, "Cannot rebind this erased macro callable");
    }
    const diagnostics = [
      ...project.program.getSyntacticDiagnostics(checked.fileName),
      ...project.program.getSemanticDiagnostics(checked.fileName),
    ];
    const edits = new Map<number, string>();
    for (const { w, start, end } of ranges) {
      const issue = diagnostics.find((d) => start <= d.pos && d.pos < end);
      if (issue || !verifiesCallable(project.checker, checked, w)) {
        throw at(
          w.use.query,
          "Cannot preserve the erased macro callable with application-visible types" +
            (issue ? `: TS${issue.code}: ${issue.text}` : ""),
        );
      }
      certified(w.use, w.declaration);
      edits.set(
        w.use.importStart,
        (edits.get(w.use.importStart) ?? "") +
          "\n" +
          ambientCallable(w.use.local.getText(), w.type),
      );
    }
    result.set(source.fileName, edits);
  }
  return result;
}
