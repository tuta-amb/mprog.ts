/** Resolve generated application calls in the genuine definition graph,
 * then let TS check ONLY those callees against their canonical caller shim.
 * Ordinary helpers, value uses and same-spelling lexical shadows do not opt in. */
import { posix } from "node:path";
import * as ts from "typescript/ast";
import type { ResidualCallee } from "./capture-types.ts";
import { checkMacroContract, MacroContractError } from "./compiler-shim.ts";
import { builderReference } from "./host-calls.ts";
import type { HostProject, HostSource } from "./host-project.ts";
import { requireSourceFile } from "./native-project.ts";
import { type CheckedCallee, projectMacro } from "./projection.ts";
import { SourceMap } from "./staging.ts";
import { needsStatementSeparator } from "./statement-list.ts";

export function planResidualViews(project: HostProject, original: ReadonlyMap<string, HostSource>) {
  const sources = new Map(original);
  const shims = new Map<string, string>();
  for (const unit of project.reachable) {
    const file = requireSourceFile(project.program, unit.path);
    const map = new SourceMap(unit.projection.spans);
    const sites = new Map<number, ResidualCallee>();
    const views: CheckedCallee[] = [];
    function visit(node: ts.Node) {
      if (node.getStart() >= unit.projection.implementationEnd) {
        return;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const n = node.expression;
        const span = map.fromGenerated(n.getStart());
        const target = span && span.stage > 0 && builderReference(project, n);
        if (span && target) {
          const u = project.sourceOf(target.declaration.getSourceFile());
          if (!u) {
            throw new Error("Native macro does not belong to this host project");
          }
          const path = `${u.path}.caller.d.ts`;
          if (!shims.has(path)) {
            try {
              const c = checkMacroContract(
                target.declaration.getSourceFile(),
                project.checker,
                project.meta,
                project.program,
              );
              shims.set(path, c.shim);
            } catch (error) {
              if (!(error instanceof MacroContractError)) {
                throw error;
              }
              // Let ordinary definition diagnostics report the invalid contract.
              node.forEachChild(visit);
              return;
            }
          }
          const start = span.start;
          const end = start + n.getWidth();
          const lines = unit.source.slice(0, start).split(/\r\n|[\r\n\u2028\u2029]/u);
          const at = `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}`;
          const ref = `./${posix.relative(posix.dirname(unit.path), path)}`;
          sites.set(start, { start, end, target: target.id, at });
          views.push({
            start,
            end,
            leadingTerminator: needsStatementSeparator(n),
            view: `typeof import(${JSON.stringify(ref)})[${JSON.stringify(target.id.name)}]`,
          });
        }
      }
      node.forEachChild(visit);
    }
    visit(file);
    if (sites.size) {
      views.sort((a, b) => a.start - b.start);
      sources.set(unit.key, {
        ...unit,
        callees: sites,
        projection: projectMacro(unit.source, views),
      });
    }
  }
  return shims.size ? { sources, shims } : undefined;
}

/** Both ends must agree in the fresh program. The adapted call signature is
 * from the actual registered target's caller shim, not any compatible function. */
export function verifyResidual(
  project: HostProject,
  unit: HostSource,
  n: ts.Identifier,
  start: number,
) {
  if (project.configured) {
    const target = builderReference(project, n);
    if (!target) {
      return;
    }
    let expr: ts.Node = n;
    while (
      (ts.isParenthesizedExpression(expr.parent) ||
        (ts.isAsExpression(expr.parent) && project.configured.unwrap(expr.parent) === n)) &&
      expr.parent.expression === expr
    ) {
      expr = expr.parent;
    }
    const call = expr.parent;
    if (!ts.isCallExpression(call) || call.expression !== expr) {
      return;
    }
    const sig = project.checker.getResolvedSignature(call);
    const lines = unit.source.slice(0, start).split(/\r\n|[\r\n\u2028\u2029]/u);
    const at = `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}`;
    if (!sig || !project.configured.signature(target.declaration, sig, "caller")) {
      throw new Error(
        `${at}: unable to certify the native caller signature of this generated macro reference`,
      );
    }
    return { start, end: start + n.getWidth(), target: target.id, at };
  }
  const site = unit.callees?.get(start);
  if (!site) {
    return;
  }
  const original = builderReference(project, n);
  let expr: ts.Node = n;
  while (
    (ts.isParenthesizedExpression(expr.parent) || ts.isAsExpression(expr.parent)) &&
    expr.parent.expression === expr
  ) {
    expr = expr.parent;
  }
  const call = expr.parent;
  const declaration =
    ts.isCallExpression(call) && call.expression === expr
      ? project.checker.getResolvedSignature(call)?.declaration?.resolve()
      : undefined;
  const actual = original && project.sourceOf(original.declaration.getSourceFile());
  if (
    !original ||
    original.id.file !== site.target.file ||
    original.id.name !== site.target.name ||
    !actual ||
    !declaration ||
    !ts.isFunctionDeclaration(declaration) ||
    declaration.name?.text !== site.target.name ||
    declaration.getSourceFile() !== project.program.getSourceFile(`${actual.path}.caller.d.ts`)
  ) {
    throw new Error(
      `${site.at}: unable to certify the native caller signature of this generated macro reference`,
    );
  }
  return site;
}
