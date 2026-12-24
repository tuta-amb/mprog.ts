import * as ast from "typescript/ast";
import { type Checker, type Project, SymbolFlags } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";

type Const = ast.VariableDeclaration & { readonly name: ast.Identifier };
function localConst(n: ast.Node | undefined): n is Const {
  return (
    !!n &&
    ast.isVariableDeclaration(n) &&
    ast.isIdentifier(n.name) &&
    ast.isVariableDeclarationList(n.parent) &&
    (n.parent.flags & ast.NodeFlags.BlockScoped) === ast.NodeFlags.Const &&
    ast.isVariableStatement(n.parent.parent) &&
    ast.isSourceFile(n.parent.parent.parent)
  );
}

function typeQuery(node: ast.TypeNode): ast.TypeQueryNode | undefined {
  let n = node;
  while (ast.isParenthesizedTypeNode(n)) {
    n = n.type;
  }
  return ast.isTypeQueryNode(n) ? n : undefined;
}

/** A value query can be inlined only as an alternate spelling of this same
 * exported type. Native type IDs never travel between checkers. The durable
 * evidence is a shared authored const and the complete bound declaration type. */
export interface LocalType<T> {
  readonly equals: ReadonlySet<string>;
  readonly target?: string;
  readonly type: T;
  readonly bindings: string;
}

export function localTypeReader<T>(
  source: ast.SourceFile,
  caller: Project,
  facade: Checker,
  exact: (emitted: ast.Node) => ast.Node | undefined,
  print: (type: ast.TypeNode) => T,
  ledger: CaptureLedger,
): (d: ast.VariableDeclaration, guarded: boolean) => LocalType<T> | undefined {
  const { checker, program } = caller;
  let locals: Map<number, Set<string>> | undefined;
  function sameType(id: number) {
    if (!locals) {
      locals = new Map();
      for (const s of source.statements) {
        if (!ast.isVariableStatement(s)) {
          continue;
        }
        for (const d of s.declarationList.declarations) {
          if (!localConst(d) || ledger.declarationOrigin(d.name)?.synthesized) {
            continue;
          }
          const type = checker.getTypeAtLocation(d.name);
          if (!type.isObjectType() || type.isErrorType()) {
            continue;
          }
          const names = locals.get(type.id) ?? new Set<string>();
          names.add(ledger.declarationId(d.name));
          locals.set(type.id, names);
        }
      }
    }
    return locals.get(id);
  }

  // A native module declaration belongs to its source file, not to the
  // first statement (which can be an erased macro import). Members still
  // require their precise declaration origins within that module.
  function bindingId(decl: ast.Node) {
    return ast.isSourceFile(decl) ? decl.path : ledger.declarationId(decl);
  }

  // The AST preserves method versus property, variance, literals and overload
  // order. Authenticate the declarations of its names too: two same-spelled
  // private classes or unique symbols are not interchangeable. If an emitted
  // reference has no authenticated declaration, do not use this alternative.
  function bindings(root: ast.TypeNode): string | undefined {
    const local = new Map<ast.Node, number>();
    const names: (ast.Identifier | ast.StringLiteral)[] = [];
    let supported = true;
    function visit(n: ast.Node) {
      if (!ast.isParenthesizedTypeNode(n)) {
        local.set(n, local.size);
      }
      if (ast.isIdentifier(n)) {
        names.push(n);
      }
      if (ast.isImportTypeNode(n)) {
        if (ast.isLiteralTypeNode(n.argument) && ast.isStringLiteral(n.argument.literal)) {
          names.push(n.argument.literal);
        } else {
          supported = false;
        }
      }
      if (ast.isThisTypeNode(n)) {
        supported = false;
      }
      n.forEachChild(visit);
    }
    visit(root);
    if (!supported) {
      return;
    }
    const result: string[][] = [];
    for (const n of names) {
      const sym = facade.getSymbolAtLocation(n);
      if (!sym?.declarations.length) {
        return;
      }
      const refs: string[] = [];
      for (const handle of sym.declarations) {
        const decl = handle.resolve();
        if (!decl) {
          return;
        }
        const internal = local.get(decl);
        if (internal !== undefined) {
          refs.push(`local:${internal}`);
          continue;
        }
        // An external binding must belong to the very same parsed source
        // in the caller. A matching filename alone cannot prove identity.
        if (decl.getSourceFile() !== root.getSourceFile()) {
          if (program.getSourceFileByPath(handle.path) !== decl.getSourceFile()) {
            return;
          }
          refs.push(bindingId(decl));
          continue;
        }
        if (!("name" in decl)) {
          return;
        }
        const name = decl.forEachChild((child) => (child === decl.name ? child : undefined));
        const at = name && exact(name);
        const symbol = at && checker.getSymbolAtLocation(at);
        if (!symbol) {
          return;
        }
        const original =
          symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        if (!original.declarations.length) {
          return;
        }
        for (const entry of original.declarations) {
          const owner = entry.resolve();
          if (!owner) {
            return;
          }
          refs.push(bindingId(owner));
        }
      }
      result.push(refs);
    }
    return JSON.stringify(result);
  }

  return (d, guarded) => {
    if (!localConst(d) || !d.type || d.initializer || d.exclamationToken) {
      return;
    }
    const query = typeQuery(d.type);
    if (!query && !guarded) {
      return;
    }
    const actual = exact(d.name)?.parent;
    if (!localConst(actual) || ledger.declarationOrigin(actual.name)?.synthesized) {
      return;
    }
    const original = checker.getTypeAtLocation(actual.name);
    if (!original.isObjectType() || original.isErrorType()) {
      return;
    }
    const equals = sameType(original.id);
    if (!equals || equals.size < 2) {
      return;
    }
    let type = d.type;
    let target: string | undefined;
    if (query) {
      if (!ast.isIdentifier(query.exprName) || query.typeArguments?.length) {
        return;
      }
      const symbol = facade.getSymbolAtLocation(query.exprName);
      const constant = symbol?.valueDeclaration?.resolve();
      if (
        symbol?.declarations.length !== 1 ||
        !localConst(constant) ||
        constant.getSourceFile() !== d.getSourceFile() ||
        !constant.type ||
        constant.initializer
      ) {
        return;
      }
      const local = exact(constant.name)?.parent;
      if (!localConst(local) || checker.getTypeAtLocation(local.name).id !== original.id) {
        return;
      }
      const resolved = facade.getTypeFromTypeNode(query);
      if (resolved.isErrorType() || resolved.id !== facade.getTypeFromTypeNode(constant.type).id) {
        return;
      }
      target = ledger.declarationId(local.name);
      if (!equals.has(target)) {
        return;
      }
      type = constant.type;
    }
    const refs = bindings(type);
    return refs === undefined ? undefined : { equals, target, type: print(type), bindings: refs };
  };
}
