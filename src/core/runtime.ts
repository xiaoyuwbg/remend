/** 运行时容器：把配置、数据库、日志、客户端、AI、紧急停止开关拼装在一起。 */
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppConfig } from '../config/env.ts';
import { maskSecret } from '../config/env.ts';
import { openDb, type Db } from '../db/db.ts';
import { Repo } from '../db/repo.ts';
import { createLogger, type Logger } from './logger.ts';
import { LotmiClient } from '../api/client.ts';
import { createAiProvider, type AiProvider } from '../ai/provider.ts';

export type Runtime = {
  config: AppConfig;
  db: Db;
  repo: Repo;
  logger: Logger;
  ai: AiProvider;
  clientFor: (shopCode: string) => LotmiClient;
  shouldStop: () => boolean;
  requestStop: (reason: string) => void;
  clearStop: () => void;
};

export function createRuntime(config: AppConfig, opts: { silent?: boolean } = {}): Runtime {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = openDb(config.dbPath);
  const repo = new Repo(db);
  const secrets = config.shops.flatMap((s) => [s.apiKey, s.clientId]).concat([config.ai.apiKey]);
  const logger = createLogger({
    repo,
    level: config.logLevel,
    logDir: config.logDir,
    secrets,
    silent: opts.silent,
  });

  for (const shop of config.shops) {
    repo.upsertShop({
      code: shop.code,
      name: shop.name,
      clientIdMasked: maskSecret(shop.clientId),
      baseUrl: shop.baseUrl,
      region: shop.region,
      enabled: shop.enabled,
      writeEnabled: shop.writeEnabled,
    });
  }

  const stopFile = join(dirname(config.dbPath), 'STOP');

  const clients = new Map<string, LotmiClient>();
  const clientFor = (shopCode: string): LotmiClient => {
    const key = shopCode.toLowerCase();
    const cached = clients.get(key);
    if (cached) return cached;
    const shop = config.shops.find((s) => s.code.toLowerCase() === key);
    if (!shop) throw new Error(`未找到店铺 ${shopCode}，请检查 LOTMI_SHOPS 与 LOTMI_SHOP_*_CODE`);
    const client = new LotmiClient(shop, {
      timeoutMs: config.requestTimeoutMs,
      rateLimitRps: config.rateLimitRps,
      maxRetries: config.maxRetries,
      logger: (entry) => logger[entry.level](`api:${shop.code}`, entry.message, entry.data),
    });
    clients.set(key, client);
    return client;
  };

  const shouldStop = (): boolean => {
    try {
      if (existsSync(stopFile)) return true;
      return repo.getSetting('kill_switch') === 'on';
    } catch {
      return false;
    }
  };

  const requestStop = (reason: string) => {
    try {
      mkdirSync(dirname(stopFile), { recursive: true });
      writeFileSync(stopFile, `${new Date().toISOString()} ${reason}\n`, 'utf8');
    } catch {
      /* 忽略 */
    }
    repo.setSetting('kill_switch', 'on');
    logger.warn('system', `紧急停止已开启：${reason}`);
  };

  const clearStop = () => {
    try {
      if (existsSync(stopFile)) rmSync(stopFile);
    } catch {
      /* 忽略 */
    }
    repo.setSetting('kill_switch', 'off');
    logger.info('system', '紧急停止已解除');
  };

  return {
    config,
    db,
    repo,
    logger,
    ai: createAiProvider(config.ai),
    clientFor,
    shouldStop,
    requestStop,
    clearStop,
  };
}
