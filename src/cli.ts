#!/usr/bin/env node
import { parseArgs } from "node:util";
import type { TaskCategory } from "./types.js";
import type { SessionSource } from "./sessions/types.js";
import { runSessions } from "./commands/sessions.js";
import { runExport, type ExportFormat } from "./commands/export.js";
import { runMine } from "./commands/mine.js";
import { runInit } from "./commands/init.js";
import { runAudit } from "./commands/audit.js";
import { runVerify } from "./commands/verify.js";
import { runBench } from "./commands/bench.js";
import { runEstimate } from "./commands/estimate.js";
import { runPack } from "./commands/pack.js";
import { runLeaderboard } from "./commands/leaderboard.js";
import { runPublish } from "./commands/publish.js";
import { runBounties } from "./commands/bounties.js";
import { runSubmit } from "./commands/submit.js";
import { runInstallSkill } from "./commands/install-skill.js";
import { c, printFail } from "./utils/format.js";

const VERSION = "0.8.0";

function printHelp(all = false): void {
  console.log(`
${c.bold("evalkit")} ${c.dim(`v${VERSION}`)} — Export your coding agent sessions as verifiable RL environments.

${c.bold("QUICKSTART (1 COMMAND)")}
  evalkit                                          Export, audit, and verify your latest session
  evalkit --format harbor                          Export directly as a Harbor / Terminal-Bench task
  evalkit --format verifiers                       Export directly as a Prime Intellect verifiers pkg
  evalkit ./evals --format harbor                  Package a folder of tasks into a multi-task RL dataset

${c.bold("COMMANDS")}
  ${c.cyan("evalkit")}        Export + audit + verify your latest coding session (default)
  ${c.cyan("sessions")}       List recent Claude Code, Codex, and Antigravity sessions
  ${c.cyan("bench")}          Replay rival models (claude, codex, gemini) on an exported environment
`);

  if (all) {
    console.log(`${c.bold("ALL COMMANDS")}
  ${c.cyan("export")}         Export a session, bundle, or folder (--format evalkit|harbor|verifiers)
  ${c.cyan("audit")}          Scan an environment for secrets, PII, git-history leaks, and prompt leaks
  ${c.cyan("verify")}         Run deterministic base-fail + 3x gold-pass verification
  ${c.cyan("install-skill")}  Install the universal Agent Skill (Claude Code, Codex, Antigravity, Cursor)
  ${c.cyan("mine")}           Scan git history to rank high-signal bugfix commits
  ${c.cyan("init")}           Snapshot a git commit range directly into an evalkit bundle
  ${c.cyan("pack")}           Generate blind scorecard (card.json) + checksummed .tar.gz archive
  ${c.cyan("estimate")}       Compute Signal Score (0–100) and difficulty tier
  ${c.cyan("publish")}        Publish a strict blind scorecard (zero code/prompts)
  ${c.cyan("leaderboard")}    Generate a static HTML/JSON catalog from local bundles
  ${c.cyan("bounties")}       List open environment challenges & bounties
  ${c.cyan("submit")}         Submit a blind scorecard or archive to a vault endpoint
`);
  } else {
    console.log(`Run ${c.dim("evalkit --help-all")} for all advanced subcommands.`);
  }
}

const KNOWN_SUBCOMMANDS = new Set([
  "sessions",
  "export",
  "mine",
  "init",
  "audit",
  "verify",
  "bench",
  "estimate",
  "value",
  "pack",
  "leaderboard",
  "publish",
  "share",
  "bounties",
  "submit",
  "install-skill",
]);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0];

  if (first === "-h" || first === "--help") {
    printHelp(false);
    process.exitCode = 0;
    return;
  }
  if (first === "--help-all") {
    printHelp(true);
    process.exitCode = 0;
    return;
  }
  if (first === "-v" || first === "--version") {
    console.log(VERSION);
    process.exitCode = 0;
    return;
  }

  // Zero-arg `evalkit` or `evalkit [flags|path]` defaults directly to 1-command export (+ auto audit & verify)
  const isImplicitExport = !first || !KNOWN_SUBCOMMANDS.has(first);
  const cmd = isImplicitExport ? "export" : first;
  const subArgs = isImplicitExport ? argv : argv.slice(1);

  try {
    let exitCode = 0;

    switch (cmd) {
      case "sessions": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            repo: { type: "string", short: "r" },
            source: { type: "string", short: "s", default: "all" },
            limit: { type: "string", default: "12" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit sessions [repo-path] [--source all|claude|codex|antigravity] [--limit 12] [--json]"
          );
          process.exitCode = 0;
          return;
        }
        const validSources: Array<SessionSource | "all"> = [
          "all",
          "claude",
          "codex",
          "antigravity",
          "generic",
        ];
        const source = validSources.includes(values.source as SessionSource | "all")
          ? (values.source as SessionSource | "all")
          : "all";
        exitCode = runSessions({
          repo: values.repo ?? positionals[0],
          source,
          limit: Number.parseInt(values.limit, 10) || 12,
          json: values.json,
        });
        break;
      }

      case "export": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            session: { type: "string" },
            source: { type: "string", short: "s", default: "all" },
            repo: { type: "string", short: "r" },
            from: { type: "string" },
            to: { type: "string" },
            out: { type: "string", short: "o" },
            id: { type: "string" },
            name: { type: "string" },
            category: { type: "string", default: "bugfix" },
            format: { type: "string", default: "evalkit" },
            "no-extract-tests": { type: "boolean", default: false },
            "verified-only": { type: "boolean", default: false },
            "strict-audit": { type: "boolean", default: false },
            "require-ip": { type: "boolean", default: false },
            "max-pass-rate": { type: "string" },
            verify: { type: "boolean", default: false },
            "no-verify": { type: "boolean", default: false },
            mode: { type: "string", default: "auto" },
            force: { type: "boolean", short: "f", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit export [session-file|bundle-dir|bundles-dir] [--session <id-prefix>] [--source all|claude|codex|antigravity] [--repo <path>] [--from <ref>] [--to <ref|working-tree>] [--format evalkit|harbor|verifiers] [--out <dir>] [--id <slug>] [--name <dataset-name>] [--category bugfix|feature|refactor|migration|perf] [--verified-only] [--strict-audit] [--require-ip] [--max-pass-rate <0..1>] [--no-extract-tests] [--force] [--json]"
          );
          process.exitCode = 0;
          return;
        }
        const validCategories: TaskCategory[] = [
          "bugfix",
          "feature",
          "refactor",
          "migration",
          "perf",
        ];
        const category = validCategories.includes(values.category as TaskCategory)
          ? (values.category as TaskCategory)
          : "bugfix";
        const validSources: Array<SessionSource | "all"> = [
          "all",
          "claude",
          "codex",
          "antigravity",
          "generic",
        ];
        const source = validSources.includes(values.source as SessionSource | "all")
          ? (values.source as SessionSource | "all")
          : "all";
        const validFormats: ExportFormat[] = ["evalkit", "harbor", "verifiers"];
        if (!validFormats.includes(values.format as ExportFormat)) {
          throw new Error(
            `Unsupported --format "${values.format}". Choose one of: evalkit, harbor, verifiers.`
          );
        }

        const maxPassRate =
          values["max-pass-rate"] !== undefined
            ? Number.parseFloat(values["max-pass-rate"])
            : undefined;
        if (
          maxPassRate !== undefined &&
          (Number.isNaN(maxPassRate) || maxPassRate < 0 || maxPassRate > 1)
        ) {
          throw new Error('--max-pass-rate must be a number between 0 and 1 (e.g., 0.6).');
        }

        exitCode = runExport({
          target: positionals[0],
          sessionPrefix: values.session,
          source,
          repo: values.repo,
          from: values.from,
          to: values.to,
          out: values.out,
          id: values.id,
          name: values.name,
          category,
          format: values.format as ExportFormat,
          extractTests: !values["no-extract-tests"],
          verifiedOnly: values["verified-only"],
          strictAudit: values["strict-audit"],
          requireIp: values["require-ip"],
          maxPassRate,
          autoCheck: (isImplicitExport || values.verify) && !values["no-verify"],
          verifyMode:
            values.mode === "docker" || values.mode === "local" ? values.mode : "auto",
          force: values.force || isImplicitExport,
          json: values.json,
        });
        break;
      }

      case "mine": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            repo: { type: "string", short: "r" },
            limit: { type: "string", default: "100" },
            top: { type: "string", default: "8" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit mine [repo-path] [--repo <path>] [--limit 100] [--top 8] [--json]"
          );
          process.exitCode = 0;
          return;
        }
        exitCode = runMine({
          repo: values.repo ?? positionals[0] ?? ".",
          limit: Number.parseInt(values.limit, 10) || 100,
          top: Number.parseInt(values.top, 10) || 8,
          json: values.json,
        });
        break;
      }

      case "init": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            repo: { type: "string", short: "r" },
            from: { type: "string", default: "HEAD~1" },
            to: { type: "string", default: "HEAD" },
            out: { type: "string", short: "o" },
            id: { type: "string" },
            category: { type: "string", default: "bugfix" },
            "no-extract-tests": { type: "boolean", default: false },
            force: { type: "boolean", short: "f", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit init [repo-path] [--from HEAD~1] [--to HEAD] [--out <dir>] [--id <slug>] [--category bugfix|feature|refactor|migration|perf] [--no-extract-tests] [--force]"
          );
          process.exitCode = 0;
          return;
        }
        const validCategories: TaskCategory[] = [
          "bugfix",
          "feature",
          "refactor",
          "migration",
          "perf",
        ];
        const category = validCategories.includes(values.category as TaskCategory)
          ? (values.category as TaskCategory)
          : "bugfix";

        exitCode = runInit({
          repo: values.repo ?? positionals[0] ?? ".",
          from: values.from,
          to: values.to,
          out: values.out,
          id: values.id,
          category,
          extractTests: !values["no-extract-tests"],
          force: values.force,
        });
        break;
      }

      case "audit": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            json: { type: "boolean", default: false },
            strict: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log("Usage: evalkit audit <bundle-dir> [--strict] [--json]");
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        exitCode = runAudit({
          bundleDir: positionals[0],
          json: values.json,
          strict: values.strict,
        });
        break;
      }

      case "verify": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            mode: { type: "string", default: "auto" },
            runs: { type: "string" },
            timeout: { type: "string" },
            "keep-image": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log(
            "Usage: evalkit verify <bundle-dir> [--mode auto|docker|local] [--runs 3] [--timeout 180] [--keep-image] [--json]"
          );
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        const mode =
          values.mode === "docker" || values.mode === "local" ? values.mode : "auto";
        exitCode = runVerify({
          bundleDir: positionals[0],
          mode,
          runs: values.runs ? Number.parseInt(values.runs, 10) : undefined,
          timeoutSec: values.timeout ? Number.parseInt(values.timeout, 10) : undefined,
          keepImage: values["keep-image"],
          json: values.json,
        });
        break;
      }

      case "bench": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            agents: { type: "string", short: "a" },
            cmd: { type: "string", multiple: true },
            trials: { type: "string", short: "k", default: "1" },
            "grade-mode": { type: "string", default: "auto" },
            "solve-timeout": { type: "string" },
            "verify-timeout": { type: "string" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log(
            'Usage: evalkit bench <bundle-dir> [--agents claude,codex,gemini,opencode,oracle,noop] [--cmd "label=command"]... [--trials 3] [--grade-mode auto|docker|local] [--solve-timeout 600] [--verify-timeout 180] [--json]'
          );
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        const agents = values.agents
          ? values.agents
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const gradeMode =
          values["grade-mode"] === "docker" || values["grade-mode"] === "local"
            ? values["grade-mode"]
            : "auto";
        exitCode = runBench({
          bundleDir: positionals[0],
          agents,
          customCmds: values.cmd ?? [],
          trials: Number.parseInt(values.trials, 10) || 1,
          gradeMode,
          solveTimeoutSec: values["solve-timeout"]
            ? Number.parseInt(values["solve-timeout"], 10)
            : undefined,
          verifyTimeoutSec: values["verify-timeout"]
            ? Number.parseInt(values["verify-timeout"], 10)
            : undefined,
          json: values.json,
        });
        break;
      }

      case "estimate":
      case "value": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log("Usage: evalkit estimate <bundle-dir> [--json]");
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        exitCode = runEstimate({
          bundleDir: positionals[0],
          json: values.json,
        });
        break;
      }

      case "pack": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            out: { type: "string", short: "o" },
            "attest-ip": { type: "boolean", default: false },
            license: { type: "string" },
            "skip-verify": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log(
            "Usage: evalkit pack <bundle-dir> [--out <archive.tar.gz>] [--attest-ip] [--license private-vault|mit|apache-2.0] [--skip-verify] [--json]"
          );
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        const license =
          values.license === "private-vault" ||
          values.license === "mit" ||
          values.license === "apache-2.0"
            ? values.license
            : undefined;
        exitCode = runPack({
          bundleDir: positionals[0],
          out: values.out,
          attestIp: values["attest-ip"],
          license,
          skipVerify: values["skip-verify"],
          json: values.json,
        });
        break;
      }

      case "leaderboard": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            out: { type: "string", short: "o", default: "./docs" },
            title: { type: "string", default: "evalkit: Export Sessions as RL Environments" },
            "repo-url": { type: "string", default: "https://github.com/abhilashi/evalkit" },
            "default-agent": { type: "string" },
            "default-author": { type: "string" },
            bounties: { type: "string" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            'Usage: evalkit leaderboard [evals-dir] [--out ./docs] [--title "..."] [--repo-url "..."] [--default-agent alias] [--bounties ./bounties.json] [--json]'
          );
          process.exitCode = 0;
          return;
        }
        exitCode = runLeaderboard({
          dir: positionals[0] ?? "./examples",
          outDir: values.out,
          title: values.title,
          repoUrl: values["repo-url"],
          defaultAgentAlias: values["default-agent"] ?? values["default-author"],
          bountiesFile: values.bounties,
          json: values.json,
        });
        break;
      }

      case "publish":
      case "share": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            agent: { type: "string" },
            rig: { type: "string" },
            operator: { type: "string" },
            board: { type: "boolean", default: false },
            "board-repo": { type: "string", default: "abhilashi/evalkit" },
            gist: { type: "boolean", default: false },
            out: { type: "string", short: "o" },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log(
            'Usage: evalkit publish <bundle-dir> [--agent <alias>] [--rig "claude-code · opus"] [--operator <github>] [--board] [--board-repo owner/repo] [--gist] [--out trace.json|md] [--dry-run] [--json]'
          );
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        exitCode = runPublish({
          bundleDir: positionals[0],
          agentAlias: values.agent,
          agentRig: values.rig,
          operator: values.operator,
          board: values.board,
          boardRepo: values["board-repo"],
          gist: values.gist,
          outFile: values.out,
          dryRun: values["dry-run"],
          json: values.json,
        });
        break;
      }

      case "bounties": {
        const { values } = parseArgs({
          args: subArgs,
          allowPositionals: false,
          options: {
            source: { type: "string", short: "s" },
            stack: { type: "string" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit bounties [--source ./bounties.json|<url>] [--stack nextjs] [--json]"
          );
          process.exitCode = 0;
          return;
        }
        exitCode = await runBounties({
          source: values.source,
          stack: values.stack,
          json: values.json,
        });
        break;
      }

      case "submit": {
        const { values, positionals } = parseArgs({
          args: subArgs,
          allowPositionals: true,
          options: {
            endpoint: { type: "string", short: "e" },
            "api-key": { type: "string" },
            "github-issue": { type: "boolean", default: false },
            "github-repo": { type: "string", default: "abhilashi/evalkit" },
            "full-bundle": { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help || !positionals[0]) {
          console.log(
            "Usage: evalkit submit <bundle-dir> [--endpoint <url>] [--github-issue] [--github-repo owner/repo] [--full-bundle] [--dry-run] [--json]"
          );
          process.exitCode = values.help ? 0 : 1;
          return;
        }
        exitCode = await runSubmit({
          bundleDir: positionals[0],
          endpoint: values.endpoint,
          apiKey: values["api-key"],
          githubIssue: values["github-issue"],
          githubRepo: values["github-repo"],
          fullBundle: values["full-bundle"],
          dryRun: values["dry-run"],
          json: values.json,
        });
        break;
      }

      case "install-skill": {
        const { values } = parseArgs({
          args: subArgs,
          allowPositionals: false,
          options: {
            target: { type: "string", short: "t", default: "auto" },
            project: { type: "boolean", short: "p", default: false },
            help: { type: "boolean", short: "h", default: false },
          },
        });
        if (values.help) {
          console.log(
            "Usage: evalkit install-skill [--target auto|antigravity|claude|cursor|codex|all|<path>] [--project]"
          );
          process.exitCode = 0;
          return;
        }
        exitCode = runInstallSkill({
          target: values.target,
          project: values.project,
        });
        break;
      }

      default: {
        printFail(`Unknown command: ${cmd}`);
        printHelp();
        exitCode = 1;
      }
    }

    process.exitCode = exitCode;
  } catch (err) {
    printFail((err as Error).message || String(err));
    process.exitCode = 1;
  }
}

void main();
