/**
 * AI 提示词链（可复用、可审计）。
 *
 * 三条硬约束（会同时出现在 system 与 user 提示中，双保险）：
 * 1. 只能使用输入事实，不得编造材质 / 尺寸 / 功能 / 认证 / 适用人群 / 产地；
 * 2. 缺失信息必须显式留空并在 unknowns 中列出，不允许“合理猜测”；
 * 3. 只输出 JSON，不输出解释性散文。
 */

export type ProductFacts = {
  shopCode: string;
  productId: string;
  offerId: string;
  name: string;
  description: string;
  category: string;
  price: string;
  currency: string;
  stockPresent: number | null;
  imageCount: number;
  attributes: Array<{ id?: string; name?: string; value?: string }>;
  diagnostics: Array<{ code: string; message: string }>;
};

const LANG_NAME: Record<string, string> = {
  ru: '俄语（俄罗斯市场，西里尔字母）',
  zh: '中文（简体）',
  en: '英语',
  kk: '哈萨克语',
  uz: '乌兹别克语',
};

export function languageName(code: string): string {
  return LANG_NAME[code] ?? code;
}

const COMMON_RULES = `硬性规则（违反任何一条都视为任务失败）：
1. 只能使用“商品事实”字段里明确出现的信息。不得新增材质、尺寸、重量、功能、认证、适用人群、产地、品牌授权、销量、评价等内容。
2. 事实中不存在的信息一律留空字符串 ""，并把缺失项写入 unknowns 数组。
3. 不得使用绝对化或承诺性用语（最好、第一、100%、保证、治愈、官方认证等），除非事实字段中已原文包含。
4. 不得把数字写错：价格、库存、图片数量均不得写入正文。
5. 只输出一个 JSON 对象，不要 Markdown 代码块、不要任何前后缀说明。`;

export function systemPrompt(targetLanguage: string): string {
  return `你是 Lotmi（欧亚跨境电商平台，原 Ozon Global）资深商品内容编辑。
你为卖家生成${languageName(targetLanguage)}商品文案，服务对象是真实在售商品，任何虚构都会导致平台处罚与客诉。
${COMMON_RULES}`;
}

function factsBlock(facts: ProductFacts): string {
  const payload = {
    平台: 'Lotmi（Seller API 读取的真实字段）',
    店铺: facts.shopCode,
    product_id: facts.productId,
    offer_id: facts.offerId,
    原标题: facts.name || '(空)',
    原描述: facts.description || '(空)',
    类目: facts.category || '(未读取到)',
    价格: facts.price ? `${facts.price} ${facts.currency || ''}`.trim() : '(未读取到)',
    可用库存: facts.stockPresent ?? null,
    图片数量: facts.imageCount,
    已有属性: facts.attributes.length > 0 ? facts.attributes : '(当前未同步属性，禁止推测)',
    已发现问题: facts.diagnostics.length > 0 ? facts.diagnostics : '(无)',
  };
  return JSON.stringify(payload, null, 2);
}

export function titlePrompt(facts: ProductFacts, targetLanguage: string): string {
  return `任务：生成 1 个${languageName(targetLanguage)}商品标题。

要求：
- 长度 40~180 字符（含空格），不使用全大写堆砌；
- 结构建议：核心品类词 + 关键属性（仅限事实中出现过的）+ 规格/型号（若事实中有）；
- 保留原标题中的品牌名、型号、规格等可识别信息，不得删除后另行编造；
- 禁止堆砌重复词，禁止加入事实中没有的卖点；
- 禁止把 offer_id / product_id / SKU / 内部货号写进标题（这些是内部标识，不是卖点）；
- 禁止使用破折号（—、–），平台会把它整段删掉；需要停顿请用逗号或空格。

商品事实：
${factsBlock(facts)}

输出 JSON：
{"title":"","keywords":[""],"keptFromOriginal":[""],"factsUsed":[""],"unknowns":[""],"rationale":""}`;
}

export function descriptionPrompt(
  facts: ProductFacts,
  approvedTitle: string,
  targetLanguage: string,
): string {
  return `任务：基于同一商品事实，生成${languageName(targetLanguage)}商品描述（用于 Lotmi 商品详情页）。

已确认标题（可复用其中确实存在的属性）：${approvedTitle || '(无)'}

要求：
- 300~1200 字符，分 3~6 个短段落，可用「•」列点；
- 只复述事实中已有的信息；事实缺失的部分不要用“高品质”“优质材料”等空话填充；
- 不写物流时效、退换货政策、保修承诺（这些由平台字段承载，写错即违规）；
- 保留原描述中真实存在的有效信息（例如型号、用途），不得删除后改写为新品。

商品事实：
${factsBlock(facts)}

输出 JSON：
{"description":"","bullets":[""],"keywords":[""],"factsUsed":[""],"unknowns":[""],"rationale":""}`;
}

export function attributesPrompt(
  facts: ProductFacts,
  targetLanguage: string,
): string {
  return `任务：给出商品属性补全建议（不发请求、不改平台数据，仅建议）。

要求：
- 每条建议必须给出 reason（依据哪一条事实）；
- 若事实不足，confidence 必须 ≤ 0.3，且 suggestedValue 留空 "";
- 不得虚构 numeric 属性（尺寸/重量/容量）；
- 属性名使用${languageName(targetLanguage)}或平台通用英文字段名。

商品事实：
${factsBlock(facts)}

输出 JSON：
{"attributes":[{"name":"","suggestedValue":"","reason":"","confidence":0.0}],"unknowns":[""],"notes":""}`;
}

export function imageBriefPrompt(facts: ProductFacts, targetLanguage: string): string {
  return `任务：输出商品图片制作任务说明（给设计师/图像服务执行，不直接生成图片）。

要求：
- 严格保留实物外观、颜色、结构、数量；不得增加配件、赠品、场景道具；
- 不得在图上添加未证实的宣传语、认证标识、折扣信息；
- 主图必须纯白背景（平台主图规范），比例按平台要求（常见 3:4 或 1:1，需人工确认）；
- 明确列出“禁止修改项”清单。

商品事实：
${factsBlock(facts)}

输出 JSON：
{"mainImageBrief":"","detailImageBriefs":[""],"textOverlaySuggestions":[""],"mustPreserve":[""],"forbiddenChanges":[""],"unknowns":[""]}`;
}
