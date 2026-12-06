import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { BenchReport, EvalConfig, VerifyReport } from "../types.js";
import { auditBundle } from "../commands/audit.js";
import { computeBundleSha256, slugify } from "../utils/git.js";
import { exportToHarbor } from "./harbor.js";

export type DifficultyBucket =
  | "unbenchmarked"
  | "frontier-hard"
  | "rl-sweet-spot"
  | "moderate"
  | "saturated";

export interface DatasetTaskManifestEntry {
  id: string;
  title: string;
  category: string;
  stack: string[];
  bundle_sha256: string;
  audit_passed: boolean;
  audit_strict_passed: boolean;
  verified: boolean;
  sandbox: string;
  network_isolated: boolean;
  gold_pass_rate: string;
  ip_attested: boolean;
  license: string;
  captured_from_session: boolean;
  frontier_agents_tested: number;
  frontier_pass_rate: number | null;
  difficulty_bucket: DifficultyBucket;
  complexity: {
    files_changed: number;
    insertions: number;
    deletions: number;
  };
}

export interface DatasetManifest {
  spec_version: string;
  name: string;
  format: "harbor" | "verifiers";
  generated_at: string;
  summary: {
    total_tasks: number;
    skipped_tasks: number;
    audit_strict_passed: number;
    verified_tasks: number;
    docker_offline_verified: number;
    ip_attested_tasks: number;
    session_captured_tasks: number;
    stacks: Record<string, number>;
    categories: Record<string, number>;
    difficulty_distribution: Record<DifficultyBucket, number>;
  };
  tasks: DatasetTaskManifestEntry[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface DatasetExportOptions {
  sourceDir: string;
  outDir: string;
  format: "harbor" | "verifiers";
  name?: string;
  verifiedOnly?: boolean;
  strictAudit?: boolean;
  requireIp?: boolean;
  maxPassRate?: number;
  force?: boolean;
}

export interface DatasetExportResult {
  format: "harbor" | "verifiers";
  mode: "dataset";
  name: string;
  packageName?: string;
  outDir: string;
  manifestPath: string;
  manifest: DatasetManifest;
}

function escapeTomlString(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function toPythonPackageName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "evalkit_dataset";
  return /^[0-9]/.test(cleaned) ? `env_${cleaned}` : cleaned;
}

function escapePyString(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function classifyDifficulty(frontierPassRate: number | null): DifficultyBucket {
  if (frontierPassRate === null) return "unbenchmarked";
  if (frontierPassRate === 0) return "frontier-hard";
  if (frontierPassRate <= 0.6) return "rl-sweet-spot";
  if (frontierPassRate < 0.8) return "moderate";
  return "saturated";
}

export function findChildBundleDirs(rootDir: string): string[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(absRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const candidate = path.join(absRoot, entry.name);
    if (fs.existsSync(path.join(candidate, "eval.yaml"))) {
      results.push(candidate);
    }
  }
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

function inspectBundleForManifest(bundleDir: string): {
  config: EvalConfig;
  entry: DatasetTaskManifestEntry;
} {
  const config = YAML.parse(
    fs.readFileSync(path.join(bundleDir, "eval.yaml"), "utf8")
  ) as EvalConfig;
  const sha = computeBundleSha256(bundleDir);
  const audit = auditBundle(bundleDir);

  let verifyReport: VerifyReport | null = null;
  const verifyPath = path.join(bundleDir, "private", "verify-report.json");
  if (fs.existsSync(verifyPath)) {
    try {
      verifyReport = JSON.parse(fs.readFileSync(verifyPath, "utf8")) as VerifyReport;
    } catch {
      verifyReport = null;
    }
  }
  const verifyValid =
    verifyReport !== null &&
    verifyReport.passed &&
    verifyReport.bundle_sha256 === sha;

  let frontierAgentsTested = 0;
  let frontierPassRate: number | null = null;
  const benchPath = path.join(bundleDir, "private", "bench-report.json");
  if (fs.existsSync(benchPath)) {
    try {
      const bench = JSON.parse(fs.readFileSync(benchPath, "utf8")) as BenchReport;
      if (bench.bundle_sha256 === sha) {
        const frontier = (bench.agents ?? []).filter(
          (a) => a.agent !== "noop" && a.agent !== "oracle" && a.trials > 0
        );
        frontierAgentsTested = frontier.length;
        const totalTrials = frontier.reduce((sum, a) => sum + a.trials, 0);
        const totalPassed = frontier.reduce((sum, a) => sum + a.passed, 0);
        if (totalTrials > 0) {
          frontierPassRate = Number((totalPassed / totalTrials).toFixed(3));
        }
      }
    } catch {
      // ignore malformed bench report
    }
  }

  const entry: DatasetTaskManifestEntry = {
    id: config.id,
    title: config.title || config.id,
    category: config.category || "bugfix",
    stack: config.stack ?? [],
    bundle_sha256: sha,
    audit_passed: audit.passed,
    audit_strict_passed: audit.passed && audit.warningCount === 0,
    verified: verifyValid,
    sandbox: verifyValid && verifyReport ? verifyReport.sandbox : "unverified",
    network_isolated: verifyValid && verifyReport ? verifyReport.network_isolated : false,
    gold_pass_rate:
      verifyValid && verifyReport
        ? `${verifyReport.gold_checks.runs_passed}/${verifyReport.gold_checks.runs_requested}`
        : "0/0",
    ip_attested: Boolean(config.ownership?.author_attestation),
    license: config.ownership?.license ?? "private-vault",
    captured_from_session: Boolean(config.session?.captured_from_session),
    frontier_agents_tested: frontierAgentsTested,
    frontier_pass_rate: frontierPassRate,
    difficulty_bucket: classifyDifficulty(frontierPassRate),
    complexity: {
      files_changed: config.source?.files_changed ?? 0,
      insertions: config.source?.insertions ?? 0,
      deletions: config.source?.deletions ?? 0,
    },
  };

  return { config, entry };
}

function buildManifest(
  name: string,
  format: "harbor" | "verifiers",
  included: DatasetTaskManifestEntry[],
  skipped: Array<{ id: string; reason: string }>
): DatasetManifest {
  const stacks: Record<string, number> = {};
  const categories: Record<string, number> = {};
  const difficulty: Record<DifficultyBucket, number> = {
    unbenchmarked: 0,
    "frontier-hard": 0,
    "rl-sweet-spot": 0,
    moderate: 0,
    saturated: 0,
  };

  for (const t of included) {
    for (const s of t.stack) {
      stacks[s] = (stacks[s] ?? 0) + 1;
    }
    categories[t.category] = (categories[t.category] ?? 0) + 1;
    difficulty[t.difficulty_bucket] += 1;
  }

  return {
    spec_version: "0.1",
    name,
    format,
    generated_at: new Date().toISOString(),
    summary: {
      total_tasks: included.length,
      skipped_tasks: skipped.length,
      audit_strict_passed: included.filter((t) => t.audit_strict_passed).length,
      verified_tasks: included.filter((t) => t.verified).length,
      docker_offline_verified: included.filter((t) => t.verified && t.network_isolated).length,
      ip_attested_tasks: included.filter((t) => t.ip_attested).length,
      session_captured_tasks: included.filter((t) => t.captured_from_session).length,
      stacks,
      categories,
      difficulty_distribution: difficulty,
    },
    tasks: included,
    skipped,
  };
}

function renderDatasetToml(manifest: DatasetManifest): string {
  const topStacks = Object.entries(manifest.summary.stacks)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k]) => `"${escapeTomlString(k)}"`)
    .join(", ");

  return `schema_version = "1.4"

[dataset]
name = "${escapeTomlString(manifest.name)}"
description = "Verifiable offline coding RL environment dataset exported by evalkit."
task_count = ${manifest.summary.total_tasks}
verified_count = ${manifest.summary.verified_tasks}
docker_offline_count = ${manifest.summary.docker_offline_verified}
ip_attested_count = ${manifest.summary.ip_attested_tasks}
tags = [${topStacks}]
source = "evalkit"
`;
}

function renderDatasetVerifiersPyproject(pkgName: string, manifest: DatasetManifest): string {
  const distName = pkgName.replace(/_/g, "-");
  const desc = escapePyString(
    `Multi-task verifiable coding RL environment suite (${manifest.summary.total_tasks} tasks) exported by evalkit.`
  );
  return `[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "${distName}"
version = "0.1.0"
description = "${desc}"
readme = "README.md"
requires-python = ">=3.10"
keywords = ["rl", "verifiers", "evalkit", "coding-agents"]
dependencies = [
    "verifiers>=0.1.0",
    "datasets>=2.18.0",
]

[tool.hatch.build.targets.wheel]
include = ["${pkgName}.py", "manifest.json", "tasks/**"]
`;
}

function renderDatasetVerifiersReadme(pkgName: string, manifest: DatasetManifest): string {
  const rows = manifest.tasks
    .map(
      (t) =>
        `| \`${t.id}\` | \`${t.stack.slice(0, 4).join(", ")}\` | ${t.verified ? `${t.gold_pass_rate} (${t.sandbox})` : "unverified"} | \`${t.difficulty_bucket}\` |`
    )
    .join("\n");

  return `# ${manifest.name} (Multi-Task Verifiers RL Suite)

Exported by [evalkit](https://github.com/abhilashi/evalkit) as a single installable Prime Intellect \`verifiers\` RL environment package containing **${manifest.summary.total_tasks} task(s)**.

## Calibration & QA Summary
- **Tasks:** ${manifest.summary.total_tasks}
- **Strict audit passed:** ${manifest.summary.audit_strict_passed}/${manifest.summary.total_tasks}
- **Verified (base fails + gold passes):** ${manifest.summary.verified_tasks}/${manifest.summary.total_tasks} (Docker \`--network=none\`: ${manifest.summary.docker_offline_verified})
- **IP attested:** ${manifest.summary.ip_attested_tasks}/${manifest.summary.total_tasks}
- **Difficulty buckets:** \`rl-sweet-spot\`: ${manifest.summary.difficulty_distribution["rl-sweet-spot"]}, \`frontier-hard\`: ${manifest.summary.difficulty_distribution["frontier-hard"]}, \`moderate\`: ${manifest.summary.difficulty_distribution.moderate}, \`saturated\`: ${manifest.summary.difficulty_distribution.saturated}, \`unbenchmarked\`: ${manifest.summary.difficulty_distribution.unbenchmarked}

## Included Tasks

| Task ID | Stack | Verification | Difficulty |
| :--- | :--- | :--- | :--- |
${rows}

## Quickstart

\`\`\`bash
# Self-check every task locally (proves base=0.0 and oracle=1.0 across all tasks):
python3 ${pkgName}.py --check-oracle

# Install and evaluate/train with Prime Intellect verifiers:
pip install -e .
vf-eval ${pkgName}
\`\`\`
`;
}

function renderDatasetVerifiersModule(pkgName: string, manifest: DatasetManifest): string {
  return `"""Multi-task verifiable coding RL environment suite exported by evalkit.

Dataset: ${escapePyString(manifest.name)}
Tasks:   ${manifest.summary.total_tasks}
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

ENV_ROOT = Path(__file__).resolve().parent
TASKS_DIR = ENV_ROOT / "tasks"
ORACLE_DIR = ENV_ROOT / "oracle"
MANIFEST_PATH = ENV_ROOT / "manifest.json"
DEFAULT_VERIFY_TIMEOUT_SEC = 180

_DIFF_FENCE_RE = re.compile(r"\`\`\`(?:diff|patch)?\\s*\\n([\\s\\S]*?)\\n\`\`\`", re.IGNORECASE)


def load_manifest() -> dict[str, Any]:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def extract_unified_diff(completion_text: str) -> str:
    if not completion_text:
        return ""
    for match in _DIFF_FENCE_RE.finditer(completion_text):
        body = match.group(1).strip()
        if "diff --git " in body or ("--- " in body and "+++ " in body):
            return body + "\\n"
    if "diff --git " in completion_text or ("--- " in completion_text and "+++ " in completion_text):
        return completion_text.strip() + "\\n"
    return ""


def _ensure_git_repo(repo_dir: Path) -> None:
    if (repo_dir / ".git").exists():
        return
    subprocess.run(["git", "init", "-q"], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.email", "evalkit@local"], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.name", "evalkit"], cwd=repo_dir, check=True)
    subprocess.run(["git", "add", "-A"], cwd=repo_dir, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "snapshot"], cwd=repo_dir, check=True)


def grade_base_local(task_id: str, timeout_sec: int = DEFAULT_VERIFY_TIMEOUT_SEC) -> float:
    task_dir = TASKS_DIR / task_id
    repo_dir = task_dir / "environment" / "repo"
    grading_dir = task_dir / "grading"
    with tempfile.TemporaryDirectory(prefix=f"evalkit-vf-base-{task_id}-") as tmp:
        work_dir = Path(tmp) / "workspace"
        shutil.copytree(repo_dir, work_dir)
        env = os.environ.copy()
        env.pop("NODE_TEST_CONTEXT", None)
        env["WORKSPACE_DIR"] = str(work_dir)
        env["GRADING_DIR"] = str(grading_dir)
        try:
            res = subprocess.run(
                ["bash", str(grading_dir / "verify.sh")],
                cwd=work_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return 0.0
        return 1.0 if res.returncode == 0 else 0.0


def grade_patch_local(
    task_id: str,
    patch_text: str,
    timeout_sec: int = DEFAULT_VERIFY_TIMEOUT_SEC,
) -> float:
    if not patch_text.strip():
        return 0.0
    task_dir = TASKS_DIR / task_id
    repo_dir = task_dir / "environment" / "repo"
    grading_dir = task_dir / "grading"
    with tempfile.TemporaryDirectory(prefix=f"evalkit-vf-{task_id}-") as tmp:
        work_dir = Path(tmp) / "workspace"
        shutil.copytree(repo_dir, work_dir)
        _ensure_git_repo(work_dir)

        patch_file = Path(tmp) / "candidate.patch"
        patch_file.write_text(patch_text, encoding="utf-8")
        apply_res = subprocess.run(
            ["git", "apply", "--whitespace=nowarn", str(patch_file)],
            cwd=work_dir,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if apply_res.returncode != 0:
            return 0.0

        env = os.environ.copy()
        env.pop("NODE_TEST_CONTEXT", None)
        env["WORKSPACE_DIR"] = str(work_dir)
        env["GRADING_DIR"] = str(grading_dir)
        try:
            verify_res = subprocess.run(
                ["bash", str(grading_dir / "verify.sh")],
                cwd=work_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return 0.0
        return 1.0 if verify_res.returncode == 0 else 0.0


def grade_patch_docker(
    task_id: str,
    patch_text: str,
    timeout_sec: int = DEFAULT_VERIFY_TIMEOUT_SEC,
) -> float:
    if not patch_text.strip():
        return 0.0
    task_dir = TASKS_DIR / task_id
    env_dir = task_dir / "environment"
    grading_dir = task_dir / "grading"
    image_tag = f"evalkit-vf-{task_id}:latest"

    build_res = subprocess.run(
        ["docker", "build", "-q", "-t", image_tag, str(env_dir)],
        capture_output=True,
        text=True,
        timeout=max(timeout_sec * 3, 600),
    )
    if build_res.returncode != 0:
        raise RuntimeError(f"Docker build failed for {task_id}: {build_res.stderr}")

    with tempfile.TemporaryDirectory(prefix=f"evalkit-vf-docker-{task_id}-") as tmp:
        patch_file = Path(tmp) / "candidate.patch"
        patch_file.write_text(patch_text, encoding="utf-8")
        try:
            run_res = subprocess.run(
                [
                    "docker",
                    "run",
                    "--rm",
                    "--network=none",
                    "-v",
                    f"{grading_dir}:/grading:ro",
                    "-v",
                    f"{patch_file}:/tmp/candidate.patch:ro",
                    "-e",
                    "WORKSPACE_DIR=/workspace",
                    "-e",
                    "GRADING_DIR=/grading",
                    image_tag,
                    "bash",
                    "-c",
                    "cd /workspace && git apply --whitespace=nowarn /tmp/candidate.patch && bash /grading/verify.sh",
                ],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return 0.0
        return 1.0 if run_res.returncode == 0 else 0.0


def verify_completion(
    completion: Any,
    info: dict[str, Any] | None = None,
    sandbox: str = "docker",
    **_: Any,
) -> float:
    task_id = (info or {}).get("task_id")
    if not task_id:
        return 0.0

    if isinstance(completion, list) and completion:
        last = completion[-1]
        text = last.get("content", "") if isinstance(last, dict) else str(last)
    else:
        text = str(completion or "")

    patch_text = extract_unified_diff(text)
    if not patch_text:
        return 0.0
    if sandbox == "local":
        return grade_patch_local(task_id, patch_text)
    return grade_patch_docker(task_id, patch_text)


def load_environment(sandbox: str = "docker", **kwargs: Any) -> Any:
    """Entrypoint discovered by Prime Intellect \`verifiers\` (\`vf-eval\`)."""
    import verifiers as vf
    from datasets import Dataset

    manifest = load_manifest()
    rows = []
    for task in manifest["tasks"]:
        tid = task["id"]
        prompt_text = (TASKS_DIR / tid / "prompt.md").read_text(encoding="utf-8")
        rows.append(
            {
                "question": prompt_text,
                "answer": "",
                "info": {
                    "task_id": tid,
                    "stack": task.get("stack", []),
                    "category": task.get("category", "bugfix"),
                    "difficulty_bucket": task.get("difficulty_bucket", "unbenchmarked"),
                },
            }
        )

    dataset = Dataset.from_list(rows)

    def reward_fn(completion: Any, info: dict[str, Any] | None = None, **reward_kwargs: Any) -> float:
        return verify_completion(completion, info=info, sandbox=sandbox, **reward_kwargs)

    rubric = vf.Rubric(funcs=[reward_fn], weights=[1.0])
    return vf.SingleTurnEnv(
        dataset=dataset,
        system_prompt=(
            "You are a software engineer. Return a valid unified git diff inside a "
            "\`\`\`diff code block that resolves the task cleanly without external network access."
        ),
        rubric=rubric,
        **kwargs,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Self-check all tasks in this exported verifiers dataset.")
    parser.add_argument("--check-oracle", action="store_true", help="Verify base=0.0 and oracle=1.0 for every task")
    parser.add_argument("--sandbox", choices=["local", "docker"], default="local")
    args = parser.parse_args()

    if args.check_oracle:
        manifest = load_manifest()
        passed = 0
        total = len(manifest["tasks"])
        for task in manifest["tasks"]:
            tid = task["id"]
            base_score = grade_base_local(tid) if args.sandbox == "local" else 0.0
            oracle_patch = (ORACLE_DIR / f"{tid}.patch").read_text(encoding="utf-8")
            oracle_score = (
                grade_patch_local(tid, oracle_patch)
                if args.sandbox == "local"
                else grade_patch_docker(tid, oracle_patch)
            )
            ok = base_score == 0.0 and oracle_score == 1.0
            if ok:
                passed += 1
            print(f"task={tid} base_reward={base_score} oracle_reward={oracle_score} ok={ok}")
        print(f"summary={passed}/{total}")
        raise SystemExit(0 if passed == total and total > 0 else 1)
`;
}

/**
 * Exports a directory of multiple evalkit bundles into a single lab-ready
 * Harbor dataset (runnable via `harbor run --path <outDir>`) or a single
 * installable multi-task Prime Intellect `verifiers` Python package, complete
 * with a QA + difficulty calibration `manifest.json`.
 */
export function exportDataset(options: DatasetExportOptions): DatasetExportResult {
  const absSource = path.resolve(options.sourceDir);
  const absOut = path.resolve(options.outDir);
  const bundleDirs = findChildBundleDirs(absSource);

  if (bundleDirs.length === 0) {
    throw new Error(`No evalkit bundles (containing eval.yaml) found inside ${absSource}`);
  }

  const datasetName = slugify(options.name || path.basename(absSource) || "evalkit-dataset");

  const includedPairs: Array<{ bundleDir: string; config: EvalConfig; entry: DatasetTaskManifestEntry }> = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const bDir of bundleDirs) {
    const { config, entry } = inspectBundleForManifest(bDir);

    if (options.strictAudit && !entry.audit_strict_passed) {
      skipped.push({ id: entry.id, reason: "failed strict audit" });
      continue;
    }
    if (options.verifiedOnly && !entry.verified) {
      skipped.push({ id: entry.id, reason: "missing fresh passing verify-report.json" });
      continue;
    }
    if (options.requireIp && !entry.ip_attested) {
      skipped.push({ id: entry.id, reason: "missing IP ownership attestation" });
      continue;
    }
    if (
      typeof options.maxPassRate === "number" &&
      !Number.isNaN(options.maxPassRate) &&
      entry.frontier_pass_rate !== null &&
      entry.frontier_pass_rate > options.maxPassRate
    ) {
      skipped.push({
        id: entry.id,
        reason: `frontier pass rate ${(entry.frontier_pass_rate * 100).toFixed(0)}% exceeds --max-pass-rate ${(options.maxPassRate * 100).toFixed(0)}%`,
      });
      continue;
    }

    includedPairs.push({ bundleDir: bDir, config, entry });
  }

  if (includedPairs.length === 0) {
    const reasons = skipped.map((s) => `${s.id} (${s.reason})`).join("; ");
    throw new Error(`All ${bundleDirs.length} task(s) were filtered out by quality gates: ${reasons}`);
  }

  if (fs.existsSync(absOut)) {
    if (!options.force) {
      throw new Error(`Output directory already exists: ${absOut} (pass --force to overwrite)`);
    }
    fs.rmSync(absOut, { recursive: true, force: true });
  }
  fs.mkdirSync(absOut, { recursive: true });

  const manifest = buildManifest(
    datasetName,
    options.format,
    includedPairs.map((p) => p.entry),
    skipped
  );
  const manifestPath = path.join(absOut, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  if (options.format === "harbor") {
    fs.writeFileSync(path.join(absOut, "dataset.toml"), renderDatasetToml(manifest), "utf8");
    for (const item of includedPairs) {
      exportToHarbor(item.bundleDir, path.join(absOut, item.entry.id), true);
    }
    return {
      format: "harbor",
      mode: "dataset",
      name: datasetName,
      outDir: absOut,
      manifestPath,
      manifest,
    };
  }

  // Multi-task Prime Intellect `verifiers` package
  const pkgName = toPythonPackageName(datasetName);
  const tasksOutDir = path.join(absOut, "tasks");
  const oracleOutDir = path.join(absOut, "oracle");
  fs.mkdirSync(tasksOutDir, { recursive: true });
  fs.mkdirSync(oracleOutDir, { recursive: true });

  for (const item of includedPairs) {
    const taskDest = path.join(tasksOutDir, item.entry.id);
    fs.mkdirSync(taskDest, { recursive: true });
    fs.copyFileSync(path.join(item.bundleDir, "eval.yaml"), path.join(taskDest, "eval.yaml"));
    fs.copyFileSync(path.join(item.bundleDir, "prompt.md"), path.join(taskDest, "prompt.md"));
    fs.cpSync(path.join(item.bundleDir, "environment"), path.join(taskDest, "environment"), {
      recursive: true,
      force: true,
    });
    fs.cpSync(path.join(item.bundleDir, "grading"), path.join(taskDest, "grading"), {
      recursive: true,
      force: true,
    });
    const goldPatch = path.join(item.bundleDir, "private", "gold.patch");
    if (fs.existsSync(goldPatch)) {
      fs.copyFileSync(goldPatch, path.join(oracleOutDir, `${item.entry.id}.patch`));
    }
  }

  fs.writeFileSync(
    path.join(absOut, "pyproject.toml"),
    renderDatasetVerifiersPyproject(pkgName, manifest),
    "utf8"
  );
  fs.writeFileSync(
    path.join(absOut, "README.md"),
    renderDatasetVerifiersReadme(pkgName, manifest),
    "utf8"
  );
  fs.writeFileSync(
    path.join(absOut, `${pkgName}.py`),
    renderDatasetVerifiersModule(pkgName, manifest),
    "utf8"
  );

  return {
    format: "verifiers",
    mode: "dataset",
    name: datasetName,
    packageName: pkgName,
    outDir: absOut,
    manifestPath,
    manifest,
  };
}
