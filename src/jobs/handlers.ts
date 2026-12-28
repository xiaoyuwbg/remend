/** 任务处理器注册表：把队列与业务能力连接起来。 */
import type { JobQueue } from './queue.ts';
import type { Runtime } from '../core/runtime.ts';
import { syncProducts, fetchDescriptionFor } from '../sync/sync.ts';
import { optimizeProduct, persistResults, type SuggestionKind } from '../ai/optimize.ts';
import { executePlan, type ExecuteMode } from '../batch/execute.ts';
import { buildReport, renderReportText } from './report.ts';
import { diagnoseProduct, buildDuplicateIndex } from '../diagnose/rules.ts';
import { probeShop } from './probe.ts';
import { listProductIds } from '../batch/query.ts';

export type JobType = 'probe' | 'sync' | 'diagnose' | 'ai' | 'execute' | 'monitor';

export function registerHandlers(queue: JobQueue) {
  queue.register('probe', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    return probeShop({
      client: ctx.runtime.clientFor(shopCode),
      repo: ctx.runtime.repo,
      logger: ctx.logger,
      shopCode,
    });
  });

  queue.register('sync', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    const params = ctx.params as {
      maxProducts?: number;
      pageSize?: number;
      visibility?: string;
      restart?: boolean;
    };
    return syncProducts({
      client: ctx.runtime.clientFor(shopCode),
      repo: ctx.runtime.repo,
      logger: ctx.logger,
      shopCode,
      maxProducts: params.maxProducts,
      pageSize: params.pageSize,
      visibility: params.visibility,
      restart: params.restart,
      shouldStop: ctx.shouldStop,
      onProgress: (p) => ctx.progress(p),
    });
  });

  queue.register('diagnose', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    const repo = ctx.runtime.repo;
    const rows: Array<{ productId: string; issues: number }> = [];
    const all: Array<{ product_id: string }> = [];
    let offset = 0;
    for (;;) {
      const page = repo.searchProducts({ shopCode, limit: 500, offset });
      all.push(...page.rows.map((r) => ({ product_id: r.product_id })));
      if (page.rows.length < 500) break;
      offset += 500;
      if (offset > 100000) break;
    }
    const full = all
      .map((a) => repo.getProduct(shopCode, a.product_id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const idx = buildDuplicateIndex(full);
    for (const p of full) {
      if (ctx.shouldStop()) break;
      const issues = diagnoseProduct(p, idx);
      repo.replaceIssues(shopCode, p.product_id, issues);
      rows.push({ productId: p.product_id, issues: issues.length });
      ctx.progress({ done: rows.length, total: full.length });
    }
    return { scanned: full.length };
  });

  queue.register('ai', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    const repo = ctx.runtime.repo;
    const params = ctx.params as {
      productIds?: string[];
      limit?: number;
      kinds?: SuggestionKind[];
      filters?: Record<string, unknown>;
    };
    const kinds = (params.kinds ?? ['title', 'description']) as SuggestionKind[];
    const ids =
      params.productIds && params.productIds.length > 0
        ? params.productIds
        : listProductIds(repo, { shopCode, limit: params.limit ?? 5 });

    const client = ctx.runtime.clientFor(shopCode);
    let processed = 0;
    const summary: Array<{ productId: string; results: Array<{ kind: string; accepted: boolean; risks: number; suggestionId: number }> }> = [];

    for (const id of ids) {
      if (ctx.shouldStop()) break;
      // 没有描述时按需补齐（否则 AI 只能凭标题瞎猜）
      const product = repo.getProduct(shopCode, id);
      if (!product) continue;
      if (!product.detail_synced_at) {
        await fetchDescriptionFor(client, repo, ctx.logger, shopCode, id);
      }
      const fresh = repo.getProduct(shopCode, id);
      if (!fresh) continue;
      const issues = repo.listIssues(shopCode, id).map((i) => ({
        code: i.code,
        severity: i.severity as 'high' | 'medium' | 'low',
        field: i.field ?? undefined,
        message: i.message,
        evidence: i.evidence ?? undefined,
      }));
      const results = await optimizeProduct({
        provider: ctx.runtime.ai,
        aiConfig: ctx.runtime.config.ai,
        product: fresh,
        issues,
        kinds,
        logger: ctx.logger,
      });
      const ids2 = persistResults(repo, shopCode, id, results);
      summary.push({
        productId: id,
        results: results.map((r, i) => ({
          kind: r.kind,
          accepted: r.accepted,
          risks: r.risks.length,
          suggestionId: ids2[i] ?? 0,
        })),
      });
      processed += 1;
      ctx.progress({ done: processed, total: ids.length });
    }
    return { processed, summary };
  });

  queue.register('execute', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    const params = ctx.params as { planId: number; mode?: ExecuteMode; confirmToken?: string };
    if (!params.planId) throw new Error('execute 任务缺少 planId');
    return executePlan({
      repo: ctx.runtime.repo,
      client: ctx.runtime.clientFor(shopCode),
      config: ctx.runtime.config,
      logger: ctx.logger,
      planId: Number(params.planId),
      mode: (params.mode ?? 'dry_run') as ExecuteMode,
      confirmToken: params.confirmToken,
      shouldStop: ctx.shouldStop,
    });
  });

  queue.register('monitor', async (ctx) => {
    const shopCode = ctx.job.shop_code ?? '';
    const repo = ctx.runtime.repo;
    const report = buildReport(repo, shopCode);
    repo.addReport(shopCode, 'daily', new Date().toISOString().slice(0, 10), report);
    ctx.logger.info('monitor', `运营报告已生成\n${renderReportText(report)}`);
    return report;
  });
}
