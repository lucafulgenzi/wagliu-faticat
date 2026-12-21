import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { candidatesFrom } from "../core/events.js";
import type { Candidate } from "../core/types.js";

export type GitContext = { repository?: string; worktree?: string; directory?: string; branch?: string; candidates: Candidate[] };

function folderContext(cwd: string): GitContext {
  try {
    if (isAbsolute(cwd) && statSync(cwd).isDirectory()) return { worktree: realpathSync(cwd), directory: ".", candidates: [] };
  } catch { /* a missing or inaccessible working directory has no reliable identity */ }
  return { candidates: [] };
}

export function gitContext(cwd: unknown, includeCommit = false, now = Date.now()): GitContext {
  if (typeof cwd !== "string" || !cwd || cwd.includes("\0")) return { candidates: [] };
  try {
    const result = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { encoding: "utf8", timeout: 350, maxBuffer: 32768, stdio: ["ignore", "pipe", "ignore"] }).replace(/\n$/, "").split("\n");
    const [repository, worktree] = result;
    if (!repository || !worktree || result.length !== 2) return folderContext(cwd);
    let branch: string | undefined;
    try { branch = execFileSync("git", ["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8", timeout: 350, maxBuffer: 32768, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined; }
    catch { /* detached HEAD still has repository context */ }
    const relativeDirectory = relative(worktree, realpathSync.native(cwd));
    const outside = isAbsolute(relativeDirectory) || relativeDirectory === ".." || relativeDirectory.startsWith(`..${sep}`);
    const directory = outside ? undefined : relativeDirectory || ".";
    const candidates = candidatesFrom(branch, "branch");
    if (includeCommit) {
      try {
        const last = execFileSync("git", ["-C", cwd, "log", "-1", "--format=%ct%n%B"], { encoding: "utf8", timeout: 350, maxBuffer: 65536, stdio: ["ignore", "pipe", "ignore"] });
        const newline = last.indexOf("\n");
        const timestamp = Number(last.slice(0, newline)) * 1000;
        if (timestamp <= now && now - timestamp < 120000) candidates.push(...candidatesFrom(last.slice(newline + 1), "commit"));
      } catch { /* a missing or oversized commit message adds no evidence */ }
    }
    return { repository, worktree, directory, branch, candidates };
  } catch { return folderContext(cwd); }
}
