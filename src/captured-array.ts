import * as ts from "typescript/ast";
import { type Checker, NodeBuilderFlags, type Snapshot } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { type Atom, arrayFacts } from "./capture-evidence.ts";
import type { CapturedExpression } from "./capture-types.ts";
import { callAt, unsuppressedText } from "./compiler-proof.ts";
import { portableTypeRecipe, retainsConstructionIdentity } from "./compiler-result.ts";
import { firstProject, requireSourceFile } from "./native-project.ts";
import { nativeIdentifierNames } from "./quote-context.ts";
import { statementList } from "./statement-list.ts";

/** Only this native binding receipt and the ledger's occurrence anchors survive. */
export interface ArrayProof {
  retained?: true;
  receipt?: CapturedExpression;
  bindings: Atom[];
}

export type OpenPeer = (text: string) => Snapshot;

export function sameAtom(a: Atom, b: Atom) {
  return typeof a === "string" || typeof b === "string"
    ? a === b
    : a.relative === b.relative && a.kind === b.kind;
}

export interface ArrayCheck {
  readonly node: ts.ArrayLiteralExpression;
  readonly donor?: { call: ts.CallExpression; index: number };
  readonly proof: ArrayProof;
  readonly anchor: (d: ts.Node, position: number) => Atom;
  readonly atoms: readonly Atom[];
}

function insertion(n: ts.Node) {
  for (let p: ts.Node | undefined = n; p; p = p.parent) {
    if (ts.isStatement(p) && statementList(p)) {
      return p.pos;
    }
  }
}

/** Bind unaliased types in the actual lexical scopes in one private revision.
 * Donors are certified before the result witness can recontextualize them.
 * No probe is added to the source ledger or the emitted application. */
export function checkArrays(
  ledger: CaptureLedger,
  source: ts.SourceFile,
  checker: Checker,
  checks: readonly ArrayCheck[],
  open: OpenPeer,
  print?: (node: ts.TypeNode) => string,
): Set<ArrayCheck> {
  const valid = new Set<ArrayCheck>();
  if (!checks.length) {
    return valid;
  }
  const reserved = nativeIdentifierNames(source);
  const text = unsuppressedText(source) ?? source.text;
  let id = 0;
  const plans = checks
    .flatMap((check) => {
      const at = insertion(check.node);
      if (at === undefined) {
        return [];
      }
      let spelling = check.proof.receipt?.text;
      if (print) {
        const candidate = checker.typeToTypeNode(
          checker.getTypeAtLocation(check.node),
          check.node,
          NodeBuilderFlags.NoTruncation | NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope,
        );
        spelling = candidate && portableTypeRecipe(candidate) ? print(candidate).trim() : undefined;
      }
      if (!spelling) {
        return [];
      }
      let name: string;
      do {
        name = `$mprog$arrayPeer${++id}`;
      } while (reserved.has(name));
      const head = `\nlet ${name}!: `;
      return [
        {
          check,
          at,
          offset: head.length,
          length: spelling.length,
          insert: `${head}${spelling};void ${name};\n`,
          start: 0,
        },
      ];
    })
    .sort((a, b) => a.at - b.at);
  if (!plans.length) {
    return valid;
  }
  let cursor = 0;
  let overlay = "";
  for (const plan of plans) {
    overlay += text.slice(cursor, plan.at);
    plan.start = overlay.length;
    overlay += plan.insert;
    cursor = plan.at;
  }
  overlay += text.slice(cursor);
  using snap = open(overlay);
  const { program, checker: c } = firstProject(snap);
  const file = requireSourceFile(program, source.fileName);
  if (
    file.text !== overlay ||
    program.getGlobalDiagnostics().length ||
    program.getProgramDiagnostics().length
  ) {
    return valid;
  }
  const errors = [
    ...program.getSyntacticDiagnostics([source.fileName]),
    ...program.getSemanticDiagnostics([source.fileName]),
  ];
  const move = (p: number) => plans.reduce((pos, x) => pos + (x.at <= p ? x.insert.length : 0), p);
  for (const { check, start, offset, length, insert } of plans) {
    const { node, proof, anchor, atoms } = check;
    const from = move(node.getStart());
    const to = move(node.end);
    if (
      errors.some(
        (d) =>
          (d.pos >= start && d.pos < start + insert.length) ||
          (from <= d.pos &&
            d.pos < to &&
            !plans.some((x) => d.pos >= x.start && d.pos < x.start + x.insert.length)),
      )
    ) {
      continue;
    }
    const actual = ts.getTokenAtPosition(file, from).parent;
    if (!ts.isArrayLiteralExpression(actual) || actual.getStart() !== from || actual.end !== to) {
      continue;
    }
    const left = start + offset;
    let peer: ts.Node | undefined = ts.getTokenAtPosition(file, left);
    while (
      peer &&
      !(ts.isTypeNode(peer) && peer.getStart() === left && peer.end === left + length)
    ) {
      peer = peer.parent;
    }
    if (!peer || !ts.isTypeNode(peer)) {
      continue;
    }
    const rebound = c.getTypeFromTypeNode(peer);
    const raw = c.getTypeAtLocation(actual);
    if (rebound.isErrorType() || raw.isErrorType()) {
      continue;
    }
    let synthetic = false;
    const inverse = (d: ts.Node): Atom => {
      const p = d.getStart();
      let orig = p;
      if (d.getSourceFile() === file) {
        for (const x of plans) {
          if (p < x.start) {
            break;
          }
          if (p < x.start + x.insert.length) {
            synthetic = true;
            return "";
          }
          orig -= x.insert.length;
        }
      }
      return anchor(d, orig);
    };
    const facts = arrayFacts(actual, c, inverse);
    if (
      facts.unavailable ||
      synthetic ||
      facts.atoms.length !== atoms.length ||
      facts.atoms.some((a, i) => !sameAtom(a, atoms[i]))
    ) {
      continue;
    }
    if (print) {
      const donor = check.donor;
      if (!donor) {
        continue;
      }
      const before = checker.getResolvedSignature(donor.call);
      const call = callAt(file, { start: move(donor.call.getStart()), end: move(donor.call.end) });
      const arg = call?.arguments[donor.index];
      const bound = call && c.getResolvedSignature(call);
      if (
        !before.declaration ||
        checker.isUnknownSignature(before) ||
        !bound?.declaration ||
        c.isUnknownSignature(bound) ||
        bound.declaration.path !== before.declaration.path ||
        bound.declaration.index !== before.declaration.index ||
        !arg ||
        arg.getStart() > from ||
        arg.end < to ||
        !c.isTypeAssignableTo(c.getTypeAtLocation(arg), c.getParameterType(bound, donor.index)) ||
        // An inferred [] may contain TypeScript's internal never. Only
        // bridge that variant inside the verified native construction.
        raw.getAliasSymbol() ||
        !retainsConstructionIdentity(c, raw, rebound, call, "inference")
      ) {
        continue;
      }
      const receipt = ledger.capturePeer(peer, c, (d) => {
        const key = inverse(d);
        const idx = proof.bindings.findIndex((x) => sameAtom(x, key));
        return String(idx < 0 ? proof.bindings.push(key) - 1 : idx);
      });
      if (receipt && !synthetic) {
        proof.receipt = receipt;
      }
    } else if (
      proof.receipt &&
      ledger.verifyPeer({ capture: proof.receipt, start: left, end: left + length }, file, c, (d) =>
        String(proof.bindings.indexOf(inverse(d))),
      ) &&
      !synthetic &&
      c.isTypeAssignableTo(rebound, raw)
    ) {
      valid.add(check);
    }
  }
  return valid;
}
