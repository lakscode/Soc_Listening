// Structured logging: every entry goes to the console immediately (Supabase Dashboard > Edge Functions > Logs)
// and is buffered so it can be saved to the public.logs table (the dashboard's Logs tab).

export type Level = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  level: Level;
  run_id: number | null;
  source: string;
  message: string;
  details: Record<string, unknown>;
  created_at: string;
}

export type LogSink = (entries: LogEntry[]) => Promise<void>;

export class Logger {
  private buffer: LogEntry[] = [];
  private runId: number | null;
  private sink: LogSink | null;

  constructor(runId: number | null = null, sink: LogSink | null = null) {
    this.runId = runId;
    this.sink = sink;
  }

  withRun(runId: number): Logger {
    const child = new Logger(runId, this.sink);
    child.buffer = this.buffer; // share one buffer so a single flush saves everything
    return child;
  }

  log(level: Level, source: string, message: string, details: Record<string, unknown> = {}) {
    const entry: LogEntry = { level, run_id: this.runId, source, message, details, created_at: new Date().toISOString() };
    const line = JSON.stringify({ level, run_id: this.runId, source, message, ...details });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
    if (level !== "debug") this.buffer.push(entry);
  }

  debug(source: string, message: string, details?: Record<string, unknown>) { this.log("debug", source, message, details); }
  info(source: string, message: string, details?: Record<string, unknown>) { this.log("info", source, message, details); }
  warn(source: string, message: string, details?: Record<string, unknown>) { this.log("warn", source, message, details); }
  error(source: string, message: string, details?: Record<string, unknown>) { this.log("error", source, message, details); }

  entries(): readonly LogEntry[] {
    return this.buffer;
  }

  /** Save buffered entries. Never throws: losing log rows must not fail a run. */
  async flush(): Promise<void> {
    if (!this.sink || !this.buffer.length) return;
    const batch = this.buffer.splice(0, this.buffer.length);
    try {
      await this.sink(batch);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", source: "logger", message: "Could not save logs", error: String(err) }));
    }
  }
}

export function errorDetails(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    return {
      error: err.message, name: err.name,
      ...(cause ? { cause: String((cause as { code?: string }).code ?? cause) } : {}),
      ...("status" in err ? { status: (err as { status: unknown }).status } : {}),
    };
  }
  return { error: String(err) };
}
