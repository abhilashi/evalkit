# evalkit

[![CI](https://github.com/abhilashi/evalkit/actions/workflows/ci.yml/badge.svg)](https://github.com/abhilashi/evalkit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Export your coding agent sessions as verifiable RL environments.**

When Claude Code, Codex, or Antigravity loops on a real bug in your codebase, `evalkit` turns that session into a self-contained, leak-free, `--network=none` RL environment: pinned base repo snapshot, Dockerfile, hidden fail-to-pass verifier, sanitized failure trajectory, and one-command export to **Harbor** (`task.toml` + `reward.txt`) or **Prime Intellect `verifiers`**.

Use exported environments to:
- **Benchmark rival models** (`claude`, `codex`, `gemini`, or any custom harness) on the exact real-world bugs that tripped up your agent today.
- **Build a private regression suite** from your own coding sessions to test prompt, skill, or harness changes.
- **Feed RL post-training pipelines** (GRPO / RFT / SFT) with deterministic offline Docker verifiers and failure trajectories.

---

## 30-Second Quickstart

Install the CLI globally:

```bash
npm install -g github:abhilashi/evalkit
```

Or install the universal Agent Skill (Claude Code, Codex, Antigravity, Cursor):

```bash
npx github:abhilashi/evalkit install-skill --target auto
```

Then run inside any git repo after a debugging session:

```bash
# 1. Discover recent Claude Code, Codex, and Antigravity sessions
evalkit sessions

# 2. Export the latest session (works on committed fixes OR uncommitted working-tree edits!)
evalkit export

# 3. Audit for secrets, PII, local paths, and prompt leaks
evalkit audit ./evals/<task-id> --strict

# 4. Prove offline determinism (base fails cleanly, gold patch passes 3/3)
evalkit verify ./evals/<task-id> --runs 3

# 5. Replay rival coding agents against the exact same task
evalkit bench ./evals/<task-id> --agents claude,codex,gemini --trials 3

# 6. Export to standard RL environment formats
evalkit export ./evals/<task-id> --format harbor
evalkit export ./evals/<task-id> --format verifiers
```

Or just tell your coding agent directly:
> *"Export this session as a verified RL environment using evalkit."*

---

## What `evalkit export` Captures Automatically

`evalkit` natively discovers and parses local session logs from:
- **Claude Code** (`~/.claude/projects/*/*.jsonl`)
- **Codex** (`~/.codex/sessions/**/*.jsonl`)
- **Antigravity** (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`)
- **Any transcript file** (`evalkit export ./session.jsonl --repo .`, JSONL / JSON / Markdown)

From a single session + git repo, `evalkit export` automatically:
1. **Pins the clean base state:** Uses Codex's recorded starting commit hash, pre-session git history, or `HEAD -> working-tree` (when you haven't committed yet) to snapshot `environment/repo/` via `git archive` with a single-commit history and `.env`/keys stripped.
2. **Drafts a leak-free `prompt.md`:** Extracts your opening task instructions from the session, strips local `/Users/...` paths and secrets, and filters verbatim patch lines.
3. **Builds an offline verifier:** Separates changed/added test files into hidden `grading/tests/`, adopts the passing test command observed in your session into `grading/verify.sh`, and generates an offline `environment/Dockerfile`.
4. **Captures failure telemetry:** Detects edit-thrash loops (files edited 3+ times) and repeated command failures to auto-populate `private/debrief.md` and a scrubbed `private/session-trajectory.json`.

You can also export straight from a session to Harbor or `verifiers` in one shot:

```bash
evalkit export --source claude --format harbor --out ./rl-envs/my-task
evalkit export --session a1b2c3d4 --format verifiers --out ./rl-envs/my-task-vf
```

---

## Export Formats (`--format`)

### 1. `evalkit` (default)
Verifiable bundle designed for `audit`, `verify`, `bench`, and downstream format conversion:

```text
<task-id>/
├── eval.yaml                  # Task metadata, stack tags, timeouts, & session provenance
├── prompt.md                  # Clean problem statement shown to the agent (zero leaks)
├── environment/
│   ├── Dockerfile             # Reproducible offline image pinned at base_commit
│   ├── repo/                  # Clean single-commit snapshot (zero future git leaks)
│   └── mocks/                 # Offline stubs/fixtures for external APIs
├── grading/                   # NEVER mounted during solve; injected read-only at grade time
│   ├── verify.sh              # Executable entrypoint (exit 0 = pass, non-zero = fail)
│   ├── tests/                 # Hidden fail-to-pass + regression tests
│   └── rubric.yaml            # Weighted criteria for partial-credit / judge grading
└── private/                   # Never mounted during solve
    ├── gold.patch             # Code-only reference fix
    ├── debrief.md             # Auto-extracted failure loops, models, & root-cause notes
    ├── session-trajectory.json # Sanitized step-by-step trajectory & failure signals
    ├── verify-report.json     # Signed determinism run telemetry & bundle SHA-256
    └── bench-report.json      # Per-trial agent benchmark results & diffs
```

### 2. `harbor` (`--format harbor`)
Ready-to-run [Harbor](https://harborframework.com) / Terminal-Bench 2.0 RL task directory:

```text
<task-id>-harbor/
├── task.toml                  # schema_version = "1.4", [metadata], [environment], [agent], [verifier]
├── instruction.md             # Clean agent prompt
├── environment/               # Offline Dockerfile + repo snapshot + mocks
├── solution/
│   ├── solve.sh               # Executable oracle script
│   └── gold.patch             # Reference patch
└── tests/
    ├── test.sh                # Runs verify.sh and writes 1 or 0 to /logs/verifier/reward.txt
    ├── verify.sh              # Underlying deterministic test runner
    └── tests/                 # Hidden fail-to-pass tests
```

Run directly with Harbor:
```bash
harbor run --task ./rl-envs/<task-id>-harbor --agent <agent>
```

### 3. `verifiers` (`--format verifiers`)
Installable Python package compatible with Prime Intellect [`verifiers`](https://github.com/PrimeIntellect-ai/verifiers):

```text
<task-id>-verifiers/
├── pyproject.toml             # hatchling + verifiers>=0.1.0 + datasets
├── README.md                  # Reward contract & usage
├── <pkg_name>.py              # load_environment() + Docker/local reward verifier (1.0 / 0.0)
├── assets/                    # prompt.md, environment/, grading/
└── oracle/gold.patch          # Reference patch for local --check-oracle self-check
```

Self-check the Python verifier locally (proves base = `0.0`, oracle = `1.0`):
```bash
python3 ./rl-envs/<task-id>-verifiers/<pkg_name>.py --check-oracle
```

---

## Included Showcase Environments (`examples/`)

Every example in [`examples/`](examples/) is audited (`--strict`), verified (`base` fails, `gold.patch` passes 3/3), and validated on every CI run:

| Environment | Stack | Failure Mode |
| :--- | :--- | :--- |
| [`stripe-webhook-idempotency`](examples/stripe-webhook-idempotency) | `node`, `javascript`, `stripe`, `billing` | Per-ledger dedupe isolation + per-charge partial refund caps without poisoning state on rejected payloads |
| [`jwt-session-rotation-race`](examples/jwt-session-rotation-race) | `node`, `javascript`, `auth`, `security` | Concurrent multi-tab refresh grace window vs. 2-hop ancestor replay triggering family-wide theft revocation |
| [`rate-limiter-sliding-window`](examples/rate-limiter-sliding-window) | `node`, `javascript`, `api`, `rate-limiting` | 2x fixed-window boundary bursts, exact `retryAfterMs`, clock jitter ordering, and bounded idle-key eviction |

Benchmark your agents or export any example to Harbor / `verifiers`:

```bash
evalkit bench ./examples/jwt-session-rotation-race --agents claude,codex,gemini --trials 3
evalkit export ./examples/jwt-session-rotation-race --format harbor --out ./rl-envs/jwt-harbor
evalkit export ./examples/jwt-session-rotation-race --format verifiers --out ./rl-envs/jwt-vf
```

---

## Full CLI Reference

### Core Session-to-RL-Env Pipeline

```bash
# List recent coding agent sessions (prioritizing the current git repo)
evalkit sessions [--repo .] [--source all|claude|codex|antigravity] [--limit 12] [--json]

# Export latest session (or specific file/prefix, or existing bundle) into an RL environment
evalkit export [session-file|bundle-dir] \
  [--session <id-prefix>] \
  [--source all|claude|codex|antigravity] \
  [--repo <path>] \
  [--from <base-ref>] [--to <fix-ref|working-tree>] \
  [--format evalkit|harbor|verifiers] \
  [--out <dir>] [--force]

# Scan for API keys, credentials, local user paths, git-history leaks, and prompt leaks
evalkit audit ./evals/<task-id> --strict

# Prove offline determinism: base fails, gold patch passes N/N runs
evalkit verify ./evals/<task-id> --runs 3
# Fast local iteration without Docker:
evalkit verify ./evals/<task-id> --mode local --runs 3

# Benchmark installed coding agents or any custom command in an isolated copy of base_commit
evalkit bench ./evals/<task-id> --agents claude,codex,gemini --trials 3
evalkit bench ./evals/<task-id> --cmd "my-agent=python run_agent.py {prompt_file}" --agents oracle,noop
```

### Mining Git History (Without a Session Log)

Have an older repo with gnarly bugfix commits? Mine and initialize directly from git:

```bash
evalkit mine --repo ./my-app --top 8
evalkit init --repo ./my-app --from HEAD~1 --to HEAD --out ./evals/webhook-race
```

### Packing, Blind Scorecards & Optional Vault Intake

Package a verified environment into a checksummed `.evalkit.tar.gz` archive + zero-code blind scorecard (`card.json`):

```bash
evalkit pack ./evals/<task-id> --attest-ip --license private-vault
evalkit estimate ./evals/<task-id>
evalkit publish ./evals/<task-id> --dry-run
evalkit submit ./evals/<task-id> --dry-run
```

A minimal Cloudflare Worker + R2 intake endpoint ships in [`vault-worker/`](vault-worker/) if you want to host your own private environment vault.

---

## Roadmap Status

- **v0.1 - v0.3:** CLI + universal Agent Skill + Open Bundle Spec + secret/leak auditing + offline Docker/local verification + multi-agent `bench` runner + CI-verified showcase environments.
- **v0.4 - v0.6:** Signal Score estimator, strict blind scorecards (`card.json`), static leaderboard generator (`docs/`), and deployable Cloudflare Worker vault intake.
- **v0.7 (Shipped):** Native session discovery (`evalkit sessions`) and session-to-RL-environment export (`evalkit export`) for Claude Code, Codex, Antigravity, and generic transcripts; uncommitted working-tree diff capture; automatic prompt/debrief/trajectory synthesis with PII & secret scrubbing; and native **Harbor** (`--format harbor`) and **Prime Intellect `verifiers`** (`--format verifiers`) RL environment exporters.

---

## Local Development

```bash
git clone https://github.com/abhilashi/evalkit.git
cd evalkit
npm install
npm test
npm link
```

## License

MIT
