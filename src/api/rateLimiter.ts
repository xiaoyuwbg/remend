/**
 * 出站请求闸门：单店铺串行 + 最小间隔限流。
 * 选择“串行 + 最小间隔”而不是令牌桶突发，是为了对平台更保守（跨境店铺被误封的代价远高于多等几百毫秒）。
 */
export class RateLimiter {
  private chain: Promise<void> = Promise.resolve();
  private lastAt = 0;
  readonly intervalMs: number;
  private readonly minIntervalMs: number;

  constructor(rps: number, minIntervalMs = 0) {
    this.minIntervalMs = minIntervalMs;
    const safeRps = Math.max(0.2, rps);
    this.intervalMs = Math.max(minIntervalMs, Math.ceil(1000 / safeRps));
  }

  /** 排队获取一次调用许可 */
  acquire(): Promise<void> {
    const run = this.chain.then(() => this.waitTurn());
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async waitTurn(): Promise<void> {
    const now = Date.now();
    const wait = this.lastAt + this.intervalMs - now;
    if (wait > 0) await sleep(wait);
    this.lastAt = Date.now();
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
