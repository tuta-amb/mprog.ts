/** A configured context may name an actual retained ordinary global type.
 * The receipt identifies only its declaration; the two existing native
 * owner proofs below still inspect its selected dependency demands. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as ast from "typescript/ast";
import { type Project, SymbolFlags } from "typescript/sync";
import { verifyDeclarationFamilies } from "./configured-ambient-profile.ts";
import { contextOwnerDeclaration, verifyContextOwners } from "./configured-public-owners.ts";

export interface AmbientRootBinding {
  readonly config: string;
  readonly file: string;
  readonly path: string;
  readonly nameOffset: number;
  readonly start: number;
  readonly end: number;
  readonly kind: ast.SyntaxKind;
  readonly fingerprint: string;
}

export interface AmbientContextAuthority {
  readonly author: Project;
  /** Native discovery's detached ordinary source membership, at original bytes. */
  readonly retained: ReadonlyMap<string, string>;
}

function ordinary(p: Project, sf: ast.SourceFile) {
  return (
    p.program.getSourceFile(sf.fileName) === sf &&
    !sf.canonicalSourceFileName &&
    !sf.contentMapper &&
    !sf.supplementalSourceFileNames?.length &&
    !sf.virtualFileName &&
    sf.text === sf.originalText
  );
}

function globalOwner(p: Project, name: ast.Identifier) {
  // A local import alias that happens to have the same target, or a
  // same-spelled lexical declaration, is not the actual global lookup.
  const symbol = p.checker.getSymbolAtLocation(name);
  const global = p.checker.resolveName(name.text, SymbolFlags.Type);
  if (
    !symbol ||
    symbol !== global ||
    symbol.flags & SymbolFlags.Alias ||
    symbol.declarations.length !== 1
  ) {
    return;
  }
  const declaration = symbol.declarations[0].resolve();
  const declarationName = declaration && ast.getNameOfDeclaration(declaration);
  if (
    !declaration ||
    ("typeParameters" in declaration &&
      Array.isArray(declaration.typeParameters) &&
      declaration.typeParameters.length) ||
    !declarationName ||
    !ast.isIdentifier(declarationName) ||
    p.checker.getSymbolAtLocation(declarationName) !== symbol
  ) {
    return;
  }
  return { symbol, declaration, name: declarationName };
}

function receipt(p: Project, owner: NonNullable<ReturnType<typeof globalOwner>>) {
  const { declaration, name } = owner;
  const sf = declaration.getSourceFile();
  const meta = p.program.getSourceFileMetadata(sf.fileName);
  if (
    !p.configFileName ||
    !sf.isDeclarationFile ||
    !ordinary(p, sf) ||
    !meta ||
    meta.isDefaultLibrary ||
    meta.isFromExternalLibrary ||
    !p.program.getRootFileNames().includes(sf.fileName)
  ) {
    return;
  }
  return {
    config: p.configFileName,
    file: sf.fileName,
    path: sf.path,
    nameOffset: name.getStart(),
    start: declaration.getStart(),
    end: declaration.end,
    kind: declaration.kind,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([meta, sf.originalText]))
      .digest("hex"),
  } satisfies AmbientRootBinding;
}

function directReference(p: Project, n: ast.Node) {
  // This receipt is for one directly selected declaration, not a certificate
  // for arbitrary newly instantiated type arguments at a generated site.
  if (
    !ast.isIdentifier(n) ||
    !ast.isTypeReferenceNode(n.parent) ||
    n.parent.typeName !== n ||
    n.parent.typeArguments?.length
  ) {
    return;
  }
  const owner = globalOwner(p, n);
  const binding = owner && receipt(p, owner);
  return owner && binding ? { owner, binding } : undefined;
}

/** Only configured author peers expose this capability. The existing
 * author-peer adapter separately establishes their unchanged native graph. */
export function ambientRootBinding(p: Project, n: ast.Node): AmbientRootBinding | undefined {
  return directReference(p, n)?.binding;
}

class UnprovedAmbientRoot extends Error {}

/** Each verifier lives in exactly one selected receiving peer. Do not
 * retain a successful family proof across native revisions or stage cuts. */
export function ambientRootVerifier(authority: AmbientContextAuthority, peer: Project) {
  const { author, retained } = authority;
  const sameSelection =
    author.configFileName === peer.configFileName &&
    isDeepStrictEqual(author.parsedCommandLine.options, peer.parsedCommandLine.options);
  const sources = new Map<ast.SourceFile, ast.SourceFile | undefined>();
  function sourceOf(sf: ast.SourceFile) {
    if (sources.has(sf)) {
      return sources.get(sf);
    }
    const original = author.program.getSourceFile(sf.fileName);
    const metadata = peer.program.getSourceFileMetadata(sf.fileName);
    const library = metadata?.isDefaultLibrary;
    const valid =
      original &&
      metadata &&
      ordinary(peer, sf) &&
      ordinary(author, original) &&
      original.fileName === sf.fileName &&
      original.path === sf.path &&
      original.originalText === sf.originalText &&
      isDeepStrictEqual(author.program.getSourceFileMetadata(sf.fileName), metadata) &&
      (library || retained.get(sf.fileName) === sf.originalText);
    const result = valid ? original : undefined;
    sources.set(sf, result);
    return result;
  }
  const verified = new Set<number>();
  function fail(reason: string): never {
    throw new UnprovedAmbientRoot(reason);
  }
  return (n: ast.Node, binding: AmbientRootBinding): boolean => {
    if (!sameSelection) {
      return false;
    }
    const actual = directReference(peer, n);
    if (!actual || !isDeepStrictEqual(actual.binding, binding)) {
      return false;
    }
    const received = actual.owner.declaration;
    const file = sourceOf(received.getSourceFile());
    const name = file && ast.getTokenAtPosition(file, binding.nameOffset);
    const original = name && ast.isIdentifier(name) && globalOwner(author, name);
    if (!original || !isDeepStrictEqual(receipt(author, original), binding)) {
      return false;
    }
    if (verified.has(actual.owner.symbol.id)) {
      return true;
    }
    try {
      verifyDeclarationFamilies(
        author,
        peer,
        [original.symbol],
        [actual.owner.symbol],
        new Set(),
        fail,
        original.name.text,
        (a, b) => contextOwnerDeclaration(b) && sourceOf(b.getSourceFile()) === a.getSourceFile(),
      );
      verifyContextOwners(author, peer, received, sourceOf, fail);
    } catch (error) {
      if (error instanceof UnprovedAmbientRoot) {
        return false;
      }
      throw error;
    }
    verified.add(actual.owner.symbol.id);
    return true;
  };
}
