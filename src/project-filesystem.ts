import { realpathSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { createFileSystemWithLib, type RequestFileEntries } from "typescript/fs";

/**
 * The native compiler looks beside its *real* executable for lib.d.ts. Mount
 * that same spelling even if npm installed it under a junction or 8.3 alias.
 * Only canonicalize TypeScript's own disk mounts; do not expose the host FS.
 */
export function createProjectFileSystem(
  files: RequestFileEntries,
  defaultLibraryPath?: string,
): ReturnType<typeof createFileSystemWithLib> {
  const request = createFileSystemWithLib(files, { defaultLibraryPath });
  const symlinks: NonNullable<typeof request.symlinks> = {};
  for (const [mount, link] of Object.entries(request.symlinks ?? {})) {
    if (link.host && isAbsolute(link.target)) {
      try {
        const canonical = realpathSync.native(link.target).split(sep).join("/");
        symlinks[canonical] = { target: canonical, host: true };
        continue;
      } catch {
        // On some network shares metadata resolution fails even for readable
        // files. Like TypeScript, keep the original path in that case.
      }
    }
    symlinks[mount] = link;
  }
  return { ...request, symlinks };
}
