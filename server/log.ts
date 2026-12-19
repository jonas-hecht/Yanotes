export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Plain line logger to stdout/stderr (docker logs). */
export function createLogger(level: LogLevel = 'info'): Logger {
  const min = LEVELS[level] ?? LEVELS.info;
  const write = (l: LogLevel, message: string, data?: unknown) => {
    if (LEVELS[l] < min) return;
    const extra = data === undefined ? '' : ' ' + (data instanceof Error ? data.message : safeJson(data));
    const line = `${new Date().toISOString()} ${l.toUpperCase().padEnd(5)} ${message}${extra}\n`;
    (l === 'error' || l === 'warn' ? process.stderr : process.stdout).write(line);
  };
  return {
    debug: (m, d) => write('debug', m, d),
    info: (m, d) => write('info', m, d),
    warn: (m, d) => write('warn', m, d),
    error: (m, d) => write('error', m, d),
  };
}

function safeJson(data: unknown): string {
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A logger that discards everything (tests). */
export const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
