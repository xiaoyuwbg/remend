/** SQLite 数据层（Node 内置 node:sqlite，零原生依赖）。 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS shops (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  client_id_masked TEXT NOT NULL,
  base_url TEXT NOT NULL,
  region TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  write_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  sku TEXT,
  name TEXT,
  description TEXT,
  category TEXT,
  category_id TEXT,
  description_category_id TEXT,
  type_id TEXT,
  price TEXT,
  old_price TEXT,
  min_price TEXT,
  currency TEXT,
  stock_present INTEGER,
  stock_reserved INTEGER,
  status TEXT,
  archived INTEGER,
  visible INTEGER,
  image_count INTEGER,
  primary_image TEXT,
  images_json TEXT,
  raw_json TEXT,
  content_hash TEXT,
  api_updated_at TEXT,
  first_seen_at TEXT,
  last_synced_at TEXT,
  detail_synced_at TEXT,
  PRIMARY KEY (shop_code, product_id)
);
CREATE INDEX IF NOT EXISTS idx_products_offer ON products(shop_code, offer_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(shop_code, category_id);
CREATE INDEX IF NOT EXISTS idx_products_status ON products(shop_code, status);
CREATE INDEX IF NOT EXISTS idx_products_synced ON products(shop_code, last_synced_at);
CREATE INDEX IF NOT EXISTS idx_products_name ON products(shop_code, name);

CREATE TABLE IF NOT EXISTS product_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  code TEXT NOT NULL,
  severity TEXT NOT NULL,
  field TEXT,
  message TEXT,
  evidence TEXT,
  detected_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issues_product ON product_issues(shop_code, product_id);
CREATE INDEX IF NOT EXISTS idx_issues_code ON product_issues(shop_code, code);

CREATE TABLE IF NOT EXISTS sync_state (
  shop_code TEXT NOT NULL,
  kind TEXT NOT NULL,
  cursor TEXT,
  processed INTEGER NOT NULL DEFAULT 0,
  total INTEGER,
  status TEXT NOT NULL DEFAULT 'idle',
  error TEXT,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shop_code, kind)
);

CREATE TABLE IF NOT EXISTS api_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_code TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER,
  latency_ms INTEGER,
  error TEXT,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_cards (
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  description_category_id TEXT,
  type_id TEXT,
  primary_image TEXT,
  images_json TEXT,
  attributes_json TEXT,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (shop_code, product_id)
);

CREATE TABLE IF NOT EXISTS category_attributes (
  shop_code TEXT NOT NULL,
  description_category_id TEXT NOT NULL,
  type_id TEXT NOT NULL,
  attribute_id INTEGER NOT NULL,
  name TEXT,
  type TEXT,
  is_required INTEGER NOT NULL DEFAULT 0,
  is_collection INTEGER NOT NULL DEFAULT 0,
  max_value_count INTEGER,
  dictionary_id INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (shop_code, description_category_id, type_id, attribute_id)
);
CREATE INDEX IF NOT EXISTS idx_catattr_required ON category_attributes(shop_code, description_category_id, type_id, is_required);

CREATE TABLE IF NOT EXISTS category_attribute_values (
  shop_code TEXT NOT NULL,
  description_category_id TEXT NOT NULL,
  type_id TEXT NOT NULL,
  attribute_id INTEGER NOT NULL,
  value_id INTEGER NOT NULL,
  value TEXT,
  info TEXT,
  picture TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (shop_code, description_category_id, type_id, attribute_id, value_id)
);
CREATE INDEX IF NOT EXISTS idx_catval_lookup ON category_attribute_values(shop_code, description_category_id, type_id, attribute_id);

CREATE TABLE IF NOT EXISTS product_warehouses (
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  warehouse_id INTEGER NOT NULL,
  present INTEGER,
  reserved INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shop_code, product_id, warehouse_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  shop_code TEXT,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  params_json TEXT,
  progress_json TEXT,
  dedupe_key TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  requested_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_shop ON jobs(shop_code, created_at);

CREATE TABLE IF NOT EXISTS job_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  shop_code TEXT,
  job_id TEXT,
  scope TEXT,
  message TEXT,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_shop ON job_logs(shop_code, ts);
CREATE INDEX IF NOT EXISTS idx_logs_job ON job_logs(job_id);

CREATE TABLE IF NOT EXISTS ai_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  risk_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_suggest_product ON ai_suggestions(shop_code, product_id);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_code TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  op TEXT NOT NULL,
  note TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  executable INTEGER NOT NULL DEFAULT 1,
  block_reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  approved_by TEXT,
  executed_at TEXT,
  mode TEXT
);
CREATE INDEX IF NOT EXISTS idx_plans_shop ON plans(shop_code, created_at);

CREATE TABLE IF NOT EXISTS plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  shop_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  offer_id TEXT,
  before_json TEXT,
  after_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  result_json TEXT,
  verified INTEGER,
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_items_plan ON plan_items(plan_id, status);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  job_type TEXT NOT NULL,
  shop_code TEXT NOT NULL,
  params_json TEXT,
  interval_minutes INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_job_id TEXT
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_code TEXT NOT NULL,
  kind TEXT NOT NULL,
  period TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_shop ON reports(shop_code, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function toJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return 'null';
  }
}

export function fromJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
