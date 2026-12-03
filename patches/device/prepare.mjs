import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const [release, out] = process.argv.slice(2);
if (!release || !out) throw new Error('Expected release path and candidate directory');
const asset = 'index-DFrjJAZh.js';
const hotfix = 'index-DFrjJAZh-plugin-login-20261202.js';
const outputAsset = 'index-DFrjJAZh-device-v1.js';
const server = 'dist-server/server/index.js';
const ws = 'dist-server/server/modules/websocket/services/websocket-server.service.js';
const packageDir = path.dirname(fileURLToPath(import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const read = name => fs.readFileSync(path.join(release, name), 'utf8');
function verify(value, sha, name) {
  if (digest(value) !== sha) throw new Error(`Unexpected CloudCLI ${name}; candidate not applied`);
  return value;
}
function replace(source, from, to, count = 1) {
  if (source.split(from).length !== count + 1) throw new Error(`Unexpected occurrences: ${from}`);
  return source.replaceAll(from, to);
}

const installed = JSON.parse(read('package.json'));
if (installed.version !== '1.37.9') throw new Error('Expected CloudCLI 1.37.9');
verify(read('dist-server/server/modules/auth/auth.middleware.js'), '27cf931a2b0577f051023c5263d61096fced1dec2f4f355ccb917e26cc611403', 'auth middleware');
let entry = verify(read(server), 'cc8414acd56136853864be2de090872e2d223d621cfc76ca28d97d720bc24770', 'server');
let websocket = verify(read(ws), '666e14352c2bebc932c91c3f80a6b3b5b30a3f1b208c29d3f53af366301c15a4', 'WebSocket server');
let html = read('dist/index.html');
const originalAsset = verify(read(`dist/assets/${asset}`), '56e5817be3d4364cd0449a5aca9175c033a05692cb7e0412346d4901e33d11d7', 'front end');
const src = name => `<script type="module" crossorigin src="/assets/${name}"></script>`;
const usesHotfix = html.includes(src(hotfix));
verify(usesHotfix ? replace(html, src(hotfix), src(asset)) : html,
  '70b03e1bdf98965f0bc32696f35fb13fe2bc7ac779e839b466541b56a8c7a5dd', 'HTML');
const pluginOriginal = 'f.useEffect(()=>{l()},[l]);const c=f.useCallback';
const pluginFixed = 'f.useEffect(()=>{l();window.addEventListener("auth-token-refreshed",l);return()=>window.removeEventListener("auth-token-refreshed",l)},[l]);const c=f.useCallback';
let bundle = usesHotfix ? read(`dist/assets/${hotfix}`) : originalAsset;
if (usesHotfix && bundle !== replace(originalAsset, pluginOriginal, pluginFixed)) throw new Error('Unexpected plugin login hotfix');

entry = replace(entry, "import './load-env.js';", "import './load-env.js';\nimport { attachDeviceAuthorization } from './device-authorization/device-server.mjs';");
entry = replace(entry, 'import { initializeDatabase, sessionsDb }', 'import { initializeDatabase, sessionsDb, userDb }');
entry = replace(entry, 'createWebSocketServer(server, {\n    verifyClient: {', `const deviceAuth = attachDeviceAuthorization({ app, express, authenticateToken, userDb, platform: IS_PLATFORM,
    getMcpToken: () => browserUseService.getMcpToken(),
});
const deviceWebSocket = createWebSocketServer(server, {
    verifyDevice: deviceAuth.verifyUpgrade,
    verifyClient: {`);
entry = replace(entry, 'app.use(cors(', 'deviceAuth.track(deviceWebSocket);\napp.use(cors(');
websocket = replace(websocket, 'verifyClient: ((info) => verifyWebSocketClient(info, dependencies.verifyClient)),',
  'verifyClient: ((info) => (!dependencies.verifyDevice || dependencies.verifyDevice(info.req)) && verifyWebSocketClient(info, dependencies.verifyClient)),');

bundle = 'import "/__cloudcli_device/client.mjs";\nimport { createDevicePanel } from "/__cloudcli_device/panel.mjs";\n' + bundle;
bundle = replace(bundle, '{id:"about",labelKey:"mainTabs.about",icon:Z1}', '{id:"device",label:"Device",icon:J1},{id:"about",labelKey:"mainTabs.about",icon:Z1}');
bundle = replace(bundle, 'n(r.labelKey)]},r.id)', 'r.label??n(r.labelKey)]},r.id)', 2);
bundle = replace(bundle, 'c==="about"&&s.jsx($st,{})', 'c==="device"&&s.jsx(CloudCLIDevicePanel,{}),c==="about"&&s.jsx($st,{})');
bundle = replace(bundle, 'function eot({activeTab:e,onChange:t})',
  'const CloudCLIDevicePanel=createDevicePanel(f,token=>B1(token));function eot({activeTab:e,onChange:t})');
html = replace(html, src(usesHotfix ? hotfix : asset), src(outputAsset));

const outputs = { [server]: entry, [ws]: websocket, 'dist/index.html': html, [`dist/assets/${outputAsset}`]: bundle };
for (const [name, contents] of Object.entries(outputs)) {
  const target = path.join(out, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, { flag: 'wx' });
}
const serviceDir = path.join(out, 'dist-server/server/device-authorization');
fs.mkdirSync(path.join(serviceDir, 'device-ui'), { recursive: true });
for (const name of ['device-server.mjs', 'device-store.mjs', 'device-cli.mjs']) {
  fs.copyFileSync(path.join(packageDir, name), path.join(serviceDir, name), fs.constants.COPYFILE_EXCL);
}
for (const name of ['pair.html', 'device-client.mjs', 'device-panel.mjs', 'device.css']) {
  fs.copyFileSync(path.join(packageDir, name), path.join(serviceDir, 'device-ui', name), fs.constants.COPYFILE_EXCL);
}
console.log(`Candidate prepared for CloudCLI ${installed.version}${usesHotfix ? ' with plugin login hotfix' : ''}.`);
