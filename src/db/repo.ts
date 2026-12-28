/** 数据访问层：所有 SQL 集中在这里，便于审计与测试。 */
import type { Db } from './db.ts';
import { fromJson, nowIso, toJson } from './db.ts';

export type ShopRow = {
  code: string;
  name: string;
  client_id_masked: string;
  base_url: string;
  region: string;
  enabled: number;
  write_enabled: number;
  updated_at: string;
};

export type ProductRow = {
  shop_code: string;
  product_id: string;
  offer_id: string | null;
  sku: string | null;
  name: string | null;
  description: string | null;
  category: string | null;
  category_id: string | null;
  description_category_id: string | null;
  type_id: string | null;
  price: string | null;
  old_price: string | null;
  min_price: string | null;
  currency: string | null;
  stock_present: number | null;
  stock_reserved: number | null;
  status: string | null;
  archived: number | null;
  visible: number | null;
  image_count: number | null;
  primary_image: string | null;
  images_json: string | null;
  raw_json: string | null;
  content_hash: string | null;
  api_updated_at: string | null;
  first_seen_at: string | null;
  last_synced_at: string | null;
  detail_synced_at: string | null;
};

export type ProductUpsert = {
  shopCode: string;
  productId: string;
  offerId: string;
  sku?: string;
  name?: string;
  description?: string;
  category?: string;
  categoryId?: string;
  descriptionCategoryId?: string;
  typeId?: string;
  price?: string;
  oldPrice?: string;
  minPrice?: string;
  currency?: string;
  stockPresent?: number;
  stockReserved?: number;
  status?: string;
  archived?: boolean;
  visible?: boolean;
  imageCount?: number;
  primaryImage?: string;
  images?: string[];
  raw?: unknown;
  apiUpdatedAt?: string;
};

export type IssueRow = {
  code: string;
  severity: 'high' | 'medium' | 'low';
  field?: string;
  message: string;
  evidence?: string;
};

export type ProductFilter = {
  shopCode: string;
  q?: string;
  status?: string;
  categoryId?: string;
  offerId?: string;
  minPrice?: number;
  maxPrice?: number;
  zeroStock?: boolean;
  archived?: boolean;
  syncedAfter?: string;
  sort?: 'updated' | 'price_asc' | 'price_desc' | 'name';
  limit?: number;
  offset?: number;
};

export type JobRow = {
  id: string;
  shop_code: string | null;
  type: string;
  status: string;
  params_json: string | null;
  progress_json: string | null;
  dedupe_key: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  requested_by: string | null;
};

export type PlanRow = {
  id: number;
  shop_code: string;
  kind: string;
  status: string;
  op: string;
  note: string | null;
  item_count: number;
  executable: number;
  block_reason: string | null;
  created_by: string | null;
  created_at: string;
  approved_at: string | null;
  approved_by: string | null;
  executed_at: string | null;
  mode: string | null;
};

export type PlanItemRow = {
  id: number;
  plan_id: number;
  shop_code: string;
  product_id: string;
  offer_id: string | null;
  before_json: string | null;
  after_json: string | null;
  status: string;
  error: string | null;
  result_json: string | null;
  verified: number | null;
  applied_at: string | null;
};

export type ScheduleRow = {
  id: number;
  name: string;
  job_type: string;
  shop_code: string;
  params_json: string | null;
  interval_minutes: number;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string | null;
  last_job_id: string | null;
};

export class Repo {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /* ------------------------------ 店铺 ------------------------------ */
  upsertShop(shop: {
    code: string;
    name: string;
    clientIdMasked: string;
    baseUrl: string;
    region: string;
    enabled: boolean;
    writeEnabled: boolean;
  }) {
    this.db
      .prepare(
        `INSERT INTO shops (code,name,client_id_masked,base_url,region,enabled,write_enabled,updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(code) DO UPDATE SET name=excluded.name, client_id_masked=excluded.client_id_masked,
           base_url=excluded.base_url, region=excluded.region, enabled=excluded.enabled,
           write_enabled=excluded.write_enabled, updated_at=excluded.updated_at`,
      )
      .run(
        shop.code,
        shop.name,
        shop.clientIdMasked,
        shop.baseUrl,
        shop.region,
        shop.enabled ? 1 : 0,
        shop.writeEnabled ? 1 : 0,
        nowIso(),
      );
  }

  listShops(): ShopRow[] {
    return this.db.prepare('SELECT * FROM shops ORDER BY code').all() as ShopRow[];
  }

  /* ------------------------------ 商品 ------------------------------ */
  getProduct(shopCode: string, productId: string): ProductRow | undefined {
    return this.db
      .prepare('SELECT * FROM products WHERE shop_code=? AND product_id=?')
      .get(shopCode, productId) as ProductRow | undefined;
  }

  findProductByOffer(shopCode: string, offerId: string): ProductRow | undefined {
    return this.db
      .prepare('SELECT * FROM products WHERE shop_code=? AND offer_id=? LIMIT 1')
      .get(shopCode, offerId) as ProductRow | undefined;
  }

  countProducts(shopCode: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM products WHERE shop_code=?')
      .get(shopCode) as { c: number } | undefined;
    return row ? Number(row.c) : 0;
  }

  /** 写入 / 更新商品，返回是否发生实质变化 */
  upsertProduct(p: ProductUpsert): 'created' | 'updated' | 'unchanged' {
    const existing = this.getProduct(p.shopCode, p.productId);
    const hash = hashCode(
      [
        p.name,
        p.description,
        p.price,
        p.oldPrice,
        p.stockPresent,
        p.stockReserved,
        p.status,
        p.archived,
        p.imageCount,
        p.categoryId,
        p.typeId,
      ].join('|'),
    );
    const ts = nowIso();

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO products (shop_code,product_id,offer_id,sku,name,description,category,category_id,
            description_category_id,type_id,price,old_price,min_price,currency,stock_present,stock_reserved,
            status,archived,visible,image_count,primary_image,images_json,raw_json,content_hash,
            api_updated_at,first_seen_at,last_synced_at,detail_synced_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
        )
        .run(
          p.shopCode,
          p.productId,
          p.offerId,
          p.sku ?? null,
          p.name ?? null,
          p.description ?? null,
          p.category ?? null,
          p.categoryId ?? null,
          p.descriptionCategoryId ?? null,
          p.typeId ?? null,
          p.price ?? null,
          p.oldPrice ?? null,
          p.minPrice ?? null,
          p.currency ?? null,
          p.stockPresent ?? null,
          p.stockReserved ?? null,
          p.status ?? null,
          p.archived === undefined ? null : p.archived ? 1 : 0,
          p.visible === undefined ? null : p.visible ? 1 : 0,
          p.imageCount ?? (p.images ? p.images.length : null),
          p.primaryImage ?? null,
          toJson(p.images ?? []),
          p.raw === undefined ? null : toJson(p.raw),
          hash,
          p.apiUpdatedAt ?? null,
          ts,
          ts,
        );
      return 'created';
    }

    const changed = existing.content_hash !== hash;
    this.db
      .prepare(
        `UPDATE products SET offer_id=?, sku=?, name=?, description=COALESCE(?, description), category=?, category_id=?,
          description_category_id=?, type_id=?, price=?, old_price=?, min_price=?, currency=?, stock_present=?,
          stock_reserved=?, status=?, archived=?, visible=?, image_count=?, primary_image=?, images_json=?,
          raw_json=?, content_hash=?, api_updated_at=?, last_synced_at=?
         WHERE shop_code=? AND product_id=?`,
      )
      .run(
        p.offerId || existing.offer_id,
        p.sku ?? existing.sku,
        p.name ?? existing.name,
        p.description ?? null,
        p.category ?? existing.category,
        p.categoryId ?? existing.category_id,
        p.descriptionCategoryId ?? existing.description_category_id,
        p.typeId ?? existing.type_id,
        p.price ?? existing.price,
        p.oldPrice ?? existing.old_price,
        p.minPrice ?? existing.min_price,
        p.currency ?? existing.currency,
        p.stockPresent ?? existing.stock_present,
        p.stockReserved ?? existing.stock_reserved,
        p.status ?? existing.status,
        p.archived === undefined ? existing.archived : p.archived ? 1 : 0,
        p.visible === undefined ? existing.visible : p.visible ? 1 : 0,
        p.imageCount ?? existing.image_count,
        p.primaryImage ?? existing.primary_image,
        p.images ? toJson(p.images) : existing.images_json,
        p.raw === undefined ? existing.raw_json : toJson(p.raw),
        hash,
        p.apiUpdatedAt ?? existing.api_updated_at,
        ts,
        p.shopCode,
        p.productId,
      );
    return changed ? 'updated' : 'unchanged';
  }

  setProductDescription(shopCode: string, productId: string, name: string, description: string) {
    this.db
      .prepare(
        `UPDATE products SET description=?, name=CASE WHEN ?<>'' THEN ? ELSE name END,
         detail_synced_at=? WHERE shop_code=? AND product_id=?`,
      )
      .run(description, name, name, nowIso(), shopCode, productId);
  }

  searchProducts(filter: ProductFilter): { rows: ProductRow[]; total: number } {
    const where: string[] = ['shop_code = ?'];
    const params: (string | number)[] = [filter.shopCode];
    if (filter.q) {
      where.push('(name LIKE ? OR offer_id LIKE ? OR product_id LIKE ?)');
      const like = `%${filter.q}%`;
      params.push(like, like, like);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.categoryId) {
      where.push('category_id = ?');
      params.push(filter.categoryId);
    }
    if (filter.offerId) {
      where.push('offer_id = ?');
      params.push(filter.offerId);
    }
    if (filter.minPrice !== undefined) {
      where.push('CAST(price AS REAL) >= ?');
      params.push(filter.minPrice);
    }
    if (filter.maxPrice !== undefined) {
      where.push('CAST(price AS REAL) <= ?');
      params.push(filter.maxPrice);
    }
    if (filter.zeroStock) where.push('(stock_present IS NULL OR stock_present = 0)');
    if (filter.archived !== undefined) {
      where.push('archived = ?');
      params.push(filter.archived ? 1 : 0);
    }
    if (filter.syncedAfter) {
      where.push('last_synced_at >= ?');
      params.push(filter.syncedAfter);
    }
    const sortMap: Record<string, string> = {
      updated: 'last_synced_at DESC',
      price_asc: 'CAST(price AS REAL) ASC',
      price_desc: 'CAST(price AS REAL) DESC',
      name: 'name ASC',
    };
    const orderBy = sortMap[filter.sort ?? 'updated'] ?? sortMap.updated;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM products WHERE ${where.join(' AND ')}`)
      .get(...params) as { c: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as ProductRow[];
    return { rows, total: totalRow ? Number(totalRow.c) : 0 };
  }

  /** 取待处理商品 id（用于计划构建，不加 ORDER BY 随机性，保持稳定顺序） */
  listProductIds(filter: ProductFilter): string[] {
    const { rows } = this.searchProducts({ ...filter, limit: Math.min(filter.limit ?? 50, 500) });
    return rows.map((r) => r.product_id);
  }

  /* ------------------------------ 整卡 / 类目字典 ------------------------------ */
  upsertCard(card: {
    shopCode: string;
    productId: string;
    offerId: string;
    descriptionCategoryId: string;
    typeId: string;
    primaryImage: string;
    images: string[];
    attributes: unknown;
    payload: unknown;
  }) {
    this.db
      .prepare(
        `INSERT INTO product_cards (shop_code,product_id,offer_id,description_category_id,type_id,
           primary_image,images_json,attributes_json,payload_json,fetched_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(shop_code,product_id) DO UPDATE SET offer_id=excluded.offer_id,
           description_category_id=excluded.description_category_id, type_id=excluded.type_id,
           primary_image=excluded.primary_image, images_json=excluded.images_json,
           attributes_json=excluded.attributes_json, payload_json=excluded.payload_json,
           fetched_at=excluded.fetched_at`,
      )
      .run(
        card.shopCode,
        card.productId,
        card.offerId,
        card.descriptionCategoryId,
        card.typeId,
        card.primaryImage,
        toJson(card.images),
        toJson(card.attributes),
        toJson(card.payload),
        nowIso(),
      );
  }

  getCard(shopCode: string, productId: string) {
    const row = this.db
      .prepare('SELECT * FROM product_cards WHERE shop_code=? AND product_id=?')
      .get(shopCode, productId) as
      | {
          shop_code: string;
          product_id: string;
          offer_id: string | null;
          description_category_id: string | null;
          type_id: string | null;
          primary_image: string | null;
          images_json: string | null;
          attributes_json: string | null;
          payload_json: string;
          fetched_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      ...row,
      images: fromJson<string[]>(row.images_json, []),
      attributes: fromJson<Array<{ id: number; complexId: number; values: Array<{ dictionaryValueId: number; value: string }> }>>(
        row.attributes_json,
        [],
      ),
      payload: fromJson<Record<string, unknown>>(row.payload_json, {}),
    };
  }

  countCards(shopCode: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM product_cards WHERE shop_code=?')
      .get(shopCode) as { c: number } | undefined;
    return row ? Number(row.c) : 0;
  }

  /** 尚未抓取整卡的商品 id（用于增量补齐） */
  productIdsWithoutCard(shopCode: string, limit: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT p.product_id FROM products p
         LEFT JOIN product_cards c ON c.shop_code=p.shop_code AND c.product_id=p.product_id
         WHERE p.shop_code=? AND c.product_id IS NULL AND (p.archived IS NULL OR p.archived=0)
         ORDER BY p.product_id LIMIT ?`,
      )
      .all(shopCode, limit) as Array<{ product_id: string }>;
    return rows.map((r) => r.product_id);
  }

  upsertCategoryAttributes(
    shopCode: string,
    descriptionCategoryId: string,
    typeId: string,
    rows: Array<{
      id: number;
      name: string;
      type: string;
      isRequired: boolean;
      isCollection: boolean;
      maxValueCount: number;
      dictionaryId: number;
      raw: unknown;
    }>,
  ) {
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO category_attributes (shop_code,description_category_id,type_id,attribute_id,name,type,
         is_required,is_collection,max_value_count,dictionary_id,payload_json,synced_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(shop_code,description_category_id,type_id,attribute_id) DO UPDATE SET
         name=excluded.name, type=excluded.type, is_required=excluded.is_required,
         is_collection=excluded.is_collection, max_value_count=excluded.max_value_count,
         dictionary_id=excluded.dictionary_id, payload_json=excluded.payload_json, synced_at=excluded.synced_at`,
    );
    for (const r of rows) {
      stmt.run(
        shopCode,
        descriptionCategoryId,
        typeId,
        r.id,
        r.name,
        r.type,
        r.isRequired ? 1 : 0,
        r.isCollection ? 1 : 0,
        r.maxValueCount,
        r.dictionaryId,
        toJson(r.raw),
        ts,
      );
    }
  }

  listCategoryAttributes(shopCode: string, descriptionCategoryId: string, typeId: string) {
    return this.db
      .prepare(
        `SELECT * FROM category_attributes
         WHERE shop_code=? AND description_category_id=? AND type_id=? ORDER BY is_required DESC, attribute_id`,
      )
      .all(shopCode, descriptionCategoryId, typeId) as Array<{
      attribute_id: number;
      name: string | null;
      type: string | null;
      is_required: number;
      is_collection: number;
      max_value_count: number | null;
      dictionary_id: number;
      synced_at: string;
    }>;
  }

  replaceCategoryAttributeValues(
    shopCode: string,
    descriptionCategoryId: string,
    typeId: string,
    attributeId: number,
    values: Array<{ id: number; value: string; info: string; picture: string }>,
  ) {
    const ts = nowIso();
    this.db
      .prepare(
        'DELETE FROM category_attribute_values WHERE shop_code=? AND description_category_id=? AND type_id=? AND attribute_id=?',
      )
      .run(shopCode, descriptionCategoryId, typeId, attributeId);
    const stmt = this.db.prepare(
      `INSERT INTO category_attribute_values (shop_code,description_category_id,type_id,attribute_id,value_id,value,info,picture,synced_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(shop_code,description_category_id,type_id,attribute_id,value_id) DO UPDATE SET
         value=excluded.value, info=excluded.info, picture=excluded.picture, synced_at=excluded.synced_at`,
    );
    for (const v of values) {
      stmt.run(shopCode, descriptionCategoryId, typeId, attributeId, v.id, v.value, v.info, v.picture, ts);
    }
  }

  listCategoryAttributeValues(
    shopCode: string,
    descriptionCategoryId: string,
    typeId: string,
    attributeId: number,
    q?: string,
    limit = 50,
  ) {
    if (q) {
      return this.db
        .prepare(
          `SELECT value_id,value,info FROM category_attribute_values
           WHERE shop_code=? AND description_category_id=? AND type_id=? AND attribute_id=? AND value LIKE ?
           ORDER BY value LIMIT ?`,
        )
        .all(shopCode, descriptionCategoryId, typeId, attributeId, `%${q}%`, Math.min(limit, 500)) as Array<{
        value_id: number;
        value: string;
        info: string | null;
      }>;
    }
    return this.db
      .prepare(
        `SELECT value_id,value,info FROM category_attribute_values
         WHERE shop_code=? AND description_category_id=? AND type_id=? AND attribute_id=?
         ORDER BY value LIMIT ?`,
      )
      .all(shopCode, descriptionCategoryId, typeId, attributeId, Math.min(limit, 500)) as Array<{
      value_id: number;
      value: string;
      info: string | null;
    }>;
  }

  /** 按字典 value_id 精确查一条取值（大字典不能靠分页扫描，如品牌有 130 万+ 条） */
  getCategoryAttributeValue(
    shopCode: string,
    descriptionCategoryId: string,
    typeId: string,
    attributeId: number,
    valueId: number,
  ) {
    const row = this.db
      .prepare(
        `SELECT value_id,value,info FROM category_attribute_values
         WHERE shop_code=? AND description_category_id=? AND type_id=? AND attribute_id=? AND value_id=?`,
      )
      .get(shopCode, descriptionCategoryId, typeId, attributeId, valueId) as
      | { value_id: number; value: string; info: string | null }
      | undefined;
    return row;
  }

  countCategoryAttributeValues(
    shopCode: string,
    descriptionCategoryId: string,
    typeId: string,
    attributeId: number,
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM category_attribute_values
         WHERE shop_code=? AND description_category_id=? AND type_id=? AND attribute_id=?`,
      )
      .get(shopCode, descriptionCategoryId, typeId, attributeId) as { c: number } | undefined;
    return row ? Number(row.c) : 0;
  }

  replaceProductWarehouses(
    shopCode: string,
    productId: string,
    warehouses: Array<{ warehouseId: number; present: number; reserved: number }>,
  ) {
    const ts = nowIso();
    this.db
      .prepare('DELETE FROM product_warehouses WHERE shop_code=? AND product_id=?')
      .run(shopCode, productId);
    const stmt = this.db.prepare(
      `INSERT INTO product_warehouses (shop_code,product_id,warehouse_id,present,reserved,updated_at)
       VALUES (?,?,?,?,?,?)`,
    );
    for (const w of warehouses) {
      stmt.run(shopCode, productId, w.warehouseId, w.present, w.reserved, ts);
    }
  }

  listWarehouses(shopCode: string) {
    return this.db
      .prepare(
        `SELECT warehouse_id, COUNT(*) AS products, SUM(COALESCE(present,0)) AS present
         FROM product_warehouses WHERE shop_code=? GROUP BY warehouse_id ORDER BY products DESC`,
      )
      .all(shopCode) as Array<{ warehouse_id: number; products: number; present: number }>;
  }

  /** 商品分布最多的「类目/类型」组合（用于按需同步属性字典） */
  listCategoryPairs(shopCode: string, limit = 10) {
    return this.db
      .prepare(
        `SELECT description_category_id, type_id, COUNT(*) AS products FROM products
         WHERE shop_code=? AND description_category_id IS NOT NULL AND description_category_id<>''
           AND type_id IS NOT NULL AND type_id<>''
         GROUP BY description_category_id, type_id ORDER BY products DESC LIMIT ?`,
      )
      .all(shopCode, Math.max(1, limit)) as Array<{
      description_category_id: string;
      type_id: string;
      products: number;
    }>;
  }

  /* ------------------------------ 诊断问题 ------------------------------ */
  replaceIssues(shopCode: string, productId: string, issues: IssueRow[]) {
    const ts = nowIso();
    this.db
      .prepare('DELETE FROM product_issues WHERE shop_code=? AND product_id=?')
      .run(shopCode, productId);
    const stmt = this.db.prepare(
      `INSERT INTO product_issues (shop_code,product_id,code,severity,field,message,evidence,detected_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    for (const i of issues) {
      stmt.run(
        shopCode,
        productId,
        i.code,
        i.severity,
        i.field ?? null,
        i.message,
        i.evidence ?? null,
        ts,
      );
    }
  }

  listIssues(shopCode: string, productId: string) {
    return this.db
      .prepare(
        'SELECT code,severity,field,message,evidence,detected_at FROM product_issues WHERE shop_code=? AND product_id=? ORDER BY severity DESC',
      )
      .all(shopCode, productId) as Array<{
      code: string;
      severity: string;
      field: string | null;
      message: string;
      evidence: string | null;
      detected_at: string;
    }>;
  }

  issueSummary(shopCode: string): Array<{ code: string; severity: string; count: number }> {
    return this.db
      .prepare(
        `SELECT code, severity, COUNT(*) AS count FROM product_issues WHERE shop_code=?
         GROUP BY code, severity ORDER BY count DESC`,
      )
      .all(shopCode) as Array<{ code: string; severity: string; count: number }>;
  }

  productsWithIssues(shopCode: string, limit = 200): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT product_id FROM product_issues WHERE shop_code=? AND severity IN ('high','medium') LIMIT ?`,
      )
      .all(shopCode, limit) as Array<{ product_id: string }>;
    return rows.map((r) => r.product_id);
  }

  /* ------------------------------ 同步状态 ------------------------------ */
  getSyncState(shopCode: string, kind: string) {
    return this.db
      .prepare('SELECT * FROM sync_state WHERE shop_code=? AND kind=?')
      .get(shopCode, kind) as
      | {
          shop_code: string;
          kind: string;
          cursor: string | null;
          processed: number;
          total: number | null;
          status: string;
          error: string | null;
          started_at: string | null;
          updated_at: string;
        }
      | undefined;
  }

  saveSyncState(state: {
    shopCode: string;
    kind: string;
    cursor: string | null;
    processed: number;
    total: number | null;
    status: string;
    error?: string | null;
  }) {
    const existing = this.getSyncState(state.shopCode, state.kind);
    this.db
      .prepare(
        `INSERT INTO sync_state (shop_code,kind,cursor,processed,total,status,error,started_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(shop_code,kind) DO UPDATE SET cursor=excluded.cursor, processed=excluded.processed,
           total=excluded.total, status=excluded.status, error=excluded.error, updated_at=excluded.updated_at`,
      )
      .run(
        state.shopCode,
        state.kind,
        state.cursor,
        state.processed,
        state.total,
        state.status,
        state.error ?? null,
        existing?.started_at ?? nowIso(),
        nowIso(),
      );
  }

  /* ------------------------------ 探测结果 ------------------------------ */
  addProbe(p: {
    shopCode: string;
    endpoint: string;
    ok: boolean;
    status: number;
    latencyMs: number;
    error?: string;
  }) {
    this.db
      .prepare(
        `INSERT INTO api_probes (shop_code,endpoint,ok,status,latency_ms,error,checked_at) VALUES (?,?,?,?,?,?,?)`,
      )
      .run(p.shopCode, p.endpoint, p.ok ? 1 : 0, p.status, p.latencyMs, p.error ?? null, nowIso());
  }

  latestProbes(shopCode: string) {
    return this.db
      .prepare(
        `SELECT p.* FROM api_probes p
         JOIN (SELECT endpoint, MAX(id) AS mid FROM api_probes WHERE shop_code=? GROUP BY endpoint) t
           ON p.id = t.mid
         WHERE p.shop_code=? ORDER BY p.endpoint`,
      )
      .all(shopCode, shopCode) as Array<{
      endpoint: string;
      ok: number;
      status: number;
      latency_ms: number;
      error: string | null;
      checked_at: string;
    }>;
  }

  isEndpointVerified(shopCode: string, endpoint: string): boolean {
    const row = this.db
      .prepare(
        'SELECT ok FROM api_probes WHERE shop_code=? AND endpoint=? ORDER BY id DESC LIMIT 1',
      )
      .get(shopCode, endpoint) as { ok: number } | undefined;
    return Boolean(row && row.ok);
  }

  /* ------------------------------ 任务 / 日志 ------------------------------ */
  createJob(job: {
    id: string;
    shopCode: string | null;
    type: string;
    params: unknown;
    dedupeKey?: string;
    requestedBy?: string;
  }) {
    this.db
      .prepare(
        `INSERT INTO jobs (id,shop_code,type,status,params_json,dedupe_key,created_at,requested_by)
         VALUES (?,?,?,'queued',?,?,?,?)`,
      )
      .run(
        job.id,
        job.shopCode,
        job.type,
        toJson(job.params),
        job.dedupeKey ?? null,
        nowIso(),
        job.requestedBy ?? 'cli',
      );
  }

  getJob(id: string): JobRow | undefined {
    return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as JobRow | undefined;
  }

  listJobs(limit = 50, shopCode?: string): JobRow[] {
    if (shopCode) {
      return this.db
        .prepare('SELECT * FROM jobs WHERE shop_code=? ORDER BY created_at DESC LIMIT ?')
        .all(shopCode, limit) as JobRow[];
    }
    return this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as JobRow[];
  }

  updateJob(
    id: string,
    patch: {
      status?: string;
      progress?: unknown;
      error?: string | null;
      startedAt?: string;
      finishedAt?: string;
    },
  ) {
    const fields: string[] = [];
    const params: (string | null)[] = [];
    if (patch.status !== undefined) {
      fields.push('status=?');
      params.push(patch.status);
    }
    if (patch.progress !== undefined) {
      fields.push('progress_json=?');
      params.push(toJson(patch.progress));
    }
    if (patch.error !== undefined) {
      fields.push('error=?');
      params.push(patch.error);
    }
    if (patch.startedAt !== undefined) {
      fields.push('started_at=?');
      params.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      fields.push('finished_at=?');
      params.push(patch.finishedAt);
    }
    if (fields.length === 0) return;
    params.push(id);
    this.db.prepare(`UPDATE jobs SET ${fields.join(', ')} WHERE id=?`).run(...params);
  }

  countRunningJobs(shopCode: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM jobs WHERE shop_code=? AND status IN ('running','queued')")
      .get(shopCode) as { c: number } | undefined;
    return row ? Number(row.c) : 0;
  }

  hasActiveJob(shopCode: string, type: string): boolean {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM jobs WHERE shop_code=? AND type=? AND status IN ('queued','running')",
      )
      .get(shopCode, type) as { c: number } | undefined;
    return Boolean(row && Number(row.c) > 0);
  }

  /** 取出最早排队任务并置为 running（单进程内串行调度） */
  takeNextQueuedJob(): JobRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at ASC LIMIT 1")
      .get() as JobRow | undefined;
    if (!row) return undefined;
    this.db
      .prepare("UPDATE jobs SET status='running', started_at=? WHERE id=? AND status='queued'")
      .run(nowIso(), row.id);
    return { ...row, status: 'running' };
  }

  recoverStaleRunningJobs(): number {
    const res = this.db
      .prepare("UPDATE jobs SET status='failed', error='进程中断，任务已标记失败（可重新提交）' WHERE status='running'")
      .run();
    return Number(res.changes ?? 0);
  }

  addLog(entry: {
    level: string;
    scope: string;
    message: string;
    shopCode?: string | null;
    jobId?: string | null;
    data?: unknown;
  }) {
    this.db
      .prepare(
        'INSERT INTO job_logs (ts,level,shop_code,job_id,scope,message,data_json) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        nowIso(),
        entry.level,
        entry.shopCode ?? null,
        entry.jobId ?? null,
        entry.scope,
        entry.message,
        entry.data === undefined ? null : toJson(entry.data),
      );
  }

  listLogs(params: { shopCode?: string; jobId?: string; level?: string; limit?: number }) {
    const where: string[] = ['1=1'];
    const args: (string | number)[] = [];
    if (params.shopCode) {
      where.push('shop_code=?');
      args.push(params.shopCode);
    }
    if (params.jobId) {
      where.push('job_id=?');
      args.push(params.jobId);
    }
    if (params.level) {
      where.push('level=?');
      args.push(params.level);
    }
    return this.db
      .prepare(
        `SELECT * FROM job_logs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, Math.min(params.limit ?? 100, 1000)) as Array<{
      id: number;
      ts: string;
      level: string;
      shop_code: string | null;
      job_id: string | null;
      scope: string;
      message: string;
      data_json: string | null;
    }>;
  }

  /* ------------------------------ AI 建议 ------------------------------ */
  addSuggestion(s: {
    shopCode: string;
    productId: string;
    kind: string;
    provider: string;
    model?: string;
    source: string;
    payload: unknown;
    risks?: unknown;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO ai_suggestions (shop_code,product_id,kind,provider,model,source,payload_json,risk_json,status,created_at)
         VALUES (?,?,?,?,?,?,?,?, 'pending', ?)`,
      )
      .run(
        s.shopCode,
        s.productId,
        s.kind,
        s.provider,
        s.model ?? null,
        s.source,
        toJson(s.payload),
        toJson(s.risks ?? []),
        nowIso(),
      );
    return Number(res.lastInsertRowid ?? 0);
  }

  getSuggestion(id: number) {
    const row = this.db.prepare('SELECT * FROM ai_suggestions WHERE id=?').get(id) as
      | {
          id: number;
          shop_code: string;
          product_id: string;
          kind: string;
          provider: string;
          model: string | null;
          source: string;
          payload_json: string;
          risk_json: string | null;
          status: string;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return { ...row, payload: fromJson<unknown>(row.payload_json, {}), risks: fromJson<unknown>(row.risk_json, []) };
  }

  listSuggestions(shopCode: string, productId: string) {
    return this.db
      .prepare(
        'SELECT * FROM ai_suggestions WHERE shop_code=? AND product_id=? ORDER BY id DESC LIMIT 20',
      )
      .all(shopCode, productId) as Array<{
      id: number;
      kind: string;
      provider: string;
      source: string;
      status: string;
      payload_json: string;
      risk_json: string | null;
      created_at: string;
    }>;
  }

  markSuggestionUsed(id: number) {
    this.db.prepare("UPDATE ai_suggestions SET status='used' WHERE id=?").run(id);
  }

  /* ------------------------------ 计划 ------------------------------ */
  createPlan(p: {
    shopCode: string;
    kind: string;
    op: string;
    note?: string;
    executable: boolean;
    blockReason?: string;
    createdBy?: string;
    items: Array<{
      productId: string;
      offerId?: string;
      before: unknown;
      after: unknown;
    }>;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO plans (shop_code,kind,status,op,note,item_count,executable,block_reason,created_by,created_at)
         VALUES (?,?,'draft',?,?,?,?,?,?,?)`,
      )
      .run(
        p.shopCode,
        p.kind,
        p.op,
        p.note ?? null,
        p.items.length,
        p.executable ? 1 : 0,
        p.blockReason ?? null,
        p.createdBy ?? 'cli',
        nowIso(),
      );
    const planId = Number(res.lastInsertRowid ?? 0);
    const stmt = this.db.prepare(
      `INSERT INTO plan_items (plan_id,shop_code,product_id,offer_id,before_json,after_json,status)
       VALUES (?,?,?,?,?,?,'pending')`,
    );
    for (const item of p.items) {
      stmt.run(planId, p.shopCode, item.productId, item.offerId ?? null, toJson(item.before), toJson(item.after));
    }
    return planId;
  }

  getPlan(id: number): PlanRow | undefined {
    return this.db.prepare('SELECT * FROM plans WHERE id=?').get(id) as PlanRow | undefined;
  }

  listPlans(limit = 30, shopCode?: string): PlanRow[] {
    if (shopCode) {
      return this.db
        .prepare('SELECT * FROM plans WHERE shop_code=? ORDER BY id DESC LIMIT ?')
        .all(shopCode, limit) as PlanRow[];
    }
    return this.db.prepare('SELECT * FROM plans ORDER BY id DESC LIMIT ?').all(limit) as PlanRow[];
  }

  listPlanItems(planId: number, onlyPending = false): PlanItemRow[] {
    const sql = onlyPending
      ? "SELECT * FROM plan_items WHERE plan_id=? AND status IN ('pending','failed','validated') ORDER BY id"
      : 'SELECT * FROM plan_items WHERE plan_id=? ORDER BY id';
    return this.db.prepare(sql).all(planId) as PlanItemRow[];
  }

  updatePlan(
    id: number,
    patch: {
      status?: string;
      approvedBy?: string;
      executedAt?: string;
      mode?: string;
      blockReason?: string | null;
    },
  ) {
    const fields: string[] = [];
    const args: (string | null)[] = [];
    if (patch.status !== undefined) {
      fields.push('status=?');
      args.push(patch.status);
    }
    if (patch.approvedBy !== undefined) {
      fields.push('approved_by=?, approved_at=?');
      args.push(patch.approvedBy, nowIso());
    }
    if (patch.executedAt !== undefined) {
      fields.push('executed_at=?');
      args.push(patch.executedAt);
    }
    if (patch.mode !== undefined) {
      fields.push('mode=?');
      args.push(patch.mode);
    }
    if (patch.blockReason !== undefined) {
      fields.push('block_reason=?');
      args.push(patch.blockReason);
    }
    if (fields.length === 0) return;
    args.push(String(id));
    this.db.prepare(`UPDATE plans SET ${fields.join(', ')} WHERE id=?`).run(...args);
  }

  updatePlanItem(
    id: number,
    patch: {
      status?: string;
      error?: string | null;
      result?: unknown;
      verified?: boolean;
      appliedAt?: string;
      after?: unknown;
    },
  ) {
    const fields: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      fields.push('status=?');
      args.push(patch.status);
    }
    if (patch.error !== undefined) {
      fields.push('error=?');
      args.push(patch.error);
    }
    if (patch.result !== undefined) {
      fields.push('result_json=?');
      args.push(toJson(patch.result));
    }
    if (patch.verified !== undefined) {
      fields.push('verified=?');
      args.push(patch.verified ? 1 : 0);
    }
    if (patch.appliedAt !== undefined) {
      fields.push('applied_at=?');
      args.push(patch.appliedAt);
    }
    if (patch.after !== undefined) {
      fields.push('after_json=?');
      args.push(toJson(patch.after));
    }
    if (fields.length === 0) return;
    args.push(id);
    this.db.prepare(`UPDATE plan_items SET ${fields.join(', ')} WHERE id=?`).run(...args);
  }

  planItemStats(planId: number) {
    return this.db
      .prepare('SELECT status, COUNT(*) AS c FROM plan_items WHERE plan_id=? GROUP BY status')
      .all(planId) as Array<{ status: string; c: number }>;
  }

  /* ------------------------------ 定时任务 ------------------------------ */
  listSchedules(): ScheduleRow[] {
    return this.db.prepare('SELECT * FROM schedules ORDER BY id').all() as ScheduleRow[];
  }

  upsertSchedule(s: {
    id?: number;
    name: string;
    jobType: string;
    shopCode: string;
    params: unknown;
    intervalMinutes: number;
    enabled: boolean;
  }): number {
    if (s.id) {
      this.db
        .prepare(
          `UPDATE schedules SET name=?, job_type=?, shop_code=?, params_json=?, interval_minutes=?, enabled=? WHERE id=?`,
        )
        .run(
          s.name,
          s.jobType,
          s.shopCode,
          toJson(s.params),
          s.intervalMinutes,
          s.enabled ? 1 : 0,
          s.id,
        );
      return s.id;
    }
    const res = this.db
      .prepare(
        `INSERT INTO schedules (name,job_type,shop_code,params_json,interval_minutes,enabled,next_run_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        s.name,
        s.jobType,
        s.shopCode,
        toJson(s.params),
        s.intervalMinutes,
        s.enabled ? 1 : 0,
        new Date(Date.now() + s.intervalMinutes * 60000).toISOString(),
      );
    return Number(res.lastInsertRowid ?? 0);
  }

  markScheduleRun(id: number, jobId: string, nextRunAt: string) {
    this.db
      .prepare('UPDATE schedules SET last_run_at=?, last_job_id=?, next_run_at=? WHERE id=?')
      .run(nowIso(), jobId, nextRunAt, id);
  }

  setScheduleEnabled(id: number, enabled: boolean) {
    this.db.prepare('UPDATE schedules SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
  }

  deleteSchedule(id: number) {
    this.db.prepare('DELETE FROM schedules WHERE id=?').run(id);
  }

  /* ------------------------------ 报告 / 设置 ------------------------------ */
  addReport(shopCode: string, kind: string, period: string, payload: unknown) {
    this.db
      .prepare('INSERT INTO reports (shop_code,kind,period,payload_json,created_at) VALUES (?,?,?,?,?)')
      .run(shopCode, kind, period, toJson(payload), nowIso());
  }

  listReports(shopCode: string, limit = 20) {
    return this.db
      .prepare('SELECT * FROM reports WHERE shop_code=? ORDER BY id DESC LIMIT ?')
      .all(shopCode, limit) as Array<{
      id: number;
      shop_code: string;
      kind: string;
      period: string;
      payload_json: string;
      created_at: string;
    }>;
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string) {
    this.db
      .prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }
}

/** 轻量内容哈希（FNV-1a），仅用于判断商品字段是否变化 */
export function hashCode(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
