// 恢复编排：下载 → 解密 → 解包 → 预览 → 应用（文件 + 数据库 + 路径重写）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadFile } from './cloud.mjs';
import { decryptFile } from './crypt.mjs';
import { unpackTo } from './archive.mjs';
import { mergeRestore } from './db.mjs';
import { HOME, CLAUDE_DIR, CLAUDE_PROJECTS, AUTH_DB, encodeProjectDir } from './paths.mjs';

const WORKSPACE_ROOT = path.resolve(process.env.CLOUDCLI_BACKUP_WORKSPACE_ROOT || path.join(HOME, 'cloudcli-workspaces'));
const BUNDLED_MAP_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'project-map.json');

export async function loadBundledProjectMap() {
  return fs.existsSync(BUNDLED_MAP_PATH)
    ? JSON.parse(await fsp.readFile(BUNDLED_MAP_PATH, 'utf8'))
    : {};
}

export function validateLinuxProjectPath(projectPath, target) {
  if (typeof target !== 'string' || !target || target.includes('\0') || !path.posix.isAbsolute(target)) {
    throw new Error(`项目 ${projectPath} 的恢复路径不是有效的绝对路径：${String(target)}`);
  }
  const resolved = path.posix.resolve(target);
  if (resolved !== target || !resolved.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new Error(`项目 ${projectPath} 的恢复路径必须位于 ${WORKSPACE_ROOT}/ 下：${target}`);
  }
  let existing = resolved;
  while (!fs.existsSync(existing) && existing !== WORKSPACE_ROOT) existing = path.dirname(existing);
  if (fs.existsSync(existing) && fs.existsSync(WORKSPACE_ROOT)) {
    const root = fs.realpathSync(WORKSPACE_ROOT);
    const actual = fs.realpathSync(existing);
    if (actual !== root && !actual.startsWith(`${root}/`)) throw new Error('恢复路径的符号链接指向工作区以外。');
  }
}

export async function prepareRestore({ base, secret, password, archiveName, workDir, onPhase = () => {} }) {
  await fsp.mkdir(workDir, { recursive: true });
  const encPath = path.join(workDir, 'archive.fcbak');
  const tarPath = path.join(workDir, 'archive.tar.gz');
  const unpackDir = path.join(workDir, 'unpacked');

  onPhase('download', 0);
  await downloadFile(base, secret, archiveName, encPath, {
    onProgress: (done, total) => onPhase('download', total ? done / total : 0),
  });

  onPhase('decrypt', 0);
  await decryptFile(encPath, tarPath, password);
  await fsp.rm(encPath, { force: true });

  onPhase('unpack', 0);
  await fsp.mkdir(unpackDir, { recursive: true });
  await unpackTo(tarPath, unpackDir);
  await fsp.rm(tarPath, { force: true });

  const manifestPath = path.join(unpackDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('归档缺少 manifest.json，无法恢复');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));

  return { manifest, unpackDir, workDir };
}

function replaceAll(text, from, to) {
  if (!from || from === to) return text;
  return text.split(from).join(to);
}

const PATH_FIELDS = new Set(['cwd', 'projectPath', 'workspacePath', 'workingDirectory', 'filePath', 'file_path']);

// 只改 JSONL 的路径字段，保留历史对话正文原样。
async function rewriteJsonlFile(filePath, rules) {
  const applicable = rules.filter((rule) => rule.from && rule.to && rule.from !== rule.to);
  if (!applicable.length) return false;
  const text = await fsp.readFile(filePath, 'utf8');
  let changed = false;
  let rowChanged = false;
  const mapValue = (value) => {
    if (typeof value !== 'string') return value;
    for (const rule of applicable) {
      if (hasPathPrefix(value, rule.from)) {
        changed = true;
        rowChanged = true;
        return rule.to + linuxSuffix(value.slice(rule.from.length));
      }
    }
    return value;
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    for (const [key, field] of Object.entries(value)) {
      value[key] = PATH_FIELDS.has(key) ? mapValue(field) : walk(field);
    }
    return value;
  };
  const output = text.split('\n').map((line) => {
    if (!line.trim()) return line;
    try {
      const row = JSON.parse(line);
      rowChanged = false;
      walk(row);
      return rowChanged ? JSON.stringify(row) : line;
    } catch {
      return line;
    }
  }).join('\n');
  if (changed) await fsp.writeFile(filePath, output, 'utf8');
  return changed;
}

async function copyDirRewrite(srcDir, destDir, rules, onLog) {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRewrite(src, dest, rules, onLog);
    } else if (entry.isFile()) {
      await fsp.copyFile(src, dest);
      if (entry.name.endsWith('.jsonl')) {
        try { await rewriteJsonlFile(dest, rules); } catch (err) { onLog(`路径重写跳过 ${entry.name}：${err.message}`); }
      }
    }
  }
}

export async function applyRestore({ prepared, mapping = {}, restoreSources = false, oldHome, onLog = () => {} }) {
  const manifest = prepared.manifest;
  const unpackDir = prepared.unpackDir;
  const sourceHome = oldHome || manifest.homeDir || HOME;
  const newHome = HOME;
  const bundledMap = await loadBundledProjectMap();

  // 默认映射：备份机 home → 本机 home；UI 可按项目覆盖
  const projectMap = [];
  for (const project of manifest.projects || []) {
    const override = mapping[project.path] || bundledMap[project.path];
    if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(project.path) && !override) {
      throw new Error(`缺少 Windows 项目的 Linux 路径映射：${project.path}`);
    }
    const newPath = override || rewriteUnderHome(project.path, sourceHome, newHome);
    if (process.platform !== 'win32') validateLinuxProjectPath(project.path, newPath);
    projectMap.push({ oldPath: project.path, newPath });
  }
  const projectRules = projectMap
    .filter(({ oldPath }) => oldPath)
    .sort((a, b) => b.oldPath.length - a.oldPath.length);
  const mapPath = (value) => {
    if (typeof value !== 'string' || !value) return value;
    for (const entry of projectRules) {
      if (hasPathPrefix(value, entry.oldPath)) {
        return entry.newPath + linuxSuffix(value.slice(entry.oldPath.length));
      }
    }
    return rewriteUnderHome(value, sourceHome, newHome);
  };

  // oldDirName → newDirName
  const dirMap = new Map();
  for (const info of manifest.projectDirs || []) {
    if (!info.projectPath) continue;
    const mapped = mapPath(info.projectPath);
    if (mapped && mapped !== info.projectPath) dirMap.set(info.dirName, encodeProjectDir(mapped));
  }

  const rules = [...projectRules.map((p) => ({ from: p.oldPath, to: p.newPath })), { from: sourceHome, to: newHome }];

  // 1) 数据库合并
  onLog('正在合并 CloudCLI 数据库（项目、会话、设置）…');
  const stats = await mergeRestore(AUTH_DB, path.join(unpackDir, 'auth.db'), {
    oldHome: sourceHome,
    newHome,
    projectMap,
    dirMap,
    onLog,
  });
  onLog(`数据库完成：用户 +${stats.usersAdded}，项目 ${stats.projects}，会话 ${stats.sessions}`);

  // 2) ~/.claude 文件
  const claudeStaging = path.join(unpackDir, 'claude');
  await fsp.mkdir(CLAUDE_DIR, { recursive: true });
  // 注意：settings.json 永不恢复（备份不含它，旧归档里即使有也跳过），由用户手动维护
  const historySrc = path.join(claudeStaging, 'history.jsonl');
  if (fs.existsSync(historySrc)) {
    await fsp.copyFile(historySrc, path.join(CLAUDE_DIR, 'history.jsonl'));
    onLog('已恢复 history.jsonl');
  }
  // Claude Code 顶层配置：重写按项目路径索引的键
  const claudeJsonSrc = path.join(claudeStaging, 'claude.json');
  if (fs.existsSync(claudeJsonSrc)) {
    const target = path.join(newHome, '.claude.json');
    try {
      const data = JSON.parse(await fsp.readFile(claudeJsonSrc, 'utf8'));
      if (data.projects && typeof data.projects === 'object') {
        const norm = (value) => String(value).replace(/\\/g, '/').toLowerCase();
        const rewritten = {};
        for (const [key, value] of Object.entries(data.projects)) {
          let mapped = key;
          for (const rule of rules) {
            if (!rule.from || !rule.to || rule.from === rule.to) continue;
            if (norm(key).startsWith(norm(rule.from))) {
              const prefix = key.includes('\\') ? rule.to : rule.to.replace(/\\/g, '/');
              mapped = prefix + linuxSuffix(key.slice(rule.from.length));
              break;
            }
          }
          rewritten[mapped] = value;
        }
        data.projects = rewritten;
      }
      if (fs.existsSync(target)) await fsp.copyFile(target, `${target}.bak-${Date.now()}`);
      await fsp.writeFile(target, JSON.stringify(data, null, 2), 'utf8');
      onLog('已恢复 .claude.json（项目路径键已重写）');
    } catch (err) {
      onLog(`.claude.json 恢复跳过：${err.message}`);
    }
  }
  for (const dirName of ['skills', 'commands', 'agents']) {
    const src = path.join(claudeStaging, dirName);
    if (fs.existsSync(src)) {
      await fsp.cp(src, path.join(CLAUDE_DIR, dirName), { recursive: true, force: true });
      onLog(`已恢复 ${dirName}/`);
    }
  }

  // CloudCLI 服务端 .env（恢复前先备份旧文件）
  const stagingEnv = path.join(unpackDir, 'cloudcli', 'server.env');
  if (fs.existsSync(stagingEnv) && manifest.platform === process.platform) {
    const serverRoot = path.join(newHome, '.cloudcli', 'server');
    const versions = fs.existsSync(serverRoot)
      ? (await fsp.readdir(serverRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse()
      : [];
    if (versions.length) {
      const envPath = path.join(serverRoot, versions[0], '.env');
      if (fs.existsSync(envPath)) {
        await fsp.copyFile(envPath, `${envPath}.bak-${Date.now()}`);
      }
      let envText = await fsp.readFile(stagingEnv, 'utf8');
      for (const rule of rules) {
        if (rule.from && rule.to && rule.from !== rule.to) envText = replaceAll(envText, rule.from, rule.to);
      }
      await fsp.writeFile(envPath, envText, 'utf8');
      onLog(`已恢复 CloudCLI 服务端 .env（${versions[0]}，路径已重写）`);
    } else {
      onLog('提示：新机未找到 CloudCLI 服务端目录，跳过 .env 恢复');
    }
  } else if (fs.existsSync(stagingEnv)) {
    onLog('跨系统恢复已跳过旧 CloudCLI .env；请使用 Linux 专用配置');
  }
  const assetsStaging = path.join(unpackDir, 'cloudcli', 'assets');
  if (fs.existsSync(assetsStaging)) {
    await fsp.mkdir(path.join(newHome, '.cloudcli', 'assets'), { recursive: true });
    await fsp.cp(assetsStaging, path.join(newHome, '.cloudcli', 'assets'), {
      recursive: true, force: false, errorOnExist: false,
    });
    onLog('已恢复 CloudCLI 图片与附件');
  }

  // 3) 对话目录：按新路径编码重命名
  const stagingProjects = path.join(claudeStaging, 'projects');
  if (fs.existsSync(stagingProjects)) {
    await fsp.mkdir(CLAUDE_PROJECTS, { recursive: true });
    for (const entry of await fsp.readdir(stagingProjects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const targetName = dirMap.get(entry.name) || entry.name;
      onLog(`恢复对话目录 ${entry.name}${targetName !== entry.name ? ` → ${targetName}` : ''}`);
      await copyDirRewrite(path.join(stagingProjects, entry.name), path.join(CLAUDE_PROJECTS, targetName), rules, onLog);
    }
  }

  // 4) 可选：项目源码
  if (restoreSources) {
    const sourcesDir = path.join(unpackDir, 'sources');
    if (fs.existsSync(sourcesDir)) {
      for (const item of manifest.includesSources || []) {
        const src = path.join(sourcesDir, item.archiveName);
        if (!fs.existsSync(src)) continue;
        const target = mapPath(item.path);
        if (!target) continue;
        onLog(`恢复源码目录 → ${target}`);
        await fsp.cp(src, target, { recursive: true, force: true });
      }
    }
  }

  return { stats, projectMap };
}

function rewriteUnderHome(value, oldHome, newHome) {
  if (!oldHome || !newHome) return value;
  if (hasPathPrefix(value, oldHome)) {
    return newHome + linuxSuffix(value.slice(oldHome.length));
  }
  return value;
}

function hasPathPrefix(value, prefix) {
  const a = String(value).replace(/\\/g, '/').toLowerCase();
  const b = String(prefix).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  return a === b || a.startsWith(`${b}/`);
}

function linuxSuffix(value) {
  return process.platform === 'win32' ? value : value.replace(/\\/g, '/');
}

export async function cleanupWorkDir(workDir) {
  await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
}

export function makeWorkDir() {
  return path.join(os.tmpdir(), `cloudcli-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}
