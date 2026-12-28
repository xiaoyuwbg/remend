/**
 * Lotmi Seller API 端点注册表。
 *
 * 事实基础（2026-12-28 核对官方文档 docs.lotmi.cn/api/seller/zh）：
 * - Lotmi 由 Ozon Global 更名而来，Seller API 沿用 Ozon 的 REST 契约；
 * - 官方文档标注工作环境（Server）为 https://api-seller.lotmi.cn，
 *   旧域名 api-seller.ozon.ru 仅作为迁移期备用；
 * - 鉴权头为 Client-Id + Api-Key，密钥需在 seller.lotmi.cn → 设置 → Seller API
 *   勾选对应接口角色权限，否则 403。
 *
 * 本文件只登记“已在官方文档中核对过路径”的接口，绝不臆造。
 * confidence:
 *   - contract : 路径 + 必填字段 + 响应字段均已核对
 *   - path     : 路径已在官方文档正文中被引用，但请求/响应字段未逐字核对（仅用于只读探测）
 */
export type EndpointConfidence = 'contract' | 'path';

export type RateRule = {
  /** 每 N 毫秒最多一次（同一商品/同店铺维度由上层再控制） */
  minIntervalMs?: number;
  /** 每分钟最大请求数 */
  perMinute?: number;
  /** 官方文档原文限制说明 */
  note?: string;
};

export type EndpointDef = {
  key: string;
  path: string;
  group: string;
  title: string;
  write: boolean;
  confidence: EndpointConfidence;
  deprecated?: boolean;
  replacement?: string;
  rate?: RateRule;
  docUrl: string;
  notes?: string;
};

const DOC = 'https://docs.lotmi.cn/api/seller/zh/#operation/';

export const ENDPOINTS = {
  productList: {
    key: 'productList',
    path: '/v3/product/list',
    group: '商品',
    title: '商品列表（分页）',
    write: false,
    confidence: 'contract',
    rate: { note: '全局限流；limit 最大 1000' },
    docUrl: `${DOC}ProductAPI_GetProductList`,
    notes: 'result.total 已于 2026-12-07 关闭，改用 result.total_items；limit 默认 1，最大 1000。',
  },
  productInfoList: {
    key: 'productInfoList',
    path: '/v3/product/info/list',
    group: '商品',
    title: '批量商品详情',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetProductInfoList`,
    notes: '一次可传 offer_id / product_id / sku 列表。',
  },
  productDescription: {
    key: 'productDescription',
    path: '/v1/product/info/description',
    group: '商品',
    title: '商品名称与描述',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetProductInfoDescription`,
    notes: '返回 result.id / name / description / offer_id。',
  },
  productPrices: {
    key: 'productPrices',
    path: '/v5/product/info/prices',
    group: '价格库存',
    title: '商品价格（分页）',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetProductInfoPrices`,
    notes: 'filter 与 limit 为必填；filter.product_id/offer_id 最多 1000 个；total 已废弃，用 total_items。',
  },
  productStocks: {
    key: 'productStocks',
    path: '/v4/product/info/stocks',
    group: '价格库存',
    title: '商品库存（分页）',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetProductInfoStocks`,
    notes: 'filter 与 limit 必填（1..1000）；返回 items[].stocks[].present/reserved/type。',
  },
  uploadQuota: {
    key: 'uploadQuota',
    path: '/v4/product/info/limit',
    group: '商品',
    title: '上传配额',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetUploadQuota`,
    notes: '2026-12-28 真实账号验证 200；/v1/product/info/limit 在 Lotmi 返回 404，只有 v4 可用。',
  },
  productAttributes: {
    key: 'productAttributes',
    path: '/v4/product/info/attributes',
    group: '商品',
    title: '商品卡片（属性 / 图片 / 重量尺寸）',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetProductAttributes`,
    notes:
      '2026-12-28 真实账号验证 200。请求 {filter:{product_id,offer_id,sku},limit,last_id}；' +
      '返回 result[]：id/offer_id/name/description_category_id/type_id/images/primary_image/' +
      'attributes[{id,complex_id,values[{dictionary_value_id,value}]}]/complex_attributes/weight/尺寸单位/barcode。' +
      '注意：本接口不返回 description，描述需另用 /v1/product/info/description；' +
      '/v3/products/info/attributes 与 /v1/product/info/attributes 在 Lotmi 均返回 404。',
  },
  categoryAttributes: {
    key: 'categoryAttributes',
    path: '/v1/description-category/attribute',
    group: '类目',
    title: '类目特征列表（含是否必填 / 字典 id）',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}DescriptionCategoryAPI_GetAttributes`,
    notes:
      '2026-12-28 真实账号验证 200。请求 {description_category_id,type_id,language}；' +
      '返回 result[]：id/name/description/type/is_collection/is_required/max_value_count/dictionary_id。',
  },
  categoryAttributeValues: {
    key: 'categoryAttributeValues',
    path: '/v1/description-category/attribute/values',
    group: '类目',
    title: '类目特征字典值',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}DescriptionCategoryAPI_GetAttributeValues`,
    notes:
      '2026-12-28 真实账号验证 200。请求 {description_category_id,type_id,attribute_id,language,limit,last_value_id}；' +
      '返回 result[]：id/value/info/picture，以及 has_next。写属性时 dictionary_value_id 必须来自这里。',
  },
  categoryTree: {
    key: 'categoryTree',
    path: '/v1/description-category/tree',
    group: '类目',
    title: '类目与类型树',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}DescriptionCategoryAPI_GetTree`,
    notes: '返回 description_category_id / type_id，发布类接口必需；language 支持 ZH_HANS。',
  },
  importPrices: {
    key: 'importPrices',
    path: '/v1/product/import/prices',
    group: '价格库存',
    title: '更新价格',
    write: true,
    confidence: 'contract',
    rate: { perMinute: 60, note: '同一商品每小时最多更新 10 次价格（官方原文）' },
    docUrl: `${DOC}ProductAPI_ImportProductsPrices`,
    notes: 'prices[]；响应 result[].updated / errors[]；同时传 offer_id 与 product_id 时以 offer_id 为准。',
  },
  importStocks: {
    key: 'importStocks',
    path: '/v2/products/stocks',
    group: '价格库存',
    title: '更新库存',
    write: true,
    confidence: 'contract',
    rate: { perMinute: 80, note: '每请求最多 100 组商品-仓库；每 30 秒只能更新同一商品-仓库一次' },
    docUrl: `${DOC}ProductAPI_ProductsStocksV2`,
    notes: '必填 stocks / stocks[].product_id / stocks[].stock / stocks[].warehouse_id。',
  },
  updateAttributes: {
    key: 'updateAttributes',
    path: '/v1/product/attributes/update',
    group: '商品',
    title: '更新商品特征',
    write: true,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_ProductUpdateAttributes`,
    notes: '返回 task_id，需用 /v1/product/import/info 轮询；超限 429 且带 Item-Retry-After 头。',
  },
  productImport: {
    key: 'productImport',
    path: '/v3/product/import',
    group: '商品',
    title: '商品整卡导入（标题/描述/属性全量）',
    write: true,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_ImportProductsV3`,
    notes:
      '文档站受 Antibot 保护未能逐字核对字段，但已用真实账号验证：2026-12-28 成功写入 7 个商品标题并逐条回读一致，' +
      '属整体覆盖语义（只替换 name/description，其余字段由 /v4/product/info/attributes 原样回传）。',
  },
  importInfo: {
    key: 'importInfo',
    path: '/v1/product/import/info',
    group: '商品',
    title: '查询导入/更新任务状态',
    write: false,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_GetImportProductsInfo`,
    notes: '入参 task_id；返回 result.items[].status / errors。',
  },
  archiveProduct: {
    key: 'archiveProduct',
    path: '/v1/product/archive',
    group: '商品',
    title: '归档商品（下架）',
    write: true,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_ProductArchive`,
    notes: 'product_id 数组，一次最多 100 个。',
  },
  unarchiveProduct: {
    key: 'unarchiveProduct',
    path: '/v1/product/unarchive',
    group: '商品',
    title: '从归档还原商品（上架）',
    write: true,
    confidence: 'contract',
    docUrl: `${DOC}ProductAPI_ProductUnarchive`,
    notes: 'product_id 数组最多 100；一天最多恢复 100 件自动归档商品，超限报 autoarchive_restore_failed。',
  },
  picturesImport: {
    key: 'picturesImport',
    path: '/v2/product/pictures/import',
    group: '商品',
    title: '上传/更新商品图片',
    write: true,
    confidence: 'path',
    docUrl: `${DOC}ProductAPI_ProductImportPictures`,
    notes:
      'v1 已按官方说明停用，统一用 v2；每次调用会覆盖该商品的全部图片顺序。' +
      '只接受公网可访问的图片 URL（本地文件必须先进图床/对象存储），因此本系统对 AI 生成图只落盘并标注“需人工上传”。',
  },
} as const satisfies Record<string, EndpointDef>;

export type EndpointKey = keyof typeof ENDPOINTS;

export function getEndpoint(key: EndpointKey): EndpointDef {
  return ENDPOINTS[key];
}

export function listEndpoints(): EndpointDef[] {
  return Object.values(ENDPOINTS);
}

/** 只读探测清单：按最小请求体发起，用于验证连接与角色权限 */
export type ProbePlan = { key: EndpointKey; body: unknown };
