import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { DeviceError, openDeviceStore } from './device-store.mjs';

const require = createRequire(import.meta.url);
const base = '/__cloudcli_device';
const cookie = '__Host-cloudcli_device';
const decode = request => {
  const uri = request.originalUrl ?? request.url ?? '';
  return uri.split('?')[0];
};
const equal = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  Buffer.byteLength(left) === Buffer.byteLength(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const loopback = ip => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);

function rateLimiter() {
  const windows = new Map();
  return (request, label, perIp, total) => {
    const now = Date.now();
    const socket = request.socket.remoteAddress;
    const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
    const ip = loopback(socket) && isIP(forwarded) ? forwarded : socket;
    for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
    if (windows.size >= 2048) return false;
    const take = (key, max) => {
      const entry = windows.get(key) ?? { count: 0, until: now + 60_000 };
      windows.set(key, entry);
      return ++entry.count <= max;
    };
    return take(`${label}:${ip}`, perIp) && take(label, total);
  };
}

export function attachDeviceAuthorization({ app, express, authenticateToken, userDb, platform,
  origin = process.env.CLOUDCLI_DEVICE_ORIGIN, file = process.env.CLOUDCLI_DEVICE_DB,
  getMcpToken, database, comparePassword = (password, hash) => require('bcrypt').compare(password, hash),
  uiDir = new URL('./device-ui/', import.meta.url) }) {
  if (platform || !origin || new URL(origin).origin !== origin || !origin.startsWith('https://') || !file) {
    throw new Error('CloudCLI device authorization requires OSS mode, the public HTTPS origin and its own database');
  }
  const store = openDeviceStore(database ?? new (require('better-sqlite3'))(file), { origin });
  const shell = readFileSync(new URL('pair.html', uiDir));
  const client = readFileSync(new URL('device-client.mjs', uiDir));
  const panel = readFileSync(new URL('device-panel.mjs', uiDir));
  const style = readFileSync(new URL('device.css', uiDir));
  const limit = rateLimiter();
  const live = new Map();
  const readSession = req => {
    const values = String(req.headers.cookie ?? '').split(';').map(item => item.trim())
      .filter(item => item.startsWith(`${cookie}=`));
    return values.length === 1 ? store.session(values[0].slice(cookie.length + 1)) : null;
  };
  const denied = res => res.status(428).set('X-CloudCLI-Device', 'required').json({ error: 'pair_required' });
  const checkOrigin = req => req.headers.origin === origin;
  function trackConnection(id, transport, disconnect) {
    const connections = live.get(id) ?? new Set();
    live.set(id, connections);
    connections.add(disconnect);
    transport.once('close', () => {
      connections.delete(disconnect);
      if (!connections.size && live.get(id) === connections) live.delete(id);
    });
  }

  function isMachineRequest(req, route) {
    if (req.method !== 'POST' || req.headers.origin || req.headers['sec-fetch-site']) return false;
    // Upstream validates its own Agent API key. Keep the original server-to-server route.
    if (route === '/api/agent' || route === '/api/agent/') return true;
    if (!/^\/api\/browser-use-mcp\/tools\/[a-z_]+$/.test(route) || !loopback(req.socket.remoteAddress) ||
        req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) return false;
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    return equal(bearer || req.headers['x-browser-use-mcp-token'], getMcpToken?.());
  }

  app.use((req, res, next) => {
    const route = decode(req);
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read && route === '/health') return next();
    if (isMachineRequest(req, route)) {
      if (!limit(req, 'machine', 90, 300)) return res.sendStatus(429);
      return next();
    }
    res.set('Cache-Control', 'no-store');
    if (route === base || route.startsWith(`${base}/`)) return next();
    if (req.headers.origin && !checkOrigin(req)) return res.sendStatus(403);
    const session = readSession(req);
    if (!session) {
      if (read && (req.headers['sec-fetch-mode'] === 'navigate' || String(req.headers.accept).includes('text/html'))) {
        return res.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
          .set('X-Content-Type-Options', 'nosniff').type('html').send(shell);
      }
      return denied(res);
    }
    req.cloudcliDevice = session;
    if (req.method === 'GET' && String(req.headers.accept).includes('text/event-stream')) {
      trackConnection(session.id, res, () => res.destroy());
    }
    if (req.method === 'POST' && /^\/api\/auth\/login\/?$/i.test(route) && !limit(req, 'login', 12, 40)) {
      return res.sendStatus(429);
    }
    if (/^\/api\/auth\/(?:login|user)\/?$/i.test(route)) {
      res.once('finish', () => {
        if (res.statusCode === 200) {
          try { store.activate(session.id); }
          catch { console.error('CloudCLI device activation bookkeeping failed'); }
        }
      });
    }
    next();
  });

  const router = express.Router();
  router.get('/client.mjs', (_req, res) => res.type('application/javascript').send(client));
  router.get('/panel.mjs', (_req, res) => res.type('application/javascript').send(panel));
  router.get('/device.css', (_req, res) => res.type('text/css').send(style));
  router.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET' && (!checkOrigin(req) || !req.is('application/json'))) return res.sendStatus(403);
    if (!limit(req, 'device', 60, 240)) return res.status(429).json({ error: 'try_later' });
    next();
  }, express.json({ limit: '4kb' }));
  router.get('/status', (req, res) => res.json(readSession(req)));
  router.post('/challenge', (req, res) => res.json(store.challenge(req.body ?? {})));
  router.post('/prove', (req, res) => {
    const result = store.prove(req.body ?? {}, req.headers['user-agent']);
    res.cookie(cookie, result.token, { secure: true, httpOnly: true, sameSite: 'strict', path: '/', maxAge: 900_000 });
    res.json({ id: result.device, expires: result.expires });
  });
  router.use('/admin', (req, res, next) => {
    if (!/^Bearer [A-Za-z0-9._-]+$/.test(req.headers.authorization ?? '')) return res.sendStatus(401);
    req.cloudcliDevice = readSession(req);
    return req.cloudcliDevice ? next() : denied(res);
  }, authenticateToken);
  router.get('/admin', (req, res) => {
    store.activate(req.cloudcliDevice.id);
    res.json({ ...store.list(), current: req.cloudcliDevice.id });
  });
  const reauthenticate = async (req, res, next) => {
    try {
      if (!limit(req, 'confirm', 8, 24)) throw new DeviceError('try_later', 429);
      const password = req.body?.password;
      const user = userDb.getUserByUsername(req.user.username);
      if (!user || typeof password !== 'string' || !password || Buffer.byteLength(password) > 1024 ||
          !await comparePassword(password, user.password_hash)) throw new DeviceError('incorrect_password', 403);
      if (!readSession(req)) return denied(res);
      next();
    } catch (error) { next(error); }
  };
  router.post('/admin/codes', reauthenticate, (_req, res) => res.status(201).json(store.issueCode()));
  router.post('/admin/codes/:id/cancel', reauthenticate, (req, res) => {
    store.cancelCode(req.params.id);
    res.sendStatus(204);
  });
  router.post('/admin/devices/:id/note', (req, res) => {
    store.note(req.params.id, req.body?.note);
    res.sendStatus(204);
  });
  router.post('/admin/devices/:id/revoke', reauthenticate, (req, res) => {
    const id = req.params.id;
    store.revoke(id);
    for (const disconnect of live.get(id) ?? []) disconnect();
    if (req.cloudcliDevice.id === id) res.clearCookie(cookie, { secure: true, httpOnly: true, sameSite: 'strict', path: '/' });
    res.sendStatus(204);
  });
  router.use((_req, res) => res.sendStatus(404));
  router.use((error, _req, res, _next) => {
    if (error instanceof DeviceError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.too.large' || error.type === 'entity.parse.failed') return res.sendStatus(error.status);
    console.error('CloudCLI device authorization request failed', error.name);
    return res.status(500).json({ error: 'device_unavailable' });
  });
  app.use(base, router);

  return {
    verifyUpgrade(req) {
      // Network and SQL failures leave the upgrade closed.
      try {
        if (!checkOrigin(req)) return false;
        req.cloudcliDevice = readSession(req);
        return !!req.cloudcliDevice;
      } catch { return false; }
    },
    track(wss) {
      wss.prependListener('connection', (socket, request) => {
        trackConnection(request.cloudcliDevice.id, socket, () => socket.terminate());
      });
    },
  };
}
