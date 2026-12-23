# Build spec: Night Shift Crew

Build this in small commits. Plan first. Node 22.18+, ES modules, TypeScript
run directly by Node (erasable syntax only), `node:test` for tests.
Use `@future-agi/omega-core`. Never install `@omega/*` from npm.

## Goal

Run unattended for 6+ hours on a Mac. Every cycle takes one SonarQube issue in
the target repo, fixes it on a branch, checks it, and keeps or rejects it.

## The crew: one Omega workflow per issue

Use `defineWorkflow`, `toolStep`, `agentStep` and `AgentWorkflowRunner`.

1. **Planner** (Omega agent): given open issues, returns the id of the next
   one. Security first, then bugs, then code smells. Skip ids already done.
   Code must check that the id is in the list; otherwise use the top-ranked.
2. **Fixer** (tool step): create branch `night-shift/<issueKey>` from the
   target's main in `work/target`, then run
   `tirion --cd work/target --prompt @<file> --format result-json --timeout 600`.
   Prompt: the rule, message, file and line; smallest possible change; do not
   edit tests, config or lockfiles.
3. **Checker** (tool step, no model): run `npm run lint`, `npm test`,
   `npm run build`. Reject if any fail, if the diff is empty, if it touches
   tests/config/lockfiles, or if it changes more than 150 lines.
   The Checker decides from exit codes only. A model never overrides it.
4. **Publish** (tool step): if accepted, commit, push the branch and open a
   pull request with `gh`. Reuse an existing PR for that branch. **Never merge
   and never push to main.** SonarQube Cloud then analyses the PR; record its
   gate result on a later cycle. If rejected, discard the branch, save why.

## Issue source

`GET https://sonarcloud.io/api/issues/search?componentKeys=<key>&resolved=false&ps=100`
Follow pages. Check the real response before writing the parser. Retry with
backoff, and if it is down wait for the next cycle instead of exiting.

## Crash recovery (judged live)

- Save every `workflow.checkpointed` event to disk with write-temp-then-rename
  before the next step starts. On start, if an unfinished checkpoint exists,
  call `runner.resume` from it instead of starting a new issue.
- Reference: Omega cookbook recipe 39, crash-safe workflow.
- The step in progress may run twice, so each one must be safe to repeat:
  reset the branch before fixing, look for a PR before opening one.
- Must survive `kill -9` during Fixer. Add a test that does this for real with
  a fake `tirion` command.

## Logs

- Append to `runs/night-shift.log`: ISO time with offset, tag, message. Tags:
  `system planner fixer checker publish sonarqube report`.
- Also write `runs/events.jsonl` with issue key, step, result, duration.
- Log process start, resume, every step, and a heartbeat every 10 minutes.
- **Only log things that happened, at the time they happened.** No sample,
  back-dated or generated entries. No secrets in logs.

## Shift control

- `npm run shift` runs until `SHIFT_HOURS` has passed since the shift started
  (persist the start time so a restart does not reset it).
- Start one issue every `ISSUE_INTERVAL_MIN`. If issues run out, re-poll and
  log it honestly.
- One failing issue must never stop the shift. After 5 failures in a row, wait
  30 minutes, then continue.

## Morning report

`reports/morning-YYYY-MM-DD.md`, written at the end and refreshed hourly.
Plain English, readable in one minute:
1. One-line summary with real counts from `events.jsonl`
2. **Fixed**: what was wrong, why it matters, PR link
3. **Rejected**: what was tried, and which check failed
4. **Needs you**: PRs to review, risky ones first

Counts come from code. An Omega agent may only word the explanations.

## Commands

`npm run shift`, `npm run once` (one issue), `npm run report`, `npm test`,
`npm run doctor` (checks tirion, gh login, keys, Sonar access, clean target).

## Done when

- `npm test` passes offline, and SonarQube's gate passes on main
- `npm run once` handles a real issue end to end
- `kill -9` mid-fix, then `npm run shift`, resumes the same issue
