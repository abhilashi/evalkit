# evalkit

[![CI](https://github.com/abhilashi/evalkit/actions/workflows/ci.yml/badge.svg)](https://github.com/abhilashi/evalkit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Export your coding agent sessions as verifiable RL environments.**

Turn any Claude Code, Codex, or Antigravity session into a leak-free, `--network=none` RL environment (base repo snapshot, Dockerfile, hidden verifier, scrubbed prompt, and failure trajectory) — ready for **Harbor**, **Prime Intellect `verifiers`**, or replaying rival models.

## 1-Command Quickstart

```bash
npx github:abhilashi/evalkit
```

That single command automatically:
1. Finds your latest **Claude Code**, **Codex**, or **Antigravity** session (committed *or* uncommitted working-tree changes)
2. Snapshots the clean base repo, strips `.env`/keys, extracts hidden tests, and drafts a leak-free `prompt.md` + `private/session-trajectory.json`
3. Runs `audit` (secrets, PII, local paths, git-history leaks)
4. Runs `verify` (proves base fails and gold passes 3/3)

## Formats & Replay

```bash
# Export your latest session directly to Harbor or Prime Intellect verifiers
npx github:abhilashi/evalkit --format harbor
npx github:abhilashi/evalkit --format verifiers

# Package an entire folder of exported tasks into a lab-ready multi-task RL dataset
npx github:abhilashi/evalkit ./evals --format harbor --verified-only --strict-audit

# Replay rival coding agents on an exported environment
npx github:abhilashi/evalkit bench ./evals/<task-id> --agents claude,codex,gemini --trials 3
```

Prefer installing globally or as an Agent Skill?
```bash
npm install -g github:abhilashi/evalkit          # then just run `evalkit`
evalkit install-skill --target auto              # tell your agent: "Export this session with evalkit"
```

---

## Output Formats

| Format | Flag | What You Get | Run It With |
| :--- | :--- | :--- | :--- |
| **evalkit** | *(default)* | `eval.yaml`, `prompt.md`, `environment/`, hidden `grading/`, `private/gold.patch`, `private/session-trajectory.json` | `evalkit bench <dir>` |
| **Harbor / Terminal-Bench 2.0** | `--format harbor` | `task.toml`, `instruction.md`, `environment/`, `solution/solve.sh`, `tests/test.sh` -> `/logs/verifier/reward.txt` | `harbor run --task <dir>` (or `--path <dataset>`) |
| **Prime Intellect `verifiers`** | `--format verifiers` | `pyproject.toml`, `README.md`, `<pkg>.py` (`load_environment()` + `1.0`/`0.0` reward), bundled assets | `vf-eval <pkg>` / `python3 <pkg>.py --check-oracle` |

Passing a directory of multiple bundles (like `./examples` or `./evals`) automatically packages a **multi-task dataset** with `dataset.toml` / single-package `verifiers` suite + a QA & difficulty-calibration `manifest.json` (`--strict-audit`, `--verified-only`, `--require-ip`, `--max-pass-rate 0.6`).

---

## Included Showcase Environments (`examples/`)

Every example in [`examples/`](examples/) is audited (`--strict`) and verified (`base` fails, `gold.patch` passes 3/3) on every CI run:

| Environment | Stack | Failure Mode |
| :--- | :--- | :--- |
| [`stripe-webhook-idempotency`](examples/stripe-webhook-idempotency) | `node`, `javascript`, `stripe`, `billing` | Per-ledger dedupe isolation + per-charge partial refund caps without poisoning state on rejected payloads |
| [`jwt-session-rotation-race`](examples/jwt-session-rotation-race) | `node`, `javascript`, `auth`, `security` | Concurrent multi-tab refresh grace window vs. 2-hop ancestor replay triggering family-wide theft revocation |
| [`rate-limiter-sliding-window`](examples/rate-limiter-sliding-window) | `node`, `javascript`, `api`, `rate-limiting` | 2x fixed-window boundary bursts, exact `retryAfterMs`, clock jitter ordering, and bounded idle-key eviction |

Try packaging all 3 examples into a Harbor dataset or `verifiers` suite right now:
```bash
npx github:abhilashi/evalkit ./examples --format harbor --out /tmp/showcase-harbor
```

---

<details>
<summary><strong>Advanced commands & options</strong> (sessions, git mining, packing, vault intake)</summary>

```bash
# List recent local Claude Code, Codex, and Antigravity sessions
evalkit sessions [--repo .] [--source all|claude|codex|antigravity]

# Export a specific session ID prefix or transcript file
evalkit --session <id-prefix> [--format evalkit|harbor|verifiers]
evalkit ./path/to/session.jsonl --repo .

# Run individual pipeline stages manually
evalkit audit ./evals/<task-id> --strict
evalkit verify ./evals/<task-id> --runs 3          # or --mode local
evalkit bench ./evals/<task-id> --cmd "my-agent=python run.py {prompt_file}" --agents oracle,noop

# Mine and initialize directly from git history (without a session log)
evalkit mine --repo ./my-app --top 8
evalkit init --repo ./my-app --from HEAD~1 --to HEAD --out ./evals/my-task

# Pack checksummed archive + zero-code blind scorecard (card.json)
evalkit pack ./evals/<task-id> --attest-ip --license private-vault
evalkit estimate ./evals/<task-id>
evalkit publish ./evals/<task-id> --dry-run
evalkit submit ./evals/<task-id> --dry-run
```

A minimal Cloudflare Worker + R2 intake endpoint ships in [`vault-worker/`](vault-worker/) for self-hosted environment collection.

</details>

## License

MIT
