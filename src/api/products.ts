/** Lotmi Seller API 商品域封装：把官方响应中差异较大的字段归一到系统内部结构。 */
import type { LotmiClient, ApiResult } from './client.ts';
import { pickItemErrors } from './client.ts';
import { ENDPOINTS } from './endpoints.ts';

export type ProductRef = { productId: string; offerId: string };

export type ProductInfo = {
  productId: string;
  offerId: string;
  sku: string;
  name: string;
  categoryId: string;
  descriptionCategoryId: string;
  typeId: string;
  primaryImage: string;
  images: string[];
  archived: boolean;
  visible: boolean;
  raw: unknown;
};

export type PriceSnapshot = {
  price: string;
  oldPrice: string;
  minPrice: string;
  currency: string;
  raw: unknown;
};

export type StockSnapshot = {
  present: number;
  reserved: number;
  /** 该商品在平台上的仓维度库存（库存更新必须用这里的 warehouse_id） */
  warehouses: Array<{ warehouseId: number; present: number; reserved: number }>;
  raw: unknown;
};

export type AttributeValue = { dictionaryValueId: number; value: string };

export type CardAttribute = { id: number; complexId: number; values: AttributeValue[] };

/** /v4/product/info/attributes 的归一出参：整卡基线，用于“只替换必要字段”的导入组包 */
export type ProductCard = {
  productId: string;
  offerId: string;
  sku: string;
  name: string;
  descriptionCategoryId: string;
  typeId: string;
  primaryImage: string;
  images: string[];
  barcode: string;
  colorImage: string;
  weight: number;
  weightUnit: string;
  height: number;
  width: number;
  depth: number;
  dimensionUnit: string;
  attributes: CardAttribute[];
  complexAttributes: unknown[];
  raw: unknown;
};

export type CategoryAttribute = {
  id: number;
  name: string;
  description: string;
  type: string;
  isCollection: boolean;
  isRequired: boolean;
  maxValueCount: number;
  dictionaryId: number;
  raw: unknown;
};

export type CategoryAttributeValue = {
  id: number;
  value: string;
  info: string;
  picture: string;
};

export type ImportResultRow = {
  productId: string;
  offerId: string;
  updated: boolean;
  errors: string;
};

export class ApiCallError extends Error {
  readonly endpointKey: string;
  readonly status: number;
  readonly kind: string;

  constructor(message: string, endpointKey: string, status: number, kind: string) {
    super(message);
    this.name = 'ApiCallError';
    this.endpointKey = endpointKey;
    this.status = status;
    this.kind = kind;
  }
}

export function unwrap<T>(res: ApiResult<T>, endpointKey: string): T {
  if (res.ok && res.data !== null) return res.data as T;
  throw new ApiCallError(
    res.error?.message ?? `HTTP ${res.status}`,
    endpointKey,
    res.status,
    res.error?.kind ?? 'unknown',
  );
}

const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/* ----------------------------- 商品列表 ----------------------------- */

export async function listProducts(
  client: LotmiClient,
  params: { lastId?: string; limit?: number; visibility?: string; offerIds?: string[] } = {},
): Promise<{ items: ProductRef[]; lastId: string; totalItems: number }> {
  const body: Record<string, unknown> = {
    filter: {
      offer_id: params.offerIds && params.offerIds.length > 0 ? params.offerIds : [],
      product_id: [],
      skus: [],
      visibility: params.visibility ?? 'ALL',
    },
    last_id: params.lastId ?? '',
    limit: Math.min(Math.max(params.limit ?? 100, 1), 1000),
  };
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productList, body),
    'productList',
  );
  const result = (data.result ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(result.items) ? result.items : [];
  return {
    items: rows.map((r) => {
      const o = r as Record<string, unknown>;
      return { productId: s(o.product_id), offerId: s(o.offer_id) };
    }),
    lastId: s(result.last_id),
    totalItems: n(result.total_items ?? result.total),
  };
}

/* ----------------------------- 批量详情 ----------------------------- */

export async function getProductInfos(
  client: LotmiClient,
  productIds: string[],
): Promise<ProductInfo[]> {
  if (productIds.length === 0) return [];
  const body = {
    product_id: productIds.map((id) => String(id)),
    offer_id: [],
    sku: [],
  };
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productInfoList, body, { retries: 2 }),
    'productInfoList',
  );
  const rows = Array.isArray((data as Record<string, unknown>).items)
    ? ((data as Record<string, unknown>).items as unknown[])
    : [];
  return rows.map((r) => {
    const o = r as Record<string, unknown>;
    const images = Array.isArray(o.images)
      ? o.images
          .map((i) => (typeof i === 'string' ? i : s((i as Record<string, unknown>)?.file_name ?? '')))
          .filter(Boolean)
      : [];
    return {
      productId: s(o.id ?? o.product_id),
      offerId: s(o.offer_id),
      sku: s(o.sku),
      name: s(o.name),
      categoryId: s(o.category_id),
      descriptionCategoryId: s(o.description_category_id),
      typeId: s(o.type_id),
      primaryImage: s(o.primary_image) || images[0] || '',
      images,
      archived: Boolean(o.is_archived),
      visible: o.visible === undefined ? true : Boolean(o.visible),
      raw: r,
    };
  });
}

export async function getDescription(
  client: LotmiClient,
  productId: string,
): Promise<{ name: string; description: string; raw: unknown }> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(
      ENDPOINTS.productDescription,
      { product_id: Number(productId) },
      { retries: 2 },
    ),
    'productDescription',
  );
  const result = (data.result ?? data) as Record<string, unknown>;
  return { name: s(result.name), description: s(result.description), raw: data };
}

/* ----------------------------- 价格 / 库存读取 ----------------------------- */

export async function listPrices(
  client: LotmiClient,
  params: { cursor?: string; limit?: number; productIds?: string[] } = {},
): Promise<{ items: Map<string, PriceSnapshot>; cursor: string; totalItems: number }> {
  const body = {
    cursor: params.cursor ?? '',
    filter: {
      offer_id: [],
      product_id: params.productIds && params.productIds.length > 0 ? params.productIds : [],
      visibility: 'ALL',
    },
    limit: Math.min(Math.max(params.limit ?? 1000, 1), 1000),
  };
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productPrices, body, { retries: 2 }),
    'productPrices',
  );
  const rows = Array.isArray(data.items) ? (data.items as unknown[]) : [];
  const map = new Map<string, PriceSnapshot>();
  for (const r of rows) {
    const o = r as Record<string, unknown>;
    const price = (o.price ?? {}) as Record<string, unknown>;
    const id = s(o.product_id);
    if (!id) continue;
    map.set(id, {
      price: s(price.price ?? o.price),
      oldPrice: s(price.old_price),
      minPrice: s(price.min_price),
      currency: s(price.currency_code),
      raw: r,
    });
  }
  return { items: map, cursor: s(data.cursor), totalItems: n(data.total_items ?? data.total) };
}

export async function listStocks(
  client: LotmiClient,
  params: { cursor?: string; limit?: number; productIds?: string[] } = {},
): Promise<{ items: Map<string, StockSnapshot>; cursor: string; totalItems: number }> {
  const body = {
    cursor: params.cursor ?? '',
    filter: {
      offer_id: [],
      product_id: params.productIds && params.productIds.length > 0 ? params.productIds : [],
      visibility: 'ALL',
    },
    limit: Math.min(Math.max(params.limit ?? 1000, 1), 1000),
  };
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productStocks, body, { retries: 2 }),
    'productStocks',
  );
  const rows = Array.isArray(data.items) ? (data.items as unknown[]) : [];
  const map = new Map<string, StockSnapshot>();
  for (const r of rows) {
    const o = r as Record<string, unknown>;
    const id = s(o.product_id);
    if (!id) continue;
    const stocks = Array.isArray(o.stocks) ? (o.stocks as Record<string, unknown>[]) : [];
    let present = 0;
    let reserved = 0;
    const warehouses: StockSnapshot['warehouses'] = [];
    for (const st of stocks) {
      const rowPresent = n(st.present);
      const rowReserved = n(st.reserved);
      present += rowPresent;
      reserved += rowReserved;
      // 真实响应中仓库维度是数组字段 warehouse_ids（可能为空数组），个别版本是标量 warehouse_id
      const ids = [
        ...(Array.isArray(st.warehouse_ids) ? (st.warehouse_ids as unknown[]).map(n) : []),
        n(st.warehouse_id),
      ].filter((x) => x > 0);
      for (const warehouseId of new Set(ids)) {
        warehouses.push({ warehouseId, present: rowPresent, reserved: rowReserved });
      }
    }
    map.set(id, { present, reserved, warehouses, raw: r });
  }
  return { items: map, cursor: s(data.cursor), totalItems: n(data.total_items ?? data.total) };
}

/* ----------------------------- 整卡 / 属性 ----------------------------- */

/** 读取商品整卡（属性、图片、重量尺寸、类目 id）。这是“内容改写”的唯一可信基线。 */
export async function getProductCards(
  client: LotmiClient,
  productIds: string[],
): Promise<ProductCard[]> {
  if (productIds.length === 0) return [];
  const body = {
    filter: { product_id: productIds.map(String), offer_id: [], sku: [] },
    limit: Math.min(Math.max(productIds.length, 1), 1000),
    last_id: '',
  };
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productAttributes, body, { retries: 2 }),
    'productAttributes',
  );
  const rows = Array.isArray(data.result) ? (data.result as unknown[]) : [];
  return rows.map(normalizeCard);
}

function normalizeCard(r: unknown): ProductCard {
  const o = (r ?? {}) as Record<string, unknown>;
  const images = Array.isArray(o.images)
    ? o.images.map((i) => (typeof i === 'string' ? i : s((i as Record<string, unknown>)?.file_name ?? ''))).filter(Boolean)
    : [];
  const attributes: CardAttribute[] = Array.isArray(o.attributes)
    ? o.attributes.map((a) => {
        const ao = (a ?? {}) as Record<string, unknown>;
        const values = Array.isArray(ao.values)
          ? ao.values.map((v) => {
              const vo = (v ?? {}) as Record<string, unknown>;
              return { dictionaryValueId: n(vo.dictionary_value_id), value: s(vo.value) };
            })
          : [];
        return { id: n(ao.id), complexId: n(ao.complex_id), values };
      })
    : [];
  return {
    productId: s(o.id ?? o.product_id),
    offerId: s(o.offer_id),
    sku: s(o.sku),
    name: s(o.name),
    descriptionCategoryId: s(o.description_category_id),
    typeId: s(o.type_id),
    primaryImage: s(o.primary_image) || images[0] || '',
    images,
    barcode: s(o.barcode),
    colorImage: s(o.color_image),
    weight: n(o.weight),
    weightUnit: s(o.weight_unit),
    height: n(o.height),
    width: n(o.width),
    depth: n(o.depth),
    dimensionUnit: s(o.dimension_unit),
    attributes,
    complexAttributes: Array.isArray(o.complex_attributes) ? (o.complex_attributes as unknown[]) : [],
    raw: r,
  };
}

export async function getCategoryAttributes(
  client: LotmiClient,
  args: { descriptionCategoryId: string; typeId: string; language?: string },
): Promise<CategoryAttribute[]> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(
      ENDPOINTS.categoryAttributes,
      {
        description_category_id: Number(args.descriptionCategoryId),
        type_id: Number(args.typeId),
        language: args.language ?? 'ZH_HANS',
      },
      { retries: 1 },
    ),
    'categoryAttributes',
  );
  const rows = Array.isArray(data.result) ? (data.result as unknown[]) : [];
  return rows.map((r) => {
    const o = (r ?? {}) as Record<string, unknown>;
    return {
      id: n(o.id),
      name: s(o.name),
      description: s(o.description),
      type: s(o.type),
      isCollection: Boolean(o.is_collection),
      isRequired: Boolean(o.is_required),
      maxValueCount: n(o.max_value_count),
      dictionaryId: n(o.dictionary_id),
      raw: r,
    };
  });
}

export async function getCategoryAttributeValues(
  client: LotmiClient,
  args: {
    descriptionCategoryId: string;
    typeId: string;
    attributeId: number;
    language?: string;
    limit?: number;
    lastValueId?: number;
  },
): Promise<{ values: CategoryAttributeValue[]; hasNext: boolean }> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(
      ENDPOINTS.categoryAttributeValues,
      {
        description_category_id: Number(args.descriptionCategoryId),
        type_id: Number(args.typeId),
        attribute_id: Math.trunc(args.attributeId),
        language: args.language ?? 'ZH_HANS',
        limit: Math.min(Math.max(args.limit ?? 100, 1), 5000),
        last_value_id: Math.trunc(args.lastValueId ?? 0),
      },
      { retries: 1 },
    ),
    'categoryAttributeValues',
  );
  const rows = Array.isArray(data.result) ? (data.result as unknown[]) : [];
  return {
    values: rows.map((r) => {
      const o = (r ?? {}) as Record<string, unknown>;
      return { id: n(o.id), value: s(o.value), info: s(o.info), picture: s(o.picture) };
    }),
    hasNext: Boolean(data.has_next),
  };
}

/** 提交图片（v2）。注意：一次调用会覆盖该商品全部图片顺序，必须传完整有序列表。 */
export async function importPictures(
  client: LotmiClient,
  item: { product_id: number; images: string[] },
): Promise<{ errors: string; raw: unknown }> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.picturesImport, item, { retries: 0 }),
    'picturesImport',
  );
  return { errors: collectErrors(data), raw: data };
}

function collectErrors(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const o = data as Record<string, unknown>;
  const direct = pickItemErrors(o);
  if (direct) return direct;
  const result = o.result;
  if (Array.isArray(result)) {
    return result.map((r) => pickItemErrors(r)).filter(Boolean).join(' | ');
  }
  if (result && typeof result === 'object') {
    return collectErrors(result);
  }
  return '';
}


/* ----------------------------- 写入接口 ----------------------------- */

export async function importPrices(
  client: LotmiClient,
  prices: Array<Record<string, unknown>>,
): Promise<ImportResultRow[]> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.importPrices, { prices }, { retries: 1 }),
    'importPrices',
  );
  const rows = Array.isArray(data.result) ? (data.result as unknown[]) : [];
  return rows.map((r) => {
    const o = r as Record<string, unknown>;
    return {
      productId: s(o.product_id),
      offerId: s(o.offer_id),
      updated: Boolean(o.updated),
      errors: pickItemErrors(r),
    };
  });
}

export async function importStocks(
  client: LotmiClient,
  stocks: Array<Record<string, unknown>>,
): Promise<ImportResultRow[]> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.importStocks, { stocks }, { retries: 0 }),
    'importStocks',
  );
  const rows = Array.isArray(data.result) ? (data.result as unknown[]) : [];
  return rows.map((r) => {
    const o = r as Record<string, unknown>;
    return {
      productId: s(o.product_id),
      offerId: s(o.offer_id),
      updated: Boolean(o.updated),
      errors: pickItemErrors(r),
    };
  });
}

export async function updateAttributes(
  client: LotmiClient,
  items: Array<Record<string, unknown>>,
): Promise<number> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.updateAttributes, { items }, { retries: 0 }),
    'updateAttributes',
  );
  const result = (data.result ?? {}) as Record<string, unknown>;
  return n(result.task_id ?? data.task_id);
}

export async function importProductCards(
  client: LotmiClient,
  items: Array<Record<string, unknown>>,
): Promise<number> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.productImport, { items }, { retries: 0 }),
    'productImport',
  );
  const result = (data.result ?? {}) as Record<string, unknown>;
  return n(result.task_id ?? data.task_id);
}

export type TaskItemStatus = {
  offerId: string;
  productId: string;
  status: string;
  errors: string;
};

export async function getImportTaskInfo(
  client: LotmiClient,
  taskId: number,
): Promise<{ items: TaskItemStatus[]; raw: unknown }> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.importInfo, { task_id: taskId }, { retries: 2 }),
    'importInfo',
  );
  const result = (data.result ?? data) as Record<string, unknown>;
  const rows = Array.isArray(result.items) ? (result.items as unknown[]) : [];
  return {
    items: rows.map((r) => {
      const o = r as Record<string, unknown>;
      return {
        offerId: s(o.offer_id),
        productId: s(o.product_id),
        status: s(o.status),
        errors: pickItemErrors(r),
      };
    }),
    raw: data,
  };
}

export async function archiveProducts(client: LotmiClient, productIds: string[]): Promise<boolean> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(
      ENDPOINTS.archiveProduct,
      { product_id: productIds.map((x) => Number(x)) },
      { retries: 0 },
    ),
    'archiveProduct',
  );
  return data.result === undefined ? true : Boolean(data.result);
}

export async function unarchiveProducts(client: LotmiClient, productIds: string[]): Promise<boolean> {
  const data = unwrap(
    await client.call<Record<string, unknown>>(
      ENDPOINTS.unarchiveProduct,
      { product_id: productIds.map((x) => Number(x)) },
      { retries: 0 },
    ),
    'unarchiveProduct',
  );
  return data.result === undefined ? true : Boolean(data.result);
}

export async function getCategoryTree(
  client: LotmiClient,
  language = 'ZH_HANS',
): Promise<unknown> {
  return unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.categoryTree, { language }, { retries: 1 }),
    'categoryTree',
  );
}

export async function getUploadQuota(client: LotmiClient): Promise<unknown> {
  return unwrap(
    await client.call<Record<string, unknown>>(ENDPOINTS.uploadQuota, {}, { retries: 1 }),
    'uploadQuota',
  );
}
