import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { runShift } from "../src/shift.ts";
import { loadConfig } from "../src/config.ts";
import { StateStore } from "../src/state.ts";
import { CrewLogger } from "../src/logger.ts";

test("shift persists shiftStartedAt and loops until shiftHours pass", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crew-shift-test-"));
  const runsDir = path.join(tmpDir, "runs");
  const reportsDir = path.join(tmpDir, "reports");

  const config = loadConfig(
    {
      RUNS_DIR: runsDir,
      REPORTS_DIR: reportsDir,
      SHIFT_HOURS: "0.0001",
      ISSUE_INTERVAL_MIN: "1",
      HEARTBEAT_INTERVAL_MIN: "1",
      FAILURE_THRESHOLD: "5",
      FAILURE_COOLDOWN_MIN: "0",
      ISSUES_FIXTURE: "",
      SONAR_PROJECT_KEY: "",
    },
    tmpDir,
  );

  const stateStore = new StateStore(runsDir);
  const logger = new CrewLogger({
    runsDir,
    echo: false,
  });

  let nowMs = Date.now();
  const now = () => new Date(nowMs);
  const sleep = async (ms: number) => {
    nowMs += ms + 1000;
  };

  const result = await runShift({
    config,
    logger,
    stateStore,
    now,
    sleep,
    exitFn: () => {},
  });

  assert.strictEqual(result.ok, true);
  const state = stateStore.loadState();
  assert.notStrictEqual(state.shiftStartedAt, null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("restart keeps original shift start from saved state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crew-restart-test-"));
  const runsDir = path.join(tmpDir, "runs");
  const reportsDir = path.join(tmpDir, "reports");

  const config = loadConfig(
    {
      RUNS_DIR: runsDir,
      REPORTS_DIR: reportsDir,
      SHIFT_HOURS: "0.0001",
      ISSUE_INTERVAL_MIN: "1",
      ISSUES_FIXTURE: "",
      SONAR_PROJECT_KEY: "",
    },
    tmpDir,
  );

  const stateStore = new StateStore(runsDir);
  const originalStart = "2025-01-01T00:00:00.000+00:00";
  stateStore.updateState((curr) => ({
    ...curr,
    shiftStartedAt: originalStart,
  }));

  const logger = new CrewLogger({ runsDir, echo: false });
  let nowMs = new Date("2025-01-01T00:01:00.000+00:00").getTime();
  const now = () => new Date(nowMs);
  const sleep = async (ms: number) => {
    nowMs += ms + 10000;
  };

  await runShift({
    config,
    logger,
    stateStore,
    now,
    sleep,
    exitFn: () => {},
  });

  const state = stateStore.loadState();
  assert.strictEqual(state.shiftStartedAt, originalStart);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("cli report command runs successfully as a real process", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crew-cli-report-"));
  const runsDir = path.join(tmpDir, "runs");
  const reportsDir = path.join(tmpDir, "reports");

  const env = {
    ...process.env,
    RUNS_DIR: runsDir,
    REPORTS_DIR: reportsDir,
  };

  const res = execFileSync(process.execPath, ["src/cli.ts", "report"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
  });

  assert.ok(res.includes("Generated report at"));
  const files = fs.readdirSync(reportsDir);
  assert.strictEqual(files.length, 1);
  assert.ok(files[0].startsWith("morning-"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
