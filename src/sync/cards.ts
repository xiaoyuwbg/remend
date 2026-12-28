/**
 * 整卡（属性 / 图片 / 重量尺寸）与类目属性字典同步。
 *
 * 为什么需要它：
 * - 平台没有任何“只改标题”的接口，改写标题/描述必须走整卡导入；
 *   整卡导入的正确姿势是“取平台真实卡片 → 只替换 name/description → 原样提交其余字段”，
 *   所以必须先落库一份可信卡片基线。
 * - 写属性时的 attribute_id / dictionary_value_id 必须来自平台字典，不能自造。
 */
import type { LotmiClient } from '../api/client.ts';
import {
  getCategoryAttributeValues,
  getCategoryAttributes,
  getDescription,
  getProductCards,
} from '../api/products.ts';
import type { Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { chunk } from '../core/util.ts';

export type CardSyncResult = {
  requested: number;
  fetched: number;
  failed: number;
  descriptions: number;
  status: 'done' | 'paused' | 'stopped' | 'error';
  error?: string;
};

export type CardSyncDeps = {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
  productIds?: string[];
  limit?: number;
  chunkSize?: number;
  /** 同时补齐 description（每个商品一次请求，仅在有需要时开启） */
  withDescriptions?: boolean;
  shouldStop?: () => boolean;
  onProgress?: (p: { fetched: number; total: number }) => void;
};

export async function syncCards(deps: CardSyncDeps): Promise<CardSyncResult> {
  const { client, repo, logger, shopCode } = deps;
  const limit = deps.limit ?? 200;
  const chunkSize = Math.min(Math.max(deps.chunkSize ?? 100, 1), 1000);

  let ids: string[];
  if (deps.productIds && deps.productIds.length > 0) {
    ids = deps.productIds;
  } else {
    ids = repo
      .searchProducts({ shopCode, limit: Math.min(limit, 500) })
      .rows.map((r) => r.product_id);
    if (ids.length === 0) ids = repo.productIdsWithoutCard(shopCode, limit);
  }

  const result: CardSyncResult = {
    requested: ids.length,
    fetched: 0,
    failed: 0,
    descriptions: 0,
    status: 'done',
  };

  try {
    for (const part of chunk(ids, chunkSize)) {
      if (deps.shouldStop?.()) {
        result.status = 'stopped';
        break;
      }
      const cards = await getProductCards(client, part);
      const byId = new Map(cards.map((c) => [c.productId, c]));
      for (const id of part) {
        const card = byId.get(id);
        if (!card) {
          result.failed += 1;
          logger.warn('cards', `商品 ${id} 未返回卡片（可能已删除或无权限）`);
          continue;
        }
        repo.upsertCard({
          shopCode,
          productId: card.productId || id,
          offerId: card.offerId,
          descriptionCategoryId: card.descriptionCategoryId,
          typeId: card.typeId,
          primaryImage: card.primaryImage,
          images: card.images,
          attributes: card.attributes,
          payload: card.raw,
        });
        result.fetched += 1;
      }
      deps.onProgress?.({ fetched: result.fetched, total: ids.length });
    }

    if (deps.withDescriptions && result.status === 'done') {
      for (const id of ids) {
        if (deps.shouldStop?.()) {
          result.status = 'stopped';
          break;
        }
        try {
          const desc = await getDescription(client, id);
          repo.setProductDescription(shopCode, id, desc.name, desc.description);
          result.descriptions += 1;
        } catch (err) {
          logger.warn('cards', `读取 ${id} 描述失败：${errMsg(err)}`);
        }
      }
    }
  } catch (err) {
    result.status = 'error';
    result.error = errMsg(err);
    logger.error('cards', `整卡同步失败：${result.error}`);
  }

  logger.info(
    'cards',
    `整卡同步结束：成功 ${result.fetched}，失败 ${result.failed}，描述 ${result.descriptions}（${result.status}）`,
  );
  return result;
}

export type DictionarySyncResult = {
  attributes: number;
  required: number;
  dictionaryAttributes: number;
  values: number;
  skipped: number;
  error?: string;
};

/** 同步某类目的属性字典（只取必填 + 有字典的属性值，避免几百次无意义请求） */
export async function syncCategoryDictionary(deps: {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
  descriptionCategoryId: string;
  typeId: string;
  language?: string;
  maxAttributes?: number;
  valuesPerAttribute?: number;
}): Promise<DictionarySyncResult> {
  const { client, repo, logger, shopCode, descriptionCategoryId, typeId } = deps;
  const out: DictionarySyncResult = {
    attributes: 0,
    required: 0,
    dictionaryAttributes: 0,
    values: 0,
    skipped: 0,
  };
  const attrs = await getCategoryAttributes(client, {
    descriptionCategoryId,
    typeId,
    language: deps.language,
  });
  repo.upsertCategoryAttributes(shopCode, descriptionCategoryId, typeId, attrs);
  out.attributes = attrs.length;
  out.required = attrs.filter((a) => a.isRequired).length;

  const targets = attrs
    .filter((a) => a.isRequired && a.dictionaryId > 0)
    .slice(0, deps.maxAttributes ?? 30);
  out.skipped = attrs.filter((a) => a.isRequired && a.dictionaryId > 0).length - targets.length;

  for (const attr of targets) {
    try {
      let lastValueId = 0;
      const collected: Array<{ id: number; value: string; info: string; picture: string }> = [];
      for (let page = 0; page < 20; page++) {
        const res = await getCategoryAttributeValues(client, {
          descriptionCategoryId,
          typeId,
          attributeId: attr.id,
          language: deps.language,
          limit: deps.valuesPerAttribute ?? 1000,
          lastValueId,
        });
        if (res.values.length === 0) break;
        collected.push(...res.values);
        lastValueId = res.values[res.values.length - 1]?.id ?? 0;
        if (!res.hasNext || lastValueId <= 0) break;
      }
      if (collected.length > 0) {
        // 分页要全部收齐后再一次性写入，否则每页都会覆盖上一页
        repo.replaceCategoryAttributeValues(shopCode, descriptionCategoryId, typeId, attr.id, collected);
        out.dictionaryAttributes += 1;
        out.values += collected.length;
      }
    } catch (err) {
      logger.warn('dict', `特征 ${attr.id}(${attr.name}) 字典值读取失败：${errMsg(err)}`);
    }
  }
  logger.info(
    'dict',
    `类目 ${descriptionCategoryId}/${typeId} 字典同步：属性 ${out.attributes}（必填 ${out.required}），字典值 ${out.values}`,
  );
  return out;
}

/** 按需确保字典已缓存（缓存为空才请求平台），供属性补齐建议使用 */
export async function ensureCategoryDictionary(deps: {
  client: LotmiClient;
  repo: Repo;
  logger: Logger;
  shopCode: string;
  descriptionCategoryId: string;
  typeId: string;
}): Promise<void> {
  const cached = deps.repo.listCategoryAttributes(deps.shopCode, deps.descriptionCategoryId, deps.typeId);
  if (cached.length > 0) return;
  await syncCategoryDictionary(deps);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
