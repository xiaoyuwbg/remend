# Lotmi Seller API 契约核对表

> 核对时间：2026-12-28　适用：Lotmi 跨境店铺（原 Ozon Global）
>
> 核对依据：
> 1. **官方接口文档** <https://docs.lotmi.cn/api/seller/zh/>（已用真实浏览器打开核对：工作环境 `api-seller.lotmi.cn`，鉴权头 `Client-Id` / `Api-Key`，侧栏含 `ProductAPI_GetProductList` 等商品接口）
> 2. 官方契约镜像（逐一比对字段与限制）<https://lotmi.dev/seller-api>
> 3. 公开报道确认 Lotmi 由 Ozon Global 更名、后台迁移至 `seller.lotmi.cn`、Seller API 平滑延续
>
> 原则：**只登记核对过的路径**；字段不确定的一律标注为 `path` 级，仅用于只读探测，禁止写入。

---

## 1. 通用规则

| 项 | 事实 |
| --- | --- |
| 网关（官方标注） | **`https://api-seller.lotmi.cn`**（旧域名 `https://api-seller.ozon.ru` 仅迁移期备用；系统内置 `gateway` 命令用同一套凭据核对哪个可用） |
| 方法 | 全部为 `POST`，请求体 `application/json` |
| 鉴权头 | `Client-Id`、`Api-Key` |
| 密钥来源 | `seller.lotmi.cn → 设置 → Seller API`，生成时需勾选接口所属角色权限 |
| 权限错误 | 缺权限返回 `403`；密钥错误返回 `401` |
| 全局限流 | 约 50 rps / Client-Id（本系统默认 5 rps，保守值） |
| 限流响应 | `429` + `Retry-After`（秒）；商品操作类接口另有 `Item-Retry-After`（**分钟**）与 `Item-Rate-Limit-Remaining` |
| 分页风格 | 两套：`last_id`（商品列表）与 `cursor`（价格/库存）；响应同时给 `total_items` |
| 重要变更 | 2026-12-07 起 `result.total` 关闭，改用 `result.total_items`（本系统已按新字段读取） |

---

## 2. 已核对接口

| # | 路径 | 用途 | 读/写 | 等级 | 关键字段与限制 |
| --- | --- | --- | --- | --- | --- |
| 1 | `/v3/product/list` | 商品列表分页 | 读 | contract | 入参 `filter{offer_id,product_id,skus,visibility}`、`last_id`、`limit`（默认 1，**最大 1000**）；出参 `result.items[{product_id,offer_id}]`、`result.last_id`、`result.total_items`。按标识符查询时不需其它参数，单次最多 1000 个 |
| 2 | `/v3/product/info/list` | 批量商品详情 | 读 | contract | 入参 `offer_id[]` / `product_id[]` / `sku[]`（三选一）；出参 `items[]` |
| 3 | `/v1/product/info/description` | 商品名称与描述 | 读 | contract | 入参 `offer_id`（string）或 `product_id`（int64）；出参 `result{id,name,description,offer_id}` |
| 4 | `/v5/product/info/prices` | 商品价格分页 | 读 | contract | **`filter` 与 `limit` 必填**；`filter.offer_id/product_id` 最多 1000 个；`cursor` 翻页；出参 `items`、`cursor`、`total_items` |
| 5 | `/v4/product/info/stocks` | 商品库存分页 | 读 | contract | **`filter` 与 `limit` 必填（1..1000）**；出参 `items[].stocks[]{present,reserved,type,shipment_type,sku,warehouse_ids}`、`total_items` |
| 6 | `/v1/description-category/tree` | 类目与类型树 | 读 | contract | 入参 `language`：`EN`/`RU`/`TR`/`ZH_HANS`；出参 `result[]{description_category_id,category_name,disabled,type_id,type_name,children[]}`；只有末级类目可建品 |
| 7 | `/v4/product/info/limit` | 上传配额 | 读 | contract | 2026-12-28 真实账号返回 200；注意 `/v1/product/info/limit` 在 Lotmi 为 **404** |
| 8 | `/v4/product/info/attributes` | 商品整卡（属性/图片/重量尺寸） | 读 | contract | 2026-12-28 真实账号验证 200。入参 `filter{product_id,offer_id,sku}`、`limit`、`last_id`；出参 `result[]{id,offer_id,name,description_category_id,type_id,images[],primary_image,barcode,color_image,weight,weight_unit,height,width,depth,dimension_unit,attributes[{id,complex_id,values[{dictionary_value_id,value}]}],complex_attributes}`、`total`、`last_id`。**不返回 description**（另用 `/v1/product/info/description`）。`/v3/products/info/attributes`、`/v1/product/info/attributes` 在 Lotmi 均为 **404** |
| 8.1 | `/v1/description-category/attribute` | 类目特征列表 | 读 | contract | 2026-12-28 真实账号验证 200。入参 `description_category_id,type_id,language`；出参 `result[]{id,name,description,type,is_collection,is_required,max_value_count,dictionary_id}` |
| 8.2 | `/v1/description-category/attribute/values` | 类目特征字典值 | 读 | contract | 2026-12-28 真实账号验证 200。入参 `description_category_id,type_id,attribute_id,language,limit,last_value_id`；出参 `result[]{id,value,info,picture}`、`has_next`。**写属性时的 `dictionary_value_id` 只能来自这里** |
| 8.3 | `/v1/warehouse/list` | ~~仓库列表~~ | — | **已确认不可用** | 2026-12-28 真实账号返回 `404 page not found`。`warehouse_id` 改为从 `/v4/product/info/stocks` 的 `stocks[].warehouse_ids` 读取；本店该字段当前为**空数组**（统一 FBS 库存），因此库存计划会被闸门拦下而不是编造仓库号 |
| 9 | `/v1/product/import/prices` | 更新价格 | 写 | contract | `prices[]{offer_id,product_id,price,old_price,min_price,currency_code,vat,net_price,auto_action_enabled,price_strategy_enabled,...}`；**同一商品每小时最多改 10 次**；出参 `result[]{offer_id,product_id,updated,errors[]}`；同时传 offer_id 与 product_id 时以 offer_id 为准；`old_price` 必须大于 `price`；传 0 可重置划线价 |
| 10 | `/v2/products/stocks` | 更新库存 | 写 | contract | **必填** `stocks`、`stocks[].product_id`、`stocks[].stock`、`stocks[].warehouse_id`；单请求最多 **100** 组商品-仓库；单账户 **80 请求/分钟**；同一商品-仓库 **30 秒** 只能更新一次（否则 `TOO_MANY_REQUESTS`）；商品状态需为 `price_sent` 才可设可用性 |
| 11 | `/v1/product/attributes/update` | 更新商品特征 | 写 | contract | 入参 `items`；出参 `task_id`，需用 `/v1/product/import/info` 轮询；**已填写特征无法删除**；需全量更新特征时改用 `/v3/product/import`；超限 `429` 且带 `Item-Retry-After`（分钟） |
| 12 | `/v1/product/import/info` | 查询导入/更新任务状态 | 读 | contract | 入参 `task_id`；出参 `result.items[]{status,errors}` |
| 13 | `/v1/product/archive` | 归档（下架） | 写 | contract | `product_id[]`，单次最多 100 |
| 14 | `/v1/product/unarchive` | 从归档还原（上架） | 写 | contract | `product_id[]` 最多 100；**一天最多恢复 100 件自动归档商品**，超限报 `autoarchive_restore_failed`；限额在莫斯科时间 03:00 重置；手动归档不受此限 |
| 15 | `/v3/product/import` | 商品整卡导入（全量字段） | 写 | **path** | 官方在“更新商品特征”说明中引用；需具备类目必填属性。**本系统的组包策略**：先用 `/v4/product/info/attributes` 取真实卡片，只替换 `name`/`description`，其余字段（属性、图片、重量尺寸、类目）原样回传，并回传当前价格；提交前强制校验 `description_category_id`/`type_id`/`attributes`/`images` 均非空。仍需 `SAFETY_ALLOW_ADVANCED_IMPORT=1` + 单商品 test 模式 |
| 16 | `/v2/product/pictures/import` | 上传/更新商品图片 | 写 | **path** | `/v1/product/pictures/import` 已于 **2026-10-01 停用**，官方要求切 v2；单商品最多 30 张；**每次调用覆盖全部图片顺序**；只接受公网 https URL，本地生成图必须先上传图床。请求/响应字段未逐字核对，故执行需 `SAFETY_ALLOW_UNVERIFIED_WRITE=1` |

> `contract` = 路径 + 必填字段 + 响应字段均已核对；`path` = 路径已在官方文档正文中确认，但请求/响应字段未逐字核对。

---

## 3. 尚未纳入（不做任何假设）

| 能力 | 未纳入原因 | 需要你确认的信息 |
| --- | --- | --- |
| 类目属性字典（`/v1/description-category/attribute`、`.../attribute/values`） | 未逐一核对路径与字典字段，盲目使用会导致 400 或写错属性 | 官方文档中这两个接口的完整请求/响应示例；你的类目 `description_category_id`/`type_id` |
| 商品属性读取（`/v1/product/info/attributes`） | 同上 | 同上 |
| 多国站点差异化价格/库存（10 国） | 不清楚是否需要按国家维度传参 | 平台是否支持按国家设置价格/库存；对应接口与字段 |
| 图片生成 / 素材托管 | 未配置图像服务；且图片上传接口字段未核对 | 你希望使用的图像服务；以及是否已核对 v2 图片接口 |
| 促销/活动报名、评价、财务结算 | 与本 MVP 目标无关，且字段多、风险高 | 后续迭代再评估 |

---

## 4. 需要你补充的资料（按优先级）

1. **两家店铺的 API 凭据**（只填进本地 `.env`，不要发聊天）：`Client-Id` + `Api-Key`，并确认已在后台勾选「商品读取 / 价格 / 库存 / 类目」等所需权限。
2. **网关域名已确认**：官方文档标注 `api-seller.lotmi.cn`。执行 `node src/main.ts gateway --shop all`，确认你的 Key 在该域名返回 200；若只有旧域名可用，请告知，我会把 `BASE_URL` 与迁移说明一并调整。
3. **权限矩阵截图或说明**：哪些 Key 具备写权限（价格/库存/归档），以便决定是否开启 `WRITE_ENABLED`。
4. **1 个用于试运行的真实 `offer_id`**（或 `product_id`），用于先做单条闭环验证（改价或改库存），确认无误后再放量。
5. **`/v3/product/import` 的官方请求示例**（含 `description_category_id`、`type_id`、`attributes`、`images`、`price` 等完整字段）：这是解锁“AI 生成标题/描述直接批量写入”的前置条件。
6. **类目属性字典接口的官方示例**：用于解锁“属性补全建议 → 批量写入”。
7. **图片上传接口 v2 的官方请求示例**：用于解锁图片工作流。

---

## 5. 本系统的执行边界（代码强制）

- 写接口必须 `confidence: 'contract'`，否则需显式 `SAFETY_ALLOW_UNVERIFIED_WRITE=1`。
- `plan.executable=false` 的计划无法审核、无法执行（整卡导入、属性更新默认如此）。
- `test` 模式硬上限 `SAFETY_MAX_TEST_ITEMS`（默认 5）；`live` 硬上限 `SAFETY_MAX_LIVE_ITEMS`（默认 50）；超限直接拒绝。
- `live` 需确认令牌 `LIVE-<planId>`。
- 每批次执行前检查紧急停止（`data/STOP` 文件或 `kill_switch` 设置）。
- 执行后回读校验：价格、库存、归档状态、标题/描述；属性更新因缺少稳定回读接口，明确标记“未校验”。
