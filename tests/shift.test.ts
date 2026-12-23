import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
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
      SHIFT_HOURS: "0.0001", // very short shift
      ISSUE_INTERVAL_MIN: "0",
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
