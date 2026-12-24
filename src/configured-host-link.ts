/** Native, nonexecuting link check for one demanded ordinary ESM closure.
 * It uses the exact bytes and the Node/TypeScript resolutions already proved
 * by the worker. VM linking, unlike require(ESM), never runs a user body. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import type { Module } from "node:vm";

export interface HostLinkSource {
  readonly url: string;
  readonly text: string;
  readonly edges: readonly (readonly [specifier: string, url: string])[];
}
interface Request {
  readonly root: string;
  readonly required: readonly string[];
  readonly sources: readonly HostLinkSource[];
}

async function link({ root, required, sources }: Request) {
  const { SourceTextModule, SyntheticModule } = await import("node:vm");
  const modules = new Map(
    sources.map(
      ({ url, text, edges }) =>
        [
          url,
          {
            code: new SourceTextModule(text, { identifier: url }),
            edges: new Map(edges),
          },
        ] as const,
    ),
  );
  const entry = modules.get(root);
  if (!entry) {
    throw new Error("No verified ordinary ESM entry");
  }
  const builtins = new Map<string, Promise<Module>>();
  await entry.code.link((specifier, parent) => {
    const target = modules.get(parent.identifier)?.edges.get(specifier);
    const source = target && modules.get(target);
    if (source) {
      return source.code;
    }
    // Only a genuine Node builtin may be loaded in the probe. A user module
    // is represented only by SourceTextModule and is never evaluated.
    if (!target || !isBuiltin(target)) {
      throw new Error(`No verified native ESM edge for ${specifier} from ${parent.identifier}`);
    }
    let builtin = builtins.get(target);
    if (!builtin) {
      builtin = import(target).then(
        (ns) => new SyntheticModule(Object.getOwnPropertyNames(ns), () => {}),
      );
      builtins.set(target, builtin);
    }
    return builtin;
  });
  // Pinned Node reports TLA for the complete linked graph without evaluation.
  // Older supported Node versions still get the source admission's TLA check.
  if (entry.code.hasAsyncGraph?.()) {
    throw new Error("top-level await is outside the synchronous ESM profile");
  }
  // Own keys resolve aliases and omit ambiguous stars. Reading descriptors
  // or values here could touch a still-uninitialized live binding.
  const names = new Set(Object.getOwnPropertyNames(entry.code.namespace));
  for (const name of required) {
    if (!names.has(name)) {
      throw new Error(`${root} has no unambiguous named ESM export ${JSON.stringify(name)}`);
    }
  }
}

export function verifyHostLink(
  root: string,
  sources: readonly HostLinkSource[],
  required: readonly string[],
  at: string,
): void {
  const checked = spawnSync(
    process.execPath,
    ["--experimental-vm-modules", "--no-warnings", fileURLToPath(import.meta.url)],
    {
      input: JSON.stringify({ root, required, sources } satisfies Request),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 65_536,
      windowsHide: true,
      // No user preloads in this nonexecuting proof process. Actual resolution
      // under the build's original conditions already happened in the worker.
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "NODE_OPTIONS"),
      ),
    },
  );
  if (checked.error || checked.status !== 0) {
    const detail =
      checked.error?.message ||
      checked.stderr.trim() ||
      `Node exited with ${checked.status ?? checked.signal}`;
    throw new Error(`${at}: configured ordinary build loader: native ESM link failed: ${detail}`);
  }
}

// Invoke this same module path (.ts in a source checkout, .js in a tarball).
if (import.meta.main) {
  try {
    await link(JSON.parse(readFileSync(0, "utf8")) as Request);
  } catch (e) {
    process.stderr.write(String(e));
    process.exitCode = 1;
  }
}
