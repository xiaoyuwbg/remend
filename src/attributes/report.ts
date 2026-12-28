/**
 * 属性缺失清单（人工决策版）：只做“查出缺什么 + 平台允许填什么”，不做任何推断。
 *
 * 流程：
 *  1. attrs-report 导出 CSV：每个商品缺哪个必填属性、该属性在平台字典里的全部候选值；
 *  2. 人工在 CSV 的 chosen_value 列填值（可填中文/俄文原文，也可填字典 value_id）；
 *  3. plan --kind attributes --from-csv 读回，写入前仍会逐条校验“值必须在字典里”。
 */
import type { LotmiClient } from '../api/client.ts';
import type { Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import { ensureCategoryDictionary } from '../sync/cards.ts';

export type AttrCandidate = { valueId: number; value: string };

export type AttrReportRow = {
  productId: string;
  offerId: string;
  productName: string;
  attributeId: number;
  attributeName: string;
  /** 无字典的自由文本属性（人工只能填原文，系统不校验候选） */
  freeText: boolean;
  candidates: AttrCandidate[];
};

export type AttrReportResult = {
  rows: AttrReportRow[];
  skipped: Array<{ productId: string; reason: string }>;
};

export async function buildAttributeReport(deps: {
  repo: Repo;
  client?: LotmiClient;
  logger: Logger;
  shopCode: string;
  productIds: string[];
  maxCandidates?: number;
  /** 字典极大时（如品牌 130 万条）用关键词检索候选，而不是只看首 40 条 */
  search?: string;
}): Promise<AttrReportResult> {
  const { repo, client, logger, shopCode, productIds } = deps;
  const maxCandidates = deps.maxCandidates ?? 40;
  const out: AttrReportResult = { rows: [], skipped: [] };

  for (const id of productIds) {
    const card = repo.getCard(shopCode, id);
    if (!card) {
      out.skipped.push({ productId: id, reason: '未同步整卡（先执行 cards）' });
      continue;
    }
    const cat = String(card.description_category_id ?? '');
    const type = String(card.type_id ?? '');
    if (!cat || !type) {
      out.skipped.push({ productId: id, reason: '卡片缺少 description_category_id / type_id' });
      continue;
    }
    if (client) {
      await ensureCategoryDictionary({ client, repo, logger, shopCode, descriptionCategoryId: cat, typeId: type });
    }
    const all = repo.listCategoryAttributes(shopCode, cat, type);
    if (all.length === 0) {
      out.skipped.push({ productId: id, reason: `类目 ${cat}/${type} 的属性字典未同步` });
      continue;
    }
    const existing = new Set(card.attributes.map((a) => a.id));
    const missing = all.filter(
      (a) => a.is_required === 1 && !existing.has(a.attribute_id) && !isTypeAttribute(repo, shopCode, cat, type, a.attribute_id, type),
    );
    if (missing.length === 0) {
      out.skipped.push({ productId: id, reason: '没有缺失的必填属性' });
      continue;
    }

    for (const attr of missing) {
      const freeText = attr.dictionary_id <= 0;
      const values = freeText
        ? []
        : repo
            .listCategoryAttributeValues(shopCode, cat, type, attr.attribute_id, deps.search, maxCandidates)
            .map((v) => ({ valueId: Number(v.value_id), value: String(v.value ?? '') }));
      out.rows.push({
        productId: id,
        offerId: card.offer_id ?? '',
        productName: String(repo.getProduct(shopCode, id)?.name ?? ''),
        attributeId: attr.attribute_id,
        attributeName: attr.name ?? '',
        freeText,
        candidates: values,
      });
    }
  }
  return out;
}

const HEADER = ['product_id', 'offer_id', 'product_name', 'attribute_id', 'attribute_name', 'candidates', 'chosen_value'];

export function toCsv(rows: AttrReportRow[]): string {
  const lines = [HEADER.join(',')];
  for (const r of rows) {
    const cand = r.candidates.map((c) => `${c.valueId}:${c.value}`).join(' | ');
    const cell = r.freeText ? '(自由文本，直接填值)' : cand;
    lines.push(
      [r.productId, r.offerId, r.productName, String(r.attributeId), r.attributeName, cell, ''].map(csvCell).join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function csvCell(v: string): string {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * “类型”类特征由商品自身的 type_id 决定，属性接口对其写入会被平台 skipped，
 * 且这类特征不会出现在 attributes 列表里——不能当成“缺失”去补。
 * 判据：该特征的字典里存在与 type_id 相同的取值（如 8229 的取值 97369=储物盒，
 * 恰好等于卡片的 type_id=97369）。
 */
export function isTypeAttribute(
  repo: Repo,
  shopCode: string,
  cat: string,
  type: string,
  attributeId: number,
  typeId: string,
): boolean {
  if (!typeId || !/^\d+$/.test(typeId)) return false;
  const rows = repo.listCategoryAttributeValues(shopCode, cat, type, attributeId, undefined, 5000);
  return rows.some((r) => String(r.value_id) === typeId);
}

export type ParsedChoices = {
  overrides: Record<string, Record<string, string>>;
  errors: string[];
  chosenCount: number;
};

/** 读回人工填写的 CSV：chosen_value 为空的行忽略 */
export function parseChoices(text: string): ParsedChoices {
  const out: ParsedChoices = { overrides: {}, errors: [], chosenCount: 0 };
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = splitCsv(lines[0] ?? '');
  const idx = {
    product: header.indexOf('product_id'),
    attr: header.indexOf('attribute_id'),
    chosen: header.indexOf('chosen_value'),
  };
  if (idx.product < 0 || idx.attr < 0 || idx.chosen < 0) {
    out.errors.push('CSV 缺少必需列：product_id / attribute_id / chosen_value');
    return out;
  }
  for (let i = 1; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw || raw.trim() === '') continue;
    const cells = splitCsv(raw);
    const productId = (cells[idx.product] ?? '').trim();
    const attributeId = (cells[idx.attr] ?? '').trim();
    const chosen = (cells[idx.chosen] ?? '').trim();
    if (!chosen) continue;
    if (!productId || !attributeId) {
      out.errors.push(`第 ${i + 1} 行缺少 product_id 或 attribute_id`);
      continue;
    }
    out.overrides[productId] = out.overrides[productId] ?? {};
    // 允许填 “95482:储物箱” 这种带 id 的写法，也允许只填文本
    const value = /^\d+:/.test(chosen) ? chosen.slice(chosen.indexOf(':') + 1).trim() : chosen;
    const valueIdPart = /^(\d+):/.exec(chosen);
    out.overrides[productId][attributeId] = valueIdPart ? valueIdPart[1]! : value;
    out.chosenCount += 1;
  }
  return out;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}
