# Night Shift Crew

**You build with AI all day. The night shift reviews it while you sleep.**

People now ship AI-built apps faster than anyone can review the code. The app
works in the demo, while security holes and bugs pile up behind it. Night Shift
Crew is a small team of agents that works through those problems overnight,
keeps only the fixes that pass every check, and leaves a plain-English report
in the morning.

It never merges anything. You wake up to pull requests, not surprises.

## The crew

One [Omega](https://github.com/future-agi/omega) workflow runs per issue:

| Step | Who | What it does |
|---|---|---|
| 1. Planner | Omega agent | Picks the next SonarQube issue: security first, then bugs, then code smells |
| 2. Fixer | [Tirion](https://github.com/tirioncode/tirion), run by Omega | Makes the smallest real fix on its own branch |
| 3. Checker | Plain code, no AI | Runs lint, tests and build, and checks the size and location of the change |
| 4. Publish | Plain code, no AI | Opens a pull request if everything passed, or discards the fix and records why |

SonarQube Cloud then checks each pull request, and the crew logs the result.

## Why you can leave it running

- **The AI does not grade its own work.** The Checker decides from exit codes.
- **It rejects shortcuts.** Empty changes, changes over 150 lines, and edits to
  tests, config or lockfiles are refused.
- **It cannot touch `main`.** Every fix is a branch and a pull request.
- **It survives a crash.** Progress is saved after every step. After a
  `kill -9`, the next start stops any leftover Tirion process and resumes the
  same issue.
- **One bad issue does not end the night.** Quota and network errors are
  retried, and repeated failures trigger a cool-down.

## Run it

You need a Mac, Node.js 22.18+, the GitHub CLI signed in, a Gemini API key and
a SonarQube Cloud project for the app you want cleaned.

```bash
./setup-mac.sh        # checks and installs what is missing
open -e .env          # add your Gemini key and SonarQube project key
npm run doctor        # confirms everything is ready
npm run once          # fixes one issue
caffeinate -is npm run shift   # runs the full shift
```

| Command | What it does |
|---|---|
| `npm run doctor` | Checks tools, sign-ins, keys, the model and SonarQube access |
| `npm run once` | Handles one issue, or resumes an unfinished one |
| `npm run shift` | Runs for `SHIFT_HOURS`, starting an issue every `ISSUE_INTERVAL_MIN` |
| `npm run report` | Writes the morning report |
| `npm test` | Runs the tests with stand-ins for Tirion and GitHub |

## Try the pull-the-plug test

```bash
npm run once & sleep 7; pkill -9 -f "src/cli.ts once"; sleep 3; npm run once
```

Look for `Resuming unfinished workflow` with the same issue ID.

## Proof

- `runs/night-shift.log`: the timestamped log, including early test runs and
  their failures
- `runs/events.jsonl`: the same steps as data
- `reports/`: the morning report
- [Pull requests opened by the crew](https://github.com/Dhayananth13/BharathPulse-AI/pulls?q=is%3Apr)
- [SonarQube project](https://sonarcloud.io/project/overview?id=Dhayananth13_night-shift-crew)

## The app being cleaned

[BharathPulse-AI](https://github.com/Dhayananth13/BharathPulse-AI) existed
before this hackathon. The original work is by
[Nagaraj1399](https://github.com/Nagaraj1399/BharathPulse-AI). It is the
patient, not the entry. The entry is the crew in this repo.

## Known limits

- Fixes are only as well checked as the target app's tests.
- Each fix starts from `main`, so two pull requests can touch the same lines.
- Shifts are tested on macOS only.

## AI tools used

- **Tirion**: main coding agent for this repo, and the Fixer inside the crew
- **Claude**: planning, `SPEC.md`, `setup-mac.sh`, code review, bug fixes,
  the workflow tests and this README
- **Gemini 3.5 Flash Lite and Gemini Helium**: the models behind Tirion and the
  Planner

Built for the WeMakeDevs Night Shift hackathon, December 2026. MIT licence.
