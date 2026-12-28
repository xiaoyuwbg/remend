/**
 * 批量变更计划（Plan）：只读构建 + 变更前后对比 + 可执行性闸门。
 * 本模块绝不发写请求，所有改动先落成“计划”，经人工审核后才允许执行。
 */
import type { AppConfig } from '../config/env.ts';
import type { PlanRow, ProductRow, Repo } from '../db/repo.ts';
import { toStringSafe } from '../core/util.ts';

export type PlanKind = 'price' | 'stock' | 'attributes' | 'content' | 'pictures' | 'archive' | 'unarchive';

export type PriceSpec = {
  /** 直接指定新价 */
  price?: string;
  /** 按现价百分比调整，例如 -10 表示降价 10% */
  percent?: number;
  oldPrice?: string;
  minPrice?: string;
  currency?: string;
};

export type PlanRequest = {
  shopCode: string;
  kind: PlanKind;
  productIds: string[];
  price?: PriceSpec;
  stock?: { stock: number; warehouseId: number };
  attributes?: Array<{ productId: string; attributes: unknown[] }>;
  content?: {
    field: 'title' | 'description';
    values: Record<string, string>;
    /**
     * 整卡导入的完整 items（以平台真实卡片为基线、只替换 name/description 后的结果）。
     * 缺失该字段则计划不可执行，避免“只发标题”的半张卡被平台当成整卡覆盖。
     */
    items?: Record<string, Record<string, unknown>>;
  };
  pictures?: Record<string, string[]>;
  note?: string;
  createdBy?: string;
};

export type PlanCreateResult = {
  planId: number;
  executable: boolean;
  blockReason?: string;
  itemCount: number;
  skipped: Array<{ productId: string; reason: string }>;
};

export type DiffRow = { field: string; before: string; after: string };

const OP_BY_KIND: Record<PlanKind, string> = {
  price: 'importPrices',
  stock: 'importStocks',
  attributes: 'updateAttributes',
  content: 'productImport',
  pictures: 'picturesImport',
  archive: 'archiveProduct',
  unarchive: 'unarchiveProduct',
};

export function createPlan(
  repo: Repo,
  config: AppConfig,
  req: PlanRequest,
): PlanCreateResult {
  const items: Array<{ productId: string; offerId?: string; before: unknown; after: unknown }> = [];
  const skipped: Array<{ productId: string; reason: string }> = [];
  const products: ProductRow[] = [];

  for (const productId of req.productIds) {
    const p = repo.getProduct(req.shopCode, productId);
    if (!p) {
      skipped.push({ productId, reason: '本地库中没有该商品，请先同步' });
      continue;
    }
    products.push(p);
    const built = buildItem(repo, req, p);
    if ('skip' in built) {
      skipped.push({ productId, reason: built.skip });
      continue;
    }
    if (sameJson(built.before, built.after)) {
      skipped.push({ productId, reason: '与当前值一致，无需变更' });
      continue;
    }
    items.push({ productId, offerId: p.offer_id ?? undefined, before: built.before, after: built.after });
  }

  // 同一批里出现完全相同的“新标题”会制造新的重复标题，拦下后出现的那个
  if (req.kind === 'content' && req.content?.field === 'title') {
    const seen = new Map<string, string>();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const after = (items[i]?.after ?? {}) as Record<string, unknown>;
      const key = String(after.title ?? '')
        .toLowerCase()
        .replace(/[^a-zа-яё0-9]+/gi, '');
      if (!key) continue;
      const first = seen.get(key);
      if (first) {
        skipped.push({ productId: items[i]!.productId, reason: `新标题与计划内商品 ${first} 完全重复，已跳过` });
        items.splice(i, 1);
      } else {
        seen.set(key, items[i]!.productId);
      }
    }
  }

  const gate = checkGate(repo, config, req, products);

  const planId = repo.createPlan({
    shopCode: req.shopCode,
    kind: req.kind,
    op: OP_BY_KIND[req.kind],
    note: req.note ?? defaultNote(req),
    executable: gate.executable,
    blockReason: gate.reason,
    createdBy: req.createdBy ?? 'cli',
    items,
  });

  return { planId, executable: gate.executable, blockReason: gate.reason, itemCount: items.length, skipped };
}

function buildItem(
  repo: Repo,
  req: PlanRequest,
  p: ProductRow,
): { before: unknown; after: unknown } | { skip: string } {
  switch (req.kind) {
    case 'price': {
      if (!req.price) return { skip: '缺少价格参数' };
      const current = Number(p.price ?? 0);
      let next = req.price.price ? Number(req.price.price) : NaN;
      if (!Number.isFinite(next) && req.price.percent !== undefined) {
        if (!Number.isFinite(current) || current <= 0) return { skip: '当前价格无效，无法按百分比计算' };
        next = Number((current * (1 + req.price.percent / 100)).toFixed(2));
      }
      if (!Number.isFinite(next) || next <= 0) return { skip: '目标价格无效（必须为正数）' };
      // before 只保留“将会被改变”的字段，避免把未提交的字段渲染成变更
      const currency = req.price.currency ?? p.currency ?? 'RUB';
      const before: Record<string, unknown> = {
        price: toStringSafe(p.price),
        currency_code: toStringSafe(currency),
      };
      const after: Record<string, unknown> = {
        offer_id: p.offer_id,
        price: String(next),
        currency_code: currency,
      };
      if (req.price.oldPrice !== undefined) {
        before.old_price = toStringSafe(p.old_price);
        after.old_price = req.price.oldPrice;
      }
      if (req.price.minPrice !== undefined) {
        before.min_price = toStringSafe(p.min_price);
        after.min_price = req.price.minPrice;
      }
      return { before, after };
    }
    case 'stock': {
      if (!req.stock) return { skip: '缺少库存参数' };
      if (!Number.isFinite(req.stock.stock) || req.stock.stock < 0) return { skip: '库存必须为非负整数' };
      if (!Number.isFinite(req.stock.warehouseId) || req.stock.warehouseId <= 0)
        return {
          skip:
            '缺少有效 warehouse_id：该值只能来自 /v4/product/info/stocks 的 stocks[].warehouse_ids' +
            '（当前店铺返回空数组，即没有仓维度库存），禁止自造',
        };
      const before = {
        stock: p.stock_present ?? 0,
        warehouse_id: req.stock.warehouseId,
      };
      const after = {
        offer_id: p.offer_id,
        product_id: Number(p.product_id),
        stock: Math.trunc(req.stock.stock),
        warehouse_id: Math.trunc(req.stock.warehouseId),
      };
      return { before, after };
    }
    case 'attributes': {
      const entry = req.attributes?.find((a) => a.productId === p.product_id);
      if (!entry || entry.attributes.length === 0) return { skip: '未提供该商品的属性变更' };
      const card = repo.getCard(req.shopCode, p.product_id);
      if (!card) return { skip: '未同步整卡（先执行 cards 命令），无法安全生成属性变更' };
      const before = {
        attributes: card.attributes
          .map((a) => `${a.id}=${a.values.map((v) => v.value).join('/')}`)
          .join('; ')
          .slice(0, 300),
      };
      const after = { offer_id: p.offer_id, product_id: Number(p.product_id), attributes: entry.attributes };
      return { before, after };
    }
    case 'content': {
      if (!req.content) return { skip: '缺少内容参数' };
      const value = req.content.values[p.product_id];
      if (value === undefined) return { skip: '未提供该商品的新内容' };
      const field = req.content.field;
      const card = repo.getCard(req.shopCode, p.product_id);
      const cardName = toStringSafe((card?.payload as Record<string, unknown> | undefined)?.name ?? p.name);
      const descLen = toStringSafe(p.description).length;
      const item = req.content.items?.[p.product_id];
      const before =
        field === 'title' ? { title: cardName } : { description_chars: String(descLen) };
      const after: Record<string, unknown> =
        field === 'title'
          ? { offer_id: p.offer_id, title: value, ...(item ? { import_item: item } : {}) }
          : {
              offer_id: p.offer_id,
              description: value,
              description_chars: String(value.length),
              ...(item ? { import_item: item } : {}),
            };
      return { before, after };
    }
    case 'pictures': {
      const images = req.pictures?.[p.product_id];
      if (!images || images.length === 0) return { skip: '未提供该商品的新图片列表' };
      const current = cardImageList(repo, req.shopCode, p);
      const before = { images: `${current.length} 张`, primary: current[0] ?? toStringSafe(p.primary_image) };
      const after = { offer_id: p.offer_id, product_id: Number(p.product_id), images };
      return { before, after };
    }
    case 'archive':
    case 'unarchive': {
      const before = { archived: p.archived === 1 };
      if (req.kind === 'archive' && p.archived === 1) return { skip: '商品已归档' };
      if (req.kind === 'unarchive' && p.archived !== 1) return { skip: '商品未归档' };
      const after = { archived: req.kind === 'archive', product_id: Number(p.product_id) };
      return { before, after };
    }
    default:
      return { skip: '未知操作类型' };
  }
}

function checkGate(
  repo: Repo,
  config: AppConfig,
  req: PlanRequest,
  products: ProductRow[],
): { executable: boolean; reason?: string } {
  if (req.kind === 'content') {
    if (!config.safety.allowAdvancedImport) {
      return {
        executable: false,
        reason:
          '标题/描述更新需走 /v3/product/import 整卡导入：请设置 SAFETY_ALLOW_ADVANCED_IMPORT=1，并先用 1 个商品 test 模式验证',
      };
    }
    const missingCat = products.filter((p) => !p.description_category_id || !p.type_id);
    if (missingCat.length > 0) {
      return {
        executable: false,
        reason: `有 ${missingCat.length} 个商品缺少 description_category_id / type_id，整卡导入会被平台拒绝`,
      };
    }
    const noCard = products.filter((p) => !repo.getCard(req.shopCode, p.product_id));
    if (noCard.length > 0) {
      return {
        executable: false,
        reason: `有 ${noCard.length} 个商品未同步整卡：整卡导入必须基于平台真实卡片，请先执行 cards 命令`,
      };
    }
    const noItem = products.filter((p) => !req.content?.items?.[p.product_id]);
    if (noItem.length > 0) {
      return {
        executable: false,
        reason: `有 ${noItem.length} 个商品缺少完整的导入 items（由 content 命令生成）`,
      };
    }
    return { executable: true };
  }
  if (req.kind === 'attributes') {
    const noCard = products.filter((p) => !repo.getCard(req.shopCode, p.product_id));
    if (noCard.length > 0) {
      return {
        executable: false,
        reason: `有 ${noCard.length} 个商品未同步整卡，无法比对当前属性：请先执行 cards 命令`,
      };
    }
    const unknown: string[] = [];
    for (const p of products) {
      const cached = repo.listCategoryAttributes(
        req.shopCode,
        String(p.description_category_id ?? ''),
        String(p.type_id ?? ''),
      );
      if (cached.length === 0) continue;
      const known = new Set(cached.map((a) => a.attribute_id));
      const entry = req.attributes?.find((a) => a.productId === p.product_id);
      for (const attr of entry?.attributes ?? []) {
        const id = Number((attr as Record<string, unknown>).id);
        if (Number.isFinite(id) && !known.has(id)) unknown.push(`${p.product_id}:${id}`);
      }
    }
    if (unknown.length > 0) {
      return {
        executable: false,
        reason: `以下 attribute_id 不在该类目属性字典中，平台必然拒绝：${unknown.slice(0, 10).join(', ')}`,
      };
    }
    return { executable: true };
  }
  if (req.kind === 'pictures') {
    const bad = products.filter((p) => {
      const images = req.pictures?.[p.product_id] ?? [];
      return images.length === 0 || images.some((u) => !/^https:\/\//i.test(u));
    });
    if (bad.length > 0) {
      return {
        executable: false,
        reason: `有 ${bad.length} 个商品的图片列表为空或不是 https 公网地址（平台只接受公网 URL，本地生成图需先上传图床）`,
      };
    }
    return { executable: true };
  }
  return { executable: true };
}

function cardImageList(repo: Repo, shopCode: string, p: ProductRow): string[] {
  const card = repo.getCard(shopCode, p.product_id);
  if (card) return card.images;
  try {
    const parsed = JSON.parse(p.images_json ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function defaultNote(req: PlanRequest): string {
  switch (req.kind) {
    case 'price':
      return `批量改价：${req.price?.price ?? `${req.price?.percent ?? 0}%`}`;
    case 'stock':
      return `批量改库存：${req.stock?.stock ?? 0}（仓库 ${req.stock?.warehouseId ?? '?'}）`;
    case 'content':
      return `批量改${req.content?.field === 'title' ? '标题' : '描述'}（整卡导入）`;
    case 'pictures':
      return '批量更新商品图片（覆盖顺序）';
    case 'archive':
      return '批量归档（下架）';
    case 'unarchive':
      return '批量还原（上架）';
    default:
      return '批量操作';
  }
}

/** 人工审核：只有 approved 的计划才能进入 test / live 执行 */
export function approvePlan(repo: Repo, planId: number, actor: string): { ok: boolean; message: string } {
  const plan = repo.getPlan(planId);
  if (!plan) return { ok: false, message: '计划不存在' };
  if (!plan.executable) return { ok: false, message: `计划不可执行：${plan.block_reason ?? '未通过校验'}` };
  if (plan.status === 'executed' || plan.status === 'partially_failed') {
    return { ok: false, message: `计划已执行（${plan.status}），如需重跑请新建计划` };
  }
  repo.updatePlan(planId, { status: 'approved', approvedBy: actor });
  return { ok: true, message: `计划 #${planId} 已审核通过（${actor}）` };
}

export function rejectPlan(repo: Repo, planId: number, actor: string): { ok: boolean; message: string } {
  const plan = repo.getPlan(planId);
  if (!plan) return { ok: false, message: '计划不存在' };
  if (plan.status === 'executed') return { ok: false, message: '计划已执行，无法驳回' };
  repo.updatePlan(planId, { status: 'rejected', approvedBy: actor });
  return { ok: true, message: `计划 #${planId} 已驳回（${actor}）` };
}

export function renderDiff(before: unknown, after: unknown): DiffRow[] {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  const rows: DiffRow[] = [];
  for (const k of keys) {
    if (k === 'offer_id' || k === 'product_id' || k === 'attributes' || k === 'import_item' || k === 'name' || k === 'field')
      continue;
    const bv = stringifyValue(b[k]);
    const av = stringifyValue(a[k]);
    if (bv === av) continue;
    rows.push({ field: k, before: bv, after: av });
  }
  return rows;
}

function stringifyValue(v: unknown): string {
  if (v === null || v === undefined) return '(空)';
  if (typeof v === 'string') return v.length > 300 ? `${v.slice(0, 300)}…` : v;
  if (Array.isArray(v)) return `[${v.length} 项]`;
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 300);
  return String(v);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = normalize((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

export function planSummary(repo: Repo, plan: PlanRow) {
  const items = repo.listPlanItems(plan.id);
  const diffs = items.slice(0, 20).map((i) => ({
    productId: i.product_id,
    offerId: i.offer_id,
    status: i.status,
    diff: renderDiff(parseJson(i.before_json), parseJson(i.after_json)),
  }));
  return {
    ...plan,
    executable: Boolean(plan.executable),
    stats: repo.planItemStats(plan.id),
    sample: diffs,
  };
}

function parseJson(text: string | null): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
