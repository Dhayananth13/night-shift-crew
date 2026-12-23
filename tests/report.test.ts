import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { generateMorningReport } from "../src/report.ts";
import { loadConfig } from "../src/config.ts";
import { StateStore } from "../src/state.ts";

test("report generator writes markdown report with summary, fixed, rejected, needs you", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crew-report-test-"));
  const runsDir = path.join(tmpDir, "runs");
  const reportsDir = path.join(tmpDir, "reports");

  const config = loadConfig(
    {
      RUNS_DIR: runsDir,
      REPORTS_DIR: reportsDir,
    },
    tmpDir,
  );

  const stateStore = new StateStore(runsDir);
  stateStore.recordOutcome({
    issueKey: "AW-123",
    rule: "typescript:S100",
    file: "src/foo.ts",
    line: 10,
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "Fix naming convention",
    status: "fixed",
    reason: "fixed",
    prUrl: "https://github.com/org/repo/pull/1",
    prNumber: 1,
    finishedAt: new Date().toISOString(),
  });

  const reportPath = generateMorningReport(config, stateStore);
  assert.strictEqual(fs.existsSync(reportPath), true);

  const content = fs.readFileSync(reportPath, "utf8");
  assert.ok(content.includes("# Morning Report"));
  assert.ok(content.includes("## Summary"));
  assert.ok(content.includes("## Fixed"));
  assert.ok(content.includes("AW-123"));
  assert.ok(content.includes("## Rejected"));
  assert.ok(content.includes("## Needs you"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
