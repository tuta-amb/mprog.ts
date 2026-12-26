/** Compare native dependency ownership without interpreting package exports.
 * Node and TS need not implicitly enable the same intrinsic conditions. */
import { dirname } from "node:path";
import * as ts from "typescript/ast";
import { toRootedDirectoryPath, toRootedFilePath } from "typescript/path";
import { ModuleKind, type Project } from "typescript/sync";
import {
  ambientContributors,
  namedValues,
  verifySelectedDeclarations,
} from "./configured-ambient-profile.ts";

function moduleName(n: ts.Node): n is ts.StringLiteralLikeNode {
  return ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
}

export function dependencies(p: Project, sf: ts.SourceFile) {
  const edges: {
    offset: number;
    identity: string;
    checked: string | undefined;
    target: string | undefined;
  }[] = [];
  const add = (offset: number, name: string, resolution: unknown, target: string | undefined) => {
    // A package ID may redirect the checker even when the resolver's physical path
    // is unchanged. Comparing only one of these can certify the wrong declaration.
    const checked = target ? p.program.getSourceFile(target)?.fileName : undefined;
    edges.push({ offset, identity: JSON.stringify([name, resolution, checked]), checked, target });
  };
  for (const spec of sf.imports) {
    if (moduleName(spec)) {
      const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
      add(spec.getStart(), spec.text, target, target?.resolvedFileName);
    }
  }
  for (const directive of sf.typeReferenceDirectives) {
    const target = p.program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
      directive,
      sf.fileName,
    );
    add(directive.pos, directive.fileName, target, target?.resolvedFileName);
  }
  for (const ref of sf.referencedFiles) {
    const target = toRootedFilePath(
      ref.fileName,
      toRootedDirectoryPath(dirname(sf.fileName), undefined),
    );
    add(ref.pos, ref.fileName, target, target);
  }
  return edges;
}

/** A changed explicit or ambient edge is a reason to inspect the selected
 * declarations, not a reason to reject every exported name in the module. */
function graphChanged(
  base: Project,
  next: Project,
  roots: readonly string[],
  checked: Set<string>,
) {
  const pending = [...roots];
  const seen = new Set<string>();
  while (pending.length) {
    const name = pending.pop();
    if (!name || checked.has(name) || seen.has(name)) {
      continue;
    }
    seen.add(name);
    const a = base.program.getSourceFile(name);
    const b = next.program.getSourceFile(name);
    if (!a || !b || a.fileName !== b.fileName || a.originalText !== b.originalText) {
      return true;
    }
    const old = dependencies(base, a);
    const now = dependencies(next, b);
    if (old.length !== now.length || old.some((edge, i) => edge.identity !== now[i].identity)) {
      return true;
    }
    for (const edge of old) {
      if (edge.checked) {
        pending.push(edge.checked);
      }
    }
  }
  // Never cache an incomplete proof, including after a caught lookup failure.
  for (const name of seen) {
    checked.add(name);
  }
  return false;
}
function ambientChanged(base: Project, next: Project, checked: Set<string>) {
  const before = ambientContributors(base);
  const after = ambientContributors(next);
  return (
    before.length !== after.length ||
    before.some((name, i) => name !== after[i]) ||
    graphChanged(
      base,
      next,
      before.filter((n) => !base.program.getSourceFileMetadata(n)?.isDefaultLibrary),
      checked,
    )
  );
}
/** A declaration facade can retain its own path while one of its public type
 * dependencies selects a different physical package edition. Follow only the
 * native graph reachable from this actual typed import, never every module in
 * the project or every export in a package manifest. */
export function nativeConditionOwners(base: Project, open: (conditions: string[]) => Project) {
  const configured = base.parsedCommandLine.options.customConditions ?? [];
  const profiles = new Map<
    string,
    { project: Project; checked: Set<string>; ambient: boolean; declarations: Set<string> }
  >();
  return function verify(
    specifier: string,
    importer: string,
    observed: readonly string[],
    at: string,
    required = true,
    names?: readonly string[],
  ): void {
    // The path to a local output is unconditional; a selected declaration
    // within its native source can still depend on a conditional package.
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative && !required) {
      return;
    }
    function fail(reason: string): never {
      throw new Error(
        `${at}: native Node condition profile changes the checked declaration dependency: ${reason}`,
      );
    }
    const owner = base.program.getSourceFile(importer);
    const sf =
      owner?.supplementalSourceFileNames?.length === 1
        ? base.program.getSourceFile(owner.supplementalSourceFileNames[0])
        : owner;
    if (!sf) {
      // Runtime-only transitive JS may have no authored TS counterpart. Its
      // bytes, native loader URL and statically linked closure are separate
      // obligations; this is never a substitute for a demanded typed edge.
      if (required) {
        fail(`no original native source for ${importer}`);
      }
      return;
    }
    function imports(p: Project, file: ts.SourceFile) {
      return file.imports
        .filter(moduleName)
        .filter(
          (spec) =>
            spec.text === specifier &&
            (ts.isImportDeclaration(spec.parent) || ts.isExportDeclaration(spec.parent)) &&
            p.program.getModeForUsageLocation(file.fileName, spec) !== ModuleKind.CommonJS,
        );
    }
    const wanted = names && new Set(names);
    const authored = imports(base, sf);
    if (!authored.length) {
      if (required) {
        fail(`no checked ESM import of ${specifier} from ${importer}`);
      }
      return;
    }
    if (wanted?.size) {
      const clauses = authored.map((spec) => namedValues(spec.parent));
      for (const name of wanted) {
        if (!clauses.some((clause) => !clause || clause.includes(name))) {
          fail(`no checked import of ${name} from ${specifier} in ${importer}`);
        }
      }
    }
    // Import vs require is the native mode of each individual specifier,
    // not a custom global label to impose on a declaration's require edges.
    const conditions = [
      ...new Set([
        ...(relative ? [] : configured),
        ...observed.filter((name) => name !== "import"),
      ]),
    ].sort();
    const key = JSON.stringify(conditions);
    let profile = profiles.get(key);
    if (!profile) {
      const project = open(conditions);
      const checked = new Set<string>();
      profile = {
        project,
        checked,
        ambient: ambientChanged(base, project, checked),
        declarations: new Set(),
      };
      profiles.set(key, profile);
    }
    const next = profile.project;
    const comparable = next.program.getSourceFile(sf.fileName);
    if (!comparable || comparable.fileName !== sf.fileName) {
      fail(importer);
    }
    const alternate = imports(next, comparable);
    if (alternate.length !== authored.length) {
      fail(`${specifier} from ${importer}`);
    }
    for (const [i, spec] of authored.entries()) {
      const a = base.program.getResolvedModuleFromModuleSpecifier(spec);
      const b = next.program.getResolvedModuleFromModuleSpecifier(alternate[i]);
      const file = a && base.program.getSourceFile(a.resolvedFileName);
      const other = b && next.program.getSourceFile(b.resolvedFileName);
      if (
        !file ||
        !other ||
        a?.resolvedFileName !== b?.resolvedFileName ||
        file.fileName !== other.fileName
      ) {
        fail(
          `${specifier} resolves to ${file?.fileName ?? "(none)"} in the configured project and ${other?.fileName ?? "(none)"} with Node's conditions`,
        );
      }
      if (profile.ambient || graphChanged(base, next, [file.fileName], profile.checked)) {
        verifySelectedDeclarations(
          base,
          next,
          spec,
          alternate[i],
          profile.declarations,
          fail,
          wanted,
        );
      }
    }
  };
}
