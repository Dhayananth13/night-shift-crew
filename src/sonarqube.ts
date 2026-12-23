import { readFileSync } from "node:fs";
import type { SonarIssue } from "./types.ts";

interface RawSonarIssue {
  readonly key?: unknown;
  readonly rule?: unknown;
  readonly severity?: unknown;
  readonly type?: unknown;
  readonly component?: unknown;
  readonly line?: unknown;
  readonly textRange?: { readonly startLine?: unknown } | null;
  readonly message?: unknown;
  readonly status?: unknown;
  readonly effort?: unknown;
  readonly tags?: unknown;
}

interface RawSonarSearchResponse {
  readonly total?: unknown;
  readonly p?: unknown;
  readonly ps?: unknown;
  readonly paging?: {
    readonly pageIndex?: unknown;
    readonly pageSize?: unknown;
    readonly total?: unknown;
  };
  readonly issues?: unknown;
}

interface RawQualityGateResponse {
  readonly projectStatus?: {
    readonly status?: unknown;
  };
}

const TYPE_RANK: Record<string, number> = {
  VULNERABILITY: 0,
  SECURITY_HOTSPOT: 1,
  BUG: 2,
  CODE_SMELL: 3,
};

const SEVERITY_RANK: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
};

function stripComponentPrefix(component: string): string {
  const colonIdx = component.indexOf(":");
  if (colonIdx === -1) {
    return component;
  }
  return component.slice(colonIdx + 1);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asLineNumber(raw: RawSonarIssue): number | null {
  if (typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0) {
    return raw.line;
  }
  const startLine = raw.textRange?.startLine;
  if (typeof startLine === "number" && Number.isInteger(startLine) && startLine > 0) {
    return startLine;
  }
  return null;
}

export function parseSonarIssuesPage(payload: unknown): {
  readonly issues: SonarIssue[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
} {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("SonarQube response must be a JSON object.");
  }
  const data = payload as RawSonarSearchResponse;
  const rawIssues = Array.isArray(data.issues) ? data.issues : [];
  const issues: SonarIssue[] = [];

  for (const item of rawIssues) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const raw = item as RawSonarIssue;
    const key = asString(raw.key).trim();
    if (!key) {
      continue;
    }
    const component = asString(raw.component);
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === "string")
      : undefined;
    const effort = asString(raw.effort);

    issues.push({
      key,
      rule: asString(raw.rule, "unknown"),
      severity: asString(raw.severity, "MAJOR").toUpperCase(),
      type: asString(raw.type, "CODE_SMELL").toUpperCase(),
      component,
      file: stripComponentPrefix(component),
      line: asLineNumber(raw),
      message: asString(raw.message),
      status: asString(raw.status, "OPEN").toUpperCase(),
      ...(effort ? { effort } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
    });
  }

  const total = typeof data.paging?.total === "number"
    ? data.paging.total
    : typeof data.total === "number"
      ? data.total
      : issues.length;
  const page = typeof data.paging?.pageIndex === "number"
    ? data.paging.pageIndex
    : typeof data.p === "number"
      ? data.p
      : 1;
  const pageSize = typeof data.paging?.pageSize === "number"
    ? data.paging.pageSize
    : typeof data.ps === "number"
      ? data.ps
      : 100;

  return { issues, total, page, pageSize };
}

export function rankIssues(issues: readonly SonarIssue[]): SonarIssue[] {
  return [...issues].sort((a, b) => {
    const typeDiff = (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9);
    if (typeDiff !== 0) {
      return typeDiff;
    }
    const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sevDiff !== 0) {
      return sevDiff;
    }
    return a.key.localeCompare(b.key);
  });
}

export function filterOpenIssues(
  issues: readonly SonarIssue[],
  doneIssueKeys: readonly string[],
): SonarIssue[] {
  const doneSet = new Set(doneIssueKeys);
  return rankIssues(issues.filter((issue) => !doneSet.has(issue.key)));
}

export function loadIssuesFromFixture(fixturePath: string): SonarIssue[] {
  const raw = readFileSync(fixturePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    return parseSonarIssuesPage({ issues: parsed, total: parsed.length }).issues;
  }
  return parseSonarIssuesPage(parsed).issues;
}

export interface FetchSonarOptions {
  readonly baseUrl: string;
  readonly projectKey: string;
  readonly token?: string;
  readonly fetchFn?: typeof fetch;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly pageSize?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildAuthHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function fetchJsonWithRetry(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  maxRetries: number,
  baseDelayMs: number,
  sleepFn: (ms: number) => Promise<void>,
): Promise<unknown> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchFn(url, { headers });
      if (response.ok) {
        return await response.json();
      }
      const isRetryable = response.status === 429 || response.status >= 500;
      const err = new Error(`SonarQube API returned HTTP ${response.status} for ${url}`);
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      lastError = err;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SonarQube API returned HTTP ")) {
        if (!/HTTP (429|5\d\d)\b/.test(error.message) || attempt === maxRetries) {
          throw error;
        }
      }
      lastError = error;
      if (attempt === maxRetries) {
        throw error;
      }
    }
    const delayMs = baseDelayMs * 2 ** attempt;
    await sleepFn(delayMs);
  }

  throw lastError instanceof Error ? lastError : new Error("SonarQube API request failed.");
}

export async function fetchOpenSonarIssues(options: FetchSonarOptions): Promise<SonarIssue[]> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const pageSize = options.pageSize ?? 100;
  const headers = buildAuthHeaders(options.token);
  const baseUrl = options.baseUrl.replace(/\/+$/, "");

  const allIssues: SonarIssue[] = [];
  let page = 1;
  const maxPages = 100;

  while (page <= maxPages) {
    const params = new URLSearchParams({
      componentKeys: options.projectKey,
      resolved: "false",
      ps: String(pageSize),
      p: String(page),
    });
    const url = `${baseUrl}/api/issues/search?${params.toString()}`;
    const payload = await fetchJsonWithRetry(
      url,
      headers,
      fetchFn,
      maxRetries,
      baseDelayMs,
      sleepFn,
    );
    const parsed = parseSonarIssuesPage(payload);
    allIssues.push(...parsed.issues);

    const fetchedEnough = allIssues.length >= parsed.total || parsed.issues.length === 0;
    if (fetchedEnough) {
      break;
    }
    page += 1;
  }

  return rankIssues(allIssues);
}

export async function fetchPullRequestQualityGate(
  options: FetchSonarOptions & { readonly pullRequest: number },
): Promise<string | null> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const headers = buildAuthHeaders(options.token);
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    projectKey: options.projectKey,
    pullRequest: String(options.pullRequest),
  });
  const url = `${baseUrl}/api/qualitygates/project_status?${params.toString()}`;
  const payload = await fetchJsonWithRetry(
    url,
    headers,
    fetchFn,
    options.maxRetries ?? 1,
    options.baseDelayMs ?? 250,
    options.sleepFn ?? defaultSleep,
  );
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const status = (payload as RawQualityGateResponse).projectStatus?.status;
  return typeof status === "string" && status.length > 0 ? status : null;
}
