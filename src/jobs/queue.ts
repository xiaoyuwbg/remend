/**
 * 单进程任务队列：持久化到 SQLite，支持去重、并发上限、暂停/恢复、进度、紧急停止。
 * 说明：这是“可控的单机调度器”，不做分布式锁；多实例部署时请改用外部队列。
 */
import type { Runtime } from '../core/runtime.ts';
import type { JobRow } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { newJobId } from '../core/util.ts';

export type JobContext = {
  job: JobRow;
  params: Record<string, unknown>;
  runtime: Runtime;
  logger: Logger;
  shouldStop: () => boolean;
  progress: (patch: Record<string, unknown>) => void;
};

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

export class JobQueue {
  private handlers = new Map<string, JobHandler>();
  private running = new Map<string, string>(); // jobId -> shopCode
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  register(type: string, handler: JobHandler) {
    this.handlers.set(type, handler);
  }

  /** 入队；同一 shop+type 已在队列/运行时会被去重（除非允许重复） */
  enqueue(args: {
    type: string;
    shopCode: string | null;
    params?: Record<string, unknown>;
    dedupe?: boolean;
    requestedBy?: string;
  }): { id: string; deduped: boolean } {
    const dedupeKey = `${args.shopCode ?? 'global'}:${args.type}`;
    if (args.dedupe !== false && args.shopCode) {
      const existing = this.runtime.repo.listJobs(50, args.shopCode).find(
        (j) => j.type === args.type && (j.status === 'queued' || j.status === 'running'),
      );
      if (existing) {
        return { id: existing.id, deduped: true };
      }
    }
    const id = newJobId(args.type);
    this.runtime.repo.createJob({
      id,
      shopCode: args.shopCode,
      type: args.type,
      params: args.params ?? {},
      dedupeKey,
      requestedBy: args.requestedBy ?? 'cli',
    });
    this.runtime.logger.info('queue', `任务入队 ${id}（${args.type} / ${args.shopCode ?? 'global'}）`);
    return { id, deduped: false };
  }

  start(intervalMs = 1000) {
    if (this.timer) return;
    this.runtime.repo.recoverStaleRunningJobs();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.runtime.logger.info('queue', `任务队列已启动（并发上限/店铺 ${this.runtime.config.jobConcurrency}）`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get runningJobs(): string[] {
    return [...this.running.keys()];
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.runtime.shouldStop()) return;
      // 并发控制：同店铺运行中的任务数不得超过 jobConcurrency
      const perShop = new Map<string, number>();
      for (const shop of this.running.values()) perShop.set(shop, (perShop.get(shop) ?? 0) + 1);

      for (;;) {
        const job = this.runtime.repo.takeNextQueuedJob();
        if (!job) return;
        const shop = job.shop_code ?? 'global';
        const running = perShop.get(shop) ?? 0;
        if (running >= this.runtime.config.jobConcurrency) {
          // 放回队列（不启动），等下一轮
          this.runtime.repo.updateJob(job.id, { status: 'queued' });
          return;
        }
        void this.run(job);
        perShop.set(shop, running + 1);
        if (this.running.size >= this.runtime.config.jobConcurrency * Math.max(1, this.runtime.config.shops.length)) {
          return;
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async run(job: JobRow): Promise<void> {
    const handler = this.handlers.get(job.type);
    const logger = this.runtime.logger.child({ jobId: job.id, shopCode: job.shop_code ?? undefined });
    this.running.set(job.id, job.shop_code ?? 'global');
    const params = safeParse(job.params_json);

    try {
      if (!handler) throw new Error(`没有注册任务处理器：${job.type}`);
      this.runtime.repo.updateJob(job.id, { status: 'running' });
      logger.info('job', `任务开始 ${job.id}（${job.type}）`, params);
      const result = await handler({
        job,
        params,
        runtime: this.runtime,
        logger,
        shouldStop: () => this.runtime.shouldStop(),
        progress: (patch) => this.runtime.repo.updateJob(job.id, { progress: patch }),
      });
      this.runtime.repo.updateJob(job.id, {
        status: 'done',
        finishedAt: new Date().toISOString(),
        progress: { result: summarize(result) },
      });
      logger.info('job', `任务完成 ${job.id}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.runtime.repo.updateJob(job.id, {
        status: 'failed',
        error: message,
        finishedAt: new Date().toISOString(),
      });
      logger.error('job', `任务失败 ${job.id}：${message}`);
    } finally {
      this.running.delete(job.id);
    }
  }
}

function safeParse(text: string | null): Record<string, unknown> {
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function summarize(result: unknown): unknown {
  if (result === undefined) return null;
  try {
    const s = JSON.stringify(result);
    if (s.length <= 2000) return result;
    return { truncated: true, preview: s.slice(0, 2000) };
  } catch {
    return String(result);
  }
}
