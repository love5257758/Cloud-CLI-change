// 加载 better-sqlite3：优先插件自带依赖；失败时回退到 CloudCLI 安装目录里已编译好的同版本模块。
// （Windows 上本地编译需要 VS 工具链，而 CloudCLI 安装包本身自带可用的原生模块。）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let cached = null;

export async function loadSqlite() {
  if (cached) return cached;
  try {
    const mod = await import('better-sqlite3');
    cached = mod.default || mod;
    return cached;
  } catch { /* 回退 */ }

  const root = path.join(os.homedir(), '.cloudcli', 'server');
  const versions = fs.existsSync(root)
    ? fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse()
    : [];
  for (const version of versions) {
    const entry = path.join(root, version, 'node_modules', 'better-sqlite3', 'lib', 'index.js');
    if (!fs.existsSync(entry)) continue;
    const mod = await import(pathToFileURL(entry).href);
    cached = mod.default || mod;
    return cached;
  }
  throw new Error('better-sqlite3 不可用：请确认 CloudCLI 已安装，或在插件目录执行 npm install');
}
