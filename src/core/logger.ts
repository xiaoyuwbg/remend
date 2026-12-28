/** 日志：控制台 + SQLite job_logs + 本地文件，统一脱敏。 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Repo } from '../db/repo.ts';
import { toJson } from '../db/db.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Logger = {
  debug: (scope: string, message: string, data?: unknown) => void;
  info: (scope: string, message: string, data?: unknown) => void;
  warn: (scope: string, message: string, data?: unknown) => void;
  error: (scope: string, message: string, data?: unknown) => void;
  child: (ctx: { shopCode?: string; jobId?: string }) => Logger;
};

export function createLogger(opts: {
  repo?: Repo;
  level?: string;
  logDir?: string;
  secrets?: string[];
  shopCode?: string;
  jobId?: string;
  silent?: boolean;
}): Logger {
  const minLevel = (ORDER[(opts.level as LogLevel) ?? 'info'] ?? ORDER.info) as number;
  const secrets = (opts.secrets ?? []).filter((s) => s && s.length >= 6);
  let fileReady = false;

  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('***REDACTED***');
    // 兜底：拦截常见密钥字段
    out = out.replace(/("?(?:api[-_]?key|apikey|client[-_]?id|authorization)"?\s*[:=]\s*")([^"]{6,})/gi, '$1***REDACTED***');
    return out;
  };

  const emit = (level: LogLevel, scope: string, message: string, data?: unknown) => {
    if (ORDER[level] < minLevel) return;
    const line = redact(
      `[${new Date().toISOString()}] ${level.toUpperCase()} ${scope} ${message}${
        data === undefined ? '' : ` ${stringify(data)}`
      }`,
    );
    if (!opts.silent) {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
    if (opts.repo) {
      try {
        opts.repo.addLog({
          level,
          scope,
          message: redact(message),
          shopCode: opts.shopCode ?? null,
          jobId: opts.jobId ?? null,
          data: data === undefined ? undefined : sanitize(data, redact),
        });
      } catch {
        /* 日志失败不得影响主流程 */
      }
    }
    if (opts.logDir) {
      try {
        if (!fileReady) {
          mkdirSync(opts.logDir, { recursive: true });
          fileReady = true;
        }
        const day = new Date().toISOString().slice(0, 10);
        appendFileSync(join(opts.logDir, `${day}.log`), `${line}\n`, 'utf8');
      } catch {
        /* 忽略文件日志失败 */
      }
    }
  };

  const logger: Logger = {
    debug: (scope, message, data) => emit('debug', scope, message, data),
    info: (scope, message, data) => emit('info', scope, message, data),
    warn: (scope, message, data) => emit('warn', scope, message, data),
    error: (scope, message, data) => emit('error', scope, message, data),
    child: (ctx) =>
      createLogger({
        ...opts,
        shopCode: ctx.shopCode ?? opts.shopCode,
        jobId: ctx.jobId ?? opts.jobId,
      }),
  };
  return logger;
}

function stringify(data: unknown): string {
  try {
    const s = typeof data === 'string' ? data : JSON.stringify(data);
    return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
  } catch {
    return String(data);
  }
}

function sanitize(data: unknown, redact: (t: string) => string): unknown {
  try {
    return JSON.parse(redact(JSON.stringify(data)));
  } catch {
    return { _unserializable: true };
  }
}

export function noopLogger(): Logger {
  const l: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => l,
  };
  return l;
}
