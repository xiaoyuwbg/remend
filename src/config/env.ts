/**
 * 配置加载层。
 * 安全原则：
 * 1. 所有凭据只能来自环境变量 / .env 本地文件，源码中不存在任何真实密钥。
 * 2. 对外输出（日志、API 响应、前端）只能出现脱敏后的 Client-Id，Api-Key 任何情况下都不回显。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 官方文档标注的生产网关（docs.lotmi.cn/api/seller/zh → “工作环境: api-seller.lotmi.cn”） */
export const DEFAULT_BASE_URL = 'https://api-seller.lotmi.cn';
/** 历史网关，仅用于迁移期核对 */
export const LEGACY_BASE_URL = 'https://api-seller.ozon.ru';

export type ShopConfig = {
  code: string;
  name: string;
  clientId: string;
  apiKey: string;
  baseUrl: string;
  region: string;
  /** 是否参与运行（缺少凭据时自动置为 false） */
  enabled: boolean;
  /** 是否允许写操作 */
  writeEnabled: boolean;
  /** 凭据是否齐备 */
  configured: boolean;
};

export type AiConfig = {
  provider: 'offline' | 'openai';
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 图像生成模型（火山方舟 seedream 系列），留空则禁用图片生成 */
  imageModel: string;
  timeoutMs: number;
  targetLanguage: string;
  temperature: number;
};

export type SafetyConfig = {
  maxLiveItems: number;
  maxTestItems: number;
  batchSize: number;
  allowUnverifiedWrite: boolean;
  allowAdvancedImport: boolean;
};

export type ImageHostConfig = {
  /** s3 = S3 兼容对象存储（SigV4）；http = 表单上传网关；空 = 未配置（图片只能人工上传） */
  mode: '' | 's3' | 'http';
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** 对外访问前缀（CDN 域名），留空则用 endpoint/bucket */
  publicBase: string;
  /** 对象 key 前缀，如 products/ */
  pathPrefix: string;
  postUrl: string;
  postField: string;
  token: string;
  /** 鉴权头名称与前缀（sm.ms 之类用裸 token，前缀留空即可） */
  authHeader: string;
  authPrefix: string;
  /** S3 对象的 ACL；留空则不发送该头（Cloudflare R2 等不支持 ACL 时需要留空） */
  acl: string;
  /** 图床返回 JSON 中 URL 的路径，如 data.url */
  resultPath: string;
  /** 额外表单字段，形如 outputFormat=png,cdn_domain=img.scdn.io */
  extraFields: string;
};

export type AppConfig = {
  shops: ShopConfig[];
  dbPath: string;
  logDir: string;
  /** AI 生成图片的落盘目录（平台只接受公网图片 URL，此目录图片需人工上传或进图床） */
  imageDir: string;
  imageHost: ImageHostConfig;
  logLevel: string;
  rateLimitRps: number;
  requestTimeoutMs: number;
  maxRetries: number;
  jobConcurrency: number;
  ai: AiConfig;
  safety: SafetyConfig;
  webPort: number;
  webHost: string;
  webToken: string;
  /** 加载期发现的问题（缺变量、非法值等），供 doctor / 前端展示 */
  warnings: string[];
};

/** 解析 .env 文本（支持 # 注释、引号、export 前缀） */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** 读取 .env 并注入 process.env（已存在的真实环境变量优先，便于 CI / 容器覆盖） */
export function loadDotEnv(filePath = resolve(process.cwd(), '.env')): boolean {
  if (!existsSync(filePath)) return false;
  const parsed = parseDotEnv(readFileSync(filePath, 'utf8'));
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
  return true;
}

function env(key: string, fallback = ''): string {
  const v = process.env[key];
  return v === undefined || v === null ? fallback : String(v).trim();
}

function num(key: string, fallback: number): number {
  const raw = env(key);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function bool(key: string, fallback = false): boolean {
  const raw = env(key).toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/** 脱敏：仅保留末 4 位 */
export function maskSecret(value: string): string {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 4) return '****';
  return `${'*'.repeat(Math.min(6, Math.max(2, s.length - 4)))}${s.slice(-4)}`;
}

export function loadConfig(): AppConfig {
  const warnings: string[] = [];
  const codes = env('LOTMI_SHOPS', 'a,b')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const shops: ShopConfig[] = codes.map((code) => {
    const p = `LOTMI_SHOP_${code.toUpperCase()}_`;
    const clientId = env(`${p}CLIENT_ID`);
    const apiKey = env(`${p}API_KEY`);
    const configured = Boolean(clientId && apiKey);
    if (!configured) {
      warnings.push(`店铺 ${code} 缺少 CLIENT_ID / API_KEY，已标记为未配置（不会发起任何请求）`);
    }
    const baseUrl = env(`${p}BASE_URL`, DEFAULT_BASE_URL).replace(/\/+$/, '');
    if (/api-seller\.ozon\.ru/i.test(baseUrl)) {
      warnings.push(
        `店铺 ${code} 仍在使用旧网关 ${baseUrl}：官方文档已标注 api-seller.lotmi.cn，建议跑一次 gateway 命令核对后再切换`,
      );
    }
    return {
      code,
      name: env(`${p}NAME`, `店铺${code.toUpperCase()}`),
      clientId,
      apiKey,
      baseUrl,
      region: env(`${p}REGION`, 'CN'),
      configured,
      enabled: configured && bool(`${p}ENABLED`, true),
      writeEnabled: bool(`${p}WRITE_ENABLED`, false),
    };
  });

  const provider = env('AI_PROVIDER', 'offline').toLowerCase();
  const aiProvider = provider === 'openai' ? 'openai' : 'offline';
  if (aiProvider === 'offline') {
    warnings.push('AI_PROVIDER=offline：内容生成将使用本地确定性模板，输出会被标记为“非 AI 生成”，不可直接批量上线');
  }
  const aiApiKey = env('AI_API_KEY');
  const aiModel = env('AI_MODEL');
  if (aiProvider === 'openai' && (!aiApiKey || !aiModel)) {
    warnings.push('AI_PROVIDER=openai 但缺少 AI_API_KEY / AI_MODEL，AI 任务将失败');
  }

  const safety: SafetyConfig = {
    maxLiveItems: num('SAFETY_MAX_LIVE_ITEMS', 50),
    maxTestItems: num('SAFETY_MAX_TEST_ITEMS', 5),
    batchSize: num('SAFETY_BATCH_SIZE', 10),
    allowUnverifiedWrite: bool('SAFETY_ALLOW_UNVERIFIED_WRITE', false),
    allowAdvancedImport: bool('SAFETY_ALLOW_ADVANCED_IMPORT', false),
  };

  const imageHostMode = env('IMG_HOST_MODE').toLowerCase();
  if (imageHostMode === 's3' && !(env('IMG_HOST_ENDPOINT') && env('IMG_HOST_BUCKET') && env('IMG_HOST_ACCESS_KEY') && env('IMG_HOST_SECRET_KEY'))) {
    warnings.push('IMG_HOST_MODE=s3 但缺少 ENDPOINT/BUCKET/ACCESS_KEY/SECRET_KEY，图片上传会失败');
  }
  if (imageHostMode === 'http' && !env('IMG_HOST_POST_URL')) {
    warnings.push('IMG_HOST_MODE=http 但缺少 IMG_HOST_POST_URL，图片上传会失败');
  }
  if (imageHostMode && imageHostMode !== 's3' && imageHostMode !== 'http') {
    warnings.push(`IMG_HOST_MODE=${imageHostMode} 不支持，只能是 s3 或 http`);
  }

  const config: AppConfig = {
    shops,
    dbPath: resolve(process.cwd(), env('LOTMI_DB_PATH', './data/lotmi.db')),
    logDir: resolve(process.cwd(), env('LOTMI_LOG_DIR', './logs')),
    logLevel: env('LOTMI_LOG_LEVEL', 'info'),
    rateLimitRps: num('LOTMI_RATE_LIMIT_RPS', 5),
    requestTimeoutMs: num('LOTMI_REQUEST_TIMEOUT_MS', 30000),
    maxRetries: num('LOTMI_MAX_RETRIES', 3),
    jobConcurrency: num('LOTMI_JOB_CONCURRENCY', 1),
    ai: {
      provider: aiProvider,
      baseUrl: env('AI_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: aiApiKey,
      model: aiModel,
      imageModel: env('AI_IMAGE_MODEL'),
      timeoutMs: num('AI_TIMEOUT_MS', 60000),
      targetLanguage: env('AI_TARGET_LANGUAGE', 'ru'),
      temperature: num('AI_TEMPERATURE', 0.2),
    },
    imageDir: resolve(process.cwd(), env('LOTMI_IMAGE_DIR', './data/generated')),
    imageHost: {
      mode: (env('IMG_HOST_MODE').toLowerCase() as ImageHostConfig['mode']) || '',
      endpoint: env('IMG_HOST_ENDPOINT').replace(/\/+$/, ''),
      region: env('IMG_HOST_REGION', 'us-east-1'),
      bucket: env('IMG_HOST_BUCKET'),
      accessKey: env('IMG_HOST_ACCESS_KEY'),
      secretKey: env('IMG_HOST_SECRET_KEY'),
      publicBase: env('IMG_HOST_PUBLIC_BASE').replace(/\/+$/, ''),
      pathPrefix: env('IMG_HOST_PATH_PREFIX'),
      postUrl: env('IMG_HOST_POST_URL'),
      postField: env('IMG_HOST_POST_FIELD', 'file'),
      token: env('IMG_HOST_TOKEN'),
      authHeader: env('IMG_HOST_AUTH_HEADER', 'Authorization'),
      authPrefix: env('IMG_HOST_AUTH_PREFIX', 'Bearer '),
      acl: env('IMG_HOST_ACL', 'public-read'),
      resultPath: env('IMG_HOST_RESULT_PATH', 'url'),
      extraFields: env('IMG_HOST_EXTRA_FIELDS'),
    },
    safety,
    webPort: num('WEB_PORT', 8787),
    webHost: env('WEB_HOST', '127.0.0.1'),
    webToken: env('WEB_TOKEN', ''),
    warnings,
  };
  return config;
}

/** 供前端 / 日志使用的店铺公开视图（绝不含 Api-Key） */
export function publicShop(shop: ShopConfig) {
  return {
    code: shop.code,
    name: shop.name,
    clientIdMasked: maskSecret(shop.clientId),
    baseUrl: shop.baseUrl,
    region: shop.region,
    configured: shop.configured,
    enabled: shop.enabled,
    writeEnabled: shop.writeEnabled,
  };
}

export function getShop(config: AppConfig, code: string): ShopConfig | undefined {
  return config.shops.find((s) => s.code.toLowerCase() === String(code).toLowerCase());
}
