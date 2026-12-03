// 收集要备份的数据到临时 staging 目录，并生成 manifest.json。
// 选择语义：selectedProjects = null 表示备份全部项目；否则只备份所选项目的对话与数据库记录。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotDb } from './db.mjs';
import { loadSqlite } from './sqlite.mjs';
import { HOME, CLOUDCLI_DIR, AUTH_DB, CLAUDE_DIR, CLAUDE_PROJECTS, encodeProjectDir } from './paths.mjs';

export { encodeProjectDir };
export { HOME, CLOUDCLI_DIR, AUTH_DB, CLAUDE_DIR, CLAUDE_PROJECTS };

// 备份项目源码时的排除目录
export const SOURCE_EXCLUDES = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.venv', 'venv',
  '__pycache__', '.next', '.nuxt', '.cache', '.pytest_cache', '.mypy_cache',
  '.turbo', 'coverage', '.DS_Store', '.gradle', '.idea', '.tox',
]);

function copyFilter(src) {
  return !SOURCE_EXCLUDES.has(path.basename(src));
}

export async function readProjects() {
  const Database = await loadSqlite();
  if (!fs.existsSync(AUTH_DB)) return [];
  const db = new Database(AUTH_DB, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT project_id, project_path, custom_project_name, isStarred, isArchived FROM projects ORDER BY isStarred DESC, project_path').all();
    const sessionCounts = new Map();
    for (const row of db.prepare('SELECT project_path, COUNT(*) AS n FROM sessions GROUP BY project_path').all()) {
      sessionCounts.set(row.project_path, row.n);
    }
    const result = rows.map((row) => ({
      projectId: row.project_id,
      path: row.project_path,
      displayName: row.custom_project_name || path.basename(row.project_path) || row.project_path,
      starred: Boolean(row.isStarred),
      archived: Boolean(row.isArchived),
      sessionCount: sessionCounts.get(row.project_path) || 0,
      exists: fs.existsSync(row.project_path),
      historySize: 0,
    }));
    // 预估大小：该项目对话历史目录（~/.claude/projects/<编码目录>）的字节数
    await Promise.all(result.map(async (project) => {
      const dir = path.join(CLAUDE_PROJECTS, encodeProjectDir(project.path));
      if (fs.existsSync(dir)) project.historySize = await dirSize(dir);
    }));
    return result;
  } finally {
    db.close();
  }
}

// 只保留所选项目对应的数据库记录（在 staging 副本上操作，不影响真实库）
async function filterSnapshot(dbPath, keepPaths) {
  const Database = await loadSqlite();
  const db = new Database(dbPath);
  const keep = new Set(keepPaths);
  const keepDirs = new Set([...keep].map(encodeProjectDir));
  try {
    db.transaction(() => {
      for (const session of db.prepare('SELECT session_id, project_path FROM sessions').all()) {
        if (session.project_path && !keep.has(session.project_path)) {
          db.prepare('DELETE FROM sessions WHERE session_id = ?').run(session.session_id);
        }
      }
      const dirOf = (jsonlPath) => {
        const parts = String(jsonlPath || '').split(/[\\/]/);
        const ix = parts.lastIndexOf('projects');
        return ix >= 0 ? parts[ix + 1] : null;
      };
      for (const row of db.prepare('SELECT provider_session_id, provider, jsonl_path FROM superseded_provider_sessions').all()) {
        const dir = dirOf(row.jsonl_path);
        if (dir && !keepDirs.has(dir)) {
          db.prepare('DELETE FROM superseded_provider_sessions WHERE provider_session_id = ? AND provider = ?').run(row.provider_session_id, row.provider);
        }
      }
      const liveSessions = new Set(db.prepare('SELECT session_id FROM sessions').all().map((r) => r.session_id));
      for (const message of db.prepare('SELECT id, session_id FROM scheduled_messages').all()) {
        if (!liveSessions.has(message.session_id)) db.prepare('DELETE FROM scheduled_messages WHERE id = ?').run(message.id);
      }
      for (const project of db.prepare('SELECT project_path FROM projects').all()) {
        if (!keep.has(project.project_path)) db.prepare('DELETE FROM projects WHERE project_path = ?').run(project.project_path);
      }
    })();
  } finally {
    db.close();
  }
}

async function copyIfExists(src, dest) {
  if (!fs.existsSync(src)) return false;
  await fsp.cp(src, dest, { recursive: true, force: true });
  return true;
}

export async function collectBackup({
  stagingDir, selectedProjects = null, includeSources = false, onLog = () => {},
}) {
  await fsp.mkdir(stagingDir, { recursive: true });
  const claudeStaging = path.join(stagingDir, 'claude');
  await fsp.mkdir(claudeStaging, { recursive: true });

  const allProjects = await readProjects();
  const partial = Array.isArray(selectedProjects) && selectedProjects.length > 0 && selectedProjects.length < allProjects.length;
  const keepSet = partial ? new Set(selectedProjects) : null;

  // 1) auth.db 在线快照（不停 CloudCLI）
  onLog('正在快照 CloudCLI 数据库…');
  if (!fs.existsSync(AUTH_DB)) throw new Error('未找到 CloudCLI 数据库（~/.cloudcli/auth.db），请确认 CloudCLI 已安装并运行过');
  const stagingDb = path.join(stagingDir, 'auth.db');
  await snapshotDb(AUTH_DB, stagingDb);
  if (partial) {
    await filterSnapshot(stagingDb, selectedProjects);
    onLog(`仅保留所选 ${selectedProjects.length} 个项目的数据库记录`);
  }

  // 2) 对话历史
  if (partial) {
    onLog(`正在复制所选 ${selectedProjects.length} 个项目的对话历史…`);
    for (const projectPath of selectedProjects) {
      const dirName = encodeProjectDir(projectPath);
      const src = path.join(CLAUDE_PROJECTS, dirName);
      if (fs.existsSync(src)) {
        await copyIfExists(src, path.join(claudeStaging, 'projects', dirName));
      }
    }
  } else {
    onLog('正在复制对话历史…');
    if (!(await copyIfExists(CLAUDE_PROJECTS, path.join(claudeStaging, 'projects')))) {
      onLog('提示：未找到 ~/.claude/projects（可能还没有对话历史）');
    }
  }
  // 按用户要求：settings.json 及 settings*.json 变体（含 API Token）不上传备份，
  // 由用户在新机手动维护。只备份命令历史与 Claude Code 顶层配置（不含密钥）。
  onLog('已跳过 settings.json（含密钥，不进入备份）');
  await copyIfExists(path.join(CLAUDE_DIR, 'history.jsonl'), path.join(claudeStaging, 'history.jsonl'));
  // Claude Code 顶层配置（引导状态/主题/按项目设置，不含 API 密钥）
  await copyIfExists(path.join(HOME, '.claude.json'), path.join(claudeStaging, 'claude.json'));
  for (const dirName of ['skills', 'commands', 'agents']) {
    const src = path.join(CLAUDE_DIR, dirName);
    if (fs.existsSync(src)) {
      onLog(`正在复制 ${dirName}…`);
      await copyIfExists(src, path.join(claudeStaging, dirName));
    }
  }

  // CloudCLI 服务端 .env（WORKSPACES_ROOT 等本机配置）
  // 附件存在 ~/.cloudcli/assets，必须随新备份一起保存。
  const assetsDir = path.join(CLOUDCLI_DIR, 'assets');
  if (fs.existsSync(assetsDir)) {
    await fsp.mkdir(path.join(stagingDir, 'cloudcli'), { recursive: true });
    await copyIfExists(assetsDir, path.join(stagingDir, 'cloudcli', 'assets'));
    onLog('已包含 CloudCLI 图片与附件');
  }
  const serverRoot = path.join(CLOUDCLI_DIR, 'server');
  if (fs.existsSync(serverRoot)) {
    const versions = await fsp.readdir(serverRoot, { withFileTypes: true })
      .then((entries) => entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse())
      .catch(() => []);
    for (const version of versions) {
      const envPath = path.join(serverRoot, version, '.env');
      if (fs.existsSync(envPath)) {
        await fsp.mkdir(path.join(stagingDir, 'cloudcli'), { recursive: true });
        await fsp.copyFile(envPath, path.join(stagingDir, 'cloudcli', 'server.env'));
        onLog('已包含 CloudCLI 服务端 .env 配置');
        break;
      }
    }
  }

  // 3) 可选：所选项目的源码目录
  const copiedSources = [];
  if (includeSources) {
    const targets = partial ? selectedProjects : allProjects.map((p) => p.path);
    for (const sourcePath of targets) {
      if (!fs.existsSync(sourcePath)) {
        onLog(`跳过不存在的源码目录：${sourcePath}`);
        continue;
      }
      const archiveName = encodeProjectDir(sourcePath);
      onLog(`正在复制源码目录 ${sourcePath}（排除 node_modules/.git 等）…`);
      await fsp.cp(sourcePath, path.join(stagingDir, 'sources', archiveName), {
        recursive: true,
        force: true,
        filter: copyFilter,
      });
      copiedSources.push({ path: sourcePath, archiveName });
    }
  }

  // 4) manifest
  const projects = partial ? allProjects.filter((p) => keepSet.has(p.path)) : allProjects;
  const projectDirs = [];
  const stagingProjects = path.join(claudeStaging, 'projects');
  if (fs.existsSync(stagingProjects)) {
    for (const entry of await fsp.readdir(stagingProjects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const matched = projects.find((p) => encodeProjectDir(p.path) === entry.name);
      projectDirs.push({ dirName: entry.name, projectPath: matched ? matched.path : '' });
    }
  }
  const manifest = {
    format: 'cloudcli-backup/1',
    createdAt: new Date().toISOString(),
    hostname: os.hostname(),
    platform: process.platform,
    homeDir: HOME,
    claudeDir: CLAUDE_DIR,
    mode: partial ? 'partial' : 'full',
    projects,
    projectDirs,
    includesSources: copiedSources,
    sourceExcludes: [...SOURCE_EXCLUDES],
  };
  await fsp.writeFile(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  onLog(`已整理：${projects.length} 个项目，源码目录 ${copiedSources.length} 个`);
  return manifest;
}

export async function dirSize(dir) {
  let total = 0;
  async function walk(current) {
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const st = await fsp.stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
  }
  await walk(dir);
  return total;
}
