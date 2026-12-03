import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { app: { type: 'string' }, home: { type: 'string' }, check: { type: 'boolean' } } });
if (!values.app) throw new Error('用法：node update.mjs --app <CloudCLI npm 包目录> [--check]');
const app = fs.realpathSync(values.app);
const home = fs.realpathSync(values.home || os.homedir());
const release = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
if (release.name !== '@cloudcli-ai/cloudcli' || release.version !== '1.37.9') {
  throw new Error('需要原版 npm 包 @cloudcli-ai/cloudcli@1.37.9。');
}
const hash = data => createHash('sha256').update(data).digest('hex');
const baseline = JSON.parse(fs.readFileSync(path.join(repo, 'baseline.json'), 'utf8'));
for (const [relative, expected] of Object.entries(baseline)) {
  const file = path.join(app, relative);
  if (fs.realpathSync(file) !== file || hash(fs.readFileSync(file)) !== expected) {
    throw new Error(`原版文件不匹配，未应用更新：${relative}`);
  }
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
function run(script, args) {
  execFileSync(process.execPath, [...process.execArgv, path.join(repo, 'patches', script), ...args], { stdio: 'inherit' });
}

const auth = 'dist-server/server';
const addon = `${auth}/device-authorization`;
const serverFiles = Object.keys(baseline).filter(relative => relative.startsWith('dist-server/'));
const pluginParent = path.join(home, '.claude-code-ui', 'plugins');
const plugin = path.join(pluginParent, 'cloudcli-backup');
const vendorRoot = path.join(repo, 'vendor');
const pluginRoot = path.join(repo, 'plugins', 'cloudcli-backup');

function overlay(source, destination) {
  fs.cpSync(source, destination, { recursive: true, force: true });
}

const build = fs.mkdtempSync(path.join(values.check ? os.tmpdir() : path.dirname(app), 'cloudcli-custom-build-'));
try {
  const stage = path.join(build, 'package');
  const v1 = path.join(build, 'device');
  const zh = path.join(build, 'localized');
  copy(path.join(app, 'package.json'), path.join(stage, 'package.json'));
  for (const file of serverFiles) copy(path.join(app, file), path.join(stage, file));
  overlay(path.join(vendorRoot, 'dist'), path.join(stage, 'dist'));
  overlay(path.join(vendorRoot, 'dist-server'), path.join(stage, 'dist-server'));
  overlay(path.join(repo, 'patches', 'auth', 'server'), path.join(stage, auth));
  run('plugin-login.mjs', ['apply', path.join(stage, 'dist')]);
  run('device/prepare.mjs', [stage, v1]);
  overlay(v1, stage);
  run('zh/prepare.mjs', [stage, zh]);
  overlay(zh, stage);
  if (values.check) {
    console.log('已用原版文件生成完整候选版本。当前安装与插件目录未改动。');
  } else {
    install(stage);
  }
} finally {
  fs.rmSync(build, { recursive: true, force: true });
}

function install(stage) {
  if (fs.existsSync(path.join(app, addon))) throw new Error('目标已存在设备授权目录，拒绝覆盖。');
  fs.mkdirSync(pluginParent, { recursive: true });
  if (fs.existsSync(plugin) && fs.realpathSync(plugin) !== plugin) throw new Error('插件目录不能是链接。');
  const pluginStage = fs.mkdtempSync(path.join(pluginParent, '.cloudcli-backup-stage-'));
  const rollback = fs.mkdtempSync(path.join(path.dirname(app), 'cloudcli-custom-rollback-'));
  const undo = [];
  try {
    overlay(pluginRoot, pluginStage);
    // Keep dependencies already installed for this machine; the staged copy only contains plugin code.
    const backupPlugin = `${pluginStage}.previous`;
    const hadPlugin = fs.existsSync(plugin);
    const originalDist = path.join(app, 'dist');
    const savedDist = path.join(rollback, 'dist');
    fs.renameSync(originalDist, savedDist);
    undo.push(() => fs.renameSync(savedDist, originalDist));
    fs.renameSync(path.join(stage, 'dist'), originalDist);
    undo.push(() => fs.renameSync(originalDist, path.join(stage, 'dist')));
    for (const relative of serverFiles) {
      const target = path.join(app, relative);
      const saved = path.join(rollback, relative);
      copy(target, saved);
      undo.push(() => fs.copyFileSync(saved, target));
      copy(path.join(stage, relative), target);
    }
    fs.renameSync(path.join(stage, addon), path.join(app, addon));
    undo.push(() => fs.renameSync(path.join(app, addon), path.join(stage, addon)));
    if (hadPlugin) {
      fs.renameSync(plugin, backupPlugin);
      undo.push(() => fs.renameSync(backupPlugin, plugin));
      // Preserve platform-matched packages and user-provided path mappings across updates.
      for (const item of ['node_modules', 'project-map.json']) {
        const old = path.join(backupPlugin, item);
        const next = path.join(pluginStage, item);
        if (!fs.existsSync(old)) continue;
        fs.renameSync(old, next);
        undo.push(() => fs.renameSync(next, old));
      }
    }
    fs.renameSync(pluginStage, plugin);
    console.log(`已应用定制。原版文件备份：${rollback}`);
    if (hadPlugin) console.log(`旧插件文件备份：${backupPlugin}`);
    console.log(`插件目录：${plugin}`);
  } catch (error) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (error) { failures.push(error.message); }
    }
    if (failures.length) console.error(`部分操作未恢复。备份目录：${rollback}\n${failures.join('\n')}`);
    throw error;
  } finally {
    if (fs.existsSync(pluginStage)) fs.rmSync(pluginStage, { recursive: true, force: true });
  }
}
