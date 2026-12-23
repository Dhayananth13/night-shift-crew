import { ensureDir, formatIsoWithOffset } from "./fs-utils.ts";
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

export async function runShift(options?: ShiftOptions): Promise<{ ok: boolean; error?: string }> {
  const config = options?.config ?? (await import("./config.ts")).loadConfig();
  const logger = options?.logger ?? new CrewLogger({ runsDir: config.runsDir });
  const stateStore = options?.stateStore ?? new StateStore(config.runsDir);
  const nowFn = options?.now ?? (() => new Date());
  const sleepFn = options?.sleep ?? defaultSleep;
  const exitFn = options?.exitFn ?? ((code: number) => {
    process.exitCode = code;
  });

  let state = stateStore.loadState();
  const nowTime = nowFn().getTime();
  let shiftStartTime: number;
  if (!state.shiftStartedAt) {
    const startIso = formatIsoWithOffset(nowFn());
    state = stateStore.updateState((curr) => ({
      ...curr,
      shiftStartedAt: startIso,
    }));
    shiftStartTime = nowFn().getTime();
  } else {
    shiftStartTime = new Date(state.shiftStartedAt).getTime();
    if (Number.isNaN(shiftStartTime)) {
      shiftStartTime = nowTime;
    }
    logger.log("system", `Resuming shift started at ${state.shiftStartedAt}`);
  }

  const shiftDurationMs = config.shiftHours * 3600 * 1000;
  const issueIntervalMs = Math.max(1, config.issueIntervalMin) * 60 * 1000;
  const heartbeatIntervalMs = config.heartbeatIntervalMin * 60 * 1000;
  const reportIntervalMs = (config.reportIntervalMin || 60) * 60 * 1000;
  const failureCooldownMs = config.failureCooldownMin * 60 * 1000;

  let lastHeartbeatTime = nowFn().getTime();
  let lastReportTime = nowFn().getTime();
  let consecutiveFailures = state.consecutiveFailures;
  let running = true;
  let abortController = new AbortController();

  const handleSignal = (signal: string) => {
    if (!running) return;
    running = false;
    abortController.abort();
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

  const interruptibleSleep = async (totalMs: number): Promise<boolean> => {
    const sliceMs = 30000;
    let elapsed = 0;
    const effectiveTotal = Math.max(totalMs, 30000);
    while (elapsed < effectiveTotal && running) {
      const step = Math.min(sliceMs, effectiveTotal - elapsed);
      await sleepFn(step);
      elapsed += step;

      const currentTime = nowFn().getTime();
      const shiftElapsed = currentTime - shiftStartTime;

      if (currentTime - lastHeartbeatTime >= heartbeatIntervalMs) {
        logger.log("system", `Heartbeat: shift active, elapsed ${Math.round(shiftElapsed / 1000)}s`);
        lastHeartbeatTime = currentTime;
      }

      if (currentTime - lastReportTime >= reportIntervalMs) {
        try {
          generateMorningReport(config, stateStore, logger);
          stateStore.updateState((curr) => ({ ...curr, lastReportAt: formatIsoWithOffset(nowFn()) }));
          lastReportTime = currentTime;
        } catch (err) {
          logger.log("report", `Failed to generate periodic report: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (shiftElapsed >= shiftDurationMs) {
        logger.log("system", `Shift completed after ${config.shiftHours} hours.`);
        running = false;
        return false;
      }
    }
    return running;
  };

  try {
    logger.log("system", `Night Shift Crew starting shift (duration: ${config.shiftHours}h)`);

    while (running) {
      const cycleStart = nowFn().getTime();
      const shiftElapsed = cycleStart - shiftStartTime;
      if (shiftElapsed >= shiftDurationMs) {
        logger.log("system", `Shift completed after ${config.shiftHours} hours.`);
        break;
      }

      const currentTime = nowFn().getTime();
      if (currentTime - lastHeartbeatTime >= heartbeatIntervalMs) {
        logger.log("system", `Heartbeat: shift active, elapsed ${Math.round(shiftElapsed / 1000)}s`);
        lastHeartbeatTime = currentTime;
      }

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
          } catch {
            // ignore individual PR gate check failures
          }
        }
      } catch {
        // ignore
      }

      // Check failure cooldown
      const freshState = stateStore.loadState();
      consecutiveFailures = freshState.consecutiveFailures;
      if (consecutiveFailures >= config.failureThreshold) {
        logger.log("system", `Failure threshold (${config.failureThreshold}) reached. Cooling down for ${config.failureCooldownMin} minutes.`);
        const cooled = await interruptibleSleep(failureCooldownMs);
        if (!cooled) break;
        stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: 0 }));
        consecutiveFailures = 0;
      }

      if (!running) break;

      // Run issue cycle
      try {
        const savedCheckpoint = stateStore.loadCheckpoint();
        const hasResumable = savedCheckpoint !== null &&
          (savedCheckpoint.checkpoint.phase === "after_superstep" || savedCheckpoint.checkpoint.phase === "waiting");

        let candidates: readonly SonarIssue[] = [];
        if (hasResumable && savedCheckpoint.candidates.length > 0) {
          candidates = savedCheckpoint.candidates;
          logger.log("system", `Resuming unfinished checkpoint for issue ${savedCheckpoint.issueKey}`);
        } else {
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
            logger.log("sonarqube", "No open issues left. Re-poll waiting...");
            const continued = await interruptibleSleep(Math.max(issueIntervalMs, 30000));
            if (!continued) break;
            continue;
          }
        }

        if (!config.geminiApiKey) {
          logger.log("system", "GEMINI_API_KEY is not set. Cannot run issue workflow.");
          const continued = await interruptibleSleep(Math.max(issueIntervalMs, 30000));
          if (!continued) break;
          continue;
        }

        const heartbeatTimer = setInterval(() => {
          const el = Math.round((nowFn().getTime() - shiftStartTime) / 1000);
          logger.log("system", `Heartbeat during workflow execution: elapsed ${el}s`);
        }, heartbeatIntervalMs);

        let workflowResult;
        try {
          workflowResult = await runIssueWorkflow({
            config,
            logger,
            stateStore,
            candidates,
            doneIssueKeys: freshState.doneIssueKeys,
            signal: abortController.signal,
          });
        } finally {
          clearInterval(heartbeatTimer);
        }

        if (workflowResult.status === "succeeded") {
          logger.log("system", `Cycle succeeded for ${workflowResult.issueKey}`);
        } else {
          logger.log("system", `Cycle failed for ${workflowResult.issueKey}: ${workflowResult.error}`);
        }
      } catch (cycleError) {
        logger.log("system", `Caught error in shift cycle: ${cycleError instanceof Error ? cycleError.message : String(cycleError)}`);
        stateStore.updateState((curr) => ({ ...curr, consecutiveFailures: curr.consecutiveFailures + 1 }));
      }

      if (!running) break;

      const elapsedCycle = nowFn().getTime() - cycleStart;
      const remainingInterval = issueIntervalMs - elapsedCycle;
      if (remainingInterval > 0) {
        const continued = await interruptibleSleep(remainingInterval);
        if (!continued) break;
      }
    }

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
