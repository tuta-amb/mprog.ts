import { SourceMap } from "node:module";
import { dirname, resolve } from "node:path";
import * as ast from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import {
  type API,
  type Checker,
  type Symbol as NativeSymbol,
  type Program,
  SymbolFlags,
} from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { firstProject } from "./native-project.ts";
import { type LocalType, localTypeReader } from "./published-local.ts";

export function namedTypeSite(n: ast.Node): n is ast.DeclarationName {
  return ast.isDeclarationName(n) && "name" in n.parent && n.parent.name === n;
}
function nameOf(node: ast.Node) {
  if ("name" in node && node.name) {
    return node.forEachChild((child) =>
      child === node.name && ast.isDeclarationName(child) ? child : undefined,
    );
  }
}
function unalias(checker: Checker, s: NativeSymbol) {
  return s.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
}
interface PublishedSyntax {
  readonly api: API;
  readonly file: string;
  readonly source: string;
  readonly kind: ast.SyntaxKind;
  readonly start: number;
  readonly end: number;
}
interface PublishedPart extends PublishedSyntax {
  readonly local?: LocalType<PublishedSyntax>;
}
interface Fragment {
  readonly owner: ast.Node;
  syntax: PublishedPart;
  guarded: boolean;
}
type Shape = [ast.SyntaxKind, string | Shape[]];
function nativeShape(fragment: PublishedSyntax) {
  using lease = fragment.api.createSourceFile(fragment.file, fragment.source);
  const file = lease.sourceFile;
  for (
    let n: ast.Node | undefined = ast.getTokenAtPosition(file, fragment.start);
    n;
    n = n.parent
  ) {
    if (n.kind === fragment.kind && n.getStart() === fragment.start && n.end === fragment.end) {
      const shape = (node: ast.Node): Shape => {
        // Ignore only the grammar's transparent type wrapper, not parentheses
        // in text: (A|B)[] and A|B[] have different enclosing native nodes.
        if (ast.isParenthesizedTypeNode(node)) {
          return shape(node.type);
        }
        const children = node.getChildren();
        return [node.kind, children.length ? children.map(shape) : node.getText()];
      };
      return JSON.stringify(shape(n));
    }
  }
}
function sameSyntax(a: PublishedSyntax, b: PublishedSyntax) {
  if (a.source.slice(a.start, a.end) === b.source.slice(b.start, b.end)) {
    return true;
  }
  const old = nativeShape(a);
  return old !== undefined && old === nativeShape(b);
}
function unchanged(a: PublishedPart, b: PublishedPart) {
  if (sameSyntax(a, b)) {
    return true;
  }
  const x = a.local;
  const y = b.local;
  return !!(
    x &&
    y &&
    (x.target || y.target) &&
    (!x.target || y.equals.has(x.target)) &&
    (!y.target || x.equals.has(y.target)) &&
    x.bindings === y.bindings &&
    sameSyntax(x.type, y.type)
  );
}
interface PublishedView {
  readonly names: ReadonlySet<ast.DeclarationName>;
  readonly fragments: readonly Fragment[];
}

export type ReadPublication = (
  source: ast.SourceFile,
  exported: ReadonlySet<number>,
) => PublishedView | undefined;

/** TypeScript decides everything consumers can see, including private locals
 * behind type queries and public parameters on otherwise private fields. */
export function publishedTypes(
  source: ast.SourceFile,
  checker: Checker,
  exported: ReadonlySet<number>,
  declarations: () => Program,
  api: API,
  ledger: CaptureLedger,
): PublishedView | undefined {
  const names = new Set<ast.DeclarationName>();
  const fragments: Fragment[] = [];
  if (!exported.size && !source.moduleAugmentations?.length) {
    return { names, fragments };
  }
  const program = declarations();
  const output = program.getDeclarationEmit([source.fileName]).outputFiles;
  for (const [file, result] of output) {
    const encoded = [...output].find(([name]) => name === `${file}.map`)?.[1];
    if (!/\.d\.[cm]?ts$/u.test(file) || !encoded) {
      continue;
    }
    const map = new SourceMap(JSON.parse(encoded.text));
    // The binder, not a name table, identifies merged/synthetic declaration
    // owners. No libraries, dependency resolution or emit are needed to
    // read the local bindings in this declaration-only view.
    using view = api.createSnapshot({
      fileSystem: createFileSystem([[file, result.text]]),
      createPrograms: [
        { rootFiles: [file], compilerOptions: { noLib: true, noResolve: true, types: [] } },
      ],
    });
    const facade = firstProject(view);
    const emitted = facade.program.getSourceFile(file);
    if (!emitted) {
      return;
    }
    const sourceFile = emitted;
    const originalDefault = source.statements.find(ast.isExportAssignment);
    const projectedDefault = emitted.statements.find(ast.isExportAssignment);
    const temporary =
      originalDefault &&
      !ast.isIdentifier(originalDefault.expression) &&
      projectedDefault &&
      ast.isIdentifier(projectedDefault.expression)
        ? projectedDefault.expression.text
        : undefined;

    function exact(name: ast.Node): ast.Node | undefined {
      const at = sourceFile.getLineAndCharacterOfPosition(name.getStart());
      const edge = map.findEntry(at.line, at.character);
      if (
        !("originalSource" in edge) ||
        edge.generatedLine !== at.line ||
        edge.generatedColumn !== at.character
      ) {
        return;
      }
      const origin = program.getSourceFile(
        resolve(dirname(file), map.payload.sourceRoot ?? "", edge.originalSource),
      );
      if (origin?.path !== source.path) {
        return;
      }
      const pos = source.getPositionOfLineAndCharacter(edge.originalLine, edge.originalColumn);
      // For a computed name the exact edge is the opening bracket. Never
      // accept the preceding source-map segment or a same-named local.
      for (
        let id: ast.Node | undefined = ast.getTokenAtPosition(source, pos);
        id && id.getStart() === pos;
        id = id.parent
      ) {
        if (id.kind !== name.kind) {
          continue;
        }
        // A binding pattern is a collection of names, not a single symbol.
        // TypeScript may reformat it and omit defaults in a declaration. The
        // exact opening token locates the pattern; each published binding is
        // also checked at its own exact native source-map edge.
        if (ast.isBindingPattern(id) || id.getText() === name.getText()) {
          return id;
        }
      }
    }

    // Some callable objects have no source-map entry even for the synthesized
    // function/namespace. An actual export or mapped type query can bind the
    // two module symbols; the spelling of a private declaration is not proof.
    const owners = new Map<number, { id: number; name: ast.DeclarationName } | null>();
    let indexed = false;
    const pair = (out: NativeSymbol | undefined, original: NativeSymbol | undefined) => {
      if (!out || !original) {
        return;
      }
      const target = unalias(checker, original);
      const d = target.valueDeclaration?.resolve() ?? target.declarations[0]?.resolve();
      const name = d && d.getSourceFile() === source && nameOf(d);
      const destination = unalias(facade.checker, out);
      if (name && destination.declarations.length) {
        const earlier = owners.get(destination.id);
        // An unresolved alias or two contradictory original symbols cannot
        // certify a synthesized declaration, even when their names coincide.
        if (earlier === undefined) {
          owners.set(destination.id, { id: target.id, name });
        } else if (earlier !== null && earlier.id !== target.id) {
          owners.set(destination.id, null);
        }
      }
    };
    const bases = new Map<ast.VariableDeclaration, ast.HeritageClause | null>();
    function indexBase(n: ast.ClassDeclaration) {
      const original = n.name ? exact(n.name)?.parent : anonymousDefault(n);
      if (!original || !ast.isClassDeclaration(original)) {
        return;
      }
      const clause = (d: ast.ClassDeclaration) =>
        d.heritageClauses?.find(
          (h) => h.token === ast.SyntaxKind.ExtendsKeyword && h.types.length === 1,
        );
      const owner = clause(original);
      const base = clause(n)?.types[0];
      if (!owner || !base || !ast.isExpressionWithTypeArguments(base)) {
        return;
      }
      // A mixin expression can become a declaration-only const. Follow the
      // emitted extends reference to its actual local declaration, not a
      // generated suffix or a neighboring source-map segment.
      const helper = facade.checker
        .getSymbolAtLocation(base.expression)
        ?.valueDeclaration?.resolve();
      if (
        helper &&
        helper.getSourceFile() === sourceFile &&
        ast.isVariableDeclaration(helper) &&
        helper.type &&
        !helper.initializer
      ) {
        const earlier = bases.get(helper);
        bases.set(helper, earlier === undefined || earlier === owner ? owner : null);
      }
    }
    function index() {
      if (!indexed) {
        indexed = true;
        const out = facade.checker.getSymbolAtLocation(sourceFile);
        const original = checker.getSymbolAtLocation(source);
        if (out && original) {
          const byExport = new Map(checker.getExportsOfModule(original).map((s) => [s.name, s]));
          for (const s of facade.checker.getExportsOfModule(out)) {
            pair(s, byExport.get(s.name));
          }
        }
        const scan = (n: ast.Node) => {
          if (ast.isIdentifier(n)) {
            const at = exact(n);
            if (at && ast.isIdentifier(at)) {
              pair(facade.checker.getSymbolAtLocation(n), checker.getSymbolAtLocation(at));
            }
          }
          if (ast.isClassDeclaration(n)) {
            indexBase(n);
          }
          n.forEachChild(scan);
        };
        scan(sourceFile);
      }
    }
    function bound(name: ast.DeclarationName) {
      index();
      const symbol = facade.checker.getSymbolAtLocation(name);
      return symbol && owners.get(unalias(facade.checker, symbol).id)?.name;
    }

    // A nameless default factory can still own a native synthesized return
    // member. The emitted `default` token has an exact source-map edge; both
    // declarations must also be actual module exports in their own checker.
    function anonymousDefault(n: ast.Node): ast.Node | undefined {
      if (
        n.parent !== sourceFile ||
        !(ast.isFunctionDeclaration(n) || ast.isClassDeclaration(n)) ||
        n.name
      ) {
        return;
      }
      const token = n.modifiers?.find((m) => m.kind === ast.SyntaxKind.DefaultKeyword);
      const d = token && exact(token)?.parent;
      if (
        !d ||
        d.kind !== n.kind ||
        d.parent !== source ||
        !(ast.isFunctionDeclaration(d) || ast.isClassDeclaration(d)) ||
        d.name ||
        !exported.has(checker.getSymbolOfDeclaration(d).id)
      ) {
        return;
      }
      const module = facade.checker.getSymbolAtLocation(sourceFile);
      const symbol = facade.checker.getSymbolOfDeclaration(n);
      return module && facade.checker.getExportsOfModule(module).some((s) => s.id === symbol.id)
        ? d
        : undefined;
    }

    const print = (n: ast.Node): PublishedSyntax => ({
      api,
      file,
      source: result.text,
      kind: n.kind,
      start: n.getStart(),
      end: n.end,
    });
    const vars = new Map<Fragment, ast.VariableDeclaration>();
    const localType = localTypeReader(source, checker, facade.checker, exact, print, ledger);
    let valid = true;
    function visit(n: ast.Node, parent?: Fragment, typeOwner?: Fragment) {
      const name = nameOf(n);
      // Private class state emitted with no type is not observable. A literal
      // may be published as an initializer rather than a type annotation.
      const typed =
        ast.isVariableDeclaration(n) ||
        ast.isBindingElement(n) ||
        ("type" in n && !!n.type) ||
        ("initializer" in n && !!n.initializer);
      let scope = parent;
      const anonymous = name ? undefined : anonymousDefault(n);
      if (name || anonymous) {
        const at = name && exact(name);
        const mapped = at && namedTypeSite(at) ? at : undefined;
        const def =
          ast.isVariableDeclaration(n) && name && ast.isIdentifier(name) && name.text === temporary
            ? originalDefault
            : undefined;
        let owner: ast.Node | undefined =
          mapped ??
          def ??
          anonymous ??
          (name && !parent && (typed || ast.isModuleDeclaration(n)) ? bound(name) : undefined);
        let printed = n;
        if (!owner && ast.isVariableDeclaration(n) && n.type) {
          index();
          const base = bases.get(n);
          if (base) {
            // The helper's chosen name is private. Its whole native base type,
            // including constructors and inherited members, is public.
            owner = base;
            printed = n.type;
          }
        }
        if (owner) {
          scope = {
            owner,
            syntax: print(printed),
            guarded: false,
          };
          fragments.push(scope);
          if (printed === n && ast.isVariableDeclaration(n)) {
            vars.set(scope, n);
          }
          if (typed && !mapped && !def && !anonymous) {
            (typeOwner ?? scope).guarded = true;
          }
          if (typed && mapped) {
            names.add(mapped);
          }
        } else if (typed) {
          if (scope) {
            (typeOwner ?? scope).guarded = true;
          } else {
            valid = false;
          }
        }
      }
      // A serialized type belongs to its published binding. A member deep
      // inside can map first to a source object, then to the checked seal of
      // that same object. Keep checking the whole owning declaration, rather
      // than requiring an incidental member token to remain its source.
      n.forEachChild((child) =>
        visit(child, scope, typeOwner ?? ("type" in n && n.type === child ? scope : undefined)),
      );
    }
    visit(sourceFile);
    for (const [f, d] of vars) {
      const local = localType(d, f.guarded);
      if (local) {
        f.syntax = { ...f.syntax, local };
      }
    }
    return valid ? { names, fragments } : undefined;
  }
}

/** A serializer can synthesize a consumer-visible member with no source
 * token (for example an anonymous class's public field). Retain the native
 * emitted declaration under its authenticated owner, including overload
 * order, and check it once against the final native consumer interface. */
export class PublishedFragments {
  readonly #ledger: CaptureLedger;
  readonly #before = new Map<
    string,
    Map<string, { parts: PublishedPart[]; at: ReturnType<CaptureLedger["origin"]> }>
  >();
  constructor(ledger: CaptureLedger) {
    this.#ledger = ledger;
  }
  #key(f: Fragment) {
    return `${this.#ledger.declarationId(f.owner)}/${f.syntax.kind}`;
  }
  #groups(file: string, view: PublishedView, required: { has(key: string): boolean }) {
    const groups = new Map<
      string,
      { parts: PublishedPart[]; at: ReturnType<CaptureLedger["origin"]> }
    >();
    for (const f of view.fragments) {
      const key = this.#key(f);
      if (!required.has(key)) {
        continue;
      }
      const g = groups.get(key) ?? { parts: [], at: this.#ledger.origin(file, f.owner.getStart()) };
      g.parts.push(f.syntax);
      groups.set(key, g);
    }
    return groups;
  }
  remember(file: string, view: PublishedView) {
    const keys = new Set(view.fragments.filter((f) => f.guarded).map((f) => this.#key(f)));
    if (keys.size) {
      this.#before.set(file, this.#groups(file, view, keys));
    }
  }
  verify(file: string, current: () => PublishedView | undefined) {
    const previous = this.#before.get(file);
    if (!previous) {
      return;
    }
    const view = current();
    const now = view && this.#groups(file, view, previous);
    for (const [key, old] of previous) {
      const actual = now?.get(key);
      if (
        actual &&
        actual.parts.length === old.parts.length &&
        actual.parts.every((row, i) => unchanged(old.parts[i], row))
      ) {
        continue;
      }
      const at = actual?.at ?? old.at;
      throw new Error(
        `${at.file}:${at.line}:${at.column}: Macro expansion changed a native published declaration containing generated type syntax.`,
      );
    }
  }
}
