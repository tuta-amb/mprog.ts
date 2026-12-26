import * as ts from "typescript/ast";
import { type Checker, NodeBuilderFlags, type Project, type Snapshot } from "typescript/sync";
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
export type SelectArrayPeer = (
  snapshot: Snapshot,
  move: (position: number) => number,
  inserted: (start: number, end: number) => boolean,
) => Project | undefined;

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

/** Bind unaliased annotations in actual lexical scopes, batched by native spelling.
 * Donors are certified before the result witness can recontextualize them.
 * No probe is added to the source ledger or the emitted application. */
export function checkArrays(
  ledger: CaptureLedger,
  source: ts.SourceFile,
  checker: Checker,
  checks: readonly ArrayCheck[],
  open: OpenPeer,
  print?: (node: ts.TypeNode) => string,
  select: SelectArrayPeer = firstProject,
): Set<ArrayCheck> {
  if (!print) {
    return checkArrayBatch(ledger, source, checker, checks, open, undefined, select);
  }
  const printer = print;
  function spellings(candidates: readonly ArrayCheck[], flags: NodeBuilderFlags) {
    const result = new Map<ArrayCheck, string>();
    for (const check of candidates) {
      const node = checker.typeToTypeNode(checker.getTypeAtLocation(check.node), check.node, flags);
      if (node && portableTypeRecipe(node)) {
        const spelling = printer(node).trim();
        if (spelling) {
          result.set(check, spelling);
        }
      }
    }
    return result;
  }
  // A lexical native print can preserve a transitive import that the alias
  // variant names incorrectly. Conversely, that variant can name an actual
  // local alias or value that the default detached structurally. Certify at
  // most two stock spellings; never replace a previously authenticated one.
  const normal = spellings(checks, NodeBuilderFlags.NoTruncation);
  const valid = checkArrayBatch(ledger, source, checker, checks, open, normal, select);
  const preferred = spellings(
    checks.filter((check) => !check.proof.receipt),
    NodeBuilderFlags.NoTruncation |
      NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope |
      NodeBuilderFlags.UseTypeOfFunction,
  );
  for (const [check, spelling] of preferred) {
    if (normal.get(check) === spelling) {
      preferred.delete(check);
    }
  }
  for (const check of checkArrayBatch(
    ledger,
    source,
    checker,
    [...preferred.keys()],
    open,
    preferred,
    select,
  )) {
    valid.add(check);
  }
  return valid;
}

function checkArrayBatch(
  ledger: CaptureLedger,
  source: ts.SourceFile,
  checker: Checker,
  checks: readonly ArrayCheck[],
  open: OpenPeer,
  candidates: ReadonlyMap<ArrayCheck, string> | undefined,
  select: SelectArrayPeer,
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
      const spelling = candidates ? candidates.get(check) : check.proof.receipt?.text;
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
  // A following statement can begin at the exact end of an array when its
  // semicolon is omitted. An insertion there is outside the half-open node.
  const move = (p: number, rightEdge = false) =>
    plans.reduce(
      (pos, x) => pos + (x.at < p || (!rightEdge && x.at === p) ? x.insert.length : 0),
      p,
    );
  const inserted = (start: number, end: number) =>
    start < end &&
    plans.some((x) => x.start + x.offset <= start && end <= x.start + x.offset + x.length);
  using resources = new DisposableStack();
  const snap = resources.use(open(overlay));
  const peer = select(snap, move, inserted);
  if (!peer) {
    // A private annotation that selects a new configured source has no
    // authority. Discard this aggregate graph, then retry independent
    // spellings only after this failure, so a dormant unnameable argument
    // cannot poison another receipt.
    resources.dispose();
    if (checks.length > 1) {
      for (const check of checks) {
        for (const result of checkArrayBatch(
          ledger,
          source,
          checker,
          [check],
          open,
          candidates,
          select,
        )) {
          valid.add(result);
        }
      }
    }
    return valid;
  }
  const { program, checker: c } = peer;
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
  for (const { check, start, offset, length, insert } of plans) {
    const { node, proof, anchor, atoms } = check;
    const from = move(node.getStart());
    const to = move(node.end, true);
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
    if (candidates) {
      const donor = check.donor;
      if (!donor) {
        continue;
      }
      const before = checker.getResolvedSignature(donor.call);
      const call = callAt(file, {
        start: move(donor.call.getStart()),
        end: move(donor.call.end, true),
      });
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
        !retainsConstructionIdentity(c, raw, rebound, actual, "inference")
      ) {
        continue;
      }
      const bindings: Atom[] = [];
      const receipt = ledger.capturePeer(peer, c, (d) => {
        const key = inverse(d);
        const idx = bindings.findIndex((x) => sameAtom(x, key));
        return String(idx < 0 ? bindings.push(key) - 1 : idx);
      });
      if (receipt && !synthetic) {
        proof.bindings = bindings;
        proof.receipt = receipt;
        valid.add(check);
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
