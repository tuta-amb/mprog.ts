/** Only the supervisor publishes. The compiler's native in-memory output is a
 * candidate, never permission to replace an unrelated file. */
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  below,
  checkProjectOutputRoot,
  digest,
  nextReceipt,
  type ProjectOwnership,
  physicalPath,
  plainPath,
  productName,
  readProjectOwnership,
  readRegular,
  stampName,
  stat,
} from "./project-ownership.ts";

export { checkProjectOutputRoot, readProjectOwnership };

interface Publication {
  readonly outDir: string;
  readonly mode: "full" | "declarations";
  readonly files: Iterable<readonly [absoluteName: string, text: string]>;
  readonly inputs: Iterable<string>;
  readonly revalidate: () => void | Promise<void>;
  /** Last monotonic deadline check, after synchronously verifying existing bytes. */
  readonly beforeCommit?: () => void;
  readonly signal?: AbortSignal;
}
const declaration = (name: string) => /\.d\.[cm]?ts(?:\.map)?$/u.test(name);
function productPath(path: string): string {
  // Normalize directories only. A different product filename cannot inherit
  // permission to replace an existing file, even on a folding volume.
  return join(physicalPath(dirname(path), "output"), basename(path));
}
function prepare(
  state: ProjectOwnership,
  root: string,
  files: Publication["files"],
  mode: Publication["mode"],
) {
  const previous = new Map<string, readonly [string, string]>();
  for (const entry of state.receipt?.files ?? []) {
    // The verified receipt can predate a directory's creation. Its original
    // spelling may now resolve to a different spelling of that same directory.
    const name = productName(below(root, productPath(join(root, entry[0]))));
    if (previous.has(name)) {
      throw new Error(`Duplicate owned output path: ${name}`);
    }
    previous.set(name, entry);
  }
  const next = new Map<string, string>();
  const writes = new Map<string, string>();
  if (mode === "declarations") {
    for (const [name, [, hash]] of previous) {
      if (!declaration(name)) {
        next.set(name, hash);
      }
    }
  }
  for (const [absolute, text] of files) {
    if (
      !isAbsolute(absolute) ||
      absolute.split(sep).includes("..") ||
      absolute.split("/").includes("..")
    ) {
      throw new Error(`Invalid native output path: ${absolute}`);
    }
    const target = productPath(absolute);
    const name = productName(below(root, target));
    if (mode === "declarations" && !declaration(name)) {
      throw new Error(`Unexpected non-declaration output: ${name}`);
    }
    if (next.has(name)) {
      throw new Error(`Duplicate output path: ${name}`);
    }
    plainPath(root, target);
    const old = readRegular(target);
    const priorHash = previous.get(name)?.[1];
    if (old !== undefined && priorHash !== digest(old)) {
      throw new Error(`Output is unowned or modified: ${absolute}`);
    }
    const hash = digest(text);
    next.set(name, hash);
    if (old === undefined || priorHash !== hash) {
      writes.set(name, text);
    }
  }
  const remove = [...previous.keys()].filter((name) => !next.has(name) && stat(join(root, name)));
  // Preserve the previous receipt's verified spelling for retained products;
  // a no-op rebuild must not change its stamp just to normalize a directory.
  const recorded = new Map(
    [...next].map(([name, hash]) => [previous.get(name)?.[0] ?? name, hash]),
  );
  return { writes, remove, receipt: nextReceipt(state, root, recorded) };
}
interface Swap {
  target: string;
  backup: string;
  staged?: string;
  exists: boolean;
}
function makeDir(path: string, created: Set<string>) {
  if (stat(path)?.isDirectory()) {
    return;
  }
  makeDir(dirname(path), created);
  try {
    mkdirSync(path);
    created.add(path);
  } catch (error) {
    if (!stat(path)?.isDirectory()) {
      throw error;
    }
  }
}
function clearEmpty(created: Set<string>) {
  for (const dir of [...created].reverse()) {
    try {
      rmdirSync(dir);
    } catch (error) {
      if (
        !["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")
      ) {
        throw error;
      }
    }
  }
}
function lock(path: string) {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Concurrent or unfinished mprog publication: ${path}`, { cause: error });
    }
    throw error;
  }
}
function stage(dir: string, index: number, text: string): string {
  const file = join(dir, `new-${index}`);
  writeFileSync(file, text, { flag: "wx" });
  return file;
}
function explain(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
// Backup on the same filesystem, then install with a *no-clobber* hard link.
// The underlying volume itself detects case-folded aliases during installation;
// a failed install never replaces an existing path, even of identical bytes.
function apply(swaps: readonly Swap[], created: Set<string>, recovery: () => void) {
  const undo: (() => void)[] = [];
  try {
    for (const { target, backup, staged, exists } of swaps) {
      makeDir(dirname(target), created);
      if (exists) {
        renameSync(target, backup);
        undo.push(() => renameSync(backup, target));
      }
      if (staged) {
        linkSync(staged, target);
        undo.push(() => unlinkSync(target));
      }
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length) {
      recovery();
      throw new AggregateError(
        [error, ...failures],
        `Publication failed and rollback was incomplete; retained backups: ${swaps.map((s) => s.backup).join(", ")} (${explain(error)})`,
      );
    }
    throw error;
  }
}
/** The single cutoff is after staging + revision/ownership verification. Once
 * replacement starts it completes or rolls back, never abandons half a commit.
 * This is not an atomic snapshot for readers or a power-loss recovery protocol. */
export async function publishProjectOutputs(
  ownership: ProjectOwnership,
  request: Publication,
): Promise<void> {
  request.signal?.throwIfAborted();
  const inputs = [...request.inputs];
  const files = [...request.files];
  const { mode } = request;
  const root = checkProjectOutputRoot(ownership, request.outDir, inputs);
  const meta = dirname(ownership.record);
  const created = new Set<string>();
  const locks: string[] = [];
  const temp: string[] = [];
  let keepBackups = false;
  let success = false;
  try {
    plainPath(ownership.dir, ownership.record);
    makeDir(meta, created);
    const configLock = `${ownership.record}.lock`;
    lock(configLock);
    locks.push(configLock);
    const fresh = readProjectOwnership(ownership.config);
    if (fresh.record !== ownership.record || fresh.token !== ownership.token) {
      throw new Error("Project ownership changed during analysis");
    }
    if (checkProjectOutputRoot(fresh, request.outDir, inputs) !== root) {
      throw new Error("Output root changed during publication");
    }
    const candidate = prepare(fresh, root, files, mode);
    makeDir(root, created);
    const rootLock = join(root, ".mprog-publish.lock");
    lock(rootLock);
    locks.push(rootLock);
    const outputTemp = mkdtempSync(join(root, ".mprog-stage-"));
    temp.push(outputTemp);
    const metaTemp = mkdtempSync(join(meta, ".stage-"));
    temp.push(metaTemp);
    const swaps: Swap[] = [];
    function add(target: string, dir: string, text?: string) {
      const index = swaps.length;
      swaps.push({
        target,
        backup: join(dir, `prior-${index}`),
        staged: text === undefined ? undefined : stage(dir, index, text),
        exists: !!stat(target),
      });
    }
    for (const [name, text] of candidate.writes) {
      add(join(root, name), outputTemp, text);
    }
    for (const name of candidate.remove) {
      add(join(root, name), outputTemp);
    }
    const generation = digest(candidate.receipt);
    if (generation !== fresh.token || !fresh.stamped) {
      add(join(root, stampName), outputTemp, generation);
    }
    if (generation !== fresh.token) {
      add(ownership.record, metaTemp, candidate.receipt);
    }
    await setImmediate();
    request.signal?.throwIfAborted();
    await request.revalidate();
    // A second publisher or an ordinary editor may have changed a former output
    // while the native worker ran. Do not certify bytes by an old digest.
    const final = readProjectOwnership(ownership.config);
    if (final.record !== fresh.record || final.token !== fresh.token) {
      throw new Error("Project ownership changed before commit");
    }
    if (checkProjectOutputRoot(final, request.outDir, inputs) !== root) {
      throw new Error("Output root changed during publication");
    }
    const verified = prepare(final, root, files, mode);
    if (
      verified.receipt !== candidate.receipt ||
      verified.writes.size !== candidate.writes.size ||
      [...verified.writes.keys()].some((n) => !candidate.writes.has(n)) ||
      verified.remove.length !== candidate.remove.length ||
      verified.remove.some((n, i) => n !== candidate.remove[i])
    ) {
      throw new Error("Output plan changed before commit");
    }
    request.signal?.throwIfAborted();
    request.beforeCommit?.();
    apply(swaps, created, () => {
      keepBackups = true;
    });
    success = true;
  } finally {
    if (!keepBackups) {
      for (const path of temp.reverse()) {
        rmSync(path, { recursive: true, force: true });
      }
      for (const path of locks.reverse()) {
        rmdirSync(path);
      }
    }
    if (!success) {
      clearEmpty(created);
    }
  }
}
