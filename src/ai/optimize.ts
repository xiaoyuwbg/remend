/**
 * AI 内容优化编排：事实卡 → 提示词链 → JSON 解析 → 确定性护栏 → 落库。
 * 关键原则：AI 只产出“建议”，是否进入计划、是否执行由人工审核与确定性脚本决定。
 */
import type { AiConfig } from '../config/env.ts';
import type { IssueRow, ProductRow, Repo } from '../db/repo.ts';
import type { Logger } from '../core/logger.ts';
import type { AiProvider } from './provider.ts';
import { extractJson } from './provider.ts';
import type { ProductFacts } from './prompts.ts';
import { attributesPrompt, descriptionPrompt, imageBriefPrompt, systemPrompt, titlePrompt } from './prompts.ts';

export type SuggestionKind = 'title' | 'description' | 'attributes' | 'image_brief';

export type AttributeSuggestion = {
  name: string;
  suggestedValue: string;
  reason: string;
  confidence: number;
};

export type Suggestion = {
  kind: SuggestionKind;
  title?: string;
  description?: string;
  keywords?: string[];
  attributes?: AttributeSuggestion[];
  imageBrief?: Record<string, unknown>;
  rationale?: string;
  factsUsed?: string[];
  unknowns?: string[];
};

export type Risk = { code: string; severity: 'info' | 'medium' | 'high'; message: string; evidence?: string };

export type OptimizeResult = {
  kind: SuggestionKind;
  suggestion: Suggestion;
  source: 'ai' | 'offline-template';
  provider: string;
  model: string;
  risks: Risk[];
  accepted: boolean;
  raw?: unknown;
};

/** 只从数据库真实字段构造事实卡，绝不补充任何推测 */
export function buildFacts(product: ProductRow, issues: IssueRow[] = []): ProductFacts {
  let attributes: ProductFacts['attributes'] = [];
  try {
    const raw = product.raw_json ? (JSON.parse(product.raw_json) as Record<string, unknown>) : null;
    const attrs = raw && Array.isArray(raw.attributes) ? (raw.attributes as unknown[]) : [];
    attributes = attrs.map((a) => {
      const o = (a ?? {}) as Record<string, unknown>;
      const values = Array.isArray(o.values) ? (o.values as Record<string, unknown>[]) : [];
      return {
        id: o.id === undefined ? undefined : String(o.id),
        name: o.name === undefined ? undefined : String(o.name),
        value: values.map((v) => String(v.value ?? '')).filter(Boolean).join(', '),
      };
    });
  } catch {
    attributes = [];
  }
  return {
    shopCode: product.shop_code,
    productId: product.product_id,
    offerId: product.offer_id ?? '',
    name: product.name ?? '',
    description: product.description ?? '',
    category: product.category ?? product.category_id ?? '',
    price: product.price ?? '',
    currency: product.currency ?? '',
    stockPresent: product.stock_present === null ? null : Number(product.stock_present),
    imageCount: product.image_count === null ? 0 : Number(product.image_count),
    attributes,
    diagnostics: issues.map((i) => ({ code: i.code, message: i.message })),
  };
}

const CLAIM_WORDS = [
  'кожа',
  'натуральн',
  'хлопок',
  'водонепроницаем',
  'сертифицир',
  'гост',
  'еас',
  'гарантия',
  'оригинал',
  'лечебн',
  'антибактериальн',
  '100%',
  '真皮',
  '纯棉',
  '防水',
  '认证',
  '专利',
  '医疗',
  '抗菌',
  '原装',
  '正品',
];

/**
 * 确定性护栏：检查 AI 输出是否引入了事实中不存在的“承诺 / 材质 / 数字”。
 * 护栏不修改内容，只标注风险，由人工决定是否采用。
 */
export function guardSuggestion(facts: ProductFacts, suggestion: Suggestion): Risk[] {
  const risks: Risk[] = [];
  const text = [suggestion.title ?? '', suggestion.description ?? ''].join('\n');
  const source = [facts.name, facts.description, facts.category].join('\n').toLowerCase();
  const lower = text.toLowerCase();

  if (suggestion.kind === 'title') {
    const len = (suggestion.title ?? '').trim().length;
    if (len === 0) risks.push({ code: 'title_empty', severity: 'high', message: 'AI 未给出标题' });
    if (len > 0 && len < 20)
      risks.push({ code: 'title_too_short', severity: 'medium', message: `生成标题过短（${len} 字符）` });
    if (len > 200)
      risks.push({ code: 'title_too_long', severity: 'high', message: `生成标题过长（${len} 字符）` });
  }

  if (suggestion.kind === 'description') {
    const len = (suggestion.description ?? '').trim().length;
    if (len === 0) risks.push({ code: 'description_empty', severity: 'high', message: 'AI 未给出描述' });
  }

  // 1) 事实中不存在的材质/承诺词
  for (const w of CLAIM_WORDS) {
    if (lower.includes(w) && !source.includes(w)) {
      risks.push({
        code: 'claim_not_in_source',
        severity: 'high',
        message: `生成内容含「${w}」，但商品事实中不存在该信息，疑似编造`,
        evidence: w,
      });
    }
  }

  // 2) 生成内容里的数字必须在事实中出现（价格/库存/图片数除外，它们在提示词中已被禁止写入）
  const nums = uniqueMatches(text, /\d+(?:[.,]\d+)?/g).filter((x) => x.length <= 8);
  const sourceNums = new Set(uniqueMatches(source, /\d+(?:[.,]\d+)?/g));
  const missingNums = nums.filter((x) => !sourceNums.has(x));
  if (missingNums.length > 0) {
    risks.push({
      code: 'number_not_in_source',
      severity: 'high',
      message: `生成内容含事实中不存在的数字：${missingNums.slice(0, 6).join(', ')}，需人工确认`,
      evidence: missingNums.slice(0, 6).join(','),
    });
  }

  // 3) 关键词堆砌
  const words = (suggestion.title ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  const repeated = [...counts.entries()].find(([, c]) => c >= 3);
  if (repeated) {
    risks.push({
      code: 'keyword_stuffing',
      severity: 'medium',
      message: `标题中「${repeated[0]}」重复 ${repeated[1]} 次`,
    });
  }

  if ((suggestion.unknowns ?? []).length > 0) {
    risks.push({
      code: 'unknowns_present',
      severity: 'info',
      message: `AI 主动标注了 ${suggestion.unknowns?.length} 项缺失信息，未编造`,
      evidence: (suggestion.unknowns ?? []).slice(0, 5).join('; '),
    });
  }

  return risks;
}

/** 离线模板：只做空白/格式规范化，不新增任何内容 */
function offlineSuggestion(product: ProductRow, kind: SuggestionKind): Suggestion {
  const normalize = (s: string) =>
    String(s ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const name = normalize(product.name ?? '');
  const description = normalize(product.description ?? '');
  if (kind === 'title') {
    return {
      kind,
      title: name,
      rationale: '离线模板：仅对原标题做空白规范化，未改写任何内容',
      factsUsed: ['name'],
      unknowns: name ? [] : ['原标题为空，离线模板无法生成'],
    };
  }
  if (kind === 'description') {
    return {
      kind,
      description,
      rationale: '离线模板：仅对原描述做空白规范化，未改写任何内容',
      factsUsed: ['description'],
      unknowns: description ? [] : ['原描述为空；离线模板不会编造内容'],
    };
  }
  if (kind === 'attributes') {
    return {
      kind,
      attributes: [],
      rationale: '离线模板不产生属性建议（需要真实 AI 与类目属性字典）',
      unknowns: ['未配置 AI_PROVIDER=openai'],
    };
  }
  return {
    kind: 'image_brief',
    imageBrief: {
      mainImageBrief: '按平台主图规范处理：纯白背景、完整实物、不改动外观与颜色',
      detailImageBriefs: [],
      mustPreserve: ['实物外观', '颜色', '结构', '数量'],
      forbiddenChanges: ['增加配件', '添加未证实宣传语', '修改尺寸标注'],
    },
    rationale: '离线模板：仅输出固定合规说明',
    unknowns: [],
  };
}

export async function optimizeProduct(args: {
  provider: AiProvider;
  aiConfig: AiConfig;
  product: ProductRow;
  issues?: IssueRow[];
  kinds: SuggestionKind[];
  logger: Logger;
}): Promise<OptimizeResult[]> {
  const { provider, aiConfig, product, kinds, logger } = args;
  const facts = buildFacts(product, args.issues ?? []);
  const results: OptimizeResult[] = [];

  for (const kind of kinds) {
    if (provider.name === 'offline') {
      const suggestion = offlineSuggestion(product, kind);
      const risks = guardSuggestion(facts, suggestion);
      results.push({
        kind,
        suggestion,
        source: 'offline-template',
        provider: provider.name,
        model: provider.model,
        risks: [
          { code: 'source_offline', severity: 'medium', message: '结果来自离线模板，非 AI 生成，不可直接上线' },
          ...risks,
        ],
        accepted: kind === 'title' ? Boolean(suggestion.title) : kind === 'description' ? Boolean(suggestion.description) : false,
      });
      continue;
    }

    const system = systemPrompt(aiConfig.targetLanguage);
    const user =
      kind === 'title'
        ? titlePrompt(facts, aiConfig.targetLanguage)
        : kind === 'description'
          ? descriptionPrompt(facts, product.name ?? '', aiConfig.targetLanguage)
          : kind === 'attributes'
            ? attributesPrompt(facts, aiConfig.targetLanguage)
            : imageBriefPrompt(facts, aiConfig.targetLanguage);

    try {
      const res = await provider.complete({ system, user, json: true });
      const parsed = extractJson(res.text);
      const suggestion = toSuggestion(kind, parsed);
      const risks = guardSuggestion(facts, suggestion);
      const blocked = risks.some((r) => r.severity === 'high');
      results.push({
        kind,
        suggestion,
        source: 'ai',
        provider: res.provider,
        model: res.model,
        risks,
        accepted: !blocked,
        raw: res.usage,
      });
      if (blocked) logger.warn('ai', `商品 ${product.product_id} 的 ${kind} 结果触发护栏，已标记需人工复核`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('ai', `商品 ${product.product_id} 的 ${kind} 生成失败：${message}`);
      results.push({
        kind,
        suggestion: { kind },
        source: 'ai',
        provider: provider.name,
        model: provider.model,
        risks: [{ code: 'ai_failed', severity: 'high', message }],
        accepted: false,
      });
    }
  }
  return results;
}

function toSuggestion(kind: SuggestionKind, parsed: Record<string, unknown>): Suggestion {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const arr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);
  if (kind === 'title') {
    return {
      kind,
      title: str(parsed.title),
      keywords: arr(parsed.keywords),
      rationale: str(parsed.rationale),
      factsUsed: arr(parsed.factsUsed),
      unknowns: arr(parsed.unknowns),
    };
  }
  if (kind === 'description') {
    return {
      kind,
      description: str(parsed.description),
      keywords: arr(parsed.keywords),
      rationale: str(parsed.rationale),
      factsUsed: arr(parsed.factsUsed),
      unknowns: arr(parsed.unknowns),
    };
  }
  if (kind === 'attributes') {
    const list = Array.isArray(parsed.attributes) ? (parsed.attributes as Record<string, unknown>[]) : [];
    return {
      kind,
      attributes: list.map((a) => ({
        name: str(a.name),
        suggestedValue: str(a.suggestedValue ?? a.value),
        reason: str(a.reason),
        confidence: Number(a.confidence ?? 0) || 0,
      })),
      rationale: str(parsed.notes),
      unknowns: arr(parsed.unknowns),
    };
  }
  return { kind, imageBrief: parsed, rationale: str(parsed.notes) };
}

export function persistResults(
  repo: Repo,
  shopCode: string,
  productId: string,
  results: OptimizeResult[],
): number[] {
  return results.map((r) =>
    repo.addSuggestion({
      shopCode,
      productId,
      kind: r.kind,
      provider: r.provider,
      model: r.model,
      source: r.source,
      payload: {
        suggestion: r.suggestion,
        accepted: r.accepted,
        rationale: r.suggestion.rationale,
      },
      risks: r.risks,
    }),
  );
}

function uniqueMatches(text: string, re: RegExp): string[] {
  const out = new Set<string>();
  const m = text.match(re);
  if (m) for (const x of m) out.add(x);
  return [...out];
}
