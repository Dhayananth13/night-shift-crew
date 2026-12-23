import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
} from "@future-agi/omega-core/workflow";

export type LogTag =
  | "system"
  | "planner"
  | "fixer"
  | "checker"
  | "publish"
  | "sonarqube"
  | "report";

export type IssueType = "VULNERABILITY" | "BUG" | "CODE_SMELL" | "SECURITY_HOTSPOT" | string;

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: IssueType;
  readonly component: string;
  readonly file: string;
  readonly line: number | null;
  readonly message: string;
  readonly status: string;
  readonly effort?: string;
  readonly tags?: readonly string[];
}

export interface CrewConfig {
  readonly rootDir: string;
  readonly targetDir: string;
  readonly runsDir: string;
  readonly reportsDir: string;
  readonly targetRepo: string;
  readonly sonarProjectKey: string;
  readonly sonarToken: string;
  readonly sonarBaseUrl: string;
  readonly geminiApiKey: string;
  readonly geminiModel: string;
  readonly tirionBin: string;
  readonly ghBin: string;
  readonly tirionTimeoutSec: number;
  readonly shiftHours: number;
  readonly issueIntervalMin: number;
  readonly heartbeatIntervalMin: number;
  readonly reportIntervalMin: number;
  readonly failureThreshold: number;
  readonly failureCooldownMin: number;
  readonly maxDiffLines: number;
  readonly issuesFixturePath: string;
  readonly tirionModel: string;
}

export interface CheckCommandResult {
  readonly command: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly outputSnippet: string;
}

export interface DiffSummary {
  readonly files: readonly string[];
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly totalLines: number;
  readonly forbiddenFiles: readonly string[];
}

export interface FixerResult {
  readonly ok: boolean;
  readonly branch: string;
  readonly issueKey: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly summary: string;
  readonly outcome?: string;
  readonly retryable?: boolean;
  readonly error?: string;
}

export interface CheckerResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly failedChecks: readonly string[];
  readonly commands: readonly CheckCommandResult[];
  readonly diff: DiffSummary;
  readonly durationMs: number;
}

export interface PublishResult {
  readonly action: "published" | "rejected";
  readonly branch: string;
  readonly issueKey: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly reusedPr?: boolean;
  readonly commitSha?: string;
  readonly reason?: string;
  readonly durationMs: number;
}

export interface OpenPrRecord {
  readonly issueKey: string;
  readonly branch: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly createdAt: string;
  readonly gateStatus?: string;
  readonly lastCheckedAt?: string;
}

export interface IssueOutcomeRecord {
  readonly issueKey: string;
  readonly rule: string;
  readonly file: string;
  readonly line: number | null;
  readonly severity: string;
  readonly type: string;
  readonly message: string;
  readonly status: "fixed" | "rejected" | "failed";
  readonly reason: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly finishedAt: string;
}

export interface CrewState {
  readonly shiftStartedAt: string | null;
  readonly doneIssueKeys: readonly string[];
  readonly retryCounts: Readonly<Record<string, number>>;
  readonly outcomes: readonly IssueOutcomeRecord[];
  readonly openPrs: readonly OpenPrRecord[];
  readonly consecutiveFailures: number;
  readonly lastReportAt: string | null;
}

export interface FixerPidRecord {
  readonly pid: number;
  readonly issueKey: string;
  readonly command: string;
  readonly startedAt: string;
}

export interface SavedCheckpoint {
  readonly version: 1;
  readonly issueKey: string;
  readonly issue: SonarIssue;
  readonly candidates: readonly SonarIssue[];
  readonly doneIssueKeys: readonly string[];
  readonly workflowRunId: string;
  readonly workflowId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly previousSteps: readonly AgentWorkflowStepResult[];
  readonly previousCheckpoints: readonly AgentWorkflowCheckpoint[];
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface CrewEvent {
  readonly ts: string;
  readonly issueKey: string;
  readonly step: string;
  readonly result: string;
  readonly durationMs: number;
  readonly rule?: string;
  readonly type?: string;
  readonly severity?: string;
  readonly file?: string;
  readonly line?: number | null;
  readonly message?: string;
  readonly reason?: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly gateStatus?: string;
  readonly failedChecks?: readonly string[];
}

export interface WorkflowIssueResult {
  readonly status: "succeeded" | "failed";
  readonly issueKey: string;
  readonly issue?: SonarIssue;
  readonly resumed: boolean;
  readonly accepted?: boolean;
  readonly retryable?: boolean;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly reason?: string;
  readonly error?: string;
}
