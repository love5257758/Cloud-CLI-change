import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

export const lifetime = 15 * 60_000;
const challengeLifetime = 60_000;
const random = (bytes = 32) => randomBytes(bytes).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const idPattern = /^[A-Za-z0-9_-]{24}$/;

export class DeviceError extends Error {
  constructor(code, status = 400) { super(code); this.status = status; }
}

function canonicalKey(jwk) {
  if (jwk?.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.d ||
      !/^[\w-]{43}$/.test(jwk.x ?? '') || !/^[\w-]{43}$/.test(jwk.y ?? '')) {
    throw new DeviceError('invalid_key');
  }
  const key = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
  try { createPublicKey({ key, format: 'jwk' }); }
  catch { throw new DeviceError('invalid_key'); }
  return JSON.stringify(key);
}

export function describeDevice(agent = '') {
  if (/HarmonyOS|OpenHarmony/i.test(agent)) return 'HarmonyOS';
  if (/iPhone/i.test(agent)) return 'iPhone';
  if (/iPad|Macintosh.*Mobile/i.test(agent)) return 'iPad';
  if (/Android/i.test(agent)) return /Mobile/i.test(agent) ? 'Android phone' : 'Android tablet';
  if (/Windows/i.test(agent)) return 'Windows';
  if (/Macintosh/i.test(agent)) return 'macOS';
  if (/Linux/i.test(agent)) return 'Linux';
  return 'Unknown device';
}

export function openDeviceStore(db, { origin, now = Date.now }) {
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS codes (id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL,
      expires INTEGER NOT NULL, used INTEGER, cancelled INTEGER);
    CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, public_key TEXT NOT NULL,
      type TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
      seen INTEGER NOT NULL, activated INTEGER, revoked INTEGER);
    CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, device TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS device_sessions ON sessions(device);
    CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, purpose TEXT NOT NULL,
      device TEXT, public_key TEXT NOT NULL, expires INTEGER NOT NULL, message TEXT NOT NULL);`);
  const query = sql => db.prepare(sql);
  const statements = {
    codeAdd: query('INSERT INTO codes(id,digest,expires) VALUES (?,?,?)'),
    codeUse: query('UPDATE codes SET used=? WHERE digest=? AND expires>? AND used IS NULL AND cancelled IS NULL'),
    codeCancel: query('UPDATE codes SET cancelled=? WHERE id=? AND used IS NULL AND cancelled IS NULL'),
    codes: query('SELECT id,expires FROM codes WHERE expires>? AND used IS NULL AND cancelled IS NULL ORDER BY expires'),
    codePrune: query('DELETE FROM codes WHERE expires<?'),
    deviceGet: query('SELECT * FROM devices WHERE id=? AND revoked IS NULL'),
    deviceAdd: query('INSERT INTO devices(id,public_key,type,created,seen) VALUES (?,?,?,?,?)'),
    devices: query('SELECT id,type,note,created,seen,activated,revoked FROM devices ORDER BY created DESC'),
    seen: query('UPDATE devices SET seen=? WHERE id=? AND seen<?'),
    activate: query('UPDATE devices SET activated=? WHERE id=? AND activated IS NULL AND revoked IS NULL'),
    note: query('UPDATE devices SET note=? WHERE id=?'),
    revoke: query('UPDATE devices SET revoked=? WHERE id=? AND revoked IS NULL'),
    sessionGet: query('SELECT d.id,s.expires FROM sessions s JOIN devices d ON s.device=d.id WHERE s.digest=? AND s.expires>? AND d.revoked IS NULL'),
    sessionAdd: query('INSERT INTO sessions VALUES (?,?,?)'),
    sessionRevoke: query('DELETE FROM sessions WHERE device=?'),
    sessionPrune: query('DELETE FROM sessions WHERE expires<=?'),
    challengePrune: query('DELETE FROM challenges WHERE expires<=?'),
    challengeAdd: query('INSERT INTO challenges VALUES (?,?,?,?,?,?)'),
    challengeGet: query('SELECT * FROM challenges WHERE id=? AND expires>?'),
    challengeDelete: query('DELETE FROM challenges WHERE id=?'),
  };
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function issueSession(device, time) {
    const token = random();
    statements.sessionPrune.run(time);
    statements.sessionAdd.run(hash(token), device, time + lifetime);
    statements.seen.run(time, device, time - 60_000);
    return { token, device, expires: time + lifetime };
  }
  return {
    issueCode() {
      const time = now();
      const id = random(18);
      const code = randomBytes(10).toString('hex').toUpperCase().match(/.{5}/g).join('-');
      statements.codePrune.run(time);
      if (statements.codes.all(time).length >= 10) throw new DeviceError('too_many_codes', 429);
      statements.codeAdd.run(id, hash(code.replaceAll('-', '')), time + lifetime);
      return { id, code, expires: time + lifetime };
    },
    cancelCode(id) { statements.codeCancel.run(now(), id); },
    list() { return { devices: statements.devices.all(), codes: statements.codes.all(now()) }; },
    note(id, note) {
      if (typeof note !== 'string' || note.length > 100) throw new DeviceError('invalid_note');
      if (!statements.note.run(note.trim(), id).changes) throw new DeviceError('unknown_device', 404);
    },
    revoke(id) {
      transaction(() => {
        statements.revoke.run(now(), id);
        statements.sessionRevoke.run(id);
      });
    },
    activate(id) { statements.activate.run(now(), id); },
    session(token) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) return null;
      const time = now();
      const session = statements.sessionGet.get(hash(token), time);
      if (session) statements.seen.run(time, session.id, time - 60_000);
      return session ?? null;
    },
    challenge(input) {
      const time = now();
      const { purpose, device } = input;
      let publicKey;
      if (purpose === 'pair') publicKey = canonicalKey(input.publicKey);
      else if (purpose === 'renew' && typeof device === 'string' && idPattern.test(device)) {
        const row = statements.deviceGet.get(device);
        if (!row) throw new DeviceError('pair_required', 403);
        publicKey = row.public_key;
      } else throw new DeviceError('invalid_action');
      const id = random(18);
      const message = JSON.stringify(['CloudCLI device authorization v1', origin, purpose, id, random(), hash(publicKey)]);
      statements.challengePrune.run(time);
      statements.challengeAdd.run(id, purpose, purpose === 'renew' ? device : null, publicKey, time + challengeLifetime, message);
      return { id, message };
    },
    prove(input, agent) {
      const time = now();
      if (typeof input.id !== 'string' || !idPattern.test(input.id) ||
          typeof input.signature !== 'string' || !/^[\w-]{86}$/.test(input.signature)) {
        throw new DeviceError('invalid_proof');
      }
      const challenge = transaction(() => {
        const row = statements.challengeGet.get(input.id, time);
        if (!row) throw new DeviceError('invalid_proof', 403);
        statements.challengeDelete.run(input.id);
        return row;
      });
      const key = createPublicKey({ key: JSON.parse(challenge.public_key), format: 'jwk' });
      if (!verify('sha256', Buffer.from(challenge.message), { key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(input.signature, 'base64url'))) throw new DeviceError('invalid_proof', 403);
      return transaction(() => {
        if (challenge.purpose === 'renew') {
          if (!statements.deviceGet.get(challenge.device)) throw new DeviceError('pair_required', 403);
          return issueSession(challenge.device, now());
        }
        const code = typeof input.code === 'string' ? input.code.trim().toUpperCase().replaceAll('-', '') : '';
        const pairedAt = now();
        if (!/^[0-9A-F]{20}$/.test(code) || !statements.codeUse.run(pairedAt, hash(code), pairedAt).changes) {
          throw new DeviceError('invalid_code', 403);
        }
        const device = random(18);
        statements.deviceAdd.run(device, challenge.public_key, describeDevice(agent), pairedAt, pairedAt);
        return issueSession(device, pairedAt);
      });
    },
  };
}
