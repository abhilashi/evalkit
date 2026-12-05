import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { EvalConfig } from "../types.js";

export interface VerifiersExportResult {
  format: "verifiers";
  id: string;
  packageName: string;
  outDir: string;
  files: string[];
}

function toPythonPackageName(id: string): string {
  const cleaned = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "evalkit_env";
  return /^[0-9]/.test(cleaned) ? `env_${cleaned}` : cleaned;
}

function escapePyString(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function renderPyprojectToml(pkgName: string, config: EvalConfig): string {
  const distName = pkgName.replace(/_/g, "-");
  const desc = escapePyString(
    `Verifiable coding RL environment exported from evalkit: ${config.title || config.id}`
  );
  const tags = (config.stack ?? []).map((t) => `"${escapePyString(t)}"`).join(", ");

  return `[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "${distName}"
version = "0.1.0"
description = "${desc}"
readme = "README.md"
requires-python = ">=3.10"
keywords = ["rl", "verifiers", "evalkit", ${tags}]
dependencies = [
    "verifiers>=0.1.0",
    "datasets>=2.18.0",
]

[tool.hatch.build.targets.wheel]
include = ["${pkgName}.py", "assets/**"]
`;
}

function renderReadme(pkgName: string, config: EvalConfig): string {
  const stackLine = (config.stack ?? []).join(", ") || "general";
  return `# ${config.id} (Verifiers RL Environment)

Exported by [evalkit](https://github.com/abhilashi/evalkit) as a Prime Intellect \`verifiers\`-compatible coding RL environment.

- **Task ID:** \`${config.id}\`
- **Category:** \`${config.category || "bugfix"}\`
- **Stack:** \`${stackLine}\`
- **Offline verification:** \`${config.grading?.network_access ? "network-enabled" : "--network=none"}\`

## Quickstart

\`\`\`bash
# Sanity-check the deterministic verifier locally against the oracle patch:
python3 ${pkgName}.py --check-oracle

# Evaluate or train with Prime Intellect verifiers:
pip install -e .
vf-eval ${pkgName}
\`\`\`

## Reward Contract

- Extracts the candidate unified diff from the model completion (or applies a patch produced by a multi-turn coding harness).
- Executes \`assets/grading/verify.sh\` inside an isolated sandbox (Docker \`--network=none\` by default, or local temp copy when \`sandbox="local"\`).
- Returns scalar reward \`1.0\` when verification exits \`0\`, and \`0.0\` otherwise.
`;
}

function renderVerifierModule(pkgName: string, config: EvalConfig): string {
  const verifyTimeout = config.timeouts?.verify_sec ?? 180;
  return `"""Verifiable coding RL environment exported by evalkit.

Task ID: ${escapePyString(config.id)}
Title:   ${escapePyString(config.title || config.id)}
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

ENV_ROOT = Path(__file__).resolve().parent
ASSETS_DIR = ENV_ROOT / "assets"
PROMPT_PATH = ASSETS_DIR / "prompt.md"
REPO_DIR = ASSETS_DIR / "environment" / "repo"
ENV_DIR = ASSETS_DIR / "environment"
GRADING_DIR = ASSETS_DIR / "grading"
ORACLE_PATCH_PATH = ENV_ROOT / "oracle" / "gold.patch"

TASK_ID = "${escapePyString(config.id)}"
VERIFY_TIMEOUT_SEC = ${verifyTimeout}

_DIFF_FENCE_RE = re.compile(r"\`\`\`(?:diff|patch)?\\s*\\n([\\s\\S]*?)\\n\`\`\`", re.IGNORECASE)


def extract_unified_diff(completion_text: str) -> str:
    """Extracts a unified git diff from a fenced code block or raw completion."""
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


def grade_base_local(timeout_sec: int = VERIFY_TIMEOUT_SEC) -> float:
    """Runs grading/verify.sh on the unpatched base snapshot (expected reward: 0.0)."""
    with tempfile.TemporaryDirectory(prefix="evalkit-vf-base-") as tmp:
        work_dir = Path(tmp) / "workspace"
        shutil.copytree(REPO_DIR, work_dir)
        env = os.environ.copy()
        env.pop("NODE_TEST_CONTEXT", None)
        env["WORKSPACE_DIR"] = str(work_dir)
        env["GRADING_DIR"] = str(GRADING_DIR)
        try:
            verify_res = subprocess.run(
                ["bash", str(GRADING_DIR / "verify.sh")],
                cwd=work_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
            )
        except subprocess.TimeoutExpired:
            return 0.0
        return 1.0 if verify_res.returncode == 0 else 0.0


def grade_patch_local(patch_text: str, timeout_sec: int = VERIFY_TIMEOUT_SEC) -> float:
    """Applies a unified diff to a clean copy of the repo and runs grading/verify.sh locally."""
    if not patch_text.strip():
        return 0.0

    with tempfile.TemporaryDirectory(prefix="evalkit-vf-") as tmp:
        work_dir = Path(tmp) / "workspace"
        shutil.copytree(REPO_DIR, work_dir)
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
        env["GRADING_DIR"] = str(GRADING_DIR)

        try:
            verify_res = subprocess.run(
                ["bash", str(GRADING_DIR / "verify.sh")],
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
    patch_text: str,
    image_tag: str = f"evalkit-vf-{TASK_ID}:latest",
    timeout_sec: int = VERIFY_TIMEOUT_SEC,
) -> float:
    """Applies a unified diff and grades inside Docker with --network=none."""
    if not patch_text.strip():
        return 0.0

    build_res = subprocess.run(
        ["docker", "build", "-q", "-t", image_tag, str(ENV_DIR)],
        capture_output=True,
        text=True,
        timeout=max(timeout_sec * 3, 600),
    )
    if build_res.returncode != 0:
        raise RuntimeError(f"Docker build failed: {build_res.stderr}")

    with tempfile.TemporaryDirectory(prefix="evalkit-vf-docker-") as tmp:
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
                    f"{GRADING_DIR}:/grading:ro",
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


def verify_completion(completion: Any, sandbox: str = "docker", **_: Any) -> float:
    """Reward function compatible with Prime Intellect verifiers Rubrics."""
    if isinstance(completion, list) and completion:
        last = completion[-1]
        text = last.get("content", "") if isinstance(last, dict) else str(last)
    else:
        text = str(completion or "")

    patch_text = extract_unified_diff(text)
    if not patch_text:
        return 0.0

    if sandbox == "local":
        return grade_patch_local(patch_text)
    return grade_patch_docker(patch_text)


def load_environment(sandbox: str = "docker", **kwargs: Any) -> Any:
    """Entrypoint discovered by Prime Intellect \`verifiers\` (\`vf-eval\`)."""
    import verifiers as vf
    from datasets import Dataset

    prompt_text = PROMPT_PATH.read_text(encoding="utf-8")
    dataset = Dataset.from_list(
        [
            {
                "question": prompt_text,
                "answer": "",
                "info": {"task_id": TASK_ID},
            }
        ]
    )

    def reward_fn(completion: Any, **reward_kwargs: Any) -> float:
        return verify_completion(completion, sandbox=sandbox, **reward_kwargs)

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
    parser = argparse.ArgumentParser(description="Self-check exported evalkit verifiers environment.")
    parser.add_argument("--check-oracle", action="store_true", help="Verify base fails (0.0) and oracle passes (1.0)")
    parser.add_argument("--sandbox", choices=["local", "docker"], default="local")
    args = parser.parse_args()

    if args.check_oracle:
        base_score = grade_base_local() if args.sandbox == "local" else 0.0
        oracle_patch = ORACLE_PATCH_PATH.read_text(encoding="utf-8")
        oracle_score = (
            grade_patch_local(oracle_patch)
            if args.sandbox == "local"
            else grade_patch_docker(oracle_patch)
        )
        print(f"task={TASK_ID} base_reward={base_score} oracle_reward={oracle_score}")
        raise SystemExit(0 if base_score == 0.0 and oracle_score == 1.0 else 1)
`;
}

/**
 * Exports an evalkit bundle into an installable Prime Intellect `verifiers`
 * Python RL environment package.
 */
export function exportToVerifiers(
  bundleDir: string,
  outDir: string,
  force = false
): VerifiersExportResult {
  const absBundle = path.resolve(bundleDir);
  const absOut = path.resolve(outDir);

  const evalYamlPath = path.join(absBundle, "eval.yaml");
  const promptPath = path.join(absBundle, "prompt.md");
  const envSrcDir = path.join(absBundle, "environment");
  const gradingSrcDir = path.join(absBundle, "grading");
  const goldPatchSrc = path.join(absBundle, "private", "gold.patch");

  if (!fs.existsSync(evalYamlPath)) {
    throw new Error(`Missing eval.yaml in ${absBundle}`);
  }
  if (!fs.existsSync(promptPath)) {
    throw new Error(`Missing prompt.md in ${absBundle}`);
  }
  if (!fs.existsSync(envSrcDir)) {
    throw new Error(`Missing environment/ in ${absBundle}`);
  }
  if (!fs.existsSync(path.join(gradingSrcDir, "verify.sh"))) {
    throw new Error(`Missing grading/verify.sh in ${absBundle}`);
  }

  const config = YAML.parse(fs.readFileSync(evalYamlPath, "utf8")) as EvalConfig;
  const pkgName = toPythonPackageName(config.id);

  if (fs.existsSync(absOut)) {
    if (!force) {
      throw new Error(`Output directory already exists: ${absOut} (pass --force to overwrite)`);
    }
    fs.rmSync(absOut, { recursive: true, force: true });
  }

  const assetsDir = path.join(absOut, "assets");
  const oracleDir = path.join(absOut, "oracle");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(oracleDir, { recursive: true });

  fs.writeFileSync(path.join(absOut, "pyproject.toml"), renderPyprojectToml(pkgName, config), "utf8");
  fs.writeFileSync(path.join(absOut, "README.md"), renderReadme(pkgName, config), "utf8");
  fs.writeFileSync(path.join(absOut, `${pkgName}.py`), renderVerifierModule(pkgName, config), "utf8");

  fs.copyFileSync(evalYamlPath, path.join(assetsDir, "eval.yaml"));
  fs.copyFileSync(promptPath, path.join(assetsDir, "prompt.md"));
  fs.cpSync(envSrcDir, path.join(assetsDir, "environment"), { recursive: true, force: true });
  fs.cpSync(gradingSrcDir, path.join(assetsDir, "grading"), { recursive: true, force: true });

  const hasGoldPatch = fs.existsSync(goldPatchSrc);
  if (hasGoldPatch) {
    fs.copyFileSync(goldPatchSrc, path.join(oracleDir, "gold.patch"));
  }

  return {
    format: "verifiers",
    id: config.id,
    packageName: pkgName,
    outDir: absOut,
    files: [
      "pyproject.toml",
      "README.md",
      `${pkgName}.py`,
      "assets/prompt.md",
      "assets/environment/",
      "assets/grading/",
      ...(hasGoldPatch ? ["oracle/gold.patch"] : []),
    ],
  };
}
