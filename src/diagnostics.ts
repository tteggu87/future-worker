import fs from "node:fs";
import path from "node:path";
import { redactSensitiveText } from "./redact.js";

export interface DiagnosticEvent {
  timestamp: string;
  category: string;
  event: string;
  detail?: string;
}

export class DiagnosticsLog {
  private readonly counters = new Map<string, number>();
  private readonly recentEvents: DiagnosticEvent[] = [];
  private readonly maxRecent = 50;

  constructor(private readonly filePath?: string) {
    if (filePath) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    }
  }

  record(category: string, event: string, detail?: string): void {
    const key = `${category}.${event}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
    const entry: DiagnosticEvent = {
      timestamp: new Date().toISOString(),
      category,
      event,
      ...(detail ? { detail: redactSensitiveText(detail).slice(0, 512) } : {})
    };
    this.recentEvents.push(entry);
    if (this.recentEvents.length > this.maxRecent) {
      this.recentEvents.shift();
    }
    if (this.filePath) {
      try {
        fs.appendFileSync(this.filePath, JSON.stringify(entry) + "\n", { mode: 0o600 });
      } catch {
        // Diagnostics writes are best-effort and never block MCP requests.
      }
    }
  }

  summary(): { counters: Record<string, number>; recent: DiagnosticEvent[] } {
    return {
      counters: Object.fromEntries(this.counters.entries()),
      recent: [...this.recentEvents]
    };
  }
}
