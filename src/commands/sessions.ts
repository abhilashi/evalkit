import path from "node:path";
import { discoverSessions } from "../sessions/discover.js";
import type { SessionSource } from "../sessions/types.js";
import { tryFindGitRepo } from "../utils/git.js";
import { c, printHeader, printInfo, printWarn } from "../utils/format.js";

export interface SessionsOptions {
  repo?: string;
  source: SessionSource | "all";
  limit: number;
  json: boolean;
}

function formatAge(iso: string): string {
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function runSessions(options: SessionsOptions): number {
  const repoRoot = options.repo
    ? tryFindGitRepo(path.resolve(options.repo)) ?? path.resolve(options.repo)
    : tryFindGitRepo(process.cwd());

  const sessions = discoverSessions({
    source: options.source,
    repoRoot,
    limit: options.limit,
  });

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          repoRoot,
          source: options.source,
          count: sessions.length,
          sessions,
        },
        null,
        2
      )
    );
    return 0;
  }

  printHeader(`Discovered Coding Agent Sessions (${sessions.length})`);
  if (repoRoot) {
    printInfo(`Current repo: ${c.bold(path.basename(repoRoot))} (${c.dim(repoRoot)})`);
  }

  if (sessions.length === 0) {
    printWarn(
      "No local coding agent sessions found in ~/.claude/projects, ~/.codex/sessions, or ~/.gemini/antigravity/brain."
    );
    printInfo("You can still export any transcript file directly: evalkit export ./session.jsonl --repo .");
    console.log("");
    return 0;
  }

  console.log("");
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const badge =
      s.source === "claude"
        ? c.cyan("[claude]")
        : s.source === "codex"
          ? c.green("[codex]")
          : s.source === "antigravity"
            ? c.yellow("[antigravity]")
            : c.dim("[generic]");
    const repoTag = s.matchesRepo ? ` ${c.green("● repo")}` : "";
    const shortId = s.sessionId.slice(0, 10);
    const modelStr = s.model ? ` · ${s.model}` : "";
    const cwdLabel = s.cwd ? path.basename(s.cwd) : "unknown-cwd";
    const branchStr = s.gitBranch ? `@${s.gitBranch}` : "";

    console.log(
      `${c.bold(String(i + 1).padStart(2))}. ${badge} ${c.bold(shortId)} ${c.dim(formatAge(s.modifiedAt))}${repoTag}`
    );
    console.log(`    ${s.title}`);
    console.log(`    ${c.dim(`${cwdLabel}${branchStr}${modelStr} · ${s.filePath}`)}`);
  }

  console.log("");
  printInfo(`Export latest session: ${c.bold("evalkit export")}`);
  printInfo(`Export a specific session: ${c.bold(`evalkit export --session ${sessions[0].sessionId.slice(0, 10)}`)}`);
  printInfo(`Export directly as Harbor RL task: ${c.bold("evalkit export --format harbor")}`);
  console.log("");
  return 0;
}
