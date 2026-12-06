import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_PATH = path.join(PROJECT_ROOT, "dist", "cli.js");

function runCli(args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options?.cwd ?? PROJECT_ROOT,
    env: { ...process.env, ...(options?.env ?? {}) },
    encoding: "utf8",
    timeout: 60_000,
  });
}

function git(args: string[], cwd: string): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createCacheBugRepo(rootDir: string): { baseCommit: string } {
  fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "test"), { recursive: true });

  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify(
      {
        name: "ttl-cache-app",
        version: "0.1.0",
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2
    )
  );

  // Buggy base implementation: expiresAt <= now fails to evict and capacity eviction drops newest instead of LRU
  fs.writeFileSync(
    path.join(rootDir, "src", "cache.mjs"),
    `export class TtlLruCache {
  constructor({ maxEntries = 10, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.now = now;
    this.map = new Map();
  }

  set(key, value, ttlMs) {
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    return entry.value;
  }

  size() {
    return this.map.size;
  }
}
`
  );

  fs.writeFileSync(
    path.join(rootDir, "test", "baseline.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { TtlLruCache } from "../src/cache.mjs";

test("stores and retrieves a live entry", () => {
  let t = 1000;
  const cache = new TtlLruCache({ maxEntries: 3, now: () => t });
  cache.set("a", 42, 500);
  assert.equal(cache.get("a"), 42);
});
`
  );

  git(["init", "-q"], rootDir);
  git(["config", "user.email", "dev@example.com"], rootDir);
  git(["config", "user.name", "Dev"], rootDir);
  git(["add", "-A"], rootDir);
  git(["commit", "-q", "-m", "Initial TTL cache implementation"], rootDir);
  const baseCommit = git(["rev-parse", "HEAD"], rootDir);
  return { baseCommit };
}

function applyCacheFixToWorktree(rootDir: string): void {
  fs.writeFileSync(
    path.join(rootDir, "src", "cache.mjs"),
    `export class TtlLruCache {
  constructor({ maxEntries = 10, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.now = now;
    this.map = new Map();
  }

  _purgeExpired() {
    const t = this.now();
    for (const [k, entry] of this.map.entries()) {
      if (entry.expiresAt <= t) {
        this.map.delete(k);
      }
    }
  }

  set(key, value, ttlMs) {
    this._purgeExpired();
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    if (ttlMs <= 0) return;
    while (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh LRU order on read
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  size() {
    this._purgeExpired();
    return this.map.size;
  }
}
`
  );

  fs.writeFileSync(
    path.join(rootDir, "test", "eviction.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { TtlLruCache } from "../src/cache.mjs";

test("expires entries at exact TTL boundary and evicts least-recently-used live key", () => {
  let t = 1000;
  const cache = new TtlLruCache({ maxEntries: 2, now: () => t });

  cache.set("a", 1, 500);
  cache.set("b", 2, 1000);
  // Touch "a" so "b" becomes least recently used
  assert.equal(cache.get("a"), 1);

  cache.set("c", 3, 1000);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);

  // Advance to exact expiration of "a"
  t = 1500;
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.size(), 1);
});
`
  );
}

test("Claude Code session auto-discovery + uncommitted working-tree export -> strict audit -> verify", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-claude-session-"));
  const repoDir = path.join(tmpRoot, "ttl-cache-app");
  const fakeClaudeDir = path.join(tmpRoot, "claude-projects");
  const fakeCodexDir = path.join(tmpRoot, "empty-codex");
  const fakeAgDir = path.join(tmpRoot, "empty-ag");
  const bundleDir = path.join(tmpRoot, "out", "ttl-lru-env");

  try {
    createCacheBugRepo(repoDir);
    // Apply fix WITHOUT committing to verify working-tree capture!
    applyCacheFixToWorktree(repoDir);

    const encodedSlug = path.resolve(repoDir).replace(/[^A-Za-z0-9]/g, "-");
    const projectSessionsDir = path.join(fakeClaudeDir, encodedSlug);
    fs.mkdirSync(projectSessionsDir, { recursive: true });
    fs.mkdirSync(fakeCodexDir, { recursive: true });
    fs.mkdirSync(fakeAgDir, { recursive: true });

    const fakeKey = ["sk", "ant", "api03", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"].join("-");
    const sessionFile = path.join(projectSessionsDir, "sess-claude-123456.jsonl");
    const claudeLines = [
      {
        type: "user",
        sessionId: "sess-claude-123456",
        cwd: repoDir,
        gitBranch: "main",
        timestamp: "2026-12-05T10:00:00.000Z",
        message: {
          role: "user",
          content: `Fix TtlLruCache in /Users/alice/work/ttl-cache-app so entries expire cleanly at the exact TTL boundary (expiresAt <= now), reads refresh LRU recency, inserts above maxEntries evict the least-recently-used live entry after purging expired items, and size() excludes expired entries. (Ignore old debug key ${fakeKey}.)`,
        },
      },
      {
        type: "assistant",
        sessionId: "sess-claude-123456",
        cwd: repoDir,
        timestamp: "2026-12-05T10:00:10.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "tool_use", id: "tu_1", name: "Edit", input: { file_path: path.join(repoDir, "src/cache.mjs") } },
            { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "node --test" } },
          ],
        },
      },
      {
        type: "user",
        sessionId: "sess-claude-123456",
        timestamp: "2026-12-05T10:00:15.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_2",
              is_error: true,
              content: "AssertionError: Expected values to be strictly equal: 2 !== 1\nExit code: 1",
            },
          ],
        },
      },
      {
        type: "assistant",
        sessionId: "sess-claude-123456",
        timestamp: "2026-12-05T10:01:00.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "tool_use", id: "tu_3", name: "Edit", input: { file_path: path.join(repoDir, "src/cache.mjs") } },
            { type: "tool_use", id: "tu_4", name: "Edit", input: { file_path: path.join(repoDir, "src/cache.mjs") } },
            { type: "tool_use", id: "tu_5", name: "Bash", input: { command: "node --test" } },
          ],
        },
      },
      {
        type: "user",
        sessionId: "sess-claude-123456",
        timestamp: "2026-12-05T10:01:05.000Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_5", is_error: false, content: "pass 2\nfail 0" },
          ],
        },
      },
    ];
    fs.writeFileSync(sessionFile, claudeLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    const env = {
      EVALKIT_CLAUDE_DIR: fakeClaudeDir,
      EVALKIT_CODEX_DIR: fakeCodexDir,
      EVALKIT_ANTIGRAVITY_DIR: fakeAgDir,
    };

    // 1. Discover via `evalkit sessions`
    const sessRes = runCli(["sessions", "--repo", repoDir, "--json"], { env });
    assert.equal(sessRes.status, 0, sessRes.stderr);
    const sessJson = JSON.parse(sessRes.stdout);
    assert.equal(sessJson.count, 1);
    assert.equal(sessJson.sessions[0].source, "claude");
    assert.equal(sessJson.sessions[0].matchesRepo, true);

    // 2. Auto-export latest session (working-tree diff)
    const expRes = runCli(["export", "--repo", repoDir, "--out", bundleDir, "--id", "ttl-lru-cache", "--json"], {
      env,
    });
    assert.equal(expRes.status, 0, `${expRes.stdout}\n${expRes.stderr}`);
    const expJson = JSON.parse(expRes.stdout);
    assert.equal(expJson.format, "evalkit");
    assert.equal(expJson.session.source, "claude");
    assert.equal(expJson.git.fixRef, "working-tree");
    assert.equal(expJson.detectedTestCommand, "node --test");
    assert.equal(expJson.autoPopulatedPrompt, true);
    assert.ok(expJson.session.failureSignals.some((s: { kind: string }) => s.kind === "edit-loop"));
    assert.ok(expJson.session.failureSignals.some((s: { kind: string }) => s.kind === "command-failure"));

    // Verify secrets & home paths were scrubbed from prompt.md and trajectory
    const promptText = fs.readFileSync(path.join(bundleDir, "prompt.md"), "utf8");
    assert.doesNotMatch(promptText, /sk-ant-api03/);
    assert.doesNotMatch(promptText, /\/Users\/alice\//);
    assert.equal(fs.existsSync(path.join(bundleDir, "private", "session-trajectory.json")), true);

    // 3. Strict audit MUST pass with 0 errors and 0 warnings!
    const auditRes = runCli(["audit", bundleDir, "--strict", "--json"], { env });
    assert.equal(auditRes.status, 0, auditRes.stdout);
    const auditJson = JSON.parse(auditRes.stdout);
    assert.equal(auditJson.passed, true);
    assert.equal(auditJson.errorCount, 0);
    assert.equal(auditJson.warningCount, 0);

    // 4. Verify determinism locally: base fails, uncommitted working-tree gold patch passes 2/2!
    const verifyRes = runCli(["verify", bundleDir, "--mode", "local", "--runs", "2", "--json"], { env });
    assert.equal(verifyRes.status, 0, `${verifyRes.stdout}\n${verifyRes.stderr}`);
    const verifyJson = JSON.parse(verifyRes.stdout);
    assert.equal(verifyJson.passed, true);
    assert.equal(verifyJson.base_check.failed_as_expected, true);
    assert.equal(verifyJson.gold_checks.runs_passed, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Codex session -> direct Harbor RL environment export with live reward.txt verification", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-codex-harbor-"));
  const repoDir = path.join(tmpRoot, "ttl-cache-app");
  const fakeCodexDir = path.join(tmpRoot, "codex-sessions", "2026", "12", "05");
  const harborOut = path.join(tmpRoot, "harbor-task");

  try {
    const { baseCommit } = createCacheBugRepo(repoDir);
    applyCacheFixToWorktree(repoDir);
    git(["add", "-A"], repoDir);
    git(["commit", "-q", "-m", "fix: enforce TTL expiry and LRU eviction"], repoDir);

    fs.mkdirSync(fakeCodexDir, { recursive: true });
    const codexFile = path.join(fakeCodexDir, "rollout-2026-12-05T12-00-00-codex999.jsonl");
    const codexLines = [
      {
        timestamp: "2026-12-05T12:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "codex-999-session",
          cwd: repoDir,
          model_provider: "openai",
          git: { branch: "main", commit_hash: baseCommit },
        },
      },
      {
        timestamp: "2026-12-05T12:00:01.000Z",
        type: "turn_context",
        payload: { cwd: repoDir, model: "gpt-5.3-codex" },
      },
      {
        timestamp: "2026-12-05T12:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Fix TtlLruCache so expired entries are never returned on or after expiresAt, get() refreshes LRU recency, set() evicts the least-recently-used live key when at capacity, and size() ignores expired items.",
            },
          ],
        },
      },
      {
        timestamp: "2026-12-05T12:00:10.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "c1",
          name: "exec",
          input: "npm test",
        },
      },
      {
        timestamp: "2026-12-05T12:00:11.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "c1",
          output: [{ type: "input_text", text: "pass 2\nfail 0" }],
        },
      },
    ];
    fs.writeFileSync(codexFile, codexLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    const env = {
      EVALKIT_CLAUDE_DIR: path.join(tmpRoot, "no-claude"),
      EVALKIT_CODEX_DIR: path.join(tmpRoot, "codex-sessions"),
      EVALKIT_ANTIGRAVITY_DIR: path.join(tmpRoot, "no-ag"),
    };

    // Export Codex session directly to Harbor RL task format!
    const res = runCli(
      ["export", "--source", "codex", "--repo", repoDir, "--format", "harbor", "--out", harborOut, "--json"],
      { env }
    );
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const outJson = JSON.parse(res.stdout);
    assert.equal(outJson.format, "harbor");
    assert.equal(outJson.git.baseCommit, baseCommit);

    // Check Harbor directory contract
    assert.equal(fs.existsSync(path.join(harborOut, "task.toml")), true);
    assert.equal(fs.existsSync(path.join(harborOut, "instruction.md")), true);
    assert.equal(fs.existsSync(path.join(harborOut, "environment", "Dockerfile")), true);
    assert.equal(fs.existsSync(path.join(harborOut, "solution", "solve.sh")), true);
    assert.equal(fs.existsSync(path.join(harborOut, "tests", "test.sh")), true);

    const taskToml = fs.readFileSync(path.join(harborOut, "task.toml"), "utf8");
    assert.match(taskToml, /schema_version = "1\.4"/);
    assert.match(taskToml, /network_mode = "none"/);

    // Execute Harbor tests/test.sh LIVE on base copy -> MUST fail and write 0 to reward.txt
    const workCopy = path.join(tmpRoot, "sim-workspace");
    const rewardFile = path.join(tmpRoot, "logs", "verifier", "reward.txt");
    fs.cpSync(path.join(harborOut, "environment", "repo"), workCopy, { recursive: true });

    const baseRun = spawnSync("bash", [path.join(harborOut, "tests", "test.sh")], {
      cwd: workCopy,
      env: { ...process.env, WORKSPACE_DIR: workCopy, REWARD_FILE: rewardFile },
      encoding: "utf8",
    });
    assert.notEqual(baseRun.status, 0, "Base repo must fail Harbor tests/test.sh");
    assert.equal(fs.readFileSync(rewardFile, "utf8").trim(), "0");

    // Apply Harbor oracle solution/solve.sh -> re-run tests/test.sh -> MUST pass and write 1!
    const solveRun = spawnSync("bash", [path.join(harborOut, "solution", "solve.sh")], {
      cwd: workCopy,
      env: { ...process.env, WORKSPACE_DIR: workCopy },
      encoding: "utf8",
    });
    assert.equal(solveRun.status, 0, solveRun.stderr);

    const goldRun = spawnSync("bash", [path.join(harborOut, "tests", "test.sh")], {
      cwd: workCopy,
      env: { ...process.env, WORKSPACE_DIR: workCopy, REWARD_FILE: rewardFile },
      encoding: "utf8",
    });
    assert.equal(goldRun.status, 0, `${goldRun.stdout}\n${goldRun.stderr}`);
    assert.equal(fs.readFileSync(rewardFile, "utf8").trim(), "1");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Antigravity session discovery + existing bundle -> Prime Intellect verifiers Python export & oracle check", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-ag-verifiers-"));
  const fakeAgBrain = path.join(tmpRoot, "ag-brain");
  const convLogDir = path.join(fakeAgBrain, "conv-abc-789", ".system_generated", "logs");
  const vfOut = path.join(tmpRoot, "jwt-verifiers-env");

  try {
    fs.mkdirSync(convLogDir, { recursive: true });
    const transcriptFile = path.join(convLogDir, "transcript.jsonl");
    const agLines = [
      {
        type: "USER_INPUT",
        created_at: "2026-12-05T15:00:00Z",
        content: "<USER_REQUEST>\nFix JWT session rotation race condition when multiple tabs refresh concurrently.\n</USER_REQUEST>",
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-05T15:00:05Z",
        model: "gemini-pro",
        tool_calls: [{ name: "run_command", arguments: { CommandLine: "node --test" } }],
      },
      {
        type: "GENERIC",
        created_at: "2026-12-05T15:00:08Z",
        status: "ERROR",
        content: "Command exited with code 1\nAssertionError: family should be revoked on 2-hop replay",
      },
    ];
    fs.writeFileSync(transcriptFile, agLines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

    const env = {
      EVALKIT_CLAUDE_DIR: path.join(tmpRoot, "no-claude"),
      EVALKIT_CODEX_DIR: path.join(tmpRoot, "no-codex"),
      EVALKIT_ANTIGRAVITY_DIR: fakeAgBrain,
    };

    const sessRes = runCli(["sessions", "--source", "antigravity", "--json"], { env });
    assert.equal(sessRes.status, 0, sessRes.stderr);
    const sessJson = JSON.parse(sessRes.stdout);
    assert.equal(sessJson.count, 1);
    assert.equal(sessJson.sessions[0].source, "antigravity");
    assert.equal(sessJson.sessions[0].sessionId, "conv-abc-789");
    assert.match(sessJson.sessions[0].title, /JWT session rotation race/);

    // Convert showcase bundle -> Prime Intellect verifiers Python package
    const exampleBundle = path.join(PROJECT_ROOT, "examples", "jwt-session-rotation-race");
    const vfRes = runCli(["export", exampleBundle, "--format", "verifiers", "--out", vfOut, "--json"]);
    assert.equal(vfRes.status, 0, `${vfRes.stdout}\n${vfRes.stderr}`);
    const vfJson = JSON.parse(vfRes.stdout);
    assert.equal(vfJson.format, "verifiers");
    assert.equal(vfJson.packageName, "jwt_session_rotation_race");

    const pyFile = path.join(vfOut, "jwt_session_rotation_race.py");
    assert.equal(fs.existsSync(path.join(vfOut, "pyproject.toml")), true);
    assert.equal(fs.existsSync(path.join(vfOut, "README.md")), true);
    assert.equal(fs.existsSync(pyFile), true);

    // Compile and run Python verifier --check-oracle LIVE (must prove base=0.0, oracle=1.0)
    const pyCheck = spawnSync("python3", [pyFile, "--check-oracle", "--sandbox", "local"], {
      cwd: vfOut,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(pyCheck.status, 0, `${pyCheck.stdout}\n${pyCheck.stderr}`);
    assert.match(pyCheck.stdout, /base_reward=0\.0 oracle_reward=1\.0/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("multi-task RL dataset export: examples/ -> Harbor dataset + multi-task verifiers suite (3/3 live oracle) + quality gates", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-dataset-export-"));
  const examplesDir = path.join(PROJECT_ROOT, "examples");
  const harborDatasetOut = path.join(tmpRoot, "showcase-harbor");
  const vfDatasetOut = path.join(tmpRoot, "showcase-verifiers");
  const gatedSrcDir = path.join(tmpRoot, "gated-bundles");
  const gatedOutDir = path.join(tmpRoot, "gated-harbor");

  try {
    // 1. Export all 3 showcase bundles into a single Harbor dataset
    const harborRes = runCli([
      "export",
      examplesDir,
      "--format",
      "harbor",
      "--name",
      "showcase-harbor",
      "--strict-audit",
      "--verified-only",
      "--out",
      harborDatasetOut,
      "--json",
    ]);
    assert.equal(harborRes.status, 0, `${harborRes.stdout}\n${harborRes.stderr}`);
    const harborJson = JSON.parse(harborRes.stdout);
    assert.equal(harborJson.mode, "dataset");
    assert.equal(harborJson.format, "harbor");
    assert.equal(harborJson.manifest.summary.total_tasks, 3);
    assert.equal(harborJson.manifest.summary.verified_tasks, 3);
    assert.equal(harborJson.manifest.summary.audit_strict_passed, 3);
    assert.equal(fs.existsSync(path.join(harborDatasetOut, "dataset.toml")), true);
    assert.equal(fs.existsSync(path.join(harborDatasetOut, "manifest.json")), true);
    assert.equal(
      fs.existsSync(path.join(harborDatasetOut, "jwt-session-rotation-race", "task.toml")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(harborDatasetOut, "rate-limiter-sliding-window", "tests", "test.sh")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(harborDatasetOut, "stripe-webhook-idempotency", "solution", "solve.sh")),
      true
    );

    // 2. Export all 3 showcase bundles into ONE multi-task Prime Intellect verifiers Python package & run live --check-oracle
    const vfRes = runCli([
      "export",
      examplesDir,
      "--format",
      "verifiers",
      "--name",
      "showcase-suite",
      "--out",
      vfDatasetOut,
      "--json",
    ]);
    assert.equal(vfRes.status, 0, `${vfRes.stdout}\n${vfRes.stderr}`);
    const vfJson = JSON.parse(vfRes.stdout);
    assert.equal(vfJson.mode, "dataset");
    assert.equal(vfJson.packageName, "showcase_suite");
    assert.equal(vfJson.manifest.summary.total_tasks, 3);

    const pySuitePath = path.join(vfDatasetOut, "showcase_suite.py");
    assert.equal(fs.existsSync(pySuitePath), true);
    const pyRun = spawnSync("python3", [pySuitePath, "--check-oracle", "--sandbox", "local"], {
      cwd: vfDatasetOut,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(pyRun.status, 0, `${pyRun.stdout}\n${pyRun.stderr}`);
    assert.match(pyRun.stdout, /summary=3\/3/);

    // 3. Test --max-pass-rate filtering & rl-sweet-spot difficulty calibration
    fs.mkdirSync(gatedSrcDir, { recursive: true });
    const sweetDir = path.join(gatedSrcDir, "jwt-session-rotation-race");
    const satDir = path.join(gatedSrcDir, "rate-limiter-sliding-window");
    fs.cpSync(path.join(examplesDir, "jwt-session-rotation-race"), sweetDir, { recursive: true });
    fs.cpSync(path.join(examplesDir, "rate-limiter-sliding-window"), satDir, { recursive: true });

    const sweetVerify = JSON.parse(
      fs.readFileSync(path.join(sweetDir, "private", "verify-report.json"), "utf8")
    ) as { bundle_sha256: string };
    const satVerify = JSON.parse(
      fs.readFileSync(path.join(satDir, "private", "verify-report.json"), "utf8")
    ) as { bundle_sha256: string };

    // Stamp sweetDir as 1/3 frontier pass rate (33.3% -> rl-sweet-spot)
    fs.writeFileSync(
      path.join(sweetDir, "private", "bench-report.json"),
      JSON.stringify({
        spec_version: "0.1",
        id: "jwt-session-rotation-race",
        benchmarked_at: new Date().toISOString(),
        bundle_sha256: sweetVerify.bundle_sha256,
        grade_sandbox: "local",
        network_isolated_grading: false,
        trials_per_agent: 3,
        agents: [
          {
            agent: "claude",
            passed: 1,
            trials: 3,
            pass_rate: 0.333,
            avg_solve_ms: 1000,
            avg_insertions: 10,
            avg_deletions: 2,
            results: [],
          },
        ],
      })
    );

    // Stamp satDir as 3/3 frontier pass rate (100% -> saturated, should be filtered out by --max-pass-rate 0.6)
    fs.writeFileSync(
      path.join(satDir, "private", "bench-report.json"),
      JSON.stringify({
        spec_version: "0.1",
        id: "rate-limiter-sliding-window",
        benchmarked_at: new Date().toISOString(),
        bundle_sha256: satVerify.bundle_sha256,
        grade_sandbox: "local",
        network_isolated_grading: false,
        trials_per_agent: 3,
        agents: [
          {
            agent: "claude",
            passed: 3,
            trials: 3,
            pass_rate: 1,
            avg_solve_ms: 1000,
            avg_insertions: 10,
            avg_deletions: 2,
            results: [],
          },
        ],
      })
    );

    const gatedRes = runCli([
      "export",
      gatedSrcDir,
      "--format",
      "harbor",
      "--max-pass-rate",
      "0.6",
      "--out",
      gatedOutDir,
      "--json",
    ]);
    assert.equal(gatedRes.status, 0, `${gatedRes.stdout}\n${gatedRes.stderr}`);
    const gatedJson = JSON.parse(gatedRes.stdout);
    assert.equal(gatedJson.manifest.summary.total_tasks, 1);
    assert.equal(gatedJson.manifest.summary.skipped_tasks, 1);
    assert.equal(gatedJson.manifest.tasks[0].id, "jwt-session-rotation-race");
    assert.equal(gatedJson.manifest.tasks[0].difficulty_bucket, "rl-sweet-spot");
    assert.equal(gatedJson.manifest.summary.difficulty_distribution["rl-sweet-spot"], 1);
    assert.equal(gatedJson.manifest.skipped[0].id, "rate-limiter-sliding-window");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("1-command bare `evalkit` runs export + audit + verify in a single shot and rejects unknown paths", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-one-cmd-"));
  const repoDir = path.join(tmpRoot, "ttl-cache-app");
  const fakeClaudeDir = path.join(tmpRoot, "claude-projects");
  const outDir = path.join(tmpRoot, "one-cmd-env");

  try {
    createCacheBugRepo(repoDir);
    applyCacheFixToWorktree(repoDir);

    const encodedSlug = path.resolve(repoDir).replace(/[^A-Za-z0-9]/g, "-");
    const projectSessionsDir = path.join(fakeClaudeDir, encodedSlug);
    fs.mkdirSync(projectSessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectSessionsDir, "sess-one-cmd.jsonl"),
      [
        {
          type: "user",
          sessionId: "sess-one-cmd",
          cwd: repoDir,
          timestamp: "2026-12-06T09:00:00.000Z",
          message: {
            role: "user",
            content:
              "Fix TtlLruCache so expired entries are evicted at exact expiresAt <= now, get() refreshes LRU recency, set() evicts the least-recently-used live key above maxEntries, and size() ignores expired items.",
          },
        },
        {
          type: "assistant",
          sessionId: "sess-one-cmd",
          cwd: repoDir,
          timestamp: "2026-12-06T09:00:10.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node --test" } }],
          },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
      "utf8"
    );

    const env = {
      EVALKIT_CLAUDE_DIR: fakeClaudeDir,
      EVALKIT_CODEX_DIR: path.join(tmpRoot, "no-codex"),
      EVALKIT_ANTIGRAVITY_DIR: path.join(tmpRoot, "no-ag"),
    };

    // Bare `evalkit` (no `export` subcommand!) exports + audits + verifies in ONE command
    const res = runCli(["--repo", repoDir, "--out", outDir, "--mode", "local", "--json"], { env });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const outJson = JSON.parse(res.stdout);
    assert.equal(outJson.format, "evalkit");
    assert.equal(outJson.audit.passed, true);
    assert.equal(outJson.audit.errors, 0);
    assert.equal(outJson.audit.warnings, 0);
    assert.equal(outJson.verify.passed, true);
    assert.equal(fs.existsSync(path.join(outDir, "private", "verify-report.json")), true);

    // Unknown command / non-existent path must fail cleanly instead of silently exporting
    const badRes = runCli(["totally-nonexistent-cmd"], { env });
    assert.equal(badRes.status, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
