const base = '/__cloudcli_device';
const rawFetch = window.fetch.bind(window);
let expires = 0;
let inFlight;
let database;
const pairScreen = document.querySelector('#cloudcli-device-pair');

function db() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('cloudcli-device-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('device');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

async function storage(method, value) {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('device', method === 'get' ? 'readonly' : 'readwrite');
    const store = tx.objectStore('device');
    const request = method === 'put' ? store.put(value, 'binding') : store[method]('binding');
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

async function api(path, payload) {
  const options = { cache: 'no-store', credentials: 'same-origin' };
  if (payload) Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const res = await rawFetch(base + path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'device_unavailable');
  return data;
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function prove(binding, params, code) {
  const { id, message } = await api('/challenge', params);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, binding.key, new TextEncoder().encode(message));
  return api('/prove', { id, signature: base64url(signature), code });
}

export async function ensureDevice(force = false) {
  if (inFlight) return inFlight;
  if (!force && expires - Date.now() > 90_000) return true;
  inFlight = (async () => {
    const session = await api('/status');
    if (!force && session && session.expires - Date.now() > 90_000) {
      expires = session.expires;
      return true;
    }
    const binding = await storage('get');
    if (!binding?.id) return !!session;
    try {
      const renewed = await prove(binding, { purpose: 'renew', device: binding.id });
      expires = renewed.expires;
      return true;
    } catch (error) {
      if (error.message !== 'pair_required') throw error;
      await storage('delete');
      expires = 0;
      return false;
    }
  })().finally(() => { inFlight = undefined; });
  return inFlight;
}

async function pair(code) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const binding = { key: keys.privateKey };
  const publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
  // Verify that the private key can round-trip through this web container before consuming the code.
  await storage('put', binding);
  const saved = await storage('get');
  const result = await prove(saved, { purpose: 'pair', publicKey }, code);
  await storage('put', { ...saved, id: result.id });
}

const messages = {
  invalid_code: 'This code is invalid, expired, or already used. Generate a new code if needed.',
  try_later: 'Too many requests. Wait a minute and retry.',
  device_unavailable: 'CloudCLI could not check this device. Retry in a moment.',
};

if (pairScreen) {
  let preferred;
  try {
    preferred = localStorage.getItem('userLanguage');
    const preferences = JSON.parse(localStorage.getItem('user-preferences'));
    preferred = preferences?.userLanguage ?? preferred;
  } catch { /* Some embedded browsers disable storage. */ }
  const zh = preferred ? preferred === 'zh-CN' : /^zh(?:-Hans|-CN|-SG)?$/i.test(navigator.language);
  const title = zh ? 'CloudCLI · 设备授权' : 'CloudCLI · Device';
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = title;
  const message = document.querySelector('#device-message');
  const form = pairScreen.querySelector('form');
  const input = form.querySelector('input');
  const submit = form.querySelector('button');
  const retry = document.querySelector('#device-retry');
  const localizedMessages = zh ? {
    invalid_code: '授权码无效、已过期或已使用。请生成新的授权码。',
    try_later: '请求过多，请稍等一分钟再试。',
    device_unavailable: '暂时无法验证此设备，请稍后重试。',
  } : messages;
  if (zh) {
    form.querySelector('label').textContent = '设备授权码';
    submit.textContent = '授权此设备';
    retry.textContent = '重试';
  }
  const check = async () => {
    retry.hidden = true;
    message.textContent = zh ? '正在检查设备授权…' : 'Checking device access…';
    if (!window.isSecureContext || !crypto.subtle || !window.indexedDB) {
      message.textContent = zh ? '此浏览器无法保存设备密钥。请使用支持的浏览器通过 HTTPS 打开 CloudCLI。' :
        'This browser cannot store a device key. Open CloudCLI in a supported browser over HTTPS.';
      return;
    }
    try {
      if (await ensureDevice()) { location.reload(); return; }
      message.textContent = zh ? '请输入从「设置 → 设备」生成的授权码。授权码有效期为 15 分钟。' :
        'Enter a device code from Settings → Device. It is valid for 15 minutes.';
      form.hidden = false;
    } catch (error) {
      message.textContent = localizedMessages[error.message] || (zh ? '无法读取设备数据或连接服务器。' : 'Device storage or connection is unavailable.');
      retry.hidden = false;
    }
  };
  retry.addEventListener('click', check);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try { await pair(input.value); location.reload(); }
    catch (error) { message.textContent = localizedMessages[error.message] || (zh ? '设备授权失败。请检查浏览器后重试。' :
      'This device could not be authorized. Check the browser and try again.'); }
    finally { submit.disabled = false; }
  });
  check();
} else {
  const check = () => ensureDevice().then(ok => { if (!ok) location.reload(); }).catch(() => {});
  window.addEventListener('pageshow', check);
  window.addEventListener('focus', check);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  window.setInterval(() => { if (!document.hidden) check(); }, 30_000);

  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin || (input instanceof Request ? input.body : init?.body instanceof ReadableStream)) {
      return rawFetch(input, init);
    }
    const response = await rawFetch(input, init);
    if (response.status !== 428 || response.headers.get('X-CloudCLI-Device') !== 'required') return response;
    try {
      if (await ensureDevice(true)) {
        const retried = await rawFetch(input, init);
        if (retried.status === 428 && retried.headers.get('X-CloudCLI-Device') === 'required') location.reload();
        return retried;
      }
      location.reload();
    } catch { /* Keep the original account session on a transient connection error. */ }
    return response;
  };
}
