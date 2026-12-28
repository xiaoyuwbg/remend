# Lotmi 双店铺自动化运营系统（MVP）

面向 Lotmi（原 Ozon Global）跨境店铺的可运行自动化系统：**商品同步 → 体检 → AI 内容建议 → 批量预览 → 人工审核 → 受控执行 → 回读校验 → 定时运营**。

- 零运行时依赖：Node 内置 `node:sqlite` / `node:http` / `fetch`，TypeScript 由 Node 原生类型剥离直接运行，**无需构建、无需编译原生模块**。
- 凭据只从本地 `.env` 读取，日志与界面全程脱敏，仓库中不存在任何密钥。
- 所有写操作默认关闭，必须经过「审核 + 限额 + 三档执行 + 确认令牌」才能触达线上。

---

## 0. 先读这一段：现状与真实性声明

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| 接口契约（路径 / 必填字段 / 分页 / 限流） | ✅ 已核对（文档 + 真实账号只读验证） | 来源见 [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md)，含每个接口的原文限制与 2026-12-28 实机验证结果 |
| 代码链路（探测 → 同步 → 体检 → AI → 计划 → 执行 → 回读） | ✅ 已通过本地 Mock 网关端到端测试 | `npm test` 13 项全过；Mock 严格按已核对契约返回，不伪造“线上成功” |
| 真实账号连通性与角色权限 | ✅ 已用 2 店凭据验证 | `probe` 结果：读接口 **10/10 通过**（含整卡与类目字典）；`/v1/warehouse/list` 在 Lotmi 为 404，已剔除 |
| 改价 / 改库存 / 归档 / 还原 | ✅ 契约已核对，可执行（需显式开启写权限） | 执行后会自动回读平台值比对；库存需 `warehouse_id`，本店平台返回空数组，故库存计划会被拦下 |
| 标题 / 描述更新 | ✅ 已实现（整卡导入） | 只能走 `/v3/product/import`：以真实卡片为基线、只替换 `name`/`description`，其余字段原样回传；需 `SAFETY_ALLOW_ADVANCED_IMPORT=1`，先用 1 个商品 `--mode test` |
| 属性补齐 | ✅ 已实现（字典约束） | 只填「必填 + 平台字典里存在的中性取值」，找不到就进入人工清单，绝不编造；提交时回传完整属性列表 |
| 图片覆盖 | ✅ 已实现（需公网 URL） | `/v2/product/pictures/import` 会覆盖全部图片顺序；只接受 https 公网图，本地图不能直接提交 |
| AI 主图生成 + 自动上传 | ✅ 已实现（豆包 seedream + 图床适配） | `imagegen` 落盘 → `upload` 上传到 S3 兼容对象存储或表单上传网关 → 拿到 https 后再 `plan --kind pictures` 提交。未配置 `IMG_HOST_*` 时只落盘并明确提示人工上传 |
| 定时调度 / 报告 / 紧急停止 | ✅ 已实现并本地验证 | 单进程调度，非分布式 |

> 结论：这是一个**可以真实运行**的系统。凡未在真实账号上验证过的能力，代码里都有闸门拦住并给出原因，不会用模拟数据冒充真实执行结果。

---

## 1. 平台事实（决定架构的关键信息）

- Lotmi 于 2026-12 由 **Ozon Global 更名**而来，中国卖家后台为 `seller.lotmi.cn`。
- **Seller API 沿用 Ozon 的 REST 契约**，官方文档标注的工作环境（网关）为 **`https://api-seller.lotmi.cn`**（旧域名 `api-seller.ozon.ru` 仅作迁移期备用，可用 `LOTMI_SHOP_*_BASE_URL` 覆盖）。
- 鉴权只需两个请求头：`Client-Id` + `Api-Key`；密钥在 `seller.lotmi.cn → 设置 → Seller API` 生成，**必须勾选接口所属角色权限，否则返回 403**。
- 官方接口文档：<https://docs.lotmi.cn/api/seller/zh/>（已实际打开核对：Server=`api-seller.lotmi.cn`，鉴权头 `Client-Id`/`Api-Key`，含 `/v3/product/list` 等商品接口）。

因此本项目的适配层只登记**已核对的真实路径**，并为每个接口标注契约等级（`contract` / `path`），绝不臆造接口。

---

## 2. 目录结构

```
.
├─ package.json               # 脚本与唯一开发依赖 typescript
├─ tsconfig.json              # 仅供类型检查（运行时不编译）
├─ .env.example               # 环境变量模板（复制为 .env 后填真实值）
├─ README.md
├─ docs/
│  └─ API-CONTRACT.md         # 接口契约核对表 + 未验证项 + 需你补充的资料
├─ src/
│  ├─ main.ts                 # CLI 入口（doctor / probe / sync / ai / plan / execute / serve …）
│  ├─ config/env.ts           # 配置与凭据加载、脱敏
│  ├─ core/
│  │  ├─ runtime.ts           # 运行时容器（db + repo + logger + clients + AI + 急停）
│  │  ├─ logger.ts            # 控制台 + SQLite + 文件日志，统一脱敏
│  │  └─ util.ts
│  ├─ api/
│  │  ├─ endpoints.ts         # 端点注册表（含契约等级与官方限制）
│  │  ├─ client.ts            # 统一请求器：鉴权/超时/重试/429/错误归类
│  │  ├─ rateLimiter.ts       # 单店串行 + 最小间隔限流
│  │  └─ products.ts          # 商品域接口封装（读/写）
│  ├─ db/
│  │  ├─ db.ts                # node:sqlite 建库与建表
│  │  └─ repo.ts              # 全部 SQL（商品/问题/同步态/探测/任务/日志/建议/计划/定时/报告）
│  ├─ sync/
│  │  ├─ sync.ts              # 增量同步 + 断点续跑
│  │  └─ cards.ts             # 整卡同步 + 类目属性字典同步
│  ├─ diagnose/rules.ts       # 确定性体检规则
│  ├─ content/build.ts        # 整卡导入 items 构建（只替换 name/description）
│  ├─ attributes/fill.ts      # 必填属性补齐（取值只允许来自平台字典）
│  ├─ ai/
│  │  ├─ prompts.ts           # 提示词链（标题/描述/属性/图片说明，含反编造硬约束）
│  │  ├─ provider.ts          # OpenAI 兼容 + 离线模板（严格标注）
│  │  ├─ image.ts             # 豆包 seedream 主图生成（落盘 + 上传提示）
│  │  └─ optimize.ts          # 事实卡 → 生成 → 确定性护栏 → 落库
│  ├─ batch/
│  │  ├─ plan.ts              # 变更计划（预览/对比/审核/可执行性闸门）
│  │  ├─ execute.ts           # dry_run / test / live + 回读校验
│  │  └─ query.ts             # 筛选条件归一
│  ├─ jobs/
│  │  ├─ queue.ts             # 持久化任务队列（去重/并发/进度/急停）
│  │  ├─ handlers.ts          # probe/sync/diagnose/ai/execute/monitor
│  │  ├─ scheduler.ts         # 定时任务
│  │  ├─ probe.ts             # 只读连接与权限探测
│  │  └─ report.ts            # 运营报告
│  └─ web/
│     ├─ server.ts            # HTTP API + 静态托管
│     └─ public/              # index.html / app.js / styles.css（原生前端，无构建）
├─ tests/
│  ├─ mock-gateway.ts         # 按契约返回的本地 Mock 网关
│  ├─ unit.test.ts            # 单元测试：配置/脱敏/规则/护栏/计划闸门/限流：配置/脱敏/规则/护栏/计划闸门/限流
│  └─ e2e.test.ts             # 端到端：探测→同步→体检→AI→计划→执行→回读
├─ data/                      # SQLite（自动创建，已 gitignore）
└─ logs/                      # 按天日志（已 gitignore）
```

---

## 3. 本地启动（从零到跑通）

### 3.1 环境要求

- Node.js **≥ 22.18**（推荐 24/26；本项目在 Node 26 上实测通过）。用 `node -v` 确认。
- 无需 Python、无需 Docker、无需数据库服务。

```bash
npm install          # 只装 typescript / @types/node（用于类型检查）
npm run doctor       # 环境与配置自检
```

### 3.2 配置凭据（不要把密钥发到任何聊天窗口）

```bash
# Windows PowerShell
Copy-Item .env.example .env
notepad .env
```

在 `.env` 中填写：

```dotenv
LOTMI_SHOP_A_CODE=a
LOTMI_SHOP_A_NAME=店铺A
LOTMI_SHOP_A_CLIENT_ID=你的店铺A_CLIENT_ID
LOTMI_SHOP_A_API_KEY=你的店铺A_API_KEY
LOTMI_SHOP_A_WRITE_ENABLED=0      # 先保持只读

LOTMI_SHOP_B_CODE=b
LOTMI_SHOP_B_NAME=店铺B
LOTMI_SHOP_B_CLIENT_ID=...
LOTMI_SHOP_B_API_KEY=...
LOTMI_SHOP_B_WRITE_ENABLED=0
```

> 安全设计：`.env` 已在 `.gitignore`；日志写入前会替换所有密钥字面量与 `api_key/client_id/authorization` 字段；前端只返回 `****1234` 形式的脱敏值；未配置凭据的店铺会直接拒绝发请求。

### 3.3 校验两个店铺的连接与读取权限

```bash
npm run probe          # 先核对网关，再逐个接口探测（全部只读）
node src/main.ts gateway --shop all   # 仅核对网关域名
```

预期输出（每家店铺一组）：

```
[a] 网关核对（同一套凭据，只读）…
✔ https://api-seller.lotmi.cn      200  87ms  ← 当前配置
✘ https://api-seller.ozon.ru       401  65ms  Client-Id 或 Api-Key 不正确…
```

```
✔ /v3/product/list              200  87ms total_items=3127
✔ /v3/product/info/list         200  65ms
✔ /v1/product/info/description  200  58ms
✔ /v5/product/info/prices       200  71ms
✔ /v4/product/info/stocks       200  66ms
✔ /v1/description-category/tree 200  120ms
...
```

出现 `403` 表示密钥缺少该接口的角色权限：到 `seller.lotmi.cn → 设置 → Seller API` 重新生成/勾选权限。出现 `401` 表示 Client-Id 或 Api-Key 不正确。

### 3.4 小批量同步（务必先 5 条）

```bash
node src/main.ts sync --shop a --max 5
node src/main.ts list --shop a --limit 10
```

确认字段映射无误后，再逐步放大：

```bash
node src/main.ts sync --shop a --max 100
node src/main.ts sync --shop a            # 全量/续跑
```

同步是**增量 + 断点续跑**的：`last_id` 游标每批落库，进程中断后再次执行会从断点继续；已同步且内容未变化的商品会被标记为 `unchanged`，不会重复写库。

### 3.5 AI 生成标题 / 描述建议

```bash
# 方式一：离线模板（不联网，仅验证链路，输出会被标记为“非 AI 生成”）
node src/main.ts ai --shop a --limit 3

# 方式二：接真实模型（推荐）
# .env: AI_PROVIDER=openai / AI_BASE_URL=https://api.openai.com/v1 / AI_API_KEY=... / AI_MODEL=gpt-4o-mini
node src/main.ts ai --shop a --product 123456 --kinds title,description
```

AI 输出必须通过**确定性护栏**：若出现事实中不存在的材质/认证/承诺词或数字，会被标记为高风险并阻止进入可执行计划。

### 3.6 批量预览 → 审核 → 执行

```bash
# 1) 生成计划（只写本地库，不发写请求）
node src/main.ts plan --shop a --kind price --limit 5 --percent -10
node src/main.ts plan-show --plan 1

# 2) 人工审核
node src/main.ts approve --plan 1

# 3) 三档执行
node src/main.ts execute --plan 1 --mode dry_run   # 只校验请求体
node src/main.ts execute --plan 1 --mode test      # 最多 5 条真实提交
node src/main.ts execute --plan 1 --mode live --token LIVE-1   # 正式执行
```

执行完成后会自动**回读平台值**比对，结果写入 `plan_items.verified`，并同步更新本地库；平台回读有秒级延迟时用 `recheck --plan 1` 复核（不发写请求）。

### 3.7 图片生成与上传（没有图床怎么办）

平台图片接口只接受**公网 https URL**，本地文件不能直接提交。三种走法：

| 方案 | 需要什么 | 是否自动 |
| --- | --- | --- |
| 人工上传 | 无（零凭据） | 否，但最稳；`imagegen` 已把图存到 `data/generated/` |
| img.scdn.io（已实测可用） | **无需注册、无需密钥** | 是，`IMG_HOST_MODE=http` + 3 个变量 |
| imgbb / sm.ms 免费图床 | 注册拿免费 API key（无需信用卡） | 是，填 `IMG_HOST_MODE=http` 三四个变量即可 |
| Cloudflare R2 / 火山 TOS / MinIO | 免费额度 + 一组 S3 AccessKey | 是，填 `IMG_HOST_MODE=s3` |

img.scdn.io 的配置（本项目默认值）：

```bash
IMG_HOST_MODE=http
IMG_HOST_POST_URL=https://img.scdn.io/api/v1.php
IMG_HOST_POST_FIELD=image
IMG_HOST_RESULT_PATH=url
```

配置后自检并上传：

```bash
node src/main.ts upload --file data/generated/xxx.png   # 失败会明确报错，不会静默
node src/main.ts plan --kind pictures --product <id> --images "https://..." --append
```

`--append` / `--prepend` 会用平台现有图片自动补齐完整列表——该接口是**整体覆盖**语义，不加这个参数就必须自己给全所有图片，否则会丢图。

> 无论哪种方案，AI 生成图都要**人工核对数量/配件**再上架：实测出现过生成图 8 件、标题写 10 件的情况。

### 3.8 启动 Web 控制台

```bash
npm start     # http://127.0.0.1:8787
```

界面能力：店铺连接状态与接口权限矩阵、商品筛选（标题/offer_id/状态/零库存/价格排序）、商品详情（体检问题 + AI 建议）、计划列表与变更对比、dry_run/test/live 执行、任务队列、定时任务、运行日志、紧急停止按钮。

---

## 4. 五类工作流

| 工作流 | 实现 | 关键约束 |
| --- | --- | --- |
| ① 商品同步与诊断 | `/v3/product/list` 分页 → `/v3/product/info/list` 批量详情 → `/v5/prices` + `/v4/stocks` 合并 → SQLite 增量 upsert；确定性规则体检 | 游标续跑；描述按需读取（避免逐条打接口）；重复标题跨商品检测 |
| ② AI 内容优化 | 事实卡（只来自真实字段）→ 提示词链（标题→描述→属性→图片说明）→ JSON 严格解析 → 护栏 | 禁止编造材质/尺寸/认证/人群；缺失写 `unknowns`；数字必须出现在事实中 |
| ③ 图片与素材 | 输出 `mainImageBrief` / `detailImageBriefs` / `mustPreserve` / `forbiddenChanges` | 未接图像服务；只产出可人工执行的任务说明，保留实物外观与数量 |
| ④ 批量操作 | 计划（预览+前后对比）→ 审核 → dry_run → test → live → 回读校验 | 默认不覆盖全部在售商品；单次上限、确认令牌、店铺写开关三重闸门 |
| ⑤ 监控与调度 | `monitor` 任务生成运营报告；`schedules` 表定时触发；异常写入日志 | 报告只基于已同步的真实字段，不编造 GMV/流量 |

---

## 5. CLI 参考

```bash
node src/main.ts doctor
node src/main.ts endpoints
node src/main.ts probe --shop all
node src/main.ts sync --shop a --max 5 [--restart] [--visibility ALL]
node src/main.ts list --shop a [--q 词] [--status visible] [--zero] [--sort price_asc] [--limit 20]
node src/main.ts detail --shop a --product <product_id>
node src/main.ts ai --shop a [--product id | --limit 5] [--kinds title,description,attributes,image_brief]
node src/main.ts cards --shop b [--product id] [--limit 50] [--desc]     # 整卡基线（改写标题/描述的前置）
node src/main.ts dict --shop b [--limit 5] [--category 86029514 --type 92721]   # 类目属性字典
node src/main.ts attrs --shop b --category <id> --type <id> [--values <attrId> [--q 词]]
node src/main.ts imagegen --shop b --product id [--size 2048x2048] [--extra "要求"]
node src/main.ts upload --file data/generated/<file>.png [--key products/x.png]   # 需配置 IMG_HOST_*
node src/main.ts plan --shop a --kind price|stock|archive|unarchive [--offer A-1] [--limit 5]
                     [--price 1999 | --percent -10] [--stock 100 --warehouse 77]
node src/main.ts plan --shop b --kind content --field title|description [--product id|--limit 5]
                     [--from-suggest | --value "新标题"]
node src/main.ts plan --shop b --kind attributes [--product id|--limit 5] [--set 23272=Стул]
node src/main.ts attrs-report --shop b --limit 50 --out data/attr-choices.csv
node src/main.ts plan --shop b --kind attributes --from-csv data/attr-choices.csv
node src/main.ts plan --shop b --kind pictures --product id --images https://...,https://...
node src/main.ts plans --shop a
node src/main.ts plan-show --plan 1
node src/main.ts approve --plan 1 | reject --plan 1
node src/main.ts execute --plan 1 --mode dry_run|test|live [--token LIVE-1]
node src/main.ts report --shop a
node src/main.ts warehouse --shop a
node src/main.ts schedule-add --shop a --type sync --interval 360 --name 每日同步
node src/main.ts schedule-list
node src/main.ts stop | resume
node src/main.ts serve
```

---

## 6. 安全机制汇总

1. **凭据隔离**：只从 `.env`/环境变量读取；日志与 API 响应脱敏；`.env` 永不入库。
2. **只读优先**：`WRITE_ENABLED=0` 时执行器直接拒绝写操作；`probe` 全为只读请求。
3. **三层审核**：计划生成（不发请求）→ 人工 `approve` → 执行前 `dry_run` 校验请求体。
4. **限额**：`test` ≤ 5 条、`live` ≤ 50 条（可配），超限直接拒绝，强制拆批。
5. **确认令牌**：`live` 必须输入 `LIVE-<planId>`，防止误触。
6. **契约闸门**：仅 `contract` 级接口允许写；`path` 级需显式 `SAFETY_ALLOW_UNVERIFIED_WRITE=1`。
7. **回读校验**：改价/库存/归档/内容均重新读取平台值比对，不一致计入 `verificationFailed`。
8. **紧急停止**：界面按钮 / `node src/main.ts stop` → 写入 `data/STOP` 与 `kill_switch`，队列与同步在下一批次前中断。
9. **任务去重与断点**：同店同类型任务不重复入队；同步游标持久化；失败条目可重新生成计划重试。
10. **AI 护栏**：编造词/数字检测，高风险结果不进入可执行计划。

---

## 7. 已解锁能力与仍需人工确认的部分

| 能力 | 现状 | 边界与操作方式 |
| --- | --- | --- |
| 标题 / 描述写入 | ✅ 已实现（整卡导入） | 平台无独立“改标题”接口。系统先用 `cards` 抓真实卡片，只替换 `name`/`description`，属性/图片/重量/类目/当前价格**原样回传**，提交前强制校验四要素非空。解锁：`SAFETY_ALLOW_ADVANCED_IMPORT=1`；务必 `--mode test` 单商品先跑 |
| 属性写入 | ✅ 已实现（字典约束） | `dict` 同步类目字典 → `plan --kind attributes` 只填「必填 + 字典里存在的中性值」→ 提交完整属性列表 → 回读逐条比对。找不到中性值的必填项只进人工清单：`attrs-report` 导出 CSV（缺哪个特征 + 平台候选值）→ 人工填 `chosen_value` → `plan --kind attributes --from-csv` 回写并逐条校验值在字典内 |
| 属性缺失判定 | ⚠️ 已排除误报 | 「类型」类特征由商品 `type_id` 决定（如 8229 的取值 `97369=储物盒` 恰好等于 `type_id=97369`），接口写入会被平台 `skipped` 且不体现在 attributes 里；已识别并跳过，真实测试 60 个商品均无缺失必填属性 |
| 图片覆盖 | ✅ 已实现 | `/v2/product/pictures/import` 一次一个商品、覆盖全部图片顺序，只接受 https 公网 URL。`SAFETY_ALLOW_UNVERIFIED_WRITE=1` 才能执行（该接口字段契约未逐字核对） |
| 图像生成 | ✅ 已实现（豆包 seedream） | 生成图落盘 `data/generated/`，prompt 只用真实字段 + 现有主图作参考。**平台不接受本地文件**：需人工上传或进图床拿到 https 后再用 `plan --kind pictures` 提交 |
| 库存更新 | ⚠️ 取决于平台返回 | `warehouse_id` 只能来自 `/v4/product/info/stocks` 的 `stocks[].warehouse_ids`；本店该字段为**空数组**，因此计划会被拦下并说明原因，不会编造仓库号 |
| 多国价格/汇率 | 未启用 | 需要平台结算与汇率接口，未验证 |

---

## 8. 常见错误对照

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `401` | Client-Id / Api-Key 错误或失效 | 后台重新生成密钥 |
| `403` | 密钥未勾选该接口所属角色权限 | 后台重新勾选权限后重跑 `probe` |
| `429` + `Item-Retry-After` | 商品操作分钟/日限额 | 系统会自动等待并重试；也可降低 `LOTMI_RATE_LIMIT_RPS` |
| `400 INVALID_ARGUMENT` | 必填字段缺失（如 `warehouse_id`、`limit`） | 看 `plan` 的 `blockReason` 与执行明细里的 `errors` |
| `404 page not found` | 该路径在 Lotmi 上不存在（如 `/v1/warehouse/list`） | 换用已验证路径，见 `docs/API-CONTRACT.md` |
| 400：属性校验失败 | `dictionary_value_id` 不是该类目字典值 | `attrs --values <attrId>` 查本地缓存，或重新 `dict` 同步 |
| 网关连接失败 / TLS 错误 | 域名不对或走错环境 | `node src/main.ts gateway` 核对 `api-seller.lotmi.cn` 与旧域名哪个可用，再改 `BASE_URL` |
| 同步很慢 | 每批次 3 个读接口 + 单店串行限流 | 正常现象；把 `--max` 分批跑，或适度提高 `LOTMI_RATE_LIMIT_RPS`（官方上限约 50 rps，不建议贴顶） |
| AI 全部标红 | 护栏判定编造 | 检查提示词事实卡与商品真实资料；不要为了让 AI“写得好看”而放宽护栏 |

---

## 9. 生产使用建议

- **不要**把 `WEB_HOST` 设为 `0.0.0.0` 直接暴露公网；如需远程访问，请置于反向代理 + 鉴权之后，并设置 `WEB_TOKEN`。
- 单进程调度即可支撑数千商品；多实例部署需把 `jobs` 表替换为外部队列（Redis/DB 行锁），当前实现不做分布式锁。
- 定期备份 `data/lotmi.db`；它为纯本地文件，可直接复制。
- 每次放量前保留 `plan_items` 与 `job_logs`，便于复盘“谁在什么时候改了什么”。

---

## 10. 测试

```bash
npm test         # Mock 网关端到端 + 单元测试（13 项）
npm run typecheck
```

端到端用例覆盖：只读探测 → 3 商品同步 → 体检（空标题/零价格/重复标题）→ 离线 AI 建议与来源标注 → 改价计划（-10%）→ dry_run 不产生写请求 → 未审核被拒 → 审核后 test 真实提交并回读校验 → live 缺令牌被拒 → 归档并回读 → 紧急停止中断同步 → 403 正确归类 → 整卡导入闸门生效。


