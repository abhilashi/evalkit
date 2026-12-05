export type SessionSource = "claude" | "codex" | "antigravity" | "generic";

export interface SessionToolCall {
  index: number;
  tool: string;
  command?: string;
  filePath?: string;
  failed: boolean;
  errorSnippet?: string;
  timestamp?: string;
}

export interface SessionFailureSignal {
  kind: "command-failure" | "edit-loop" | "tool-error";
  summary: string;
  count: number;
  target?: string;
}

export interface SessionTrajectoryStep {
  step: number;
  kind: "user" | "tool";
  tool?: string;
  summary: string;
  failed?: boolean;
  timestamp?: string;
}

export interface ParsedSession {
  source: SessionSource;
  sessionId: string;
  filePath: string;
  title: string;
  cwd: string | null;
  gitBranch: string | null;
  gitCommitStart: string | null;
  startedAt: string | null;
  endedAt: string | null;
  models: string[];
  userPrompts: string[];
  toolCalls: SessionToolCall[];
  filesTouched: string[];
  commandsRun: string[];
  testCommands: string[];
  failureSignals: SessionFailureSignal[];
  turnCount: number;
  failedToolCallCount: number;
  trajectory: SessionTrajectoryStep[];
}

export interface DiscoveredSession {
  source: SessionSource;
  sessionId: string;
  filePath: string;
  cwd: string | null;
  gitBranch: string | null;
  gitCommitStart: string | null;
  title: string;
  model: string | null;
  startedAt: string | null;
  modifiedAt: string;
  sizeBytes: number;
  matchesRepo: boolean;
}
