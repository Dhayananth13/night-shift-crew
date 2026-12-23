import { collectSecrets, loadConfig } from "./config.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { CrewLogger } from "./logger.ts";
import { runShift } from "./shift.ts";
import { generateMorningReport } from "./report.ts";
import {
  fetchOpenSonarIssues,
  filterOpenIssues,
  loadIssuesFromFixture,
} from "./sonarqube.ts";
import { StateStore } from "./state.ts";
import type { CrewConfig, SonarIssue } from "./types.ts";
import { runIssueWorkflow } from "./workflow.ts";

async function loadCandidates(
  config: CrewConfig,
  doneIssueKeys: readonly string[],
  logger: CrewLogger,
): Promise<SonarIssue[]> {
  let rawIssues: SonarIssue[];
  if (config.issuesFixturePath) {
    logger.log("sonarqube", `Loading issues from fixture ${config.issuesFixturePath}`);
    rawIssues = loadIssuesFromFixture(config.issuesFixturePath);
  } else if (config.sonarProjectKey) {
    logger.log("sonarqube", `Fetching open issues for ${config.sonarProjectKey}`);
    rawIssues = await fetchOpenSonarIssues({
      baseUrl: config.sonarBaseUrl,
      projectKey: config.sonarProjectKey,
      token: config.sonarToken || undefined,
    });
  } else {
    throw new Error("SONAR_PROJECT_KEY is not set. Run `npm run doctor` to see what is missing.");
  }

  const open = filterOpenIssues(rawIssues, doneIssueKeys);
  logger.log("sonarqube", `Found ${open.length} open issue(s) (${rawIssues.length} total, ${doneIssueKeys.length} done)`);
  return open;
}

async function cmdOnce(): Promise<number> {
  const config = loadConfig();
  const logger = new CrewLogger({
    runsDir: config.runsDir,
    secrets: collectSecrets(config),
  });
  const stateStore = new StateStore(config.runsDir);
  const state = stateStore.loadState();

  logger.log("system", "Night Shift Crew starting (mode: once)");

  const saved = stateStore.loadCheckpoint();
  const hasResumable = saved !== null
    && (saved.checkpoint.phase === "after_superstep" || saved.checkpoint.phase === "waiting");

  const candidates = hasResumable && saved.candidates.length > 0
    ? saved.candidates
    : await loadCandidates(config, state.doneIssueKeys, logger);

  if (candidates.length === 0) {
    logger.log("system", "No open issues available. Nothing to do.");
    return 0;
  }

  if (!config.geminiApiKey) {
    throw new Error("GEMINI_API_KEY is not set. Run `npm run doctor` to see what is missing.");
  }

  const result = await runIssueWorkflow({
    config,
    logger,
    stateStore,
    candidates,
    doneIssueKeys: state.doneIssueKeys,
  });

  if (result.status === "succeeded") {
    const summary = result.accepted
      ? `FIXED ${result.issueKey} -> ${result.prUrl}`
      : `REJECTED ${result.issueKey}: ${result.reason}`;
    logger.log("system", `Cycle complete: ${summary}`);
    return 0;
  }

  logger.log("system", `Cycle failed for ${result.issueKey}: ${result.error}`);
  return 1;
}

async function cmdDoctor(): Promise<number> {
  const config = loadConfig();
  const result = await runDoctor(config);
  process.stdout.write("Night Shift Crew Doctor\n");
  process.stdout.write(`${formatDoctorReport(result.checks)}\n`);
  if (result.ok) {
    process.stdout.write("\nAll checks passed.\n");
    return 0;
  }
  process.stdout.write("\nSome checks are missing. Fix the MISSING items above before running unattended.\n");
  return 1;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "doctor";
  let exitCode = 0;

  if (command === "once") {
    exitCode = await cmdOnce();
  } else if (command === "doctor") {
    exitCode = await cmdDoctor();
  } else if (command === "shift") {
    const config = loadConfig();
    const logger = new CrewLogger({
      runsDir: config.runsDir,
      secrets: collectSecrets(config),
    });
    const stateStore = new StateStore(config.runsDir);
    const result = await runShift({ config, logger, stateStore });
    exitCode = result.ok ? 0 : 1;
  } else if (command === "report") {
    const config = loadConfig();
    const logger = new CrewLogger({
      runsDir: config.runsDir,
      secrets: collectSecrets(config),
    });
    const stateStore = new StateStore(config.runsDir);
    const reportPath = generateMorningReport(config, stateStore, logger);
    process.stdout.write(`Generated report at ${reportPath}\n`);
    exitCode = 0;
  } else {
    process.stderr.write(`Unknown command "${command}". Usage: node src/cli.ts <once|shift|report|doctor>\n`);
    exitCode = 1;
  }

  process.exitCode = exitCode;
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${msg}\n`);
  process.exitCode = 1;
});
