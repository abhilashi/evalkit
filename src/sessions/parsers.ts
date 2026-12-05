import fs from "node:fs";
import path from "node:path";
import type {
  ParsedSession,
  SessionFailureSignal,
  SessionSource,
  SessionToolCall,
  SessionTrajectoryStep,
} from "./types.js";
import { normalizeSessionFilePath, sanitizeSessionText } from "./sanitize.js";

const TEST_CMD_PATTERNS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[a-z0-9:_-]+)?\b/i,
  /\b(?:npx\s+)?(?:vitest|jest|playwright\s+test|mocha|ava)\b/i,
  /\bnode\s+--test\b/i,
  /\b(?:uv\s+run\s+|poetry\s+run\s+|python3?\s+-m\s+)?(?:pytest|unittest)\b/i,
  /\bgo\s+test\b/i,
  /\bcargo\s+test\b/i,
  /\b(?:bundle\s+exec\s+)?rspec\b/i,
  /\b(?:mvn|gradle|\.\/gradlew)\s+test\b/i,
];

const BOILERPLATE_PROMPT_RE =
  /^\s*(?:<(?:environment_context|INSTRUCTIONS|user_instructions|permissions\s+instructions|collaboration_mode|turn_aborted|system-reminder|command-name|local-command-stdout|local-command-caveat)\b|#\s*AGENTS\.md\b|Caveat:\s+The messages below)/i;

const SLASH_ONLY_RE = /^\s*\/[a-z0-9_-]+(?:\s+[a-z0-9_.-]+)?\s*$/i;

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_patch",
  "str_replace_editor",
]);

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "shell_command",
  "exec",
  "exec_command",
  "run_command",
  "terminal",
]);

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec.type === "tool_result" || rec.type === "tool_use" || rec.type === "thinking") {
          continue;
        }
        if (typeof rec.text === "string") {
          parts.push(rec.text);
        } else if (typeof rec.content === "string") {
          parts.push(rec.content);
        }
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.message === "string") return rec.message;
  }
  return "";
}

function cleanUserPrompt(raw: string, repoRoot?: string | null): string {
  let text = raw.trim();
  if (!text) return "";

  // Strip Antigravity XML wrappers if present
  const userReqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) {
    text = userReqMatch[1].trim();
  }

  // Strip embedded <system-reminder> or <environment_context> blocks
  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();

  if (!text) return "";
  if (BOILERPLATE_PROMPT_RE.test(text)) return "";
  if (SLASH_ONLY_RE.test(text)) return "";

  return sanitizeSessionText(text, repoRoot).trim();
}

function extractErrorSnippet(rawOutput: string, repoRoot?: string | null): {
  failed: boolean;
  snippet?: string;
} {
  if (!rawOutput) return { failed: false };
  const text = rawOutput.trim();
  if (!text) return { failed: false };

  let failed = false;

  // Check JSON wrapper format (used by Codex exec outputs)
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as {
        output?: string;
        metadata?: { exit_code?: number };
        exit_code?: number;
      };
      const code = parsed.metadata?.exit_code ?? parsed.exit_code;
      if (typeof code === "number" && code !== 0) {
        failed = true;
      }
      if (typeof parsed.output === "string") {
        const inner = extractErrorSnippet(parsed.output, repoRoot);
        return {
          failed: failed || inner.failed,
          snippet: inner.snippet ?? (failed ? sanitizeSessionText(parsed.output.split("\n")[0] ?? "", repoRoot).slice(0, 160) : undefined),
        };
      }
    } catch {
      // Fall through to plain text heuristics
    }
  }

  const exitMatch = text.match(/(?:exit(?:ed)?(?:\s+with)?\s+code|process exited with code)\s*[:=]?\s*(-?\d+)/i);
  if (exitMatch) {
    const code = Number.parseInt(exitMatch[1], 10);
    if (!Number.isNaN(code) && code !== 0) {
      failed = true;
    }
  }

  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const errorLine = lines.find((l) =>
    /(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error:|FAIL\b|FAILED\b|✖|panic:|Traceback\b|error\[E\d+\]|not ok\s+\d+)/i.test(
      l
    )
  );

  if (errorLine) {
    failed = true;
    return {
      failed: true,
      snippet: sanitizeSessionText(errorLine, repoRoot).slice(0, 160),
    };
  }

  if (failed) {
    const fallback = lines.find((l) => !/^exit(?:ed)?/i.test(l)) ?? lines[0] ?? "Non-zero exit";
    return {
      failed: true,
      snippet: sanitizeSessionText(fallback, repoRoot).slice(0, 160),
    };
  }

  return { failed: false };
}

function extractTestCommandCandidates(rawCmd: string): string[] {
  const results: string[] = [];
  if (!rawCmd || rawCmd.includes("\n")) {
    // Only inspect single-line commands or split simple && chains
    const firstLine = rawCmd.split("\n").find((l) => TEST_CMD_PATTERNS.some((p) => p.test(l)));
    if (!firstLine) return [];
    rawCmd = firstLine;
  }

  const segments = rawCmd
    .split(/\s*(?:&&|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    // Ignore git commit/echo/grep/cat mentions of "test"
    if (/^(?:git|echo|printf|cat|rg|grep|ls|find|rm|mkdir|cd)\b/i.test(seg)) continue;
    // Strip trailing pipes like `| head -n 50` or `2>&1`
    const cleaned = seg.replace(/\s*2>&1\s*$/, "").replace(/\s*\|\s*(?:head|tail|tee|grep|sed).*$/, "").trim();
    if (!cleaned || cleaned.length > 140) continue;
    if (TEST_CMD_PATTERNS.some((p) => p.test(cleaned))) {
      results.push(cleaned);
    }
  }
  return results;
}

function extractApplyPatchFiles(patchText: string): string[] {
  const files: string[] = [];
  const re = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patchText)) !== null) {
    const file = match[1].trim();
    if (file) files.push(file);
  }
  return files;
}

function parseShellCommandArg(input: unknown): string | undefined {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        return parseShellCommandArg(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed || undefined;
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const raw = rec.command ?? rec.cmd ?? rec.CommandLine ?? rec.script;
    if (typeof raw === "string") return raw.trim() || undefined;
    if (Array.isArray(raw)) {
      const parts = raw.map((x) => String(x));
      // Unwrap ["bash", "-lc", "..."] or ["zsh", "-c", "..."]
      if (parts.length >= 3 && /^(?:\/bin\/)?(?:ba|z)?sh$/.test(parts[0]) && /^-[a-z]*c$/.test(parts[1])) {
        return parts.slice(2).join(" ").trim() || undefined;
      }
      return parts.join(" ").trim() || undefined;
    }
  }
  return undefined;
}

function extractFilePathArg(input: unknown): string[] {
  if (typeof input === "string") {
    if (input.includes("*** Update File:") || input.includes("*** Add File:")) {
      return extractApplyPatchFiles(input);
    }
    if (input.trim().startsWith("{")) {
      try {
        return extractFilePathArg(JSON.parse(input));
      } catch {
        return [];
      }
    }
    return [];
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const candidate = rec.file_path ?? rec.path ?? rec.Path ?? rec.TargetFile ?? rec.target_file;
    if (typeof candidate === "string" && candidate.trim()) {
      return [candidate.trim()];
    }
    if (typeof rec.patch === "string") {
      return extractApplyPatchFiles(rec.patch);
    }
    if (typeof rec.input === "string") {
      return extractApplyPatchFiles(rec.input);
    }
  }
  return [];
}

function deriveTitle(customTitle: string | null, userPrompts: string[], fallbackId: string): string {
  if (customTitle && customTitle.trim()) {
    return customTitle.trim().slice(0, 96);
  }
  for (const prompt of userPrompts) {
    const firstLine = prompt
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find((l) => l.length >= 6);
    if (firstLine) {
      return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
    }
  }
  return `Session ${fallbackId.slice(0, 12)}`;
}

function finalizeParsedSession(args: {
  source: SessionSource;
  sessionId: string;
  filePath: string;
  customTitle: string | null;
  cwd: string | null;
  gitBranch: string | null;
  gitCommitStart: string | null;
  startedAt: string | null;
  endedAt: string | null;
  models: Set<string>;
  userPrompts: string[];
  toolCalls: SessionToolCall[];
  trajectory: SessionTrajectoryStep[];
  repoRoot?: string | null;
}): ParsedSession {
  const filesEditCounts = new Map<string, number>();
  const filesTouchedSet = new Set<string>();
  const commandsRun: string[] = [];
  const passedTestCmds: string[] = [];
  const failedTestCmds: string[] = [];
  const failedCmdCounts = new Map<string, { count: number; snippet?: string }>();
  let otherToolErrors = 0;

  for (const call of args.toolCalls) {
    const lowerTool = call.tool.toLowerCase();
    if (call.filePath) {
      const normalized = normalizeSessionFilePath(call.filePath, args.repoRoot, args.cwd);
      if (normalized && normalized !== ".") {
        call.filePath = normalized;
        if (EDIT_TOOL_NAMES.has(lowerTool)) {
          filesTouchedSet.add(normalized);
          filesEditCounts.set(normalized, (filesEditCounts.get(normalized) ?? 0) + 1);
        }
      }
    }

    if (call.command) {
      const sanitizedCmd = sanitizeSessionText(call.command, args.repoRoot);
      call.command = sanitizedCmd;
      commandsRun.push(sanitizedCmd);

      const testCandidates = extractTestCommandCandidates(sanitizedCmd);
      for (const tc of testCandidates) {
        if (call.failed) {
          failedTestCmds.push(tc);
        } else {
          passedTestCmds.push(tc);
        }
      }

      if (call.failed) {
        const key = sanitizedCmd.split("\n")[0].slice(0, 90);
        const prev = failedCmdCounts.get(key) ?? { count: 0, snippet: call.errorSnippet };
        prev.count += 1;
        if (!prev.snippet && call.errorSnippet) prev.snippet = call.errorSnippet;
        failedCmdCounts.set(key, prev);
      }
    } else if (call.failed) {
      otherToolErrors += 1;
    }
  }

  // Prioritize test commands that eventually passed, then failed ones (most recent first)
  const testCommands: string[] = [];
  const seenTests = new Set<string>();
  for (const cmd of [...passedTestCmds.reverse(), ...failedTestCmds.reverse()]) {
    if (!seenTests.has(cmd)) {
      seenTests.add(cmd);
      testCommands.push(cmd);
    }
  }

  const failureSignals: SessionFailureSignal[] = [];

  // 1. Edit loops (file edited >= 3 times)
  for (const [file, count] of Array.from(filesEditCounts.entries()).sort((a, b) => b[1] - a[1])) {
    if (count >= 3) {
      failureSignals.push({
        kind: "edit-loop",
        target: file,
        count,
        summary: `Edited ${file} ${count} times (possible retry/thrash loop)`,
      });
    }
  }

  // 2. Failing commands
  for (const [cmd, info] of Array.from(failedCmdCounts.entries()).sort((a, b) => b[1].count - a[1].count)) {
    failureSignals.push({
      kind: "command-failure",
      target: cmd,
      count: info.count,
      summary: `\`${cmd}\` failed ${info.count}x${info.snippet ? ` — ${info.snippet}` : ""}`,
    });
  }

  if (otherToolErrors > 0) {
    failureSignals.push({
      kind: "tool-error",
      count: otherToolErrors,
      summary: `${otherToolErrors} non-shell tool invocation(s) returned errors`,
    });
  }

  const failedToolCallCount = args.toolCalls.filter((t) => t.failed).length;
  const title = sanitizeSessionText(
    deriveTitle(args.customTitle, args.userPrompts, args.sessionId),
    args.repoRoot
  );

  return {
    source: args.source,
    sessionId: args.sessionId,
    filePath: args.filePath,
    title,
    cwd: args.cwd,
    gitBranch: args.gitBranch,
    gitCommitStart: args.gitCommitStart,
    startedAt: args.startedAt,
    endedAt: args.endedAt,
    models: Array.from(args.models),
    userPrompts: args.userPrompts,
    toolCalls: args.toolCalls,
    filesTouched: Array.from(filesTouchedSet),
    commandsRun,
    testCommands,
    failureSignals,
    turnCount: args.userPrompts.length,
    failedToolCallCount,
    trajectory: args.trajectory.slice(0, 200),
  };
}

export function detectSessionSource(filePath: string, sampleText: string): SessionSource {
  const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalizedPath.includes("/.claude/projects/")) return "claude";
  if (normalizedPath.includes("/.codex/sessions/")) return "codex";
  if (normalizedPath.includes("/antigravity/brain/")) return "antigravity";

  const lines = sampleText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 25);

  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const t = obj.type;
      if (t === "session_meta" || t === "response_item" || t === "turn_context" || t === "event_msg") {
        return "codex";
      }
      if (t === "USER_INPUT" || t === "PLANNER_RESPONSE" || t === "GENERIC") {
        return "antigravity";
      }
      if (
        (t === "user" || t === "assistant" || t === "custom-title") &&
        ("sessionId" in obj || "parentUuid" in obj || "message" in obj)
      ) {
        return "claude";
      }
    } catch {
      // ignore non-json line
    }
  }

  return "generic";
}

function parseClaudeSession(filePath: string, raw: string, repoRoot?: string | null): ParsedSession {
  const lines = raw.split("\n");
  let sessionId = path.basename(filePath, path.extname(filePath));
  let customTitle: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const models = new Set<string>();
  const userPrompts: string[] = [];
  const toolCalls: SessionToolCall[] = [];
  const trajectory: SessionTrajectoryStep[] = [];
  const toolUseIdToIndices = new Map<string, number[]>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId;
    if (typeof obj.cwd === "string" && obj.cwd && !cwd) cwd = obj.cwd;
    if (typeof obj.gitBranch === "string" && obj.gitBranch && !gitBranch) gitBranch = obj.gitBranch;
    if (typeof obj.timestamp === "string" && obj.timestamp) {
      if (!startedAt) startedAt = obj.timestamp;
      endedAt = obj.timestamp;
    }

    if (obj.type === "custom-title" && typeof obj.customTitle === "string") {
      customTitle = obj.customTitle;
      continue;
    }

    if (obj.type === "user" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const content = msg.content;
      const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;

      // Check for tool_result blocks first
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const indices = toolUseIdToIndices.get(b.tool_use_id);
            if (indices && indices.length > 0) {
              const outText = extractTextFromContent(b.content);
              const errCheck = extractErrorSnippet(outText, repoRoot);
              const failed = Boolean(b.is_error) || errCheck.failed;
              for (const idx of indices) {
                toolCalls[idx].failed = failed;
                if (failed) {
                  toolCalls[idx].errorSnippet =
                    errCheck.snippet ??
                    sanitizeSessionText(outText.split("\n")[0] ?? "Tool returned error", repoRoot).slice(0, 160);
                }
              }
            }
          }
        }
      }

      const text = cleanUserPrompt(extractTextFromContent(content), repoRoot);
      if (text) {
        userPrompts.push(text);
        trajectory.push({
          step: trajectory.length + 1,
          kind: "user",
          summary: text.split("\n")[0].slice(0, 180),
          timestamp: ts,
        });
      }
      continue;
    }

    if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (typeof msg.model === "string" && msg.model) models.add(msg.model);
      const content = msg.content;
      const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;

      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type !== "tool_use" || typeof b.name !== "string") continue;

          const toolName = b.name;
          const lower = toolName.toLowerCase();
          const toolUseId = typeof b.id === "string" ? b.id : "";
          const command = SHELL_TOOL_NAMES.has(lower) ? parseShellCommandArg(b.input) : undefined;
          const files = EDIT_TOOL_NAMES.has(lower) ? extractFilePathArg(b.input) : [];

          if (files.length > 0) {
            const idxs: number[] = [];
            for (const fp of files) {
              const idx = toolCalls.length;
              toolCalls.push({
                index: idx + 1,
                tool: toolName,
                filePath: fp,
                failed: false,
                timestamp: ts,
              });
              idxs.push(idx);
              trajectory.push({
                step: trajectory.length + 1,
                kind: "tool",
                tool: toolName,
                summary: `${toolName} ${normalizeSessionFilePath(fp, repoRoot, cwd)}`,
                timestamp: ts,
              });
            }
            if (toolUseId) toolUseIdToIndices.set(toolUseId, idxs);
          } else {
            const idx = toolCalls.length;
            toolCalls.push({
              index: idx + 1,
              tool: toolName,
              ...(command ? { command } : {}),
              failed: false,
              timestamp: ts,
            });
            if (toolUseId) toolUseIdToIndices.set(toolUseId, [idx]);
            trajectory.push({
              step: trajectory.length + 1,
              kind: "tool",
              tool: toolName,
              summary: command
                ? `${toolName}: ${sanitizeSessionText(command, repoRoot).slice(0, 140)}`
                : toolName,
              timestamp: ts,
            });
          }
        }
      }
    }
  }

  // Backfill trajectory failed flags from resolved toolCalls
  let tcCursor = 0;
  for (const step of trajectory) {
    if (step.kind === "tool" && tcCursor < toolCalls.length) {
      if (toolCalls[tcCursor].failed) step.failed = true;
      tcCursor++;
    }
  }

  return finalizeParsedSession({
    source: "claude",
    sessionId,
    filePath,
    customTitle,
    cwd,
    gitBranch,
    gitCommitStart: null,
    startedAt,
    endedAt,
    models,
    userPrompts,
    toolCalls,
    trajectory,
    repoRoot,
  });
}

function parseCodexSession(filePath: string, raw: string, repoRoot?: string | null): ParsedSession {
  const lines = raw.split("\n");
  let sessionId = path.basename(filePath, path.extname(filePath));
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let gitCommitStart: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const models = new Set<string>();
  const userPrompts: string[] = [];
  const seenPrompts = new Set<string>();
  const toolCalls: SessionToolCall[] = [];
  const trajectory: SessionTrajectoryStep[] = [];
  const callIdToIndices = new Map<string, number[]>();

  const pushUserPrompt = (rawText: string, ts?: string) => {
    const cleaned = cleanUserPrompt(rawText, repoRoot);
    if (!cleaned || seenPrompts.has(cleaned)) return;
    seenPrompts.add(cleaned);
    userPrompts.push(cleaned);
    trajectory.push({
      step: trajectory.length + 1,
      kind: "user",
      summary: cleaned.split("\n")[0].slice(0, 180),
      timestamp: ts,
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    const payload =
      obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : null;

    if (obj.type === "session_meta" && payload) {
      if (typeof payload.id === "string" && payload.id) sessionId = payload.id;
      else if (typeof payload.session_id === "string" && payload.session_id) sessionId = payload.session_id;
      if (typeof payload.cwd === "string" && payload.cwd && !cwd) cwd = payload.cwd;
      if (typeof payload.timestamp === "string" && !startedAt) startedAt = payload.timestamp;
      if (payload.git && typeof payload.git === "object") {
        const g = payload.git as Record<string, unknown>;
        if (typeof g.branch === "string" && g.branch) gitBranch = g.branch;
        if (typeof g.commit_hash === "string" && g.commit_hash) gitCommitStart = g.commit_hash;
      }
      continue;
    }

    if (obj.type === "turn_context" && payload) {
      if (typeof payload.cwd === "string" && payload.cwd && !cwd) cwd = payload.cwd;
      if (typeof payload.model === "string" && payload.model) models.add(payload.model);
      continue;
    }

    if (obj.type === "event_msg" && payload) {
      if (payload.type === "user_message" && typeof payload.message === "string") {
        pushUserPrompt(payload.message, ts);
      }
      continue;
    }

    if (obj.type === "response_item" && payload) {
      if (payload.type === "message" && payload.role === "user") {
        pushUserPrompt(extractTextFromContent(payload.content), ts);
        continue;
      }

      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const toolName = typeof payload.name === "string" ? payload.name : "tool";
        const lower = toolName.toLowerCase();
        const callId = typeof payload.call_id === "string" ? payload.call_id : "";
        const rawInput = payload.type === "function_call" ? payload.arguments : payload.input;

        const command = SHELL_TOOL_NAMES.has(lower) ? parseShellCommandArg(rawInput) : undefined;
        const files = EDIT_TOOL_NAMES.has(lower) ? extractFilePathArg(rawInput) : [];

        if (files.length > 0) {
          const idxs: number[] = [];
          for (const fp of files) {
            const idx = toolCalls.length;
            toolCalls.push({
              index: idx + 1,
              tool: toolName,
              filePath: fp,
              failed: false,
              timestamp: ts,
            });
            idxs.push(idx);
            trajectory.push({
              step: trajectory.length + 1,
              kind: "tool",
              tool: toolName,
              summary: `${toolName} ${normalizeSessionFilePath(fp, repoRoot, cwd)}`,
              timestamp: ts,
            });
          }
          if (callId) callIdToIndices.set(callId, idxs);
        } else {
          const idx = toolCalls.length;
          toolCalls.push({
            index: idx + 1,
            tool: toolName,
            ...(command ? { command } : {}),
            failed: false,
            timestamp: ts,
          });
          if (callId) callIdToIndices.set(callId, [idx]);
          trajectory.push({
            step: trajectory.length + 1,
            kind: "tool",
            tool: toolName,
            summary: command
              ? `${toolName}: ${sanitizeSessionText(command, repoRoot).slice(0, 140)}`
              : toolName,
            timestamp: ts,
          });
        }
        continue;
      }

      if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        const callId = typeof payload.call_id === "string" ? payload.call_id : "";
        const indices = callIdToIndices.get(callId);
        if (indices && indices.length > 0) {
          const outText = extractTextFromContent(payload.output);
          const errCheck = extractErrorSnippet(outText, repoRoot);
          if (errCheck.failed) {
            for (const idx of indices) {
              toolCalls[idx].failed = true;
              toolCalls[idx].errorSnippet = errCheck.snippet;
            }
          }
        }
      }
    }
  }

  let tcCursor = 0;
  for (const step of trajectory) {
    if (step.kind === "tool" && tcCursor < toolCalls.length) {
      if (toolCalls[tcCursor].failed) step.failed = true;
      tcCursor++;
    }
  }

  return finalizeParsedSession({
    source: "codex",
    sessionId,
    filePath,
    customTitle: null,
    cwd,
    gitBranch,
    gitCommitStart,
    startedAt,
    endedAt,
    models,
    userPrompts,
    toolCalls,
    trajectory,
    repoRoot,
  });
}

function parseAntigravitySession(filePath: string, raw: string, repoRoot?: string | null): ParsedSession {
  const lines = raw.split("\n");
  // Derive conversation ID from .../<conversation-id>/.system_generated/logs/transcript.jsonl
  const pathParts = filePath.replace(/\\/g, "/").split("/");
  const sysGenIdx = pathParts.lastIndexOf(".system_generated");
  const brainIdx = pathParts.lastIndexOf("brain");
  const sessionId =
    sysGenIdx >= 1 && pathParts[sysGenIdx - 1]
      ? pathParts[sysGenIdx - 1]
      : brainIdx >= 0 && pathParts[brainIdx + 1]
        ? pathParts[brainIdx + 1]
        : path.basename(filePath, path.extname(filePath));

  let cwd: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const models = new Set<string>();
  const userPrompts: string[] = [];
  const toolCalls: SessionToolCall[] = [];
  const trajectory: SessionTrajectoryStep[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts = typeof obj.created_at === "string" ? obj.created_at : undefined;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    if (obj.type === "USER_INPUT") {
      const cleaned = cleanUserPrompt(extractTextFromContent(obj.content), repoRoot);
      if (cleaned) {
        userPrompts.push(cleaned);
        trajectory.push({
          step: trajectory.length + 1,
          kind: "user",
          summary: cleaned.split("\n")[0].slice(0, 180),
          timestamp: ts,
        });
      }
      continue;
    }

    if (obj.type === "PLANNER_RESPONSE") {
      if (typeof obj.model === "string" && obj.model) models.add(obj.model);
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const rawCall of calls) {
        if (!rawCall || typeof rawCall !== "object") continue;
        const call = rawCall as Record<string, unknown>;
        const toolName = String(call.name ?? call.tool ?? "tool");
        const lower = toolName.toLowerCase();
        const args = call.arguments ?? call.args ?? call.input;
        const command = SHELL_TOOL_NAMES.has(lower) ? parseShellCommandArg(args) : undefined;
        const files = EDIT_TOOL_NAMES.has(lower) ? extractFilePathArg(args) : [];

        if (!cwd && files.length > 0 && path.isAbsolute(files[0])) {
          // Best-effort cwd inference from edited file path if needed
          cwd = path.dirname(files[0]);
        }

        if (files.length > 0) {
          for (const fp of files) {
            toolCalls.push({
              index: toolCalls.length + 1,
              tool: toolName,
              filePath: fp,
              failed: false,
              timestamp: ts,
            });
            trajectory.push({
              step: trajectory.length + 1,
              kind: "tool",
              tool: toolName,
              summary: `${toolName} ${normalizeSessionFilePath(fp, repoRoot, cwd)}`,
              timestamp: ts,
            });
          }
        } else {
          toolCalls.push({
            index: toolCalls.length + 1,
            tool: toolName,
            ...(command ? { command } : {}),
            failed: false,
            timestamp: ts,
          });
          trajectory.push({
            step: trajectory.length + 1,
            kind: "tool",
            tool: toolName,
            summary: command
              ? `${toolName}: ${sanitizeSessionText(command, repoRoot).slice(0, 140)}`
              : toolName,
            timestamp: ts,
          });
        }
      }
      continue;
    }

    if (obj.type === "GENERIC") {
      const contentText = extractTextFromContent(obj.content);
      const statusError = typeof obj.status === "string" && /error|fail/i.test(obj.status);
      const errCheck = extractErrorSnippet(contentText, repoRoot);
      if ((statusError || errCheck.failed) && toolCalls.length > 0) {
        const last = toolCalls[toolCalls.length - 1];
        last.failed = true;
        if (errCheck.snippet) last.errorSnippet = errCheck.snippet;
      }
    }
  }

  let tcCursor = 0;
  for (const step of trajectory) {
    if (step.kind === "tool" && tcCursor < toolCalls.length) {
      if (toolCalls[tcCursor].failed) step.failed = true;
      tcCursor++;
    }
  }

  return finalizeParsedSession({
    source: "antigravity",
    sessionId,
    filePath,
    customTitle: null,
    cwd,
    gitBranch: null,
    gitCommitStart: null,
    startedAt,
    endedAt,
    models,
    userPrompts,
    toolCalls,
    trajectory,
    repoRoot,
  });
}

function parseGenericSession(filePath: string, raw: string, repoRoot?: string | null): ParsedSession {
  const sessionId = path.basename(filePath, path.extname(filePath));
  const models = new Set<string>();
  const userPrompts: string[] = [];
  const toolCalls: SessionToolCall[] = [];
  const trajectory: SessionTrajectoryStep[] = [];
  let cwd: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;

  const trimmedRaw = raw.trim();

  // Try JSON array or JSONL of { role, content }
  const records: Array<Record<string, unknown>> = [];
  if (trimmedRaw.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmedRaw) as unknown;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && typeof item === "object") records.push(item as Record<string, unknown>);
        }
      }
    } catch {
      // ignore
    }
  } else {
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        records.push(JSON.parse(t) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }
  }

  if (records.length > 0) {
    for (const rec of records) {
      if (typeof rec.cwd === "string" && !cwd) cwd = rec.cwd;
      if (typeof rec.model === "string") models.add(rec.model);
      const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
      if (ts) {
        if (!startedAt) startedAt = ts;
        endedAt = ts;
      }
      if (rec.role === "user") {
        const cleaned = cleanUserPrompt(extractTextFromContent(rec.content), repoRoot);
        if (cleaned) {
          userPrompts.push(cleaned);
          trajectory.push({
            step: trajectory.length + 1,
            kind: "user",
            summary: cleaned.split("\n")[0].slice(0, 180),
            timestamp: ts,
          });
        }
      } else if (typeof rec.command === "string") {
        const err = extractErrorSnippet(String(rec.output ?? ""), repoRoot);
        toolCalls.push({
          index: toolCalls.length + 1,
          tool: String(rec.tool ?? "bash"),
          command: rec.command,
          failed: Boolean(rec.failed) || err.failed,
          errorSnippet: err.snippet,
          timestamp: ts,
        });
        trajectory.push({
          step: trajectory.length + 1,
          kind: "tool",
          tool: String(rec.tool ?? "bash"),
          summary: sanitizeSessionText(rec.command, repoRoot).slice(0, 140),
          failed: Boolean(rec.failed) || err.failed,
          timestamp: ts,
        });
      }
    }
  } else {
    // Plain-text or Markdown transcript fallback (e.g. Claude `/export` markdown)
    const userBlocks = raw.match(/(?:^|\n)(?:##?\s*(?:User|Human)\s*:?\s*\n|>\s*)([^\n]+(?:\n(?!##?\s*(?:Assistant|Claude|Codex|Tool)\b)[^\n]+)*)/gi);
    if (userBlocks) {
      for (const blk of userBlocks) {
        const stripped = blk
          .replace(/^\s*##?\s*(?:User|Human)\s*:?\s*/i, "")
          .replace(/^>\s*/gm, "");
        const cleaned = cleanUserPrompt(stripped, repoRoot);
        if (cleaned) {
          userPrompts.push(cleaned);
          trajectory.push({
            step: trajectory.length + 1,
            kind: "user",
            summary: cleaned.split("\n")[0].slice(0, 180),
          });
        }
      }
    } else if (trimmedRaw) {
      const cleaned = cleanUserPrompt(trimmedRaw.slice(0, 2000), repoRoot);
      if (cleaned) userPrompts.push(cleaned);
    }
  }

  return finalizeParsedSession({
    source: "generic",
    sessionId,
    filePath,
    customTitle: null,
    cwd,
    gitBranch: null,
    gitCommitStart: null,
    startedAt,
    endedAt,
    models,
    userPrompts,
    toolCalls,
    trajectory,
    repoRoot,
  });
}

export function parseSessionFile(
  filePath: string,
  options?: { source?: SessionSource; repoRoot?: string | null }
): ParsedSession {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Session file not found: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const source = options?.source ?? detectSessionSource(absPath, raw.slice(0, 16_384));

  switch (source) {
    case "claude":
      return parseClaudeSession(absPath, raw, options?.repoRoot);
    case "codex":
      return parseCodexSession(absPath, raw, options?.repoRoot);
    case "antigravity":
      return parseAntigravitySession(absPath, raw, options?.repoRoot);
    default:
      return parseGenericSession(absPath, raw, options?.repoRoot);
  }
}
