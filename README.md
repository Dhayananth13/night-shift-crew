# Night Shift Crew

**You build with AI all day. The night shift reviews it while you sleep.**

A small team of agents that works through the SonarQube issues in an AI-built
app overnight, keeps only the fixes that pass the checks, and leaves a
plain-English report in the morning.

> Status: in development for the WeMakeDevs Night Shift hackathon (Dec 2026).
> The build plan is in [SPEC.md](SPEC.md).

## The app being cleaned

[BharathPulse-AI](https://github.com/Dhayananth13/BharathPulse-AI) existed
before this hackathon. The original work is by
[Nagaraj1399](https://github.com/Nagaraj1399/BharathPulse-AI). It is the
patient, not the entry. The entry is the crew in this repo.

## AI tools used

- **Tirion**: main coding agent for this repo, and the Fixer inside the crew
- **Claude**: planning, `SPEC.md`, `setup-mac.sh`, code review and small fixes, and this starter README
