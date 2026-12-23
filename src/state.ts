import path from "node:path";
import {
  readJsonIfExists,
  removeFileIfExists,
  writeJsonAtomic,
} from "./fs-utils.ts";
import type {
  CrewState,
  FixerPidRecord,
  IssueOutcomeRecord,
  OpenPrRecord,
  SavedCheckpoint,
} from "./types.ts";

export const MAX_FIXER_RETRIES = 3;

export function emptyState(): CrewState {
  return {
    shiftStartedAt: null,
    doneIssueKeys: [],
    retryCounts: {},
    outcomes: [],
    openPrs: [],
    consecutiveFailures: 0,
    lastReportAt: null,
  };
}

export class StateStore {
  readonly statePath: string;
  readonly checkpointPath: string;
  readonly fixerPidPath: string;

  constructor(runsDir: string) {
    this.statePath = path.join(runsDir, "state.json");
    this.checkpointPath = path.join(runsDir, "checkpoint.json");
    this.fixerPidPath = path.join(runsDir, "fixer-pid.json");
  }

  loadState(): CrewState {
    const raw = readJsonIfExists<Partial<CrewState>>(this.statePath);
    if (!raw) {
      return emptyState();
    }
    const retryCounts: Record<string, number> = {};
    if (raw.retryCounts && typeof raw.retryCounts === "object") {
      for (const [key, value] of Object.entries(raw.retryCounts)) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          retryCounts[key] = Math.floor(value);
        }
      }
    }
    return {
      shiftStartedAt: typeof raw.shiftStartedAt === "string" ? raw.shiftStartedAt : null,
      doneIssueKeys: Array.isArray(raw.doneIssueKeys) ? raw.doneIssueKeys : [],
      retryCounts,
      outcomes: Array.isArray(raw.outcomes) ? raw.outcomes : [],
      openPrs: Array.isArray(raw.openPrs) ? raw.openPrs : [],
      consecutiveFailures:
        typeof raw.consecutiveFailures === "number" && Number.isFinite(raw.consecutiveFailures)
          ? raw.consecutiveFailures
          : 0,
      lastReportAt: typeof raw.lastReportAt === "string" ? raw.lastReportAt : null,
    };
  }

  saveState(state: CrewState): void {
    writeJsonAtomic(this.statePath, state);
  }

  updateState(updater: (current: CrewState) => CrewState): CrewState {
    const next = updater(this.loadState());
    this.saveState(next);
    return next;
  }

  recordOutcome(
    outcome: IssueOutcomeRecord,
    options?: {
      readonly pr?: OpenPrRecord;
      readonly retryableFailure?: boolean;
      readonly maxRetries?: number;
    },
  ): CrewState {
    const pr = options?.pr;
    const retryableFailure = options?.retryableFailure === true && outcome.status === "failed";
    const maxRetries = options?.maxRetries ?? MAX_FIXER_RETRIES;

    return this.updateState((current) => {
      const retryCounts = { ...current.retryCounts };
      let shouldMarkDone = true;

      if (retryableFailure) {
        const nextAttempts = (retryCounts[outcome.issueKey] ?? 0) + 1;
        retryCounts[outcome.issueKey] = nextAttempts;
        shouldMarkDone = nextAttempts >= maxRetries;
      }

      const doneIssueKeys = shouldMarkDone && !current.doneIssueKeys.includes(outcome.issueKey)
        ? [...current.doneIssueKeys, outcome.issueKey]
        : current.doneIssueKeys;
      const openPrs = pr
        ? [
            ...current.openPrs.filter((item) => item.issueKey !== pr.issueKey),
            pr,
          ]
        : current.openPrs;
      const consecutiveFailures = outcome.status === "failed"
        ? current.consecutiveFailures + 1
        : 0;
      return {
        ...current,
        doneIssueKeys,
        retryCounts,
        outcomes: [...current.outcomes, outcome],
        openPrs,
        consecutiveFailures,
      };
    });
  }

  loadCheckpoint(): SavedCheckpoint | null {
    const saved = readJsonIfExists<SavedCheckpoint>(this.checkpointPath);
    if (!saved || saved.version !== 1 || !saved.checkpoint) {
      return null;
    }
    return saved;
  }

  saveCheckpoint(saved: SavedCheckpoint): void {
    writeJsonAtomic(this.checkpointPath, saved);
  }

  clearCheckpoint(): void {
    removeFileIfExists(this.checkpointPath);
  }

  loadFixerPid(): FixerPidRecord | null {
    const saved = readJsonIfExists<Partial<FixerPidRecord>>(this.fixerPidPath);
    if (
      !saved ||
      typeof saved.pid !== "number" ||
      !Number.isInteger(saved.pid) ||
      saved.pid <= 1 ||
      typeof saved.command !== "string"
    ) {
      return null;
    }
    return {
      pid: saved.pid,
      issueKey: typeof saved.issueKey === "string" ? saved.issueKey : "",
      command: saved.command,
      startedAt: typeof saved.startedAt === "string" ? saved.startedAt : "",
    };
  }

  saveFixerPid(record: FixerPidRecord): void {
    writeJsonAtomic(this.fixerPidPath, record);
  }

  clearFixerPid(): void {
    removeFileIfExists(this.fixerPidPath);
  }
}
