#!/usr/bin/env node
/**
 * CLI 入口。所有命令都基于同一套 Runtime（配置 + SQLite + 客户端 + AI）。
 * 用法：node src/main.ts <command> [--key value]
 */
import { loadConfig, loadDotEnv, maskSecret, publicShop, type AppConfig } from './config/env.ts';
import { createRuntime } from './core/runtime.ts';
import { JobQueue } from './jobs/queue.ts';
import { Scheduler } from './jobs/scheduler.ts';
import { registerHandlers } from './jobs/handlers.ts';
import { probeShop, checkGateways } from './jobs/probe.ts';
import { syncProducts } from './sync/sync.ts';
import { optimizeProduct, persistResults, type SuggestionKind } from './ai/optimize.ts';
import { approvePlan, createPlan, planSummary, rejectPlan, type PlanKind } from './batch/plan.ts';
import { executePlan, recheckPlan, type ExecuteMode } from './batch/execute.ts';
import { toProductFilter } from './batch/query.ts';
import { buildReport, renderReportText } from './jobs/report.ts';
import { listEndpoints } from './api/endpoints.ts';
import { startServer } from './web/server.ts';
import { syncCards, syncCategoryDictionary } from './sync/cards.ts';
import { buildContentItems, sanitizeTitle } from './content/build.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildAttributeChanges } from './attributes/fill.ts';
import { buildAttributeReport, parseChoices } from './attributes/report.ts';
import { generateProductImage } from './ai/image.ts';
import { uploadImage } from './images/host.ts';
import { fetchDescriptionFor } from './sync/sync.ts';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'help';

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return undefined;
}

function has(name: string): boolean {
  return argv.includes(`--${name}`);
}

function flags(name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === `--${name}` && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  });
  return out;
}

function shopArg(config: AppConfig): string[] {
  const raw = flag('shop') ?? (config.shops.find((s) => s.configured)?.code ?? config.shops[0]?.code ?? '');
  if (raw === 'all' || raw === '') return config.shops.filter((s) => s.configured).map((s) => s.code);
  return [raw];
}

/** 需要真实凭据的命令统一入口：没有可用店铺时给出明确提示，而不是安静地什么都不做 */
function requireShopList(config: AppConfig): string[] | null {
  const codes = shopArg(config);
  if (codes.length === 0) {
    console.log('未找到已配置凭据的店铺。请复制 .env.example 为 .env，并填写 LOTMI_SHOP_*_CLIENT_ID / LOTMI_SHOP_*_API_KEY 后重试。');
    return null;
  }
  return codes;
}

async function main() {
  const loaded = loadDotEnv();
  const config = loadConfig();

  switch (command) {
    case 'help':
      return printHelp();
    case 'doctor':
      return doctor(config, loaded);
    case 'endpoints':
      return printEndpoints();
    case 'probe':
      return runProbe(config);
    case 'gateway':
      return runGateway(config);
    case 'sync':
      return runSync(config);
    case 'list':
      return runList(config);
    case 'detail':
      return runDetail(config);
    case 'ai':
      return runAi(config);
    case 'plan':
      return runPlan(config);
    case 'plans':
      return runPlans(config);
    case 'plan-show':
      return runPlanShow(config);
    case 'approve':
      return runApprove(config, true);
    case 'reject':
      return runApprove(config, false);
    case 'execute':
      return runExecute(config);
    case 'recheck':
      return runRecheck(config);
    case 'report':
      return runReport(config);
    case 'cards':
      return runCards(config);
    case 'dict':
      return runDict(config);
    case 'attrs':
      return runAttrs(config);
    case 'attrs-report':
      return runAttrsReport(config);
    case 'imagegen':
      return runImageGen(config);
    case 'upload':
      return runUpload(config);
    case 'warehouse':
      return runWarehouse(config);
    case 'schedule-add':
      return runScheduleAdd(config);
    case 'schedule-list':
      return runScheduleList(config);
    case 'stop':
      return runStop(config, true);
    case 'resume':
      return runStop(config, false);
    case 'serve':
      return runServe(config);
    default:
      console.error(`未知命令：${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

function printHelp() {
  console.log(`Lotmi 双店铺自动化运维 CLI

用法：node src/main.ts <command> [选项]

  doctor                              检查配置 / 凭据 / 数据库 / 安全闸门
  endpoints                           列出已登记的接口与契约等级
  probe   --shop all|a|b              只读校验连接与角色权限（不写任何数据）
  gateway --shop all|a|b              核对网关域名（api-seller.lotmi.cn / 旧域名）能否用当前凭据访问
  sync    --shop a --max 5            同步商品（--max 限制本次条数，支持断点续跑）
          [--restart] [--visibility ALL|VISIBLE|INVISIBLE]
  list    --shop a [--q 关键词] [--status visible] [--limit 20]
  detail  --shop a --product <id>     查看单个商品（含描述 / 体检 / AI 建议）
  ai      --shop a [--product id|--limit 5] [--kinds title,description]
  cards   --shop b [--product id] [--limit 50] [--desc]
                                      同步商品整卡（属性/图片/重量尺寸），改写标题描述的基线
  dict    --shop b [--limit 5] [--category <id> --type <id>]
                                      同步类目属性字典（含必填项与字典值）
  attrs   --shop b [--limit 5]        查看某个类目的属性与已缓存字典值
  imagegen --shop b --product id [--size 2048x2048] [--extra "要求"]
                                      生成主图到 data/generated（需人工上传/图床后再提交）
  upload  --file data/generated/x.png [--key products/x.png]
                                      上传到已配置的图床/对象存储，输出公网 https 地址
  plan    --shop a --kind price|stock|archive|unarchive
          [--offer <offer_id>] [--limit 5] [--price 1999|--percent -10]
          [--stock 100 --warehouse <id>]
  plan    --shop b --kind content --field title|description [--product id|--limit 5]
          [--from-suggest] [--value "新标题"]
                                      标题/描述改写（整卡导入，需 SAFETY_ALLOW_ADVANCED_IMPORT=1）
  plan    --shop b --kind attributes [--product id|--limit 5] [--set 85=Нет бренда]
  attrs-report --shop b [--limit 50] [--out data/attr-choices.csv]
                                      导出“缺哪个必填属性 + 平台字典候选值”，人工填 chosen_value
  plan    --shop b --kind attributes --from-csv data/attr-choices.csv
                                      按人工填写的清单生成属性写入计划（逐条校验值在字典内）
                                      必填属性补齐（取值必须来自平台字典）
  plan    --shop b --kind pictures --product id --images url1,url2 [--append|--prepend]
                                      覆盖/追加商品图片（只接受 https 公网 URL；--append 保留原图）
  plans   --shop a                    列出计划
  plan-show --plan 12                 查看计划明细与变更对比
  approve --plan 12                   人工审核通过
  reject  --plan 12                   驳回
  execute --plan 12 --mode dry_run|test|live [--token LIVE-12]
  recheck --plan 12                   只回读复核（不发写请求，用于平台回读延迟时复查）
  report  --shop a                    生成运营报告（基于本地真实同步数据）
  warehouse --shop a                  查看已同步的仓库号（来自库存接口的 warehouse_ids）
  schedule-add --shop a --type sync --interval 360 --name 每日同步
  schedule-list
  stop | resume                       紧急停止 / 恢复
  serve                              启动 Web 控制台（默认 http://127.0.0.1:8787）
`);
}

function doctor(config: AppConfig, dotenvLoaded: boolean) {
  console.log('=== 环境检查 ===');
  console.log(`Node 版本：${process.version}`);
  console.log(`.env 文件：${dotenvLoaded ? '已加载' : '未找到（可复制 .env.example 为 .env）'}`);
  console.log(`数据库：${config.dbPath}`);
  console.log(`日志目录：${config.logDir}`);
  console.log(`限流：${config.rateLimitRps} rps；超时：${config.requestTimeoutMs}ms；重试：${config.maxRetries}`);
  console.log('\n=== 店铺 ===');
  for (const s of config.shops) {
    const view = publicShop(s);
    console.log(
      `- ${view.code} ${view.name}｜Client-Id ${view.clientIdMasked || '(未配置)'}｜网关 ${view.baseUrl}｜${
        view.writeEnabled ? '可写' : '只读'
      }｜${view.configured ? '凭据完整' : '缺凭据'}`,
    );
  }
  console.log('\n=== AI ===');
  console.log(`供应商 ${config.ai.provider}｜模型 ${config.ai.model || '(未配置)'}｜目标语言 ${config.ai.targetLanguage}`);
  if (config.ai.provider === 'openai') {
    console.log(`API Key：${config.ai.apiKey ? maskSecret(config.ai.apiKey) : '(未配置)'}`);
  }
  console.log('\n=== 安全闸门 ===');
  console.log(`live 上限 ${config.safety.maxLiveItems} 条｜test 上限 ${config.safety.maxTestItems} 条｜批大小 ${config.safety.batchSize}`);
  console.log(
    `未验证写接口：${config.safety.allowUnverifiedWrite ? '允许（风险）' : '禁止'}｜整卡导入：${
      config.safety.allowAdvancedImport ? '允许（风险）' : '禁止'
    }`,
  );
  if (config.warnings.length > 0) {
    console.log('\n=== 警告 ===');
    for (const w of config.warnings) console.log(`- ${w}`);
  }
}

function printEndpoints() {
  console.log('接口'.padEnd(38) + '类型'.padEnd(8) + '契约');
  for (const e of listEndpoints()) {
    console.log(
      `${`POST ${e.path}`.padEnd(38)}${(e.write ? '写' : '读').padEnd(8)}${e.confidence === 'contract' ? '已核对' : '仅路径'}`,
    );
  }
}

async function runProbe(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config, { silent: true });
  for (const code of codes) {
    const shop = config.shops.find((s) => s.code === code);
    if (!shop) {
      console.log(`跳过未知店铺 ${code}`);
      continue;
    }
    if (!shop.configured) {
      console.log(`\n[${code}] 未配置 CLIENT_ID / API_KEY，无法探测。请在 .env 中补全。`);
      continue;
    }
    console.log(`\n[${code}] 网关核对（同一套凭据，只读）…`);
    const gateways = await checkGateways(shop, {
      timeoutMs: config.requestTimeoutMs,
      rateLimitRps: config.rateLimitRps,
    });
    for (const g of gateways) {
      const mark = g.ok ? '✔' : '✘';
      console.log(
        `${mark} ${g.baseUrl.padEnd(34)} ${String(g.status).padEnd(4)} ${g.latencyMs}ms${g.isConfigured ? '  ← 当前配置' : ''}${
          g.error ? ` ${g.error}` : ''
        }`,
      );
    }
    const working = gateways.filter((g) => g.ok);
    if (working.length > 0 && !gateways.some((g) => g.isConfigured && g.ok)) {
      console.log(`⚠ 当前配置的网关不可用，请把 BASE_URL 改为可用域名：${working[0]?.baseUrl}`);
    }

    console.log(`\n[${code}] 接口探测中（只读）…`);
    const summary = await probeShop({
      client: runtime.clientFor(code),
      repo: runtime.repo,
      logger: runtime.logger,
      shopCode: code,
    });
    for (const r of summary.rows) {
      const mark = r.ok ? '✔' : '✘';
      console.log(`${mark} ${r.endpoint.padEnd(34)} ${String(r.status).padEnd(4)} ${r.latencyMs}ms ${r.error ?? r.note ?? ''}`);
    }
    console.log(`读接口：成功 ${summary.readOk} / 失败 ${summary.readFail}｜商品总数 ${summary.totalProducts}`);
  }
}

async function runGateway(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  for (const code of codes) {
    const shop = config.shops.find((s) => s.code === code);
    if (!shop || !shop.configured) {
      console.log(`[${code}] 未配置凭据，跳过网关核对`);
      continue;
    }
    console.log(`\n[${code}] 网关核对（只读，单次 /v3/product/list limit=1）：`);
    const gateways = await checkGateways(shop, {
      timeoutMs: config.requestTimeoutMs,
      rateLimitRps: config.rateLimitRps,
    });
    for (const g of gateways) {
      console.log(
        `${g.ok ? '✔' : '✘'} ${g.baseUrl.padEnd(34)} ${String(g.status).padEnd(4)} ${g.latencyMs}ms${
          g.isConfigured ? '  ← 当前配置' : ''
        }${g.error ? ` ${g.error}` : ''}`,
      );
    }
  }
}

async function runSync(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config);
  const max = flag('max') ? Number(flag('max')) : undefined;
  const visibility = flag('visibility');
  for (const code of codes) {
    console.log(`\n[${code}] 开始同步${max ? `（本次上限 ${max} 条）` : '（全量/续跑）'}…`);
    const result = await syncProducts({
      client: runtime.clientFor(code),
      repo: runtime.repo,
      logger: runtime.logger,
      shopCode: code,
      maxProducts: max,
      visibility,
      restart: has('restart'),
      shouldStop: runtime.shouldStop,
      onProgress: (p) => process.stdout.write(`\r  已扫描 ${p.scanned}，新增 ${p.created}，更新 ${p.updated}/${p.totalItems}  `),
    });
    process.stdout.write('\n');
    console.log(`结果：${result.status}｜扫描 ${result.scanned}｜新增 ${result.created}｜更新 ${result.updated}｜游标 ${result.cursor || '(结束)'}${result.error ? `｜错误 ${result.error}` : ''}`);
  }
}

function runList(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  const filter = toProductFilter(
    {
      q: flag('q'),
      status: flag('status'),
      offerId: flag('offer'),
      limit: flag('limit') ?? '20',
      zeroStock: has('zero') ? '1' : undefined,
      sort: flag('sort'),
    },
    shopCode,
  );
  const { rows, total } = runtime.repo.searchProducts(filter);
  console.log(`店铺 ${shopCode}｜共 ${total} 条｜显示 ${rows.length} 条\n`);
  for (const r of rows) {
    console.log(
      `${r.product_id.padEnd(12)} ${(r.offer_id ?? '').slice(0, 18).padEnd(19)} ${(r.name ?? '').slice(0, 42).padEnd(43)} ${(r.price ?? '-').padStart(9)} 库存 ${String(r.stock_present ?? '-').padStart(5)} ${r.status ?? ''}`,
    );
  }
}

async function runDetail(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  const productId = flag('product');
  if (!productId) {
    console.error('缺少 --product');
    return;
  }
  const p = runtime.repo.getProduct(shopCode, productId);
  if (!p) {
    console.error(`本地库没有商品 ${productId}，请先 sync`);
    return;
  }
  console.log(JSON.stringify(p, null, 2));
  console.log('\n体检问题：');
  for (const i of runtime.repo.listIssues(shopCode, productId)) {
    console.log(`  [${i.severity}] ${i.code} ${i.message}`);
  }
  console.log('\nAI 建议：');
  for (const s of runtime.repo.listSuggestions(shopCode, productId)) {
    console.log(`  #${s.id} ${s.kind} 来源=${s.source} ${s.payload_json.slice(0, 300)}`);
  }
}

async function runAi(config: AppConfig) {
  const runtime = createRuntime(config);
  const shopCode = shopArg(config)[0] ?? '';
  const kinds = (flag('kinds') ?? 'title,description').split(',').map((s) => s.trim()) as SuggestionKind[];
  const productId = flag('product');
  const limit = Number(flag('limit') ?? 5);
  const ids = productId
    ? [productId]
    : runtime.repo.searchProducts({ shopCode, limit }).rows.map((r) => r.product_id);
  if (ids.length === 0) {
    console.error('没有可处理的商品，请先 sync');
    return;
  }
  const client = runtime.clientFor(shopCode);
  for (const id of ids) {
    const p0 = runtime.repo.getProduct(shopCode, id);
    if (!p0) continue;
    if (!p0.detail_synced_at) await fetchDescriptionFor(client, runtime.repo, runtime.logger, shopCode, id);
    const p = runtime.repo.getProduct(shopCode, id);
    if (!p) continue;
    const issues = runtime.repo.listIssues(shopCode, id).map((i) => ({
      code: i.code,
      severity: i.severity as 'high' | 'medium' | 'low',
      field: i.field ?? undefined,
      message: i.message,
      evidence: i.evidence ?? undefined,
    }));
    const results = await optimizeProduct({
      provider: runtime.ai,
      aiConfig: config.ai,
      product: p,
      issues,
      kinds,
      logger: runtime.logger,
    });
    const ids2 = persistResults(runtime.repo, shopCode, id, results);
    for (const [i, r] of results.entries()) {
      console.log(`\n[${p.offer_id ?? p.product_id}] ${r.kind}｜来源 ${r.source}｜建议 #${ids2[i]}`);
      if (r.suggestion.title) console.log(`  标题：${r.suggestion.title}`);
      if (r.suggestion.description) console.log(`  描述：${r.suggestion.description.slice(0, 400)}`);
      for (const risk of r.risks) console.log(`  ⚠ [${risk.severity}] ${risk.message}`);
    }
  }
}

async function runPlan(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  const kind = (flag('kind') ?? 'price') as PlanKind;

  if (kind === 'content') return planContent(config, runtime, shopCode);
  if (kind === 'attributes') return planAttributes(config, runtime, shopCode);
  if (kind === 'pictures') return planPictures(config, runtime, shopCode);

  const offer = flag('offer');
  const limit = Number(flag('limit') ?? 5);

  let productIds: string[] = [];
  if (offer) {
    const p = runtime.repo.findProductByOffer(shopCode, offer);
    if (!p) {
      console.error(`本地库没有 offer_id=${offer}`);
      return;
    }
    productIds = [p.product_id];
  } else {
    productIds = runtime.repo.searchProducts({ shopCode, limit }).rows.map((r) => r.product_id);
  }
  if (productIds.length === 0) {
    console.error('没有匹配到商品，请先 sync 或调整筛选');
    return;
  }

  const result = createPlan(runtime.repo, config, {
    shopCode,
    kind,
    productIds,
    price: {
      price: flag('price'),
      percent: flag('percent') ? Number(flag('percent')) : undefined,
      oldPrice: flag('old-price'),
      minPrice: flag('min-price'),
      currency: flag('currency'),
    },
    stock:
      flag('stock') !== undefined
        ? { stock: Number(flag('stock')), warehouseId: Number(flag('warehouse') ?? 0) }
        : undefined,
    note: flag('note'),
    createdBy: 'cli',
  });

  printPlanResult(runtime, result);
}

/** 解析本次要处理的商品范围：--offer / --product / --limit */
function resolveProductIds(
  runtime: ReturnType<typeof createRuntime>,
  shopCode: string,
): { ids: string[]; error?: string } {
  const offer = flag('offer');
  const product = flag('product');
  const list = flag('products');
  if (list) {
    const ids = list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const missing = ids.filter((id) => !runtime.repo.getProduct(shopCode, id));
    if (missing.length > 0) return { ids: [], error: `本地库没有这些商品：${missing.join(', ')}（请先 sync）` };
    return ids.length > 0 ? { ids } : { ids: [], error: '--products 为空' };
  }
  if (product) {
    if (!runtime.repo.getProduct(shopCode, product)) return { ids: [], error: `本地库没有商品 ${product}，请先 sync` };
    return { ids: [product] };
  }
  if (offer) {
    const p = runtime.repo.findProductByOffer(shopCode, offer);
    if (!p) return { ids: [], error: `本地库没有 offer_id=${offer}` };
    return { ids: [p.product_id] };
  }
  const limit = Number(flag('limit') ?? 5);
  const ids = runtime.repo.searchProducts({ shopCode, limit }).rows.map((r) => r.product_id);
  return ids.length === 0 ? { ids: [], error: '没有匹配到商品，请先 sync 或调整筛选' } : { ids };
}

async function planContent(
  config: AppConfig,
  runtime: ReturnType<typeof createRuntime>,
  shopCode: string,
) {
  const field = (flag('field') ?? 'title') as 'title' | 'description';
  const scope = resolveProductIds(runtime, shopCode);
  if (scope.error) {
    console.error(scope.error);
    return;
  }
  const values: Record<string, string> = {};
  const fromSuggest = has('from-suggest');
  const manualValue = flag('value');

  if (manualValue && scope.ids.length !== 1) {
    console.error('--value 只能配合单个商品使用（--product 或 --offer），批量请用 --from-suggest');
    return;
  }
  for (const id of scope.ids) {
    if (manualValue) {
      values[id] = manualValue;
      continue;
    }
    if (fromSuggest) {
      const sug = runtime.repo
        .listSuggestions(shopCode, id)
        .find((s) => s.kind === field && s.status === 'pending');
      if (!sug) continue;
      // 有高风险项的建议（可能是编造）不得进入写入计划
      const risks = JSON.parse(sug.risk_json ?? '[]') as Array<{ severity?: string; message?: string }>;
      const high = risks.filter((r) => r.severity === 'high');
      if (high.length > 0) {
        console.log(`  跳过 ${id}：AI 建议存在高风险项 —— ${high[0]?.message ?? ''}`);
        continue;
      }
      try {
        const payload = JSON.parse(sug.payload_json) as {
          suggestion?: { title?: string; description?: string };
          title?: string;
          description?: string;
        };
        // persistResults 把结果存在 { suggestion: {...} } 里，这里两种结构都兼容
        const text = payload.suggestion
          ? field === 'title'
            ? payload.suggestion.title
            : payload.suggestion.description
          : field === 'title'
            ? payload.title
            : payload.description;
        if (text) values[id] = text;
      } catch {
        /* 非 JSON 建议直接忽略 */
      }
    }
  }
  if (Object.keys(values).length === 0) {
    console.error(
      fromSuggest
        ? `没有找到待用的 ${field} AI 建议，请先运行 ai --shop ${shopCode} --kinds ${field}`
        : `缺少内容：请用 --value 指定，或先 ai 生成建议并加 --from-suggest`,
    );
    return;
  }

  // 平台会清空 × 等符号，这里统一成 ASCII x，保证“提交值 = 平台值 = 回读值”
  if (field === 'title') {
    for (const id of Object.keys(values)) values[id] = sanitizeTitle(values[id] ?? '');
  }

  const built = await buildContentItems({
    repo: runtime.repo,
    client: runtime.clientFor(shopCode),
    logger: runtime.logger,
    shopCode,
    productIds: Object.keys(values),
    field,
    values,
  });  for (const s of built.skipped) console.log(`  跳过 ${s.productId}：${s.reason}`);
  if (Object.keys(built.items).length === 0) {
    console.error('没有可构建的商品（需先 cards 同步整卡）');
    return;
  }

  const result = createPlan(runtime.repo, config, {
    shopCode,
    kind: 'content',
    productIds: Object.keys(built.items),
    content: { field, values: built.values, items: built.items },
    note: flag('note') ?? `整卡导入改${field === 'title' ? '标题' : '描述'}：${Object.keys(built.items).length} 个商品`,
    createdBy: 'cli',
  });
  printPlanResult(runtime, result);
  console.log('\n⚠ 整卡导入会整体覆盖商品卡片：务必先 approve → execute --mode test，确认回读一致再扩大范围。');
}

async function planAttributes(
  config: AppConfig,
  runtime: ReturnType<typeof createRuntime>,
  shopCode: string,
) {
  const csvPath = flag('from-csv') ? String(flag('from-csv')) : '';
  const parsedCsv = csvPath ? parseChoices(readFileSync(csvPath, 'utf8')) : null;
  if (parsedCsv) {
    for (const e of parsedCsv.errors) console.error(`  CSV 问题：${e}`);
    if (parsedCsv.chosenCount === 0) {
      console.error(`CSV 中没有填写任何 chosen_value：${csvPath}`);
      return;
    }
    console.log(`读取人工清单：${Object.keys(parsedCsv.overrides).length} 个商品、${parsedCsv.chosenCount} 个属性值`);
  }
  const scope = parsedCsv
    ? { ids: Object.keys(parsedCsv.overrides), error: undefined as string | undefined }
    : resolveProductIds(runtime, shopCode);
  if (scope.error) {
    console.error(scope.error);
    return;
  }
  const overrides: Record<string, Record<string, string>> = { ...(parsedCsv?.overrides ?? {}) };
  for (const raw of flags('set')) {
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      console.error(`--set 格式应为 attribute_id=值，收到 ${raw}`);
      return;
    }
    const attrId = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1).trim();
    if (scope.ids.length !== 1) {
      console.error('--set 只能配合单个商品使用（--product / --offer）');
      return;
    }
    const only = scope.ids[0];
    if (!only) return;
    overrides[only] = overrides[only] ?? {};
    overrides[only][attrId] = value;
  }

  const report = await buildAttributeChanges({
    repo: runtime.repo,
    client: runtime.clientFor(shopCode),
    logger: runtime.logger,
    shopCode,
    productIds: scope.ids,
    overrides,
  });
  for (const s of report.skipped) console.log(`  跳过 ${s.productId}：${s.reason}`);
  for (const m of report.manual.slice(0, 20)) {
    console.log(`  需人工：${m.productId} 特征 ${m.attributeId}(${m.name}) —— ${m.why}`);
  }
  if (report.changes.length === 0) {
    console.log('\n没有可自动补齐的属性变更。');
    return;
  }
  for (const f of report.filled.slice(0, 20)) {
    console.log(`  补齐 ${f.productId} 特征 ${f.attributeId}(${f.name}) = ${f.value} [${f.dictionaryValueId}]`);
  }

  const result = createPlan(runtime.repo, config, {
    shopCode,
    kind: 'attributes',
    productIds: report.changes.map((c) => c.productId),
    attributes: report.changes,
    note: flag('note') ?? `必填属性补齐：${report.filled.length} 项（取值均来自平台字典）`,
    createdBy: 'cli',
  });
  printPlanResult(runtime, result);
}

async function planPictures(
  config: AppConfig,
  runtime: ReturnType<typeof createRuntime>,
  shopCode: string,
) {
  const scope = resolveProductIds(runtime, shopCode);
  if (scope.error) {
    console.error(scope.error);
    return;
  }
  if (scope.ids.length !== 1) {
    console.error('图片覆盖一次只能一个商品（该接口会覆盖全部图片顺序），请用 --product');
    return;
  }
  const only = scope.ids[0];
  if (!only) return;
  const urls = (flag('images') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (urls.length === 0) {
    console.error('缺少 --images（逗号分隔的 https 公网图片地址，顺序即展示顺序）');
    return;
  }
  // 安全：该接口会覆盖全部图片，--append/--prepend 用平台现有图片补齐，避免误删
  let finalList = urls;
  if (has('append') || has('prepend')) {
    const card = runtime.repo.getCard(shopCode, only);
    if (!card || card.images.length === 0) {
      console.error('未同步整卡或卡片无图片：无法安全拼接，请先 cards 或显式给出完整 --images 列表');
      return;
    }
    finalList = has('append') ? [...card.images, ...urls] : [...urls, ...card.images];
    console.log(`将保留原有 ${card.images.length} 张，${has('append') ? '追加到末尾' : '插入到最前'} ${urls.length} 张`);
  }
  const bad = finalList.filter((u) => !/^https:\/\//i.test(u));
  if (bad.length > 0) {
    console.error(`以下地址不是 https 公网 URL，平台不接受：${bad.slice(0, 3).join(', ')}`);
    return;
  }

  const result = createPlan(runtime.repo, config, {
    shopCode,
    kind: 'pictures',
    productIds: [only],
    pictures: { [only]: finalList },
    note: flag('note') ?? `覆盖图片 ${finalList.length} 张`,
    createdBy: 'cli',
  });
  printPlanResult(runtime, result);
}

function printPlanResult(runtime: ReturnType<typeof createRuntime>, result: ReturnType<typeof createPlan>) {
  console.log(`计划 #${result.planId} 已创建：${result.itemCount} 条待变更，跳过 ${result.skipped.length} 条`);
  if (!result.executable) console.log(`⚠ 不可执行：${result.blockReason}`);
  for (const s of result.skipped.slice(0, 10)) console.log(`  - 跳过 ${s.productId}：${s.reason}`);
  const plan = runtime.repo.getPlan(result.planId);
  if (plan) {
    const summary = planSummary(runtime.repo, plan);
    for (const s of summary.sample) {
      console.log(`  ${s.offerId ?? s.productId}: ${s.diff.map((d) => `${d.field} ${d.before} → ${d.after}`).join('; ')}`);
    }
  }
  console.log(`\n下一步：approve --plan ${result.planId} → execute --plan ${result.planId} --mode dry_run`);
}

function runPlans(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  const plans = runtime.repo.listPlans(30, shopCode);
  if (plans.length === 0) {
    console.log('暂无计划');
    return;
  }
  for (const p of plans) {
    console.log(
      `#${String(p.id).padEnd(4)} ${p.kind.padEnd(10)} ${p.status.padEnd(16)} 条数 ${String(p.item_count).padStart(4)} 可执行 ${
        p.executable ? '是' : '否'
      }  ${p.note ?? ''}`,
    );
  }
}

function runPlanShow(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const id = Number(flag('plan') ?? 0);
  const plan = runtime.repo.getPlan(id);
  if (!plan) {
    console.error('计划不存在');
    return;
  }
  const summary = planSummary(runtime.repo, plan);
  console.log(JSON.stringify({ ...summary, sample: summary.sample.slice(0, 5) }, null, 2));
}

function runApprove(config: AppConfig, approve: boolean) {
  const runtime = createRuntime(config, { silent: true });
  const id = Number(flag('plan') ?? 0);
  const res = approve ? approvePlan(runtime.repo, id, 'cli') : rejectPlan(runtime.repo, id, 'cli');
  console.log(res.message);
}

async function runExecute(config: AppConfig) {
  const runtime = createRuntime(config);
  const planId = Number(flag('plan') ?? 0);
  const mode = (flag('mode') ?? 'dry_run') as ExecuteMode;
  const token = flag('token');
  const plan = runtime.repo.getPlan(planId);
  if (!plan) {
    console.error('计划不存在');
    return;
  }
  const outcome = await executePlan({
    repo: runtime.repo,
    client: runtime.clientFor(plan.shop_code),
    config,
    logger: runtime.logger,
    planId,
    mode,
    confirmToken: token,
    shouldStop: runtime.shouldStop,
    limit: Number(flag('limit') ?? 0) || undefined,
  });
  console.log(
    `\n执行结果：${outcome.status}｜尝试 ${outcome.attempted}｜成功 ${outcome.success}｜失败 ${outcome.failed}｜模拟 ${outcome.simulated}｜回读不一致 ${outcome.verificationFailed}`,
  );
  if (outcome.message) console.log(`说明：${outcome.message}`);
  for (const i of outcome.items.slice(0, 20)) {
    console.log(`  - ${i.offerId || i.productId}: ${i.status}${i.message ? ` (${i.message})` : ''}`);
  }
}

function runRecheck(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const planId = Number(flag('plan') ?? 0);
  const plan = runtime.repo.getPlan(planId);
  if (!plan) {
    console.error('计划不存在');
    return;
  }
  return recheckPlan({
    repo: runtime.repo,
    client: runtime.clientFor(plan.shop_code),
    logger: runtime.logger,
    planId,
  }).then((r) => {
    console.log(`回读复核：检查 ${r.checked} 条，一致 ${r.verified} 条，不一致 ${r.mismatched} 条`);
  });
}

function runReport(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  for (const code of shopArg(config)) {
    const report = buildReport(runtime.repo, code);
    runtime.repo.addReport(code, 'manual', new Date().toISOString().slice(0, 10), report);
    console.log(`\n${renderReportText(report)}`);
  }
}

async function runWarehouse(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config, { silent: true });
  for (const code of codes) {
    const list = runtime.repo.listWarehouses(code);
    console.log(`\n[${code}] 已同步的仓库号（来自 /v4/product/info/stocks 的 warehouse_ids）：`);
    if (list.length === 0) {
      console.log('  （暂无数据：先执行 probe 或 sync，库存接口会把 warehouse_id 落库）');
      continue;
    }
    for (const w of list) console.log(`  warehouse_id=${w.warehouse_id}  覆盖商品 ${w.products}  现有库存合计 ${w.present}`);
  }
}

async function runAttrsReport(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config);
  const limit = Number(flag('limit') ?? 50);
  const outPath = String(flag('out') ?? 'data/attr-choices.csv');
  const lines: string[] = [];
  let totalRows = 0;
  for (const code of codes) {
    const scope = resolveProductIds(runtime, code);
    if (scope.error) {
      console.error(scope.error);
      continue;
    }
    console.log(`\n[${code}] 检查 ${scope.ids.length} 个商品的必填属性…`);
    const report = await buildAttributeReport({
      repo: runtime.repo,
      client: runtime.clientFor(code),
      logger: runtime.logger,
      shopCode: code,
      productIds: scope.ids.slice(0, limit),
      search: flag('search') ? String(flag('search')) : undefined,
    });
    for (const s of report.skipped) console.log(`  跳过 ${s.productId}：${s.reason}`);
    totalRows += report.rows.length;
    if (lines.length === 0 && report.rows.length > 0) lines.push(headerLine());
    for (const r of report.rows) {
      console.log(
        `  缺 ${r.productId}(${r.offerId}) 特征 ${r.attributeId}(${r.attributeName})：${
          r.freeText ? '自由文本' : `${r.candidates.length} 个候选 → ${r.candidates.slice(0, 6).map((c) => c.value).join(' / ')}`
        }`,
      );
      lines.push(csvLine(r));
    }
  }
  if (totalRows === 0) {
    console.log('\n没有需要人工填写的必填属性。');
    return;
  }
  mkdirSync('data', { recursive: true });
  writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  console.log(`\n已导出 ${totalRows} 行 → ${outPath}`);
  console.log('填写 chosen_value 列（可填 value_id 或候选值原文），再执行：');
  console.log(`  node src/main.ts plan --shop b --kind attributes --from-csv ${outPath}`);
}

function headerLine(): string {
  return ['product_id', 'offer_id', 'product_name', 'attribute_id', 'attribute_name', 'candidates', 'chosen_value'].join(',');
}

function csvLine(r: {
  productId: string;
  offerId: string;
  productName: string;
  attributeId: number;
  attributeName: string;
  freeText: boolean;
  candidates: Array<{ valueId: number; value: string }>;
}): string {
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const cand = r.freeText ? '(自由文本，直接填值)' : r.candidates.map((c) => `${c.valueId}:${c.value}`).join(' | ');
  return [r.productId, r.offerId, r.productName, String(r.attributeId), r.attributeName, cand, ''].map(cell).join(',');
}

async function runCards(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config);
  const productIds = flag('product') ? [String(flag('product'))] : undefined;
  const limit = Number(flag('limit') ?? 50);
  for (const code of codes) {
    console.log(`\n[${code}] 同步整卡（上限 ${productIds ? productIds.length : limit} 个）…`);
    const res = await syncCards({
      client: runtime.clientFor(code),
      repo: runtime.repo,
      logger: runtime.logger,
      shopCode: code,
      productIds,
      limit,
      withDescriptions: has('desc'),
      shouldStop: runtime.shouldStop,
      onProgress: (p) => process.stdout.write(`\r  已抓取 ${p.fetched}/${p.total}  `),
    });
    process.stdout.write('\n');
    console.log(
      `结果：${res.status}｜卡片 ${res.fetched}｜失败 ${res.failed}｜描述 ${res.descriptions}${res.error ? `｜错误 ${res.error}` : ''}`,
    );
  }
}

async function runDict(config: AppConfig) {
  const codes = requireShopList(config);
  if (!codes) return;
  const runtime = createRuntime(config, { silent: true });
  const limit = Number(flag('limit') ?? 5);
  for (const code of codes) {
    const pairs =
      flag('category') && flag('type')
        ? [{ description_category_id: String(flag('category')), type_id: String(flag('type')), products: 0 }]
        : runtime.repo.listCategoryPairs(code, limit);
    if (pairs.length === 0) {
      console.log(`\n[${code}] 没有可用类目，请先 sync 商品`);
      continue;
    }
    console.log(`\n[${code}] 同步 ${pairs.length} 个类目的属性字典…`);
    for (const pair of pairs) {
      const res = await syncCategoryDictionary({
        client: runtime.clientFor(code),
        repo: runtime.repo,
        logger: runtime.logger,
        shopCode: code,
        descriptionCategoryId: pair.description_category_id,
        typeId: pair.type_id,
      });
      console.log(
        `  ${pair.description_category_id}/${pair.type_id}（${pair.products} 个商品）：属性 ${res.attributes}，必填 ${res.required}，字典值 ${res.values}`,
      );
    }
  }
}

function runAttrs(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  let cat = flag('category');
  let type = flag('type');
  if ((!cat || !type) && flag('product')) {
    const card = runtime.repo.getCard(shopCode, String(flag('product')));
    cat = cat ?? card?.description_category_id ?? undefined;
    type = type ?? card?.type_id ?? undefined;
  }
  if (!cat || !type) {
    console.error('需要 --category 与 --type（或用 --product 让系统从整卡里取类目）');
    return;
  }
  const attrs = runtime.repo.listCategoryAttributes(shopCode, cat, type);
  if (attrs.length === 0) {
    console.log(`类目 ${cat}/${type} 的属性字典尚未同步，先执行 dict 命令`);
    return;
  }
  console.log(`类目 ${cat}/${type}：${attrs.length} 个特征（必填 ${attrs.filter((a) => a.is_required).length}）\n`);
  const onlyAttr = flag('values');
  if (onlyAttr) {
    const rows = runtime.repo.listCategoryAttributeValues(shopCode, cat, type, Number(onlyAttr), flag('q'), 50);
    for (const r of rows) console.log(`  ${r.value_id}  ${r.value}`);
    if (rows.length === 0) console.log('  （本地未缓存该特征的字典值，可执行 dict 拉取）');
    return;
  }
  for (const a of attrs.slice(0, 60)) {
    const cached = runtime.repo.countCategoryAttributeValues(shopCode, cat, type, a.attribute_id);
    console.log(
      `  ${String(a.attribute_id).padEnd(7)} ${a.is_required ? '必填' : '可选'}  ${(a.name ?? '').slice(0, 40).padEnd(42)} 字典值 ${cached}`,
    );
  }
}

async function runUpload(config: AppConfig) {
  const file = flag('file');
  if (!file) {
    console.error('缺少 --file（要上传的本地图片路径）');
    return;
  }
  if (!config.imageHost.mode) {
    console.error(
      '未配置图床：请在 .env 设置 IMG_HOST_MODE=s3|http 及对应凭据（见 .env.example 的“图片上传”一节）',
    );
    return;
  }
  const res = await uploadImage(config.imageHost, String(file), flag('key'));
  console.log(`上传成功（${res.mode}，${Math.round(res.bytes / 1024)} KB）`);
  console.log(`公网地址：${res.url}`);
  console.log(`\n下一步：plan --kind pictures --product <id> --images "${res.url},<原有图片...>"`);
}


async function runImageGen(config: AppConfig) {
  const runtime = createRuntime(config);
  const shopCode = shopArg(config)[0] ?? '';
  const productId = flag('product');
  if (!productId) {
    console.error('缺少 --product');
    return;
  }
  const product = runtime.repo.getProduct(shopCode, String(productId));
  if (!product) {
    console.error(`本地库没有商品 ${productId}，请先 sync`);
    return;
  }
  const card = runtime.repo.getCard(shopCode, String(productId));
  const reference = card?.primary_image || product.primary_image || undefined;
  console.log(`商品 ${productId}｜参考图 ${reference ? '有（保留实物外观）' : '无（纯文生图，风险更高）'}`);
  const res = await generateProductImage(config.ai, config.imageDir, {
    product,
    referenceImage: reference,
    extra: flag('extra'),
    size: flag('size'),
  });
  console.log(`已生成：${res.filePath}（${Math.round(res.bytes / 1024)} KB，模型 ${res.model}）`);
  console.log(`\n⚠ ${res.notice}`);
  runtime.repo.addSuggestion({
    shopCode,
    productId: String(productId),
    kind: 'image',
    provider: 'ark',
    model: res.model,
    source: 'ai',
    payload: { file: res.filePath, prompt: res.prompt, referenceImage: res.referenceImage ?? null },
    risks: [{ severity: 'medium', message: res.notice }],
  });
}

function runScheduleAdd(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const shopCode = shopArg(config)[0] ?? '';
  const id = runtime.repo.upsertSchedule({
    name: flag('name') ?? `${flag('type') ?? 'sync'}-${shopCode}`,
    jobType: flag('type') ?? 'sync',
    shopCode,
    params: {},
    intervalMinutes: Number(flag('interval') ?? 360),
    enabled: true,
  });
  console.log(`定时任务 #${id} 已创建`);
}

function runScheduleList(config: AppConfig) {
  const runtime = createRuntime(config, { silent: true });
  const list = runtime.repo.listSchedules();
  if (list.length === 0) {
    console.log('暂无定时任务');
    return;
  }
  for (const s of list) {
    console.log(
      `#${s.id} ${s.name}｜${s.job_type}｜店铺 ${s.shop_code}｜每 ${s.interval_minutes} 分钟｜${s.enabled ? '启用' : '停用'}｜下次 ${s.next_run_at ?? '-'}`,
    );
  }
}

function runStop(config: AppConfig, stop: boolean) {
  const runtime = createRuntime(config, { silent: true });
  if (stop) {
    runtime.requestStop('CLI 手动触发');
    console.log('已开启紧急停止（任务队列/定时任务将不再执行）');
  } else {
    runtime.clearStop();
    console.log('已解除紧急停止');
  }
}

async function runServe(config: AppConfig) {
  const runtime = createRuntime(config);
  const queue = new JobQueue(runtime);
  registerHandlers(queue);
  const scheduler = new Scheduler(runtime, queue);
  queue.start();
  scheduler.start();
  const server = startServer({ runtime, queue, scheduler });
  console.log(`\n控制台：http://${config.webHost}:${config.webPort}${config.webToken ? `?token=${config.webToken}` : ''}\n`);
  const shutdown = () => {
    console.log('\n正在关闭…');
    queue.stop();
    scheduler.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('命令执行失败：', err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
