/**
 * 连接与权限探测（只读）。
 * 只调用读接口，不产生任何业务变更；结果写入 api_probes 表，作为“是否允许执行写操作”的依据。
 */
import { LotmiClient } from '../api/client.ts';
import { ENDPOINTS, type EndpointKey } from '../api/endpoints.ts';
import { DEFAULT_BASE_URL, LEGACY_BASE_URL, type ShopConfig } from '../config/env.ts';
import { getCategoryTree, getUploadQuota, listPrices, listProducts, listStocks, getProductInfos, getDescription, getProductCards, getCategoryAttributes, getCategoryAttributeValues } from '../api/products.ts';
import type { Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';

export type ProbeRow = {
  endpoint: string;
  title: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  error?: string;
  note?: string;
};

export type ProbeSummary = {
  shopCode: string;
  clientIdMasked: string;
  baseUrl: string;
  totalProducts: number;
  sampleProductId?: string;
  rows: ProbeRow[];
  readOk: number;
  readFail: number;
};

export async function probeShop(args: {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
}): Promise<ProbeSummary> {
  const { client, repo, logger, shopCode } = args;
  const rows: ProbeRow[] = [];
  let sampleProductId: string | undefined;
  let totalProducts = 0;

  const record = (key: EndpointKey, ok: boolean, status: number, latencyMs: number, error?: string, note?: string) => {
    const def = ENDPOINTS[key];
    rows.push({ endpoint: def.path, title: def.title, ok, status, latencyMs, error, note });
    repo.addProbe({ shopCode, endpoint: def.path, ok, status, latencyMs, error });
  };

  // 1) 商品列表
  const start = Date.now();
  try {
    const page = await listProducts(client, { limit: 1 });
    totalProducts = page.totalItems;
    sampleProductId = page.items[0]?.productId;
    record('productList', true, 200, Date.now() - start, undefined, `total_items=${page.totalItems}`);
  } catch (err) {
    record('productList', false, statusOf(err), Date.now() - start, msgOf(err));
    logger.error('probe', `店铺 ${shopCode} 商品列表探测失败：${msgOf(err)}`);
  }

  // 2) 商品详情 / 描述（需要样本 id）
  if (sampleProductId) {
    const s2 = Date.now();
    try {
      await getProductInfos(client, [sampleProductId]);
      record('productInfoList', true, 200, Date.now() - s2);
    } catch (err) {
      record('productInfoList', false, statusOf(err), Date.now() - s2, msgOf(err));
    }
    const s3 = Date.now();
    try {
      await getDescription(client, sampleProductId);
      record('productDescription', true, 200, Date.now() - s3);
    } catch (err) {
      record('productDescription', false, statusOf(err), Date.now() - s3, msgOf(err));
    }
  } else {
    record('productInfoList', false, 0, 0, '店铺没有可探测的商品', '跳过');
    record('productDescription', false, 0, 0, '店铺没有可探测的商品', '跳过');
  }

  // 3) 价格 / 库存
  const s4 = Date.now();
  try {
    await listPrices(client, { limit: 1 });
    record('productPrices', true, 200, Date.now() - s4);
  } catch (err) {
    record('productPrices', false, statusOf(err), Date.now() - s4, msgOf(err));
  }
  const s5 = Date.now();
  try {
    const stocks = await listStocks(client, { limit: 10 });
    let wh = 0;
    for (const [productId, snap] of stocks.items) {
      if (snap.warehouses.length === 0) continue;
      repo.replaceProductWarehouses(shopCode, productId, snap.warehouses);
      wh += snap.warehouses.length;
    }
    record(
      'productStocks',
      true,
      200,
      Date.now() - s5,
      undefined,
      wh > 0
        ? `样本 ${stocks.items.size} 个商品，共 ${wh} 条仓维度库存（库存更新用这些 warehouse_id）`
        : `样本 ${stocks.items.size} 个商品，仓库号为空（stocks[].warehouse_ids=[]）：该店铺可能是统一 FBS 库存，库存更新前必须确认仓库号`,
    );
  } catch (err) {
    record('productStocks', false, statusOf(err), Date.now() - s5, msgOf(err));
  }

  // 4) 整卡 / 类目字典
  let categoryId = '';
  let typeId = '';
  const s6 = Date.now();
  if (sampleProductId) {
    try {
      const cards = await getProductCards(client, [sampleProductId]);
      const card = cards[0];
      categoryId = card?.descriptionCategoryId ?? '';
      typeId = card?.typeId ?? '';
      record(
        'productAttributes',
        true,
        200,
        Date.now() - s6,
        undefined,
        `属性 ${card?.attributes.length ?? 0} 项，图片 ${card?.images.length ?? 0} 张`,
      );
    } catch (err) {
      record('productAttributes', false, statusOf(err), Date.now() - s6, msgOf(err));
    }
  } else {
    record('productAttributes', false, 0, 0, '店铺没有可探测的商品', '跳过');
  }

  const s7 = Date.now();
  if (categoryId && typeId) {
    try {
      const attrs = await getCategoryAttributes(client, { descriptionCategoryId: categoryId, typeId });
      record(
        'categoryAttributes',
        true,
        200,
        Date.now() - s7,
        undefined,
        `类目 ${categoryId}/${typeId} 共 ${attrs.length} 个特征，必填 ${attrs.filter((a) => a.isRequired).length} 个`,
      );
      const firstDict = attrs.find((a) => a.isRequired && a.dictionaryId > 0) ?? attrs.find((a) => a.dictionaryId > 0);
      if (firstDict) {
        const s8 = Date.now();
        const res = await getCategoryAttributeValues(client, {
          descriptionCategoryId: categoryId,
          typeId,
          attributeId: firstDict.id,
          limit: 5,
        });
        record(
          'categoryAttributeValues',
          res.values.length > 0,
          res.values.length > 0 ? 200 : 0,
          Date.now() - s8,
          res.values.length > 0 ? undefined : '字典为空或该特征不支持取值列表',
          `特征 ${firstDict.id}(${firstDict.name}) 取值 ${res.values.length} 条`,
        );
      }
    } catch (err) {
      record('categoryAttributes', false, statusOf(err), Date.now() - s7, msgOf(err));
    }
  } else {
    record('categoryAttributes', false, 0, 0, '样本商品缺少类目 id', '跳过');
  }

  const s9 = Date.now();
  try {
    await getCategoryTree(client);
    record('categoryTree', true, 200, Date.now() - s9);
  } catch (err) {
    record('categoryTree', false, statusOf(err), Date.now() - s9, msgOf(err));
  }
  const s10 = Date.now();
  try {
    await getUploadQuota(client);
    record('uploadQuota', true, 200, Date.now() - s10);
  } catch (err) {
    record('uploadQuota', false, statusOf(err), Date.now() - s10, msgOf(err));
  }

  const readRows = rows.filter((r) => !ENDPOINTS[findKey(r.endpoint)]?.write);
  const summary: ProbeSummary = {
    shopCode,
    clientIdMasked: '****',
    baseUrl: client.shop.baseUrl,
    totalProducts,
    sampleProductId,
    rows,
    readOk: readRows.filter((r) => r.ok).length,
    readFail: readRows.filter((r) => !r.ok).length,
  };
  logger.info('probe', `店铺 ${shopCode} 探测完成：读接口成功 ${summary.readOk}，失败 ${summary.readFail}`);
  return summary;
}

function findKey(path: string): EndpointKey {
  const entry = (Object.keys(ENDPOINTS) as EndpointKey[]).find((k) => ENDPOINTS[k].path === path);
  return entry ?? 'productList';
}

/**
 * 网关核对：官方文档标注的 Server 为 api-seller.lotmi.cn，旧域名为 api-seller.ozon.ru。
 * 用同一套凭据对候选网关各发 1 个只读请求，帮助判断当前 Key 在哪个域名生效。
 */
export type GatewayCheck = {
  baseUrl: string;
  isConfigured: boolean;
  ok: boolean;
  status: number;
  latencyMs: number;
  error?: string;
};

export async function checkGateways(
  shop: ShopConfig,
  opts: { timeoutMs?: number; rateLimitRps?: number } = {},
): Promise<GatewayCheck[]> {
  const candidates = [...new Set([shop.baseUrl, DEFAULT_BASE_URL, LEGACY_BASE_URL].filter(Boolean))];
  const out: GatewayCheck[] = [];
  for (const baseUrl of candidates) {
    const temp = new LotmiClient(
      { ...shop, baseUrl },
      {
        timeoutMs: Math.min(opts.timeoutMs ?? 30000, 15000),
        rateLimitRps: opts.rateLimitRps ?? 5,
        maxRetries: 0,
      },
    );
    const res = await temp.call(
      ENDPOINTS.productList,
      { filter: { offer_id: [], product_id: [], skus: [], visibility: 'ALL' }, last_id: '', limit: 1 },
      { retries: 0 },
    );
    out.push({
      baseUrl,
      isConfigured: baseUrl === shop.baseUrl,
      ok: res.ok,
      status: res.status,
      latencyMs: res.durationMs,
      error: res.error?.message,
    });
  }
  return out;
}
function statusOf(err: unknown): number {
  const anyErr = err as { status?: number };
  return typeof anyErr?.status === 'number' ? anyErr.status : 0;
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
