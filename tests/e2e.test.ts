import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockGateway } from './mock-gateway.ts';
import { testConfig, testShop } from './helpers.ts';
import { createRuntime } from '../src/core/runtime.ts';
import { probeShop } from '../src/jobs/probe.ts';
import { syncProducts } from '../src/sync/sync.ts';
import { createPlan, approvePlan } from '../src/batch/plan.ts';
import { executePlan } from '../src/batch/execute.ts';
import { openDb } from '../src/db/db.ts';
import { Repo } from '../src/db/repo.ts';
import { optimizeProduct, persistResults } from '../src/ai/optimize.ts';
import { listProducts } from '../src/api/products.ts';
import { syncCards, syncCategoryDictionary } from '../src/sync/cards.ts';
import { buildContentItems } from '../src/content/build.ts';
import { buildAttributeChanges } from '../src/attributes/fill.ts';
import { uploadImage } from '../src/images/host.ts';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('端到端（Mock 网关）：探测 → 同步 → 体检 → AI → 计划 → 执行 → 回读', async () => {
  const gw = await startMockGateway();
  try {
    const config = testConfig({
      shops: [
        testShop({ baseUrl: gw.url, writeEnabled: true }),
        testShop({ code: 'b', name: '测试店铺B', clientId: 'denied', baseUrl: gw.url, writeEnabled: false }),
      ],
      rateLimitRps: 200,
    });
    const runtime = createRuntime(config, { silent: true });
    const repo = runtime.repo;
    const client = runtime.clientFor('a');

    /* 1) 探测：所有读接口应通过 */
    const probe = await probeShop({ client, repo, logger: runtime.logger, shopCode: 'a' });
    assert.equal(probe.readFail, 0, `读接口失败：${JSON.stringify(probe.rows.filter((r) => !r.ok))}`);
    assert.equal(probe.totalProducts, 3);

    /* 2) 同步：3 个商品入库，游标推进 */
    const sync = await syncProducts({
      client,
      repo,
      logger: runtime.logger,
      shopCode: 'a',
      maxProducts: 10,
    });
    assert.equal(sync.status, 'done');
    assert.equal(sync.scanned, 3);
    assert.equal(sync.created, 3);
    assert.equal(repo.countProducts('a'), 3);

    const p101 = repo.getProduct('a', '101');
    assert.equal(p101?.price, '1000');
    assert.equal(p101?.stock_present, 5);
    assert.equal(p101?.image_count, 3);
    assert.equal(p101?.description_category_id, '17000000');

    /* 3) 体检：空标题 + 零价格 + 重复标题 */
    const issues102 = repo.listIssues('a', '102').map((i) => i.code);
    assert.ok(issues102.includes('title_missing'));
    assert.ok(issues102.includes('price_zero'));
    const issues101 = repo.listIssues('a', '101').map((i) => i.code);
    assert.ok(issues101.includes('duplicate_title'), `101 问题：${issues101.join(',')}`);

    /* 4) AI（离线模板）：只做空白规范化，且被标记为非 AI 来源 */
    const results = await optimizeProduct({
      provider: runtime.ai,
      aiConfig: config.ai,
      product: p101!,
      kinds: ['title'],
      logger: runtime.logger,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].source, 'offline-template');
    assert.equal(results[0].suggestion.title, 'Складной стул алюминиевый для кемпинга');
    assert.ok(results[0].risks.some((r) => r.code === 'source_offline'));
    const ids = persistResults(repo, 'a', '101', results);
    assert.ok(ids[0] > 0);

    /* 5) 计划：降价 10%（101: 1000→900，103: 2000→1800） */
    const plan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'price',
      productIds: ['101', '103'],
      price: { percent: -10 },
      createdBy: 'test',
    });
    assert.equal(plan.executable, true);
    assert.equal(plan.itemCount, 2);

    /* 5.1) dry_run：不产生任何写请求 */
    const dry = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: plan.planId,
      mode: 'dry_run',
    });
    assert.equal(dry.status, 'completed');
    assert.equal(dry.simulated, 2);
    assert.equal(gw.state.priceUpdates.length, 0, 'dry_run 不应触发真实写请求');

    /* 5.2) 未审核不能执行 test */
    const notApproved = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: plan.planId,
      mode: 'test',
    });
    assert.equal(notApproved.status, 'refused');

    /* 5.3) 审核后 test：真实提交并回读校验 */
    const approved = approvePlan(repo, plan.planId, 'tester');
    assert.equal(approved.ok, true);
    const testRun = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: plan.planId,
      mode: 'test',
    });
    assert.equal(testRun.status, 'completed', JSON.stringify(testRun.items));
    assert.equal(testRun.success, 2);
    assert.equal(testRun.verificationFailed, 0);
    assert.deepEqual(
      gw.state.priceUpdates.map((u) => `${u.offer_id}:${u.price}`).sort(),
      ['A-1:900', 'A-3:1800'],
    );
    assert.equal(repo.getProduct('a', '101')?.price, '900');

    /* 5.4) live 缺少确认令牌必须拒绝（用新计划验证，避免被“已执行”状态挡在前面） */
    const livePlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'price',
      productIds: ['101'],
      price: { price: '850' },
      createdBy: 'test',
    });
    approvePlan(repo, livePlan.planId, 'tester');
    const refused = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: livePlan.planId,
      mode: 'live',
    });
    assert.equal(refused.status, 'refused');
    assert.match(refused.message ?? '', /LIVE-/);
    assert.equal(gw.state.products.find((p) => p.id === '101')?.price, '900', '缺少令牌时不得写入');

    /* 6) 归档计划（下架）+ 回读校验 */
    const archivePlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'archive',
      productIds: ['103'],
      createdBy: 'test',
    });
    assert.equal(archivePlan.itemCount, 1);
    approvePlan(repo, archivePlan.planId, 'tester');
    const archiveRun = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: archivePlan.planId,
      mode: 'test',
    });
    assert.equal(archiveRun.status, 'completed');
    assert.equal(gw.state.archiveCalls.length, 1);
    assert.equal(gw.state.products.find((p) => p.id === '103')?.archived, true);

    /* 7) 紧急停止：同步立即中断且游标保留 */
    runtime.requestStop('测试紧急停止');
    const stopped = await syncProducts({
      client,
      repo,
      logger: runtime.logger,
      shopCode: 'a',
      maxProducts: 100,
      shouldStop: runtime.shouldStop,
    });
    assert.equal(stopped.status, 'stopped');
    runtime.clearStop();

    /* 8) 403 权限错误被正确归类（不被当成成功） */
    const deniedClient = runtime.clientFor('b');
    await assert.rejects(
      () => listProducts(deniedClient, { limit: 1 }),
      (err: unknown) => {
        const e = err as { kind?: string; status?: number };
        assert.equal(e.status, 403);
        assert.equal(e.kind, 'permission');
        return true;
      },
    );

    /* 9) 过期写接口闸门：未开启 allowAdvancedImport 时 content 计划不可执行 */
    const contentPlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'content',
      productIds: ['101'],
      content: { field: 'title', values: { '101': 'Складной стул алюминиевый' } },
    });
    assert.equal(contentPlan.executable, false);
    assert.match(contentPlan.blockReason ?? '', /整卡导入/);
  } finally {
    await gw.close();
  }
});

test('端到端（Mock 网关）：整卡同步 → 标题改写 → 属性补齐 → 图片覆盖', async () => {
  const gw = await startMockGateway();
  try {
    const config = testConfig({
      shops: [testShop({ baseUrl: gw.url, writeEnabled: true })],
      rateLimitRps: 200,
      safety: {
        maxLiveItems: 50,
        maxTestItems: 5,
        batchSize: 10,
        allowUnverifiedWrite: true,
        allowAdvancedImport: true,
      },
    });
    const runtime = createRuntime(config, { silent: true });
    const repo = runtime.repo;
    const client = runtime.clientFor('a');

    await syncProducts({ client, repo, logger: runtime.logger, shopCode: 'a', maxProducts: 10 });

    /* 1) 整卡同步：属性 / 图片 / 类目基线入库 */
    const cards = await syncCards({
      client,
      repo,
      logger: runtime.logger,
      shopCode: 'a',
      productIds: ['101'],
    });
    assert.equal(cards.fetched, 1);
    const card = repo.getCard('a', '101');
    assert.ok(card, '整卡应落库');
    assert.equal(card?.images.length, 3);
    assert.ok((card?.attributes.length ?? 0) > 0);

    /* 2) 类目字典同步：必填项与字典值来自平台 */
    const dict = await syncCategoryDictionary({
      client,
      repo,
      logger: runtime.logger,
      shopCode: 'a',
      descriptionCategoryId: '17000000',
      typeId: '90001',
    });
    assert.equal(dict.attributes, 3);
    assert.equal(dict.required, 2);
    assert.ok(dict.values > 0);

    /* 3) 标题改写（整卡导入）：只替换 name，其余字段原样回传 */
    const newTitle = 'Складной стул алюминиевый для кемпинга, 120 кг';
    const built = await buildContentItems({
      repo,
      client,
      logger: runtime.logger,
      shopCode: 'a',
      productIds: ['101'],
      field: 'title',
      values: { '101': newTitle },
    });
    const item = built.items['101'];
    assert.ok(item, '应构建出整卡导入 item');
    assert.equal(item?.name, newTitle);
    assert.equal((item?.attributes as unknown[]).length, (card?.attributes.length ?? 0), '属性必须原样回传');
    assert.equal((item?.images as unknown[]).length, 3, '图片必须原样回传');
    assert.equal(item?.description, 'Легкий складной стул. Каркас алюминий.');

    const contentPlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'content',
      productIds: ['101'],
      content: { field: 'title', values: built.values, items: built.items },
    });
    assert.equal(contentPlan.executable, true, contentPlan.blockReason);
    approvePlan(repo, contentPlan.planId, 'tester');
    const contentRun = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: contentPlan.planId,
      mode: 'test',
    });
    assert.equal(contentRun.status, 'completed', JSON.stringify(contentRun.items));
    assert.equal(contentRun.verificationFailed, 0);
    assert.equal(gw.state.contentImports[0]?.name, newTitle);
    assert.equal(repo.getProduct('a', '101')?.name, newTitle);

    /* 4) 属性补齐：只允许字典里的取值，找不到中性值时必须留给人工 */
    const attrsAuto = await buildAttributeChanges({
      repo,
      client,
      logger: runtime.logger,
      shopCode: 'a',
      productIds: ['101'],
    });
    assert.equal(attrsAuto.changes.length, 0, '没有中性取值时不得自动填写');
    assert.ok(
      attrsAuto.manual.some((m) => m.attributeId === 23272),
      '缺失的必填特征「Тип」应进入人工确认清单',
    );

    const attrs = await buildAttributeChanges({
      repo,
      client,
      logger: runtime.logger,
      shopCode: 'a',
      productIds: ['101'],
      overrides: { '101': { '23272': '601' } },
    });
    assert.equal(attrs.changes.length, 1);
    assert.equal(attrs.filled[0]?.dictionaryValueId, 601);
    assert.equal(attrs.filled[0]?.value, 'Стул');

    const attrPlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'attributes',
      productIds: attrs.changes.map((c) => c.productId),
      attributes: attrs.changes,
    });
    assert.equal(attrPlan.executable, true, attrPlan.blockReason);
    approvePlan(repo, attrPlan.planId, 'tester');
    const attrRun = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: attrPlan.planId,
      mode: 'test',
    });
    assert.equal(attrRun.status, 'completed', JSON.stringify(attrRun.items));
    assert.equal(attrRun.verificationFailed, 0, '属性回读应一致');
    assert.ok(gw.state.attributeUpdates[0]?.attributeIds.includes(23272));

    /* 5) 图片覆盖：只接受 https 公网地址 */
    const picsPlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'pictures',
      productIds: ['101'],
      pictures: { '101': ['https://cdn.example.com/new-1.jpg', 'https://cdn.example.com/new-2.jpg'] },
    });
    assert.equal(picsPlan.executable, true, picsPlan.blockReason);
    approvePlan(repo, picsPlan.planId, 'tester');
    const picRun = await executePlan({
      repo,
      client,
      config,
      logger: runtime.logger,
      planId: picsPlan.planId,
      mode: 'test',
    });
    assert.equal(picRun.status, 'completed', JSON.stringify(picRun.items));
    assert.equal(gw.state.pictureImports[0]?.images.length, 2);

    /* 6) 本地图片不能被当成公网图提交 */
    const localPlan = createPlan(repo, config, {
      shopCode: 'a',
      kind: 'pictures',
      productIds: ['101'],
      pictures: { '101': ['data/generated/x.png'] },
    });
    assert.equal(localPlan.executable, false);
    assert.match(localPlan.blockReason ?? '', /公网/);
  } finally {
    await gw.close();
  }
});

test('图床适配：http 模式上传后拿到公网 URL，可直接生成图片计划', async () => {
  let receivedBytes = 0;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) receivedBytes += (chunk as Buffer).byteLength;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { url: 'https://cdn.example.com/products/7109801453.png' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const file = join(tmpdir(), `lotmi-upload-${Date.now()}.png`);
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const cfg = testConfig();
    const res = await uploadImage(
      {
        ...cfg.imageHost,
        mode: 'http',
        postUrl: `http://127.0.0.1:${port}/upload`,
        token: 'test-token',
        resultPath: 'data.url',
      },
      file,
    );
    assert.equal(res.url, 'https://cdn.example.com/products/7109801453.png');
    assert.ok(receivedBytes > 0, '应把文件内容真正发送到图床');

    const repo = new Repo(openDb(':memory:'));
    repo.upsertProduct({ shopCode: 'a', productId: '7109801453', offerId: 'A-1', name: 'x', price: '1' });
    const plan = createPlan(repo, cfg, {
      shopCode: 'a',
      kind: 'pictures',
      productIds: ['7109801453'],
      pictures: { '7109801453': [res.url] },
    });
    assert.equal(plan.executable, true, plan.blockReason);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
