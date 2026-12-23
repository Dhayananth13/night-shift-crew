import { ensureDir, formatIsoWithOffset, readJsonIfExists } from "./fs-utils.ts";
import { CrewLogger } from "./logger.ts";
import { fetchPullRequestQualityGate, fetchOpenSonarIssues, filterOpenIssues, loadIssuesFromFixture } from "./sonarqube.ts";
import { StateStore } from "./state.ts";
import type { CrewConfig, SonarIssue } from "./types.ts";
import { runIssueWorkflow } from "./workflow.ts";
import { generateMorningReport } from "./report.ts";

export interface ShiftOptions {
  readonly config?: CrewConfig;
  readonly logger?: CrewLogger;
  readonly stateStore?: StateStore;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly exitFn?: (code: number) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function runShift(options?: ShiftOptions): { ok: boolean; error?: string } {
  const config = options?.config ?? (await import("./config.ts")).loadConfig();
  const logger = options?.logger ?? new CrewLogger({ runsDir: config.runsDir });
  const stateStore = options?.stateStore ?? new StateStore(config.runsDir);
  const nowFn = options?.now ?? (() => new Date());
  const sleepFn = options?.sleep ?? defaultSleep;
  const exitFn = options?.exitFn ?? ((code: number) => {
    process.exitCode = code;
  });

  const startTime = nowFn();
  const startIso = formatIsoWithOffset(startTime);

  let state = stateStore.loadState();
  if (!state.shiftStartedAt) {
    state = stateStore.updateState((curr) => ({
      ...curr,
      shiftStartedAt: startIso,
    }));
  } else {
    logger.log("system", `Resuming shift started at ${state.shiftStartedAt}`);
  }

  const shiftDurationMs = config.shiftHours * 3600 * 1000;
  const issueIntervalMs = config.issueIntervalMin * 60 * 1000;
  const heartbeatIntervalMs = config.heartbeatIntervalMin * 60 * 1000;
  const reportIntervalMs = (config.reportIntervalMin || 60) * 60 * 1000;
  const failureCooldownMs = config.failureCooldownMin * 60 * 1000;

  let lastHeartbeatTime = nowFn().getTime();
  let lastReportTime = nowFn().getTime();
  let consecutiveFailures = state.consecutiveFailures;
  let running = true;

  const handleSignal = (signal: string) => {
    if (!running) return;
    running = false;
    logger.log("system", `Received ${signal}, exiting shift cleanly.`);
    try {
      generateMorningReport(config, stateStore, logger);
    } catch {
      // ignore
    }
    exitFn(0);
  };

  const sigintHandler = () => handleSignal("SIGINT");
  const sigtermHandler = () => handleSignal("SIGTERM");

  process.on("SIGINT", sigintHandler);
  process.on("SIGTERM", sigtermHandler);

  try {
    logger.log("system", `Night Shift Crew starting shift (duration: ${config.shiftHours}h)`);

    while (running) {
      const currentTime = nowFn().getTime();
      const shiftElapsed = currentTime - startTime.getTime();
      if (shiftElapsed >= shiftDurationMs) {
        logger.log("system", `Shift completed after ${config.shiftHours} hours.`);
        break;
      }

      // Check heartbeat
      if (currentTime - lastHeartbeatTime >= heartbeatIntervalMs) {
        logger.log("system", `Heartbeat: shift active, elapsed ${Math.round(shiftElapsed / 1000)}s`);
        lastHeartbeatTime = currentTime;
      }

      // Check hourly report
      if (currentTime - lastReportTime >= reportIntervalMs) {
        try {
          generateMorningReport(config, stateStore, logger);
          stateStore.updateState((curr) => ({ ...curr, lastReportAt: formatIsoWithOffset(nowFn()) }));
          lastReportTime = currentTime;
        } catch (err) {
          logger.log("report", `Failed to generate periodic report: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Check quality gate of open PRs
      try {
        const currentState = stateStore.loadState();
        for (const pr of currentState.openPrs) {
          try {
            const gate = await fetchPullRequestQualityGate({
              baseUrl: config.sonarBaseUrl,
              projectKey: config.sonarProjectKey,
              token: config.sonarToken || undefined,
              pullRequest: pr.prNumber,
            });
            if (gate && gate !== pr.gateStatus) {
              logger.log("checker", `PR #${pr.prNumber} (${pr.issueKey}) quality gate status: ${gate}`);
              stateStore.updateState((curr) => ({
                ...curr,
                openPrs: curr.openPrs.map((item) =>
                  item.prNumber === pr.prNumber ? { ...item, gateStatus: gate, lastCheckedAt: formatIsoWithOffset(nowFn()) } : item
                ),
              }));
            }
          } catch (gateErr) {
            // ignore individual PR gate check failures
          }
        }
      } catch {
        // ignore
      }

      // Check failure cooldown
      currentStateCheck: {
        const freshState = stateStore.loadState();
        consecutiveFailures = freshState.consecutiveFailures;
        if (consecutiveFailures >= config.failureThreshold) {
          logger.log("system", `Failure threshold (${config.failureThreshold}) reached. Cooling down for ${config.failureCooldownMin} minutes.`);
          await sleepFn(failureCooldownMs);
          stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: 0 }));
          consecutiveFailures = 0;
        }
      }

      // Run issue cycle
      try {
        const freshState = stateStore.loadState();
        const savedCheckpoint = stateStore.loadCheckpoint();
        const hasResumable = savedCheckpoint !== null &&
          (savedCheckpoint.checkpoint.phase === "after_superstep" || savedCheckpoint.checkpoint.phase === "waiting");

        let candidates: readonly SonarIssue[] = [];
        if (hasResumable && savedCheckpoint.candidates.length > 0) {
          candidates = savedCheckpoint.candidates;
          logger.log("system", `Resuming unfinished checkpoint for issue ${savedCheckpoint.issueKey}`);
        } else {
          // Load candidates
          let rawIssues: SonarIssue[];
          if (config.issuesFixturePath) {
            rawIssues = loadIssuesFromFixture(config.issuesFixturePath);
          } else if (config.sonarProjectKey) {
            rawIssues = await fetchOpenSonarIssues({
              baseUrl: config.sonarBaseUrl,
              projectKey: config.sonarProjectKey,
              token: config.sonarToken || undefined,
            });
          } else {
            rawIssues = [];
          }

          candidates = filterOpenIssues(rawIssues, freshState.doneIssueKeys);
          if (candidates.length === 0) {
            logger.log("sonarqube", "No open issues left. Re-polling in interval...");
            await sleepFn(issueIntervalMs);
            continue;
          }
        }

        if (!config.geminiApiKey) {
          logger.log("system", "GEMINI_API_KEY is not set. Cannot run issue workflow.");
          await sleepFn(issueIntervalMs);
          continue;
        }

        const workflowResult = await runIssueWorkflow({
          config,
          logger,
          stateStore,
          candidates,
          doneIssueKeys: freshState.doneIssueKeys,
        });

        if (workflowResult.status === "succeeded") {
          logger.log("system", `Cycle succeeded for ${workflowResult.issueKey}`);
          stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: 0 }));
        } else {
          logger.log("system", `Cycle failed for ${workflowResult.issueKey}: ${workflowResult.error}`);
          stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: curr.consecutiveFailures + 1 }));
        }
      } catch (cycleError) {
        logger.log("system", `Caught error in shift cycle: ${cycleError instanceof Error ? cycleError.message : String(cycleError)}`);
        stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: curr.consecutiveFailures + 1 }));
      }

      await sleepFn(issueIntervalMs);
    }

    // Final report at the end of shift
    try {
      generateMorningReport(config, stateStore, logger);
      logger.log("system", "Generated final morning report at end of shift.");
    } catch {
      // ignore
    }

    return { ok: true };
  } catch (error) {
    logger.log("system", `Shift terminated with error: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    process.off("SIGINT", sigintHandler);
    process.off("SIGTERM", sigtermHandler);
  }
}
