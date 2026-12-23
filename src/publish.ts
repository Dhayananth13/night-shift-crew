import {
  assertSafeCrewBranch,
  branchNameForIssue,
  commitIssueBranch,
  discardIssueBranch,
  pushIssueBranch,
  runCommand,
} from "./git.ts";
import type { CrewLogger } from "./logger.ts";
import type {
  CheckerResult,
  CrewConfig,
  PublishResult,
  SonarIssue,
} from "./types.ts";

interface GhPrInfo {
  readonly number: number;
  readonly url: string;
  readonly state: string;
}

function buildCommitMessage(issue: SonarIssue): string {
  const shortRule = issue.rule.replaceAll(/[^A-Za-z0-9:._-]/g, "");
  const shortMsg = issue.message.replaceAll(/\s+/g, " ").trim().slice(0, 72);
  return `fix(${shortRule}): ${shortMsg || "resolve SonarQube issue"} (${issue.key})`;
}

function buildPrBody(issue: SonarIssue, checker: CheckerResult): string {
  const location = issue.line !== null ? `${issue.file}:${issue.line}` : issue.file;
  const lines = [
    "Automated fix by Night Shift Crew.",
    "",
    `- **Issue**: \`${issue.key}\``,
    `- **Rule**: \`${issue.rule}\``,
    `- **Type / Severity**: ${issue.type} / ${issue.severity}`,
    `- **Location**: \`${location}\``,
    `- **Message**: ${issue.message}`,
    `- **Diff**: ${checker.diff.totalLines} lines across ${checker.diff.files.length} file(s)`,
    "",
    "### Checks passed",
    ...checker.commands.map((cmd) => `- \`${cmd.command}\` (exit ${cmd.exitCode}, ${cmd.durationMs}ms)`),
    "",
    "_Do not auto-merge: review before merging._",
  ];
  return lines.join("\n");
}

async function findExistingPr(
  config: CrewConfig,
  branch: string,
): Promise<GhPrInfo | null> {
  const res = await runCommand(
    config.ghBin,
    [
      "pr",
      "list",
      "--repo",
      config.targetRepo,
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number,url,state",
    ],
    { cwd: config.targetDir },
  );
  if (res.exitCode !== 0) {
    throw new Error(`gh pr list failed: ${res.stderr.trim()}`);
  }
  const trimmed = res.stdout.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const first = parsed[0] as Partial<GhPrInfo>;
  if (typeof first.number !== "number" || typeof first.url !== "string") {
    return null;
  }
  return {
    number: first.number,
    url: first.url,
    state: typeof first.state === "string" ? first.state : "OPEN",
  };
}

function parsePrUrlAndNumber(stdout: string): { readonly url: string; readonly number: number } {
  const match = stdout.match(/https:\/\/github\.com\/[^\s]+\/pull\/(\d+)/);
  if (!match) {
    throw new Error(`Could not parse PR URL from gh output: ${stdout.trim()}`);
  }
  return {
    url: match[0],
    number: Number.parseInt(match[1], 10),
  };
}

export async function runPublish(
  issue: SonarIssue,
  checker: CheckerResult,
  config: CrewConfig,
  logger: CrewLogger,
): Promise<PublishResult> {
  const startedAt = Date.now();
  const branch = branchNameForIssue(issue.key);
  assertSafeCrewBranch(branch);

  if (!checker.accepted) {
    await discardIssueBranch(config.targetDir, branch);
    const durationMs = Date.now() - startedAt;
    logger.log("publish", `Discarded branch ${branch} for rejected issue ${issue.key}: ${checker.reason}`);
    logger.event({
      issueKey: issue.key,
      step: "publish",
      result: "rejected",
      durationMs,
      rule: issue.rule,
      type: issue.type,
      severity: issue.severity,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      reason: checker.reason,
      failedChecks: checker.failedChecks,
    });
    return {
      action: "rejected",
      branch,
      issueKey: issue.key,
      reason: checker.reason,
      durationMs,
    };
  }

  const commitSha = await commitIssueBranch(
    config.targetDir,
    branch,
    buildCommitMessage(issue),
  );
  await pushIssueBranch(config.targetDir, branch);
  logger.log("publish", `Pushed branch ${branch} (${commitSha.slice(0, 7)})`);

  let pr = await findExistingPr(config, branch);
  let reusedPr = false;

  if (pr) {
    reusedPr = true;
    logger.log("publish", `Reusing existing PR #${pr.number} for ${branch}: ${pr.url}`);
  } else {
    const title = `fix(${issue.rule}): ${issue.message.slice(0, 60)}`.trim();
    const createRes = await runCommand(
      config.ghBin,
      [
        "pr",
        "create",
        "--repo",
        config.targetRepo,
        "--head",
        branch,
        "--base",
        "main",
        "--title",
        title,
        "--body",
        buildPrBody(issue, checker),
      ],
      { cwd: config.targetDir },
    );
    if (createRes.exitCode !== 0) {
      throw new Error(`gh pr create failed: ${createRes.stderr.trim()}`);
    }
    const created = parsePrUrlAndNumber(`${createRes.stdout}\n${createRes.stderr}`);
    pr = { number: created.number, url: created.url, state: "OPEN" };
    logger.log("publish", `Opened PR #${pr.number} for ${issue.key}: ${pr.url}`);
  }

  const durationMs = Date.now() - startedAt;
  logger.event({
    issueKey: issue.key,
    step: "publish",
    result: "fixed",
    durationMs,
    rule: issue.rule,
    type: issue.type,
    severity: issue.severity,
    file: issue.file,
    line: issue.line,
    message: issue.message,
    reason: checker.reason,
    prUrl: pr.url,
    prNumber: pr.number,
  });

  return {
    action: "published",
    branch,
    issueKey: issue.key,
    prUrl: pr.url,
    prNumber: pr.number,
    reusedPr,
    commitSha,
    reason: checker.reason,
    durationMs,
  };
}
