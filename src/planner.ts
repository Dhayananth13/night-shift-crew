import { agent, type OmegaAgent } from "@future-agi/omega-core";
import type { SonarIssue } from "./types.ts";

export interface PlannerSelection {
  readonly issueKey: string;
  readonly usedFallback: boolean;
  readonly rawOutput: string;
}

export function createPlannerAgent(modelId: string): OmegaAgent {
  return agent({
    id: "planner",
    name: "Night Shift Planner",
    model: modelId,
    tools: [],
    instructions: [
      "You pick the single next SonarQube issue for the Night Shift Crew to fix.",
      "Priority order: VULNERABILITY / SECURITY_HOTSPOT first, then BUG, then CODE_SMELL.",
      "Within the same type, prefer BLOCKER > CRITICAL > MAJOR > MINOR > INFO.",
      "Skip any issue key that is not present in the provided candidates list.",
      'Respond with strict JSON only: {"issueKey":"<exact key from list>","reason":"<one short sentence>"}',
    ].join("\n"),
  });
}

export function buildPlannerInput(
  candidates: readonly SonarIssue[],
  doneIssueKeys: readonly string[],
): string {
  const compact = candidates.slice(0, 30).map((issue) => ({
    key: issue.key,
    type: issue.type,
    severity: issue.severity,
    rule: issue.rule,
    file: issue.file,
    line: issue.line,
    message: issue.message.slice(0, 140),
  }));
  return JSON.stringify({
    doneIssueKeys,
    candidates: compact,
  });
}

function extractCandidateKeyFromText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  // Strip optional markdown code fences before parsing JSON.
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  try {
    const parsed = JSON.parse(unfenced) as { issueKey?: unknown; id?: unknown; key?: unknown };
    if (typeof parsed.issueKey === "string" && parsed.issueKey.trim()) {
      return parsed.issueKey.trim();
    }
    if (typeof parsed.key === "string" && parsed.key.trim()) {
      return parsed.key.trim();
    }
    if (typeof parsed.id === "string" && parsed.id.trim()) {
      return parsed.id.trim();
    }
  } catch {
    // Try regex extraction below if the model returned extra prose.
  }

  const keyFieldMatch = trimmed.match(/"(?:issueKey|key|id)"\s*:\s*"([^"]+)"/);
  if (keyFieldMatch) {
    return keyFieldMatch[1].trim();
  }
  return null;
}

export function validatePlannerSelection(
  rawOutput: unknown,
  candidates: readonly SonarIssue[],
): PlannerSelection {
  if (candidates.length === 0) {
    throw new Error("Cannot select an issue from an empty candidate list.");
  }

  const text = typeof rawOutput === "string"
    ? rawOutput
    : typeof rawOutput === "object" && rawOutput !== null && "content" in rawOutput
      ? String((rawOutput as { content: unknown }).content ?? "")
      : JSON.stringify(rawOutput ?? "");

  const picked = extractCandidateKeyFromText(text);
  const validKeys = new Set(candidates.map((issue) => issue.key));

  if (picked && validKeys.has(picked)) {
    return { issueKey: picked, usedFallback: false, rawOutput: text.slice(0, 300) };
  }

  return {
    issueKey: candidates[0].key,
    usedFallback: true,
    rawOutput: text.slice(0, 300),
  };
}
