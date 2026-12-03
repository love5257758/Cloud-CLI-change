import { createRequire } from 'node:module';
import { openDeviceStore } from './device-store.mjs';

const require = createRequire(import.meta.url);
const [action, file, origin] = process.argv.slice(2);
if (!['issue', 'check'].includes(action) || !file || !origin?.startsWith('https://') || new URL(origin).origin !== origin) {
  throw new Error('Expected issue or check, the device database, and the public HTTPS origin');
}
process.umask(0o077);
const db = new (require('better-sqlite3'))(file);
try {
  const devices = openDeviceStore(db, { origin });
  if (action === 'issue') {
    const { code, expires } = devices.issueCode();
    console.log(`Device code: ${code}\nExpires: ${new Date(expires).toISOString()}`);
  }
} finally { db.close(); }
