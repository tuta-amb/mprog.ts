import type { Program, Project, Snapshot } from "typescript/sync";

export type ProjectSelector = (snapshot: Snapshot) => Project;

/** Our virtual snapshots request one project. Fail at its boundary if the native
 * host does not return it, instead of dereferencing an absent program later. */
export function firstProject(snapshot: Snapshot) {
  const project = snapshot.getProjects().at(0);
  if (!project) {
    throw new Error("TypeScript did not create the requested project.");
  }
  return project;
}

export function requireSourceFile(program: Program, filename: string) {
  const file = program.getSourceFile(filename);
  if (!file) {
    throw new Error(`TypeScript did not load the requested source file: ${filename}`);
  }
  return file;
}
