import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const root = process.argv[3] ?? '/opt/cloudcli/current/dist';
const oldName = 'index-DFrjJAZh.js';
const newName = 'index-DFrjJAZh-plugin-login-20261202.js';
const oldPath = path.join(root, 'assets', oldName);
const newPath = path.join(root, 'assets', newName);
const indexPath = path.join(root, 'index.html');
const oldHash = '56e5817be3d4364cd0449a5aca9175c033a05692cb7e0412346d4901e33d11d7';
const indexHash = '70b03e1bdf98965f0bc32696f35fb13fe2bc7ac779e839b466541b56a8c7a5dd';
const needle = 'f.useEffect(()=>{l()},[l]);const c=f.useCallback';
const replacement = 'f.useEffect(()=>{l();window.addEventListener("auth-token-refreshed",l);return()=>window.removeEventListener("auth-token-refreshed",l)},[l]);const c=f.useCallback';
const oldTag = `<script type="module" crossorigin src="/assets/${oldName}"></script>`;
const newTag = `<script type="module" crossorigin src="/assets/${newName}"></script>`;

const js = fs.readFileSync(oldPath, 'utf8');
const html = fs.readFileSync(indexPath, 'utf8');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
if (sha256(js) !== oldHash || sha256(html) !== indexHash) {
  throw new Error('Installed front end differs from audited 1.37.9 build; no patch applied');
}
if (js.split(needle).length !== 2 || html.split(oldTag).length !== 2) {
  throw new Error('Front end patch anchors are not unique; no patch applied');
}
if (fs.existsSync(newPath)) {
  throw new Error('Target asset already exists; no patch applied');
}

if (process.argv[2] === 'check') {
  console.log('Front end 1.37.9 hashes and patch anchors verified.');
} else if (process.argv[2] === 'apply') {
  const nextJs = js.replace(needle, replacement);
  const nextHtml = html.replace(oldTag, newTag);
  fs.writeFileSync(newPath, nextJs, { flag: 'wx', mode: 0o644 });
  const tempIndex = `${indexPath}.plugin-login-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempIndex, nextHtml, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tempIndex, indexPath);
  } catch (error) {
    try { fs.unlinkSync(tempIndex); } catch { /* nothing to clean */ }
    try { fs.unlinkSync(newPath); } catch { /* nothing to clean */ }
    throw error;
  }
  console.log('Front end now reloads plugins after login.');
} else {
  throw new Error('Expected check or apply');
}
