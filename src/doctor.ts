import { createProviderFromModel } from "@future-agi/omega-core";
import { existsSync } from "node:fs";
import path from "node:path";
import { getCurrentBranch, isTargetRepoClean, runCommand } from "./git.ts";
import { fetchOpenSonarIssues } from "./sonarqube.ts";
import type { CrewConfig } from "./types.ts";

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DoctorOptions {
  readonly fetchFn?: typeof fetch;
  readonly modelProbe?: (config: CrewConfig) => Promise<{ readonly ok: boolean; readonly detail: string }>;
}

async function defaultModelProbe(
  config: CrewConfig,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  try {
    const provider = createProviderFromModel(config.geminiModel, {
      apiKey: config.geminiApiKey,
      timeoutMs: 20_000,
    });
    const response = await provider.generate({
      model: config.geminiModel,
      messages: [{ role: "user", content: "Reply with OK only." }],
      maxOutputTokens: 16,
    } as any);
    const text = typeof response.content === "string"
      ? response.content.trim()
      : "response received";
    return {
      ok: true,
      detail: `live call succeeded (${config.geminiModel}: ${text.slice(0, 40) || "ok"})`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      detail: `live call failed (${config.geminiModel}): ${msg.slice(0, 200)}`,
    };
  }
}

export async function runDoctor(
  config: CrewConfig,
  options: DoctorOptions = {},
): Promise<{ readonly ok: boolean; readonly checks: readonly DoctorCheck[] }> {
  const checks: DoctorCheck[] = [];
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const modelProbe = options.modelProbe ?? defaultModelProbe;

  // 1. Node version >= 22.18
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  checks.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk
      ? `v${process.versions.node}`
      : `v${process.versions.node} (requires >= 22.18.0)`,
  });

  // 2. tirion CLI
  const tirionRes = await runCommand(config.tirionBin, ["--version"], { cwd: config.rootDir });
  checks.push({
    name: "tirion",
    ok: tirionRes.exitCode === 0,
    detail: tirionRes.exitCode === 0
      ? (tirionRes.stdout.trim() || config.tirionBin)
      : `missing or failed (${config.tirionBin}): install Tirion or set TIRION_BIN`,
  });

  // 3. gh CLI login
  const ghRes = await runCommand(config.ghBin, ["auth", "status"], { cwd: config.rootDir });
  checks.push({
    name: "gh auth",
    ok: ghRes.exitCode === 0,
    detail: ghRes.exitCode === 0
      ? "authenticated"
      : "not authenticated: run `gh auth login`",
  });

  // 4. GEMINI_API_KEY + tiny live model call
  if (config.geminiApiKey.length === 0) {
    checks.push({
      name: "GEMINI_API_KEY",
      ok: false,
      detail: "missing in .env (required for Omega google provider agents)",
    });
    checks.push({
      name: "gemini model",
      ok: false,
      detail: `skipped (GEMINI_API_KEY not set; default ${config.geminiModel})`,
    });
  } else {
    checks.push({
      name: "GEMINI_API_KEY",
      ok: true,
      detail: `set (model: ${config.geminiModel})`,
    });
    const probe = await modelProbe(config);
    checks.push({
      name: "gemini model",
      ok: probe.ok,
      detail: probe.detail,
    });
  }

  // 5. SONAR_PROJECT_KEY + SonarCloud access
  if (config.sonarProjectKey.length === 0) {
    checks.push({
      name: "SONAR_PROJECT_KEY",
      ok: false,
      detail: "missing in .env (import the project in SonarCloud and set SONAR_PROJECT_KEY)",
    });
    checks.push({
      name: "sonarqube access",
      ok: false,
      detail: "skipped (SONAR_PROJECT_KEY not set)",
    });
  } else {
    checks.push({
      name: "SONAR_PROJECT_KEY",
      ok: true,
      detail: config.sonarProjectKey,
    });
    try {
      const issues = await fetchOpenSonarIssues({
        baseUrl: config.sonarBaseUrl,
        projectKey: config.sonarProjectKey,
        token: config.sonarToken || undefined,
        fetchFn,
        maxRetries: 1,
        baseDelayMs: 200,
      });
      checks.push({
        name: "sonarqube access",
        ok: true,
        detail: `reachable (${issues.length} open issue(s))`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({
        name: "sonarqube access",
        ok: false,
        detail: msg,
      });
    }
  }

  // 6. Clean target repo
  const gitDir = path.join(config.targetDir, ".git");
  if (!existsSync(gitDir)) {
    checks.push({
      name: "target repo",
      ok: false,
      detail: `not found at ${config.targetDir} (run ./setup-mac.sh)`,
    });
  } else {
    const clean = await isTargetRepoClean(config.targetDir);
    let branch = "unknown";
    try {
      branch = await getCurrentBranch(config.targetDir);
    } catch {
      branch = "unknown";
    }
    checks.push({
      name: "target repo",
      ok: clean,
      detail: clean
        ? `clean on branch ${branch} (${config.targetDir})`
        : `dirty working tree on branch ${branch} (${config.targetDir})`,
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

export function formatDoctorReport(checks: readonly DoctorCheck[]): string {
  const lines = checks.map((check) => {
    const status = check.ok ? "OK     " : "MISSING";
    return `  ${status} ${check.name.padEnd(20)} ${check.detail}`;
  });
  return lines.join("\n");
}
