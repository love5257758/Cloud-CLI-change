import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  app: { type: 'string' }, origin: { type: 'string' }, port: { type: 'string', default: '8869' },
  workspace: { type: 'string' }, 'issue-code': { type: 'boolean' },
} });
if (!values.app || !values.origin || new URL(values.origin).origin !== values.origin || !values.origin.startsWith('https://')) {
  throw new Error('用法：node start.mjs --app <CloudCLI npm 包目录> --origin https://cloudcli.example.com [--port 8869] [--issue-code]');
}
const port = Number(values.port);
if (!/^\d{1,5}$/.test(values.port) || port < 1024 || port > 65535) throw new Error('本机端口必须在 1024 到 65535 之间。');
const app = fs.realpathSync.native(values.app);
const home = os.homedir();
const workspace = path.resolve(values.workspace || process.env.CLOUDCLI_BACKUP_WORKSPACE_ROOT || path.join(home, 'cloudcli-workspaces'));
const deviceDb = process.env.CLOUDCLI_DEVICE_DB || path.join(home, '.cloudcli-device', 'devices.sqlite');
fs.mkdirSync(path.dirname(deviceDb), { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  HOST: '127.0.0.1', SERVER_PORT: String(port), NODE_ENV: 'production',
  CLOUDCLI_DEVICE_ORIGIN: values.origin, CLOUDCLI_DEVICE_DB: deviceDb,
  CLOUDCLI_BACKUP_WORKSPACE_ROOT: workspace,
};
const server = path.join(app, 'dist-server', 'server');
const args = values['issue-code'] ? [path.join(server, 'device-authorization', 'device-cli.mjs'), 'issue', deviceDb, values.origin] :
  [path.join(server, 'modules', 'cli', 'cli.js'), 'start', '--port', String(port)];
const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
