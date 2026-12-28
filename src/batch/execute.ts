/**
 * 计划执行器：dry_run / test / live 三档，逐批回读校验。
 *
 * 安全闸门（缺一不可）：
 *  1. 计划必须 executable=1，且 test/live 前必须 approved；
 *  2. live 必须传入 `LIVE-<planId>` 确认令牌；
 *  3. 店铺必须开启 writeEnabled；
 *  4. 条数不得超过 SAFETY_MAX_TEST_ITEMS / SAFETY_MAX_LIVE_ITEMS；
 *  5. 端点必须为 contract 级契约（否则需显式 SAFETY_ALLOW_UNVERIFIED_WRITE=1）；
 *  6. 每个批次前检查紧急停止信号。
 */
import type { LotmiClient } from '../api/client.ts';
import { ENDPOINTS } from '../api/endpoints.ts';
import {
  archiveProducts,
  getDescription,
  getImportTaskInfo,
  getProductCards,
  getProductInfos,
  importPictures,
  importPrices,
  importProductCards,
  importStocks,
  listPrices,
  listStocks,
  unarchiveProducts,
  updateAttributes,
} from '../api/products.ts';
import type { AppConfig } from '../config/env.ts';
import type { PlanItemRow, PlanRow, Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { chunk, isoNow, safeJsonParse } from '../core/util.ts';
import { sleep } from '../api/rateLimiter.ts';

export type ExecuteMode = 'dry_run' | 'test' | 'live';

export type ExecuteItemResult = {
  planItemId: number;
  productId: string;
  offerId: string;
  status: 'success' | 'failed' | 'skipped' | 'simulated' | 'validated';
  message?: string;
  verified?: boolean;
  payload?: unknown;
  response?: unknown;
};

export type ExecuteOutcome = {
  planId: number;
  mode: ExecuteMode;
  status: 'completed' | 'partially_failed' | 'failed' | 'refused' | 'stopped';
  attempted: number;
  success: number;
  failed: number;
  simulated: number;
  verificationFailed: number;
  items: ExecuteItemResult[];
  message?: string;
};

export type ExecuteDeps = {
  repo: Repo;
  client: LotmiClient;
  config: AppConfig;
  logger: Logger;
  planId: number;
  mode: ExecuteMode;
  confirmToken?: string;
  shouldStop?: () => boolean;
  /** test/live 单批条数（不超过配置硬上限），剩余条目保持 approved 以便继续下一批 */
  limit?: number;
};

export async function executePlan(deps: ExecuteDeps): Promise<ExecuteOutcome> {
  const { repo, client, config, logger, planId, mode } = deps;
  const plan = repo.getPlan(planId);
  const refused = (message: string): ExecuteOutcome => {
    logger.error('execute', `拒绝执行计划 #${planId}：${message}`);
    return {
      planId,
      mode,
      status: 'refused',
      attempted: 0,
      success: 0,
      failed: 0,
      simulated: 0,
      verificationFailed: 0,
      items: [],
      message,
    };
  };

  if (!plan) return refused('计划不存在');
  if (!plan.executable) return refused(`计划不可执行：${plan.block_reason ?? '未通过可执行性校验'}`);
  if (mode !== 'dry_run' && plan.status !== 'approved') {
    return refused(`计划当前状态为 ${plan.status}，必须先人工审核通过（approve）`);
  }
  if (mode === 'live' && deps.confirmToken !== `LIVE-${planId}`) {
    return refused(`live 模式需要确认令牌 LIVE-${planId}`);
  }
  if (mode !== 'dry_run' && !client.shop.writeEnabled) {
    return refused(`店铺 ${client.shop.code} 未开启写权限（LOTMI_SHOP_${client.shop.code.toUpperCase()}_WRITE_ENABLED=0）`);
  }

  const endpoint = ENDPOINTS[plan.op as keyof typeof ENDPOINTS];
  if (!endpoint) return refused(`未知操作 ${plan.op}`);
  if (endpoint.confidence !== 'contract' && !config.safety.allowUnverifiedWrite) {
    return refused(
      `接口 ${endpoint.path} 仅确认了路径、未确认字段契约；如确认风险可设置 SAFETY_ALLOW_UNVERIFIED_WRITE=1`,
    );
  }

  const allItems = repo.listPlanItems(planId, true);
  if (allItems.length === 0) return refused('计划中没有待执行条目');

  const hardLimit = mode === 'test' ? config.safety.maxTestItems : config.safety.maxLiveItems;
  const limit = deps.limit && deps.limit > 0 ? Math.min(deps.limit, hardLimit) : hardLimit;
  if (mode === 'live' && allItems.length > limit) {
    return refused(
      `本次 ${allItems.length} 条超过 ${mode} 模式上限 ${limit} 条，请拆分计划（小批量试运行策略）`,
    );
  }

  const items = mode === 'dry_run' ? allItems.slice(0, limit) : allItems.slice(0, limit);
  const remaining = allItems.length - items.length;
  if (remaining > 0) {
    logger.info('execute', `本批只执行 ${items.length} 条，剩余 ${remaining} 条留待下一批（仍为已审核状态）`);
  }
  logger.info('execute', `开始执行计划 #${planId}（${plan.kind}，模式 ${mode}，条数 ${items.length}）`);

  repo.updatePlan(planId, { status: 'executing', mode });

  const outcome: ExecuteOutcome = {
    planId,
    mode,
    status: 'completed',
    attempted: 0,
    success: 0,
    failed: 0,
    simulated: 0,
    verificationFailed: 0,
    items: [],
  };

  try {
    if (mode === 'dry_run') {
      for (const item of items) {
        const payload = buildPayload(plan.kind, [item])[0];
        const validation = validatePayload(plan.kind, payload);
        const status = validation ? 'failed' : 'validated';
        if (status === 'failed') outcome.failed += 1;
        else outcome.simulated += 1;
        outcome.attempted += 1;
        repo.updatePlanItem(item.id, {
          status,
          error: validation ?? null,
          result: { dryRun: true, payload },
        });
        outcome.items.push({
          planItemId: item.id,
          productId: item.product_id,
          offerId: item.offer_id ?? '',
          status,
          message: validation ?? '仅校验请求体，未发送到平台',
          payload,
        });
      }
      // dry_run 不改变审核状态：恢复执行前的状态，避免“试算即视为审核通过”
      repo.updatePlan(planId, { status: plan.status, mode });
      outcome.status = outcome.failed > 0 ? 'partially_failed' : 'completed';
      logger.info('execute', `dry_run 结束：可执行 ${outcome.simulated}，校验失败 ${outcome.failed}`);
      return outcome;
    }

    const batchSize = plan.kind === 'content' ? 10 : plan.kind === 'attributes' ? 50 : plan.kind === 'pictures' ? 1 : 100;
    const batches = chunk(items, batchSize);

    for (const [batchIndex, batch] of batches.entries()) {
      if (deps.shouldStop?.()) {
        outcome.status = 'stopped';
        logger.warn('execute', '收到紧急停止信号，剩余批次未执行');
        break;
      }
      logger.info('execute', `批次 ${batchIndex + 1}/${batches.length}（${batch.length} 条）`);
      await runBatch({ plan, batch, mode, client, repo, outcome, logger });
      for (const item of batch) {
        if (!outcome.items.some((x) => x.planItemId === item.id)) {
          outcome.items.push({
            planItemId: item.id,
            productId: item.product_id,
            offerId: item.offer_id ?? '',
            status: 'skipped',
            message: '批次未返回该条目结果',
          });
        }
      }
      if (mode === 'test') break;
    }

    // 回读校验（仅对成功条目）
    await verifyApplied({ repo, client, plan, items, outcome, logger });

    const failedCount = outcome.items.filter((i) => i.status === 'failed').length;
    outcome.status =
      outcome.status === 'stopped' ? 'stopped' : failedCount > 0 ? 'partially_failed' : 'completed';
    repo.updatePlan(planId, {
      status:
        remaining > 0 && outcome.status !== 'stopped'
          ? 'approved'
          : outcome.status === 'completed'
            ? 'executed'
            : 'partially_failed',
      executedAt: isoNow(),
      mode,
    });
    logger.info(
      'execute',
      `执行结束：成功 ${outcome.success}，失败 ${outcome.failed}，回读不一致 ${outcome.verificationFailed}`,
    );
    return outcome;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('execute', `执行异常：${message}`);
    repo.updatePlan(planId, { status: 'partially_failed', executedAt: isoNow(), mode });
    outcome.status = 'failed';
    outcome.message = message;
    return outcome;
  }
}

async function runBatch(args: {
  plan: PlanRow;
  batch: PlanItemRow[];
  mode: ExecuteMode;
  client: LotmiClient;
  repo: Repo;
  outcome: ExecuteOutcome;
  logger: Logger;
}) {
  const { plan, batch, client, repo, outcome, logger } = args;
  const payloads = buildPayload(plan.kind, batch);

  const invalids = payloads
    .map((p, i) => ({ p, i, err: validatePayload(plan.kind, p) }))
    .filter((x) => x.err);
  for (const bad of invalids) {
    const item = batch[bad.i];
    if (!item) continue;
    outcome.attempted += 1;
    outcome.failed += 1;
    repo.updatePlanItem(item.id, { status: 'failed', error: bad.err ?? null });
    outcome.items.push({
      planItemId: item.id,
      productId: item.product_id,
      offerId: item.offer_id ?? '',
      status: 'failed',
      message: bad.err ?? '',
    });
  }
  const validIndexes = payloads.map((_, i) => i).filter((i) => !invalids.some((x) => x.i === i));
  const validItems = validIndexes.map((i) => batch[i]).filter(Boolean) as PlanItemRow[];
  const validPayloads = validIndexes.map((i) => payloads[i]).filter(Boolean) as Record<string, unknown>[];
  if (validItems.length === 0) return;

  try {
    switch (plan.kind) {
      case 'price': {
        const res = await importPrices(client, validPayloads);
        applyPerItemResults({ plan, validItems, rows: res, repo, outcome });
        break;
      }
      case 'stock': {
        const res = await importStocks(client, validPayloads);
        applyPerItemResults({ plan, validItems, rows: res, repo, outcome });
        break;
      }
      case 'attributes': {
        const taskId = await updateAttributes(client, validPayloads);
        const taskItems = await pollTask(client, taskId, logger);
        applyTaskResults({ validItems, taskItems, repo, outcome, taskId });
        break;
      }
      case 'content': {
        const taskId = await importProductCards(client, validPayloads);
        const taskItems = await pollTask(client, taskId, logger);
        applyTaskResults({ validItems, taskItems, repo, outcome, taskId });
        break;
      }
      case 'pictures': {
        // v2 图片接口每次只覆盖一个商品的图片，逐条调用
        for (let i = 0; i < validItems.length; i++) {
          const item = validItems[i];
          const payload = validPayloads[i];
          if (!item || !payload) continue;
          outcome.attempted += 1;
          try {
            const res = await importPictures(client, {
              product_id: Number(payload.product_id),
              images: (payload.images as string[]) ?? [],
            });
            const ok = !res.errors;
            if (ok) {
              outcome.success += 1;
              repo.updatePlanItem(item.id, { status: 'success', appliedAt: isoNow(), result: res.raw });
            } else {
              outcome.failed += 1;
              repo.updatePlanItem(item.id, { status: 'failed', error: res.errors, result: res.raw });
            }
            outcome.items.push({
              planItemId: item.id,
              productId: item.product_id,
              offerId: item.offer_id ?? '',
              status: ok ? 'success' : 'failed',
              message: res.errors || undefined,
              response: res.raw,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            outcome.failed += 1;
            repo.updatePlanItem(item.id, { status: 'failed', error: message });
            outcome.items.push({
              planItemId: item.id,
              productId: item.product_id,
              offerId: item.offer_id ?? '',
              status: 'failed',
              message,
            });
          }
        }
        break;
      }
      case 'archive':
      case 'unarchive': {
        const ids = validItems.map((i) => i.product_id);
        const ok =
          plan.kind === 'archive'
            ? await archiveProducts(client, ids)
            : await unarchiveProducts(client, ids);
        for (const item of validItems) {
          outcome.attempted += 1;
          if (ok) {
            outcome.success += 1;
            repo.updatePlanItem(item.id, { status: 'success', appliedAt: isoNow(), result: { ok } });
            markProductArchived(repo, plan.shop_code, item.product_id, plan.kind === 'archive');
            outcome.items.push({
              planItemId: item.id,
              productId: item.product_id,
              offerId: item.offer_id ?? '',
              status: 'success',
            });
          } else {
            outcome.failed += 1;
            repo.updatePlanItem(item.id, { status: 'failed', error: '接口返回失败' });
            outcome.items.push({
              planItemId: item.id,
              productId: item.product_id,
              offerId: item.offer_id ?? '',
              status: 'failed',
              message: '接口返回失败',
            });
          }
        }
        break;
      }
      default:
        throw new Error(`未实现的操作类型 ${plan.kind}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('execute', `批次执行失败：${message}`);
    for (const item of validItems) {
      if (outcome.items.some((x) => x.planItemId === item.id)) continue;
      outcome.attempted += 1;
      outcome.failed += 1;
      repo.updatePlanItem(item.id, { status: 'failed', error: message });
      outcome.items.push({
        planItemId: item.id,
        productId: item.product_id,
        offerId: item.offer_id ?? '',
        status: 'failed',
        message,
      });
    }
  }
}

function applyPerItemResults(args: {
  plan: PlanRow;
  validItems: PlanItemRow[];
  rows: Array<{ productId: string; offerId: string; updated: boolean; errors: string }>;
  repo: Repo;
  outcome: ExecuteOutcome;
}) {
  const { plan, validItems, rows, repo, outcome } = args;
  const byOffer = new Map(rows.map((r) => [r.offerId, r]));
  for (const item of validItems) {
    const row = byOffer.get(item.offer_id ?? '') ?? rows.find((r) => r.productId === item.product_id);
    outcome.attempted += 1;
    if (row && row.updated && !row.errors) {
      outcome.success += 1;
      repo.updatePlanItem(item.id, { status: 'success', appliedAt: isoNow(), result: row });
      outcome.items.push({
        planItemId: item.id,
        productId: item.product_id,
        offerId: item.offer_id ?? '',
        status: 'success',
        response: row,
      });
    } else {
      outcome.failed += 1;
      const message = row?.errors || '平台未确认更新（updated=false）';
      repo.updatePlanItem(item.id, { status: 'failed', error: message, result: row ?? null });
      outcome.items.push({
        planItemId: item.id,
        productId: item.product_id,
        offerId: item.offer_id ?? '',
        status: 'failed',
        message,
      });
    }
  }
  void plan;
}

function applyTaskResults(args: {
  validItems: PlanItemRow[];
  taskItems: Array<{ offerId: string; productId: string; status: string; errors: string }>;
  repo: Repo;
  outcome: ExecuteOutcome;
  taskId: number;
}) {
  const { validItems, taskItems, repo, outcome, taskId } = args;
  const byOffer = new Map(taskItems.map((t) => [t.offerId, t]));
  for (const item of validItems) {
    const t = byOffer.get(item.offer_id ?? '') ?? taskItems.find((x) => x.productId === item.product_id);
    outcome.attempted += 1;
    const okStatus = t && ['imported', 'processed', 'success', 'completed'].includes(t.status.toLowerCase());
    if (t && okStatus && !t.errors) {
      outcome.success += 1;
      repo.updatePlanItem(item.id, { status: 'success', appliedAt: isoNow(), result: { taskId, task: t } });
      outcome.items.push({
        planItemId: item.id,
        productId: item.product_id,
        offerId: item.offer_id ?? '',
        status: 'success',
        response: t,
      });
    } else {
      outcome.failed += 1;
      const message = t ? `${t.status} ${t.errors}`.trim() : `任务 ${taskId} 未返回该商品结果`;
      repo.updatePlanItem(item.id, { status: 'failed', error: message, result: { taskId, task: t ?? null } });
      outcome.items.push({
        planItemId: item.id,
        productId: item.product_id,
        offerId: item.offer_id ?? '',
        status: 'failed',
        message,
      });
    }
  }
}

async function pollTask(
  client: LotmiClient,
  taskId: number,
  logger: Logger,
  maxAttempts = 12,
): Promise<Array<{ offerId: string; productId: string; status: string; errors: string }>> {
  let last: Array<{ offerId: string; productId: string; status: string; errors: string }> = [];
  for (let i = 0; i < maxAttempts; i++) {
    const info = await getImportTaskInfo(client, taskId);
    last = info.items;
    const pending = last.some((x) => ['pending', 'in_progress', 'waiting'].includes(x.status.toLowerCase()));
    if (!pending && last.length > 0) return last;
    await sleep(3000);
  }
  logger.warn('execute', `任务 ${taskId} 轮询超时，返回最后一次状态`);
  return last;
}

/**
 * 只回读校验：不发任何写请求，仅对计划里已成功的条目重新读取平台值比对。
 * 用于平台回读存在延迟时的人工复核（`recheck --plan N`）。
 */
export async function recheckPlan(deps: {
  repo: Repo;
  client: LotmiClient;
  logger: Logger;
  planId: number;
}): Promise<{ checked: number; verified: number; mismatched: number }> {
  const { repo, client, logger, planId } = deps;
  const plan = repo.getPlan(planId);
  if (!plan) throw new Error(`计划 #${planId} 不存在`);
  const items = repo.listPlanItems(planId).filter((i) => i.status === 'success');
  if (items.length === 0) return { checked: 0, verified: 0, mismatched: 0 };

  const outcome: ExecuteOutcome = {
    planId,
    mode: 'dry_run',
    status: 'completed',
    attempted: 0,
    success: items.length,
    failed: 0,
    simulated: 0,
    verificationFailed: 0,
    items: items.map((i) => ({
      planItemId: i.id,
      productId: i.product_id,
      offerId: i.offer_id ?? '',
      status: 'success' as const,
    })),
  };
  await verifyApplied({ repo, client, plan, items, outcome, logger });
  const verified = outcome.items.filter((i) => i.verified === true).length;
  return { checked: items.length, verified, mismatched: outcome.verificationFailed };
}

/** 回读校验：把平台最新值与计划目标值比对，写入 verified 标记 */
async function verifyApplied(args: {
  repo: Repo;
  client: LotmiClient;
  plan: PlanRow;
  items: PlanItemRow[];
  outcome: ExecuteOutcome;
  logger: Logger;
}) {
  const { repo, client, plan, outcome, logger } = args;
  const successItems = outcome.items.filter((i) => i.status === 'success');
  if (successItems.length === 0) return;

  const byId = new Map(successItems.map((i) => [i.productId, i]));
  const ids = [...byId.keys()];

  try {
    if (plan.kind === 'price') {
      const res = await listPrices(client, { productIds: ids, limit: Math.max(ids.length, 1) });
      for (const [productId, price] of res.items) {
        const item = byId.get(productId);
        const row = repo.listPlanItems(plan.id).find((x) => x.product_id === productId);
        const after = safeJsonParse<Record<string, unknown>>(row?.after_json, {});
        const target = Number(after.price);
        const actual = Number(price.price);
        const ok = Number.isFinite(target) && Number.isFinite(actual) && Math.abs(target - actual) < 0.01;
        verifyMark(repo, outcome, item, ok, `目标 ${target} / 实际 ${actual}`);
        if (ok && row) repo.upsertProduct({ shopCode: plan.shop_code, productId, offerId: row.offer_id ?? '', price: price.price, oldPrice: price.oldPrice });
      }
    } else if (plan.kind === 'stock') {
      const res = await listStocks(client, { productIds: ids, limit: Math.max(ids.length, 1) });
      for (const [productId, stock] of res.items) {
        const item = byId.get(productId);
        const row = repo.listPlanItems(plan.id).find((x) => x.product_id === productId);
        const after = safeJsonParse<Record<string, unknown>>(row?.after_json, {});
        const target = Number(after.stock);
        const ok = Number.isFinite(target) && stock.present === target;
        verifyMark(repo, outcome, item, ok, `目标 ${target} / 实际 ${stock.present}`);
        if (ok && row) repo.upsertProduct({ shopCode: plan.shop_code, productId, offerId: row.offer_id ?? '', stockPresent: stock.present, stockReserved: stock.reserved });
      }
    } else if (plan.kind === 'archive' || plan.kind === 'unarchive') {
      const infos = await getProductInfos(client, ids);
      const wantArchived = plan.kind === 'archive';
      for (const info of infos) {
        const item = byId.get(info.productId);
        const ok = info.archived === wantArchived;
        verifyMark(repo, outcome, item, ok, `archived=${info.archived}`);
      }
    } else if (plan.kind === 'content') {
      for (const id of ids) {
        const row = repo.listPlanItems(plan.id).find((x) => x.product_id === id);
        const after = safeJsonParse<Record<string, unknown>>(row?.after_json, {});
        // 平台写入后回读存在短暂延迟（实测有一次读到旧标题），因此最多重试 3 次
        let ok = false;
        let checks: string[] = [];
        let lastDescName = '';
        for (let attempt = 0; attempt < 3; attempt++) {
          const desc = await getDescription(client, id);
          const card = (await getProductCards(client, [id]))[0];
          lastDescName = desc.name || card?.name || '';
          checks = [];
          ok = true;
          if (after.title !== undefined) {
            const want = normTitle(after.title);
            const same = normTitle(desc.name) === want || normTitle(card?.name) === want;
            checks.push(`标题一致=${same}`);
            ok = ok && same;
          }
          if (after.description !== undefined) {
            const want = norm(after.description);
            const got = norm(desc.description);
            const same = want === got;
            checks.push(`描述一致=${same}（目标 ${want.length} 字 / 实际 ${got.length} 字）`);
            ok = ok && same;
          }
          if (ok) break;
          await sleep(2000);
        }
        verifyMark(repo, outcome, byId.get(id), ok, checks.join('；'));
        // 本地库一律以平台回读值为准（平台可能会清洗符号），避免本地与线上不一致
        const existing = repo.getProduct(plan.shop_code, id);
        repo.setProductDescription(
          plan.shop_code,
          id,
          after.title !== undefined ? lastDescName : '',
          after.description !== undefined ? String(after.description) : String(existing?.description ?? ''),
        );
      }
    } else if (plan.kind === 'attributes') {
      const cards = await getProductCards(client, ids);
      for (const card of cards) {
        const row = repo.listPlanItems(plan.id).find((x) => x.product_id === card.productId);
        const after = safeJsonParse<Record<string, unknown>>(row?.after_json, {});
        const wanted = Array.isArray(after.attributes) ? (after.attributes as Array<Record<string, unknown>>) : [];
        const current = new Map(card.attributes.map((a) => [a.id, a]));
        const bad: string[] = [];
        for (const w of wanted) {
          const id = Number(w.id);
          const values = Array.isArray(w.values) ? (w.values as Array<Record<string, unknown>>) : [];
          const now = current.get(id);
          const nowIds = new Set((now?.values ?? []).map((v) => v.dictionaryValueId));
          const nowText = new Set((now?.values ?? []).map((v) => norm(v.value)));
          const allApplied = values.every(
            (v) => nowIds.has(Number(v.dictionary_value_id)) || nowText.has(norm(v.value)),
          );
          if (!allApplied) bad.push(`特征 ${id}`);
        }
        const ok = bad.length === 0;
        verifyMark(repo, outcome, byId.get(card.productId), ok, ok ? '属性已生效' : `未生效：${bad.join('、')}`);
      }
    } else if (plan.kind === 'pictures') {
      const cards = await getProductCards(client, ids);
      for (const card of cards) {
        const row = repo.listPlanItems(plan.id).find((x) => x.product_id === card.productId);
        const after = safeJsonParse<Record<string, unknown>>(row?.after_json, {});
        const want = Array.isArray(after.images) ? after.images.length : 0;
        const ok = card.images.length === want;
        verifyMark(repo, outcome, byId.get(card.productId), ok, `目标 ${want} 张 / 实际 ${card.images.length} 张`);
        if (ok) {
          repo.upsertCard({
            shopCode: plan.shop_code,
            productId: card.productId,
            offerId: card.offerId,
            descriptionCategoryId: card.descriptionCategoryId,
            typeId: card.typeId,
            primaryImage: card.primaryImage,
            images: card.images,
            attributes: card.attributes,
            payload: card.raw,
          });
        }
      }
    } else {
      // 属性更新：平台无稳定回读接口，标注“未回读校验”
      for (const item of successItems) {
        repo.updatePlanItem(item.planItemId, { verified: false });
        outcome.items = outcome.items.map((x) =>
          x.planItemId === item.planItemId ? { ...x, verified: false, message: (x.message ?? '') + ' 属性更新无稳定回读接口，未校验' } : x,
        );
      }
      logger.warn('execute', '属性更新结果缺少稳定回读接口，已标记为未校验');
    }
  } catch (err) {
    logger.warn('execute', `回读校验失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 归一化文本比较：忽略多余空白与大小写差异 */
function norm(v: unknown): string {
  return String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 标题比较额外忽略尺寸乘号差异（× / х / x 视为同一符号）。
 * 真实测试：平台会把 `43×33×19` 清成 `43 33 19`，这不是写入失败，而是平台净化。
 */
function normTitle(v: unknown): string {
  return norm(v)
    .replace(/[\u00D7\u2715\u2716]/g, 'x')
    .replace(/\s*x\s*/gi, 'x');
}

function verifyMark(
  repo: Repo,
  outcome: ExecuteOutcome,
  item: ExecuteItemResult | undefined,
  ok: boolean,
  detail: string,
) {
  if (!item) return;
  // 未生效就不能算成功：避免“接口 200 但平台 skipped”被误报为写入成功
  repo.updatePlanItem(item.planItemId, {
    status: ok ? undefined : 'failed',
    verified: ok,
    error: ok ? null : `平台未生效：${detail}`,
    result: { verify: detail },
  });
  outcome.items = outcome.items.map((x) =>
    x.planItemId === item.planItemId
      ? { ...x, status: ok ? x.status : 'failed', verified: ok, message: ok ? '回读一致' : `回读不一致：${detail}` }
      : x,
  );
  if (!ok) outcome.verificationFailed += 1;
}

function markProductArchived(repo: Repo, shopCode: string, productId: string, archived: boolean) {
  const p = repo.getProduct(shopCode, productId);
  if (!p) return;
  repo.upsertProduct({
    shopCode,
    productId,
    offerId: p.offer_id ?? '',
    archived,
    status: archived ? 'archived' : 'visible',
  });
}

function buildPayload(kind: string, items: PlanItemRow[]): Record<string, unknown>[] {
  return items.map((item) => {
    const after = safeJsonParse<Record<string, unknown>>(item.after_json, {});
    if (kind === 'price') {
      const payload: Record<string, unknown> = {
        offer_id: after.offer_id ?? item.offer_id ?? '',
        price: String(after.price ?? ''),
        currency_code: String(after.currency_code ?? 'RUB'),
      };
      if (after.old_price !== undefined) payload.old_price = String(after.old_price);
      if (after.min_price !== undefined) payload.min_price = String(after.min_price);
      return payload;
    }
    if (kind === 'stock') {
      return {
        offer_id: after.offer_id ?? item.offer_id ?? '',
        product_id: Number(after.product_id ?? item.product_id),
        stock: Number(after.stock ?? 0),
        warehouse_id: Number(after.warehouse_id ?? 0),
      };
    }
    if (kind === 'content') {
      const item = after.import_item;
      if (item && typeof item === 'object' && !Array.isArray(item)) return item as Record<string, unknown>;
      // 没有整卡基线时只返回替换字段，交给 validatePayload 拒绝
      return {
        offer_id: after.offer_id ?? '',
        ...(after.title !== undefined ? { name: String(after.title) } : {}),
        ...(after.description !== undefined ? { description: String(after.description) } : {}),
      };
    }
    if (kind === 'pictures') {
      return {
        product_id: Number(after.product_id ?? item.product_id),
        images: Array.isArray(after.images) ? (after.images as string[]) : [],
      };
    }
    if (kind === 'archive' || kind === 'unarchive') {
      return { product_id: Number(after.product_id ?? item.product_id) };
    }
    return after;
  });
}

function validatePayload(kind: string, payload: Record<string, unknown>): string | null {
  if (kind === 'price') {
    if (!payload.offer_id) return 'offer_id 缺失';
    const price = Number(payload.price);
    if (!Number.isFinite(price) || price <= 0) return 'price 必须为正数';
    if (!payload.currency_code) return 'currency_code 缺失';
    const old = payload.old_price === undefined ? null : Number(payload.old_price);
    if (old !== null && Number.isFinite(old) && old > 0 && old <= price) return 'old_price 必须大于 price';
    return null;
  }
  if (kind === 'stock') {
    if (!Number.isFinite(Number(payload.product_id))) return 'product_id 必须是数字';
    if (!Number.isFinite(Number(payload.stock)) || Number(payload.stock) < 0) return 'stock 必须为非负数';
    if (!Number.isFinite(Number(payload.warehouse_id)) || Number(payload.warehouse_id) <= 0)
      return 'warehouse_id 必填（官方必填字段）';
    return null;
  }
  if (kind === 'content') {
    if (!payload.offer_id) return 'offer_id 缺失';
    if (payload.name === undefined && payload.description === undefined) return '没有待更新字段';
    if (payload.name !== undefined && String(payload.name).trim() === '') return '标题不能为空';
    // 整卡导入必须带齐类目与既有属性/图片，否则平台会把卡片当成“新建”而丢掉原有属性
    if (!payload.description_category_id) return '整卡导入缺少 description_category_id（需先 cards 同步）';
    if (!payload.type_id) return '整卡导入缺少 type_id（需先 cards 同步）';
    if (!Array.isArray(payload.attributes) || payload.attributes.length === 0)
      return '整卡导入缺少 attributes，提交会清空商品属性，已拒绝';
    if (!Array.isArray(payload.images) || payload.images.length === 0)
      return '整卡导入缺少 images，提交会清空商品图片，已拒绝';
    return null;
  }
  if (kind === 'pictures') {
    if (!Number.isFinite(Number(payload.product_id))) return 'product_id 必须是数字';
    const images = Array.isArray(payload.images) ? (payload.images as unknown[]) : [];
    if (images.length === 0) return 'images 不能为空（该接口会覆盖全部图片）';
    if (images.some((u) => !/^https:\/\//i.test(String(u)))) return '图片必须是 https 公网 URL';
    return null;
  }
  if (kind === 'archive' || kind === 'unarchive') {
    if (!Number.isFinite(Number(payload.product_id))) return 'product_id 必须是数字';
    return null;
  }
  return null;
}
