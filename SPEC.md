# Night Shift Crew: specification

## What it is
A crew of agents on Omega (`@future-agi/omega-core`) that pays down SonarQube tech debt overnight in one target repository.
Omega keeps the work going. Tirion writes every code change. SonarQube Cloud decides whether a change may merge.

## The rule that matters
Agents never edit code themselves. Every code change is produced by `tirion --prompt` in its own git worktree.
Nothing merges unless ALL FOUR hold, checked by code and not by a model: (1) the target's tests pass, (2) the diff is inside the allowed
size and files, (3) the SonarQube quality gate for that pull request is OK, (4) the reviewer, a model from a different maker than the fixer, approves.
Anything else is left as an open pull request, or dropped, and is listed under "Needs you" in the morning report.

## Agents (Omega agents with clear roles)
- scout: reads open SonarQube issues, ranks the safe ones (small, one file, covered by tests), writes the night's job list.
- fixer: turns one job into a precise task and hands it to Tirion through a tool. It has no file-editing tool.
- reviewer: a different model maker. Reads the issue, the diff and the test result. Answers approve or reject with one reason.
- reporter: writes the morning report from the ledger only. Every number in it is computed by code.

## One job = one Omega workflow (`defineWorkflow`), one step per superstep
pick -> fix (Tirion) -> check (tests + diff limits) -> publish (push branch, open PR) -> gate (wait for SonarQube) -> review -> settle (merge, leave open, or drop)
- A checkpoint is written to disk after every superstep (write temp file, then rename).
- Steps with outside effects are idempotent: the branch name is `crew/<issue key>`, and publish looks for an existing branch and PR first.
- `effects.jsonl` records each outside effect once. On restart, finished steps are never repeated.

## Files (TypeScript, ESM, run directly by Node >= 22.18 type stripping, so use only erasable syntax: no enums, no parameter properties)
- src/config.ts    reads env vars (see .env.example), validates them, fails with a plain message
- src/store.ts     atomic JSON write/read, JSONL append/read, run folder layout `runs/<runId>/`
- src/nightlog.ts  one timestamped line per event to `runs/<runId>/night-shift.log` (ISO time, job, step, outcome) plus a heartbeat every 5 minutes
- src/sonar.ts     SonarQube Cloud Web API client: open issues (`/api/issues/search`), PR gate (`/api/qualitygates/project_status`)
- src/git.ts       worktree add/remove, diff stats, commit, push, using execFile with argument arrays, never a shell string
- src/github.ts    find/open/merge a pull request through the REST API
- src/tirion.ts    runs `tirion --prompt @file --format jsonl --access workspace` with a timeout and an allow-listed environment; returns summary and session id
- src/checks.ts    runs the target's test command, enforces max files and max changed lines, refuses changes to tests, lockfiles, CI and config
- src/agents.ts    the four Omega agents, model ids from config, OpenAI-compatible endpoint
- src/job.ts       the workflow above, with checkpoint saver and resume
- src/crew.ts      the night loop: scout, then jobs one at a time until MAX_HOURS, rescan when the list is empty, resume first on start
- src/report.ts    morning report: markdown and one self-contained HTML page
- src/cli.ts       `start`, `resume`, `report`, `status`
- test/*.test.ts   node:test, no network; fakes record the exact arguments of every outside call and the tests assert on them

## Morning report (short, honest, a little dry humor, computed from the ledger)
Shift times, hours worked, crashes and where work resumed, jobs tried / merged / left open / dropped with the reason for each,
issues closed, quality gate now, model tokens used, where fixer and reviewer disagreed, and "Needs you" first.
It must say what went wrong. It must never state a number that is not in the ledger.

## Code standards
Small functions, cognitive complexity under 15, no `any`, no unused code, no duplicated blocks, no secrets in the repo or in logs,
tokens only from the environment, every child process has a timeout. New code coverage at least 80 percent. Do not weaken any SonarQube rule or gate.
Do not add dependencies other than @future-agi/omega-core (dev: typescript, @types/node, c8).

## References on the build machine
/home/nightshift/work/ref/omega is the Omega source at the latest commit. Recipe 39 (crash-safe workflow), 46 (team), 52 (CLI worker) are the models to follow.
Recipes import `@omega/core`; from npm the package is `@future-agi/omega-core`. Check every Omega function against that source before using it. Never invent an API.
