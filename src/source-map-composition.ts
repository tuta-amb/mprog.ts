import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { Project } from "typescript/sync";
import {
  externalMapURL,
  guardHostedMapRoute,
  mapError,
  rebaseSource,
  sourceAddress,
} from "./source-map-address.ts";
import { certifyOrigins, type NativeMap, remapPoints } from "./source-map-points.ts";
import type { MapProvenance } from "./source-map-provenance.ts";

interface Product {
  readonly text: string;
  readonly sourceFileName?: string;
}
export type NativeProducts = ReadonlyMap<string, Product>;
type Kind = "js" | "declaration";
const kindOf = (path: string): Kind | undefined => {
  if (/\.d\.(?:ts|mts|cts)$/u.test(path)) {
    return "declaration";
  }
  if (/\.(?:js|jsx|mjs|cjs)$/u.test(path)) {
    return "js";
  }
  return undefined;
};
const inlinePrefix = "data:application/json;base64,";
const stringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((x) => typeof x === "string");

function parseMap(path: string, json: string, source: string) {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    mapError(path, "invalid native map JSON");
  }
  if (!value || typeof value !== "object") {
    mapError(path, "invalid native map object");
  }
  const m = value as Partial<NativeMap>;
  if (
    m.version !== 3 ||
    m.file !== basename(path) ||
    !stringList(m.sources) ||
    m.sources.length !== 1 ||
    !stringList(m.names) ||
    typeof m.mappings !== "string" ||
    (m.sourceRoot !== undefined && typeof m.sourceRoot !== "string") ||
    (m.sourcesContent !== undefined &&
      (!stringList(m.sourcesContent) ||
        m.sourcesContent.length !== 1 ||
        m.sourcesContent[0] !== source)) ||
    Object.keys(value).some(
      (key) =>
        ![
          "version",
          "file",
          "sourceRoot",
          "sources",
          "names",
          "mappings",
          "sourcesContent",
        ].includes(key),
    )
  ) {
    mapError(path, "the native map is not a single verified source/product");
  }
  return m as NativeMap;
}

function readPair(
  path: string,
  owner: string,
  kind: Kind,
  products: NativeProducts,
  application: Project,
) {
  const code = products.get(path);
  const source = application.program.getSourceFile(owner);
  if (!code || code.sourceFileName !== owner || !source) {
    mapError(path, "missing native product owner");
  }
  // Match only the native final physical line. No multiline flag, searching
  // from the end also avoids quadratic scanning of authored fake directives.
  const withoutNewline = code.text.replace(/(?:\r\n|\n|\r)$/u, "");
  const start = Math.max(withoutNewline.lastIndexOf("\n"), withoutNewline.lastIndexOf("\r")) + 1;
  const marker = "//# sourceMappingURL=";
  if (!withoutNewline.startsWith(marker, start)) {
    mapError(path, "missing native terminal sourceMappingURL");
  }
  const begin = start + marker.length;
  const reference = withoutNewline.slice(begin);
  const inline = kind === "js" && !!application.parsedCommandLine.options.inlineSourceMap;
  const external = products.get(`${path}.map`);
  const productURL = pathToFileURL(path);
  let url = productURL;
  let trailer = reference;
  let json: string;
  if (inline) {
    if (!reference.startsWith(inlinePrefix) || external) {
      mapError(path, "invalid native inline map product");
    }
    const encoded = reference.slice(inlinePrefix.length);
    const data = Buffer.from(encoded, "base64");
    if (data.toString("base64") !== encoded) {
      mapError(path, "invalid native inline map base64");
    }
    json = data.toString("utf8");
  } else {
    if (!external || external.sourceFileName !== owner) {
      mapError(path, "missing external map or mismatched native owner");
    }
    const route = externalMapURL(path, reference, application.parsedCommandLine.options.mapRoot);
    url = route.url;
    // Declaration navigation uses TypeScript's native map route unchanged.
    if (kind === "js") {
      trailer = route.reference;
    }
    json = external.text;
  }
  const map = parseMap(path, json, source.originalText);
  const root = application.parsedCommandLine.options.sourceRoot;
  if ((map.sourceRoot ?? "") !== (root ? root.replace(/\/?$/u, "/") : "")) {
    mapError(path, "the native source root does not match the checked emission options");
  }
  const address = sourceAddress(owner, url, map.sourceRoot, map.sources[0], kind === "declaration");
  return {
    path,
    url,
    map,
    address,
    write(result: Map<string, string>, composition: string) {
      let final = trailer;
      if (inline) {
        final = inlinePrefix + Buffer.from(composition).toString("base64");
      } else {
        result.set(`${path}.map`, composition);
      }
      if (final !== reference) {
        result.set(
          path,
          code.text.slice(0, begin) + final + code.text.slice(withoutNewline.length),
        );
      }
    },
  };
}

/** A routed source can disappear from the final graph with its erased type
 * argument. Query only the original selected native producer's address;
 * neither its code nor its map becomes a publication product. */
function originalPair(original: Project, file: string, kind: Kind) {
  guardHostedMapRoute(original, [file], kind);
  const emit =
    kind === "js"
      ? original.program.getJavaScriptEmit([file])
      : original.program.getDeclarationEmit([file]);
  const outputs = [...emit.outputFiles];
  const code = outputs.filter(([path]) => kindOf(path) === kind);
  if (
    emit.emitSkipped ||
    emit.diagnostics.length ||
    code.length !== 1 ||
    outputs.some(
      ([path, product]) =>
        product.sourceFileName !== file || (path !== code[0][0] && path !== `${code[0][0]}.map`),
    )
  ) {
    mapError(file, "no native map witness for the original selected source");
  }
  return readPair(code[0][0], file, kind, emit.outputFiles, original);
}

type MapPair = ReturnType<typeof readPair>;

/** Native common-directory rules may change across a graph cut. The original
 * addresses can be used for a missing donor only when the surviving recipient
 * independently certifies the same path and route. */
function verifyRecipientWitness(owner: string, original: MapPair, final: MapPair) {
  if (
    original.path !== final.path ||
    original.url.href !== final.url.href ||
    original.map.sourceRoot !== final.map.sourceRoot ||
    original.map.sources[0] !== final.map.sources[0]
  ) {
    mapError(
      owner,
      "the original native recipient map witness disagrees with the final routed address",
    );
  }
}

/** Pair the selected program's actual emit. Its native bytes are carried
 * through verbatim except for the maps of nonidentity application sources. */
export function composeSourceMaps(
  original: Project,
  application: Project,
  applications: ReadonlySet<string>,
  expanded: ReadonlyMap<string, string>,
  proof: MapProvenance | undefined,
  products: NativeProducts,
): Map<string, string> {
  const { sources, changed } = certifyOrigins(original, application, applications, expanded, proof);
  const result = new Map([...products].map(([p, v]) => [p, v.text]));
  const options = application.parsedCommandLine.options;
  const kinds: Kind[] = [];
  if (!options.emitDeclarationOnly && (options.sourceMap || options.inlineSourceMap)) {
    kinds.push("js");
  }
  if (options.declarationMap) {
    kinds.push("declaration");
  }
  const index = new Map<string, Map<Kind, string>>();
  for (const [p, v] of products) {
    const kind = kindOf(p);
    const owner = v.sourceFileName;
    if (kind && owner) {
      const entries = index.get(owner) ?? new Map<Kind, string>();
      if (entries.has(kind)) {
        mapError(p, "duplicate native products for this owner");
      }
      entries.set(kind, p);
      index.set(owner, entries);
    } else if (owner && changed.has(owner)) {
      const sibling = p.slice(0, -4);
      if (
        !p.endsWith(".map") ||
        !kindOf(sibling) ||
        products.get(sibling)?.sourceFileName !== owner
      ) {
        mapError(p, "unexpected native map or mismatched product owner");
      }
    }
  }
  const pairs = new Map<string, MapPair>();
  function pair(path: string, owner: string, kind: Kind) {
    const cached = pairs.get(path);
    if (cached) {
      return cached;
    }
    const next = readPair(path, owner, kind, products, application);
    pairs.set(path, next);
    return next;
  }
  // One nonwriting native query per needed original owner/kind, not a
  // whole-project emit or a synthetic root. Local physical maps never use it.
  const witnessed = new Map<Kind, Map<string, MapPair>>();
  function witness(file: string, kind: Kind) {
    const entries = witnessed.get(kind) ?? new Map<string, MapPair>();
    const saved = entries.get(file);
    if (saved) {
      return saved;
    }
    const next = originalPair(original, file, kind);
    entries.set(file, next);
    witnessed.set(kind, entries);
    return next;
  }
  for (const [owner, plan] of changed) {
    for (const kind of kinds) {
      const path = index.get(owner)?.get(kind);
      if (!path) {
        mapError(owner, "missing requested native map-bearing product");
      }
      const recipient = pair(path, owner, kind);
      const files = [owner];
      const indices = new Map([[owner, 0]]);
      const encodedSources = [recipient.address.label];
      const targets = new Set([recipient.address.target.href]);
      function sourceIndex(file: string) {
        const existing = indices.get(file);
        if (existing !== undefined) {
          return existing;
        }
        const donor = index.get(file)?.get(kind);
        let address = donor ? pair(donor, file, kind).address : undefined;
        if (!address && recipient.address.target.href !== pathToFileURL(owner).href) {
          if (application.program.getSourceFile(file)) {
            mapError(file, "a surviving foreign source has no native map product");
          }
          verifyRecipientWitness(owner, witness(owner, kind), recipient);
          address = witness(file, kind).address;
        }
        const target = address ? address.target : pathToFileURL(file);
        if (targets.has(target.href)) {
          mapError(owner, "distinct native sources have the same logical address");
        }
        targets.add(target.href);
        const label = rebaseSource(
          owner,
          recipient.address,
          target,
          address ? address.label : undefined,
        );
        indices.set(file, files.length);
        files.push(file);
        encodedSources.push(label);
        return files.length - 1;
      }
      const product = products.get(path);
      if (!product) {
        mapError(path, "missing native generated text");
      }
      const points = remapPoints(recipient.map, product.text, plan, sources, sourceIndex);
      const composed = {
        ...recipient.map,
        sources: encodedSources,
        ...points,
        ...(recipient.map.sourcesContent && {
          sourcesContent: files.map(
            (file) => sources.get(file)?.text ?? mapError(path, "original source disappeared"),
          ),
        }),
      };
      recipient.write(result, JSON.stringify(composed));
    }
  }
  return result;
}
