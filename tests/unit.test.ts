import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDotEnv, maskSecret, loadConfig } from '../src/config/env.ts';
import { diagnoseProduct, normalizeName, buildDuplicateIndex } from '../src/diagnose/rules.ts';
import { guardSuggestion, buildFacts } from '../src/ai/optimize.ts';
import { createPlan, renderDiff, approvePlan } from '../src/batch/plan.ts';
import { openDb } from '../src/db/db.ts';
import { Repo } from '../src/db/repo.ts';
import { RateLimiter } from '../src/api/rateLimiter.ts';
import { testConfig, productRow } from './helpers.ts';

test('.env 解析：注释 / 引号 / export 前缀', () => {
  const parsed = parseDotEnv(`
# 注释
LOTMI_SHOP_A_CLIENT_ID=123456
export LOTMI_SHOP_A_API_KEY="super-secret-key"
LOTMI_SHOP_A_NAME='店铺 A'
EMPTY=
`);
  assert.equal(parsed.LOTMI_SHOP_A_CLIENT_ID, '123456');
  assert.equal(parsed.LOTMI_SHOP_A_API_KEY, 'super-secret-key');
  assert.equal(parsed.LOTMI_SHOP_A_NAME, '店铺 A');
  assert.equal(parsed.EMPTY, '');
});

test('凭据脱敏：只保留末 4 位', () => {
  assert.equal(maskSecret('1234567890'), '******7890');
  assert.equal(maskSecret('abc'), '****');
  assert.equal(maskSecret(''), '');
});

test('配置加载：缺凭据的店铺被标记为未配置且不可运行', () => {
  const old = { ...process.env };
  process.env.LOTMI_SHOPS = 'a,b';
  process.env.LOTMI_SHOP_A_CLIENT_ID = '111';
  process.env.LOTMI_SHOP_A_API_KEY = '222';
  delete process.env.LOTMI_SHOP_B_CLIENT_ID;
  delete process.env.LOTMI_SHOP_B_API_KEY;
  const cfg = loadConfig();
  const a = cfg.shops.find((s) => s.code === 'a');
  const b = cfg.shops.find((s) => s.code === 'b');
  assert.equal(a?.configured, true);
  assert.equal(a?.writeEnabled, false);
  assert.equal(b?.configured, false);
  assert.equal(b?.enabled, false);
  assert.ok(cfg.warnings.some((w) => w.includes('店铺 b')));
  process.env = old;
});

test('诊断：空标题 / 零价格 / 无图片 / 划线价异常 / 重复标题', () => {
  const bad = productRow({ name: '', price: '0', image_count: 0, old_price: '0' });
  const codes = diagnoseProduct(bad).map((i) => i.code);
  assert.ok(codes.includes('title_missing'));
  assert.ok(codes.includes('price_zero'));
  assert.ok(codes.includes('images_missing'));

  const a = productRow({ product_id: '1', name: 'Стул  складной' });
  const b = productRow({ product_id: '2', name: 'стул складной' });
  assert.equal(normalizeName(a.name ?? ''), normalizeName(b.name ?? ''));
  const idx = buildDuplicateIndex([a, b]);
  const issues = diagnoseProduct(a, idx);
  assert.ok(issues.some((i) => i.code === 'duplicate_title'));
});

test('AI 护栏：事实中不存在的材质 / 数字被判为高风险', () => {
  const facts = buildFacts(productRow());
  const fabricated = guardSuggestion(facts, {
    kind: 'title',
    title: 'Складной стул 100% хлопок 55 см для кемпинга',
  });
  assert.ok(fabricated.some((r) => r.code === 'claim_not_in_source' && r.severity === 'high'));
  assert.ok(fabricated.some((r) => r.code === 'number_not_in_source'));

  const safe = guardSuggestion(facts, {
    kind: 'title',
    title: 'Складной стул алюминиевый для кемпинга и дачи',
  });
  assert.equal(safe.filter((r) => r.severity === 'high').length, 0);
});

test('变更对比：只展示真正变化的字段', () => {
  const diff = renderDiff({ price: '1000', currency: 'RUB' }, { price: '900', currency: 'RUB' });
  assert.equal(diff.length, 1);
  assert.equal(diff[0].field, 'price');
  assert.equal(diff[0].before, '1000');
  assert.equal(diff[0].after, '900');
});

test('计划闸门：整卡导入与属性更新默认不可执行；缺仓库的库存计划被跳过', () => {
  const cfg = testConfig();
  const repo = new Repo(openDb(':memory:'));
  repo.upsertProduct({
    shopCode: 'a',
    productId: '101',
    offerId: 'A-1',
    name: 'Складной стул',
    price: '1000',
    currency: 'RUB',
    stockPresent: 5,
    imageCount: 3,
    descriptionCategoryId: '17000000',
    typeId: '90001',
  });

  const content = createPlan(repo, cfg, {
    shopCode: 'a',
    kind: 'content',
    productIds: ['101'],
    content: { field: 'title', values: { '101': 'Новое название' } },
  });
  assert.equal(content.executable, false);
  assert.match(content.blockReason ?? '', /整卡导入/);

  const attrs = createPlan(repo, cfg, {
    shopCode: 'a',
    kind: 'attributes',
    productIds: ['101'],
    attributes: [{ productId: '101', attributes: [{ id: 1, values: [{ value: 'x' }] }] }],
  });
  assert.equal(attrs.executable, false);

  const stock = createPlan(repo, cfg, {
    shopCode: 'a',
    kind: 'stock',
    productIds: ['101'],
    stock: { stock: 10, warehouseId: 0 },
  });
  assert.equal(stock.itemCount, 0);
  assert.ok(stock.skipped.some((s) => s.reason.includes('warehouse_id')));
});

test('计划审核：未通过校验的计划不能被批准', () => {
  const cfg = testConfig();
  const repo = new Repo(openDb(':memory:'));
  repo.upsertProduct({ shopCode: 'a', productId: '101', offerId: 'A-1', name: 'X', price: '10' });
  const plan = createPlan(repo, cfg, {
    shopCode: 'a',
    kind: 'content',
    productIds: ['101'],
    content: { field: 'title', values: { '101': 'Y' } },
  });
  const res = approvePlan(repo, plan.planId, 'tester');
  assert.equal(res.ok, false);
});

test('网关默认值：官方文档标注为 api-seller.lotmi.cn；旧域名会给出迁移告警', () => {
  const old = { ...process.env };
  process.env.LOTMI_SHOPS = 'a';
  process.env.LOTMI_SHOP_A_CLIENT_ID = '111';
  process.env.LOTMI_SHOP_A_API_KEY = '222';
  delete process.env.LOTMI_SHOP_A_BASE_URL;
  const cfg = loadConfig();
  assert.equal(cfg.shops[0]?.baseUrl, 'https://api-seller.lotmi.cn');

  process.env.LOTMI_SHOP_A_BASE_URL = 'https://api-seller.ozon.ru';
  const legacy = loadConfig();
  assert.ok(legacy.warnings.some((w) => w.includes('旧网关')));
  process.env = old;
});

test('限流器：按 rps 串行间隔放行', async () => {
  const limiter = new RateLimiter(20); // 50ms
  const t0 = Date.now();
  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 90, `期望 >=90ms，实际 ${elapsed}ms`);
});
