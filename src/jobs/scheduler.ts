/** 定时调度器：读取 schedules 表，到点把任务丢进队列；同店铺同类型不重复排队。 */
import type { Runtime } from '../core/runtime.ts';
import type { JobQueue } from './queue.ts';

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly runtime: Runtime;
  private readonly queue: JobQueue;

  constructor(runtime: Runtime, queue: JobQueue) {
    this.runtime = runtime;
    this.queue = queue;
  }

  start(intervalMs = 30000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.runtime.logger.info('scheduler', '调度器已启动（每 30s 检查一次定时任务）');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(now = new Date()) {
    if (this.runtime.shouldStop()) return;
    const schedules = this.runtime.repo.listSchedules();
    for (const s of schedules) {
      if (!s.enabled) continue;
      const next = s.next_run_at ? new Date(s.next_run_at) : new Date(0);
      if (next.getTime() > now.getTime()) continue;
      const shop = this.runtime.config.shops.find(
        (x) => x.code.toLowerCase() === s.shop_code.toLowerCase(),
      );
      if (!shop || !shop.configured) {
        this.runtime.logger.warn('scheduler', `跳过定时任务「${s.name}」：店铺 ${s.shop_code} 未配置凭据`);
        this.bump(s.id, s.interval_minutes, now);
        continue;
      }
      if (this.runtime.repo.hasActiveJob(s.shop_code, s.job_type)) {
        // 上一次还没跑完，顺延到下一个周期，避免堆积
        this.bump(s.id, s.interval_minutes, now);
        continue;
      }
      const params = parseParams(s.params_json);
      const { id } = this.queue.enqueue({
        type: s.job_type,
        shopCode: s.shop_code,
        params,
        requestedBy: `scheduler:${s.name}`,
      });
      this.runtime.repo.markScheduleRun(
        s.id,
        id,
        new Date(now.getTime() + s.interval_minutes * 60000).toISOString(),
      );
      this.runtime.logger.info('scheduler', `定时任务「${s.name}」已触发，job=${id}`);
    }
  }

  private bump(id: number, intervalMinutes: number, now: Date) {
    this.runtime.repo.markScheduleRun(
      id,
      '',
      new Date(now.getTime() + intervalMinutes * 60000).toISOString(),
    );
  }
}

function parseParams(text: string | null): Record<string, unknown> {
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
