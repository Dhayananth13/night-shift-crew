import path from "node:path";
import type { CrewConfig } from "./types.ts";

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function parseNonNegativeNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  rootDir: string = process.cwd(),
): CrewConfig {
  const rawModel = env.GEMINI_MODEL?.trim() || "google:gemini-3.1-flash-lite";
  const geminiModel = rawModel.includes(":") ? rawModel : `google:${rawModel}`;

  return {
    rootDir,
    targetDir: path.resolve(rootDir, env.TARGET_DIR?.trim() || "work/target"),
    runsDir: path.resolve(rootDir, env.RUNS_DIR?.trim() || "runs"),
    reportsDir: path.resolve(rootDir, env.REPORTS_DIR?.trim() || "reports"),
    targetRepo: env.TARGET_REPO?.trim() || "Dhayananth13/BharathPulse-AI",
    sonarProjectKey: env.SONAR_PROJECT_KEY?.trim() || "",
    sonarToken: env.SONAR_TOKEN?.trim() || "",
    sonarBaseUrl: (env.SONAR_BASE_URL?.trim() || "https://sonarcloud.io").replace(/\/+$/, ""),
    geminiApiKey: env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || "",
    geminiModel,
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    ghBin: env.GH_BIN?.trim() || "gh",
    tirionTimeoutSec: parsePositiveNumber(env.TIRION_TIMEOUT_SEC, 600),
    shiftHours: parsePositiveNumber(env.SHIFT_HOURS, 6.25),
    issueIntervalMin: parseNonNegativeNumber(env.ISSUE_INTERVAL_MIN, 12),
    heartbeatIntervalMin: parsePositiveNumber(env.HEARTBEAT_INTERVAL_MIN, 10),
    reportIntervalMin: parsePositiveNumber(env.REPORT_INTERVAL_MIN, 60),
    failureThreshold: Math.max(1, Math.floor(parsePositiveNumber(env.FAILURE_THRESHOLD, 5))),
    failureCooldownMin: parseNonNegativeNumber(env.FAILURE_COOLDOWN_MIN, 30),
    maxDiffLines: Math.max(1, Math.floor(parsePositiveNumber(env.MAX_DIFF_LINES, 150))),
    issuesFixturePath: env.ISSUES_FIXTURE?.trim() || "",
    tirionModel: env.TIRION_MODEL?.trim() || "google/gemini-3.1-flash-lite",
  };
}

export function collectSecrets(config: CrewConfig): string[] {
  const candidates = [config.geminiApiKey, config.sonarToken];
  return candidates.filter((value) => value.length >= 4);
}
