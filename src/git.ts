import { spawn } from "node:child_process";
import type { DiffSummary } from "./types.ts";

export const BRANCH_PREFIX = "night-shift/";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly signal: NodeJS.Signals | null;
}

export interface RunCommandOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function runCommand(
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (exitCode: number, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve({
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        signal,
      });
    };

    const killChild = (): void => {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) {
          child.kill("SIGKILL");
        }
      }, 2000).unref();
    };

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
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
      finish(127, null);
    });

    child.on("close", (code, signal) => {
      if (options.signal) {
        options.signal.removeEventListener("abort", killChild);
      }
      finish(code ?? 1, signal);
    });
  });
}

export function branchNameForIssue(issueKey: string): string {
  const safeKey = issueKey.trim().replaceAll(/[^A-Za-z0-9._-]/g, "-");
  if (!safeKey) {
    throw new Error("Issue key cannot be empty.");
  }
  return `${BRANCH_PREFIX}${safeKey}`;
}

export function assertSafeCrewBranch(branch: string): void {
  if (!branch.startsWith(BRANCH_PREFIX) || branch === "main" || branch === "master") {
    throw new Error(`Refusing unsafe git operation on branch "${branch}".`);
  }
}

export function isForbiddenPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);

  // Tests
  if (
    /(^|\/)(tests?|__tests__)\//.test(lower) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower)
  ) {
    return true;
  }

  // Lockfiles and package manifest
  const lockfiles = new Set([
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "npm-shrinkwrap.json",
  ]);
  if (lockfiles.has(base)) {
    return true;
  }

  // Config files and CI
  if (
    lower.startsWith(".github/") ||
    base.startsWith(".env") ||
    base === "sonar-project.properties" ||
    base.startsWith("tsconfig") && base.endsWith(".json") ||
    base.includes(".config.") ||
    base.endsWith("config.json") ||
    base.startsWith(".eslintrc") ||
    base.startsWith("eslint.config") ||
    base.startsWith(".prettierrc") ||
    base.startsWith("prettier.config")
  ) {
    return true;
  }

  return false;
}

export function parseNumstat(numstatOutput: string): {
  readonly files: string[];
  readonly addedLines: number;
  readonly deletedLines: number;
} {
  const files: string[] = [];
  let addedLines = 0;
  let deletedLines = 0;

  for (const rawLine of numstatOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const added = parts[0] === "-" ? 0 : Number(parts[0]);
    const deleted = parts[1] === "-" ? 0 : Number(parts[1]);
    const file = parts.slice(2).join("\t");
    files.push(file);
    if (Number.isFinite(added)) {
      addedLines += added;
    }
    if (Number.isFinite(deleted)) {
      deletedLines += deleted;
    }
  }

  return { files, addedLines, deletedLines };
}

export async function getCurrentBranch(cwd: string): Promise<string> {
  const res = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git rev-parse failed: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

export async function isTargetRepoClean(cwd: string): Promise<boolean> {
  const res = await runCommand("git", ["status", "--porcelain"], { cwd });
  return res.exitCode === 0 && res.stdout.trim().length === 0;
}

export async function resetAndCheckoutIssueBranch(
  cwd: string,
  issueKey: string,
): Promise<string> {
  const branch = branchNameForIssue(issueKey);
  assertSafeCrewBranch(branch);

  await runCommand("git", ["reset", "--hard"], { cwd });
  await runCommand("git", ["clean", "-fd"], { cwd });

  const checkout = await runCommand("git", ["checkout", "-B", branch, "main"], { cwd });
  if (checkout.exitCode !== 0) {
    throw new Error(`Failed to create branch ${branch} from main: ${checkout.stderr.trim()}`);
  }
  return branch;
}

export async function discardIssueBranch(cwd: string, branch: string): Promise<void> {
  assertSafeCrewBranch(branch);
  await runCommand("git", ["reset", "--hard"], { cwd });
  await runCommand("git", ["clean", "-fd"], { cwd });
  const toMain = await runCommand("git", ["checkout", "main"], { cwd });
  if (toMain.exitCode !== 0) {
    throw new Error(`Failed to return to main: ${toMain.stderr.trim()}`);
  }
  await runCommand("git", ["branch", "-D", branch], { cwd });
}

export async function getWorkingDiffSummary(cwd: string): Promise<DiffSummary> {
  // Include staged, unstaged, and untracked files in diff analysis.
  const trackedNumstat = await runCommand("git", ["diff", "--numstat", "main"], { cwd });
  const untrackedRes = await runCommand(
    "git",
    ["ls-files", "--others", "--exclude-standard"],
    { cwd },
  );

  const parsed = parseNumstat(trackedNumstat.stdout);
  const files = new Set<string>(parsed.files);
  let addedLines = parsed.addedLines;
  const deletedLines = parsed.deletedLines;

  const untrackedFiles = untrackedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const file of untrackedFiles) {
    files.add(file);
    // Count lines in untracked text files conservatively via wc -l.
    const wc = await runCommand("wc", ["-l", file], { cwd });
    if (wc.exitCode === 0) {
      const count = Number.parseInt(wc.stdout.trim(), 10);
      if (Number.isFinite(count) && count > 0) {
        addedLines += count;
      } else {
        addedLines += 1;
      }
    }
  }

  const allFiles = [...files].sort((a, b) => a.localeCompare(b));
  const forbiddenFiles = allFiles.filter(isForbiddenPath);

  return {
    files: allFiles,
    addedLines,
    deletedLines,
    totalLines: addedLines + deletedLines,
    forbiddenFiles,
  };
}

export async function commitIssueBranch(
  cwd: string,
  branch: string,
  message: string,
): Promise<string> {
  assertSafeCrewBranch(branch);
  const current = await getCurrentBranch(cwd);
  if (current !== branch) {
    throw new Error(`Expected branch "${branch}" before commit, found "${current}".`);
  }

  const addRes = await runCommand("git", ["add", "-A"], { cwd });
  if (addRes.exitCode !== 0) {
    throw new Error(`git add failed: ${addRes.stderr.trim()}`);
  }

  const statusRes = await runCommand("git", ["status", "--porcelain"], { cwd });
  if (statusRes.stdout.trim().length > 0) {
    const commitRes = await runCommand("git", ["commit", "-m", message], { cwd });
    if (commitRes.exitCode !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr.trim()}`);
    }
  }

  const shaRes = await runCommand("git", ["rev-parse", "HEAD"], { cwd });
  if (shaRes.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${shaRes.stderr.trim()}`);
  }
  return shaRes.stdout.trim();
}

export async function pushIssueBranch(cwd: string, branch: string): Promise<void> {
  assertSafeCrewBranch(branch);
  const pushRes = await runCommand(
    "git",
    ["push", "--force-with-lease", "-u", "origin", branch],
    { cwd },
  );
  if (pushRes.exitCode !== 0) {
    throw new Error(`git push failed for ${branch}: ${pushRes.stderr.trim()}`);
  }
}
