// 共享路径常量与 Claude Code 项目目录编码规则。
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const CLOUDCLI_DIR = path.join(HOME, '.cloudcli');
export const AUTH_DB = path.join(CLOUDCLI_DIR, 'auth.db');
export const CLAUDE_DIR = path.join(HOME, '.claude');
export const CLAUDE_PROJECTS = path.join(CLAUDE_DIR, 'projects');
export const CONFIG_DIR = path.join(HOME, '.claude-code-ui');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'cloudcli-backup.json');

// 与 Claude Code SDK 一致的 cwd → 目录名编码：
//   replace(/[^a-zA-Z0-9]/g, '-')；超过 200 字符时截断并附加 Java 风格字符串哈希
export function encodeProjectDir(projectPath) {
  const text = String(projectPath);
  const sanitized = text.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= 200) return sanitized;
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
