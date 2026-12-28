/**
 * 整卡导入 items 构建器。
 *
 * 平台没有“只改标题”的接口，改写标题/描述必须走 /v3/product/import 整卡导入。
 * 为避免“半张卡覆盖”导致属性/图片被清空，这里严格遵循：
 *   1. 以 /v4/product/info/attributes 抓到的真实卡片为唯一基线；
 *   2. 只替换 name / description，其余字段（属性、图片、重量尺寸、类目）原样回传；
 *   3. 价格/币种只在本地已有真实同步值时回传当前值（等价于不变），避免平台按缺省值重置。
 */
import type { LotmiClient } from '../api/client.ts';
import { getDescription, getProductCards } from '../api/products.ts';
import type { ProductRow, Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';

export type ContentBuildResult = {
  items: Record<string, Record<string, unknown>>;
  values: Record<string, string>;
  skipped: Array<{ productId: string; reason: string }>;
};

/**
 * 平台会把部分符号清空（真实测试：`43×33×19` 写入后变成 `43 33 19`，
 * 破折号 `—` 也会被直接删掉），因此提交前统一换成 ASCII 等价写法，
 * 保证“提交什么、线上就是什么”，回读才能严格一致。
 */
export function sanitizeTitle(input: string): string {
  return String(input ?? '')
    // 只替换乘号类符号；西里尔字母 х、拉丁 x 都是正常字符，不能动
    .replace(/[\u00D7\u2715\u2716]/g, 'x')
    // 破折号会被平台删除，提前换成逗号，避免出现“词1 词2”粘连
    .replace(/\s*[\u2013\u2014]+\s*/g, ', ')
    .replace(/\*\*/g, '')
    .replace(/\s*,\s*,+/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从真实卡片原料构造一条 import item */
export function buildImportItem(
  cardPayload: Record<string, unknown>,
  overrides: { name?: string; description?: string; price?: ProductRow | null },
): { item: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  const pick = (key: string): unknown => cardPayload[key];

  const images = Array.isArray(pick('images')) ? (pick('images') as unknown[]).map(String) : [];
  const primary = String(pick('primary_image') ?? images[0] ?? '');
  const item: Record<string, unknown> = {
    offer_id: String(pick('offer_id') ?? ''),
    name: overrides.name ?? String(pick('name') ?? ''),
    description: overrides.description ?? String(pick('description') ?? ''),
    description_category_id: Number(pick('description_category_id') ?? 0),
    type_id: Number(pick('type_id') ?? 0),
    images,
    attributes: Array.isArray(pick('attributes')) ? pick('attributes') : [],
  };
  if (primary) item.primary_image = primary;
  const complex = pick('complex_attributes');
  if (Array.isArray(complex) && complex.length > 0) item.complex_attributes = complex;
  for (const key of ['weight', 'weight_unit', 'height', 'width', 'depth', 'dimension_unit', 'color_image', 'barcode']) {
    const v = pick(key);
    if (v !== undefined && v !== null && v !== '' && v !== 0) item[key] = v;
  }

  if (images.length === 0) notes.push('卡片没有图片，导入可能被平台拒绝');
  if (!Array.isArray(item.attributes) || (item.attributes as unknown[]).length === 0) {
    notes.push('卡片没有属性，导入会丢掉全部特征');
  }

  if (overrides.price) {
    const p = overrides.price;
    if (p.price && Number(p.price) > 0) {
      item.price = String(p.price);
      item.currency_code = p.currency || 'RUB';
      if (p.old_price && Number(p.old_price) > Number(p.price)) item.old_price = String(p.old_price);
      if (p.min_price && Number(p.min_price) > 0) item.min_price = String(p.min_price);
      notes.push(`回传当前价格 ${p.price} ${p.currency ?? ''}（等价于不变）`);
    }
  }
  return { item, notes };
}

/**
 * 批量为若干商品构建整卡导入 items。
 * description 基线优先级：本地已同步描述 → 平台 /v1/product/info/description（并回写本地）。
 */
export async function buildContentItems(deps: {
  repo: Repo;
  client?: LotmiClient;
  logger: Logger;
  shopCode: string;
  productIds: string[];
  field: 'title' | 'description';
  values: Record<string, string>;
}): Promise<ContentBuildResult> {
  const { repo, client, logger, shopCode, productIds, field, values } = deps;
  const out: ContentBuildResult = { items: {}, values: {}, skipped: [] };

  for (const id of productIds) {
    const value = values[id];
    if (value === undefined || value.trim() === '') {
      out.skipped.push({ productId: id, reason: '没有为该商品提供新内容' });
      continue;
    }
    let card = repo.getCard(shopCode, id);
    if (!card && client) {
      // 缺整卡时按需抓取（只读），避免因为同步顺序不同而跳过商品
      try {
        const fetched = (await getProductCards(client, [id]))[0];
        if (fetched) {
          repo.upsertCard({
            shopCode,
            productId: fetched.productId || id,
            offerId: fetched.offerId,
            descriptionCategoryId: fetched.descriptionCategoryId,
            typeId: fetched.typeId,
            primaryImage: fetched.primaryImage,
            images: fetched.images,
            attributes: fetched.attributes,
            payload: fetched.raw,
          });
          card = repo.getCard(shopCode, id);
        }
      } catch (err) {
        logger.warn('content', `商品 ${id} 整卡抓取失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!card) {
      out.skipped.push({ productId: id, reason: '未同步整卡，且按需抓取失败' });
      continue;
    }
    const product = repo.getProduct(shopCode, id);

    let description = String(product?.description ?? '');
    const cardPayload = card.payload as Record<string, unknown>;
    if (!description && client) {
      try {
        description = (await getDescription(client, id)).description;
        repo.setProductDescription(shopCode, id, '', description);
      } catch (err) {
        logger.warn('content', `商品 ${id} 描述基线读取失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 基线的 name/description 若与本地不同，一律以平台卡片为准，避免用旧值覆盖
    const baseline = { ...cardPayload };
    if (!baseline.description && description) baseline.description = description;

    const { item, notes } = buildImportItem(baseline, {
      name: field === 'title' ? sanitizeTitle(value) : String(baseline.name ?? ''),
      description: field === 'description' ? value : String(baseline.description ?? ''),
      price: product,
    });
    if (item.description === undefined || item.description === '') {
      notes.push('描述基线为空：本次会以空描述提交，请确认是否需要先补齐描述');
    }
    out.items[id] = item;
    out.values[id] = value;
    if (notes.length > 0) logger.info('content', `商品 ${id} 组包提示：${notes.join('；')}`);
  }
  return out;
}
