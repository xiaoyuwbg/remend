/**
 * 商品诊断规则（纯函数，无网络）。
 * 目标：找出“确实缺失/确实矛盾”的信息，而不是主观审美。
 */
import type { IssueRow, ProductRow } from '../db/repo.ts';

/** 平台硬性 / 常见违规的绝对化用语（俄语 + 中文），命中只提示、不自动改写 */
const ABSOLUTE_CLAIMS = [
  'лучший',
  'лучшая',
  'лучшие',
  'самый',
  '№1',
  'номер 1',
  '100%',
  'гарантир',
  'сертифицир',
  'лечебн',
  'излеч',
  'оригинал',
  'абсолютно',
  '最好',
  '第一',
  '顶级',
  '100%',
  '保证',
  '包治',
  '正品保证',
  '国家级',
];

const PLACEHOLDER = [/^test\b/i, /^测试/, /^新品$/, /^新建/, /^未命名/, /^todo/i, /^xxx+$/i, /^样品$/];

export type ShopDuplicateIndex = {
  /** 规范化名称 → product_id 列表 */
  byName: Map<string, string[]>;
};

export function normalizeName(name: string): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[«»"'`.,;:!?()[\]{}\-_/\\|*+~@#$%^&]/g, '')
    .trim();
}

export function buildDuplicateIndex(rows: ProductRow[]): ShopDuplicateIndex {
  const byName = new Map<string, string[]>();
  for (const r of rows) {
    const key = normalizeName(r.name ?? '');
    if (!key) continue;
    const arr = byName.get(key) ?? [];
    arr.push(r.product_id);
    byName.set(key, arr);
  }
  return { byName };
}

/** 单商品体检。description 相关规则只在确实同步过详情后才评估，避免误判。 */
export function diagnoseProduct(p: ProductRow, dupIndex?: ShopDuplicateIndex): IssueRow[] {
  const issues: IssueRow[] = [];
  const name = String(p.name ?? '').trim();
  const description = String(p.description ?? '').trim();
  const detailSynced = Boolean(p.detail_synced_at) || description.length > 0;

  if (!name) {
    issues.push({ code: 'title_missing', severity: 'high', field: 'name', message: '商品标题为空' });
  } else {
    if (name.length < 20) {
      issues.push({
        code: 'title_too_short',
        severity: 'medium',
        field: 'name',
        message: `标题过短（${name.length} 字符），搜索结果中信息量不足`,
        evidence: name,
      });
    }
    if (name.length > 200) {
      issues.push({
        code: 'title_too_long',
        severity: 'medium',
        field: 'name',
        message: `标题过长（${name.length} 字符），超过常见上限 200`,
        evidence: name.slice(0, 120),
      });
    }
    if (PLACEHOLDER.some((re) => re.test(name))) {
      issues.push({
        code: 'title_placeholder',
        severity: 'high',
        field: 'name',
        message: '标题像占位/测试文本',
        evidence: name,
      });
    }
    const words = name.toLowerCase().split(/\s+/).filter(Boolean);
    const counts = new Map<string, number>();
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
    const repeated = [...counts.entries()].find(([w, c]) => w.length > 2 && c >= 3);
    if (repeated) {
      issues.push({
        code: 'title_keyword_stuffing',
        severity: 'medium',
        field: 'name',
        message: `标题关键词疑似堆砌：「${repeated[0]}」重复 ${repeated[1]} 次`,
        evidence: name,
      });
    }
    const lower = name.toLowerCase();
    const hit = ABSOLUTE_CLAIMS.find((w) => lower.includes(w));
    if (hit) {
      issues.push({
        code: 'title_absolute_claim',
        severity: 'medium',
        field: 'name',
        message: `标题含可能违规的绝对化/承诺性用语「${hit}」，需人工确认是否具备证明材料`,
        evidence: name,
      });
    }
    const hasCyrillic = /[а-яё]/i.test(name);
    const hasLatin = /[a-z]/i.test(name);
    if (hasLatin && !hasCyrillic) {
      issues.push({
        code: 'title_no_target_language',
        severity: 'low',
        field: 'name',
        message: '标题不含西里尔字母，可能未本地化（若为英文品牌名可忽略）',
        evidence: name,
      });
    }
  }

  if (detailSynced) {
    if (!description) {
      issues.push({
        code: 'description_missing',
        severity: 'high',
        field: 'description',
        message: '商品描述为空',
      });
    } else if (description.length < 80) {
      issues.push({
        code: 'description_too_short',
        severity: 'medium',
        field: 'description',
        message: `描述过短（${description.length} 字符）`,
        evidence: description.slice(0, 120),
      });
    }
  }

  const price = toNum(p.price);
  if (price === null) {
    issues.push({ code: 'price_missing', severity: 'high', field: 'price', message: '未读到价格' });
  } else if (price <= 0) {
    issues.push({ code: 'price_zero', severity: 'high', field: 'price', message: '价格为 0 或非正数' });
  }
  const oldPrice = toNum(p.old_price);
  if (oldPrice !== null && price !== null && oldPrice > 0 && oldPrice <= price) {
    issues.push({
      code: 'old_price_invalid',
      severity: 'medium',
      field: 'old_price',
      message: `划线价（${oldPrice}）不高于现价（${price}）`,
    });
  }

  if (p.stock_present !== null && Number(p.stock_present) === 0) {
    issues.push({ code: 'stock_zero', severity: 'medium', field: 'stock', message: '可用库存为 0' });
  }

  const imgCount = p.image_count === null ? 0 : Number(p.image_count);
  if (imgCount === 0) {
    issues.push({ code: 'images_missing', severity: 'high', field: 'images', message: '没有商品图片' });
  } else if (imgCount < 3) {
    issues.push({
      code: 'images_few',
      severity: 'medium',
      field: 'images',
      message: `图片数量偏少（${imgCount} 张）`,
    });
  }

  if (!p.description_category_id || !p.type_id) {
    issues.push({
      code: 'category_type_missing',
      severity: 'medium',
      field: 'category',
      message: '未读到 description_category_id / type_id，后续整卡导入会被阻断',
    });
  }

  if (dupIndex && name) {
    const same = dupIndex.byName.get(normalizeName(name)) ?? [];
    if (same.length > 1 && same.includes(p.product_id)) {
      issues.push({
        code: 'duplicate_title',
        severity: 'medium',
        field: 'name',
        message: `同店铺有 ${same.length} 个商品标题完全一致，可能重复铺货`,
        evidence: same.filter((id) => id !== p.product_id).slice(0, 5).join(','),
      });
    }
  }

  return issues;
}

export function severityScore(issues: IssueRow[]): number {
  return issues.reduce((acc, i) => acc + (i.severity === 'high' ? 3 : i.severity === 'medium' ? 2 : 1), 0);
}

function toNum(v: string | null): number | null {
  if (v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
