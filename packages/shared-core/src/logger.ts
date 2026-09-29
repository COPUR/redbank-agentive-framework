/**
 * Structured, redaction-aware logger.
 *
 * Every line passes through an optional `Redactor` before it is written, so an
 * application can guarantee that PII never reaches stdout / the log shipper by
 * wiring `Sanitizer.maskPii` from `@redbank/security-lib` at composition time
 * (security-lib depends on this package, so the hook is injected rather than
 * imported to keep the dependency graph acyclic).
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type LogFields = Record<string, unknown>;

export type Redactor = (text: string) => string;

export interface Logger {
    debug(message: string, fields?: LogFields): void;
    info(message: string, fields?: LogFields): void;
    warn(message: string, fields?: LogFields): void;
    error(message: string, fields?: LogFields): void;
    /** Returns a logger that prepends the given fields to every line. */
    child(fields: LogFields): Logger;
}

export type LogSink = (line: string, level: Exclude<LogLevel, 'silent'>) => void;

export interface ConsoleLoggerOptions {
    level?: LogLevel;
    redactor?: Redactor;
    /** Where finished lines go. Defaults to console.log / console.warn / console.error. */
    sink?: LogSink;
    context?: LogFields;
    /** `text` for humans (default), `json` for log shippers. */
    format?: 'text' | 'json';
    /** Injectable clock, used by tests and by the JSON format. */
    now?: () => Date;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function defaultSink(line: string, level: Exclude<LogLevel, 'silent'>): void {
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
}

function formatValue(value: unknown): string {
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'string') return /\s/.test(value) ? JSON.stringify(value) : value;
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch {
            return '[unserializable]';
        }
    }
    return String(value);
}

export class ConsoleLogger implements Logger {
    private readonly level: LogLevel;
    private readonly redactor: Redactor;
    private readonly sink: LogSink;
    private readonly context: LogFields;
    private readonly format: 'text' | 'json';
    private readonly now: () => Date;

    constructor(options: ConsoleLoggerOptions = {}) {
        this.level = options.level ?? parseLogLevel(process.env.LOG_LEVEL) ?? 'info';
        this.redactor = options.redactor ?? ((text) => text);
        this.sink = options.sink ?? defaultSink;
        this.context = options.context ?? {};
        this.format = options.format ?? (process.env.LOG_FORMAT === 'json' ? 'json' : 'text');
        this.now = options.now ?? (() => new Date());
    }

    debug(message: string, fields?: LogFields): void { this.write('debug', message, fields); }
    info(message: string, fields?: LogFields): void { this.write('info', message, fields); }
    warn(message: string, fields?: LogFields): void { this.write('warn', message, fields); }
    error(message: string, fields?: LogFields): void { this.write('error', message, fields); }

    child(fields: LogFields): Logger {
        return new ConsoleLogger({
            level: this.level,
            redactor: this.redactor,
            sink: this.sink,
            context: { ...this.context, ...fields },
            format: this.format,
            now: this.now
        });
    }

    /** Creates a copy of this logger with a different redactor (used to wire PII masking late). */
    withRedactor(redactor: Redactor): ConsoleLogger {
        return new ConsoleLogger({
            level: this.level,
            redactor,
            sink: this.sink,
            context: this.context,
            format: this.format,
            now: this.now
        });
    }

    private write(level: Exclude<LogLevel, 'silent'>, message: string, fields?: LogFields): void {
        if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
        const merged: LogFields = { ...this.context, ...(fields ?? {}) };
        let line: string;
        if (this.format === 'json') {
            const record: Record<string, unknown> = { ts: this.now().toISOString(), level, msg: message };
            for (const [key, value] of Object.entries(merged)) {
                record[key] = value instanceof Error ? { name: value.name, message: value.message } : value;
            }
            line = JSON.stringify(record);
        } else {
            const suffix = Object.entries(merged)
                .map(([key, value]) => `${key}=${formatValue(value)}`)
                .join(' ');
            line = `[${level.toUpperCase()}] ${message}${suffix ? ` ${suffix}` : ''}`;
        }
        this.sink(this.redactor(line), level);
    }
}

export function parseLogLevel(raw: string | undefined): LogLevel | undefined {
    if (!raw) return undefined;
    const value = raw.trim().toLowerCase();
    return value in LEVEL_ORDER ? (value as LogLevel) : undefined;
}

/** A logger that discards everything. Handy in tests. */
export const silentLogger: Logger = new ConsoleLogger({ level: 'silent', sink: () => undefined });

/**
 * Default process-wide logger. Applications should prefer the logger provided by
 * `createRuntime()` (which carries the agent id and the PII redactor), but this
 * instance is kept for simple scripts and backwards compatibility.
 */
export const logger: Logger = new ConsoleLogger();
