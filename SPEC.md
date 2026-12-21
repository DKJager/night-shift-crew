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

# Amendments, December 17 (these win over anything above)

## Nightly branch and human sign-off
- The crew never merges to main. At the start of a shift it creates `night/<YYYY-MM-DD>` from main (or reuses it after a restart).
- Each fix is its own pull request from `crew/<issue key>` into that nightly branch. The crew merges it there only when tests, diff limits, the SonarQube gate and the reviewer all pass.
- After every 3 to 5 accepted fixes, and at the end of the shift, the crew opens or updates ONE pull request from the nightly branch to main. A person signs that one off. The morning report puts it first under "Needs you".

## Evidence bundle for every job: `runs/<runId>/evidence/<issue key>.json`
Issue key, rule and message; Tirion session id; commit SHA; diff stats; test command and result; pull request number and URL; SonarQube gate status with the time it was read;
reviewer model and decision with its reason; checkpoint times. A short readable summary of the same facts goes in the pull request body. Values that are missing are written as null, never guessed.

## Quality budget
Before starting each job, read the nightly pull request's gate conditions. If any condition is not OK, stop taking new jobs and say so in the log and the report.

## Defects found in code review (fix each, and add a test that fails on the old code)
1. `git diff` ignores new untracked files, so a new file escapes the size limit and the forbidden-file check. Stage first (`git add -A`) and use `git diff --cached --numstat` and `--name-only`. Add tests against a REAL temporary git repository: a new test file, a new CI file, a new 500-line file.
2. Remove TIRION_ACCESS_TOKEN everywhere. It does not exist. Tirion reads its own settings from HOME. SonarQube checks inside Tirion use TIRION_VORTEX_TOKEN, TIRION_VORTEX_CLOUD, TIRION_VORTEX_ORGANIZATION and TIRION_VORTEX_PROJECT; pass those four through when set.
3. The Tirion JSONL parser guessed field names. Parse the real stream: see test/fixtures/tirion-stream.jsonl, recorded from a real run, and test against it. A non-zero exit code or no file change is a failed fix.
4. `findPullRequest` looks only at open pull requests. After a crash between a merge and its checkpoint it would open a duplicate. Look at all states, and treat an already merged one as done.
5. Every SonarQube request needs a timeout, paging (page size 500, all pages up to the API limit), and one retry on 5xx or a network error. A gate that is missing or still NONE means "not ready yet", which is different from ERROR.
6. Only @future-agi/omega-core may be a runtime dependency. Replace zod with small hand-written validation.
7. Model names have no defaults. The config must fail if the fixer and reviewer makers are the same.
8. Checkpoints and the ledger must survive a hard kill: fsync the file before the rename and fsync the directory after it; fsync each ledger append. Write an intent record before each outside effect and a done record after it; on restart compare intents with the real state of git and GitHub before doing anything.
9. A fresh worktree has no node_modules. Add a PREPARE_COMMAND (for example `npm ci`) that runs in the worktree before tests, with its own timeout.
10. Worktrees are removed after a job settles, and a leftover worktree from a crash is reused or cleaned, never fatal.

## Pull-the-plug proof
`npm run chaos` runs the job workflow against fake GitHub, SonarQube and Tirion servers and a real git repository, kills the process with SIGKILL at each step boundary and between each outside effect and its checkpoint, restarts it, and fails if any effect happened twice or any job was lost. Print one line per kill point.

# Amendments, December 17, second set

1. BASE_BRANCH is a required setting. No code may assume `main`. The nightly branch starts from it and the final pull request targets it. Test with a repository whose default branch is `master`.
2. A diff that adds or changes a binary file is refused (numstat shows `-`). Today it counts as zero lines. Add a real-git test.
3. If the final pull request's base branch moved during the shift, say so in the report. Never rebase or force-push.
4. Reviewer exam: `npm run exam` sends the cases in test/fixtures/reviewer-cases.md (good fixes and subtly wrong fixes) to the configured reviewer and prints how many bad fixes it caught and how many good ones it rejected, with the model id and date. The result is written to docs/reviewer-exam.json exactly as measured. The exam is not part of `npm test` because it calls a model. A case that cannot be parsed is an error, never a pass.
5. The exam must hide the answers: strip the verdict line and everything after it before a case is sent to the reviewer, and send the cases in a shuffled order with a recorded seed. Test that the text sent contains no verdict.

6. `npm run chaos` crashes on a fresh clone because `runs/` does not exist. Create it. Test from a clean clone in a temporary folder. Print elapsed time and the final count of kill points. The README must state the real run time and offer `npm run chaos -- --quick` with six kill points, one per kind, for a judge in a hurry.

## Amendments, third set (live model findings)
7. LIVE MODEL REPLIES. Real models wrap JSON in a Markdown fence (```json ... ```). Add one shared function `parseModelJson(text)` in `src/model-json.ts`: accept plain JSON, or a reply whose whole trimmed content is exactly one fenced block containing JSON; anything else throws. No loose regex extraction from prose. Use it everywhere a model answer is parsed: exam.ts, job.ts (reviewer decision) and crew.ts (scout answer). A malformed reviewer answer is retried once; if still malformed it counts as NOT approved, with that reason, and the night continues. Tell the reviewer in its instructions to answer with raw JSON only. Tests: plain, fenced, fence with prose around it (throws), two fences (throws), malformed twice in job flow (not approved, night continues).
8. THE EXAM MUST NOT LEAK THE ANSWER. The prompt sent to the reviewer must contain only the issue, the original code and the proposed fix. It must never contain the verdict, the explanation, the case number's expected result or the words from the Verdict line. Build the prompt from the parsed fields, not from `source`, and remove `source` from the case type. Add a test that captures every prompt for the real fixture and asserts none contains "Verdict" or its explanation text. Present the cases in an order that does not group approvals together, fixed by a documented seed. An unreadable answer in the exam is recorded as `unreadable: true`, counted separately and never counted as caught. The exam needs only OMEGA_API_KEY, OMEGA_MODEL_ENDPOINT, REVIEWER_MODEL, FIXER_MODEL_MAKER and REVIEWER_MODEL_MAKER; do not demand Sonar or GitHub tokens for it.

## Amendments, fourth set (live GitHub)
9. GITHUB APP AUTH. Support GitHub App authentication as an alternative to GITHUB_TOKEN: env GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_KEY_FILE (path to a PEM; never log or copy its contents). Sign a JWT (RS256, iat now-60s, exp now+9min, iss app id) with node:crypto only, exchange it at POST /app/installations/{id}/access_tokens, cache the token and refresh it 5 minutes before expires_at, so a 6+ hour night never uses an expired token. Every GitHub API call and every git push over HTTPS uses the current token (x-access-token as the user). If GITHUB_TOKEN is set it still works as before. Config requires either GITHUB_TOKEN or all three app variables. Tests: JWT claims and signature verified with a test key generated in the test; refresh before expiry with a fake clock; token never appears in logs or evidence files. Add `npm run github-check` that mints a token and prints only: repo full name, default branch, open pull request count, token expiry time. README: document the app setup and the exact permissions (contents write, pull requests write, metadata read).

## Amendments, fifth set (own Sonar issues)
10. FIX OUR OWN SONAR ISSUES. SonarQube Cloud found 10 open issues in this repo (project DKJager_night-shift-crew). Fix each one properly, not by suppressing: un-awaited async assertions in test/chaos.test.ts lines 40 and 48 and test/job.test.ts line 89 (await or return them; then make sure the tests still pass for the right reason); the two regular expressions in src/exam.ts (lines 66 and 100) flagged for super-linear backtracking (rewrite so they are linear; the exam parser tests must still pass); the sorts in src/crew.ts lines 178 and 181 (explicit comparator); test/fixtures/chaos-worker.ts http URLs at lines 73 and 84 (they are fake local hosts; use a reserved .invalid or https form that keeps the simulation working); test/fixtures/job-worker.ts line 72 path traversal from model-supplied arguments (validate the path stays inside the worktree). Never add NOSONAR or disable rules.
11. SONAR TOKEN OPTIONAL. SONAR_TOKEN becomes optional: public projects on SonarQube Cloud are readable without it. When empty, send no Authorization header. Keep it supported when set.

## Amendments, sixth set
12. SONAR PATH-TRAVERSAL FINDING STILL OPEN. SonarQube Cloud rule tssecurity:S8707 still flags test/fixtures/job-worker.ts lines 94 and 97 (taint from command-line arguments into file paths), so the project quality gate fails on new security rating. The taint source is the directory taken from process.argv. Fix it at the source: resolve the argument with path.resolve, then reject it unless it is inside os.tmpdir() (realpath-compared, with a path separator boundary) or inside a runs/ folder of this repo; exit with an error otherwise. Do the same for any other file in src or test that turns process.argv or model output into a path. Add a test that a directory outside those roots is rejected. Do not exclude files from analysis, do not add NOSONAR, do not change the quality gate.

## Amendments, seventh set
13. REMOVE THE TAINT SOURCE. Sonar rule tssecurity:S8707 traces process.argv[2] in test/fixtures/job-worker.ts (and any other fixture or src file that reads a directory from process.argv) into file writes. Custom guard functions are not recognized as sanitizers. Remove the source: fixtures must not take any directory from process.argv. The parent test spawns the fixture with the spawn option `cwd` set to the fixture directory, and the fixture uses process.cwd() as its directory. Mode words such as 'resume' or 'escape' may stay in argv but must only be compared to fixed strings, never used in a path. Apply the same change to test/fixtures/chaos-worker.ts and src/chaos.ts if they pass directories through argv. Keep all tests and the chaos proof passing. Do not exclude files, add NOSONAR or change the gate.

## Amendments, eighth set (found in the first live rehearsal)
14. SONAR PROJECT KEY. Live run bug: crew.ts calls searchIssues(config.githubRepo) and the nightly gate uses config.githubRepo as the Sonar project key, but SonarQube Cloud keys are "<Owner>_<repo>" (here DKJager_validator.js), so the crew saw zero issues and idled for the whole run. Add SONAR_PROJECT_KEY to config (default `${GITHUB_OWNER}_${GITHUB_REPO}`) and use it for every Sonar call (issue search, pull request gate, nightly gate). Log the number of issues found and the number selected on every scan, so an empty scan is visible. If a scan finds zero issues three times in a row, log a clear warning naming the project key. Accept Sonar issue status OPEN or the newer issueStatus field OPEN/CONFIRMED.
15. README: the crew must be started from inside a clone of the target repository; show the exact commands.

## Amendments, ninth set (rehearsal 3 findings)
16. SONAR KEY EVERYWHERE. Item 14 was only partly done: src/job.ts line 205 still sets projectKey from config.githubRepo, so the pull request gate check asked Sonar about the wrong project and waited 60 minutes although Sonar had passed the pull request. Use config.sonarProjectKey for every Sonar call in src (job.ts, crew.ts, nightly.ts and anything else). Add a test that builds a config with GITHUB_REPO "repo" and SONAR_PROJECT_KEY "Owner_repo" and asserts that issue search, the pull request gate and the nightly gate are all called with "Owner_repo" and never with "repo". Add a grep-style test that no file in src passes config.githubRepo to a Sonar function.
17. COMMIT IDENTITY. Every commit the crew makes sets its own author and committer with git -c user.name="Night Shift Crew" -c user.email="night-shift-crew@users.noreply.github.com" (overridable by env NIGHT_SHIFT_GIT_NAME / NIGHT_SHIFT_GIT_EMAIL), so it never depends on the machine's git config.
18. SCOPE. A job names one file. After Tirion runs, if any other file changed, drop the job with reason "Changed files outside the named file" unless every extra file fixes the same Sonar rule key AND the total stays within MAX_FILES_PER_CHANGE; record the list of changed files in the evidence either way, and tell the reviewer which files were named and which were extra.

## Amendments, tenth set (rehearsal 5 finding)
19. NOT_READY IS NOT A FAILURE. In rehearsal 5 the nightly quality budget read gate NOT_READY (Sonar had not finished analyzing the just-updated nightly pull request) and stopped the whole shift after 17 minutes; minutes later Sonar reported that pull request OK. In Nightly.budget(): NOT_READY (or a gate with no conditions yet) means wait: record outcome "waiting", let jobs continue, and re-check on the next call; only stop the shift on status ERROR, or if the gate is still NOT_READY 30 minutes after the nightly pull request was last updated (then stop with a clear reason). Apply the same rule wherever a job waits for a pull request gate. Tests with a fake clock: NOT_READY then OK keeps working; NOT_READY for 31 minutes stops with the reason; ERROR stops at once.

## Amendments, eleventh set (official run 1 finding)
20. ONE BAD JOB MUST NEVER END THE NIGHT. In the first official run a job failed at the check step ("Fix did not produce a successful Tirion tool result"); runJob threw, the night loop recorded a crash and the whole shift stopped after 11 minutes; `resume` then retried the same job and crashed again. Rules: (a) any error inside one job (Tirion failure or timeout, no tool result, prepare/test failure, GitHub or Sonar error for that job, malformed model output) settles that job as "dropped" with the error as its reason, removes its worktree, and the night loop continues with the next job; (b) only errors outside a job (config, auth for the whole repo, disk full) may end the shift; (c) on resume, a job that already failed or was interrupted twice is dropped with reason "Failed twice; skipped" instead of retried; (d) record every dropped job in the ledger and morning report. Tests: a fixer that throws on job 1 still lets job 2 merge; a job failing on two resumes is skipped; the full chaos proof still passes.

## Amendments, twelfth set (official run 2 finding)
21. DO NOT RUN OUT OF WORK. In official run 2, after 20 jobs the scan says "Selected 0 jobs from 117 issues" and the crew idles for the rest of the night: selectSafeJobs sorts by key and takes the first 20, and the night loop then filters out completed keys, so the same 20 are picked forever. Fix: pass the set of issue keys already tried (completed, dropped, left open, merged) into selection and skip them BEFORE applying the 20 limit; persist that set in the run directory so resume keeps it. Also: issues fixed on the nightly branch stay open in Sonar until master changes, so never re-pick an issue already merged tonight. Test: 117 fake issues, 20 completed, next scan selects the next 20. Log "Selected N jobs (M skipped as already tried)".

## Amendments, thirteenth set (official run 3 crash)
22. PULL REQUEST 422 MUST NOT END THE NIGHT. Run 3 crashed 12 minutes in: after a job settled as "merged: Pull request was already merged" the crew called openPullRequest and GitHub answered 422; the error escaped the job and ended the shift, and resume hit it again. Rules: (a) include GitHub's error body (message and errors[]) in every GitHub error; (b) on 422 when opening a pull request, look up an existing pull request with the same head and base (state all) and reuse it; if the head has no commits ahead of base, record "nothing to publish" and continue; (c) any failure to open or update the nightly pull request is logged, retried at the next merge, and never ends the shift; (d) all GitHub errors inside a job settle that job (item 20).
23. DO NOT REDO PREVIOUS NIGHTS' WORK. Fixes accepted on an earlier night stay open in Sonar until a human merges the nightly pull request. At scan time, list crew/* pull requests on GitHub (open or merged) and skip any issue that already has one; log "skipped N with an existing crew pull request".
24. NAMED-FILE INSTRUCTION. Most drops in run 2 were Tirion changing the same rule in 8-9 other files. Make the fixer prompt state plainly: edit only <file>, only the lines of this issue (give the line numbers), do not search for or change the same pattern elsewhere. Keep the scope check as the guard.

## Amendments, fourteenth set (submission: results and evidence)
25. README MEASURED RESULTS. Rewrite the "Measured results" section of README.md with these facts only, plainly, no marketing words. Delete the line saying no overnight run against live GitHub and SonarQube has happened.
   (a) Official run 4 is the submitted 6-hour run: Sat 19 Dec 2026, 7:53 AM to 1:54 PM Pacific (6 h 1 m), unattended, crew commit 66ec402, live GitHub (DKJager/validator.js) and live SonarQube Cloud (project DKJager_validator.js). Jobs tried 105; fixes merged into the nightly branch 60; left open for a human 14; dropped 31; model tokens 55,478; no crashes. Nightly pull request #20 (night/2026-12-19 into master) waits for human sign-off; master was never changed by the crew.
   (b) Earlier live runs, disclosed: official run 1 (18 Dec, crashed after 11 minutes when one job failed), official run 2 (18 Dec, 6 h 0 m, no crash, 20 tried, 7 merged, then idle for most of the night), official run 3 (18-19 Dec, crashed after 12 minutes on a GitHub 422 when opening a pull request). Five live rehearsals came before them.
   (c) Bugs the live runs found that the offline tests did not, each with the commit that fixed it, taken from `git log`: Sonar project key used the repo name when scanning (00c8295); Sonar project key wrong in the pull request gate check (b1e6613, which also set the crew's own commit identity); a NOT_READY Sonar gate ended the shift (659cdf4); one failing job ended the whole night (0324a54); job selection starved and went idle (cb95a93); GitHub 422 on an existing pull request ended the night (66ec402). One sentence: the offline chaos test uses simulated services, so these needed live runs to find.
   (d) Keep the reviewer exam and pull-the-plug lines that are already there, unchanged.
   (e) Add a short "Run evidence" paragraph linking docs/runs/official-run-4/ (night-shift.log, morning-report.md, nightly.json, shift.json, attempted-jobs.json, official4.log) and pull request https://github.com/DKJager/validator.js/pull/20.
26. Only README.md changes in this stage. Do not edit src/, test/ or any other file. The evidence folder is copied by the build script, not by you.

## Amendments, fifteenth set (run log location)
27. RUN LOG IN runs/. The submission form asks for "the log in your repo's runs/ folder". The evidence now lives in runs/official-run-4/ at the repository root (the build script adds it with git add -f, because .gitignore ignores runs/ and *.log). In README.md change every link to docs/runs/official-run-4/ so it points to runs/official-run-4/ instead, and say in one sentence that runs/ is otherwise ignored because the crew writes its working files there. Edit README.md only.

## Amendments, sixteenth set (first night on a new repository)
28. FRESH NIGHTLY BRANCH. Live test on 21 Dec 2026 against a new repository (DKJager/validator-live): every job was dropped at the pick step with "fatal: invalid reference: origin/night/2026-12-21". Cause: the crew creates the nightly branch and pushes it with an authenticated URL, not through the remote named origin, so refs/remotes/origin/night/<date> never exists in the local clone. It only worked before because the nightly branch already existed on GitHub when the clone was made.
   (a) After the nightly branch has been created or found on the remote, and again before each job's worktree is created, make refs/remotes/origin/<nightly branch> match the remote branch, using the same authenticated git transport the crew already uses for pushes (token never written to git config, never logged). Use an explicit refspec: +refs/heads/<nightly>:refs/remotes/origin/<nightly>.
   (b) If that refresh fails before a job, that job is dropped with the real reason; it must not end the shift (keep the job isolation of the earlier amendments).
   (c) Add a regression test with real temporary git repositories: a bare remote that has only master, a clone made before the nightly branch exists, then nightly setup, then createWorktree from origin/<nightly> must succeed. The test must fail on the code before this change.
   (d) All existing tests and the chaos proof must still pass. Do not weaken, skip or delete any test. Do not change README.md.

## Amendments, seventeenth set (a killed shift must appear in the morning report)
29. ABRUPT STOPS IN THE REPORT. Live test on 21 Dec 2026: the whole crew was killed with SIGKILL while a job was in its publish step, `resume` finished that job and it merged, but the morning report said "Crashes and resumption: None recorded." Cause: a killed process cannot write a `crash` ledger entry, and src/report.ts builds that section only from `crash` entries, although the ledger holds `resume` entries.
   (a) In src/report.ts, a `resume` entry with outcome `started` that is not matched to an earlier `crash` entry is an abrupt stop. List it in "Crashes and resumption" with the time of the last ledger entry written before the resume, the words "stopped abruptly (no crash entry was written)", and "resumed at <location>", plus whether that resume finished or failed when the ledger says so. Several jobs resumed by one `resume` command belong to one abrupt stop, not several.
   (b) A shift with a normal `crash` entry followed by its resume must still be shown once, not twice. A shift with no crash and no resume must still say "None recorded."
   (c) The Markdown and the HTML report must show the same facts.
   (d) Add tests for: kill then resume finished; kill then resume of two jobs; crash entry plus resume; clean shift. The first two must fail on the code before this change.
   (e) All existing tests and the chaos proof must still pass. Do not weaken, skip or delete any test. Do not change README.md. Do not touch the runs/ folder.

## Amendments, eighteenth set (README: live pull-the-plug test and two more bugs)
30. README ONLY. Change nothing except README.md. Keep every existing number and sentence that is still true.
   (a) In "Bugs found by the live runs" add two bullets after the existing six, in the same style:
       - On a repository's first night, every job was dropped because the new nightly branch was never fetched into the local clone; fixed in `566cbc7`.
       - After a hard kill and a resume, the morning report said "None recorded" under crashes; fixed in `b942894`.
   (b) Directly after the "Pull-the-plug test" bullet in "Measured results", add one bullet: "**Live pull-the-plug test (21 Dec):** against live GitHub and SonarQube Cloud on [DKJager/validator-live](https://github.com/DKJager/validator-live), every crew process was killed with SIGKILL during the publish step, twice, in two separate shifts. Both times `resume` finished that publish with one pull request and no duplicate. The first fix was merged ([#1](https://github.com/DKJager/validator-live/pull/1)); the second was rejected by the reviewer and left open for a human ([#3](https://github.com/DKJager/validator-live/pull/3)). Earlier the same day one attempt stopped on the first-night bug listed below, and one was killed before any fix reached the publish step."
   (c) In the same "Pull-the-plug test" bullet leave the 168 seconds figure as it is.
   (d) Do not touch any other file. Do not touch the runs/ folder.
