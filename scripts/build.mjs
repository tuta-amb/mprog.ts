// Compile into a fresh sibling of dist: source-map paths stay valid after it moves.
import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
const owner = ".mprog-build-output";
const stamp = "Generated mprog.ts distribution; do not edit.\n";
const tsc = join(
  dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
  "bin",
  "tsc",
);

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (e) {
    if (e.code !== "ENOENT") {
      throw e;
    }
  }
}

async function build() {
  const prior = await statIfPresent(dist);
  if (prior && !prior.isDirectory()) {
    throw new Error("Refusing to replace dist: expected a real directory, not a link or file.");
  }
  const next = await mkdtemp(join(root, ".mprog-build-"));
  try {
    const compiled = spawnSync(
      process.execPath,
      [tsc, "-p", "tsconfig.build.json", "--outDir", next],
      {
        cwd: root,
        stdio: "inherit",
        windowsHide: true,
      },
    );
    if (compiled.error) {
      throw compiled.error;
    }
    if (compiled.status !== 0) {
      process.exitCode = compiled.status ?? 1;
      return;
    }
    await writeFile(join(next, owner), stamp, { flag: "wx" });
    if (prior) {
      const current = await statIfPresent(dist);
      if (!current?.isDirectory() || current.dev !== prior.dev || current.ino !== prior.ino) {
        throw new Error("dist changed during the build; refusing to replace it.");
      }
      // Never recursively delete a directory that was here before our first
      // build. Retain it outside the package, including any unknown user files.
      const tag = join(dist, owner);
      if ((await statIfPresent(tag))?.isFile() && (await readFile(tag, "utf8")) === stamp) {
        // fs.rm unlinks nested symbolic links; it does not descend through them.
        await rm(dist, { recursive: true });
      } else {
        const backup = await mkdtemp(join(root, ".mprog-previous-dist-"));
        await rename(dist, join(backup, "dist"));
        console.error(`Preserved unmarked dist in ${join(backup, "dist")}`);
      }
    }
    await rename(next, dist);
  } finally {
    await rm(next, { force: true, recursive: true });
  }
}

build().catch((error) => {
  console.error("build:", error.message);
  process.exitCode = 1;
});
