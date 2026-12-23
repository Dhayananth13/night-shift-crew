import { appendFileSync } from "node:fs";
import path from "node:path";
import { ensureDir, formatIsoWithOffset } from "./fs-utils.ts";
import type { CrewEvent, LogTag } from "./types.ts";

export interface CrewLoggerOptions {
  readonly runsDir: string;
  readonly secrets?: readonly string[];
  readonly echo?: boolean;
  readonly now?: () => Date;
  readonly writeStdout?: (line: string) => void;
}

export class CrewLogger {
  readonly logPath: string;
  readonly eventsPath: string;
  private readonly secrets: readonly string[];
  private readonly echo: boolean;
  private readonly now: () => Date;
  private readonly writeStdout: (line: string) => void;

  constructor(options: CrewLoggerOptions) {
    ensureDir(options.runsDir);
    this.logPath = path.join(options.runsDir, "night-shift.log");
    this.eventsPath = path.join(options.runsDir, "events.jsonl");
    this.secrets = options.secrets ?? [];
    this.echo = options.echo ?? true;
    this.now = options.now ?? (() => new Date());
    this.writeStdout = options.writeStdout ?? ((line) => {
      process.stdout.write(`${line}\n`);
    });
  }

  redact(text: string): string {
    let result = text;
    for (const secret of this.secrets) {
      if (secret.length > 0 && result.includes(secret)) {
        result = result.replaceAll(secret, "[REDACTED]");
      }
    }
    // Redact common bearer/API key shapes defensively.
    result = result.replaceAll(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]");
    result = result.replaceAll(/gh[pousr]_[0-9A-Za-z]{20,}/g, "[REDACTED]");
    result = result.replaceAll(/sqp_[0-9A-Za-z]{20,}/g, "[REDACTED]");
    return result;
  }

  log(tag: LogTag, message: string): void {
    const ts = formatIsoWithOffset(this.now());
    const clean = this.redact(message).replaceAll(/\r?\n/g, " ");
    const line = `${ts} [${tag}] ${clean}`;
    appendFileSync(this.logPath, `${line}\n`, "utf8");
    if (this.echo) {
      this.writeStdout(line);
    }
  }

  event(entry: Omit<CrewEvent, "ts"> & { readonly ts?: string }): void {
    const record: CrewEvent = {
      ...entry,
      ts: entry.ts ?? formatIsoWithOffset(this.now()),
      ...(entry.message !== undefined ? { message: this.redact(entry.message) } : {}),
      ...(entry.reason !== undefined ? { reason: this.redact(entry.reason) } : {}),
    };
    appendFileSync(this.eventsPath, `${JSON.stringify(record)}\n`, "utf8");
  }
}
