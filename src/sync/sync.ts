/**
 * 商品同步：增量 + 断点续跑。
 * 分页策略（依据官方契约）：
 *   /v3/product/list 用 last_id 游标（limit ≤ 1000），游标每批落库，进程中断后可从 last_id 继续；
 *   /v3/product/info/list 批量取详情（≤100 个/批）；
 *   /v5/product/info/prices 与 /v4/product/info/stocks 用 product_id 过滤批量取价格与库存。
 */
import type { LotmiClient } from '../api/client.ts';
import { getDescription, getProductInfos, listPrices, listProducts, listStocks } from '../api/products.ts';
import type { ProductUpsert, ProductRow, Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { buildDuplicateIndex, diagnoseProduct } from '../diagnose/rules.ts';

export type SyncResult = {
  scanned: number;
  created: number;
  updated: number;
  unchanged: number;
  cursor: string;
  totalItems: number;
  status: 'done' | 'paused' | 'stopped' | 'error';
  error?: string;
};

export type SyncDeps = {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
  pageSize?: number;
  chunkSize?: number;
  maxProducts?: number;
  visibility?: string;
  restart?: boolean;
  shouldStop?: () => boolean;
  onProgress?: (p: { scanned: number; created: number; updated: number; totalItems: number }) => void;
};

const KIND = 'products';

export async function syncProducts(deps: SyncDeps): Promise<SyncResult> {
  const { client, repo, logger, shopCode } = deps;
  const pageSize = Math.min(Math.max(deps.pageSize ?? 200, 1), 1000);
  const chunkSize = Math.min(Math.max(deps.chunkSize ?? 100, 1), 100);
  const maxProducts = deps.maxProducts ?? Number.POSITIVE_INFINITY;

  const state = repo.getSyncState(shopCode, KIND);
  let cursor = deps.restart ? '' : (state?.cursor ?? '');
  let processed = deps.restart ? 0 : Number(state?.processed ?? 0);
  let totalItems = state?.total ?? 0;

  const result: SyncResult = {
    scanned: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    cursor,
    totalItems,
    status: 'done',
  };

  repo.saveSyncState({ shopCode, kind: KIND, cursor, processed, total: totalItems, status: 'running' });
  logger.info('sync', `开始同步（last_id=${cursor || '(从头)'}，历史已处理 ${processed} 条）`);

  try {
    let hasMore = true;
    while (hasMore) {
      if (deps.shouldStop?.()) {
        result.status = 'stopped';
        logger.warn('sync', '收到紧急停止信号，游标已保存，可续跑');
        break;
      }
      if (result.scanned >= maxProducts) {
        result.status = 'paused';
        logger.info('sync', `达到本次上限 ${maxProducts} 条，游标已保存`);
        break;
      }

      const page = await listProducts(client, {
        lastId: cursor,
        limit: pageSize,
        visibility: deps.visibility ?? 'ALL',
      });
      totalItems = page.totalItems || totalItems;
      if (page.items.length === 0) break;
      const slice = page.items.slice(0, Math.max(0, maxProducts - result.scanned));
      for (let i = 0; i < slice.length; i += chunkSize) {
        if (deps.shouldStop?.()) {
          result.status = 'stopped';
          break;
        }
        const chunk = slice.slice(i, i + chunkSize);
        const counters = await processChunk({
          client,
          repo,
          logger,
          shopCode,
          ids: chunk.map((c) => c.productId),
          refs: chunk,
        });
        result.created += counters.created;
        result.updated += counters.updated;
        result.unchanged += counters.unchanged;
        result.scanned += chunk.length;
        processed += chunk.length;

        repo.saveSyncState({
          shopCode,
          kind: KIND,
          cursor: page.lastId || '',
          processed,
          total: totalItems,
          status: 'running',
        });
        deps.onProgress?.({
          scanned: result.scanned,
          created: result.created,
          updated: result.updated,
          totalItems,
        });
      }

      const prevCursor = cursor;
      cursor = page.lastId || '';
      result.cursor = cursor;
      result.totalItems = totalItems;
      // 官方契约：只要还返回 last_id 就说明还有下一页（末页数量可能小于 limit，不能据此提前停）
      if (!cursor || cursor === prevCursor) hasMore = false;
      if (result.status === 'stopped') break;
    }
  } catch (err) {
    result.status = 'error';
    result.error = errMsg(err);
    repo.saveSyncState({
      shopCode,
      kind: KIND,
      cursor,
      processed,
      total: totalItems,
      status: 'error',
      error: result.error,
    });
    logger.error('sync', `同步失败：${result.error}`);
    return result;
  }

  repo.saveSyncState({
    shopCode,
    kind: KIND,
    cursor,
    processed,
    total: totalItems,
    status: result.status === 'done' ? 'done' : 'paused',
  });

  refreshAllIssues(repo, shopCode, logger);
  logger.info(
    'sync',
    `同步结束：新增 ${result.created}，更新 ${result.updated}，未变 ${result.unchanged}（状态 ${result.status}）`,
    { scanned: result.scanned, totalItems },
  );
  return result;
}

async function processChunk(args: {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
  ids: string[];
  refs: Array<{ productId: string; offerId: string }>;
}): Promise<{ created: number; updated: number; unchanged: number }> {
  const { client, repo, logger, shopCode, ids, refs } = args;
  const counters = { created: 0, updated: 0, unchanged: 0 };

  const infos = await getProductInfos(client, ids);
  const infoById = new Map(infos.map((i) => [i.productId, i]));

  let prices = new Map<string, { price: string; oldPrice: string; minPrice: string; currency: string }>();
  let stocks = new Map<string, { present: number; reserved: number }>();
  try {
    const res = await listPrices(client, { productIds: ids, limit: Math.max(ids.length, 1) });
    prices = res.items;
  } catch (err) {
    logger.warn('sync', `价格读取失败（可能缺价格权限，商品仍会入库）：${errMsg(err)}`);
  }
  try {
    const res = await listStocks(client, { productIds: ids, limit: Math.max(ids.length, 1) });
    stocks = res.items;
  } catch (err) {
    logger.warn('sync', `库存读取失败（可能缺库存权限，商品仍会入库）：${errMsg(err)}`);
  }

  for (const ref of refs) {
    const info = infoById.get(ref.productId);
    const price = prices.get(ref.productId);
    const stock = stocks.get(ref.productId);
    const upsert: ProductUpsert = {
      shopCode,
      productId: ref.productId,
      offerId: info?.offerId || ref.offerId,
      sku: info?.sku,
      name: info?.name,
      categoryId: info?.categoryId,
      descriptionCategoryId: info?.descriptionCategoryId,
      typeId: info?.typeId,
      price: price?.price,
      oldPrice: price?.oldPrice,
      minPrice: price?.minPrice,
      currency: price?.currency,
      stockPresent: stock?.present,
      stockReserved: stock?.reserved,
      status: info ? (info.archived ? 'archived' : info.visible ? 'visible' : 'invisible') : undefined,
      archived: info?.archived,
      visible: info?.visible,
      imageCount: info?.images.length ?? 0,
      primaryImage: info?.primaryImage,
      images: info?.images,
      raw: info?.raw,
    };
    const outcome = repo.upsertProduct(upsert);
    counters[outcome] += 1;
    const row = repo.getProduct(shopCode, ref.productId);
    if (row) repo.replaceIssues(shopCode, ref.productId, diagnoseProduct(row));
  }
  return counters;
}

/** 同步后统一重算问题（含跨商品重复标题），对几千条规模足够快 */
export function refreshAllIssues(repo: Repo, shopCode: string, logger?: Logger) {
  const all: ProductRow[] = [];
  let offset = 0;
  const pageSize = 500;
  for (;;) {
    const page = repo.searchProducts({ shopCode, limit: pageSize, offset });
    all.push(...page.rows);
    if (page.rows.length < pageSize) break;
    offset += pageSize;
    if (offset > 100000) break;
  }
  const idx = buildDuplicateIndex(all);
  for (const row of all) {
    repo.replaceIssues(shopCode, row.product_id, diagnoseProduct(row, idx));
  }
  logger?.info('diagnose', `重算体检完成，共 ${all.length} 个商品`);
}

/** 按需补齐描述（逐条调用，只在 AI 生成前使用，避免全量拉取） */
export async function fetchDescriptionFor(
  client: LotmiClient,
  repo: Repo,
  logger: Logger,
  shopCode: string,
  productId: string,
): Promise<{ name: string; description: string } | null> {
  try {
    const desc = await getDescription(client, productId);
    repo.setProductDescription(shopCode, productId, desc.name, desc.description);
    return desc;
  } catch (err) {
    logger.warn('sync', `读取商品 ${productId} 描述失败：${errMsg(err)}`);
    return null;
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
