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
  const name = relative(base, path);
  if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) {
    return bad(`Expected a path strictly within ${base}`, path);
  }
  return name.split(sep).join("/");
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
  const out = resolve(outDir);
  const name = below(dir, out);
  if (name.split("/").some((p) => p.startsWith(".") || p.toLowerCase() === "node_modules")) {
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
  /** The native project's lexical config path; changing this can change extends and roots. */
  readonly config: string;
  /** Physical identity used only for ownership, never as the native config path. */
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
  if (state.config !== state.identity) {
    let alias = relative(state.config, state.identity) !== "";
    // Windows can return the same entry with different drive/path casing.
    // Do not mistake a case-only link on a case-sensitive volume for casing.
    for (let p = state.config; !alias && dirname(p) !== p; p = dirname(p)) {
      alias = !!stat(p)?.isSymbolicLink();
    }
    if (alias) {
      bad(
        "Publishing through an aliased config path is not supported; use a real config in the intended project context",
        state.config,
      );
    }
  }
  const root = rootPath(state.dir, outDir);
  const old = state.receipt;
  if (old && old.root !== below(state.dir, root)) {
    bad(`Output root relocation is not supported (previous root: ${old.root})`, root);
  }
  const stamp = readRegular(join(root, stampName));
  if (stamp?.toString("utf8") !== (state.stamped ? state.token : undefined)) {
    bad("Output root belongs to a different config or ownership changed", root);
  }
  for (const input of inputs) {
    let path = resolve(input);
    if (stat(path)) {
      path = realpathSync.native(path);
    }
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
