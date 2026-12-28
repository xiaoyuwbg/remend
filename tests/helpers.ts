/** 测试辅助：构造隔离的配置 / 数据库 / 商品行。 */
import type { AppConfig, ShopConfig } from '../src/config/env.ts';
import type { ProductRow } from '../src/db/repo.ts';

export function testShop(overrides: Partial<ShopConfig> = {}): ShopConfig {
  return {
    code: 'a',
    name: '测试店铺A',
    clientId: '1234567890',
    apiKey: 'test-api-key-abcdef123456',
    baseUrl: 'https://api-seller.ozon.ru',
    region: 'CN',
    enabled: true,
    writeEnabled: true,
    configured: true,
    ...overrides,
  };
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const shops = overrides.shops ?? [testShop(), testShop({ code: 'b', name: '测试店铺B', clientId: '0987654321' })];
  return {
    shops,
    dbPath: ':memory:',
    logDir: '',
    imageDir: '',
    imageHost: {
      mode: '',
      endpoint: '',
      region: 'us-east-1',
      bucket: '',
      accessKey: '',
      secretKey: '',
      publicBase: '',
      pathPrefix: '',
      postUrl: '',
      postField: 'file',
      token: '',
      authHeader: 'Authorization',
      authPrefix: 'Bearer ',
      acl: '',
      resultPath: 'url',
      extraFields: '',
    },
    logLevel: 'error',
    rateLimitRps: 100,
    requestTimeoutMs: 5000,
    maxRetries: 1,
    jobConcurrency: 1,
    ai: {
      provider: 'offline',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: '',
      imageModel: '',
      timeoutMs: 5000,
      targetLanguage: 'ru',
      temperature: 0.2,
    },
    safety: {
      maxLiveItems: 50,
      maxTestItems: 5,
      batchSize: 10,
      allowUnverifiedWrite: false,
      allowAdvancedImport: false,
    },
    webPort: 0,
    webHost: '127.0.0.1',
    webToken: '',
    warnings: [],
    ...overrides,
  };
}

export function productRow(overrides: Partial<ProductRow> = {}): ProductRow {
  return {
    shop_code: 'a',
    product_id: '101',
    offer_id: 'A-1',
    sku: '1010',
    name: 'Складной стул алюминиевый для кемпинга',
    description: 'Легкий складной стул для кемпинга и дачи.',
    category: null,
    category_id: '17000000',
    description_category_id: '17000000',
    type_id: '90001',
    price: '1000',
    old_price: '1200',
    min_price: '0',
    currency: 'RUB',
    stock_present: 5,
    stock_reserved: 0,
    status: 'visible',
    archived: 0,
    visible: 1,
    image_count: 3,
    primary_image: 'https://img/1.jpg',
    images_json: '["https://img/1.jpg","https://img/2.jpg","https://img/3.jpg"]',
    raw_json: '{}',
    content_hash: 'abc',
    api_updated_at: null,
    first_seen_at: '2026-12-01T00:00:00.000Z',
    last_synced_at: '2026-12-01T00:00:00.000Z',
    detail_synced_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}
