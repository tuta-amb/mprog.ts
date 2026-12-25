#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { runBuild } from "./build-worker.ts";
import { DEFAULT_TIMEOUT_MS, validTimeout } from "./worker-protocol.ts";

const HELP = `Usage: mprog <build|check|expand> <source> [options]
       mprog <build|check> -p <config-or-directory>
       mprog expand <source> -p <config-or-directory>
       mprog [build|check|expand] <--help|--version>

  build   Check and expand the project, then publish its configured outputs
  check   Check macro definitions, invocations, and expanded code; write nothing
  expand  Print the fully expanded TypeScript entry to stdout; write nothing

  -p, --project <path>    Select a project (otherwise use the source's native default)
  --root <directory>      Use explicit closed inputs rooted here, without a tsconfig
  --out-dir <directory>   Closed inputs only: output under --root (default: dist)
  --max-rounds <number>   Maximum expansion passes before reporting an error
  --timeout-ms <number>   Whole checked-build deadline (default: ${DEFAULT_TIMEOUT_MS} ms)
  -h, --help              Show this help
  -v, --version           Print version

Build only projects and macros you trust: compilation executes macro code.
`;
class UsageError extends Error {}
const commands = ["build", "check", "expand"] as const;
type Command = (typeof commands)[number];
function isCommand(value: string | undefined): value is Command {
  return commands.some((command) => command === value);
}
function options(argv: string[]) {
  const [command, ...rest] = argv;
  if (!isCommand(command)) {
    throw new UsageError("Expected build, check, or expand.");
  }
  let entry: string | undefined;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] === "-p" ? "--project" : rest[i];
    if (!arg.startsWith("-")) {
      if (entry) {
        throw new UsageError("Expected exactly one entry file.");
      }
      entry = arg;
      continue;
    }
    if (!["--root", "--out-dir", "--max-rounds", "--timeout-ms", "--project"].includes(arg)) {
      throw new UsageError("Unknown option: " + arg);
    }
    if (flags.has(arg)) {
      throw new UsageError("Repeated option: " + arg);
    }
    const value = rest[++i];
    if (!value || value.startsWith("-")) {
      throw new UsageError("Missing value for " + arg);
    }
    flags.set(arg, value);
  }
  const maxRounds = flags.has("--max-rounds") ? Number(flags.get("--max-rounds")) : undefined;
  if (
    maxRounds !== undefined &&
    (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 1024)
  ) {
    throw new UsageError("--max-rounds must be an integer between 1 and 1024.");
  }
  const timeoutMs = flags.has("--timeout-ms")
    ? Number(flags.get("--timeout-ms"))
    : DEFAULT_TIMEOUT_MS;
  if (!validTimeout(timeoutMs)) {
    throw new UsageError("--timeout-ms must be an integer between 1 and 2147483647.");
  }
  const project = flags.get("--project");
  if (project) {
    if (flags.has("--root") || flags.has("--out-dir")) {
      throw new UsageError("Use compilerOptions.rootDir and outDir with --project.");
    }
    if ((command === "expand") !== Boolean(entry)) {
      throw new UsageError("With --project, only expand takes a source file, and requires one.");
    }
    return {
      profile: "configured" as const,
      command,
      project,
      entry,
      maxRounds,
      timeoutMs,
    };
  }
  const root = flags.get("--root");
  if (!root) {
    if (!entry || !/\.(?:[cm]?ts|tsx)$/u.test(entry) || /\.d\.[cm]?ts$/u.test(entry)) {
      throw new UsageError("Specify a TypeScript application source or select a config with -p.");
    }
    if (flags.has("--out-dir")) {
      throw new UsageError(
        "Use compilerOptions.outDir for a project, or pass --root for closed inputs.",
      );
    }
    return {
      profile: "configured" as const,
      command,
      project: undefined,
      entry,
      maxRounds,
      timeoutMs,
    };
  }
  if (!entry?.endsWith(".ts") || entry.endsWith(".d.ts")) {
    throw new UsageError("Closed inputs require a .ts entry file.");
  }
  if (flags.has("--out-dir") && command !== "build") {
    throw new UsageError("--out-dir is only valid with build.");
  }
  return {
    profile: "closed" as const,
    timeoutMs,
    command,
    entry: resolve(entry),
    root: resolve(root),
    outDir: flags.get("--out-dir") ?? "dist",
    maxRounds,
  };
}
function inside(parent: string, target: string) {
  const r = relative(parent, target);
  return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
}
function key(root: string, p: string) {
  return relative(root, p).split(sep).join("/");
}
function missing(e: unknown) {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}
async function noLinkedPath(root: string, path: string) {
  let component = root;
  for (const part of relative(root, path).split(sep)) {
    component = join(component, part);
    try {
      if ((await lstat(component)).isSymbolicLink()) {
        throw new Error("Refusing a symbolic link: " + component);
      }
    } catch (e) {
      if (missing(e)) {
        return;
      }
      throw e;
    }
  }
}
async function collect(root: string, out: string) {
  const files: Record<string, string> = Object.create(null);
  async function walk(dir: string) {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, d.name);
      if (
        d.name.startsWith(".") ||
        d.name === "node_modules" ||
        d.name === "dist" ||
        path === out ||
        d.isSymbolicLink()
      ) {
        continue;
      }
      if (d.isDirectory()) {
        await walk(path);
      } else if (d.isFile() && /\.(?:ts|tmacro)$/.test(d.name)) {
        files[key(root, path)] = await readFile(path, "utf8");
      }
    }
  }
  await walk(root);
  return files;
}
async function cli(argv: string[]) {
  // Information commands have the same exact standalone and subcommand forms.
  // Do not reinterpret malformed arguments or select a project for these.
  const info =
    argv.length === 1 || (argv.length === 2 && isCommand(argv[0])) ? argv.at(-1) : undefined;
  if (info === "--help" || info === "-h" || (info === "help" && argv.length === 1)) {
    process.stdout.write(HELP);
    return;
  }
  if (info === "--version" || info === "-v") {
    console.log(
      JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version,
    );
    return;
  }
  const opts = options(argv);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    await run(opts, controller.signal);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}
async function run(opts: ReturnType<typeof options>, signal: AbortSignal) {
  if (opts.profile === "configured") {
    const { runConfigured } = await import("./configured-command.ts");
    await runConfigured(opts, signal);
    return;
  }
  if (!inside(opts.root, opts.entry)) {
    throw new UsageError("Entry must be inside --root.");
  }
  const root = await realpath(opts.root);
  const entry = key(opts.root, opts.entry);
  const out = resolve(root, opts.outDir);
  if (
    !inside(root, out) ||
    relative(root, out)
      .split(sep)
      .some((part) => part.startsWith(".") || part === "node_modules")
  ) {
    throw new UsageError("Output must be a non-hidden subdirectory of the source root.");
  }
  if (inside(out, resolve(root, entry))) {
    throw new UsageError("Entry cannot be inside the output directory.");
  }
  if (opts.command === "build") {
    await noLinkedPath(root, out);
  }
  const files = await collect(root, out);
  if (!(entry in files)) {
    throw new Error("Entry not found in source root: " + entry);
  }
  const result = await runBuild(
    { entry, files, maxRounds: opts.maxRounds, timeoutMs: opts.timeoutMs, signal },
    opts.command === "expand",
  );
  signal.throwIfAborted();
  if (opts.command === "expand") {
    if (result.expanded[entry] === undefined) {
      throw new Error("Compiler returned no expanded source for " + entry);
    }
    process.stdout.write(result.expanded[entry].replace(/\n?$/, "\n"));
    return;
  }
  if (opts.command === "check") {
    return;
  }
  const outputs = Object.entries(result.js);
  if (!outputs.length) {
    throw new Error("Compiler returned no JavaScript files.");
  }
  for (const [name] of outputs) {
    const dest = resolve(out, name);
    if (!inside(out, dest) || !/\.m?js$/.test(name)) {
      throw new Error("Invalid compiler output path: " + name);
    }
    await noLinkedPath(root, dest);
  }
  // This is the publication boundary, after validation and before any write.
  signal.throwIfAborted();
  for (const [name, source] of outputs) {
    const dest = resolve(out, name);
    await mkdir(dirname(dest), { recursive: true });
    const tmp = join(dirname(dest), "." + basename(dest) + "." + randomUUID() + ".tmp");
    try {
      await writeFile(tmp, source, { encoding: "utf8", flag: "wx" });
      await rename(tmp, dest);
    } finally {
      await unlink(tmp).catch((e) => {
        if (!missing(e)) {
          throw e;
        }
      });
    }
  }
  process.stderr.write(
    `Built ${outputs.length} JavaScript file${outputs.length === 1 ? "" : "s"} in ${out}\n`,
  );
}

cli(process.argv.slice(2)).catch((e: unknown) => {
  const usage = e instanceof UsageError;
  process.stderr.write(
    "mprog: " +
      (e instanceof Error ? e.message : String(e)) +
      "\n" +
      (usage ? "Run mprog --help for usage.\n" : ""),
  );
  process.exitCode = usage ? 2 : 1;
});
