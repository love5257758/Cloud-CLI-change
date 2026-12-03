// 与 Oracle 备份存储服务通信：HMAC 签名认证（不在网络上传输任何明文密钥）。
// 签名规则与服务端一致：
//   HMAC-SHA256(secret, `${timestamp}\n${method}\n${pathname}\n${bodySha256}`) → base64url
// pathname 为服务端相对路径（/health、/archives、/archives/<name>），不含 /cloudcli 前缀。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

export function normalizeBase(url) {
  const base = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(base)) throw new Error('服务器地址必须以 http(s):// 开头');
  return base;
}

function signature(secret, method, pathname, bodySha) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', secret).update(`${ts}\n${method}\n${pathname}\n${bodySha}`).digest('base64url');
  return { 'x-cb-timestamp': ts, 'x-cb-signature': sig };
}

function transport(base) {
  return base.startsWith('https:') ? https : http;
}

function requestJson(base, method, pathname, { secret, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base + pathname);
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const bodySha = payload ? crypto.createHash('sha256').update(payload).digest('hex') : EMPTY_SHA;
    const headers = { accept: 'application/json', ...(secret ? signature(secret, method, pathname, bodySha) : {}) };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = transport(base).request(url, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, buf });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function health(base) {
  const res = await requestJson(base, 'GET', '/health', { timeoutMs: 15000 });
  return res.status === 200 && res.json?.ok === true;
}

export async function listArchives(base, secret) {
  const res = await requestJson(base, 'GET', '/archives', { secret });
  if (res.status === 401) throw new Error('服务器认证失败：请检查备份密钥');
  if (res.status !== 200) throw new Error(`获取备份列表失败（HTTP ${res.status}）`);
  return res.json?.archives || [];
}

export function putMeta(base, secret, name, buf) {
  return new Promise((resolve, reject) => {
    const pathname = `/archives/${encodeURIComponent(name)}/meta`;
    const url = new URL(base + pathname);
    const bodySha = crypto.createHash('sha256').update(buf).digest('hex');
    const headers = {
      'content-type': 'application/octet-stream',
      'content-length': String(buf.length),
      'x-cb-sha256': bodySha,
      ...signature(secret, 'PUT', pathname, bodySha),
    };
    const req = transport(base).request(url, { method: 'PUT', headers }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode === 201 ? resolve(true) : reject(new Error(`元数据上传失败（HTTP ${res.statusCode}）`))));
    });
    req.on('error', reject);
    req.end(buf);
  });
}

export function getMeta(base, secret, name) {
  return new Promise((resolve, reject) => {
    const pathname = `/archives/${encodeURIComponent(name)}/meta`;
    const headers = signature(secret, 'GET', pathname, EMPTY_SHA);
    const req = transport(base).request(new URL(base + pathname), { method: 'GET', headers, timeout: 15000 }, (res) => {
      if (res.statusCode === 404) { res.resume(); resolve(null); return; }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`元数据下载失败（HTTP ${res.statusCode}）`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('元数据请求超时')));
    req.on('error', reject);
    req.end();
  });
}

export async function deleteArchive(base, secret, name) {
  const res = await requestJson(base, 'DELETE', `/archives/${encodeURIComponent(name)}`, { secret });
  if (res.status !== 200) throw new Error(`删除失败（HTTP ${res.status}）`);
  return true;
}

export function uploadFile(base, secret, name, filePath, { sha256, size, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const pathname = `/archives/${encodeURIComponent(name)}`;
    const url = new URL(base + pathname);
    const headers = {
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'x-cb-sha256': sha256,
      ...signature(secret, 'PUT', pathname, sha256),
    };
    const req = transport(base).request(url, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        if (res.statusCode === 201) resolve(json);
        else reject(new Error(`上传失败（HTTP ${res.statusCode}）${json?.error ? '：' + json.error : ''}`));
      });
    });
    req.on('error', reject);
    let sent = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        sent += chunk.length;
        if (onProgress) onProgress(sent, size);
        cb(null, chunk);
      },
    });
    pipeline(createReadStream(filePath), meter, req).catch(reject);
  });
}

export function downloadFile(base, secret, name, destPath, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const pathname = `/archives/${encodeURIComponent(name)}`;
    const url = new URL(base + pathname);
    const headers = { ...signature(secret, 'GET', pathname, EMPTY_SHA) };
    const req = transport(base).request(url, { method: 'GET', headers, timeout: 60000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`下载失败（HTTP ${res.statusCode}）`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let received = 0;
      const hash = crypto.createHash('sha256');
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          received += chunk.length;
          hash.update(chunk);
          if (onProgress) onProgress(received, total);
          cb(null, chunk);
        },
      });
      pipeline(res, meter, createWriteStream(destPath, { flags: 'wx', mode: 0o600 }))
        .then(() => {
          const expected = String(res.headers['x-cb-sha256'] || '');
          const actual = hash.digest('hex');
          if (expected && expected !== actual) {
            reject(new Error('下载内容校验失败（SHA-256 不一致），文件可能损坏'));
            return;
          }
          resolve({ size: received, sha256: actual });
        })
        .catch(reject);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
    req.end();
  });
}

export async function testConnection(base, secret) {
  const ok = await health(base);
  if (!ok) throw new Error('服务器健康检查失败');
  const archives = await listArchives(base, secret);
  return archives.length;
}
