// 文件级加密：scrypt 派生密钥 + AES-256-GCM 流式加解密。
// 归档格式 FCBK1（全部为本地私有格式，仅本插件读写）：
//   [0..4]  "FCBK1"
//   [5]     version = 1
//   [6..7]  reserved
//   [8..23] salt(16)   [24..35] iv(12)    —— 共 36 字节 header，作为 GCM AAD
//   [36..n-16] 密文     [n-16..n] GCM tag(16)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const HEADER_LEN = 36;
const TAG_LEN = 16;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };

function deriveKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function encryptFile(inPath, outPath, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(password, salt);
  const header = Buffer.alloc(HEADER_LEN);
  header.write('FCBK1', 0, 'latin1');
  header[5] = 1;
  salt.copy(header, 8);
  iv.copy(header, 24);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const hash = crypto.createHash('sha256');
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const out = createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  hash.update(header);
  out.write(header);
  await pipeline(createReadStream(inPath), cipher, meter, out);
  const tag = cipher.getAuthTag();
  hash.update(tag);
  await fs.promises.appendFile(outPath, tag);
  const stat = await fs.promises.stat(outPath);
  return { sha256: hash.digest('hex'), size: stat.size };
}

// 内存版加解密（用于小的元数据，如归档摘要）
export async function encryptBuffer(data, password) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(password, salt);
  const header = Buffer.alloc(HEADER_LEN);
  header.write('FCBK1', 0, 'latin1');
  header[5] = 1;
  salt.copy(header, 8);
  iv.copy(header, 24);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([header, ciphertext, cipher.getAuthTag()]);
}

export async function decryptBuffer(data, password) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < HEADER_LEN + TAG_LEN) throw new Error('元数据不完整');
  const header = buf.subarray(0, HEADER_LEN);
  if (header.toString('latin1', 0, 5) !== 'FCBK1' || header[5] !== 1) throw new Error('元数据格式无效');
  const salt = header.subarray(8, 24);
  const iv = header.subarray(24, 36);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const ciphertext = buf.subarray(HEADER_LEN, buf.length - TAG_LEN);
  const key = await deriveKey(password, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export async function decryptFile(inPath, outPath, password) {
  const stat = await fs.promises.stat(inPath);
  if (stat.size < HEADER_LEN + TAG_LEN) throw new Error('归档文件不完整');
  const fd = await fs.promises.open(inPath, 'r');
  const header = Buffer.alloc(HEADER_LEN);
  try {
    await fd.read(header, 0, HEADER_LEN, 0);
    const tag = Buffer.alloc(TAG_LEN);
    await fd.read(tag, 0, TAG_LEN, stat.size - TAG_LEN);
    if (header.toString('latin1', 0, 5) !== 'FCBK1' || header[5] !== 1) throw new Error('不是有效的备份归档');
    const salt = header.subarray(8, 24);
    const iv = header.subarray(24, 36);
    const key = await deriveKey(password, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const ciphertext = createReadStream(inPath, { start: HEADER_LEN, end: stat.size - TAG_LEN - 1 });
    await pipeline(ciphertext, decipher, createWriteStream(outPath, { flags: 'wx', mode: 0o600 }));
  } catch (err) {
    await fs.promises.rm(outPath, { force: true });
    throw err;
  } finally {
    await fd.close();
  }
}
