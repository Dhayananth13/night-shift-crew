import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  defineWorkflow,
  agentStep,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type JsonObject,
  type ModelProvider,
} from "@future-agi/omega-core";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
  AgentWorkflowStreamEvent,
} from "@future-agi/omega-core/workflow";
import { runChecker } from "./checker.ts";
import { runFixer, stopOrphanedFixer } from "./fixer.ts";
import { formatIsoWithOffset } from "./fs-utils.ts";
import type { CrewLogger } from "./logger.ts";
import {
  buildPlannerInput,
  createPlannerAgent,
  validatePlannerSelection,
} from "./planner.ts";
import { runPublish } from "./publish.ts";
import { StateStore } from "./state.ts";
import type {
  CheckerResult,
  CrewConfig,
  FixerResult,
  PublishResult,
  SavedCheckpoint,
  SonarIssue,
  WorkflowIssueResult,
} from "./types.ts";

export interface RunIssueWorkflowOptions {
  readonly config: CrewConfig;
  readonly logger: CrewLogger;
  readonly stateStore: StateStore;
  readonly candidates: readonly SonarIssue[];
  readonly doneIssueKeys: readonly string[];
  readonly provider?: ModelProvider;
  readonly signal?: AbortSignal;
  readonly onCheckpointSaved?: (saved: SavedCheckpoint) => void;
}

/** Omega hands a tool step the previous step's result as { ok, name, content }. */
function stepContent(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) {
    return {};
  }
  const obj = input as Record<string, unknown>;
  const content = obj.content;
  return typeof content === "object" && content !== null
    ? (content as Record<string, unknown>)
    : obj;
}

function requireSonarIssue(value: unknown): SonarIssue {
  const obj = value as Partial<SonarIssue> | null | undefined;
  if (typeof obj?.key !== "string" || typeof obj.rule !== "string") {
    throw new Error("The previous step did not pass on the selected issue.");
  }
  return obj as SonarIssue;
}

function asCheckerResult(value: unknown): CheckerResult {
  const obj = value as Partial<CheckerResult> | undefined;
  return {
    accepted: obj?.accepted === true,
    reason: typeof obj?.reason === "string" ? obj.reason : "Missing checker result",
    failedChecks: Array.isArray(obj?.failedChecks) ? obj.failedChecks : ["missing_checker_result"],
    commands: Array.isArray(obj?.commands) ? obj.commands : [],
    diff: obj?.diff ?? {
      files: [],
      addedLines: 0,
      deletedLines: 0,
      totalLines: 0,
      forbiddenFiles: [],
    },
    durationMs: typeof obj?.durationMs === "number" ? obj.durationMs : 0,
  };
}

function toJsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function recordPlannerEvent(
  logger: CrewLogger,
  selection: { readonly issueKey: string; readonly usedFallback: boolean },
  issue: SonarIssue,
  durationMs: number,
  plannerError?: string,
): void {
  const mode = plannerError
    ? "fallback_after_error"
    : selection.usedFallback
      ? "fallback_top_ranked"
      : "agent_selected";
  const detail = plannerError ? ` (${plannerError})` : "";
  logger.log(
    "planner",
    `Selected ${issue.key} (${issue.type}/${issue.severity} ${issue.rule}) [${mode}]${detail}`,
  );
  logger.event({
    issueKey: issue.key,
    step: "planner",
    result: mode,
    durationMs,
    rule: issue.rule,
    type: issue.type,
    severity: issue.severity,
    file: issue.file,
    line: issue.line,
    message: issue.message,
    ...(plannerError ? { reason: plannerError } : {}),
  });
}

function computeStepDurationMs(step: AgentWorkflowStepResult | undefined): number {
  if (!step) {
    return 0;
  }
  const start = Date.parse(step.startedAt);
  const end = Date.parse(step.endedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return end - start;
  }
  return 0;
}

function isResumableCheckpoint(saved: SavedCheckpoint | null): saved is SavedCheckpoint {
  if (!saved) {
    return false;
  }
  return saved.checkpoint.phase === "after_superstep" || saved.checkpoint.phase === "waiting";
}

function buildWorkflowArtifacts(
  options: {
    readonly config: CrewConfig;
    readonly logger: CrewLogger;
    readonly stateStore: StateStore;
    readonly candidates: readonly SonarIssue[];
    readonly provider: ModelProvider;
    readonly signal?: AbortSignal;
    readonly onIssueSelected: (issue: SonarIssue) => void;
    readonly onPlannerError: (detail: string) => void;
    readonly onFixerResult: (result: FixerResult) => void;
    readonly onCheckerResult: (result: CheckerResult) => void;
    readonly onPublishResult: (result: PublishResult) => void;
  },
) {
  const plannerAgent = createPlannerAgent(options.config.geminiModel);
  const topCandidate = options.candidates[0];

  const fixerTool = tool({
    name: "night_shift_fixer",
    description: "Reset branch night-shift/<issueKey> and run tirion to fix the selected issue.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const selection = validatePlannerSelection(input, options.candidates);
      const selectedIssue =
        options.candidates.find((item) => item.key === selection.issueKey) ?? topCandidate;
      options.onIssueSelected(selectedIssue);

      const fixer = await runFixer(selectedIssue, options.config, options.logger, {
        stateStore: options.stateStore,
        signal: options.signal,
      });
      options.onFixerResult(fixer);

      if (!fixer.ok) {
        throw new Error(`Fixer failed for ${selectedIssue.key}: ${fixer.error ?? `exit ${fixer.exitCode}`}`);
      }

      return toJsonObject({
        issue: selectedIssue,
        fixer,
      });
    },
  });

  const checkerTool = tool({
    name: "night_shift_checker",
    description: "Run lint, test, build and diff checks. Rejects on non-zero exit codes or policy violations.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const raw = stepContent(input);
      const issue = requireSonarIssue(raw.issue);
      options.onIssueSelected(issue);

      const checker = await runChecker(issue, options.config, options.logger, options.signal);
      options.onCheckerResult(checker);

      return toJsonObject({
        issue,
        fixer: raw.fixer,
        checker,
      });
    },
  });

  const publishTool = tool({
    name: "night_shift_publish",
    description: "If accepted, commit, push branch, and open or reuse a PR. If rejected, discard branch.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (input) => {
      const raw = stepContent(input);
      const issue = requireSonarIssue(raw.issue);
      const checker = asCheckerResult(raw.checker);
      options.onIssueSelected(issue);

      const publish = await runPublish(issue, checker, options.config, options.logger);
      options.onPublishResult(publish);

      return toJsonObject({
        issue,
        checker,
        publish,
      });
    },
  });

  const workflowDef = defineWorkflow({
    id: "night-shift-issue-workflow",
    name: "Night Shift Issue Workflow",
    steps: [
      inputStep("input"),
      agentStep("planner", plannerAgent, {
        inputFrom: "input.plannerPrompt",
        onError: (stepError) => {
          const detail = stepError.code
            ? `${stepError.name}:${stepError.code}`
            : stepError.name;
          options.onPlannerError(detail);
          return {
            update: {
              content: JSON.stringify({
                issueKey: topCandidate.key,
                reason: `fallback after planner error (${detail})`,
              }),
              plannerError: detail,
            },
          };
        },
      }),
      toolStep("fixer", fixerTool),
      toolStep("checker", checkerTool),
      toolStep("publish", publishTool),
      outputStep("output"),
    ],
  });

  const providers = new ProviderRegistry();
  providers.register(options.provider);

  const tools = new ToolRegistry();
  tools.register(fixerTool);
  tools.register(checkerTool);
  tools.register(publishTool);

  const runtime = new OmegaRuntime({ providers, tools });

  return { plannerAgent, workflowDef, runtime };
}

export async function runIssueWorkflow(
  options: RunIssueWorkflowOptions,
): Promise<WorkflowIssueResult> {
  const savedOnDisk = options.stateStore.loadCheckpoint();
  const resuming = isResumableCheckpoint(savedOnDisk);

  const candidates = resuming && savedOnDisk.candidates.length > 0
    ? savedOnDisk.candidates
    : options.candidates;
  const doneIssueKeys = resuming ? savedOnDisk.doneIssueKeys : options.doneIssueKeys;

  if (candidates.length === 0) {
    throw new Error("No candidate issues available for workflow run.");
  }

  // Ensure no orphaned tirion child from a crashed prior process is still touching work/target.
  await stopOrphanedFixer(options.stateStore, options.config.tirionBin, options.logger);

  const provider = options.provider ?? createProviderFromModel(options.config.geminiModel, {
    apiKey: options.config.geminiApiKey,
  });

  let activeIssue: SonarIssue = resuming ? savedOnDisk.issue : candidates[0];
  let plannerError: string | undefined;
  let lastFixer: FixerResult | undefined;
  let lastChecker: CheckerResult | undefined;
  let lastPublish: PublishResult | undefined;
  const recordedSteps: AgentWorkflowStepResult[] = resuming
    ? [...savedOnDisk.previousSteps]
    : [];
  const recordedCheckpoints: AgentWorkflowCheckpoint[] = resuming
    ? [...savedOnDisk.previousCheckpoints]
    : [];
  const startedAt = resuming ? savedOnDisk.startedAt : formatIsoWithOffset();

  const { plannerAgent, workflowDef, runtime } = buildWorkflowArtifacts({
    config: options.config,
    logger: options.logger,
    stateStore: options.stateStore,
    candidates,
    provider,
    signal: options.signal,
    onIssueSelected: (issue) => {
      activeIssue = issue;
    },
    onPlannerError: (detail) => {
      plannerError = detail;
    },
    onFixerResult: (result) => {
      lastFixer = result;
    },
    onCheckerResult: (result) => {
      lastChecker = result;
    },
    onPublishResult: (result) => {
      lastPublish = result;
    },
  });

  const onEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind === "workflow.step.finished" && event.step) {
      recordedSteps.push(event.step);
      if (event.step.nodeId === "planner") {
        const selection = validatePlannerSelection(event.step.output, candidates);
        activeIssue = candidates.find((item) => item.key === selection.issueKey) ?? candidates[0];
        recordPlannerEvent(
          options.logger,
          selection,
          activeIssue,
          computeStepDurationMs(event.step),
          plannerError,
        );
      }
      return;
    }

    if (event.kind === "workflow.checkpointed" && event.checkpoint) {
      recordedCheckpoints.push(event.checkpoint);
      const snapshot: SavedCheckpoint = {
        version: 1,
        issueKey: activeIssue.key,
        issue: activeIssue,
        candidates,
        doneIssueKeys,
        workflowRunId: event.workflowRunId,
        workflowId: event.workflowId,
        checkpoint: event.checkpoint,
        previousSteps: recordedSteps,
        previousCheckpoints: recordedCheckpoints,
        startedAt,
        updatedAt: formatIsoWithOffset(),
      };
      options.stateStore.saveCheckpoint(snapshot);
      options.onCheckpointSaved?.(snapshot);
    }
  };

  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [plannerAgent.spec],
    onEvent,
    journal: false,
  });

  const plannerPrompt = buildPlannerInput(candidates, doneIssueKeys);
  const runInput = {
    input: toJsonObject({
      plannerPrompt,
      candidates,
      doneIssueKeys,
    }),
    signal: options.signal,
  };

  if (resuming) {
    options.logger.log(
      "system",
      `Resuming unfinished workflow for ${activeIssue.key} from checkpoint ${savedOnDisk.checkpoint.id} (next: ${savedOnDisk.checkpoint.nextNodeIds.join(",") || "none"})`,
    );
    options.logger.event({
      issueKey: activeIssue.key,
      step: "system",
      result: "resumed",
      durationMs: 0,
      rule: activeIssue.rule,
      file: activeIssue.file,
      line: activeIssue.line,
      message: `Resumed from checkpoint ${savedOnDisk.checkpoint.id}`,
    });
  } else {
    options.logger.log("system", `Starting workflow with ${candidates.length} open issue candidate(s)`);
  }

  let runResult;
  try {
    runResult = resuming
      ? await runner.resume(workflowDef.workflow, runInput, {
          checkpoint: savedOnDisk.checkpoint,
          previousSteps: savedOnDisk.previousSteps,
          previousCheckpoints: savedOnDisk.previousCheckpoints,
          runId: savedOnDisk.workflowRunId,
        })
      : await runner.run(workflowDef.workflow, runInput);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const isAborted = options.signal?.aborted === true;
    if (isAborted) {
      options.logger.log("system", `Workflow for ${activeIssue.key} aborted by signal; keeping checkpoint for resume.`);
      return {
        status: "failed",
        issueKey: activeIssue.key,
        issue: activeIssue,
        resumed: resuming,
        retryable: true,
        error: "aborted",
      };
    }
    const retryable = lastFixer?.retryable === true;
    options.stateStore.clearCheckpoint();
    options.stateStore.recordOutcome(
      {
        issueKey: activeIssue.key,
        rule: activeIssue.rule,
        file: activeIssue.file,
        line: activeIssue.line,
        severity: activeIssue.severity,
        type: activeIssue.type,
        message: activeIssue.message,
        status: "failed",
        reason: errMsg.slice(0, 300),
        finishedAt: formatIsoWithOffset(),
      },
      { retryableFailure: retryable },
    );
    options.logger.log(
      "system",
      `Workflow error for ${activeIssue.key}${retryable ? " (will retry later)" : ""}: ${errMsg}`,
    );
    return {
      status: "failed",
      issueKey: activeIssue.key,
      issue: activeIssue,
      resumed: resuming,
      retryable,
      error: errMsg,
    };
  }

  // Clear active checkpoint once workflow reaches a terminal state.
  options.stateStore.clearCheckpoint();

  if (runResult.status !== "succeeded") {
    const lastFailed = [...runResult.steps].reverse().find((s) => s.status === "failed");
    const reason = lastFailed?.error ?? lastFixer?.error ?? `workflow ended with status ${runResult.status}`;
    const retryable = lastFixer?.retryable === true;
    options.stateStore.recordOutcome(
      {
        issueKey: activeIssue.key,
        rule: activeIssue.rule,
        file: activeIssue.file,
        line: activeIssue.line,
        severity: activeIssue.severity,
        type: activeIssue.type,
        message: activeIssue.message,
        status: "failed",
        reason: reason.slice(0, 300),
        finishedAt: formatIsoWithOffset(),
      },
      { retryableFailure: retryable },
    );
    options.logger.log(
      "system",
      `Workflow failed for ${activeIssue.key}${retryable ? " (will retry later)" : ""}: ${reason}`,
    );
    return {
      status: "failed",
      issueKey: activeIssue.key,
      issue: activeIssue,
      resumed: resuming,
      retryable,
      error: reason,
    };
  }

  const accepted = lastPublish?.action === "published";
  const prRecord = accepted && lastPublish?.prUrl && lastPublish.prNumber !== undefined
    ? {
        issueKey: activeIssue.key,
        branch: lastPublish.branch,
        prNumber: lastPublish.prNumber,
        prUrl: lastPublish.prUrl,
        createdAt: formatIsoWithOffset(),
      }
    : undefined;

  options.stateStore.recordOutcome(
    {
      issueKey: activeIssue.key,
      rule: activeIssue.rule,
      file: activeIssue.file,
      line: activeIssue.line,
      severity: activeIssue.severity,
      type: activeIssue.type,
      message: activeIssue.message,
      status: accepted ? "fixed" : "rejected",
      reason: lastPublish?.reason ?? lastChecker?.reason ?? "completed",
      ...(prRecord ? { prUrl: prRecord.prUrl, prNumber: prRecord.prNumber } : {}),
      finishedAt: formatIsoWithOffset(),
    },
    { pr: prRecord },
  );

  return {
    status: "succeeded",
    issueKey: activeIssue.key,
    issue: activeIssue,
    resumed: resuming,
    accepted,
    ...(prRecord ? { prUrl: prRecord.prUrl, prNumber: prRecord.prNumber } : {}),
    reason: lastPublish?.reason ?? lastChecker?.reason,
  };
}
