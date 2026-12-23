import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureDir, formatIsoWithOffset } from "./fs-utils.ts";
import { resetAndCheckoutIssueBranch, runCommand } from "./git.ts";
import type { CrewLogger } from "./logger.ts";
import type { StateStore } from "./state.ts";
import type { CrewConfig, FixerResult, SonarIssue } from "./types.ts";

const SUCCESS_OUTCOMES = new Set(["ok", "success", "succeeded", "completed", "done"]);
const RETRYABLE_EXIT_CODES = new Set([75, 143]);
const RETRYABLE_PATTERN =
  /\b(429|quota|rate[ _-]?limit|resource_exhausted|econnreset|etimedout|enotfound|eai_again|network|timed out|timeout|temporar(?:y|ily) unavailable)\b/i;

export interface ParsedTirionResult {
  readonly finalText: string;
  readonly outcome: string;
  readonly isFailureOutcome: boolean;
}

export function buildFixerPrompt(issue: SonarIssue): string {
  const location = issue.line !== null ? `${issue.file}:${issue.line}` : issue.file;
  return [
    "Fix this single SonarQube issue in the repository.",
    "",
    `Issue key: ${issue.key}`,
    `Type: ${issue.type}`,
    `Severity: ${issue.severity}`,
    `Rule: ${issue.rule}`,
    `Location: ${location}`,
    `Message: ${issue.message}`,
    "",
    "Rules:",
    "- Make the smallest possible change that fixes the real cause of this issue.",
    "- Never hide the warning: no renaming to dodge the rule, no suppression comments, no NOSONAR.",
    "- If it cannot be fixed safely in code, change nothing and say why.",
    "- Do not refactor unrelated code.",
    "- Do not edit tests, config files, package.json, or lockfiles.",
    "- Keep changes well under 150 lines.",
    "- Do not commit or push; leave the changes in the working tree.",
    "",
  ].join("\n");
}

export function parseTirionResultJson(stdout: string): ParsedTirionResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { finalText: "", outcome: "", isFailureOutcome: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      final_text?: unknown;
      outcome?: unknown;
      summary?: unknown;
      result?: unknown;
      message?: unknown;
    };
    const finalText = typeof parsed.final_text === "string"
      ? parsed.final_text.trim()
      : typeof parsed.summary === "string"
        ? parsed.summary.trim()
        : typeof parsed.message === "string"
          ? parsed.message.trim()
          : typeof parsed.result === "string"
            ? parsed.result.trim()
            : "";
    const outcome = typeof parsed.outcome === "string" ? parsed.outcome.trim() : "";
    const isFailureOutcome =
      outcome.length > 0 && !SUCCESS_OUTCOMES.has(outcome.toLowerCase());
    return { finalText, outcome, isFailureOutcome };
  } catch {
    return {
      finalText: trimmed.replaceAll(/\s+/g, " ").slice(0, 300),
      outcome: "",
      isFailureOutcome: false,
    };
  }
}

export function isRetryableFixerFailure(
  exitCode: number,
  outcome: string,
  errorText: string,
): boolean {
  if (RETRYABLE_EXIT_CODES.has(exitCode)) {
    return true;
  }
  const combined = `${outcome}\n${errorText}`;
  return RETRYABLE_PATTERN.test(combined);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function matchesTirionCommand(commandLine: string, expectedBin: string): boolean {
  const lower = commandLine.toLowerCase();
  if (!lower.trim()) {
    return false;
  }
  const expectedBase = path.basename(expectedBin).toLowerCase();
  if (lower.includes("tirion")) {
    return true;
  }
  if (expectedBin.trim().length > 0 && lower.includes(expectedBin.trim().toLowerCase())) {
    return true;
  }
  if (expectedBase.length > 0 && lower.includes(expectedBase)) {
    return true;
  }
  return false;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function stopOrphanedFixer(
  stateStore: StateStore,
  expectedBin: string,
  logger: CrewLogger,
): Promise<boolean> {
  const record = stateStore.loadFixerPid();
  if (!record) {
    return false;
  }

  if (!isProcessAlive(record.pid)) {
    stateStore.clearFixerPid();
    return false;
  }

  const psRes = await runCommand("ps", ["-p", String(record.pid), "-o", "command="], {
    cwd: process.cwd(),
    timeoutMs: 5000,
  });
  const cmdLine = psRes.stdout.trim();
  const isMatch =
    psRes.exitCode === 0 &&
    (matchesTirionCommand(cmdLine, record.command) || matchesTirionCommand(cmdLine, expectedBin));

  if (!isMatch) {
    logger.log(
      "fixer",
      `Clearing stale fixer PID ${record.pid} (running command does not match tirion)`,
    );
    stateStore.clearFixerPid();
    return false;
  }

  logger.log("fixer", `Stopping orphaned tirion process pid=${record.pid} (issue ${record.issueKey})`);
  try {
    process.kill(record.pid, "SIGTERM");
  } catch {
    stateStore.clearFixerPid();
    return false;
  }

  for (let i = 0; i < 20; i += 1) {
    if (!isProcessAlive(record.pid)) {
      stateStore.clearFixerPid();
      logger.log("fixer", `Stopped orphaned tirion process pid=${record.pid}`);
      return true;
    }
    await sleepMs(100);
  }

  try {
    process.kill(record.pid, "SIGKILL");
  } catch {
    // Already exited.
  }
  for (let i = 0; i < 10; i += 1) {
    if (!isProcessAlive(record.pid)) {
      break;
    }
    await sleepMs(50);
  }
  stateStore.clearFixerPid();
  logger.log("fixer", `Force-stopped orphaned tirion process pid=${record.pid}`);
  return true;
}

function runTirionProcess(
  bin: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly issueKey: string;
    readonly stateStore?: StateStore;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (typeof child.pid === "number" && options.stateStore) {
      options.stateStore.saveFixerPid({
        pid: child.pid,
        issueKey: options.issueKey,
        command: bin,
        startedAt: formatIsoWithOffset(),
      });
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", killChild);
      }
      options.stateStore?.clearFixerPid();
    };

    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ exitCode, stdout, stderr, timedOut });
    };

    const killChild = (): void => {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) {
          child.kill("SIGKILL");
        }
      }, 2000).unref();
    };

    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stderr += `\nCommand timed out after ${options.timeoutMs}ms`;
        killChild();
      }, options.timeoutMs);
      timer.unref();
    }

    if (options.signal) {
      if (options.signal.aborted) {
        killChild();
      } else {
        options.signal.addEventListener("abort", killChild, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err: Error) => {
      stderr += err.message;
      finish(127);
    });

    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
}

export async function runFixer(
  issue: SonarIssue,
  config: CrewConfig,
  logger: CrewLogger,
  options?: {
    readonly stateStore?: StateStore;
    readonly signal?: AbortSignal;
  },
): Promise<FixerResult> {
  const startedAt = Date.now();
  if (options?.stateStore) {
    await stopOrphanedFixer(options.stateStore, config.tirionBin, logger);
  }

  const branch = await resetAndCheckoutIssueBranch(config.targetDir, issue.key);
  logger.log(
    "fixer",
    `Reset branch ${branch} from main for issue ${issue.key} (${issue.file}:${issue.line ?? "?"})`,
  );

  const promptsRoot = path.join(config.rootDir, ".omega", "prompts");
  ensureDir(promptsRoot);
  const promptDir = mkdtempSync(path.join(promptsRoot, "run-"));
  const promptFile = path.join(promptDir, "prompt.txt");
  writeFileSync(promptFile, buildFixerPrompt(issue), "utf8");

  try {
    const args = [
      "--cd",
      config.targetDir,
      "--build-provider-profile",
      "google",
      "--build-base-model",
      config.tirionModel,
      "--prompt",
      `@${promptFile}`,
      "--format",
      "result-json",
      "--timeout",
      String(config.tirionTimeoutSec),
    ];

    logger.log("fixer", `Running ${config.tirionBin} for ${issue.key} (${issue.rule})`);
    const result = await runTirionProcess(config.tirionBin, args, {
      cwd: config.rootDir,
      timeoutMs: (config.tirionTimeoutSec + 30) * 1000,
      issueKey: issue.key,
      stateStore: options?.stateStore,
      signal: options?.signal,
    });
    const durationMs = Date.now() - startedAt;
    const parsed = parseTirionResultJson(result.stdout);

    const failed = result.exitCode !== 0 || result.timedOut || parsed.isFailureOutcome;
    if (failed) {
      const errorText = [
        parsed.outcome ? `outcome=${parsed.outcome}` : "",
        result.stderr.trim(),
        parsed.finalText,
        result.exitCode !== 0 ? `exit code ${result.exitCode}` : "",
      ]
        .filter((part) => part.length > 0)
        .join("; ")
        .slice(0, 500);
      const retryable =
        result.timedOut || isRetryableFixerFailure(result.exitCode, parsed.outcome, errorText);

      logger.log(
        "fixer",
        `Fixer failed for ${issue.key} (exit ${result.exitCode}${retryable ? ", retryable" : ""}): ${errorText.slice(0, 200)}`,
      );
      logger.event({
        issueKey: issue.key,
        step: "fixer",
        result: retryable ? "retryable_failure" : "failed",
        durationMs,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        reason: errorText.slice(0, 300),
      });
      return {
        ok: false,
        branch,
        issueKey: issue.key,
        exitCode: result.exitCode,
        durationMs,
        summary: parsed.finalText.slice(0, 300),
        ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
        retryable,
        error: errorText,
      };
    }

    const summary = (parsed.finalText || parsed.outcome || "tirion completed").slice(0, 300);
    logger.log("fixer", `Fixer completed for ${issue.key} in ${durationMs}ms: ${summary}`);
    logger.event({
      issueKey: issue.key,
      step: "fixer",
      result: "ok",
      durationMs,
      rule: issue.rule,
      file: issue.file,
      line: issue.line,
      message: summary,
    });

    return {
      ok: true,
      branch,
      issueKey: issue.key,
      exitCode: 0,
      durationMs,
      summary,
      ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
    };
  } finally {
    rmSync(promptDir, { recursive: true, force: true });
  }
}
