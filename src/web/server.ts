/** 轻量 HTTP 服务：JSON API + 静态前端（零第三方依赖）。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { extname, join, resolve, basename } from 'node:path';
import type { Runtime } from '../core/runtime.ts';
import type { JobQueue } from '../jobs/queue.ts';
import type { Scheduler } from '../jobs/scheduler.ts';
import { approvePlan, createPlan, planSummary, rejectPlan, type PlanKind } from '../batch/plan.ts';
import { executePlan, recheckPlan, type ExecuteMode } from '../batch/execute.ts';
import { buildAttributeReport, toCsv } from '../attributes/report.ts';
import { uploadImage } from '../images/host.ts';
import { toProductFilter } from '../batch/query.ts';
import { publicShop } from '../config/env.ts';
import { probeShop } from '../jobs/probe.ts';
import { buildReport, renderReportText } from '../jobs/report.ts';
import { listEndpoints } from '../api/endpoints.ts';
import { safeJsonParse } from '../core/util.ts';

const PUBLIC_DIR = resolve(process.cwd(), 'src/web/public');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

export function startServer(args: {
  runtime: Runtime;
  queue: JobQueue;
  scheduler: Scheduler;
}): Server {
  const { runtime, queue, scheduler } = args;
  const { config } = runtime;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        if (!checkAuth(req, url, config.webToken)) {
          return sendJson(res, 401, { error: 'unauthorized', hint: '请携带 X-Web-Token 或 ?token=' });
        }
        await handleApi({ runtime, queue, scheduler, req, res, url });
        return;
      }
      serveStatic(res, url.pathname);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runtime.logger.error('web', `请求处理失败：${message}`);
      sendJson(res, 500, { error: message });
    }
  });

  server.listen(config.webPort, config.webHost, () => {
    runtime.logger.info('web', `界面已启动：http://${config.webHost}:${config.webPort}`);
  });
  return server;
}

function checkAuth(req: IncomingMessage, url: URL, token: string): boolean {
  if (!token) return true;
  const header = req.headers['x-web-token'];
  const query = url.searchParams.get('token');
  return header === token || query === token;
}

async function handleApi(ctx: {
  runtime: Runtime;
  queue: JobQueue;
  scheduler: Scheduler;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}) {
  const { runtime, queue, scheduler, req, res, url } = ctx;
  const { repo, config } = runtime;
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method ?? 'GET';
  const q = (k: string) => url.searchParams.get(k) ?? undefined;

  /* ------------------------------- 基础 ------------------------------- */
  if (path === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      node: process.version,
      shops: config.shops.map(publicShop),
      ai: { provider: config.ai.provider, model: config.ai.model || '(未配置)' },
      safety: config.safety,
      killSwitch: runtime.shouldStop(),
      runningJobs: queue.runningJobs,
      warnings: config.warnings,
    });
  }

  if (path === '/api/endpoints' && method === 'GET') {
    return sendJson(res, 200, { endpoints: listEndpoints() });
  }

  if (path === '/api/shops' && method === 'GET') {
    const shops = config.shops.map((s) => {
      const probes = repo.latestProbes(s.code);
      return {
        ...publicShop(s),
        productCount: repo.countProducts(s.code),
        syncState: repo.getSyncState(s.code, 'products') ?? null,
        probes,
      };
    });
    return sendJson(res, 200, { shops });
  }

  /* ------------------------------- 探测 ------------------------------- */
  const probeMatch = path.match(/^\/api\/shops\/([^/]+)\/probe$/);
  if (probeMatch && method === 'POST') {
    const shopCode = decodeURIComponent(probeMatch[1] ?? '');
    const shop = config.shops.find((s) => s.code.toLowerCase() === shopCode.toLowerCase());
    if (!shop) return sendJson(res, 404, { error: `店铺 ${shopCode} 不存在` });
    if (!shop.configured) {
      return sendJson(res, 400, {
        error: `店铺 ${shopCode} 未配置凭据`,
        hint: '请在 .env 中填写 LOTMI_SHOP_*_CLIENT_ID / API_KEY',
      });
    }
    const summary = await probeShop({
      client: runtime.clientFor(shop.code),
      repo,
      logger: runtime.logger,
      shopCode: shop.code,
    });
    return sendJson(res, 200, summary);
  }

  /* ------------------------------- 商品 ------------------------------- */
  if (path === '/api/products' && method === 'GET') {
    const shopCode = requireShop(config, q('shop'), res);
    if (!shopCode) return;
    const filter = toProductFilter(
      Object.fromEntries(url.searchParams.entries()) as Record<string, string | undefined>,
      shopCode,
    );
    const { rows, total } = repo.searchProducts(filter);
    return sendJson(res, 200, {
      total,
      limit: filter.limit,
      offset: filter.offset,
      items: rows.map((r) => ({
        productId: r.product_id,
        offerId: r.offer_id,
        name: r.name,
        price: r.price,
        currency: r.currency,
        stockPresent: r.stock_present,
        status: r.status,
        categoryId: r.category_id,
        imageCount: r.image_count,
        primaryImage: r.primary_image,
        lastSyncedAt: r.last_synced_at,
      })),
    });
  }

  const productMatch = path.match(/^\/api\/products\/([^/]+)$/);
  if (productMatch && method === 'GET') {
    const shopCode = requireShop(config, q('shop'), res);
    if (!shopCode) return;
    const productId = decodeURIComponent(productMatch[1] ?? '');
    const row = repo.getProduct(shopCode, productId);
    if (!row) return sendJson(res, 404, { error: '本地库中没有该商品，请先同步' });
    return sendJson(res, 200, {
      product: {
        ...row,
        images: safeJsonParse(row.images_json, []),
        raw: safeJsonParse(row.raw_json, null),
      },
      issues: repo.listIssues(shopCode, productId),
      suggestions: repo.listSuggestions(shopCode, productId).map((s) => ({
        id: s.id,
        kind: s.kind,
        provider: s.provider,
        source: s.source,
        status: s.status,
        createdAt: s.created_at,
        payload: safeJsonParse(s.payload_json, {}),
        risks: safeJsonParse(s.risk_json, []),
      })),
    });
  }

  /* ------------------------------- AI ------------------------------- */
  if (path === '/api/ai' && method === 'POST') {
    const body = await readJson(req);
    const shopCode = requireShop(config, String(body.shop ?? ''), res);
    if (!shopCode) return;
    const kinds = Array.isArray(body.kinds) ? body.kinds : ['title', 'description'];
    const { id, deduped } = queue.enqueue({
      type: 'ai',
      shopCode,
      params: {
        productIds: body.productIds,
        limit: Number(body.limit ?? 5),
        kinds,
      },
      requestedBy: 'web',
    });
    return sendJson(res, 200, { jobId: id, deduped });
  }

  /* ------------------------------- 任务 ------------------------------- */
  if (path === '/api/jobs' && method === 'GET') {
    const jobs = repo.listJobs(Number(q('limit') ?? 30), q('shop'));
    return sendJson(res, 200, {
      jobs: jobs.map((j) => ({
        ...j,
        params: safeJsonParse(j.params_json, {}),
        progress: safeJsonParse(j.progress_json, {}),
      })),
    });
  }

  if (path === '/api/jobs' && method === 'POST') {
    const body = await readJson(req);
    const type = String(body.type ?? '');
    const allowed = ['probe', 'sync', 'diagnose', 'ai', 'monitor'];
    if (!allowed.includes(type)) {
      return sendJson(res, 400, { error: `不支持的任务类型 ${type}` });
    }
    const shopCode = requireShop(config, String(body.shop ?? ''), res);
    if (!shopCode) return;
    const { id, deduped } = queue.enqueue({
      type,
      shopCode,
      params: (body.params as Record<string, unknown>) ?? {},
      requestedBy: 'web',
    });
    return sendJson(res, 200, { jobId: id, deduped });
  }

  /* ------------------------------- 计划 ------------------------------- */
  if (path === '/api/plans' && method === 'GET') {
    const plans = repo.listPlans(Number(q('limit') ?? 30), q('shop'));
    return sendJson(res, 200, { plans: plans.map((p) => planSummary(repo, p)) });
  }

  if (path === '/api/plans' && method === 'POST') {
    const body = await readJson(req);
    const shopCode = requireShop(config, String(body.shop ?? ''), res);
    if (!shopCode) return;
    const kind = String(body.kind ?? '') as PlanKind;
    if (!['price', 'stock', 'attributes', 'content', 'archive', 'unarchive'].includes(kind)) {
      return sendJson(res, 400, { error: `不支持的变更类型 ${kind}` });
    }
    let productIds: string[] = Array.isArray(body.productIds) ? body.productIds.map(String) : [];
    if (productIds.length === 0) {
      const filter = toProductFilter(
        Object.fromEntries(url.searchParams.entries()) as Record<string, string | undefined>,
        shopCode,
      );
      const { rows } = repo.searchProducts({ ...filter, limit: Number(body.limit ?? 5) });
      productIds = rows.map((r) => r.product_id);
    }
    if (productIds.length === 0) return sendJson(res, 400, { error: '没有匹配到商品' });

    const result = createPlan(repo, config, {
      shopCode,
      kind,
      productIds,
      price: body.price as { price?: string; percent?: number } | undefined,
      stock: body.stock as { stock: number; warehouseId: number } | undefined,
      content: body.content as { field: 'title' | 'description'; values: Record<string, string> } | undefined,
      attributes: body.attributes as Array<{ productId: string; attributes: unknown[] }> | undefined,
      note: body.note ? String(body.note) : undefined,
      createdBy: 'web',
    });
    return sendJson(res, 200, result);
  }

  const planMatch = path.match(/^\/api\/plans\/(\d+)(?:\/(approve|reject|execute|recheck))?$/);
  if (planMatch) {
    const planId = Number(planMatch[1]);
    const action = planMatch[2];
    if (!action && method === 'GET') {
      const plan = repo.getPlan(planId);
      if (!plan) return sendJson(res, 404, { error: '计划不存在' });
      return sendJson(res, 200, {
        plan: planSummary(repo, plan),
        items: repo.listPlanItems(planId).map((i) => ({
          ...i,
          before: safeJsonParse(i.before_json, {}),
          after: safeJsonParse(i.after_json, {}),
          result: safeJsonParse(i.result_json, null),
        })),
      });
    }
    if (action === 'approve' && method === 'POST') {
      return sendJson(res, 200, approvePlan(repo, planId, 'web-user'));
    }
    if (action === 'reject' && method === 'POST') {
      return sendJson(res, 200, rejectPlan(repo, planId, 'web-user'));
    }
    if (action === 'recheck' && method === 'POST') {
      const plan = repo.getPlan(planId);
      if (!plan) return sendJson(res, 404, { error: '计划不存在' });
      const result = await recheckPlan({
        repo,
        client: runtime.clientFor(plan.shop_code),
        logger: runtime.logger,
        planId,
      });
      return sendJson(res, 200, result);
    }
    if (action === 'execute' && method === 'POST') {
      const body = await readJson(req);
      const plan = repo.getPlan(planId);
      if (!plan) return sendJson(res, 404, { error: '计划不存在' });
      const mode = String(body.mode ?? 'dry_run') as ExecuteMode;
      const outcome = await executePlan({
        repo,
        client: runtime.clientFor(plan.shop_code),
        config,
        logger: runtime.logger,
        planId,
        mode,
        confirmToken: body.confirmToken ? String(body.confirmToken) : undefined,
        shouldStop: runtime.shouldStop,
      });
      return sendJson(res, 200, outcome);
    }
  }

  /* ------------------------------ 属性缺口清单 ------------------------------ */
  if (path === '/api/attrs-report' && method === 'POST') {
    const body = await readJson(req);
    const shopCode = requireShop(config, String(body.shop ?? ''), res);
    if (!shopCode) return;
    const limit = Math.min(Math.max(Number(body.limit ?? 50) || 50, 1), 500);
    const filter = toProductFilter({} as Record<string, string | undefined>, shopCode);
    const { rows: products } = repo.searchProducts({ ...filter, limit });
    const report = await buildAttributeReport({
      repo,
      client: runtime.clientFor(shopCode),
      logger: runtime.logger,
      shopCode,
      productIds: products.map((p) => p.product_id),
      search: body.search ? String(body.search) : undefined,
    });
    if (report.rows.length === 0) {
      return sendJson(res, 200, { count: 0, csv: '', file: '', rows: [], scanned: products.length });
    }
    const csv = toCsv(report.rows);
    mkdirSync('data', { recursive: true });
    const file = join('data', `attr-choices-${shopCode}.csv`);
    writeFileSync(file, csv, 'utf8');
    return sendJson(res, 200, {
      count: report.rows.length,
      scanned: products.length,
      csv,
      file,
      rows: report.rows.slice(0, 200).map((r) => ({
        productId: r.productId,
        offerId: r.offerId,
        productName: r.productName,
        attributeId: r.attributeId,
        attributeName: r.attributeName,
        candidateCount: r.candidates.length,
        candidates: r.candidates.slice(0, 8).map((c) => `${c.valueId}:${c.value}`),
      })),
    });
  }

  /* -------------------------------- 图片上传 -------------------------------- */
  if (path === '/api/upload' && method === 'POST') {
    const body = await readJson(req);
    const root = resolve('.');
    let target = '';
    let tempFile = '';
    if (body.file) {
      target = resolve(String(body.file));
      if (!target.startsWith(root)) {
        return sendJson(res, 400, { error: '只允许上传项目目录内的文件（data/generated 等）' });
      }
      if (!existsSync(target)) return sendJson(res, 404, { error: `文件不存在：${body.file}` });
    } else if (body.data && body.name) {
      // 浏览器直传：base64 → 临时文件 → 上传 → 保留在 data/uploads
      const safeName = basename(String(body.name)).replace(/[^\w.\-]+/g, '_');
      mkdirSync(join('data', 'uploads'), { recursive: true });
      tempFile = join('data', 'uploads', `${Date.now()}-${safeName}`);
      writeFileSync(tempFile, Buffer.from(String(body.data), 'base64'));
      target = resolve(tempFile);
    } else {
      return sendJson(res, 400, { error: '需要 file（本地路径）或 name + data（base64）' });
    }
    try {
      const out = await uploadImage(config.imageHost, target);
      return sendJson(res, 200, { url: out.url, bytes: out.bytes, file: tempFile || target });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /* ------------------------------- 定时任务 ------------------------------- */
  if (path === '/api/schedules' && method === 'GET') {
    return sendJson(res, 200, {
      schedules: repo.listSchedules().map((s) => ({ ...s, params: safeJsonParse(s.params_json, {}) })),
    });
  }

  if (path === '/api/schedules' && method === 'POST') {
    const body = await readJson(req);
    const id = repo.upsertSchedule({
      id: body.id ? Number(body.id) : undefined,
      name: String(body.name ?? '未命名任务'),
      jobType: String(body.jobType ?? 'sync'),
      shopCode: String(body.shop ?? ''),
      params: body.params ?? {},
      intervalMinutes: Math.max(5, Number(body.intervalMinutes ?? 60)),
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
    });
    return sendJson(res, 200, { id });
  }

  const scheduleMatch = path.match(/^\/api\/schedules\/(\d+)$/);
  if (scheduleMatch && method === 'DELETE') {
    repo.deleteSchedule(Number(scheduleMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  if (path === '/api/scheduler/tick' && method === 'POST') {
    scheduler.tick();
    return sendJson(res, 200, { ok: true });
  }

  /* ------------------------------- 报告 / 日志 ------------------------------- */
  if (path === '/api/reports' && method === 'GET') {
    const shopCode = requireShop(config, q('shop'), res);
    if (!shopCode) return;
    if (q('refresh') === '1') {
      const report = buildReport(repo, shopCode);
      repo.addReport(shopCode, 'daily', new Date().toISOString().slice(0, 10), report);
      return sendJson(res, 200, { report, text: renderReportText(report) });
    }
    const reports = repo.listReports(shopCode, Number(q('limit') ?? 10));
    return sendJson(res, 200, {
      reports: reports.map((r) => ({
        id: r.id,
        kind: r.kind,
        period: r.period,
        createdAt: r.created_at,
        payload: safeJsonParse(r.payload_json, {}),
      })),
    });
  }

  if (path === '/api/logs' && method === 'GET') {
    return sendJson(res, 200, {
      logs: repo.listLogs({
        shopCode: q('shop'),
        jobId: q('jobId'),
        level: q('level'),
        limit: Number(q('limit') ?? 100),
      }),
    });
  }

  /* ------------------------------- 紧急停止 ------------------------------- */
  if (path === '/api/system/stop' && method === 'POST') {
    runtime.requestStop('web 界面触发紧急停止');
    return sendJson(res, 200, { ok: true, killSwitch: true });
  }
  if (path === '/api/system/resume' && method === 'POST') {
    runtime.clearStop();
    return sendJson(res, 200, { ok: true, killSwitch: false });
  }

  return sendJson(res, 404, { error: `未知接口 ${method} ${path}` });
}

function requireShop(config: { shops: Array<{ code: string }> }, code: string | undefined, res: ServerResponse): string | null {
  const found = config.shops.find((s) => s.code.toLowerCase() === String(code).toLowerCase());
  if (!found) {
    sendJson(res, 400, { error: `店铺参数无效：${code || '(空)'}` });
    return null;
  }
  return found.code;
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(res: ServerResponse, pathname: string) {
  const clean = pathname === '/' ? '/index.html' : pathname;
  if (!/^\/[a-zA-Z0-9._-]+$/.test(clean)) {
    res.writeHead(400).end('bad path');
    return;
  }
  const file = join(PUBLIC_DIR, clean);
  if (!existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  const ext = extname(file);
  res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 2 * 1024 * 1024) throw new Error('请求体过大（>2MB）');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}
