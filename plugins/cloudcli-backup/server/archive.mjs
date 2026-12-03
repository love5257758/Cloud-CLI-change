// tar.gz 打包/解包（跨平台，纯 JS 实现，流式处理大文件）。
import fs from 'node:fs';
import * as tar from 'tar';
import { pipeline } from 'node:stream/promises';

export async function packDir(dir, outPath) {
  const out = fs.createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  await pipeline(tar.create({ gzip: true, cwd: dir, portable: true }, ['.']), out);
}

export async function unpackTo(archivePath, destDir) {
  await tar.extract({ file: archivePath, cwd: destDir, strict: true });
}
