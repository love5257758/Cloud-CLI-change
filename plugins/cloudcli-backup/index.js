// CloudCLI 备份恢复插件 UI。CloudCLI 会动态 import 本模块并调用 mount(container, api)。
// api: { context, onContextChange(cb), rpc(method, path, body) }
let root = null;
let api = null;
let pollTimer = null;

const s = {
  config: null,
  projects: [],
  archives: [],
  job: null,
  view: 'main',
  preview: null,
  mappings: {},
  restoreSources: false,
  selected: new Set(),
  includeSources: false,
  projectsLoaded: false,
  message: '',
  messageType: 'info',
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtApprox = (n) => {
  if (!n) return '0';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)}M`;
  if (n >= 1024) return `${Math.round(n / 1024)}K`;
  return `${n}B`;
};
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—');

function projectLabel(archive) {
  const summary = archive.summary;
  if (!summary || !Array.isArray(summary.projects) || !summary.projects.length) {
    return '<span class="cb-muted">—</span>';
  }
  const names = summary.projects;
  const shown = names.slice(0, 3).map(esc).join('、');
  const more = names.length > 3 ? ` 等 ${names.length} 个` : '';
  const meta = [];
  if (summary.sessionCount) meta.push(`${summary.sessionCount} 个会话`);
  if (summary.includesSources?.length) meta.push('含源码');
  return `<div>${shown}${more}</div>${meta.length ? `<div class="cb-muted" style="font-size:11px">${esc(meta.join(' · '))}</div>` : ''}`;
}

function shell() {
  return `
  <div class="cb-wrap">
    <style>
      .cb-wrap { padding: 20px; max-width: 980px; margin: 0 auto; font-size: 13px; line-height: 1.55; color: var(--foreground, inherit); }
      .cb-wrap h2 { font-size: 17px; font-weight: 600; margin: 0 0 4px; }
      .cb-wrap h3 { font-size: 14px; font-weight: 600; margin: 0 0 10px; }
      .cb-wrap .cb-sub { opacity: .65; margin-bottom: 16px; }
      .cb-card { border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
      .cb-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
      .cb-grid { display: grid; grid-template-columns: 130px 1fr; gap: 8px 12px; align-items: center; }
      .cb-wrap label { opacity: .8; }
      .cb-wrap input[type=text], .cb-wrap input[type=password] { width: 100%; padding: 6px 8px; border-radius: 6px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: transparent; color: inherit; font-size: 13px; }
      .cb-wrap button { padding: 6px 14px; border-radius: 7px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: color-mix(in srgb, currentColor 6%, transparent); color: inherit; cursor: pointer; font-size: 13px; }
      .cb-wrap button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
      .cb-wrap button.danger { color: #ef4444; border-color: color-mix(in srgb, #ef4444 40%, transparent); }
      .cb-wrap button:disabled { opacity: .45; cursor: not-allowed; }
      .cb-table { width: 100%; border-collapse: collapse; }
      .cb-table th, .cb-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); vertical-align: top; }
      .cb-table th { font-weight: 600; opacity: .7; font-size: 12px; }
      .cb-mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
      .cb-progress { height: 8px; border-radius: 4px; background: color-mix(in srgb, currentColor 10%, transparent); overflow: hidden; flex: 1; min-width: 160px; }
      .cb-progress > div { height: 100%; background: #2563eb; transition: width .3s; }
      .cb-msg { padding: 8px 12px; border-radius: 8px; margin-bottom: 12px; }
      .cb-msg.error { background: color-mix(in srgb, #ef4444 14%, transparent); color: #ef4444; }
      .cb-msg.ok { background: color-mix(in srgb, #10b981 14%, transparent); color: #10b981; }
      .cb-msg.info { background: color-mix(in srgb, #3b82f6 12%, transparent); }
      .cb-log { background: color-mix(in srgb, currentColor 5%, transparent); border-radius: 8px; padding: 10px 12px; max-height: 200px; overflow: auto; white-space: pre-wrap; font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; }
      .cb-src-list { max-height: 180px; overflow: auto; border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 8px; padding: 8px 10px; }
      .cb-src-list label { display: flex; gap: 8px; align-items: center; padding: 3px 0; opacity: 1; }
      .cb-muted { opacity: .6; }
      .cb-badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11px; background: color-mix(in srgb, currentColor 10%, transparent); }
      .cb-hint { font-size: 11.5px; opacity: .65; margin-top: 4px; }
      .cb-warn { font-size: 12px; color: #d97706; margin-top: 4px; }
    </style>

    <h2>备份恢复</h2>
    <div class="cb-sub">把 CloudCLI 的项目与会话历史加密备份到 Oracle 服务器；在新电脑上恢复即可获得相同的项目与对话。</div>

    <div id="cb-msg"></div>

    <div class="cb-card" id="cb-settings">
      <h3>服务器设置</h3>
      <div class="cb-grid">
        <label>服务器地址</label><input id="cb-server-url" type="text" placeholder="https://backup.example.com/cloudcli">
        <label>备份密钥</label><div id="cb-secret-area"></div>
        <label>加密密码</label>
        <div>
          <input id="cb-password" type="password" placeholder="用于加密备份文件，恢复时必须一致">
          <div class="cb-hint" id="cb-password-hint"></div>
        </div>
      </div>
      <div class="cb-row" style="margin-top:12px">
        <button class="primary" id="cb-save">保存设置</button>
        <button id="cb-test">测试连接</button>
        <span class="cb-muted" id="cb-settings-hint"></span>
      </div>
    </div>

    <div class="cb-card">
      <h3>立即备份</h3>
      <div class="cb-muted" style="margin-bottom:8px">勾选要备份的项目（默认全选）。数据库快照、设置与技能始终包含；未勾选项目的对话历史不会进入备份。</div>
      <div class="cb-row" style="margin-bottom:8px">
        <button id="cb-select-all">全选</button>
        <button id="cb-select-none">全不选</button>
        <span class="cb-muted" id="cb-selection-summary"></span>
      </div>
      <div class="cb-src-list" id="cb-src-list"><div class="cb-muted">加载项目列表…</div></div>
      <label style="display:flex;gap:8px;align-items:center;margin-top:10px">
        <input type="checkbox" id="cb-with-sources"> 同时备份所选项目的源码目录（自动排除 node_modules/.git 等）
      </label>
      <div class="cb-row" style="margin-top:12px">
        <button class="primary" id="cb-backup">开始备份</button>
        <span class="cb-muted" id="cb-last-backup"></span>
      </div>
    </div>

    <div class="cb-card">
      <h3>远程备份</h3>
      <div class="cb-row" style="margin-bottom:10px">
        <button id="cb-refresh-archives">刷新列表</button>
        <span class="cb-muted" id="cb-archives-hint"></span>
      </div>
      <div id="cb-archives"><div class="cb-muted">加载备份列表…</div></div>
    </div>

    <div class="cb-card" id="cb-job-card" style="display:none">
      <h3 id="cb-job-title">任务进度</h3>
      <div class="cb-row" style="margin-bottom:8px">
        <div class="cb-progress"><div id="cb-job-bar" style="width:0%"></div></div>
        <span class="cb-badge" id="cb-job-percent">0%</span>
        <span class="cb-muted" id="cb-job-phase"></span>
      </div>
      <div class="cb-log" id="cb-job-log"></div>
    </div>

    <div class="cb-card" id="cb-restore-card" style="display:none">
      <h3>恢复确认</h3>
      <div id="cb-preview"></div>
    </div>
  </div>`;
}

function setMessage(text, type = 'info') {
  s.message = text;
  s.messageType = type;
  const el = root?.querySelector('#cb-msg');
  if (el) el.innerHTML = text ? `<div class="cb-msg ${type}">${esc(text)}</div>` : '';
}

async function rpc(method, path, body) {
  return api.rpc(method, path, body);
}

function renderSecretArea() {
  const area = root.querySelector('#cb-secret-area');
  if (!area) return;
  if (s.config?.hasSecret) {
    area.innerHTML = '<div class="cb-muted">已设置（写入后不可在界面修改）。如确需更换，请手动编辑本机配置文件 <span class="cb-mono">~/.claude-code-ui/cloudcli-backup.json</span>。</div>';
  } else {
    area.innerHTML = `
      <input id="cb-secret" type="password" placeholder="BACKUP_SECRET（服务器生成，48 位）">
      <div class="cb-warn">⚠ 备份密钥只能填写一次，保存后界面将不再允许修改，请确认后填写并妥善记录。</div>`;
  }
  const hint = root.querySelector('#cb-password-hint');
  if (hint) {
    hint.textContent = s.config?.hasPassword
      ? '已设置。修改密码后，之前的备份仍需旧密码才能恢复。'
      : '请设置并牢记：恢复时必须与原密码完全一致，丢失无法找回。';
  }
}

async function loadConfig() {
  s.config = await rpc('GET', '/config');
  const urlInput = root.querySelector('#cb-server-url');
  if (urlInput && !urlInput.value) urlInput.value = s.config.serverUrl || '';
  renderSecretArea();
  root.querySelector('#cb-settings-hint').textContent =
    `${s.config.hasSecret ? '密钥已保存' : '未保存密钥'} · ${s.config.hasPassword ? '加密密码已保存' : '未保存加密密码'}`;
  root.querySelector('#cb-last-backup').textContent = s.config.lastBackupAt ? `上次备份：${fmtTime(s.config.lastBackupAt)}` : '还没有备份记录';
}

function renderProjectList() {
  const el = root.querySelector('#cb-src-list');
  if (!s.projects.length) { el.innerHTML = '<div class="cb-muted">没有项目记录</div>'; return; }
  el.innerHTML = s.projects.map((p) => `
    <label>
      <input type="checkbox" data-project-path="${esc(p.path)}" ${s.selected.has(p.path) ? 'checked' : ''}>
      <span>${esc(p.displayName)} <span class="cb-mono cb-muted">${esc(p.path)}</span></span>
      <span class="cb-muted">（${p.sessionCount} 个会话，约 ${fmtApprox(p.historySize)}${p.exists ? '' : '，目录不存在'}）</span>
    </label>`).join('');
  el.querySelectorAll('input[type=checkbox]').forEach((box) => {
    box.addEventListener('change', () => {
      const value = box.getAttribute('data-project-path');
      if (box.checked) s.selected.add(value); else s.selected.delete(value);
      updateSelectionSummary();
    });
  });
  updateSelectionSummary();
}

function updateSelectionSummary() {
  const chosen = s.projects.filter((p) => s.selected.has(p.path));
  const bytes = chosen.reduce((n, p) => n + (p.historySize || 0), 0);
  const el = root.querySelector('#cb-selection-summary');
  if (el) el.textContent = `已选 ${chosen.length} 个项目，对话历史约 ${fmtApprox(bytes)}`;
}

async function loadProjects() {
  const el = root.querySelector('#cb-src-list');
  try {
    const data = await rpc('GET', '/projects');
    s.projects = data.projects || [];
    if (!s.projectsLoaded) {
      s.projectsLoaded = true;
      for (const project of s.projects) s.selected.add(project.path); // 默认全选
    }
    renderProjectList();
  } catch (err) {
    el.innerHTML = `<div class="cb-muted">项目列表加载失败：${esc(err.message)}</div>`;
  }
}

async function loadArchives() {
  const el = root.querySelector('#cb-archives');
  const hint = root.querySelector('#cb-archives-hint');
  try {
    const data = await rpc('GET', '/archives');
    s.archives = data.archives || [];
    hint.textContent = `共 ${s.archives.length} 份（服务器自动保留最新 10 份）`;
    if (!s.archives.length) { el.innerHTML = '<div class="cb-muted">还没有远程备份</div>'; return; }
    el.innerHTML = `<table class="cb-table"><thead><tr><th>归档</th><th>项目</th><th>大小</th><th>时间</th><th style="width:130px">操作</th></tr></thead><tbody>
      ${s.archives.map((a) => `<tr>
        <td class="cb-mono">${esc(a.name)}</td>
        <td>${projectLabel(a)}</td>
        <td>${fmtSize(a.size)}</td>
        <td>${fmtTime(a.mtime)}</td>
        <td><button data-restore="${esc(a.name)}">恢复</button> <button class="danger" data-delete="${esc(a.name)}">删除</button></td>
      </tr>`).join('')}
    </tbody></table>`;
    el.querySelectorAll('[data-restore]').forEach((btn) => btn.addEventListener('click', () => prepareRestore(btn.getAttribute('data-restore'))));
    el.querySelectorAll('[data-delete]').forEach((btn) => btn.addEventListener('click', () => removeArchive(btn.getAttribute('data-delete'))));
  } catch (err) {
    el.innerHTML = `<div class="cb-muted">备份列表加载失败：${esc(err.message)}</div>`;
    hint.textContent = '';
  }
}

async function removeArchive(name) {
  if (!confirm(`确定删除远程备份 ${name}？此操作不可撤销。`)) return;
  try {
    await rpc('DELETE', `/archives/${encodeURIComponent(name)}`);
    setMessage(`已删除 ${name}`, 'ok');
    await loadArchives();
  } catch (err) {
    setMessage(`删除失败：${err.message}`, 'error');
  }
}

async function saveSettings() {
  const serverUrl = root.querySelector('#cb-server-url').value.trim();
  const secretInput = root.querySelector('#cb-secret');
  const secret = secretInput ? secretInput.value.trim() : '';
  const passwordInput = root.querySelector('#cb-password');
  const password = passwordInput.value;

  if (secret) {
    if (!confirm('备份密钥只能填写一次，保存后界面将不再允许修改。\n请确认密钥内容无误并已妥善记录。\n\n确定保存？')) return;
  }
  if (password && s.config?.hasPassword) {
    if (!confirm('修改加密密码后：新备份用新密码，之前的备份仍需要旧密码才能恢复。\n\n确定修改？')) return;
  }
  try {
    s.config = await rpc('POST', '/config', { serverUrl, secret, password });
    passwordInput.value = '';
    setMessage('设置已保存', 'ok');
    await loadConfig();
    await loadArchives();
  } catch (err) {
    setMessage(`保存失败：${err.message}`, 'error');
  }
}

async function testConnection() {
  try {
    const res = await rpc('POST', '/test');
    setMessage(`连接成功，服务器上有 ${res.archives} 份备份`, 'ok');
  } catch (err) {
    setMessage(`连接失败：${err.message}`, 'error');
  }
}

async function startBackup() {
  if (s.selected.size === 0) {
    setMessage('请至少勾选一个要备份的项目', 'error');
    return;
  }
  try {
    await rpc('POST', '/backup', { projects: [...s.selected], includeSources: s.includeSources });
    setMessage(`备份任务已开始（${s.selected.size} 个项目${s.includeSources ? '，含源码' : ''}）`, 'info');
    showJobCard('备份进度');
    startPolling();
  } catch (err) {
    setMessage(`无法开始备份：${err.message}`, 'error');
  }
}

async function prepareRestore(name) {
  try {
    await rpc('POST', '/restore/prepare', { name });
    setMessage(`正在下载并解包 ${name} …`, 'info');
    showJobCard('恢复准备');
    startPolling();
  } catch (err) {
    setMessage(`无法开始恢复：${err.message}`, 'error');
  }
}

function showJobCard(title) {
  const card = root.querySelector('#cb-job-card');
  card.style.display = '';
  root.querySelector('#cb-job-title').textContent = title;
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollJob, 1000);
  pollJob();
}

async function pollJob() {
  let data;
  try { data = await rpc('GET', '/job'); } catch { return; }
  s.job = data;
  showJobCard(data.kind === 'backup' ? '备份进度' : data.kind === 'restore-prepare' ? '恢复准备' : '恢复进度');
  root.querySelector('#cb-job-bar').style.width = `${data.percent}%`;
  root.querySelector('#cb-job-percent').textContent = `${data.percent}%`;
  root.querySelector('#cb-job-phase').textContent = data.phase || '';
  const logEl = root.querySelector('#cb-job-log');
  logEl.textContent = (data.log || []).join('\n');
  logEl.scrollTop = logEl.scrollHeight;

  if (data.state === 'running') return;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }

  if (data.state === 'error') {
    setMessage(`任务失败：${data.error}`, 'error');
    return;
  }
  if (data.state === 'done') {
    if (data.kind === 'backup') {
      setMessage(`备份完成：${data.result?.name || ''}`, 'ok');
      await loadArchives();
      await loadConfig();
    } else if (data.kind === 'restore-prepare') {
      s.preview = data.result;
      s.mappings = {};
      for (const p of s.preview.projects || []) s.mappings[p.path] = p.suggested || p.path;
      s.restoreSources = false;
      renderPreview();
      setMessage('准备完成，请确认路径映射后开始恢复', 'ok');
    } else if (data.kind === 'restore-apply') {
      setMessage('恢复完成！请重启 CloudCLI 以刷新项目与对话列表。', 'ok');
      root.querySelector('#cb-restore-card').style.display = 'none';
      await loadProjects();
    }
  }
}

function renderPreview() {
  const card = root.querySelector('#cb-restore-card');
  card.style.display = '';
  const preview = s.preview;
  const el = root.querySelector('#cb-preview');
  const projects = preview.projects || [];
  el.innerHTML = `
    <div class="cb-muted" style="margin-bottom:10px">
      归档：${esc(preview.archive)} · 来自 ${esc(preview.hostname || '未知主机')} · 创建于 ${fmtTime(preview.createdAt)}
    </div>
    <table class="cb-table">
      <thead><tr><th>备份中的项目</th><th>会话</th><th>恢复到（新路径）</th></tr></thead>
      <tbody>
        ${projects.map((p) => `<tr>
          <td><div>${esc(p.displayName)}</div><div class="cb-mono cb-muted">${esc(p.path)}</div></td>
          <td>${p.sessionCount}</td>
          <td><input type="text" data-map="${esc(p.path)}" value="${esc(p.suggested || p.path)}"></td>
        </tr>`).join('')}
      </tbody>
    </table>
    ${preview.includesSources?.length ? `
    <div style="margin-top:12px">
      <label><input type="checkbox" id="cb-restore-sources"> 同时恢复项目源码目录（${preview.includesSources.map((x) => esc(x.path)).join('、')}）</label>
      <div class="cb-muted">源码目录恢复会覆盖同名文件；不勾选则只恢复项目/对话历史。</div>
    </div>` : ''}
    <div class="cb-row" style="margin-top:14px">
      <button class="primary" id="cb-apply">开始恢复</button>
      <button id="cb-cancel-restore">取消</button>
      <span class="cb-muted">恢复会先做数据库合并，不删除本机已有数据。</span>
    </div>`;
  el.querySelectorAll('[data-map]').forEach((input) => {
    input.addEventListener('change', () => { s.mappings[input.getAttribute('data-map')] = input.value.trim(); });
  });
  root.querySelector('#cb-restore-sources')?.addEventListener('change', (e) => { s.restoreSources = e.target.checked; });
  root.querySelector('#cb-apply').addEventListener('click', applyRestore);
  root.querySelector('#cb-cancel-restore').addEventListener('click', () => { card.style.display = 'none'; s.preview = null; });
}

async function applyRestore() {
  try {
    await rpc('POST', '/restore/apply', { mapping: s.mappings, restoreSources: s.restoreSources });
    setMessage('恢复任务已开始', 'info');
    showJobCard('恢复进度');
    startPolling();
  } catch (err) {
    setMessage(`无法开始恢复：${err.message}`, 'error');
  }
}

function bind() {
  root.querySelector('#cb-save').addEventListener('click', saveSettings);
  root.querySelector('#cb-test').addEventListener('click', testConnection);
  root.querySelector('#cb-backup').addEventListener('click', startBackup);
  root.querySelector('#cb-refresh-archives').addEventListener('click', loadArchives);
  root.querySelector('#cb-select-all').addEventListener('click', () => {
    s.selected = new Set(s.projects.map((p) => p.path));
    renderProjectList();
  });
  root.querySelector('#cb-select-none').addEventListener('click', () => {
    s.selected.clear();
    renderProjectList();
  });
  root.querySelector('#cb-with-sources').addEventListener('change', (e) => { s.includeSources = e.target.checked; });
}

export async function mount(container, pluginApi) {
  root = container;
  api = pluginApi;
  root.innerHTML = shell();
  bind();
  try {
    await loadConfig();
    await Promise.all([loadProjects(), loadArchives()]);
    // 若上次任务仍在运行（例如页面切换），继续展示
    const job = await rpc('GET', '/job');
    if (job.state === 'running') { showJobCard('任务进行中'); startPolling(); }
  } catch (err) {
    setMessage(`初始化失败：${err.message}`, 'error');
  }
}

export function unmount(container) {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  container.innerHTML = '';
  root = null;
  api = null;
}
