/**
 * 图片上传（图床）适配层。
 * 平台图片接口只接受公网 https URL，本地生成图必须先上传到对象存储/图床。
 *
 * 支持两种模式（均在 .env 配置，不硬编码任何凭据）：
 *  - s3    : S3 兼容对象存储（AWS S3 / Cloudflare R2 / MinIO / 火山 TOS S3 兼容端点 等），
 *            使用路径风格 + SigV4 签名，仅依赖 node:crypto；
 *  - http  : 自建或用现成的“表单上传”网关（POST multipart，返回 JSON 里的 URL）。
 *
 * 上传后返回的 URL 必须是公网可访问的 https 地址，否则平台仍会拒绝。
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { AppConfig } from '../config/env.ts';

export type ImageHostConfig = AppConfig['imageHost'];

export type UploadResult = { url: string; mode: string; bytes: number; key: string };

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export async function uploadImage(
  cfg: ImageHostConfig,
  filePath: string,
  keyOverride?: string,
): Promise<UploadResult> {
  const body = readFileSync(filePath);
  const ext = extname(filePath).toLowerCase();
  const contentType = MIME[ext] ?? 'application/octet-stream';
  const key = keyOverride ?? `${cfg.pathPrefix}${basename(filePath)}`;

  if (cfg.mode === 's3') return uploadS3(cfg, key, body, contentType);
  if (cfg.mode === 'http') return uploadHttp(cfg, key, body, contentType, basename(filePath));
  throw new Error(`IMG_HOST_MODE=${cfg.mode || '(未配置)'} 不支持：只能填 s3 或 http`);
}

function uploadS3(
  cfg: ImageHostConfig,
  key: string,
  body: Buffer,
  contentType: string,
): Promise<UploadResult> {
  if (!cfg.endpoint || !cfg.bucket || !cfg.accessKey || !cfg.secretKey) {
    throw new Error('S3 模式缺少 IMG_HOST_ENDPOINT / IMG_HOST_BUCKET / ACCESS_KEY / SECRET_KEY');
  }
  const endpoint = new URL(cfg.endpoint);
  const host = endpoint.host;
  // 路径风格：/{bucket}/{key}，兼容 MinIO / R2 / AWS
  const canonicalUri = `/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const url = `${endpoint.origin}${canonicalUri}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${cfg.region || 'us-east-1'}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  let signingKey = hmac(`AWS4${cfg.secretKey}`, dateStamp);
  signingKey = hmac(signingKey, cfg.region || 'us-east-1');
  signingKey = hmac(signingKey, 's3');
  signingKey = hmac(signingKey, 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (cfg.acl) headers['x-amz-acl'] = cfg.acl;
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return fetch(url, {
    method: 'PUT',
    headers,
    body,
  }).then(async (res) => {
    if (!res.ok) throw new Error(`S3 上传失败 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
    return { url: publicUrl(cfg, key), mode: 's3', bytes: body.byteLength, key };
  });
}

async function uploadHttp(
  cfg: ImageHostConfig,
  key: string,
  body: Buffer,
  contentType: string,
  fileName: string,
): Promise<UploadResult> {
  if (!cfg.postUrl) throw new Error('http 模式缺少 IMG_HOST_POST_URL');
  const form = new FormData();
  form.append(cfg.postField || 'file', new Blob([new Uint8Array(body)], { type: contentType }), fileName);
  if (cfg.pathPrefix) form.append('path', cfg.pathPrefix);
  for (const pair of String(cfg.extraFields ?? '').split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    form.append(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  const headers: Record<string, string> = {};
  if (cfg.token) headers[cfg.authHeader || 'Authorization'] = `${cfg.authPrefix ?? ''}${cfg.token}`;
  const res = await fetch(cfg.postUrl, { method: 'POST', headers, body: form });
  const text = await res.text();
  if (!res.ok) throw new Error(`图床上传失败 HTTP ${res.status}：${text.slice(0, 200)}`);

  let url = '';
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    url = String(readPath(parsed, cfg.resultPath || 'url') ?? '');
  } catch {
    url = text.trim();
  }
  if (!/^https:\/\//i.test(url)) {
    throw new Error(`图床返回的不是 https 地址：${url.slice(0, 120) || '(空)'}，请检查 IMG_HOST_RESULT_PATH`);
  }
  return { url, mode: 'http', bytes: body.byteLength, key };
}

function publicUrl(cfg: ImageHostConfig, key: string): string {
  const base = (cfg.publicBase || `${cfg.endpoint}/${cfg.bucket}`).replace(/\/+$/, '');
  const url = `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  if (!/^https:\/\//i.test(url)) {
    throw new Error(`IMG_HOST_PUBLIC_BASE 必须给出公网 https 前缀，当前：${url}`);
  }
  return url;
}

function statSync0(bytes: number): number {
  return bytes;
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}
