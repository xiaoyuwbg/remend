/**
 * 商品主图生成（火山方舟 Ark · seedream 图像模型）。
 *
 * 合规边界（写死在代码里，避免“AI 画图 = 换货”）：
 * 1. prompt 只允许出现商品真实字段（标题/类目/颜色等本地已同步值）与固定摄影要求；
 * 2. 默认把平台现有主图作为参考图（image-to-image），尽量保留实物外观，不允许新增配件或宣传文案；
 * 3. 生成结果只落盘到 data/generated，平台图片接口只接受公网 URL，
 *    因此必须标注“需人工上传或先进图床”，绝不假装已发布；
 * 4. 关闭水印，不生成任何文字/logo。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiConfig } from '../config/env.ts';
import type { ProductRow } from '../db/repo.ts';

export type ImageGenRequest = {
  product: ProductRow;
  /** 平台现有主图（公网 URL），作为参考图保留实物外观 */
  referenceImage?: string;
  /** 额外要求（人工填写，不允许编造卖点） */
  extra?: string;
  size?: string;
};

export type ImageGenResult = {
  filePath: string;
  bytes: number;
  model: string;
  prompt: string;
  referenceImage?: string;
  /** 必须对外展示的合规提示 */
  notice: string;
};

const BASE_PROMPT = [
  '电商平台商品主图，正方形构图，纯白无缝背景，柔和均匀棚拍光，',
  '主体居中完整入镜，边缘清晰无裁切，真实材质与颜色，',
  '不得添加文字、水印、logo、边框、赠品、配件或任何未要求的内容',
].join('');

/** 只使用真实字段拼 prompt，商品没有的卖点一律不出现 */
export function buildImagePrompt(req: ImageGenRequest): string {
  const parts = [BASE_PROMPT];
  const name = String(req.product.name ?? '').trim();
  if (name) parts.push(`商品名称（用于理解主体，不要画成文字）：${name.slice(0, 160)}`);
  if (req.referenceImage) parts.push('以参考图中的实物为准：保持形状、颜色、数量、材质与比例完全一致');
  // 数量是商品页最容易“图文不符”的点：标题/描述里写了几件，图里就必须是几件
  const qty = detectQuantity(name) ?? detectQuantity(String(req.product.description ?? ''));
  if (qty) parts.push(`画面中必须准确呈现 ${qty} 件该商品，数量不多不少，全部可见且不被遮挡`);
  const extra = String(req.extra ?? '').trim();
  if (extra) parts.push(`补充要求（人工填写）：${extra.slice(0, 200)}`);
  return parts.join('；');
}

/** 从真实文本里提取件数（中俄英常见写法），提取不到就返回 null，不做猜测 */
export function detectQuantity(text: string): number | null {
  const m = String(text ?? '').match(/(\d{1,2})\s*(?:шт|штук|штуки|pcs|pieces|pack|件|个|只|片|枚|袋|包)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n <= 50 ? n : null;
}

export async function generateProductImage(
  cfg: AiConfig,
  imageDir: string,
  req: ImageGenRequest,
): Promise<ImageGenResult> {
  if (!cfg.apiKey) throw new Error('AI 未配置：缺少 AI_API_KEY');
  if (!cfg.imageModel) throw new Error('未配置 AI_IMAGE_MODEL，图片生成已禁用（可在 .env 中设置，例如 doubao-seedream-5-5-261028）');

  const prompt = buildImagePrompt(req);
  const body: Record<string, unknown> = {
    model: cfg.imageModel,
    prompt,
    size: req.size ?? '2048x2048',
    response_format: 'url',
    watermark: false,
  };
  if (req.referenceImage) body.image = req.referenceImage;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(cfg.timeoutMs, 120000));
  let text = '';
  try {
    const res = await fetch(`${cfg.baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
    if (!res.ok) throw new Error(`图像接口 ${res.status}: ${text.slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
  }

  const parsed = JSON.parse(text) as {
    data?: Array<{ url?: string; b64_json?: string }>;
    usage?: unknown;
  };
  const first = parsed.data?.[0];
  if (!first) throw new Error(`图像接口未返回图片：${text.slice(0, 200)}`);

  let buffer: Buffer;
  if (first.b64_json) {
    buffer = Buffer.from(first.b64_json, 'base64');
  } else if (first.url) {
    const imgRes = await fetch(first.url);
    if (!imgRes.ok) throw new Error(`下载生成图失败：HTTP ${imgRes.status}`);
    buffer = Buffer.from(await imgRes.arrayBuffer());
  } else {
    throw new Error('图像接口返回既无 url 也无 b64_json');
  }

  mkdirSync(imageDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = join(imageDir, `${req.product.product_id}-${stamp}.png`);
  writeFileSync(filePath, buffer);

  return {
    filePath,
    bytes: buffer.byteLength,
    model: cfg.imageModel,
    prompt,
    referenceImage: req.referenceImage,
    notice:
      '已生成并保存到本地。平台图片接口只接受公网可访问的 URL，本地文件不能直接提交：' +
      '请人工上传，或先把文件放到图床/对象存储得到 https 链接，再用 plan --kind pictures 提交。',
  };
}
