import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Parsed JSON, or null when the file is missing or not valid JSON.
export async function readJSON(file: string) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const candidates = (home: string) => [
  join(home, ".local/state/copilot-factory"),
  join(home, ".local/state/copilot-coordinator"),
];

// Every existing state directory, new first. Factories created before the
// rename stay in the legacy directory, which is never moved, so a file can
// live in either one. The new directory alone is the default when neither exists.
export function stateDirectories(home = homedir()) {
  const existing = candidates(home).filter(existsSync);
  return existing.length ? existing : candidates(home).slice(0, 1);
}

// The new directory wins, then the legacy one. A file that exists in neither
// belongs in the new directory.
export function stateFile(name: string, home = homedir()) {
  const paths = candidates(home).map((directory) => join(directory, name));
  return paths.find(existsSync) ?? paths[0];
}
