// CloudCLI 数据库（auth.db）在线快照与恢复合并。
// 恢复策略：按表合并而不是整库替换——新机器上已创建的用户账号保留，备份数据补齐/更新。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeProjectDir } from './paths.mjs';
import { loadSqlite } from './sqlite.mjs';

export async function snapshotDb(src, dest) {
  const Database = await loadSqlite();
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }
}

const USER_ID_TABLES = [
  'api_keys', 'user_credentials', 'user_notification_preferences', 'user_preferences',
  // Scheduled messages from another machine must not run unexpectedly after migration.
  'session_drafts', 'notification_channel_endpoints', 'push_subscriptions',
];

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function upsertSql(table, cols, keyCols) {
  const sets = cols.filter((c) => !keyCols.includes(c)).map((c) => `${c}=excluded.${c}`).join(', ');
  return `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')}) ON CONFLICT(${keyCols.join(',')}) DO UPDATE SET ${sets}`;
}

export async function mergeRestore(localDbPath, backupDbPath, {
  oldHome, newHome, projectMap = [], dirMap = new Map(), onLog = () => {},
} = {}) {
  if (!fs.existsSync(localDbPath)) throw new Error(`本机数据库不存在：${localDbPath}`);
  const Database = await loadSqlite();
  const local = new Database(localDbPath, { timeout: 20000 });
  const backup = new Database(backupDbPath, { readonly: true, fileMustExist: true });
  local.pragma('foreign_keys = OFF'); // 合并顺序已保证引用完整；关闭后避免 REPLACE 触发级联
  const stats = { usersAdded: 0, projects: 0, sessions: 0, superseded: 0, preferences: 0 };

  try {
    const localTables = new Set(local.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    const backupTables = new Set(backup.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));

    const prefixes = projectMap
      .map((m) => ({ oldPrefix: String(m.oldPath), newPrefix: String(m.newPath) }))
      .sort((a, b) => b.oldPrefix.length - a.oldPrefix.length);

    function rewritePath(value) {
      if (typeof value !== 'string' || !value) return value;
      for (const { oldPrefix, newPrefix } of prefixes) {
        const normalizedValue = value.replace(/\\/g, '/').toLowerCase();
        const normalizedPrefix = oldPrefix.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
        if (normalizedValue === normalizedPrefix || normalizedValue.startsWith(`${normalizedPrefix}/`)) {
          const suffix = value.slice(oldPrefix.length);
          return newPrefix + (process.platform === 'win32' ? suffix : suffix.replace(/\\/g, '/'));
        }
      }
      if (oldHome && newHome && value.replace(/\\/g, '/').toLowerCase().startsWith(oldHome.replace(/\\/g, '/').toLowerCase() + '/')) {
        const suffix = value.slice(oldHome.length);
        return newHome + (process.platform === 'win32' ? suffix : suffix.replace(/\\/g, '/'));
      }
      return value;
    }

    function rewriteJsonl(jsonlPath, projectPath) {
      if (typeof jsonlPath !== 'string' || !jsonlPath) return jsonlPath;
      const parts = jsonlPath.split(/[\\/]/);
      const fileName = parts.pop();
      if (!fileName || !fileName.endsWith('.jsonl')) return rewritePath(jsonlPath);
      const mappedProject = typeof projectPath === 'string' && projectPath ? rewritePath(projectPath) : '';
      let dirName = mappedProject ? encodeProjectDir(mappedProject) : '';
      if (!dirName) {
        for (let i = parts.length - 1; i >= 0; i--) {
          if (dirMap.has(parts[i])) { dirName = dirMap.get(parts[i]); break; }
        }
      }
      if (!dirName) {
        const ix = parts.lastIndexOf('projects');
        if (ix >= 0 && parts[ix + 1]) dirName = dirMap.get(parts[ix + 1]) || parts[ix + 1];
      }
      if (!dirName) return rewritePath(jsonlPath);
      return path.join(newHome || path.dirname(path.dirname(jsonlPath)), '.claude', 'projects', dirName, fileName);
    }

    // 1) users：同用户名保留本机账号（密码不变），缺失的从备份补齐
    const userMap = new Map();
    if (localTables.has('users') && backupTables.has('users')) {
      const localUsers = new Map(local.prepare('SELECT id, username FROM users').all().map((r) => [r.username, r.id]));
      const localCols = new Set(columnsOf(local, 'users'));
      const cols = columnsOf(backup, 'users').filter((c) => localCols.has(c) && c !== 'id');
      const insert = local.prepare(`INSERT INTO users (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`);
      for (const user of backup.prepare('SELECT * FROM users').all()) {
        if (localUsers.has(user.username)) { userMap.set(user.id, localUsers.get(user.username)); continue; }
        const row = {};
        for (const c of cols) row[c] = user[c];
        insert.run(row);
        const created = local.prepare('SELECT id FROM users WHERE username = ?').get(user.username);
        userMap.set(user.id, created.id);
        stats.usersAdded++;
        onLog(`补齐用户：${user.username}`);
      }
    }

    // 2) projects：同路径更新元数据，否则插入（重写路径）
    if (localTables.has('projects') && backupTables.has('projects')) {
      const localCols = new Set(columnsOf(local, 'projects'));
      const cols = columnsOf(backup, 'projects').filter((c) => localCols.has(c));
      const insert = local.prepare(`INSERT INTO projects (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`);
      const update = local.prepare('UPDATE projects SET custom_project_name=@custom_project_name, isStarred=@isStarred, isArchived=@isArchived, project_id=@project_id WHERE project_path=@project_path');
      const existsById = local.prepare('SELECT 1 FROM projects WHERE project_id = ?');
      for (const project of backup.prepare('SELECT * FROM projects').all()) {
        const newPath = rewritePath(project.project_path);
        const existing = local.prepare('SELECT project_id FROM projects WHERE project_path = ?').get(newPath);
        if (existing) {
          update.run({ custom_project_name: project.custom_project_name, isStarred: project.isStarred, isArchived: project.isArchived, project_id: existing.project_id, project_path: newPath });
        } else {
          const row = {};
          for (const c of cols) row[c] = c === 'project_path' ? newPath : project[c];
          if (existsById.get(row.project_id)) row.project_id = randomUUID();
          insert.run(row);
        }
        stats.projects++;
      }
    }

    // 3) sessions（UPSERT，避免 REPLACE 级联删除本机草稿/定时消息）
    if (localTables.has('sessions') && backupTables.has('sessions')) {
      const localCols = new Set(columnsOf(local, 'sessions'));
      const cols = columnsOf(backup, 'sessions').filter((c) => localCols.has(c));
      const upsert = local.prepare(upsertSql('sessions', cols, ['session_id']));
      const rows = backup.prepare('SELECT * FROM sessions').all();
      local.transaction((items) => {
        for (const session of items) {
          const row = {};
          for (const c of cols) row[c] = session[c];
          if (row.project_path) row.project_path = rewritePath(row.project_path);
          if (row.jsonl_path) row.jsonl_path = rewriteJsonl(row.jsonl_path, row.project_path);
          upsert.run(row);
          stats.sessions++;
        }
      })(rows);
    }

    // 4) superseded_provider_sessions
    if (localTables.has('superseded_provider_sessions') && backupTables.has('superseded_provider_sessions')) {
      const localCols = new Set(columnsOf(local, 'superseded_provider_sessions'));
      const cols = columnsOf(backup, 'superseded_provider_sessions').filter((c) => localCols.has(c));
      const upsert = local.prepare(upsertSql('superseded_provider_sessions', cols, ['provider_session_id', 'provider']));
      const rows = backup.prepare('SELECT * FROM superseded_provider_sessions').all();
      local.transaction((items) => {
        for (const item of items) {
          const row = {};
          for (const c of cols) row[c] = item[c];
          if (row.jsonl_path) row.jsonl_path = rewriteJsonl(row.jsonl_path, '');
          upsert.run(row);
          stats.superseded++;
        }
      })(rows);
    }

    // 5) 带 user_id 的个人配置类表
    for (const table of USER_ID_TABLES) {
      if (!localTables.has(table) || !backupTables.has(table)) continue;
      const localCols = new Set(columnsOf(local, table));
      const cols = columnsOf(backup, table).filter((c) => localCols.has(c));
      if (!cols.length) continue;
      const insert = local.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`);
      const rows = backup.prepare(`SELECT * FROM ${table}`).all();
      let count = 0;
      local.transaction((items) => {
        for (const item of items) {
          const mapped = userMap.get(item.user_id);
          if (mapped === undefined) continue;
          const row = {};
          for (const c of cols) row[c] = c === 'user_id' ? mapped : item[c];
          insert.run(row);
          count++;
        }
      })(rows);
      stats.preferences += count;
    }

    // 6) provider_models / app_config：只补缺失，不改本机已有配置
    if (localTables.has('provider_models') && backupTables.has('provider_models')) {
      const localCols = new Set(columnsOf(local, 'provider_models'));
      const cols = columnsOf(backup, 'provider_models').filter((c) => localCols.has(c) && c !== 'id');
      if (cols.length) {
        const insert = local.prepare(`INSERT OR IGNORE INTO provider_models (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`);
        for (const item of backup.prepare('SELECT * FROM provider_models').all()) {
          const row = {};
          for (const c of cols) row[c] = item[c];
          insert.run(row);
        }
      }
    }
    if (localTables.has('app_config') && backupTables.has('app_config')) {
      const insert = local.prepare('INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)');
      for (const item of backup.prepare('SELECT key, value FROM app_config').all()) {
        insert.run(item.key, item.value); // jwt_secret 等本机已有则不覆盖
      }
    }

    return stats;
  } finally {
    backup.close();
    local.close();
  }
}
