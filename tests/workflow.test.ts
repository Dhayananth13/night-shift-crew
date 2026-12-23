import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { liveOrScripted } from "@future-agi/omega-core/testing";
import { loadConfig } from "../src/config.ts";
import { isForbiddenPath } from "../src/git.ts";
import { CrewLogger } from "../src/logger.ts";
import { StateStore } from "../src/state.ts";
import type { CrewConfig, SonarIssue } from "../src/types.ts";
import { runIssueWorkflow } from "../src/workflow.ts";

const issue = (key: string, file: string): SonarIssue => ({
  key,
  rule: "typescript:S1",
  severity: "MAJOR",
  type: "BUG",
  component: `p:${file}`,
  file,
  line: 1,
  message: "Fix me",
  status: "OPEN",
});

function script(file: string, body: string): string {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

function setup(tirionBody: string, testScript = "true"): { root: string; config: CrewConfig } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crew-flow-"));
  const target = path.join(root, "work", "target");
  const origin = path.join(root, "origin.git");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: target, stdio: "pipe" });
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", origin]);
  fs.writeFileSync(path.join(target, "src", "a.ts"), "bad\n");
  fs.writeFileSync(path.join(target, "src", "b.ts"), "bad\n");
  fs.writeFileSync(
    path.join(target, "package.json"),
    JSON.stringify({ scripts: { lint: "true", test: testScript, build: "true" } }),
  );
  git("init", "-q", "-b", "main");
  git("config", "user.email", "crew@example.com");
  git("config", "user.name", "Crew");
  git("remote", "add", "origin", origin);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  git("push", "-q", "origin", "main");
  const config = {
    ...loadConfig(
      {
        TIRION_BIN: script(path.join(root, "tirion"), tirionBody),
        GH_BIN: script(
          path.join(root, "gh"),
          'if [ "$2" = "list" ]; then echo "[]"; else echo "https://github.com/o/r/pull/7"; fi',
        ),
      },
      root,
    ),
    geminiModel: "scripted-planner",
  };
  return { root, config };
}

const planner = (key: string) =>
  liveOrScripted({
    scripted: {
      id: "scripted-planner",
      turns: [() => ({ content: JSON.stringify({ issueKey: key, reason: "test" }) })],
    },
    maxCalls: 1,
  });

async function runOne(config: CrewConfig, picked: string) {
  const stateStore = new StateStore(config.runsDir);
  const result = await runIssueWorkflow({
    config,
    logger: new CrewLogger({ runsDir: config.runsDir, echo: false }),
    stateStore,
    candidates: [issue("A1", "src/a.ts"), issue("B2", "src/b.ts")],
    doneIssueKeys: [],
    provider: planner(picked),
  });
  return { result, state: stateStore.loadState() };
}

const FIX_B = `echo good > "$2/src/b.ts"; echo '{"final_text":"fixed","outcome":"completed"}'`;

test("an accepted fix for the planner's issue is published", async () => {
  const { root, config } = setup(FIX_B);
  const { result, state } = await runOne(config, "B2");
  assert.strictEqual(result.issueKey, "B2");
  assert.strictEqual(result.accepted, true, result.reason ?? result.error);
  assert.strictEqual(state.openPrs[0]?.prNumber, 7);
  const branches = execFileSync("git", ["branch"], {
    cwd: path.join(root, "origin.git"),
    encoding: "utf8",
  });
  assert.match(branches, /night-shift\/B2/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a fix that breaks the tests is rejected and not pushed", async () => {
  const { root, config } = setup(FIX_B, "false");
  const { result, state } = await runOne(config, "B2");
  assert.strictEqual(result.accepted, false);
  assert.match(result.reason ?? "", /npm_run_test/);
  assert.strictEqual(state.openPrs.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test("a run that changes nothing is rejected", async () => {
  const { root, config } = setup(`echo '{"final_text":"no safe fix","outcome":"completed"}'`);
  const { result } = await runOne(config, "A1");
  assert.strictEqual(result.accepted, false);
  assert.match(result.reason ?? "", /diff_empty/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("config, test and lock files are off limits", () => {
  for (const file of ["firebase-applet-config.json", "package.json", "bun.lock", "tests/a.test.ts"]) {
    assert.strictEqual(isForbiddenPath(file), true, file);
  }
  assert.strictEqual(isForbiddenPath("src/App.tsx"), false);
});
