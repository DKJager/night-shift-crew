# Night Shift Crew

Omega agents that pay down SonarQube tech debt overnight. Tirion writes every fix. Nothing merges to the configured base branch until the quality gate passes and a reviewer approves.

## What It Does

The Night Shift Crew is a team of AI agents that automatically fixes SonarQube issues in your codebase overnight. It consists of four specialized agents working together:

1. **Scout** - Finds and prioritizes safe, small SonarQube issues that can be fixed automatically
2. **Fixer** - Turns issues into precise code changes using Tirion
3. **Reviewer** - Independently reviews each fix to ensure quality
4. **Reporter** - Generates a morning report summarizing the night's work

Every code change is produced by Tirion in its own git worktree. The crew creates a nightly branch (`night/<YYYY-MM-DD>`) at the start of each shift. Each fix becomes a pull request from `crew/<issue key>` into that nightly branch. These fixes are merged to the nightly branch only when all four conditions are met:
1. The target repository's tests pass
2. The diff is within allowed size limits
3. The SonarQube quality gate for that pull request is OK
4. An independent reviewer (using a different model maker than the fixer) approves the change

After every 3-5 accepted fixes, the crew opens or updates ONE pull request from the nightly branch to `BASE_BRANCH`, which requires human sign-off. Everything else that cannot be merged to the nightly branch is left as an open pull request or dropped, and is listed in the morning report under "Needs you". The report records whether the base branch moved during the shift; the crew never rebases or force-pushes it.

## How the Tools Work Together

The Night Shift Crew implements a robust workflow with clear separation of concerns:

### The Four Agents

- **Scout**: Reads open SonarQube issues, ranks safe candidates, and creates a job list
- **Fixer**: Uses Tirion to implement precise fixes for each job - has no direct file-editing capabilities
- **Reviewer**: A completely independent model that reviews diffs and test results to approve or reject fixes
- **Reporter**: Generates factual morning reports from the ledger

### Crash-Safe Workflow

Each job follows a checkpointed workflow:
```
pick → fix (Tirion) → check → publish → gate → review → settle
```

Every step is checkpointed to disk, and outside effects are idempotent and recorded. The system can resume from any point after a crash without repeating work.

### Safety Rules

- All agents are from Omega (`@future-agi/omega-core`)
- Fixer and reviewer must use models from different makers (e.g., OpenAI vs Anthropic)
- Every code change is made by Tirion, never by agents directly
- Tests must pass in the target repository
- Changes are limited in size (files and lines changed); binary file changes are refused
- Quality gates must pass before merging
- Independent review is mandatory

## Setup

1. Copy `.env.example` to `.env` and fill in the required values. Export them into your shell (for example, `set -a; source .env; set +a`); the application reads these variables from its process environment:

```bash
# SonarQube Cloud settings
SONAR_HOST=https://sonarqube.example.com
# Optional for public projects; leave empty to omit the Authorization header.
SONAR_TOKEN=

# GitHub settings
GITHUB_TOKEN=your_github_token
GITHUB_OWNER=your_github_owner
GITHUB_REPO=your_github_repo
# Required: nightly branch base and final pull request target (no default).
BASE_BRANCH=master

# Omega settings
OMEGA_API_KEY=your_omega_api_key
OMEGA_MODEL_ENDPOINT=https://api.openai.com/v1
SCOUT_MODEL=openai/gpt-4o-mini
FIXER_MODEL=openai/gpt-4o-mini
REVIEWER_MODEL=anthropic/claude-sonnet-4-5
REPORTER_MODEL=openai/gpt-4o-mini
FIXER_MODEL_MAKER=openai
REVIEWER_MODEL_MAKER=anthropic

# Tirion Vortex settings (passed through to Tirion when set)
TIRION_VORTEX_TOKEN=your_vortex_token
TIRION_VORTEX_CLOUD=your_vortex_cloud_url
TIRION_VORTEX_ORGANIZATION=your_vortex_org
TIRION_VORTEX_PROJECT=your_vortex_project

# Optional preparation command (for example npm ci), with its own timeout
PREPARE_COMMAND=npm ci
PREPARE_TIMEOUT_MS=300000

# Limits
MAX_HOURS=8
MAX_FILES_PER_CHANGE=10
MAX_LINES_PER_CHANGE=100
```

2. Install the locked dependencies:
```bash
npm ci
```

3. Ensure the target repository defines `npm test`. If its fresh worktree needs dependencies installed first, set `PREPARE_COMMAND` (for example, `npm ci`).

### GitHub App authentication

`GITHUB_TOKEN` remains supported. To use a GitHub App instead, remove or unset `GITHUB_TOKEN` and set all three of:

```bash
GITHUB_APP_ID=123456
GITHUB_APP_INSTALLATION_ID=12345678
GITHUB_APP_KEY_FILE=/secure/path/to/private-key.pem
```

Create a GitHub App with exactly these repository permissions:

- **Contents: Read and write** — push fix and nightly branches.
- **Pull requests: Read and write** — find, open, update, and merge pull requests.
- **Metadata: Read-only** — read repository metadata.

Install the App on the target repository, then use its App ID and installation ID. Download its private key as PEM and set `GITHUB_APP_KEY_FILE` to that file's path. The key file's contents are never logged or copied. The crew signs a short-lived RS256 assertion, exchanges it for an installation token, caches that token, and refreshes it five minutes before its reported expiry. API requests and authenticated HTTPS pushes use the current token; pushes use `x-access-token` as the username and do not save the credential in git configuration.

Verify the repository connection and App authentication with:

```bash
npm run github-check
```

This command needs only the GitHub authentication, owner, and repository settings. It mints an installation token when App authentication is configured and prints only the repository full name, default branch, open pull request count, and token expiry time. It never prints the token or private key. With `GITHUB_TOKEN`, the expiry line says it is not applicable.

## How a judge can test this in five minutes

With Node.js >= 22.18, npm, and git installed, run these commands from the project root:

```bash
npm ci
npm test
npm run chaos -- --quick
```

`npm test` runs the offline unit tests. Quick chaos mode runs six real-SIGKILL recovery checks against simulated GitHub, SonarQube, and Tirion services with real git repositories. Neither command needs live service credentials.

## Running

The Night Shift Crew must be started from inside a clone of the target repository that will receive the fixes. The crew operates on the target repository directly, creating branches and pull requests within it.

Start a night shift:
```bash
npm start
```

Resume a shift after a crash:
```bash
npm start -- resume
```

Generate a morning report for the current shift:
```bash
npm start -- report
```

To report on a specific run, pass its run ID after `report`.

Check shift status:
```bash
npm start -- status
```

## Reviewer Exam

Run the good and subtly wrong fixes in `test/fixtures/reviewer-cases.md` through the configured reviewer:
```bash
npm run exam
```

The command prints how many bad fixes were caught and good fixes rejected, with the reviewer model id and measurement date. It writes the measured result and per-case decisions to `docs/reviewer-exam.json`.

Only the issue, original code and proposed fix are sent to the reviewer; verdicts and explanations stay local. Cases use a deterministic shuffle with seed **20261217** (a 32-bit LCG followed by Fisher–Yates), recorded as `seed` in the result. Malformed or invalid reviewer answers are counted separately as `unreadable`, never as caught fixes or good-fix rejections. An unparseable case or reviewer transport failure fails the exam.

The exam needs only `OMEGA_API_KEY`, `OMEGA_MODEL_ENDPOINT`, `REVIEWER_MODEL`, `FIXER_MODEL_MAKER` and `REVIEWER_MODEL_MAKER`; SonarQube and GitHub credentials are not required. This command calls a model, so it is not part of `npm test`.

## Measured results

- **Reviewer exam:** Four runs against the live reviewer model covered 17 cases each: 11 bad fixes and 6 good fixes. All 11 bad fixes were caught in every run. Good fixes wrongly rejected were **0, 0, 0, and 1 of 6**, respectively. There were no unreadable answers. This is a small set.
- **Pull-the-plug test:** The full test passed at **33 of 33 kill points in 168 seconds** on a fresh clone. It uses simulated GitHub and SonarQube services, not live services.
- **Live pull-the-plug test (21 Dec):** against live GitHub and SonarQube Cloud on [DKJager/validator-live](https://github.com/DKJager/validator-live), every crew process was killed with SIGKILL during the publish step, twice, in two separate shifts. Both times `resume` finished that publish with one pull request and no duplicate. The first fix was merged ([#1](https://github.com/DKJager/validator-live/pull/1)); the second was rejected by the reviewer and left open for a human ([#3](https://github.com/DKJager/validator-live/pull/3)). Earlier the same day one attempt stopped on the first-night bug listed below, and one was killed before any fix reached the publish step.

### Official run 4

Official run 4 is the submitted 6-hour run. It ran unattended on Saturday, 19 December 2026, from 7:53 AM to 1:54 PM Pacific (6 h 1 m), at crew commit `66ec402`, against live GitHub (`DKJager/validator.js`) and live SonarQube Cloud (project `DKJager_validator.js`).

- Jobs tried: **105**.
- Fixes merged into the nightly branch: **60**.
- Left open for a human: **14**.
- Dropped: **31**.
- Model tokens: **55,478**.
- Crashes: **0**.

[Nightly pull request #20](https://github.com/DKJager/validator.js/pull/20) (`night/2026-12-19` into `master`) waits for human sign-off. The crew never changed `master`.

### Earlier live runs

- **Official run 1 (18 Dec):** Crashed after 11 minutes when one job failed.
- **Official run 2 (18 Dec):** Ran for 6 h 0 m with no crash; 20 jobs were tried and 7 fixes were merged, then the crew was idle for most of the night.
- **Official run 3 (18-19 Dec):** Crashed after 12 minutes on a GitHub 422 when opening a pull request.

Five live rehearsals came before these official runs.

### Bugs found by the live runs

- Scanning used the repository name as the Sonar project key; fixed in `00c8295`.
- The pull request gate check used the wrong Sonar project key; fixed in `b1e6613`, which also set the crew's own commit identity.
- A `NOT_READY` Sonar gate ended the shift; fixed in `659cdf4`.
- One failing job ended the whole night; fixed in `0324a54`.
- Job selection starved and the crew went idle; fixed in `cb95a93`.
- GitHub 422 on an existing pull request ended the night; fixed in `66ec402`.
- On a repository's first night, every job was dropped because the new nightly branch was never fetched into the local clone; fixed in `566cbc7`.
- After a hard kill and a resume, the morning report said "None recorded" under crashes; fixed in `b942894`.

The offline chaos test uses simulated services, so these bugs needed live runs to find.

### Run evidence

Official run 4 evidence is in [runs/official-run-4/](runs/official-run-4/): [night-shift.log](runs/official-run-4/night-shift.log), [morning-report.md](runs/official-run-4/morning-report.md), [nightly.json](runs/official-run-4/nightly.json), [shift.json](runs/official-run-4/shift.json), [attempted-jobs.json](runs/official-run-4/attempted-jobs.json), and [official4.log](runs/official-run-4/official4.log). The `runs/` folder is otherwise ignored because the crew writes its working files there. See also [nightly pull request #20](https://github.com/DKJager/validator.js/pull/20).

## Pull-The-Plug Test

Run the complete SIGKILL resilience suite against simulated GitHub, SonarQube, and Tirion services and real git repositories:
```bash
npm run chaos
```
It creates `runs/` when necessary, so it works from a fresh clone. The command prints one line per kill point, the elapsed time, and the final kill-point count.

For a quicker check, run:
```bash
npm run chaos -- --quick
```
Quick mode exercises **six kill points, one per kind**: the initial checkpoint, a superstep checkpoint, the finished checkpoint, and the intent, executed, and done records around an outside effect. Each case sends a real SIGKILL and verifies that no finished step or outside effect repeats.

The test confirms that:

1. Work resumes properly from the last checkpoint
2. Finished steps are never repeated
3. Effects are applied exactly once
4. The workflow completes correctly after recovery

This ensures that the Night Shift Crew can handle unexpected interruptions gracefully.

## Morning Report

Each morning, the Reporter generates a factual summary including:
- Shift times and hours worked
- Jobs attempted, merged, left open, or dropped
- Reasons for each decision
- Issues closed
- Quality gate status
- Model token usage
- Whether the final pull request's base branch moved during the shift
- Disagreements between fixer and reviewer
- "Needs you" items requiring human attention

## Safety Rules

- Agents never edit code themselves - every change comes from Tirion
- All four merge conditions must be satisfied
- Fixer and reviewer use different model makers
- Changes are size-limited and restricted to specific file types
- Tokens only come from environment variables
- Every child process has a timeout
- New code coverage must be at least 80%
- No weakening of SonarQube rules or gates

## Technology Stack

- **Agent Framework**: Omega Core (@future-agi/omega-core)
- **Language**: TypeScript (ESM modules)
- **Runtime**: Node.js ≥ 22.18
- **Type Checking**: TypeScript with strict settings
- **Testing**: Built-in Node.js test runner with coverage
- **Configuration**: Hand-written validation (replaced Zod)
- **Git Operations**: Native git command execution
- **API Clients**: Custom clients for SonarQube and GitHub

## Tools Used

- **Primary Tool**: Tirion for all code changes
- **Agent Framework**: Omega Core (@future-agi/omega-core)
- **Coordination**: Claude for specification and coordination
- **Validation**: Hand-written validation (replaced Zod)
- **Testing**: Node.js built-in test framework
- **Coverage**: c8 for code coverage reporting

## Limits

- Maximum shift duration: Configurable via `MAX_HOURS` (default: 8 hours)
- Maximum files per change: Configurable via `MAX_FILES_PER_CHANGE` (default: 10)
- Maximum lines per change: Configurable via `MAX_LINES_PER_CHANGE` (default: 100)
- Only fixes SonarQube issues in one target repository
- Only processes safe, single-file issues identified by the Scout