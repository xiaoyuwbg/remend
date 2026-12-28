/**
 * Lotmi Seller API 客户端。
 * - 唯一出口：所有请求都经 call()，保证鉴权头、超时、重试、限流、日志口径统一。
 * - 永不记录 Api-Key；日志中的 Client-Id 也已脱敏。
 */
import type { ShopConfig } from '../config/env.ts';
import { maskSecret } from '../config/env.ts';
import type { EndpointDef } from './endpoints.ts';
import { RateLimiter, sleep } from './rateLimiter.ts';

export type ApiErrorKind =
  | 'auth'        // 401
  | 'permission'  // 403
  | 'bad_request' // 400
  | 'not_found'   // 404
  | 'rate_limit'  // 429
  | 'server'      // 5xx
  | 'timeout'
  | 'network'
  | 'unknown';

export type ApiResult<T = unknown> = {
  ok: boolean;
  status: number;
  data: T | null;
  error?: { kind: ApiErrorKind; message: string; body?: string };
  durationMs: number;
  attempts: number;
  headers?: Record<string, string>;
};

export type CallOptions = {
  /** 覆盖默认重试次数 */
  retries?: number;
  /** 429 时读取响应头后的额外等待上限 */
  maxRetryAfterMs?: number;
  /** 不记录响应体（大响应场景） */
  quiet?: boolean;
};

export type ApiLogger = (entry: {
  level: 'info' | 'warn' | 'error';
  message: string;
  data?: unknown;
}) => void;

const ERROR_HINT: Record<ApiErrorKind, string> = {
  auth: 'Client-Id 或 Api-Key 不正确，或密钥已失效',
  permission: '密钥缺少该接口所属角色权限：请到 seller.lotmi.cn → 设置 → Seller API 重新勾选权限',
  bad_request: '请求字段不符合接口契约（必填缺失 / 类型不符）',
  not_found: '接口不存在或商品不存在',
  rate_limit: '触发平台限流，请降低 LOTMI_RATE_LIMIT_RPS 或稍后重试',
  server: '平台 5xx，可重试',
  timeout: '请求超时',
  network: '网络不可达 / DNS / 代理问题',
  unknown: '未知错误',
};

export class LotmiClient {
  readonly limiter: RateLimiter;
  readonly shop: ShopConfig;
  private readonly opts: {
    timeoutMs: number;
    rateLimitRps: number;
    maxRetries: number;
    logger?: ApiLogger;
  };
  private readonly maskedClientId: string;

  constructor(
    shop: ShopConfig,
    opts: {
      timeoutMs: number;
      rateLimitRps: number;
      maxRetries: number;
      logger?: ApiLogger;
    },
  ) {
    this.shop = shop;
    this.opts = opts;
    this.limiter = new RateLimiter(opts.rateLimitRps);
    this.maskedClientId = maskSecret(shop.clientId);
  }

  private log(level: 'info' | 'warn' | 'error', message: string, data?: unknown) {
    this.opts.logger?.({ level, message: `[${this.shop.code}] ${message}`, data });
  }

  /** 未配置凭据时直接拒绝，避免产生无意义请求 */
  private assertConfigured() {
    if (!this.shop.configured) {
      throw new Error(`店铺 ${this.shop.code} 未配置 CLIENT_ID / API_KEY，已阻止请求`);
    }
  }

  async call<T = unknown>(
    endpoint: EndpointDef,
    body: unknown,
    options: CallOptions = {},
  ): Promise<ApiResult<T>> {
    this.assertConfigured();
    const maxAttempts = Math.max(1, (options.retries ?? this.opts.maxRetries) + 1);
    const url = `${this.shop.baseUrl}${endpoint.path}`;
    let last: ApiResult<T> | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.limiter.acquire();
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Client-Id': this.shop.clientId,
            'Api-Key': this.shop.apiKey,
          },
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });

        let data: T | null = null;
        if (text) {
          try {
            data = JSON.parse(text) as T;
          } catch {
            data = null;
          }
        }

        const durationMs = Date.now() - started;
        if (res.ok) {
          this.log('info', `${endpoint.path} 200 (${durationMs}ms, ${attempt}次)`, {
            clientId: this.maskedClientId,
          });
          return { ok: true, status: res.status, data, durationMs, attempts: attempt, headers };
        }

        const kind = classifyStatus(res.status);
        const message = extractMessage(data, text) || `HTTP ${res.status}`;
        last = {
          ok: false,
          status: res.status,
          data,
          error: { kind, message: `${message}（${ERROR_HINT[kind]}）`, body: truncate(text) },
          durationMs,
          attempts: attempt,
          headers,
        };
        this.log(kind === 'rate_limit' ? 'warn' : 'error', `${endpoint.path} ${res.status} ${message}`, {
          kind,
          body: truncate(text, 500),
        });

        if (!isRetryable(kind) || attempt === maxAttempts) return last;
        const waitMs = retryDelayMs(kind, headers, attempt, options.maxRetryAfterMs ?? 60000);
        await sleep(waitMs);
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message));
        const kind: ApiErrorKind = isAbort ? 'timeout' : 'network';
        const message = err instanceof Error ? err.message : String(err);
        last = {
          ok: false,
          status: 0,
          data: null,
          error: { kind, message: `${message}（${ERROR_HINT[kind]}）` },
          durationMs: Date.now() - started,
          attempts: attempt,
        };
        this.log('error', `${endpoint.path} ${kind} ${message}`);
        if (attempt === maxAttempts) return last;
        await sleep(Math.min(30000, 500 * 2 ** (attempt - 1)));
      }
    }
    return (
      last ?? {
        ok: false,
        status: 0,
        data: null,
        error: { kind: 'unknown', message: '未知失败' },
        durationMs: 0,
        attempts: maxAttempts,
      }
    );
  }
}

function classifyStatus(status: number): ApiErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 400 || status === 409 || status === 422) return 'bad_request';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server';
  return 'unknown';
}

function isRetryable(kind: ApiErrorKind): boolean {
  return kind === 'server' || kind === 'rate_limit' || kind === 'timeout' || kind === 'network';
}

function retryDelayMs(
  kind: ApiErrorKind,
  headers: Record<string, string>,
  attempt: number,
  cap: number,
): number {
  const retryAfter = headers['retry-after'] ?? headers['item-retry-after'];
  if (retryAfter) {
    const n = Number(retryAfter);
    if (Number.isFinite(n) && n >= 0) {
      // Item-Retry-After 单位是分钟
      const ms = headers['item-retry-after'] ? n * 60000 : n * 1000;
      return Math.min(cap, ms);
    }
  }
  return Math.min(cap, 800 * 2 ** (attempt - 1));
}

function extractMessage(data: unknown, text: string): string {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const msg = obj.message ?? obj.error ?? obj.code;
    if (typeof msg === 'string') return msg;
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const first = obj.errors[0];
      if (first && typeof first === 'object') {
        const m = (first as Record<string, unknown>).message;
        if (typeof m === 'string') return m;
      }
      return JSON.stringify(first).slice(0, 200);
    }
  }
  return truncate(text, 200);
}

function truncate(text: string, max = 1200): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 从统一响应里尽力提取错误信息（用于批量接口的 result[].errors） */
export function pickItemErrors(item: unknown): string {
  if (!item || typeof item !== 'object') return '';
  const errors = (item as Record<string, unknown>).errors;
  if (!Array.isArray(errors) || errors.length === 0) return '';
  return errors
    .map((e) => {
      if (e && typeof e === 'object') {
        const o = e as Record<string, unknown>;
        return [o.code, o.message].filter(Boolean).join(': ');
      }
      return String(e);
    })
    .join(' | ');
}
