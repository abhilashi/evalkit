import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DiscoveredSession, SessionSource } from "./types.js";
import { parseSessionFile } from "./parsers.js";
import { sanitizeSessionText } from "./sanitize.js";

export interface DiscoverOptions {
  source?: SessionSource | "all";
  repoRoot?: string | null;
  limit?: number;
}

function getClaudeProjectsDir(): string {
  return process.env.EVALKIT_CLAUDE_DIR
    ? path.resolve(process.env.EVALKIT_CLAUDE_DIR)
    : path.join(os.homedir(), ".claude", "projects");
}

function getCodexSessionsDir(): string {
  return process.env.EVALKIT_CODEX_DIR
    ? path.resolve(process.env.EVALKIT_CODEX_DIR)
    : path.join(os.homedir(), ".codex", "sessions");
}

function getAntigravityBrainDir(): string {
  return process.env.EVALKIT_ANTIGRAVITY_DIR
    ? path.resolve(process.env.EVALKIT_ANTIGRAVITY_DIR)
    : path.join(os.homedir(), ".gemini", "antigravity", "brain");
}

function encodeClaudeProjectSlug(repoRoot: string): string {
  return path.resolve(repoRoot).replace(/[^A-Za-z0-9]/g, "-");
}

function listFilesRecursive(dir: string, predicate: (filePath: string) => boolean, maxDepth = 5): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];

  while (stack.length > 0) {
    const curr = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(curr.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const full = path.join(curr.dir, entry.name);
      if (entry.isDirectory()) {
        if (curr.depth < maxDepth && !entry.name.startsWith("subagents")) {
          stack.push({ dir: full, depth: curr.depth + 1 });
        }
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  }
  return results;
}

function readHeadBytes(filePath: string, maxBytes = 65_536): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function pathMatchesRepo(cwd: string | null, filePath: string, repoRoot: string | null): boolean {
  if (!repoRoot) return false;
  const resolvedRepo = safeRealpath(repoRoot);
  if (cwd) {
    const resolvedCwd = safeRealpath(cwd);
    if (
      resolvedCwd === resolvedRepo ||
      resolvedCwd.startsWith(`${resolvedRepo}${path.sep}`) ||
      resolvedRepo.startsWith(`${resolvedCwd}${path.sep}`)
    ) {
      return true;
    }
  }

  // Claude stores sessions in ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl
  const parentName = path.basename(path.dirname(filePath));
  if (
    parentName === encodeClaudeProjectSlug(resolvedRepo) ||
    parentName === encodeClaudeProjectSlug(path.resolve(repoRoot))
  ) {
    return true;
  }

  return false;
}

function quickPeekSession(
  filePath: string,
  source: SessionSource,
  stat: fs.Stats,
  repoRoot: string | null
): DiscoveredSession | null {
  if (stat.size === 0) return null;

  // For files <= 256KB, use full parser for highest accuracy; for large files, peek first 64KB
  if (stat.size <= 262_144) {
    try {
      const parsed = parseSessionFile(filePath, { source, repoRoot });
      return {
        source: parsed.source,
        sessionId: parsed.sessionId,
        filePath,
        cwd: parsed.cwd,
        gitBranch: parsed.gitBranch,
        gitCommitStart: parsed.gitCommitStart,
        title: parsed.title,
        model: parsed.models[0] ?? null,
        startedAt: parsed.startedAt,
        modifiedAt: stat.mtime.toISOString(),
        sizeBytes: stat.size,
        matchesRepo: pathMatchesRepo(parsed.cwd, filePath, repoRoot),
      };
    } catch {
      return null;
    }
  }

  // Fast bounded peek for multi-MB session transcripts
  try {
    const chunk = readHeadBytes(filePath, 65_536);
    const lines = chunk.split("\n");
    let sessionId = path.basename(filePath, path.extname(filePath));
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let gitCommitStart: string | null = null;
    let model: string | null = null;
    let startedAt: string | null = null;
    let title = "";

    if (source === "antigravity") {
      const parts = filePath.replace(/\\/g, "/").split("/");
      const sysGenIdx = parts.lastIndexOf(".system_generated");
      const brainIdx = parts.lastIndexOf("brain");
      if (sysGenIdx >= 1 && parts[sysGenIdx - 1]) sessionId = parts[sysGenIdx - 1];
      else if (brainIdx >= 0 && parts[brainIdx + 1]) sessionId = parts[brainIdx + 1];
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (source === "claude") {
        if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
        if (typeof obj.cwd === "string" && !cwd) cwd = obj.cwd;
        if (typeof obj.gitBranch === "string" && !gitBranch) gitBranch = obj.gitBranch;
        if (typeof obj.timestamp === "string" && !startedAt) startedAt = obj.timestamp;
        if (obj.type === "custom-title" && typeof obj.customTitle === "string") {
          title = obj.customTitle;
        }
        if (obj.type === "assistant" && !model && obj.message && typeof obj.message === "object") {
          const m = (obj.message as Record<string, unknown>).model;
          if (typeof m === "string") model = m;
        }
        if (obj.type === "user" && !title && obj.message && typeof obj.message === "object") {
          const c = (obj.message as Record<string, unknown>).content;
          if (typeof c === "string" && c.trim() && !c.trim().startsWith("<")) {
            title = c.trim().split("\n")[0];
          }
        }
      } else if (source === "codex") {
        const p = obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : null;
        if (typeof obj.timestamp === "string" && !startedAt) startedAt = obj.timestamp;
        if (obj.type === "session_meta" && p) {
          if (typeof p.id === "string") sessionId = p.id;
          else if (typeof p.session_id === "string") sessionId = p.session_id;
          if (typeof p.cwd === "string" && !cwd) cwd = p.cwd;
          if (p.git && typeof p.git === "object") {
            const g = p.git as Record<string, unknown>;
            if (typeof g.branch === "string") gitBranch = g.branch;
            if (typeof g.commit_hash === "string") gitCommitStart = g.commit_hash;
          }
        }
        if (obj.type === "turn_context" && p) {
          if (typeof p.cwd === "string" && !cwd) cwd = p.cwd;
          if (typeof p.model === "string" && !model) model = p.model;
        }
        if (obj.type === "event_msg" && p && p.type === "user_message" && !title && typeof p.message === "string") {
          title = p.message.trim().split("\n")[0];
        }
      } else if (source === "antigravity") {
        if (typeof obj.created_at === "string" && !startedAt) startedAt = obj.created_at;
        if (obj.type === "PLANNER_RESPONSE" && !model && typeof obj.model === "string") {
          model = obj.model;
        }
        if (obj.type === "USER_INPUT" && !title && typeof obj.content === "string") {
          const m = obj.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
          title = (m ? m[1] : obj.content).trim().split("\n")[0];
        }
      }
    }

    const cleanTitle = sanitizeSessionText(title || `Session ${sessionId.slice(0, 12)}`, repoRoot);
    return {
      source,
      sessionId,
      filePath,
      cwd,
      gitBranch,
      gitCommitStart,
      title: cleanTitle.length > 96 ? `${cleanTitle.slice(0, 93)}...` : cleanTitle,
      model,
      startedAt,
      modifiedAt: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      matchesRepo: pathMatchesRepo(cwd, filePath, repoRoot),
    };
  } catch {
    return null;
  }
}

export function discoverSessions(options: DiscoverOptions = {}): DiscoveredSession[] {
  const sourceFilter = options.source ?? "all";
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : null;
  const limit = options.limit ?? 20;

  const candidates: Array<{ filePath: string; source: SessionSource; stat: fs.Stats }> = [];

  if (sourceFilter === "all" || sourceFilter === "claude") {
    const claudeFiles = listFilesRecursive(
      getClaudeProjectsDir(),
      (f) => f.endsWith(".jsonl"),
      2
    );
    for (const f of claudeFiles) {
      try {
        candidates.push({ filePath: f, source: "claude", stat: fs.statSync(f) });
      } catch {
        // skip unreadable
      }
    }
  }

  if (sourceFilter === "all" || sourceFilter === "codex") {
    const codexFiles = listFilesRecursive(
      getCodexSessionsDir(),
      (f) => f.endsWith(".jsonl"),
      5
    );
    for (const f of codexFiles) {
      try {
        candidates.push({ filePath: f, source: "codex", stat: fs.statSync(f) });
      } catch {
        // skip unreadable
      }
    }
  }

  if (sourceFilter === "all" || sourceFilter === "antigravity") {
    const agDir = getAntigravityBrainDir();
    if (fs.existsSync(agDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(agDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const transcript = path.join(agDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
        if (fs.existsSync(transcript)) {
          try {
            candidates.push({
              filePath: transcript,
              source: "antigravity",
              stat: fs.statSync(transcript),
            });
          } catch {
            // skip
          }
        }
      }
    }
  }

  // Sort by mtime descending and only inspect the newest pool for speed
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const scanPool = repoRoot ? candidates.slice(0, 120) : candidates.slice(0, Math.max(limit * 3, 40));

  const sessions: DiscoveredSession[] = [];
  for (const item of scanPool) {
    const peek = quickPeekSession(item.filePath, item.source, item.stat, repoRoot);
    if (peek) sessions.push(peek);
  }

  if (repoRoot) {
    // Prioritize sessions matching repoRoot, then newest overall
    sessions.sort((a, b) => {
      if (a.matchesRepo !== b.matchesRepo) return a.matchesRepo ? -1 : 1;
      return b.modifiedAt.localeCompare(a.modifiedAt);
    });
  }

  return sessions.slice(0, limit);
}

export function findSessionByPrefix(
  prefix: string,
  options: DiscoverOptions = {}
): DiscoveredSession | null {
  const normalized = prefix.trim().toLowerCase();
  const all = discoverSessions({ ...options, limit: 120 });
  return (
    all.find(
      (s) =>
        s.sessionId.toLowerCase() === normalized ||
        s.sessionId.toLowerCase().startsWith(normalized) ||
        path.basename(s.filePath).toLowerCase().startsWith(normalized)
    ) ?? null
  );
}
