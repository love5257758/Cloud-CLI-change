// 插件服务进程：被 CloudCLI 以 `node server/index.mjs` 启动；10 秒内输出 {"ready":true,"port":N}。
// 所有能力通过 /api/plugins/cloudcli-backup/rpc/* 代理到本进程。
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig, publicConfig } from './config.mjs';
import { collectBackup, readProjects } from './collect.mjs';
import { packDir } from './archive.mjs';
import { encryptFile, encryptBuffer, decryptBuffer } from './crypt.mjs';
import { uploadFile, listArchives, deleteArchive, testConnection, putMeta, getMeta } from './cloud.mjs';
import { prepareRestore, applyRestore, cleanupWorkDir, makeWorkDir, loadBundledProjectMap } from './restore.mjs';
import { HOME } from './paths.mjs';

const MAX_BODY = 1024 * 1024;
const job = {
  id: 0,
  kind: null,
  state: 'idle', // idle | running | done | error
  phase: '',
  percent: 0,
  log: [],
  error: null,
  startedAt: null,
  finishedAt: null,
  result: null,
  prepared: null,
  workDir: null,
};

function log(line) {
  const text = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`;
  job.log.push(text);
  if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
  console.log(text);
}

function setPhase(phase, percent = 0) {
  job.phase = phase;
  job.percent = Math.max(0, Math.min(100, Math.round(percent)));
}

function jobView() {
  return {
    id: job.id,
    kind: job.kind,
    state: job.state,
    phase: job.phase,
    percent: job.percent,
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    result: job.result,
    log: job.log.slice(-80),
  };
}

function startJob(kind) {
  if (job.state === 'running') throw Object.assign(new Error('已有任务正在执行，请等待完成'), { status: 409 });
  job.id++;
  job.kind = kind;
  job.state = 'running';
  job.phase = '准备中';
  job.percent = 0;
  job.log = [];
  job.error = null;
  job.startedAt = new Date().toISOString();
  job.finishedAt = null;
  job.result = null;
  job.workDir = null;
}

async function finishJob(result) {
  job.state = 'done';
  job.percent = 100;
  job.phase = '完成';
  job.finishedAt = new Date().toISOString();
  job.result = result;
}

async function failJob(err) {
  job.state = 'error';
  job.phase = '失败';
  job.finishedAt = new Date().toISOString();
  job.error = err?.message || String(err);
  log(`错误：${job.error}`);
  if (job.prepared) { await cleanupWorkDir(job.prepared.workDir); job.prepared = null; }
  else if (job.workDir) await cleanupWorkDir(job.workDir);
  job.workDir = null;
}

async function performBackup({ selectedProjects, includeSources }) {
  const cfg = loadConfig();
  job.workDir = makeWorkDir();
  try {
    const staging = path.join(job.workDir, 'staging');
    setPhase('收集数据', 2);
    const manifest = await collectBackup({ stagingDir: staging, selectedProjects, includeSources, onLog: log });

    setPhase('压缩', 5);
    log('正在压缩（tar.gz）…');
    const tarPath = path.join(job.workDir, 'backup.tar.gz');
    await packDir(staging, tarPath);
    const tarStat = await fsp.stat(tarPath);
    log(`压缩完成：${(tarStat.size / 1048576).toFixed(1)} MB`);
    setPhase('加密', 8);

    log('正在加密（scrypt + AES-256-GCM）…');
    const encPath = path.join(job.workDir, 'backup.fcbak');
    const { sha256, size } = await encryptFile(tarPath, encPath, cfg.password);
    log(`加密完成：${(size / 1048576).toFixed(1)} MB`);

    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const name = `cloudcli-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.fcbak`;

    setPhase('上传', 10);
    log(`正在上传到 ${cfg.serverUrl} …`);
    await uploadFile(cfg.serverUrl, cfg.secret, name, encPath, {
      sha256,
      size,
      onProgress: (sent, total) => setPhase('上传', 10 + (total ? (sent / total) * 88 : 0)),
    });
    log(`上传完成：${name}`);

    // 附加加密摘要（项目名称等），失败不影响备份本身
    try {
      const meta = {
        v: 1,
        archive: name,
        createdAt: new Date().toISOString(),
        hostname: os.hostname(),
        projects: manifest.projects.map((p) => p.displayName),
        projectPaths: manifest.projects.map((p) => p.path),
        projectCount: manifest.projects.length,
        sessionCount: manifest.projects.reduce((n, p) => n + (p.sessionCount || 0), 0),
        includesSources: manifest.includesSources.map((s) => s.path),
      };
      const metaBuf = await encryptBuffer(Buffer.from(JSON.stringify(meta), 'utf8'), cfg.password);
      await putMeta(cfg.serverUrl, cfg.secret, name, metaBuf);
      log('已上传加密摘要（项目名称）');
    } catch (metaErr) {
      log(`提示：摘要上传失败（不影响备份）：${metaErr.message}`);
    }

    saveConfig({ lastBackupAt: new Date().toISOString() });
    await cleanupWorkDir(job.workDir);
    job.workDir = null;
    await finishJob({ name, size, manifest: { projects: manifest.projects.length, sources: manifest.includesSources.length } });
  } catch (err) {
    await failJob(err);
  }
}

async function performPrepare({ name }) {
  const cfg = loadConfig();
  job.workDir = makeWorkDir();
  try {
    const prepared = await prepareRestore({
      base: cfg.serverUrl,
      secret: cfg.secret,
      password: cfg.password,
      archiveName: name,
      workDir: job.workDir,
      onPhase: (phase, ratio) => {
        const labels = { download: '下载', decrypt: '解密', unpack: '解包' };
        const percent = phase === 'download' ? ratio * 70 : phase === 'decrypt' ? 75 : 78 + ratio * 18;
        setPhase(labels[phase] || phase, percent);
      },
    });
    job.prepared = prepared;
    const m = prepared.manifest;
    const sourceHome = String(m.homeDir || '');
    const bundledMap = await loadBundledProjectMap();

    // 旧备份没有摘要时顺带回填（失败不影响恢复）
    try {
      const meta = {
        v: 1,
        archive: name,
        createdAt: m.createdAt,
        hostname: m.hostname,
        projects: (m.projects || []).map((p) => p.displayName),
        projectPaths: (m.projects || []).map((p) => p.path),
        projectCount: (m.projects || []).length,
        sessionCount: (m.projects || []).reduce((n, p) => n + (p.sessionCount || 0), 0),
        includesSources: (m.includesSources || []).map((s) => s.path),
      };
      const metaBuf = await encryptBuffer(Buffer.from(JSON.stringify(meta), 'utf8'), cfg.password);
      await putMeta(cfg.serverUrl, cfg.secret, name, metaBuf);
    } catch { /* 忽略 */ }
    await finishJob({
      archive: name,
      createdAt: m.createdAt,
      hostname: m.hostname,
      homeDir: m.homeDir,
      projects: (m.projects || []).map((p) => ({
        path: p.path,
        displayName: p.displayName,
        sessionCount: p.sessionCount,
        suggested: bundledMap[p.path] || (sourceHome && p.path.toLowerCase().startsWith(sourceHome.toLowerCase())
          ? HOME + p.path.slice(sourceHome.length).replace(/\\/g, '/')
          : p.path),
      })),
      includesSources: m.includesSources || [],
      sourceExcludes: m.sourceExcludes || [],
      dirs: (m.projectDirs || []).length,
    });
    log('准备完成，请确认路径映射后点击"开始恢复"');
  } catch (err) {
    await failJob(err);
  }
}

async function performApply({ prepared, mapping, restoreSources }) {
  job.workDir = prepared.workDir;
  try {
    setPhase('合并数据', 20);
    const { stats, projectMap } = await applyRestore({
      prepared,
      mapping: mapping || {},
      restoreSources: Boolean(restoreSources),
      onLog: log,
    });
    saveConfig({ lastRestoreAt: new Date().toISOString() });
    await cleanupWorkDir(prepared.workDir);
    job.prepared = null;
    job.workDir = null;
    await finishJob({ stats, projectMap });
    log('恢复完成。建议重启 CloudCLI 以刷新项目与历史列表。');
  } catch (err) {
    await failJob(err);
  }
}

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('请求过大'), { status: 413 });
    parts.push(chunk);
  }
  if (!parts.length) return {};
  return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
}

function requireConfigured() {
  const cfg = loadConfig();
  if (!cfg.secret || !cfg.password) {
    throw Object.assign(new Error('请先在"服务器设置"里填写备份密钥和加密密码并保存'), { status: 400 });
  }
  return cfg;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /config') return json(res, 200, publicConfig());

    if (route === 'POST /config') {
      const body = await readBody(req);
      const current = loadConfig();
      const patch = {};
      if (typeof body.serverUrl === 'string' && body.serverUrl.trim()) patch.serverUrl = body.serverUrl.trim().replace(/\/+$/, '');
      if (typeof body.secret === 'string' && body.secret.trim()) {
        // 写入一次后锁定（如需更换只能手动编辑配置文件）
        if (current.secret) {
          throw Object.assign(new Error('备份密钥只能设置一次，界面不允许修改；如确需更换，请手动编辑 ~/.claude-code-ui/cloudcli-backup.json'), { status: 409 });
        }
        // 容错：用户可能连同 env 前缀一起粘贴
        patch.secret = body.secret.trim().replace(/^BACKUP_SECRET\s*=\s*/i, '');
      }
      if (typeof body.password === 'string' && body.password) patch.password = body.password;
      saveConfig(patch);
      log('服务器设置已保存');
      return json(res, 200, publicConfig());
    }

    if (route === 'POST /test') {
      const cfg = requireConfigured();
      const count = await testConnection(cfg.serverUrl, cfg.secret);
      return json(res, 200, { ok: true, archives: count });
    }

    if (route === 'GET /projects') return json(res, 200, { projects: await readProjects(), home: HOME });

    if (route === 'GET /job') return json(res, 200, jobView());

    if (route === 'GET /archives') {
      const cfg = requireConfigured();
      const archives = await listArchives(cfg.serverUrl, cfg.secret);
      const enriched = [];
      for (const item of archives) {
        let summary = null;
        if (item.hasMeta) {
          try {
            const buf = await getMeta(cfg.serverUrl, cfg.secret, item.name);
            if (buf) summary = JSON.parse((await decryptBuffer(buf, cfg.password)).toString('utf8'));
          } catch { /* 密码变更或元数据损坏时静默降级 */ }
        }
        enriched.push({ ...item, summary });
      }
      return json(res, 200, { archives: enriched });
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/archives/')) {
      const cfg = requireConfigured();
      const name = decodeURIComponent(url.pathname.slice('/archives/'.length));
      await deleteArchive(cfg.serverUrl, cfg.secret, name);
      log(`已删除远程归档 ${name}`);
      return json(res, 200, { ok: true });
    }

    if (route === 'POST /backup') {
      requireConfigured();
      const body = await readBody(req);
      const selectedProjects = Array.isArray(body.projects) ? body.projects.filter((p) => typeof p === 'string' && p) : null;
      if (Array.isArray(body.projects) && selectedProjects.length === 0) {
        throw Object.assign(new Error('请至少选择一个要备份的项目'), { status: 400 });
      }
      startJob('backup');
      void performBackup({ selectedProjects, includeSources: body.includeSources === true });
      return json(res, 202, { ok: true });
    }

    if (route === 'POST /restore/prepare') {
      requireConfigured();
      const body = await readBody(req);
      if (!body.name) throw Object.assign(new Error('缺少归档名称'), { status: 400 });
      if (job.prepared) { await cleanupWorkDir(job.prepared.workDir); job.prepared = null; }
      startJob('restore-prepare');
      void performPrepare({ name: String(body.name) });
      return json(res, 202, { ok: true });
    }

    if (route === 'POST /restore/apply') {
      const prepared = job.prepared;
      if (!prepared) throw Object.assign(new Error('请先执行"准备恢复"（下载并解包备份）'), { status: 409 });
      const body = await readBody(req);
      job.prepared = null;
      startJob('restore-apply');
      void performApply({ prepared, mapping: body.mapping || {}, restoreSources: body.restoreSources });
      return json(res, 202, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[cloudcli-backup]', err);
    json(res, err?.status || 500, { error: err?.message || 'internal error' });
  }
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(JSON.stringify({ ready: true, port }) + '\n');
  console.log(`cloudcli-backup plugin server listening on 127.0.0.1:${port}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
