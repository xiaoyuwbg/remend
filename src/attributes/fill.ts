/**
 * 属性补齐：只做“平台字典里确实存在的取值”，绝不编造属性值。
 *
 * 规则：
 * 1. 依据类目属性字典（/v1/description-category/attribute）找出 is_required 且卡片里缺失的特征；
 * 2. 取值只能来自该类目该特征的字典值（/v1/description-category/attribute/values），
 *    且只允许“中性/未提供”类取值（如 «Нет бренда» / «Не применимо»），不做任何推断；
 * 3. 找不到字典中性值的必填项，只报告“需人工填写”，不提交；
 * 4. 提交时回传“卡片现有属性 + 新增属性”的完整列表，避免平台按覆盖语义丢掉其他特征。
 */
import type { LotmiClient } from '../api/client.ts';
import type { Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { ensureCategoryDictionary } from '../sync/cards.ts';
import { isTypeAttribute } from './report.ts';

function typeIdOf(card: { type_id?: string | null }): string {
  return String(card.type_id ?? '');
}

export type AttributeChange = { productId: string; attributes: unknown[] };

export type AttributeFillReport = {
  changes: AttributeChange[];
  filled: Array<{ productId: string; attributeId: number; name: string; value: string; dictionaryValueId: number }>;
  manual: Array<{ productId: string; attributeId: number; name: string; why: string }>;
  skipped: Array<{ productId: string; reason: string }>;
};

/** 仅接受这些“未提供/中性”语义的字典值（中俄英三语平台常见写法） */
const NEUTRAL_VALUES = [
  'Нет бренда',
  'Без бренда',
  'Не применимо',
  'Неприменимо',
  'Нет',
  'Отсутствует',
  'Нет данных',
  'Универсальный',
  'No brand',
  'Not applicable',
  'None',
  'N/A',
  '无品牌',
  '不适用',
  '无',
  '其他',
];

export async function buildAttributeChanges(deps: {
  repo: Repo;
  client?: LotmiClient;
  logger: Logger;
  shopCode: string;
  productIds: string[];
  /** 人工指定的属性值：attributeId -> 文本或 dictionary_value_id */
  overrides?: Record<string, Record<string, string>>;
}): Promise<AttributeFillReport> {
  const { repo, client, logger, shopCode, productIds } = deps;
  const report: AttributeFillReport = { changes: [], filled: [], manual: [], skipped: [] };

  for (const id of productIds) {
    const card = repo.getCard(shopCode, id);
    if (!card) {
      report.skipped.push({ productId: id, reason: '未同步整卡（先执行 cards）' });
      continue;
    }
    const cat = String(card.description_category_id ?? '');
    const type = String(card.type_id ?? '');
    if (!cat || !type) {
      report.skipped.push({ productId: id, reason: '卡片缺少 description_category_id / type_id' });
      continue;
    }
    if (client) await ensureCategoryDictionary({ client, repo, logger, shopCode, descriptionCategoryId: cat, typeId: type });

    const all = repo.listCategoryAttributes(shopCode, cat, type);
    if (all.length === 0) {
      report.skipped.push({ productId: id, reason: `类目 ${cat}/${type} 的属性字典未同步` });
      continue;
    }
    const existing = new Set(card.attributes.map((a) => a.id));
    const required = all.filter(
      (a) => a.is_required === 1 && !existing.has(a.attribute_id) && !isTypeAttribute(repo, shopCode, cat, type, a.attribute_id, typeIdOf(card)),
    );
    const overrides = deps.overrides?.[id] ?? {};
    const additions: unknown[] = [];

    const candidates = new Map<number, { value: string; dictionaryValueId: number }>();
    for (const attr of required) {
      const override = overrides[String(attr.attribute_id)];
      if (override !== undefined) {
        const resolved = resolveValue(repo, shopCode, cat, type, attr.attribute_id, override);
        if (resolved) {
          candidates.set(attr.attribute_id, resolved);
        } else {
          report.manual.push({
            productId: id,
            attributeId: attr.attribute_id,
            name: attr.name ?? '',
            why: `人工指定的值「${override}」不在平台字典中`,
          });
        }
        continue;
      }
      if (attr.dictionary_id <= 0) {
        report.manual.push({
          productId: id,
          attributeId: attr.attribute_id,
          name: attr.name ?? '',
          why: '必填且为自由文本（无字典），不能自动填写',
        });
        continue;
      }
      const neutral = findNeutral(repo, shopCode, cat, type, attr.attribute_id);
      if (neutral) candidates.set(attr.attribute_id, neutral);
      else {
        report.manual.push({
          productId: id,
          attributeId: attr.attribute_id,
          name: attr.name ?? '',
          why: '字典中没有“未提供/中性”取值，需人工确认',
        });
      }
    }

    for (const [attributeId, v] of candidates) {
      additions.push({
        id: attributeId,
        complex_id: 0,
        values: [{ dictionary_value_id: v.dictionaryValueId, value: v.value }],
      });
      report.filled.push({
        productId: id,
        attributeId,
        name: all.find((a) => a.attribute_id === attributeId)?.name ?? '',
        value: v.value,
        dictionaryValueId: v.dictionaryValueId,
      });
    }

    if (additions.length === 0) {
      report.skipped.push({
        productId: id,
        reason: required.length === 0 ? '没有缺失的必填属性' : '缺失的必填属性都无法自动取值',
      });
      continue;
    }

    const merged = [
      ...card.attributes.map((a) => ({
        id: a.id,
        complex_id: a.complexId,
        values: a.values.map((v) => ({ dictionary_value_id: v.dictionaryValueId, value: v.value })),
      })),
      ...additions,
    ];
    report.changes.push({ productId: id, attributes: merged });
  }

  return report;
}

function resolveValue(
  repo: Repo,
  shopCode: string,
  cat: string,
  type: string,
  attributeId: number,
  raw: string,
): { value: string; dictionaryValueId: number } | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const idNum = Number(trimmed);
    // 直接按主键命中：品牌这类字典有上百万条，分页扫描必然查不到
    const hit = repo.getCategoryAttributeValue(shopCode, cat, type, attributeId, idNum);
    if (hit) return { value: String(hit.value ?? ''), dictionaryValueId: idNum };
    return null;
  }
  const rows = repo.listCategoryAttributeValues(shopCode, cat, type, attributeId, trimmed, 50);
  const hit = rows.find((r) => String(r.value ?? '').toLowerCase() === trimmed.toLowerCase());
  if (hit) return { value: String(hit.value ?? ''), dictionaryValueId: Number(hit.value_id) };
  return null;
}

function findNeutral(
  repo: Repo,
  shopCode: string,
  cat: string,
  type: string,
  attributeId: number,
): { value: string; dictionaryValueId: number } | null {
  for (const candidate of NEUTRAL_VALUES) {
    const rows = repo.listCategoryAttributeValues(shopCode, cat, type, attributeId, candidate, 5);
    const hit = rows.find((r) => String(r.value ?? '').trim().toLowerCase() === candidate.toLowerCase());
    if (hit) return { value: String(hit.value ?? ''), dictionaryValueId: Number(hit.value_id) };
  }
  return null;
}
