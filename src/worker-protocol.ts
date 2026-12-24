/** Private to one installed version of the compiler. Native checker objects,
 * functions and application values never leave the worker. */
import { isBuiltin } from "node:module";
import { isAbsolute } from "node:path";
import type { HostExecutableEvidence, HostResolution } from "./configured-host-loader.ts";
import type { RuntimeProof } from "./configured-runtime.ts";
import type { DefinitionDiagnostic } from "./definition-diagnostic.ts";
import type { MapProvenance } from "./source-map-provenance.ts";

export interface BuildSite {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly macro: string;
}
type Files = [string, string][];
const candidateFields = [
  "revision",
  "expanded",
  "provenance",
  "runtimeProofs",
  "hostExecutable",
] as const;
export interface Run {
  v: 1;
  kind: "run";
  entry: string;
  files: Files;
  maxRounds?: number;
}

/** A separate, native disk-project request. The supervisor has already checked
 * the selected config and ownership; the worker must reopen that same revision. */
export interface ConfiguredRun {
  v: 1;
  kind: "run-configured";
  config: string;
  removedPaths: readonly string[];
  expectedRevision: string;
  maxRounds?: number;
}

/** Only native planning data crosses this boundary. A candidate already ran
 * its builders in the separate configured expansion operation. */
export interface ConfiguredPlanRun {
  v: 1;
  kind: "plan-configured";
  config: string;
  removedPaths: readonly string[];
  build: boolean;
  entry?: string;
  candidate?: {
    readonly revision: string;
    readonly expanded: readonly (readonly [string, string])[];
    readonly provenance?: MapProvenance;
    readonly runtimeProofs?: readonly RuntimeProof[];
    readonly hostExecutable?: HostExecutableEvidence;
  };
}

interface PlanMetadata {
  readonly revision: string;
  readonly inputs: readonly string[];
  readonly outDir?: string;
  readonly noEmit: boolean;
  readonly declarationOnly: boolean;
}

type PlanWire =
  | (PlanMetadata & { kind: "expansion" })
  | (PlanMetadata & { kind: "ready"; files: Files; expanded?: string });

/** Native file-only selection precedes ownership and planning. Keep the
 * selected lexical file path, including any native symlink context. */
export interface ConfiguredDiscoveryRun {
  v: 1;
  kind: "discover-configured";
  entry: string;
}

export type Request = Run | ConfiguredRun | ConfiguredPlanRun | ConfiguredDiscoveryRun;

export type Reply =
  | { v: 1; kind: "phase"; site: BuildSite | null }
  | { v: 1; kind: "result"; expanded: Files; js: Files; rounds: number }
  | {
      v: 1;
      kind: "configured-result";
      revision: string;
      expanded: Files;
      rounds: number;
      provenance?: MapProvenance;
      runtimeProofs?: readonly RuntimeProof[];
      hostExecutable?: HostExecutableEvidence;
    }
  | { v: 1; kind: "configured-plan"; plan: PlanWire }
  | { v: 1; kind: "configured-discovery"; entry: string; config: string }
  | { v: 1; kind: "failure"; message: string; diagnostics?: readonly DefinitionDiagnostic[] };

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const uint = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const absolutePath = (v: unknown): v is string =>
  typeof v === "string" && !v.includes("\0") && isAbsolute(v);
const revision = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const rounds = (v: unknown) => v === undefined || (uint(v) && v > 0 && v <= 1024);
const only = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).every((key) => keys.includes(key));
function absolutePaths(v: unknown): v is readonly string[] {
  return Array.isArray(v) && v.every(absolutePath) && new Set(v).size === v.length;
}
function files(v: unknown): v is Files {
  if (!Array.isArray(v)) {
    return false;
  }
  const names = new Set<string>();
  for (const pair of v) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string" ||
      names.has(pair[0])
    ) {
      return false;
    }
    names.add(pair[0]);
  }
  return true;
}
export function isRun(v: unknown): v is Run {
  return (
    record(v) &&
    v.v === 1 &&
    v.kind === "run" &&
    typeof v.entry === "string" &&
    files(v.files) &&
    rounds(v.maxRounds)
  );
}
export function isConfiguredRun(v: unknown): v is ConfiguredRun {
  return (
    record(v) &&
    v.v === 1 &&
    v.kind === "run-configured" &&
    absolutePath(v.config) &&
    absolutePaths(v.removedPaths) &&
    revision(v.expectedRevision) &&
    rounds(v.maxRounds) &&
    only(v, ["v", "kind", "config", "removedPaths", "expectedRevision", "maxRounds"])
  );
}
function isConfiguredPlanRun(v: unknown): v is ConfiguredPlanRun {
  return (
    record(v) &&
    v.v === 1 &&
    v.kind === "plan-configured" &&
    absolutePath(v.config) &&
    absolutePaths(v.removedPaths) &&
    typeof v.build === "boolean" &&
    (v.entry === undefined || absolutePath(v.entry)) &&
    (v.candidate === undefined ||
      (record(v.candidate) &&
        configuredCandidate(v.candidate) &&
        only(v.candidate, candidateFields))) &&
    only(v, ["v", "kind", "config", "removedPaths", "build", "entry", "candidate"])
  );
}
export function isRequest(v: unknown): v is Request {
  return (
    isRun(v) ||
    isConfiguredRun(v) ||
    isConfiguredPlanRun(v) ||
    (record(v) &&
      v.v === 1 &&
      v.kind === "discover-configured" &&
      absolutePath(v.entry) &&
      only(v, ["v", "kind", "entry"]))
  );
}
function location(v: unknown) {
  return (
    record(v) &&
    typeof v.file === "string" &&
    uint(v.start) &&
    uint(v.length) &&
    typeof v.message === "string"
  );
}
function diagnostic(v: unknown) {
  return (
    record(v) &&
    location(v) &&
    typeof v.code === "string" &&
    /^(?:TS\d+|MP_(?:READ|STAGE|CONTRACT|IMPORT|INTRINSIC))$/u.test(v.code) &&
    Array.isArray(v.related) &&
    v.related.every(location)
  );
}
function executableURL(v: unknown) {
  if (typeof v !== "string" || !URL.canParse(v)) {
    return false;
  }
  const url = new URL(v);
  return url.protocol === "file:" && !url.search && !url.hash;
}

function observedRevision(v: unknown) {
  if (v === null) {
    return true;
  }
  if (typeof v !== "string") {
    return false;
  }
  try {
    // The runtime proof includes physical identity as well as file bytes. It
    // is the canonical [realpath, SHA-256] fingerprint, not the project hash.
    const fingerprint: unknown = JSON.parse(v);
    return (
      Array.isArray(fingerprint) &&
      fingerprint.length === 2 &&
      absolutePath(fingerprint[0]) &&
      revision(fingerprint[1])
    );
  } catch {
    return false;
  }
}

function observation(v: unknown): v is RuntimeProof["observations"][number] {
  return (
    record(v) &&
    absolutePath(v.path) &&
    observedRevision(v.revision) &&
    only(v, ["path", "revision"])
  );
}

function exportName(v: unknown): v is string {
  // A ModuleExportName is a string key, not a path. Native linking checks
  // membership; even the empty string and an embedded NUL can name a binding.
  return typeof v === "string";
}

function runtimeProof(v: unknown): v is RuntimeProof {
  return (
    record(v) &&
    typeof v.at === "string" &&
    exportName(v.exportName) &&
    absolutePath(v.importer) &&
    absolutePath(v.origin) &&
    typeof v.originalSpecifier === "string" &&
    typeof v.specifier === "string" &&
    executableURL(v.url) &&
    typeof v.local === "boolean" &&
    (v.local
      ? v.conditional === undefined
      : record(v.conditional) &&
        (v.conditional.declaration === undefined || absolutePath(v.conditional.declaration)) &&
        Array.isArray(v.conditional.conditions) &&
        v.conditional.conditions.every((c) => typeof c === "string") &&
        only(v.conditional, ["declaration", "conditions"])) &&
    Array.isArray(v.observations) &&
    v.observations.every(observation) &&
    new Set(v.observations.map((item) => item.path)).size === v.observations.length &&
    only(v, [
      "at",
      "exportName",
      "importer",
      "origin",
      "originalSpecifier",
      "specifier",
      "url",
      "local",
      "conditional",
      "observations",
    ])
  );
}

function hostResolution(v: unknown): v is HostResolution {
  return (
    record(v) &&
    absolutePath(v.importer) &&
    typeof v.specifier === "string" &&
    v.specifier.length > 0 &&
    !v.specifier.includes("\0") &&
    typeof v.url === "string" &&
    (executableURL(v.url) || (v.url.startsWith("node:") && isBuiltin(v.url))) &&
    (v.names === undefined ||
      (!isBuiltin(v.url) &&
        (v.names === null ||
          (Array.isArray(v.names) &&
            v.names.every(exportName) &&
            new Set(v.names).size === v.names.length)))) &&
    only(v, ["specifier", "importer", "url", "names"])
  );
}

/** A checked ordinary build dependency can additionally resolve Node builtins.
 * File fingerprints deliberately reuse the same physical-revision evidence as
 * transported application edges; no loader capabilities cross IPC. */
function hostExecutable(v: unknown): v is HostExecutableEvidence {
  return (
    record(v) &&
    Array.isArray(v.files) &&
    v.files.every(observation) &&
    new Set(v.files.map((item) => item.path)).size === v.files.length &&
    Array.isArray(v.resolutions) &&
    v.resolutions.every(hostResolution) &&
    new Set(v.resolutions.map((item) => JSON.stringify([item.importer, item.specifier]))).size ===
      v.resolutions.length &&
    only(v, ["files", "resolutions"])
  );
}

/** Only shape and expanded coverage are knowable at IPC. The fresh native planner
 * must separately authenticate original file membership, bounds, and copied slices. */
function mapProvenance(v: unknown, expanded: Files): v is MapProvenance {
  if (!Array.isArray(v)) {
    return false;
  }
  const lengths = new Map(expanded.map(([file, text]) => [file, text.length]));
  for (const row of v) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !absolutePath(row[0]) ||
      !Array.isArray(row[1])
    ) {
      return false;
    }
    const size = lengths.get(row[0]);
    if (size === undefined) {
      return false;
    }
    lengths.delete(row[0]);
    let used = 0;
    for (const run of row[1]) {
      if (
        !Array.isArray(run) ||
        (run.length !== 1 && run.length !== 3) ||
        !uint(run[0]) ||
        run[0] === 0 ||
        run[0] > size - used ||
        (run.length === 3 &&
          (!absolutePath(run[1]) || !uint(run[2]) || !Number.isSafeInteger(run[2] + run[0])))
      ) {
        return false;
      }
      used += run[0];
    }
    if (used !== size) {
      return false;
    }
  }
  return true;
}

function configuredCandidate(v: Record<string, unknown>) {
  return (
    revision(v.revision) &&
    files(v.expanded) &&
    v.expanded.every(([name]) => absolutePath(name)) &&
    (v.provenance === undefined || mapProvenance(v.provenance, v.expanded)) &&
    (v.runtimeProofs === undefined ||
      (Array.isArray(v.runtimeProofs) && v.runtimeProofs.every(runtimeProof))) &&
    (v.hostExecutable === undefined || hostExecutable(v.hostExecutable))
  );
}

function plan(v: unknown): v is PlanWire {
  if (
    !record(v) ||
    !absolutePaths(v.inputs) ||
    (v.outDir !== undefined && !absolutePath(v.outDir)) ||
    typeof v.noEmit !== "boolean" ||
    typeof v.declarationOnly !== "boolean"
  ) {
    return false;
  }
  const keys = ["kind", "revision", "inputs", "outDir", "noEmit", "declarationOnly"];
  if (v.kind === "expansion") {
    return revision(v.revision) && only(v, keys);
  }
  return (
    v.kind === "ready" &&
    (v.revision === "" || revision(v.revision)) &&
    files(v.files) &&
    v.files.every(([name]) => absolutePath(name)) &&
    (!v.noEmit || v.files.length === 0) &&
    (v.expanded === undefined || typeof v.expanded === "string") &&
    only(v, [...keys, "files", "expanded"])
  );
}

/** Structural validity alone cannot certify an answer for the requested plan.
 * In particular, a final source candidate cannot receive a new demand for
 * expansion, nor can validation-only planning return publishable products. */
export function matchesConfiguredPlan(request: ConfiguredPlanRun, result: PlanWire): boolean {
  if (
    request.candidate &&
    (result.kind !== "ready" || request.candidate.revision !== result.revision)
  ) {
    return false;
  }
  if (request.build && !result.noEmit && (!result.outDir || !result.revision)) {
    return false;
  }
  if (result.kind === "ready") {
    if ((!request.build || result.noEmit) && result.files.length) {
      return false;
    }
    if ((request.entry !== undefined) !== (result.expanded !== undefined)) {
      return false;
    }
  }
  return true;
}
export function isReply(v: unknown): v is Reply {
  if (!record(v) || v.v !== 1) {
    return false;
  }
  switch (v.kind) {
    case "result":
      return uint(v.rounds) && files(v.expanded) && files(v.js);
    case "configured-result":
      return (
        configuredCandidate(v) &&
        uint(v.rounds) &&
        only(v, ["v", "kind", "rounds", ...candidateFields])
      );
    case "configured-plan":
      return plan(v.plan) && only(v, ["v", "kind", "plan"]);
    case "configured-discovery":
      return (
        absolutePath(v.entry) && absolutePath(v.config) && only(v, ["v", "kind", "entry", "config"])
      );
    case "failure":
      return (
        typeof v.message === "string" &&
        (v.diagnostics === undefined ||
          (Array.isArray(v.diagnostics) && v.diagnostics.every(diagnostic)))
      );
    case "phase": {
      const s = v.site;
      return (
        s === null ||
        (record(s) &&
          typeof s.file === "string" &&
          typeof s.macro === "string" &&
          uint(s.line) &&
          s.line > 0 &&
          uint(s.column) &&
          s.column > 0)
      );
    }
    default:
      return false;
  }
}

/** One write in flight plus one newest observation. A synchronous nested
 * caller can submit an observation without awaiting the underlying channel;
 * only the driver's existing async boundaries need to await this drain. */
export function createPhaseReporter(send: (site: BuildSite | null) => Promise<void>) {
  let latest: BuildSite | null | undefined;
  let draining: Promise<void> | undefined;
  async function drain() {
    try {
      while (latest !== undefined) {
        const next = latest;
        latest = undefined;
        await send(next);
      }
    } finally {
      draining = undefined;
    }
  }
  return (site: BuildSite | null) => {
    latest = site;
    draining ??= drain();
    return draining;
  };
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export function validTimeout(n: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
}

/** Forward only explicitly supported resolution flags, not the parent entry
 * point, debugger, test runner, loader or eval source. NODE_OPTIONS is inherited
 * verbatim and interpreted by Node, not tokenized by this compiler. */
export function workerArguments(argv: readonly string[], configured = false) {
  const result: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = (eq < 0 ? arg : arg.slice(0, eq)).replaceAll("_", "-");
    if (name === "--conditions" || name === "-C") {
      const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) {
        throw new Error("Missing Node package condition");
      }
      result.push(`--conditions=${value}`);
    } else if (
      [
        "--addons",
        "--no-addons",
        "--preserve-symlinks",
        "--no-preserve-symlinks",
        "--require-module",
        "--no-require-module",
        "--experimental-require-module",
        "--no-experimental-require-module",
      ].includes(name)
    ) {
      // These switches control Node's package conditions and module identity.
      // Forward the actual options in order so they can override NODE_OPTIONS.
      result.push(arg);
    } else if (
      [
        "--config-file",
        "--experimental-config-file",
        "--experimental-default-config-file",
      ].includes(name)
    ) {
      throw new Error(`Unsupported Node worker resolution configuration: ${name}`);
    } else if (
      eq < 0 &&
      ["-e", "--eval", "-r", "--require", "--import", "--experimental-loader", "--loader"].includes(
        name,
      )
    ) {
      i++; // Its required argument is source or a path, not a Node switch.
    }
    // Do not consume an argument for -p/--print: its optional source is a
    // non-option (already ignored here). A following switch still applies.
  }
  if (configured) {
    // The configured linker needs Node's own parent-relative ESM resolver.
    result.push("--experimental-import-meta-resolve");
  }
  return result;
}
