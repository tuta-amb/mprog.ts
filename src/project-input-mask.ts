import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type FileSystemCallbacks, serverFS } from "typescript/fs";

interface InputMask {
  readonly fs: FileSystemCallbacks | undefined;
  /** Names from the preliminary *native* config parse, not a directory walk. */
  readonly forRoots: (nativeRoots: readonly string[]) => readonly string[];
}

/** A removed path names one spelling, not every symlink to the same product.
 * Preserve the native OS host and resolver for all ordinary files. Only actual
 * files reaching an already verified owned product are absent. A new API gets
 * a new mask; in particular there is no process-wide realpath cache. */
export function projectInputMask(removedPaths: readonly string[]): InputMask {
  if (removedPaths.length === 0) {
    return { fs: undefined, forRoots: () => removedPaths };
  }
  const canonical = new Set(removedPaths.map((p) => realpathSync.native(p)));
  function hidden(path: string): boolean {
    if (!isAbsolute(path)) {
      return false;
    } // e.g. bundled:///libs
    try {
      return canonical.has(realpathSync.native(path));
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return false;
      }
      throw error;
    }
  }
  const useOS: typeof serverFS.useOS = serverFS.useOS;
  return {
    fs: {
      readFile: (path): typeof useOS | undefined => (hidden(path) ? undefined : useOS),
      fileExists: (path): typeof useOS | false => (hidden(path) ? false : useOS),
      stat: (path): typeof useOS | undefined => (hidden(path) ? undefined : useOS),
      // Do not reimplement the host's directory enumeration or symlink rules.
      getAccessibleEntries: useOS,
      directoryExists: useOS,
      realpath: useOS,
      writeFile: useOS,
      removeFile: useOS,
    },
    // Native glob expansion can list a symlink before it asks for the content.
    // Hide these exact spellings in the configured snapshot as well: a glob
    // skips the missing file, while a genuinely explicit "files" still errors.
    forRoots: (roots) => [...new Set([...removedPaths, ...roots.filter(hidden)])],
  };
}
