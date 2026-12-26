/** Read-only half of configured publication. Neither a shared directory nor its
 * contents establish ownership. The config receipt and output stamp must agree. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const stampName = ".mprog-owner";
export const digest = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");
export function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}
function bad(message: string, path: string): never {
  throw new Error(`${message}: ${path}`);
}
export function below(base: string, path: string): string {
  // Both directory prefixes have already been resolved on disk. Windows
  // path.relative would also fold names in case-sensitive directories.
  const absolute = resolve(path);
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (absolute === base || !absolute.startsWith(prefix)) {
    return bad(`Expected a path strictly within ${base}`, path);
  }
  return absolute.slice(prefix.length).split(sep).join("/");
}

// Windows can expand a short name or restore case without changing a single
// directory entry. Verify every differing ancestor without following links:
// the same final file alone says nothing about config-relative resolution.
function plainSpelling(selected: string, physical: string): boolean {
  let a = selected;
  let b = physical;
  while (a !== b) {
    if (process.platform !== "win32") {
      return false;
    }
    const left = lstatSync(a, { bigint: true });
    const right = lstatSync(b, { bigint: true });
    if (left.isSymbolicLink() || left.dev !== right.dev || left.ino !== right.ino) {
      return false;
    }
    if (dirname(a) === a || dirname(b) === b) {
      return dirname(a) === a && dirname(b) === b;
    }
    a = dirname(a);
    b = dirname(b);
  }
  return true;
}

/** A Windows OS alias and its expanded spelling name the same native input
 * only when every differing directory entry is identical and not a link.
 * Keep true lexical aliases (including file symlinks and junctions).
 * Missing inputs remain for the native project's ordinary diagnostics. */
export function nativeInputSpelling(path: string): string {
  const lexical = resolve(path);
  if (process.platform !== "win32") {
    return lexical;
  }
  const input = stat(lexical);
  if (!input || input.isSymbolicLink()) {
    return lexical;
  }
  const physical = realpathSync.native(lexical);
  return plainSpelling(lexical, physical) ? physical : lexical;
}

// Native emit can name a tree which has not been created yet. Resolve only
// its existing prefix and retain the missing suffix exactly as requested.
export function physicalPath(path: string, kind: "input" | "output"): string {
  let existing = resolve(path);
  while (!stat(existing) && dirname(existing) !== existing) {
    existing = dirname(existing);
  }
  const physical = realpathSync.native(existing);
  if (kind === "output" && !plainSpelling(existing, physical)) {
    bad("Refusing an output path through a link", path);
  }
  return join(physical, relative(existing, path));
}
// Native TS products are regular files. Never follow a link while deciding that
// an existing path belongs to us, including a Windows directory junction.
export function plainPath(base: string, path: string): void {
  const parts = below(base, path).split("/");
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const s = stat(current);
    if (!s) {
      return;
    }
    if (s.isSymbolicLink()) {
      bad("Refusing an output path through a link", current);
    }
    if (index < parts.length - 1 && !s.isDirectory()) {
      bad("Expected a real directory", current);
    }
  }
}
export function readRegular(path: string): Buffer | undefined {
  const s = stat(path);
  if (!s) {
    return undefined;
  }
  if (!s.isFile()) {
    bad("Expected a regular file (not a link or directory)", path);
  }
  return readFileSync(path);
}
export function productName(name: string): string {
  if (
    !name ||
    name
      .split("/")
      .some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          p.includes("\\") ||
          p.includes("\0") ||
          p.toLowerCase() === ".git" ||
          p.toLowerCase() === "node_modules" ||
          p.toLowerCase().startsWith(".mprog") ||
          (process.platform === "win32" &&
            (/[<>:"|?*]|[ .]$/u.test(p) ||
              /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p))),
      )
  ) {
    bad("Invalid or reserved product path", name);
  }
  return name;
}
function rootPath(dir: string, outDir: string): string {
  if (!isAbsolute(outDir)) {
    bad("Expected an absolute output root", outDir);
  }
  const out = physicalPath(outDir, "output");
  const name = productName(below(dir, out));
  if (name.split("/").some((p) => p.startsWith("."))) {
    bad("Output root must be a non-hidden project subdirectory", out);
  }
  plainPath(dir, out);
  const s = stat(out);
  if (s && !s.isDirectory()) {
    bad("Expected an output directory", out);
  }
  return out;
}

interface Receipt {
  readonly version: 1;
  readonly owner: string;
  readonly root: string;
  /** Portable relative product name and SHA-256 of the published bytes. */
  readonly files: readonly (readonly [string, string])[];
}
function parse(bytes: Buffer, owner: string): Receipt {
  const r: unknown = JSON.parse(bytes.toString("utf8"));
  if (
    !r ||
    typeof r !== "object" ||
    !("version" in r) ||
    r.version !== 1 ||
    !("owner" in r) ||
    r.owner !== owner ||
    !("root" in r) ||
    typeof r.root !== "string" ||
    !("files" in r) ||
    !Array.isArray(r.files)
  ) {
    throw new Error("Invalid or mismatched mprog ownership receipt");
  }
  const seen = new Set<string>();
  for (const entry of r.files) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry[1]) ||
      seen.has(entry[0])
    ) {
      throw new Error("Invalid product in mprog ownership receipt");
    }
    seen.add(productName(entry[0]));
  }
  return r as Receipt;
}
export interface ProjectOwnership {
  /** Keep the selected lexical config for the publication guard, even if
   * native input spelling pins an independently verified Windows alias. */
  readonly config: string;
  /** Physical ownership identity, not by itself permission to change a
   * native project context (e.g. through a directory or config-file link). */
  readonly identity: string;
  readonly dir: string;
  readonly owner: string;
  readonly record: string;
  readonly receipt: Receipt | undefined;
  readonly token: string | undefined;
  readonly removedPaths: readonly string[];
  readonly stamped: boolean;
}
export function readProjectOwnership(selected: string): ProjectOwnership {
  const config = resolve(selected);
  const identity = realpathSync.native(config);
  const dir = dirname(identity);
  const owner = digest(identity);
  const record = join(dir, ".mprog", `${owner}.json`);
  plainPath(dir, record);
  const bytes = readRegular(record);
  const receipt = bytes && parse(bytes, owner);
  const token = bytes && digest(bytes);
  const removedPaths: string[] = [];
  let stamped = false;
  if (receipt) {
    const root = rootPath(dir, join(dir, productName(receipt.root)));
    const stamp = join(root, stampName);
    const seal = readRegular(stamp);
    stamped = seal !== undefined;
    if (stamped && seal?.toString("utf8") !== token) {
      bad("Changed mprog ownership stamp", stamp);
    }
    for (const [name, hash] of receipt.files) {
      const path = join(root, name);
      plainPath(root, path);
      const value = readRegular(path);
      if (value !== undefined) {
        if (!stamped) {
          bad("Missing mprog ownership stamp for existing output", path);
        }
        if (digest(value) !== hash) {
          bad("Refusing a modified owned output", path);
        }
        removedPaths.push(path);
      }
    }
    removedPaths.push(record);
    if (stamped) {
      removedPaths.push(stamp);
    }
  }
  return { config, identity, dir, owner, record, receipt, token, removedPaths, stamped };
}
export function checkProjectOutputRoot(
  state: ProjectOwnership,
  outDir: string,
  inputs: Iterable<string> = [],
): string {
  // A file or directory link can select a different native program at the same
  // physical config. Until publication can establish equivalence, never let
  // that lexical project reuse/prune the physical config's last generation.
  if (
    realpathSync.native(state.config) !== state.identity ||
    !plainSpelling(state.config, state.identity)
  ) {
    bad(
      "Publishing through an aliased config path is not supported; use a real config in the intended project context",
      state.config,
    );
  }
  const root = rootPath(state.dir, outDir);
  const old = state.receipt;
  if (old && rootPath(state.dir, join(state.dir, old.root)) !== root) {
    bad(`Output root relocation is not supported (previous root: ${old.root})`, root);
  }
  const stamp = readRegular(join(root, stampName));
  if (stamp?.toString("utf8") !== (state.stamped ? state.token : undefined)) {
    bad("Output root belongs to a different config or ownership changed", root);
  }
  for (const input of inputs) {
    const path = physicalPath(input, "input");
    const rel = relative(root, path);
    if (!rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      bad("Output root overlaps a project input", input);
    }
  }
  return root;
}
export function nextReceipt(
  state: ProjectOwnership,
  root: string,
  files: ReadonlyMap<string, string>,
): string {
  const receipt: Receipt = {
    version: 1,
    owner: state.owner,
    root: below(state.dir, root),
    files: [...files].sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
  };
  return `${JSON.stringify(receipt)}\n`;
}
