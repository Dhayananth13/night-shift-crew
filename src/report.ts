import path from "node:path";
import { ensureDir, writeFileAtomic } from "./fs-utils.ts";
import type { CrewLogger } from "./logger.ts";
import type { StateStore } from "./state.ts";
import type { CrewConfig, CrewEvent } from "./types.ts";
import { readFileSync, existsSync } from "node:fs";

function loadEvents(eventsPath: string): CrewEvent[] {
  if (!existsSync(eventsPath)) {
    return [];
  }
  try {
    const raw = readFileSync(eventsPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const events: CrewEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as CrewEvent;
        events.push(parsed);
      } catch {
        // ignore malformed line
      }
    }
    return events;
  } catch {
    return [];
  }
}

export function generateMorningReport(
  config: CrewConfig,
  stateStore: StateStore,
  logger?: CrewLogger,
): string {
  const state = stateStore.loadState();
  const events = loadEvents(path.join(config.runsDir, "events.jsonl"));

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const dateStr = `${year}-${month}-${day}`;

  const reportFileName = `morning-${dateStr}.md`;
  ensureDir(config.reportsDir);
  const reportPath = path.join(config.reportsDir, reportFileName);

  const fixedOutcomes = state.outcomes.filter((o) => o.status === "fixed");
  const rejectedOutcomes = state.outcomes.filter((o) => o.status === "rejected");
  const failedOutcomes = state.outcomes.filter((o) => o.status === "failed");

  const totalProcessed = state.outcomes.length;
  const fixedCount = fixedOutcomes.length;
  const rejectedCount = rejectedOutcomes.length;
  const failedCount = failedOutcomes.length;
  const openPrCount = state.openPrs.length;

  const lines: string[] = [];
  lines.push(`# Morning Report - ${dateStr}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(
    `During the overnight shift, Night Shift Crew processed **${totalProcessed}** issue(s): **${fixedCount}** successfully fixed and published as pull requests, **${rejectedCount}** rejected during checks, and **${failedCount}** encountering unrecoverable errors. There are currently **${openPrCount}** open pull request(s) being monitored.`,
  );
  lines.push("");

  lines.push("## Fixed");
  lines.push("");
  if (fixedOutcomes.length === 0) {
    lines.push("No issues were successfully fixed during this shift.");
  } else {
    for (const item of fixedOutcomes) {
      const loc = item.line !== null ? `${item.file}:${item.line}` : item.file;
      const prLink = item.prUrl ? ` ([PR #${item.prNumber}](${item.prUrl}))` : "";
      lines.push(`- **${item.issueKey}** (\`${item.rule}\`) in \`${loc}\` - Severity: ${item.severity}, Type: ${item.type}${prLink}`);
      if (item.message) {
        lines.push(`  - Message: ${item.message}`);
      }
    }
  }
  lines.push("");

  lines.push("## Rejected");
  lines.push("");
  if (rejectedOutcomes.length === 0 && failedOutcomes.length === 0) {
    lines.push("No issues were rejected or failed during this shift.");
  } else {
    for (const item of [...rejectedOutcomes, ...failedOutcomes]) {
      const loc = item.line !== null ? `${item.file}:${item.line}` : item.file;
      lines.push(`- **${item.issueKey}** (\`${item.rule}\`) in \`${loc}\` - Status: **${item.status}**`);
      if (item.reason) {
        lines.push(`  - Reason: ${item.reason}`);
      }
    }
  }
  lines.push("");

  lines.push("## Needs you");
  lines.push("");
  if (state.openPrs.length === 0 && failedOutcomes.length === 0) {
    lines.push("All operations completed smoothly with no items requiring human intervention.");
  } else {
    if (state.openPrs.length > 0) {
      lines.push("### Open Pull Requests for Review");
      for (const pr of state.openPrs) {
        const gate = pr.gateStatus ? ` (SonarQuality Gate: **${pr.gateStatus}**) ` : "";
        lines.push(`- PR #${pr.prNumber} for issue \`${pr.issueKey}\`${gate}: ${pr.prUrl}`);
      }
    }
    if (failedOutcomes.length > 0) {
      lines.push("");
      lines.push("### Failed Issues Requiring Inspection");
      for (const item of failedOutcomes) {
        lines.push(`- Issue \`${item.issueKey}\` (\`${item.rule}\`) at \`${item.file}\`: ${item.reason}`);
      }
    }
  }
  lines.push("");

  const content = lines.join("\n");
  writeFileAtomic(reportPath, content);

  if (logger) {
    logger.log("report", `Generated morning report: ${reportPath}`);
  }

  return reportPath;
}
