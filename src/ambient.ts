import { readFileSync } from "node:fs";

export const META_SPECIFIER = "mprog.ts/meta";

/** Mount the same declaration file exposed by the package. Never load a user's module. */
export function loadMetaDeclarations(): string {
  return readFileSync(new URL("../types/meta.d.ts", import.meta.url), "utf8");
}
