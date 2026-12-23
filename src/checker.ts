import { getWorkingDiffSummary, runCommand } from "./git.ts";
import type { CrewLogger } from "./logger.ts";
import type {
  CheckCommandResult,
  CheckerResult,
  CrewConfig,
  SonarIssue,
} from "./types.ts";

const CHECK_SCRIPTS = ["lint", "test", "build"] as const;

function snippetOf(stdout: string, stderr: string): string {
  const combined = `${stdout}\n${stderr}`.trim();
  return combined.replaceAll(/\s+/g, " ").slice(0, 400);
}

export async function runChecker(
  issue: SonarIssue,
  config: CrewConfig,
  logger: CrewLogger,
  signal?: AbortSignal,
): Promise<CheckerResult> {
  const startedAt = Date.now();
  const failedChecks: string[] = [];
  const commands: CheckCommandResult[] = [];

  logger.log("checker", `Checking ${issue.key} in ${config.targetDir}`);

  const diff = await getWorkingDiffSummary(config.targetDir);
  if (diff.files.length === 0 || diff.totalLines === 0) {
    failedChecks.push("diff_empty");
  }
  if (diff.forbiddenFiles.length > 0) {
    failedChecks.push(`forbidden_files:${diff.forbiddenFiles.join(",")}`);
  }
  if (diff.totalLines > config.maxDiffLines) {
    failedChecks.push(`diff_too_large:${diff.totalLines}>${config.maxDiffLines}`);
  }

  for (const script of CHECK_SCRIPTS) {
    const res = await runCommand("npm", ["run", script], {
      cwd: config.targetDir,
      timeoutMs: 300_000,
      signal,
    });
    const record: CheckCommandResult = {
      command: `npm run ${script}`,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      outputSnippet: snippetOf(res.stdout, res.stderr),
    };
    commands.push(record);
    if (res.exitCode !== 0) {
      failedChecks.push(`npm_run_${script}:exit_${res.exitCode}`);
    }
    logger.log(
      "checker",
      `${issue.key} npm run ${script} -> exit ${res.exitCode} (${res.durationMs}ms)`,
    );
  }

  const accepted = failedChecks.length === 0;
  const reason = accepted
    ? `Passed lint, test, build (${diff.totalLines} lines across ${diff.files.length} file(s))`
    : `Rejected: ${failedChecks.join("; ")}`;
  const durationMs = Date.now() - startedAt;

  logger.log("checker", `${issue.key} ${reason}`);
  logger.event({
    issueKey: issue.key,
    step: "checker",
    result: accepted ? "accepted" : "rejected",
    durationMs,
    rule: issue.rule,
    file: issue.file,
    line: issue.line,
    reason,
    ...(failedChecks.length > 0 ? { failedChecks } : {}),
  });

  return {
    accepted,
    reason,
    failedChecks,
    commands,
    diff,
    durationMs,
  };
}
