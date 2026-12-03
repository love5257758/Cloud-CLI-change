// 本机插件配置（0600）。按用户要求，加密密码与服务器密钥保存在本机配置中。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR = path.join(os.homedir(), '.claude-code-ui');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'cloudcli-backup.json');

const DEFAULTS = {
  serverUrl: '',
  secret: '',
  password: '',
  includeSources: [],
  lastBackupAt: '',
  lastRestoreAt: '',
};

export function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveConfig(patch) {
  const current = loadConfig();
  const next = { ...current, ...patch };
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

// 返回给前端的脱敏配置：绝不返回密钥与密码明文
export function publicConfig() {
  const cfg = loadConfig();
  return {
    serverUrl: cfg.serverUrl,
    hasSecret: Boolean(cfg.secret),
    hasPassword: Boolean(cfg.password),
    includeSources: cfg.includeSources || [],
    lastBackupAt: cfg.lastBackupAt || '',
    lastRestoreAt: cfg.lastRestoreAt || '',
  };
}
