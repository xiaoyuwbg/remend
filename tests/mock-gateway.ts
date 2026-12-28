/**
 * 本地 Mock 网关：按 Lotmi/Ozon Seller API 的已核对契约返回数据。
 * 用途：在没有任何真实凭据的情况下验证整条链路（探测 → 同步 → AI → 计划 → 执行 → 回读）。
 * 注意：它只证明“代码按契约工作”，不代表平台真实行为，也绝不用于伪造线上结果。
 */
import { createServer, type Server } from 'node:http';

export type MockAttribute = { id: number; complex_id: number; values: Array<{ dictionary_value_id: number; value: string }> };

export type MockProduct = {
  id: string;
  offer: string;
  name: string;
  description: string;
  price: string;
  old_price: string;
  stock: number;
  images: string[];
  archived: boolean;
  visible: boolean;
  category_id: string;
  description_category_id: string;
  type_id: string;
  attributes?: MockAttribute[];
};

export type MockState = {
  products: MockProduct[];
  calls: Array<{ path: string; body: unknown }>;
  priceUpdates: Array<{ offer_id: string; price: string }>;
  stockUpdates: Array<{ product_id: number; stock: number; warehouse_id: number }>;
  archiveCalls: string[][];
  attributeUpdates: Array<{ offer_id: string; attributeIds: number[] }>;
  contentImports: Array<{ offer_id: string; name: string; description: string; attributeCount: number }>;
  pictureImports: Array<{ product_id: number; images: string[] }>;
  /** 平台异步任务（属性更新 / 整卡导入共用 /v1/product/import/info 查询） */
  tasks: Map<number, Array<{ offer_id: string; product_id: number; status: string; errors: unknown[] }>>;
};

const DEFAULT_ATTRIBUTES: MockAttribute[] = [
  { id: 85, complex_id: 0, values: [{ dictionary_value_id: 126745801, value: 'Нет бренда' }] },
  { id: 9048, complex_id: 0, values: [{ dictionary_value_id: 0, value: 'PN-1' }] },
];

export function defaultProducts(): MockProduct[] {
  return [
    {
      id: '101',
      offer: 'A-1',
      name: '  Складной стул  алюминиевый   для кемпинга ',
      description: 'Легкий складной стул. Каркас алюминий.',
      price: '1000',
      old_price: '1200',
      stock: 5,
      images: ['https://img/1.jpg', 'https://img/2.jpg', 'https://img/3.jpg'],
      archived: false,
      visible: true,
      category_id: '17000000',
      description_category_id: '17000000',
      type_id: '90001',
    },
    {
      id: '102',
      offer: 'A-2',
      name: '',
      description: '',
      price: '0',
      old_price: '0',
      stock: 0,
      images: [],
      archived: false,
      visible: false,
      category_id: '17000000',
      description_category_id: '17000000',
      type_id: '90001',
    },
    {
      id: '103',
      offer: 'A-3',
      name: 'Складной стул алюминиевый для кемпинга',
      description: 'Складной стул для кемпинга.',
      price: '2000',
      old_price: '2400',
      stock: 12,
      images: ['https://img/a.jpg', 'https://img/b.jpg'],
      archived: false,
      visible: true,
      category_id: '17000000',
      description_category_id: '17000000',
      type_id: '90001',
    },
  ];
}

export async function startMockGateway(opts: { products?: MockProduct[]; port?: number } = {}): Promise<{
  url: string;
  state: MockState;
  close: () => Promise<void>;
}> {
  const state: MockState = {
    products: opts.products ?? defaultProducts(),
    calls: [],
    priceUpdates: [],
    stockUpdates: [],
    archiveCalls: [],
    attributeUpdates: [],
    contentImports: [],
    pictureImports: [],
    tasks: new Map(),
  };
  let nextTaskId = 9001;

  const server: Server = createServer(async (req, res) => {
    const clientId = req.headers['client-id'];
    const apiKey = req.headers['api-key'];
    if (!clientId || !apiKey) {
      return json(res, 401, { message: 'Unauthorized' });
    }
    if (clientId === 'denied') {
      return json(res, 403, { message: 'Forbidden: key has no role permission' });
    }

    let body: Record<string, unknown> = {};
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    if (text) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return json(res, 400, { message: 'bad json' });
      }
    }
    const path = (req.url ?? '').split('?')[0];
    state.calls.push({ path, body });

    switch (path) {
      case '/v3/product/list': {
        const filter = (body.filter ?? {}) as Record<string, unknown>;
        const limit = Number(body.limit ?? 1) || 1;
        const ids = Array.isArray(filter.product_id) ? filter.product_id.map(String) : [];
        let list = state.products;
        if (ids.length > 0) list = list.filter((p) => ids.includes(p.id));
        const start = Number(body.last_id ?? 0) || 0;
        const page = list.slice(start, start + limit);
        const nextIndex = start + page.length;
        return json(res, 200, {
          result: {
            items: page.map((p) => ({ product_id: Number(p.id), offer_id: p.offer })),
            total: list.length,
            total_items: list.length,
            last_id: nextIndex < list.length ? String(nextIndex) : '',
          },
        });
      }
      case '/v3/product/info/list': {
        const ids = Array.isArray(body.product_id) ? body.product_id.map(String) : [];
        const items = state.products
          .filter((p) => ids.length === 0 || ids.includes(p.id))
          .map((p) => ({
            id: Number(p.id),
            offer_id: p.offer,
            name: p.name,
            sku: Number(`${p.id}0`),
            category_id: Number(p.category_id),
            description_category_id: Number(p.description_category_id),
            type_id: Number(p.type_id),
            images: p.images.map((url) => ({ file_name: url })),
            primary_image: p.images[0] ?? '',
            is_archived: p.archived,
            visible: p.visible,
          }));
        return json(res, 200, { items });
      }
      case '/v1/product/info/description': {
        const id = String(body.product_id ?? '');
        const p = state.products.find((x) => x.id === id);
        if (!p) return json(res, 404, { message: 'not found' });
        return json(res, 200, {
          result: { id: Number(p.id), offer_id: p.offer, name: p.name, description: p.description },
        });
      }
      case '/v5/product/info/prices': {
        const filter = (body.filter ?? {}) as Record<string, unknown>;
        const ids = Array.isArray(filter.product_id) ? filter.product_id.map(String) : [];
        const list = ids.length > 0 ? state.products.filter((p) => ids.includes(p.id)) : state.products;
        return json(res, 200, {
          cursor: '',
          total: list.length,
          total_items: list.length,
          items: list.map((p) => ({
            product_id: Number(p.id),
            offer_id: p.offer,
            price: {
              price: p.price,
              old_price: p.old_price,
              min_price: '0',
              currency_code: 'RUB',
            },
          })),
        });
      }
      case '/v4/product/info/stocks': {
        const filter = (body.filter ?? {}) as Record<string, unknown>;
        const ids = Array.isArray(filter.product_id) ? filter.product_id.map(String) : [];
        const list = ids.length > 0 ? state.products.filter((p) => ids.includes(p.id)) : state.products;
        return json(res, 200, {
          cursor: '',
          total: list.length,
          total_items: list.length,
          items: list.map((p) => ({
            product_id: Number(p.id),
            offer_id: p.offer,
            stocks: [{ present: p.stock, reserved: 0, type: 'rfbs', sku: Number(`${p.id}0`), warehouse_id: 77 }],
          })),
        });
      }
      case '/v4/product/info/attributes': {
        const filter = (body.filter ?? {}) as Record<string, unknown>;
        const ids = Array.isArray(filter.product_id) ? filter.product_id.map(String) : [];
        const list = ids.length > 0 ? state.products.filter((p) => ids.includes(p.id)) : state.products;
        return json(res, 200, {
          result: list.map((p) => ({
            id: Number(p.id),
            offer_id: p.offer,
            name: p.name,
            sku: Number(`${p.id}0`),
            barcode: '',
            description_category_id: Number(p.description_category_id),
            type_id: Number(p.type_id),
            primary_image: p.images[0] ?? '',
            images: p.images,
            color_image: '',
            weight: 500,
            weight_unit: 'g',
            height: 100,
            width: 200,
            depth: 300,
            dimension_unit: 'mm',
            attributes: p.attributes ?? DEFAULT_ATTRIBUTES,
            complex_attributes: [],
          })),
          total: list.length,
          last_id: '',
        });
      }
      case '/v1/description-category/attribute':
        return json(res, 200, {
          result: [
            { id: 85, attribute_complex_id: 0, name: 'Бренд', description: '品牌', type: 'String', is_collection: false, is_required: true, max_value_count: 0, dictionary_id: 1001 },
            { id: 23272, attribute_complex_id: 0, name: 'Тип', description: '类型', type: 'String', is_collection: false, is_required: true, max_value_count: 0, dictionary_id: 1002 },
            { id: 9048, attribute_complex_id: 0, name: 'Партномер', description: '货号', type: 'String', is_collection: false, is_required: false, max_value_count: 0, dictionary_id: 0 },
          ],
        });
      case '/v1/description-category/attribute/values': {
        const attrId = Number(body.attribute_id ?? 0);
        const table: Record<number, Array<{ id: number; value: string; info: string; picture: string }>> = {
          85: [
            { id: 126745801, value: 'Нет бренда', info: '无品牌', picture: '' },
            { id: 501, value: 'NoName', info: '', picture: '' },
          ],
          23272: [{ id: 601, value: 'Стул', info: '椅子', picture: '' }],
        };
        return json(res, 200, { result: table[attrId] ?? [], has_next: false });
      }
      case '/v1/product/attributes/update': {
        const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
        const taskId = nextTaskId++;
        const rows = items.map((row) => {
          const offer = String(row.offer_id ?? '');
          const p = state.products.find((x) => x.offer === offer);
          const attrs = Array.isArray(row.attributes) ? (row.attributes as MockAttribute[]) : [];
          if (p) {
            p.attributes = attrs.map((a) => ({
              id: Number(a.id),
              complex_id: Number(a.complex_id ?? 0),
              values: Array.isArray(a.values) ? a.values : [],
            }));
          }
          state.attributeUpdates.push({ offer_id: offer, attributeIds: attrs.map((a) => Number(a.id)) });
          return { offer_id: offer, product_id: p ? Number(p.id) : 0, status: 'imported', errors: [] };
        });
        state.tasks.set(taskId, rows);
        return json(res, 200, { result: { task_id: taskId } });
      }
      case '/v3/product/import': {
        const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
        const taskId = nextTaskId++;
        const rows = items.map((row) => {
          const offer = String(row.offer_id ?? '');
          const p = state.products.find((x) => x.offer === offer);
          if (!p) return { offer_id: offer, product_id: 0, status: 'failed', errors: [{ code: 'NOT_FOUND', message: 'no product' }] };
          p.name = String(row.name ?? p.name);
          p.description = String(row.description ?? p.description);
          if (Array.isArray(row.images)) p.images = (row.images as unknown[]).map(String);
          if (Array.isArray(row.attributes)) p.attributes = row.attributes as MockAttribute[];
          state.contentImports.push({
            offer_id: offer,
            name: p.name,
            description: p.description,
            attributeCount: Array.isArray(row.attributes) ? row.attributes.length : 0,
          });
          return { offer_id: offer, product_id: Number(p.id), status: 'imported', errors: [] };
        });
        state.tasks.set(taskId, rows);
        return json(res, 200, { result: { task_id: taskId } });
      }
      case '/v2/product/pictures/import': {
        const id = String(body.product_id ?? '');
        const images = Array.isArray(body.images) ? (body.images as unknown[]).map(String) : [];
        const p = state.products.find((x) => x.id === id);
        if (!p) return json(res, 404, { message: 'not found' });
        p.images = images;
        state.pictureImports.push({ product_id: Number(id), images });
        return json(res, 200, { result: { pictures: images.map((url, i) => ({ url, order: i })) } });
      }
      case '/v1/product/import/prices': {
        const prices = Array.isArray(body.prices) ? (body.prices as Record<string, unknown>[]) : [];
        const result = prices.map((row) => {
          const offer = String(row.offer_id ?? '');
          const p = state.products.find((x) => x.offer === offer);
          if (!p) {
            return { offer_id: offer, product_id: 0, updated: false, errors: [{ code: 'NOT_FOUND', message: 'no product' }] };
          }
          p.price = String(row.price ?? p.price);
          if (row.old_price !== undefined) p.old_price = String(row.old_price);
          state.priceUpdates.push({ offer_id: offer, price: p.price });
          return { offer_id: offer, product_id: Number(p.id), updated: true, errors: [] };
        });
        return json(res, 200, { result });
      }
      case '/v2/products/stocks': {
        const stocks = Array.isArray(body.stocks) ? (body.stocks as Record<string, unknown>[]) : [];
        const result = stocks.map((row) => {
          const id = String(row.product_id ?? '');
          const p = state.products.find((x) => x.id === id);
          if (!p) return { offer_id: '', product_id: Number(id), updated: false, errors: [{ code: 'NOT_FOUND', message: 'no product' }] };
          p.stock = Number(row.stock ?? p.stock);
          state.stockUpdates.push({ product_id: Number(id), stock: p.stock, warehouse_id: Number(row.warehouse_id) });
          return { offer_id: p.offer, product_id: Number(p.id), warehouse_id: Number(row.warehouse_id), updated: true, errors: [] };
        });
        return json(res, 200, { result });
      }
      case '/v1/product/archive':
      case '/v1/product/unarchive': {
        const ids = Array.isArray(body.product_id) ? body.product_id.map(String) : [];
        state.archiveCalls.push(ids);
        for (const p of state.products) {
          if (ids.includes(p.id)) p.archived = path.endsWith('unarchive') ? false : true;
        }
        return json(res, 200, { result: true });
      }
      case '/v1/warehouse/list':
        // Lotmi 上该路径已返回 404（真实账号验证），mock 保持一致，避免代码回退到不存在的接口
        return json(res, 404, { message: '404 page not found' });
      case '/v1/description-category/tree':
        return json(res, 200, {
          result: [
            {
              description_category_id: 17000000,
              category_name: 'Дом и сад',
              disabled: false,
              children: [{ type_id: 90001, type_name: 'Стул', disabled: false, children: [] }],
            },
          ],
        });
      case '/v4/product/info/limit':
        return json(res, 200, { result: { daily_create: 100, daily_update: 5000 } });
      case '/v1/product/import/info': {
        const taskId = Number(body.task_id ?? 0);
        return json(res, 200, { result: { items: state.tasks.get(taskId) ?? [] } });
      }
      default:
        return json(res, 404, { message: `mock 未实现 ${path}` });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function json(res: import('node:http').ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}
