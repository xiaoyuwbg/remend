/** AI 供应商：OpenAI 兼容接口 + 离线确定性模板（严格标注来源）。 */
import type { AiConfig } from '../config/env.ts';
import { sleep } from '../api/rateLimiter.ts';

export type AiRequest = { system: string; user: string; json?: boolean; temperature?: number };

export type AiResponse = {
  text: string;
  provider: string;
  model: string;
  usage?: unknown;
  raw?: unknown;
};

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  complete(req: AiRequest): Promise<AiResponse>;
}

export class OpenAiCompatibleProvider implements AiProvider {
  readonly name = 'openai';
  private readonly cfg: AiConfig;

  constructor(cfg: AiConfig) {
    this.cfg = cfg;
  }

  get model(): string {
    return this.cfg.model;
  }

  async complete(req: AiRequest): Promise<AiResponse> {
    if (!this.cfg.apiKey || !this.cfg.model) {
      throw new Error('AI 未配置：请设置 AI_API_KEY 与 AI_MODEL');
    }
    const url = `${this.cfg.baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      temperature: req.temperature ?? this.cfg.temperature,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user },
      ],
    };
    if (req.json !== false) body.response_format = { type: 'json_object' };

    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.cfg.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        if (!res.ok) {
          throw new Error(`AI 接口 ${res.status}: ${text.slice(0, 300)}`);
        }
        const parsed = JSON.parse(text) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: unknown;
        };
        const content = parsed.choices?.[0]?.message?.content ?? '';
        if (!content) throw new Error('AI 返回内容为空');
        return { text: content, provider: this.name, model: this.cfg.model, usage: parsed.usage, raw: parsed };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt === 1) await sleep(1200);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

/**
 * 离线供应商：不联网、不生成任何新信息，仅把“已有真实字段”整理成结构化 JSON。
 * 其输出 source 固定为 offline-template，系统会强制标记“非 AI 生成”，不可直接批量上线。
 */
export class OfflineTemplateProvider implements AiProvider {
  readonly name = 'offline';
  readonly model = 'deterministic-template';

  async complete(req: AiRequest): Promise<AiResponse> {
    const marker = '【离线模板输出 · 非 AI 生成】';
    return {
      text: JSON.stringify({
        offline: true,
        marker,
        note: 'AI_PROVIDER=offline，本结果由确定性模板产生，仅用于验证流程链路，请勿直接上线',
        userPromptHash: hash(req.user),
      }),
      provider: this.name,
      model: this.model,
    };
  }
}

export function createAiProvider(cfg: AiConfig): AiProvider {
  if (cfg.provider === 'openai') return new OpenAiCompatibleProvider(cfg);
  return new OfflineTemplateProvider();
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** 从模型输出中稳健提取 JSON（兼容 ```json 包裹、前后闲聊） */
export function extractJson(text: string): Record<string, unknown> {
  const cleaned = String(text ?? '').trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1]?.trim(), cleaned];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const parsed = JSON.parse(c);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      const start = c.indexOf('{');
      const end = c.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(c.slice(start, end + 1));
          if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
        } catch {
          /* 继续尝试 */
        }
      }
    }
  }
  throw new Error('AI 输出不是合法 JSON，已拒绝采用（避免把散文写入商品字段）');
}
