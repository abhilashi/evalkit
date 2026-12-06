---
name: evalkit
description: Export coding agent sessions (Claude Code, Codex, Antigravity) or git bugfixes into clean, offline-reproducible, verifiable RL environments (evalkit, Harbor, Prime Intellect verifiers) using the evalkit CLI. Use when a user wants to export their session as an RL environment, turn a hard bug into a replayable benchmark, or convert an eval bundle to Harbor or verifiers format.
---

# evalkit — Session-to-RL-Environment Skill

You are helping a developer export a coding agent session (or a real git bugfix where AI agents struggled) into a **reproducible, leak-free, offline-verifiable RL environment** using `evalkit`.

## Core Principles (Never Violate)

1. **Zero Leaks:** The evaluated agent only sees `environment/repo/` (pinned at `base_commit`) and `prompt.md`. Never mention internal file paths, function names, or patch hints in `prompt.md` unless they are part of the external public contract.
2. **Spec-Test Alignment:** Every single assertion checked in `grading/tests/` MUST be unambiguously derivable from `prompt.md`. If a test checks a specific HTTP status code, error key, route, DOM selector, or edge case, `prompt.md` must specify that contract.
3. **Offline Determinism:** Both solving and grading must succeed under `--network=none`. Stub external APIs (Stripe, Supabase, Clerk, OpenAI, S3, email providers) inside `environment/mocks/` or test fixtures.
4. **Never Skip Mechanical Gates:** Always run `evalkit audit --strict` and `evalkit verify` before declaring the RL environment ready.

---

## Step-by-Step Workflow

### Step 1: Export the Session in One Command (Primary Path)
Run `evalkit` inside the repository (works for both committed fixes and uncommitted working-tree edits — automatically exports, audits, and verifies):
```bash
evalkit --repo . --out ./evals/<slug>
# Or list/pick a specific session:
evalkit sessions --repo .
evalkit --session <id-prefix> --repo . --out ./evals/<slug>
```

**Fallback (no session log / mining an older repo):**
```bash
evalkit mine --repo . --top 8
evalkit init --repo . --from <base_commit> --to <fix_commit> --out ./evals/<slug>
```

### Step 2: Refine `prompt.md` (Leak-Free Specification)
`evalkit export` pre-drafts `prompt.md` from the user's session prompts (with local paths and secrets scrubbed) and saves failure telemetry in `private/debrief.md` and `private/session-trajectory.json`.
Read `prompt.md`, `private/gold.patch`, and `grading/tests/`, then tighten `prompt.md`:
* Remove any remaining `TODO` / `EVALKIT` markers.
* Describe the **user-visible problem or feature requirement** clearly.
* Specify every **observable contract** (inputs, outputs, API shapes, status codes, UI states, edge cases) required by `grading/tests/`.
* **Do NOT** copy solution snippets from `private/gold.patch` or dictate internal implementation details.

### Step 3: Build Deterministic Hidden Tests & Offline Mocks
Inspect `grading/tests/` and `grading/verify.sh`:
* `evalkit export` automatically extracts changed/added test files into `grading/tests/` and adopts the passing test command observed in the session.
* If the session didn't add tests, write minimal, crisp, deterministic fail-to-pass tests in `grading/tests/` that:
  1. **Fail** on `environment/repo/` (at `base_commit`) specifically because of the bug/missing behavior.
  2. **Pass** reliably 3/3 times after `private/gold.patch` is applied.
  3. Include at least one regression check so a trivial stub cannot pass.
* If the repo calls external SaaS APIs, add lightweight offline stubs/mocks in `environment/mocks/` or inside the test harness so `verify.sh` passes under `--network=none`.
* Update `environment/Dockerfile` if extra build steps, DB fixtures, or Playwright browsers are needed during image build.

### Step 4: Adversarial Spec-Test Alignment Review
Before verifying, perform a strict self-audit pretending you have **never seen `private/gold.patch`**:
* Read ONLY `prompt.md` and `grading/tests/*`.
* For every assertion in `grading/tests/*`, verify: *"Could a skilled engineer reading only `prompt.md` know this exact requirement?"*
* Fix any unstated assumptions in `prompt.md` or relax brittle assertions in `grading/tests/`.

### Step 5: Run Audit & Deterministic Verification Gates
Run both mechanical checks:
```bash
evalkit audit ./evals/<slug> --strict
evalkit verify ./evals/<slug> --runs 3
```
* If `audit` flags secrets, local paths (`/Users/...`), or prompt leaks, scrub them and re-run `audit`.
* If Docker isn't running locally, offer `--mode local` for fast iteration while noting that full Docker `--network=none` verification should be run before sharing or training.
* Do not stop until `base_check` **fails cleanly** and `gold_checks` **pass 3/3**.

### Step 6: Replay Rival Agents or Export to RL Frameworks
Benchmark rival coding agents against the verified environment:
```bash
evalkit bench ./evals/<slug> --agents claude,codex,gemini --trials 3
# Or sanity-check without spending tokens:
evalkit bench ./evals/<slug> --agents noop,oracle --trials 1
```

Convert the verified environment into standard RL training / evaluation formats:
```bash
# Harbor / Terminal-Bench 2.0 format (task.toml, instruction.md, solution/solve.sh, tests/test.sh -> reward.txt)
evalkit export ./evals/<slug> --format harbor --out ./rl-envs/<slug>-harbor

# Prime Intellect verifiers Python package (pyproject.toml, <pkg>.py, deterministic 1.0/0.0 reward)
evalkit export ./evals/<slug> --format verifiers --out ./rl-envs/<slug>-verifiers

# Package an entire folder of verified bundles into a multi-task Harbor dataset or verifiers suite:
evalkit export ./evals --format harbor --name my-suite --strict-audit --verified-only --max-pass-rate 0.6
evalkit export ./evals --format verifiers --name my-suite --strict-audit --verified-only
```

### Step 7: Optional Packing & Blind Scorecard
If the user wants a checksummed `.evalkit.tar.gz` archive and zero-code `card.json` scorecard, confirm IP ownership first, then run:
```bash
evalkit pack ./evals/<slug> --attest-ip --license private-vault
```
