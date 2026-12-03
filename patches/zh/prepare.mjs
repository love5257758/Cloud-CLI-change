import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const [release, out] = process.argv.slice(2);
if (!release || !out) throw new Error('Expected release and candidate directories');
const packageDir = path.dirname(fileURLToPath(import.meta.url));
const ui = 'dist-server/server/device-authorization/device-ui';
const before = 'index-DFrjJAZh-device-v1.js';
const after = 'index-DFrjJAZh-device-zh1.js';
const digest = contents => createHash('sha256').update(contents).digest('hex');
function checked(file, ...hashes) {
  const contents = fs.readFileSync(path.join(release, file), 'utf8');
  if (!hashes.includes(digest(contents))) throw new Error(`Installed ${file} does not match the audited device-authorization release.`);
  return contents;
}
function replace(source, original, replacement, count = 1) {
  if (source.split(original).length !== count + 1) throw new Error(`Unexpected occurrences of ${original}`);
  return source.replaceAll(original, replacement);
}

const expectedUI = {
  'device-panel.mjs': '17e3377e73121ce493a9ba61a9822c325d6e29b9136e47b57a88992c81053bfd',
  'device-client.mjs': '607c7829820c648bec4a15e14e88f792df0c93a0a9cab50c19c81d0efb982ad7',
  'pair.html': 'd960ee54cafc5fb2f1d65e6ce1fa7add7a4eff092a9d47e32d45718a29c6f6a1',
};
for (const [name, sha] of Object.entries(expectedUI)) checked(`${ui}/${name}`, sha);
let html = checked('dist/index.html', '3383da799a46c36f6be22be27f37b5971afd1d8de9deec3fde5bb1f405e3aa06');
let bundle = checked(`dist/assets/${before}`,
  'c20b3ef7306fa8d4ec1aa753b0e589449a95404830e71a3e8f813452c5f43d86',
  '0e6a86cdc051f5c829694f4e73f9c37eb035094ef9ec4cf4ec6a1cbcb842725f');
html = replace(html, `/assets/${before}`, `/assets/${after}`);
bundle = replace(bundle, '/__cloudcli_device/client.mjs"', '/__cloudcli_device/client.mjs?ui=zh1"');
bundle = replace(bundle, '/__cloudcli_device/panel.mjs"', '/__cloudcli_device/panel.mjs?ui=zh1"');
bundle = replace(bundle, 'const CloudCLIDevicePanel=createDevicePanel(f,token=>B1(token));',
  'const CloudCLIDevicePanelView=createDevicePanel(f,token=>B1(token));function CloudCLIDevicePanel(){const{i18n}=Ae("settings");return s.jsx(CloudCLIDevicePanelView,{language:i18n.resolvedLanguage||i18n.language});}');
bundle = replace(bundle, 'function eot({activeTab:e,onChange:t}){const{t:n}=Ae("settings");',
  'function eot({activeTab:e,onChange:t}){const{t:n,i18n:deviceI18n}=Ae("settings");const deviceZh=(deviceI18n.resolvedLanguage||deviceI18n.language)==="zh-CN";');
bundle = replace(bundle, 'r.label??n(r.labelKey)]},r.id)', 'r.id==="device"&&deviceZh?"设备":r.label??n(r.labelKey)]},r.id)', 2);
const changes = { 'dist/index.html': html, [`dist/assets/${after}`]: bundle };
for (const name of Object.keys(expectedUI)) changes[`${ui}/${name}`] = fs.readFileSync(path.join(packageDir, name));
for (const [name, contents] of Object.entries(changes)) {
  const target = path.join(out, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, { flag: 'wx' });
}
console.log('CloudCLI Device language update candidate prepared.');
