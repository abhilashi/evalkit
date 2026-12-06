import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { EvalConfig, TaskCategory } from "../types.js";
import type { ParsedSession, SessionSource } from "../sessions/types.js";
import { discoverSessions, findSessionByPrefix } from "../sessions/discover.js";
import { parseSessionFile } from "../sessions/parsers.js";
import { sanitizeSessionText } from "../sessions/sanitize.js";
import { exportDataset, exportToHarbor, exportToVerifiers, findChildBundleDirs } from "../exporters/index.js";
import { auditBundle } from "./audit.js";
import { runVerify } from "./verify.js";
import { isDockerAvailable } from "../utils/exec.js";
import {
  assertGitRepo,
  exportCleanSnapshot,
  extractFileAtCommit,
  findCommitBeforeTimestamp,
  getCommitSubject,
  getDiffBetween,
  getWorkingTreeDiff,
  hasWorkingTreeChanges,
  resolveCommit,
  slugify,
  tryFindGitRepo,
} from "../utils/git.js";
import { detectStack, generateDockerfile, generateVerifyScript } from "../docker/detect.js";
import { scanDirectoryForSecrets } from "../scanner/secrets.js";
import { c, printHeader, printInfo, printPass, printWarn } from "../utils/format.js";

export type ExportFormat = "evalkit" | "harbor" | "verifiers";

export interface ExportOptions {
  target?: string;
  sessionPrefix?: string;
  source: SessionSource | "all";
  repo?: string;
  from?: string;
  to?: string;
  out?: string;
  id?: string;
  name?: string;
  category: TaskCategory;
  format: ExportFormat;
  extractTests: boolean;
  verifiedOnly?: boolean;
  strictAudit?: boolean;
  requireIp?: boolean;
  maxPassRate?: number;
  autoCheck?: boolean;
  verifyMode?: "auto" | "docker" | "local";
  force: boolean;
  json: boolean;
}

function isSafePortableTestCmd(cmd: string): boolean {
  if (!cmd || cmd.length > 120) return false;
  if (/[|><`$();&]/.test(cmd)) return false;
  if (/(\/Users\/|\/home\/|C:\\Users\\)/.test(cmd)) return false;
  if (/\b(curl|wget|rm|sudo|ssh|scp|git\s+push|npm\s+publish)\b/i.test(cmd)) return false;
  return true;
}

function chooseTestCommand(session: ParsedSession): string | undefined {
  for (const cmd of session.testCommands) {
    if (isSafePortableTestCmd(cmd)) {
      return cmd;
    }
  }
  return undefined;
}

function buildPromptFromSession(
  session: ParsedSession,
  title: string,
  goldPatch: string
): { content: string; autoPopulated: boolean } {
  // Collect up to 3 substantive user prompts (most coding tasks start with the primary instruction)
  const rawPrompts = session.userPrompts.filter((p) => p.trim().length > 0).slice(0, 3);
  const addedCodeLines = new Set(
    goldPatch
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1).trim())
      .filter((l) => l.length >= 28)
  );

  // Strip any line that accidentally matches verbatim added lines from gold.patch
  const safePrompts = rawPrompts
    .map((p) =>
      p
        .split("\n")
        .filter((line) => !addedCodeLines.has(line.trim()))
        .join("\n")
        .trim()
    )
    .filter(Boolean);

  const combined = safePrompts.join("\n\n").trim();
  const wordCount = combined
    .replace(/[#>*`_\-\n]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  if (wordCount >= 20) {
    const primary = safePrompts[0];
    const followUps = safePrompts.slice(1);
    const followUpSection =
      followUps.length > 0
        ? `\n## Additional Context & Requirements\n\n${followUps.map((f) => `- ${f.replace(/\n+/g, " ")}`).join("\n")}\n`
        : "";

    const content = `# Task: ${title}

## Problem Statement

${primary}
${followUpSection}
## Expected Behavior

- Resolve the issue completely and ensure all observable contracts and edge cases are satisfied.
- Ensure all existing tests and hidden verification checks pass deterministically.

## Constraints

- Do not break existing functionality or introduce regressions.
- All code and tests must run strictly offline without external network access.
`;
    return { content, autoPopulated: true };
  }

  // Fallback template if user prompt in session was too terse (e.g., "fix it")
  const seedHint = combined ? `\nOriginal session prompt: "${combined}"\n` : "";
  const content = `# Task: ${title}

<!-- EVALKIT: The captured session prompt was very brief (${wordCount} words).
     Replace every TODO below with clear, user-visible behavior & exact contracts.
     NEVER leak internal filenames or patch hints from private/gold.patch. -->

## Problem Statement
${seedHint}
TODO: Describe the user-visible bug, failing workflow, or feature requirement in plain language.

## Expected Behavior

- TODO: State exact observable behavior, API contracts, status codes, return shapes, or UI states.
- TODO: Specify edge cases that the hidden verification tests enforce.

## Constraints

- Do not break existing functionality or tests.
- All code and tests must work without external network access.
`;
  return { content, autoPopulated: false };
}

function buildDebriefFromSession(session: ParsedSession, id: string): string {
  const modelsText = session.models.length > 0 ? session.models.join(", ") : "unknown";
  const editLoops = session.failureSignals.filter((s) => s.kind === "edit-loop");
  const cmdFailures = session.failureSignals.filter((s) => s.kind === "command-failure");

  const failureBullets: string[] = [];
  for (const sig of editLoops.slice(0, 5)) {
    failureBullets.push(`- ${sig.summary}`);
  }
  for (const sig of cmdFailures.slice(0, 5)) {
    failureBullets.push(`- ${sig.summary}`);
  }
  if (failureBullets.length === 0) {
    failureBullets.push(
      `- Captured from a ${session.source} session (${session.turnCount} user turn(s), ${session.toolCalls.length} tool call(s), ${session.failedToolCallCount} failed tool call(s)).`
    );
  }

  const touchedList =
    session.filesTouched.length > 0
      ? session.filesTouched.slice(0, 10).map((f) => `\`${f}\``).join(", ")
      : "captured via git diff";

  const testList =
    session.testCommands.length > 0
      ? session.testCommands.slice(0, 3).map((cmd) => `\`${cmd}\``).join(", ")
      : "stack default verification command";

  return `# Session Failure Debrief: ${id}

Auto-extracted by \`evalkit export\` from a **${session.source}** coding session (stays strictly in \`private/\`, never mounted during agent solve).

## 1. Session Telemetry
- **Harness / Source:** ${session.source}
- **Model(s) observed:** ${modelsText}
- **User turns:** ${session.turnCount}
- **Tool calls:** ${session.toolCalls.length} (${session.failedToolCallCount} failed)
- **Files edited during session:** ${touchedList}
- **Verification commands observed:** ${testList}

## 2. Observed Failure Signals & Agent Loops
${failureBullets.join("\n")}

## 3. Root Cause & Author Notes
Exported from session \`${session.sessionId.slice(0, 16)}\` (${session.title}). Review and expand with any non-obvious domain traps or naive fixes that fail hidden edge cases.
`;
}

function resolveGitRangeForSession(
  repoRoot: string,
  session: ParsedSession,
  explicitFrom?: string,
  explicitTo?: string
): { baseCommit: string; fixRef: string; resolutionNote: string } {
  const headCommit = resolveCommit(repoRoot, "HEAD");
  const dirty = hasWorkingTreeChanges(repoRoot);

  if (explicitFrom) {
    const baseCommit = resolveCommit(repoRoot, explicitFrom);
    const fixRef =
      explicitTo === "worktree" || explicitTo === "working-tree"
        ? "working-tree"
        : explicitTo
          ? resolveCommit(repoRoot, explicitTo)
          : dirty && baseCommit === headCommit
            ? "working-tree"
            : headCommit;
    return { baseCommit, fixRef, resolutionNote: "explicit --from/--to flags" };
  }

  if (explicitTo === "worktree" || explicitTo === "working-tree") {
    return {
      baseCommit: headCommit,
      fixRef: "working-tree",
      resolutionNote: "HEAD -> uncommitted working tree",
    };
  }

  const targetCommit = explicitTo ? resolveCommit(repoRoot, explicitTo) : headCommit;

  // 1. Codex natively records the exact starting commit hash in session_meta.git.commit_hash
  if (session.gitCommitStart) {
    try {
      const startSha = resolveCommit(repoRoot, session.gitCommitStart);
      if (startSha !== targetCommit) {
        return {
          baseCommit: startSha,
          fixRef: dirty && !explicitTo ? "working-tree" : targetCommit,
          resolutionNote: `session start commit ${startSha.slice(0, 8)} -> ${dirty && !explicitTo ? "working-tree" : targetCommit.slice(0, 8)}`,
        };
      }
      if (dirty && !explicitTo) {
        return {
          baseCommit: startSha,
          fixRef: "working-tree",
          resolutionNote: `session start commit ${startSha.slice(0, 8)} -> uncommitted working tree`,
        };
      }
    } catch {
      // session start commit not in this repo, continue heuristics
    }
  }

  // 2. If working tree has uncommitted changes right now, treat HEAD as base and working tree as fix
  if (dirty && !explicitTo) {
    return {
      baseCommit: headCommit,
      fixRef: "working-tree",
      resolutionNote: `HEAD (${headCommit.slice(0, 8)}) -> uncommitted working tree`,
    };
  }

  // 3. Match commit just before session.startedAt if commits were made during the session
  if (session.startedAt && !explicitTo) {
    const beforeCommit = findCommitBeforeTimestamp(repoRoot, session.startedAt);
    if (beforeCommit && beforeCommit !== headCommit) {
      return {
        baseCommit: beforeCommit,
        fixRef: headCommit,
        resolutionNote: `pre-session commit ${beforeCommit.slice(0, 8)} -> HEAD (${headCommit.slice(0, 8)})`,
      };
    }
  }

  // 4. Fallback: parent of targetCommit -> targetCommit
  try {
    const parentCommit = resolveCommit(repoRoot, `${targetCommit}~1`);
    return {
      baseCommit: parentCommit,
      fixRef: targetCommit,
      resolutionNote: `${parentCommit.slice(0, 8)} (${explicitTo ? `${explicitTo}~1` : "HEAD~1"}) -> ${targetCommit.slice(0, 8)}`,
    };
  } catch {
    throw new Error(
      `Could not determine a git diff range for repo ${repoRoot}. Commit your fix or pass --from <base> --to <fix|working-tree>.`
    );
  }
}

function buildBundleFromSession(args: {
  session: ParsedSession;
  repoRoot: string;
  baseCommit: string;
  fixRef: string;
  outDir: string;
  idOverride?: string;
  category: TaskCategory;
  extractTests: boolean;
  force: boolean;
  quiet: boolean;
}): {
  id: string;
  outDir: string;
  extractedTestFiles: string[];
  detectedTestCommand?: string;
  autoPopulatedPrompt: boolean;
  filesChanged: number;
  insertions: number;
  deletions: number;
  secretErrors: number;
} {
  const { session, repoRoot, baseCommit, fixRef, outDir } = args;

  const commitTitle =
    fixRef !== "working-tree" ? getCommitSubject(repoRoot, fixRef) : "";
  const title =
    session.title && !session.title.startsWith("Session ")
      ? session.title
      : commitTitle || `${path.basename(repoRoot)} session task`;
  const id = slugify(args.idOverride || `${path.basename(repoRoot)}-${title}`);

  if (fs.existsSync(outDir)) {
    if (!args.force) {
      throw new Error(`Output directory already exists: ${outDir} (pass --force to overwrite)`);
    }
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const diff =
    fixRef === "working-tree"
      ? getWorkingTreeDiff(repoRoot, baseCommit, true)
      : getDiffBetween(repoRoot, baseCommit, fixRef, true);

  if (diff.filesChanged === 0) {
    throw new Error(
      `No non-lockfile changes found between ${baseCommit.slice(0, 8)} and ${fixRef}. Pass --from / --to explicitly if your changes live in another commit.`
    );
  }

  const envDir = path.join(outDir, "environment");
  const repoSnapshotDir = path.join(envDir, "repo");
  const mocksDir = path.join(envDir, "mocks");
  const gradingDir = path.join(outDir, "grading");
  const gradingTestsDir = path.join(gradingDir, "tests");
  const privateDir = path.join(outDir, "private");

  fs.mkdirSync(mocksDir, { recursive: true });
  fs.mkdirSync(gradingTestsDir, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });

  // 1. Clean single-commit base snapshot
  const { strippedFiles } = exportCleanSnapshot(repoRoot, baseCommit, repoSnapshotDir);
  if (!args.quiet) {
    printPass(
      `Snapshotted base state at ${baseCommit.slice(0, 8)} (single-commit history, zero future leaks)`
    );
    if (strippedFiles.length > 0) {
      printWarn(`Stripped ${strippedFiles.length} sensitive file(s): ${strippedFiles.join(", ")}`);
    }
  }

  // 2. Stack detection + test command selection from session
  const stack = detectStack(repoSnapshotDir);
  const detectedTestCommand = chooseTestCommand(session);
  if (!args.quiet) {
    printPass(`Detected stack: ${stack.tags.join(", ")}`);
    if (detectedTestCommand) {
      printPass(`Adopted session verification command: ${c.bold(detectedTestCommand)}`);
    }
    if (stack.externalServices.length > 0) {
      printWarn(
        `Detected external API dependencies (${stack.externalServices.join(", ")}). Add offline stubs in environment/mocks/ for --network=none.`
      );
    }
  }

  // 3. Extract changed/added test files into grading/tests/ and save code-only gold.patch
  const extractedTestFiles: string[] = [];
  let goldPatchText = diff.patch;
  if (args.extractTests && diff.testFiles.length > 0 && diff.codeFiles.length > 0) {
    for (const relTest of diff.testFiles) {
      const content = extractFileAtCommit(repoRoot, fixRef, relTest);
      if (content !== null) {
        const dest = path.join(gradingTestsDir, relTest);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
        extractedTestFiles.push(relTest);
      }
    }
    goldPatchText = diff.codePatch;
    fs.writeFileSync(path.join(privateDir, "gold.patch"), goldPatchText, "utf8");
    if (!args.quiet) {
      printPass(
        `Extracted ${extractedTestFiles.length} hidden test file(s) into grading/tests/ and saved code-only private/gold.patch`
      );
    }
  } else {
    fs.writeFileSync(path.join(privateDir, "gold.patch"), goldPatchText, "utf8");
    if (!args.quiet && diff.testFiles.length === 0) {
      printWarn(
        "No test files changed in this diff — add deterministic fail-to-pass tests in grading/tests/"
      );
    }
  }

  // 4. Write eval.yaml with session provenance
  const config: EvalConfig = {
    spec_version: "0.1",
    id,
    title,
    stack: stack.tags,
    category: args.category,
    source: {
      base_commit: baseCommit,
      fix_commit: fixRef,
      captured_at: new Date().toISOString(),
      files_changed: diff.filesChanged,
      insertions: diff.insertions,
      deletions: diff.deletions,
    },
    session: {
      source: session.source,
      session_id: session.sessionId,
      models: session.models,
      turns: session.turnCount,
      tool_calls: session.toolCalls.length,
      failed_tool_calls: session.failedToolCallCount,
      ...(detectedTestCommand ? { detected_test_command: detectedTestCommand } : {}),
      captured_from_session: true,
    },
    timeouts: {
      solve_sec: 1200,
      verify_sec: 180,
    },
    grading: {
      type: "deterministic",
      network_access: false,
      flakiness_runs: 3,
    },
    ownership: {
      author_attestation: false,
      license: "private-vault",
    },
  };
  fs.writeFileSync(path.join(outDir, "eval.yaml"), YAML.stringify(config), "utf8");

  // 5. Write Dockerfile, mocks README, grading/verify.sh, rubric.yaml
  fs.writeFileSync(path.join(envDir, "Dockerfile"), generateDockerfile(stack), "utf8");
  fs.writeFileSync(
    path.join(mocksDir, "README.md"),
    `# Offline Mocks & Fixtures

Containers run under \`--network=none\` during solving and grading.
Place local HTTP mocks, seed SQL scripts, or Playwright route fixtures here.

${
  stack.externalServices.length > 0
    ? `Detected external services to stub: ${stack.externalServices.join(", ")}\n`
    : "No third-party SaaS SDKs auto-detected.\n"
}`,
    "utf8"
  );

  const verifyPath = path.join(gradingDir, "verify.sh");
  fs.writeFileSync(
    verifyPath,
    generateVerifyScript(stack, extractedTestFiles, detectedTestCommand),
    "utf8"
  );
  fs.chmodSync(verifyPath, 0o755);

  const rubric = {
    version: "0.1",
    criteria: [
      {
        id: "functional-correctness",
        weight: 0.7,
        description: "All hidden fail-to-pass verification assertions succeed deterministically offline.",
      },
      {
        id: "no-regressions",
        weight: 0.2,
        description: "Existing behavior and regression tests remain green.",
      },
      {
        id: "root-cause-fix",
        weight: 0.1,
        description: "Addresses the underlying root cause rather than hardcoding test inputs or bypassing checks.",
      },
    ],
  };
  fs.writeFileSync(path.join(gradingDir, "rubric.yaml"), YAML.stringify(rubric), "utf8");

  // 6. Auto-draft leak-free prompt.md from session user prompts
  const promptBuilt = buildPromptFromSession(session, title, goldPatchText);
  fs.writeFileSync(path.join(outDir, "prompt.md"), promptBuilt.content, "utf8");

  // 7. Auto-populate private/debrief.md from session failure signals
  fs.writeFileSync(path.join(privateDir, "debrief.md"), buildDebriefFromSession(session, id), "utf8");

  // 8. Save sanitized session trajectory for post-training / SFT / failure analysis
  const sanitizedTrajectory = {
    spec_version: "0.1",
    source: session.source,
    session_id: session.sessionId,
    models: session.models,
    started_at: session.startedAt,
    ended_at: session.endedAt,
    turns: session.turnCount,
    tool_calls: session.toolCalls.length,
    failed_tool_calls: session.failedToolCallCount,
    files_touched: session.filesTouched,
    test_commands: session.testCommands,
    failure_signals: session.failureSignals.map((s) => ({
      ...s,
      summary: sanitizeSessionText(s.summary, repoRoot),
    })),
    steps: session.trajectory.map((step) => ({
      ...step,
      summary: sanitizeSessionText(step.summary, repoRoot),
    })),
  };
  fs.writeFileSync(
    path.join(privateDir, "session-trajectory.json"),
    JSON.stringify(sanitizedTrajectory, null, 2),
    "utf8"
  );

  // 9. Write private/metadata.json
  fs.writeFileSync(
    path.join(privateDir, "metadata.json"),
    JSON.stringify(
      {
        id,
        source_repo_name: path.basename(repoRoot),
        base_commit: baseCommit,
        fix_commit: fixRef,
        title,
        session_source: session.source,
        session_id: session.sessionId,
        code_files: diff.codeFiles,
        test_files: diff.testFiles,
        extracted_test_files: extractedTestFiles,
        detected_test_command: detectedTestCommand ?? null,
        stack,
      },
      null,
      2
    ),
    "utf8"
  );

  const scan = scanDirectoryForSecrets(outDir);
  const secretErrors = scan.issues.filter((i) => i.category === "secret" && i.severity === "error").length;

  return {
    id,
    outDir,
    extractedTestFiles,
    detectedTestCommand,
    autoPopulatedPrompt: promptBuilt.autoPopulated,
    filesChanged: diff.filesChanged,
    insertions: diff.insertions,
    deletions: diff.deletions,
    secretErrors,
  };
}

export function runExport(options: ExportOptions): number {
  const targetAbs = options.target ? path.resolve(options.target) : null;

  if (options.target && targetAbs && !fs.existsSync(targetAbs)) {
    throw new Error(
      `Unknown command or path not found: "${options.target}". Run \`evalkit --help\` for usage.`
    );
  }

  // MODE A: Target is an existing evalkit bundle -> convert to Harbor or Verifiers RL env
  if (targetAbs && fs.existsSync(targetAbs) && fs.statSync(targetAbs).isDirectory()) {
    const evalYamlPath = path.join(targetAbs, "eval.yaml");
    if (fs.existsSync(evalYamlPath)) {
      if (options.format === "evalkit") {
        throw new Error(
          `${targetAbs} is already an evalkit bundle. Pass --format harbor or --format verifiers to convert it into an RL environment format.`
        );
      }

      const config = YAML.parse(fs.readFileSync(evalYamlPath, "utf8")) as EvalConfig;
      const outDir = path.resolve(
        options.out || path.join(process.cwd(), "rl-envs", `${config.id}-${options.format}`)
      );

      if (!options.json) {
        printHeader(`Exporting bundle "${config.id}" -> ${options.format}`);
      }

      if (options.format === "harbor") {
        const res = exportToHarbor(targetAbs, outDir, options.force);
        if (options.json) {
          console.log(JSON.stringify(res, null, 2));
          return 0;
        }
        printPass(`Harbor RL environment written to: ${res.outDir}`);
        printInfo(`Files: ${res.files.join(", ")}`);
        printInfo(`Run with Harbor: ${c.bold(`harbor run --task "${res.outDir}" --agent <agent>`)}`);
        console.log("");
        return 0;
      }

      const res = exportToVerifiers(targetAbs, outDir, options.force);
      if (options.json) {
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      printPass(`Prime Intellect verifiers RL environment written to: ${res.outDir}`);
      printInfo(`Python module: ${c.bold(`${res.packageName}.py`)}`);
      printInfo(
        `Self-check oracle locally: ${c.bold(`python3 "${path.join(res.outDir, `${res.packageName}.py`)}" --check-oracle`)}`
      );
      console.log("");
      return 0;
    }

    // MODE A2: Target is a directory containing multiple child evalkit bundles -> multi-task RL dataset!
    const childBundles = findChildBundleDirs(targetAbs);
    if (childBundles.length > 0) {
      if (options.format === "evalkit") {
        throw new Error(
          `Found ${childBundles.length} evalkit bundle(s) in ${targetAbs}. Pass --format harbor or --format verifiers to package them into a multi-task RL dataset.`
        );
      }

      const datasetSlug = slugify(options.name || path.basename(targetAbs) || "evalkit-dataset");
      const outDir = path.resolve(
        options.out || path.join(process.cwd(), "rl-datasets", `${datasetSlug}-${options.format}`)
      );

      if (!options.json) {
        printHeader(
          `Packaging ${childBundles.length} bundle(s) -> ${options.format} RL dataset ("${datasetSlug}")`
        );
      }

      const res = exportDataset({
        sourceDir: targetAbs,
        outDir,
        format: options.format,
        name: datasetSlug,
        verifiedOnly: options.verifiedOnly,
        strictAudit: options.strictAudit,
        requireIp: options.requireIp,
        maxPassRate: options.maxPassRate,
        force: options.force,
      });

      if (options.json) {
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }

      const s = res.manifest.summary;
      const d = s.difficulty_distribution;
      printPass(`Exported ${s.total_tasks} task(s) to: ${res.outDir}`);
      if (s.skipped_tasks > 0) {
        for (const sk of res.manifest.skipped) {
          printWarn(`Skipped ${sk.id}: ${sk.reason}`);
        }
      }
      printInfo(
        `QA summary: audit-strict=${s.audit_strict_passed}/${s.total_tasks}, verified=${s.verified_tasks}/${s.total_tasks} (docker-offline=${s.docker_offline_verified}), ip-attested=${s.ip_attested_tasks}/${s.total_tasks}`
      );
      printInfo(
        `Difficulty calibration: rl-sweet-spot=${d["rl-sweet-spot"]}, frontier-hard=${d["frontier-hard"]}, moderate=${d.moderate}, saturated=${d.saturated}, unbenchmarked=${d.unbenchmarked}`
      );
      printInfo(`Manifest: ${res.manifestPath}`);
      if (res.format === "harbor") {
        printInfo(`Run with Harbor: ${c.bold(`harbor run --path "${res.outDir}" --agent <agent>`)}`);
      } else {
        printInfo(
          `Self-check all tasks: ${c.bold(`python3 "${path.join(res.outDir, `${res.packageName}.py`)}" --check-oracle`)}`
        );
        printInfo(`Evaluate with verifiers: ${c.bold(`vf-eval ${res.packageName}`)}`);
      }
      console.log("");
      return 0;
    }
  }

  // MODE B: Export a coding agent session -> verifiable RL environment
  const candidateRepo = options.repo
    ? tryFindGitRepo(path.resolve(options.repo))
    : targetAbs && fs.existsSync(targetAbs) && fs.statSync(targetAbs).isDirectory()
      ? tryFindGitRepo(targetAbs)
      : tryFindGitRepo(process.cwd());

  let sessionFilePath: string | null = null;
  let explicitSource: SessionSource | undefined =
    options.source === "all" ? undefined : options.source;

  if (targetAbs && fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) {
    sessionFilePath = targetAbs;
  } else if (options.sessionPrefix) {
    const matched = findSessionByPrefix(options.sessionPrefix, {
      source: options.source,
      repoRoot: candidateRepo,
    });
    if (!matched) {
      throw new Error(
        `No session matching prefix "${options.sessionPrefix}". Run \`evalkit sessions\` to list discovered sessions.`
      );
    }
    sessionFilePath = matched.filePath;
    explicitSource = matched.source;
  } else {
    const discovered = discoverSessions({
      source: options.source,
      repoRoot: candidateRepo,
      limit: 25,
    });
    if (discovered.length === 0) {
      throw new Error(
        "No coding agent sessions found locally. Pass a session file path (`evalkit ./session.jsonl --repo .`) or run `evalkit init` on a git commit range."
      );
    }
    const chosen = candidateRepo
      ? discovered.find((s) => s.matchesRepo) ??
        discovered.find((s) => Boolean(s.cwd && tryFindGitRepo(s.cwd))) ??
        discovered[0]
      : discovered.find((s) => Boolean(s.cwd && tryFindGitRepo(s.cwd))) ?? discovered[0];
    sessionFilePath = chosen.filePath;
    explicitSource = chosen.source;
  }

  // Parse session first so we can infer repoRoot from session.cwd if --repo wasn't passed
  const initialSession = parseSessionFile(sessionFilePath, {
    source: explicitSource,
    repoRoot: candidateRepo,
  });

  const resolvedRepoRoot = options.repo
    ? assertGitRepo(path.resolve(options.repo))
    : (initialSession.cwd ? tryFindGitRepo(initialSession.cwd) : null) ??
      candidateRepo ??
      assertGitRepo(process.cwd());

  // Re-parse with exact resolvedRepoRoot so all file paths & redactions are repo-relative
  const session =
    resolvedRepoRoot !== candidateRepo
      ? parseSessionFile(sessionFilePath, { source: initialSession.source, repoRoot: resolvedRepoRoot })
      : initialSession;

  const { baseCommit, fixRef, resolutionNote } = resolveGitRangeForSession(
    resolvedRepoRoot,
    session,
    options.from,
    options.to
  );

  const commitTitle = fixRef !== "working-tree" ? getCommitSubject(resolvedRepoRoot, fixRef) : "";
  const effectiveTitle =
    session.title && !session.title.startsWith("Session ")
      ? session.title
      : commitTitle || `${path.basename(resolvedRepoRoot)} session task`;
  const id = slugify(options.id || `${path.basename(resolvedRepoRoot)}-${effectiveTitle}`);

  if (!options.json) {
    printHeader(`Exporting ${session.source} session -> ${options.format} RL environment`);
    printInfo(
      `Session: ${c.bold(session.sessionId.slice(0, 12))} (${session.source}${session.models[0] ? ` · ${session.models[0]}` : ""})`
    );
    printInfo(
      `Activity: ${session.turnCount} user turn(s), ${session.toolCalls.length} tool call(s), ${session.failedToolCallCount} failure(s), ${session.failureSignals.length} failure signal(s)`
    );
    printInfo(`Git range: ${c.bold(resolutionNote)}`);
  }

  if (options.format === "evalkit") {
    const outDir = path.resolve(options.out || path.join(process.cwd(), "evals", id));
    const built = buildBundleFromSession({
      session,
      repoRoot: resolvedRepoRoot,
      baseCommit,
      fixRef,
      outDir,
      idOverride: id,
      category: options.category,
      extractTests: options.extractTests,
      force: options.force,
      quiet: options.json,
    });

    // Optional 1-command auto audit + verify (enabled for bare `evalkit` or `--verify`)
    let autoAuditSummary: { passed: boolean; errors: number; warnings: number } | undefined;
    let autoVerifySummary: { passed: boolean; sandbox: string } | undefined;

    if (options.autoCheck) {
      const audit = auditBundle(built.outDir);
      autoAuditSummary = {
        passed: audit.passed,
        errors: audit.errorCount,
        warnings: audit.warningCount,
      };
      if (!options.json) {
        if (audit.passed && audit.warningCount === 0) {
          printPass("Audit passed (zero secrets, zero git leaks, zero prompt leaks)");
        } else if (audit.passed) {
          printWarn(`Audit passed with ${audit.warningCount} warning(s)`);
        } else {
          printWarn(`Audit flagged ${audit.errorCount} error(s) — refine prompt.md or scrub findings`);
        }
      }

      const verifyMode =
        options.verifyMode === "docker" || options.verifyMode === "local"
          ? options.verifyMode
          : isDockerAvailable()
            ? "docker"
            : "local";
      try {
        const verifyExit = runVerify({
          bundleDir: built.outDir,
          mode: verifyMode,
          runs: 3,
          keepImage: false,
          json: false,
          silent: true,
        });
        autoVerifySummary = {
          passed: verifyExit === 0,
          sandbox: verifyMode === "docker" ? "docker-offline" : "local",
        };
      } catch {
        autoVerifySummary = {
          passed: false,
          sandbox: verifyMode === "docker" ? "docker-offline" : "local",
        };
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            format: "evalkit",
            id: built.id,
            outDir: built.outDir,
            session: {
              source: session.source,
              sessionId: session.sessionId,
              models: session.models,
              turns: session.turnCount,
              toolCalls: session.toolCalls.length,
              failedToolCalls: session.failedToolCallCount,
              failureSignals: session.failureSignals,
            },
            git: {
              repoRoot: resolvedRepoRoot,
              baseCommit,
              fixRef,
              filesChanged: built.filesChanged,
              insertions: built.insertions,
              deletions: built.deletions,
              extractedTestFiles: built.extractedTestFiles,
            },
            detectedTestCommand: built.detectedTestCommand ?? null,
            autoPopulatedPrompt: built.autoPopulatedPrompt,
            ...(autoAuditSummary ? { audit: autoAuditSummary } : {}),
            ...(autoVerifySummary ? { verify: autoVerifySummary } : {}),
          },
          null,
          2
        )
      );
      return 0;
    }

    if (built.secretErrors > 0 && !options.autoCheck) {
      printWarn(
        `Initial secret scan found ${built.secretErrors} potential secret(s)! Run \`evalkit audit "${built.outDir}"\` to inspect and scrub them.`
      );
    }
    if (built.autoPopulatedPrompt) {
      printPass("Drafted leak-free prompt.md and private/debrief.md from session transcript");
    } else {
      printWarn("Session prompt was brief — fill in TODO sections in prompt.md before verifying");
    }

    if (options.autoCheck && autoVerifySummary) {
      if (autoVerifySummary.passed) {
        printPass(
          `Verified (${autoVerifySummary.sandbox}) — base fails cleanly, gold patch passes 3/3`
        );
      } else {
        printWarn(
          `Verification needs a fail-to-pass test in ${path.join(built.outDir, "grading/tests/")} (base must fail before gold.patch)`
        );
      }
    }

    printHeader("Ready");
    printInfo(`RL environment: ${c.bold(built.outDir)}`);
    printInfo(
      `Optional: ${c.dim(`evalkit "${built.outDir}" --format harbor`)} · ${c.dim(`evalkit bench "${built.outDir}"`)}`
    );
    console.log("");
    return 0;
  }

  // Direct session -> Harbor or Verifiers export (build verified-ready bundle in temp dir, then convert)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evalkit-session-export-"));
  const tmpBundleDir = path.join(tmpRoot, id);
  try {
    const built = buildBundleFromSession({
      session,
      repoRoot: resolvedRepoRoot,
      baseCommit,
      fixRef,
      outDir: tmpBundleDir,
      idOverride: id,
      category: options.category,
      extractTests: options.extractTests,
      force: true,
      quiet: options.json,
    });

    const outDir = path.resolve(
      options.out || path.join(process.cwd(), "rl-envs", `${built.id}-${options.format}`)
    );

    if (options.format === "harbor") {
      const res = exportToHarbor(tmpBundleDir, outDir, options.force);
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              ...res,
              session: {
                source: session.source,
                sessionId: session.sessionId,
                models: session.models,
              },
              git: { baseCommit, fixRef, extractedTestFiles: built.extractedTestFiles },
            },
            null,
            2
          )
        );
        return 0;
      }
      printPass(`Harbor RL environment exported to: ${res.outDir}`);
      printInfo(`Run with Harbor: ${c.bold(`harbor run --task "${res.outDir}" --agent <agent>`)}`);
      console.log("");
      return 0;
    }

    const res = exportToVerifiers(tmpBundleDir, outDir, options.force);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ...res,
            session: {
              source: session.source,
              sessionId: session.sessionId,
              models: session.models,
            },
            git: { baseCommit, fixRef, extractedTestFiles: built.extractedTestFiles },
          },
          null,
          2
        )
      );
      return 0;
    }
    printPass(`Prime Intellect verifiers RL environment exported to: ${res.outDir}`);
    printInfo(
      `Self-check oracle locally: ${c.bold(`python3 "${path.join(res.outDir, `${res.packageName}.py`)}" --check-oracle`)}`
    );
    console.log("");
    return 0;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
