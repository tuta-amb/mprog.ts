import * as ts from "typescript/ast";
import { type Checker, type Program, SymbolFlags, type Symbol as TSSymbol } from "typescript/sync";
import { META_SPECIFIER } from "./ambient.ts";

/** Offsets refer to the *projected* definition, not the generated caller view. */
export interface ContractIssue {
  readonly projectedStart: number;
  readonly length: number;
  readonly message: string;
}
export interface ProjectEffect extends ContractIssue {
  readonly start: number;
  readonly end: number;
}
export class MacroContractError extends Error {
  readonly projectedStart: number;
  readonly length: number;
  /** These declarations or directives must not reach even the private editor view. */
  readonly projectEffects: readonly ProjectEffect[];
  get issues(): readonly ContractIssue[] {
    return this.projectEffects.length ? this.projectEffects : [this];
  }
  constructor(
    message: string,
    start: number,
    length: number,
    projectEffects: readonly ProjectEffect[] = [],
  ) {
    super(message);
    this.name = "MacroContractError";
    this.projectedStart = start;
    this.length = length;
    this.projectEffects = projectEffects;
  }
}

export function fail(node: ts.Node, message: string): never {
  throw new MacroContractError(message, node.getStart(), node.getWidth());
}

type LocalType = ts.TypeAliasDeclaration | ts.InterfaceDeclaration;
type ImportBinding = { statement: ts.ImportDeclaration; name: ts.Identifier } & (
  | { kind: "named"; imported: ts.ModuleExportName }
  | { kind: "default" | "namespace" }
);

function moduleName(node: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
}
function resolved(checker: Checker, symbol: TSSymbol | undefined) {
  return symbol && symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}
function rootName(name: ts.EntityName): ts.Identifier {
  return ts.isIdentifier(name) ? name : rootName(name.left);
}
/** In A.B.C the prefixes name scopes, not the types of A and B. In typeof
 * A.B.C (or a computed key) the native context instead requires a value. */
export function meaningOfUse(name: ts.Identifier): SymbolFlags {
  const owner = name.parent;
  if (
    (ts.isTypeAliasDeclaration(owner) || ts.isInterfaceDeclaration(owner)) &&
    owner.name === name
  ) {
    return SymbolFlags.Type;
  }
  let use: ts.Node = name;
  while (ts.isPropertyAccessOrQualifiedName(use.parent)) {
    use = use.parent;
  }
  if (!ts.isPartOfTypeNode(use)) {
    return SymbolFlags.Value;
  }
  if (
    (ts.isQualifiedName(use) && use.right !== name) ||
    (ts.isPropertyAccessExpression(use) && use.name !== name)
  ) {
    return SymbolFlags.Namespace;
  }
  return SymbolFlags.Type;
}
function typeDeclarationText(s: ts.Statement, types: ReadonlySet<LocalType>): string | undefined {
  if ((ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && types.has(s)) {
    return (s.jsDoc ?? []).map((d) => d.getText() + "\n").join("") + s.getText();
  }
  if (!ts.isModuleDeclaration(s) || !ts.isIdentifier(s.name) || !s.body) {
    return;
  }
  let children: readonly ts.Statement[] = [];
  if (ts.isModuleBlock(s.body)) {
    children = s.body.statements;
  } else if (ts.isModuleDeclaration(s.body)) {
    children = [s.body];
  }
  const members = children
    .map((child) => typeDeclarationText(child, types))
    .filter((t) => t !== undefined);
  if (!members.length) {
    return;
  }
  // For namespace A.B, B is an exported member of A even without a token.
  const nestedExport =
    ts.isModuleDeclaration(s.parent) ||
    s.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  return (
    (nestedExport ? "export " : "") +
    (ts.isSourceFile(s.parent) ? "declare " : "") +
    "namespace " +
    s.name.getText() +
    " {\n" +
    members.join("\n") +
    "\n}"
  );
}

/**
 * The mapper asks only the file's own TS binder what a reference denotes. No
 * resolver, library, filesystem fallback or user code runs in that view. The
 * driver supplies its real checker and a trusted meta module to the SAME rules.
 */
export class ContractBindings {
  private readonly file: ts.SourceFile;
  private readonly checker: Checker;
  private readonly program?: Program;
  private readonly imports = new Map<number, ImportBinding>();
  private readonly usedImports = new Set<ImportBinding>();
  private readonly types = new Set<LocalType>();
  private readonly visited = new Set<ts.Declaration>();
  private readonly changedFormals = new Set<number>();
  private readonly canonical?: ReadonlySet<number>;
  private readonly quote?: number;

  constructor(file: ts.SourceFile, checker: Checker, meta?: ts.SourceFile, program?: Program) {
    this.file = file;
    this.checker = checker;
    this.program = program;
    if (meta) {
      const mod = checker.getSymbolOfSourceFile(meta.fileName);
      const quote = mod && checker.getMemberInModuleExports(mod, "Quote");
      if (!mod || !quote) {
        fail(file, "The canonical mprog.ts/meta declarations are unavailable");
      }
      this.quote = quote.id;
      this.canonical = new Set(checker.getExportsOfModule(mod).map((s) => s.id));
    }
    const add = (binding: ImportBinding) => {
      const sym = checker.getSymbolAtLocation(binding.name);
      // A colliding local declaration cannot be proof of a unique direct import.
      if (sym?.declarations.length === 1) {
        this.imports.set(sym.id, binding);
      }
    };
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement)) {
        continue;
      }
      const clause = statement.importClause;
      if (clause?.name) {
        add({ statement, kind: "default", name: clause.name });
      }
      const n = clause?.namedBindings;
      if (n && ts.isNamespaceImport(n)) {
        add({ statement, kind: "namespace", name: n.name });
      }
      if (n && ts.isNamedImports(n)) {
        for (const spec of n.elements) {
          add({
            statement,
            kind: "named",
            name: spec.name,
            imported: spec.propertyName ?? spec.name,
          });
        }
      }
    }
  }

  /** A later (or earlier) type query must not observe the erased form of a build parameter. */
  changedFormal(p: ts.ParameterDeclaration): void {
    const symbol = this.checker.getSymbolAtLocation(p.name);
    if (symbol) {
      this.changedFormals.add(symbol.id);
    }
  }

  /** Only the actual named or namespace import, at the outer annotation. */
  quoted(t: ts.TypeNode | undefined): ts.TypeNode | undefined {
    if (!t || !ts.isTypeReferenceNode(t)) {
      return;
    }
    const name = t.typeName;
    const base = this.checker.getSymbolAtLocation(rootName(name));
    const binding = base && this.imports.get(base.id);
    if (!binding || moduleName(binding.statement) !== META_SPECIFIER) {
      return;
    }
    const named =
      ts.isIdentifier(name) && binding.kind === "named" && binding.imported.text === "Quote";
    const qualified =
      ts.isQualifiedName(name) &&
      ts.isIdentifier(name.left) &&
      binding.kind === "namespace" &&
      name.right.text === "Quote";
    if (!named && !qualified) {
      return;
    }
    if (
      this.quote !== undefined &&
      resolved(
        this.checker,
        this.checker.getSymbolAtLocation(ts.isQualifiedName(name) ? name.right : name),
      )?.id !== this.quote
    ) {
      fail(t, "The imported Quote marker does not resolve to the canonical mprog.ts/meta export");
    }
    if (t.typeArguments?.length !== 1) {
      fail(t, "The direct Quote<T> marker requires exactly one payload type");
    }
    return t.typeArguments[0];
  }

  /** Verify and retain only the dependencies needed by public types. */
  payload(root: ts.Node): void {
    const c = this.checker;
    const buildOnly = () =>
      fail(
        root,
        "A build-only type is hidden in the public signature; use the imported Quote<T> directly as the outer syntax marker and keep its payload application-only",
      );
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal) &&
        node.argument.literal.text === META_SPECIFIER
      ) {
        buildOnly();
      }
      if (ts.isTypeQueryNode(node)) {
        const name = node.exprName;
        const binding = c.getSymbolAtLocation(ts.isQualifiedName(name) ? name.right : name);
        if (
          binding?.declarations.some(
            (d) => d.kind === ts.SyntaxKind.ModuleDeclaration && d.path === this.file.path,
          )
        ) {
          fail(
            root,
            "The public macro signature depends on a local namespace value; name its application type instead of using typeof",
          );
        }
      }
      if (ts.isIdentifier(node)) {
        const ref = c.getSymbolAtLocation(node);
        if (
          ref?.declarations.some(
            (d) => d.kind === ts.SyntaxKind.ImportEqualsDeclaration && d.path === this.file.path,
          )
        ) {
          fail(
            root,
            `The public macro signature depends on local import-equals alias '${ref.name}'. Use a type alias (export type inside a namespace) or a direct type-only import instead.`,
          );
        }
        if (ref && this.changedFormals.has(ref.id)) {
          fail(
            root,
            `A type query on '${node.text}' changes meaning in the caller projection (syntax or default parameter); name the application payload type explicitly instead of using typeof`,
          );
        }
        const ownImport = ref && this.imports.get(ref.id);
        if (ownImport) {
          if (moduleName(ownImport.statement) === META_SPECIFIER) {
            buildOnly();
          }
          this.usedImports.add(ownImport);
        }
        const target = this.canonical ? resolved(c, ref) : ref;
        if (target) {
          if (this.canonical?.has(target.id)) {
            buildOnly();
          }
          const meaning = meaningOfUse(node);
          if (meaning === SymbolFlags.Namespace && target.flags & SymbolFlags.Namespace) {
            // The required member is visited separately. Its own declaration
            // supplies the namespace nesting, or its import was retained above.
            return;
          }
          for (const handle of target.declarations) {
            if (handle.kind === ts.SyntaxKind.EnumMember && handle.path === this.file.path) {
              fail(
                root,
                `The public macro signature depends on local enum member '${target.name}'; use an application enum from a type-only import instead`,
              );
            }
            if (
              (handle.kind === ts.SyntaxKind.FunctionDeclaration ||
                handle.kind === ts.SyntaxKind.VariableDeclaration) &&
              target.flags & (SymbolFlags.Type | SymbolFlags.Namespace) &&
              meaning === SymbolFlags.Type
            ) {
              continue;
            }
            // Members and type parameters need no copying: the owning type
            // declaration (or public generic list) already carries them.
            if (
              handle.kind !== ts.SyntaxKind.TypeAliasDeclaration &&
              handle.kind !== ts.SyntaxKind.InterfaceDeclaration &&
              handle.kind !== ts.SyntaxKind.ClassDeclaration &&
              handle.kind !== ts.SyntaxKind.EnumDeclaration &&
              handle.kind !== ts.SyntaxKind.VariableDeclaration &&
              handle.kind !== ts.SyntaxKind.FunctionDeclaration
            ) {
              continue;
            }
            const decl = handle.resolve();
            if (!decl || this.visited.has(decl)) {
              continue;
            }
            const local = decl.getSourceFile() === this.file;
            if (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) {
              if (local) {
                this.types.add(decl);
              }
              this.visited.add(decl);
              if (!this.program?.isSourceFileDefaultLibrary(decl.getSourceFile())) {
                decl.forEachChild(visit);
              }
            } else if (local) {
              fail(
                root,
                `The public macro signature depends on local value '${target.name}'; use a named application type or type-only import instead`,
              );
            } else if (
              this.canonical &&
              !local &&
              !this.program?.isSourceFileDefaultLibrary(decl.getSourceFile())
            ) {
              // A type query or imported class can hide a fragment in parameter,
              // return or member declarations. Inspect only types, never bodies.
              this.visited.add(decl);
              if (ts.isClassDeclaration(decl)) {
                decl.heritageClauses?.forEach(visit);
                for (const member of decl.members) {
                  if ("type" in member && member.type) {
                    visit(member.type as ts.TypeNode);
                  }
                  if ("parameters" in member) {
                    (member.parameters as ts.NodeArray<ts.ParameterDeclaration>).forEach((p) => {
                      if (p.type) {
                        visit(p.type);
                      }
                    });
                  }
                }
              } else if (ts.isVariableDeclaration(decl) || ts.isFunctionDeclaration(decl)) {
                if (decl.type) {
                  visit(decl.type);
                }
                if (ts.isFunctionDeclaration(decl)) {
                  decl.parameters.forEach((p) => {
                    if (p.type) {
                      visit(p.type);
                    }
                  });
                }
              }
            }
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(root);
  }

  /** Preserve exported types and private transitive dependencies, never build imports. */
  declarations(): string[] {
    const result: string[] = [];
    for (const s of this.file.statements) {
      if (ts.isImportDeclaration(s)) {
        const used = [...this.usedImports].filter((b) => b.statement === s);
        const from =
          " from " +
          s.moduleSpecifier.getText() +
          (s.attributes?.attributes.some((a) => a.name.text === "resolution-mode")
            ? " " + s.attributes.getText()
            : "") +
          ";";
        const named = used.filter((b) => b.kind === "named");
        if (named.length) {
          result.push(
            "import type { " +
              named
                .map((b) =>
                  b.imported === b.name
                    ? b.name.getText()
                    : b.imported.getText() + " as " + b.name.getText(),
                )
                .join(", ") +
              " }" +
              from,
          );
        }
        for (const b of used.filter((b) => b.kind !== "named")) {
          result.push(
            "import type " + (b.kind === "namespace" ? "* as " : "") + b.name.getText() + from,
          );
        }
      } else {
        const declaration = typeDeclarationText(s, this.types);
        if (declaration) {
          result.push(declaration);
        }
      }
    }
    return result;
  }
}
