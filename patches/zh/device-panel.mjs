const endpoint = '/__cloudcli_device/admin';
const labels = {
  incorrect_password: 'Incorrect CloudCLI password.',
  try_later: 'Too many attempts. Wait a minute and retry.',
  too_many_codes: 'There are already 10 active codes. Cancel one or let it expire.',
  invalid_note: 'The note can contain up to 100 characters.',
  unknown_device: 'This device is no longer listed.',
  device_unavailable: 'Device settings could not be updated.',
};

const chinese = {
  Device: '设备',
  'One-time codes': '一次性授权码',
  'A new device can use a code once within 15 minutes.': '授权码生成后 15 分钟内有效，仅可使用一次。',
  'Generate a device code': '生成设备授权码',
  'Generate code': '生成授权码',
  'Device code': '设备授权码',
  'Code copied.': '授权码已复制。',
  'Select the displayed code to copy it.': '请选中授权码后手动复制。',
  Copy: '复制',
  'New code': '新授权码',
  'Cancel this code': '作废此授权码',
  'Cancel code': '作废授权码',
  'You will need a new code or server access to return on this device.': '停用当前设备后，需要新授权码才能再次进入。',
  'This device will be disconnected. Tasks already started may keep running.': '此设备的实时连接将断开，已启动的任务可能继续运行。',
  'Confirm with your CloudCLI password': '请输入 CloudCLI 密码确认',
  Confirm: '确认',
  Back: '返回',
  Devices: '设备列表',
  Refresh: '刷新',
  Disabled: '已停用',
  Authorized: '已授权',
  'Awaiting account sign-in': '等待登录账号',
  'Current device': '当前设备',
  'Device note': '设备备注',
  'Save note': '保存备注',
  Disable: '停用',
  'Android phone': 'Android 手机',
  'Android tablet': 'Android 平板',
  'Unknown device': '未知设备',
  'Incorrect CloudCLI password.': 'CloudCLI 密码错误。',
  'Too many attempts. Wait a minute and retry.': '尝试次数过多，请稍等一分钟再试。',
  'There are already 10 active codes. Cancel one or let it expire.': '已有 10 个有效授权码，请先作废一个或等待过期。',
  'The note can contain up to 100 characters.': '备注最多可填写 100 个字符。',
  'Sign in to CloudCLI to manage devices.': '请登录 CloudCLI 后管理设备。',
  'Sign in to CloudCLI again.': '请重新登录 CloudCLI。',
  'Device settings could not be updated.': '设备设置更新失败，请重试。',
  'This device is no longer listed.': '此设备已不在列表中。',
};

const errorMessage = error => error instanceof TypeError ? 'Device settings could not be updated.' : error.message;
const frame = 'rounded-lg border border-border p-4 space-y-3';
const button = 'rounded-md border border-border px-3 py-2 text-sm hover:bg-accent disabled:opacity-50';
const input = 'w-full rounded-md border border-border bg-background px-3 py-2 text-sm';

export function createDevicePanel(React, saveToken) {
  const h = React.createElement;
  async function request(path = '', payload) {
    const token = localStorage.getItem('auth-token');
    if (!token) throw new Error('Sign in to CloudCLI to manage devices.');
    const headers = { Authorization: `Bearer ${token}` };
    const options = { headers, cache: 'no-store' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      Object.assign(options, { method: 'POST', body: JSON.stringify(payload) });
    }
    const response = await fetch(endpoint + path, options);
    const refreshed = response.headers.get('X-Refreshed-Token');
    if (refreshed) saveToken(refreshed);
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(labels[data.error] || (response.status === 401 ? 'Sign in to CloudCLI again.' : 'Device settings could not be updated.'));
    return data;
  }

  function DeviceRow({ device, current, busy, save, ask, zh, tr }) {
    const [note, setNote] = React.useState(device.note);
    React.useEffect(() => { setNote(device.note); }, [device.note]);
    const label = tr(device.revoked ? 'Disabled' : device.activated ? 'Authorized' : 'Awaiting account sign-in');
    const type = tr(device.type);
    const date = value => value ? new Date(value).toLocaleString(zh ? 'zh-CN' : undefined) : '—';
    return h('article', { className: frame },
      h('p', { className: 'font-medium break-words' }, `${type}${current ? ` · ${tr('Current device')}` : ''}`),
      h('p', { className: 'text-sm text-muted-foreground' }, `${label} · ${zh ? '授权时间' : 'Added'} ${date(device.created)} · ${zh ? '最近使用' : 'Last used'} ${date(device.seen)}`),
      h('form', { className: 'grid gap-2 sm:grid-cols-[1fr_auto_auto]', onSubmit: event => { event.preventDefault(); save(note); } },
        h('input', { className: input, value: note, maxLength: 100, placeholder: tr('Device note'), 'aria-label': zh ? `${type}的备注` : `Note for ${type}`, onChange: event => setNote(event.target.value) }),
        h('button', { className: button, type: 'submit', disabled: busy || note.trim() === device.note }, tr('Save note')),
        !device.revoked && h('button', { className: button, type: 'button', disabled: busy, onClick: ask }, tr('Disable'))));
  }

  return function DevicePanel({ language }) {
    const zh = language === 'zh-CN';
    const tr = text => zh ? (chinese[text] ?? text) : text;
    const [state, setState] = React.useState(null);
    const [issued, setIssued] = React.useState(null);
    const [error, setError] = React.useState('');
    const [notice, setNotice] = React.useState('');
    const [dialog, setDialog] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [clock, setClock] = React.useState(Date.now);
    const refresh = () => request().then(setState);
    React.useEffect(() => {
      refresh().catch(error => setError(errorMessage(error)));
      const timer = setInterval(() => setClock(Date.now()), 1000);
      const update = setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 15000);
      return () => { clearInterval(timer); clearInterval(update); };
    }, []);
    async function perform(action) {
      setBusy(true);
      setError('');
      setNotice('');
      try { await action(); }
      catch (error) { setError(errorMessage(error)); }
      finally { setBusy(false); }
    }
    function confirm(event) {
      event.preventDefault();
      const form = event.currentTarget;
      const password = new FormData(form).get('password');
      form.reset();
      return perform(async () => {
        const result = await request(dialog.path, { password });
        setDialog(null);
        if (dialog.path === '/codes') setIssued(result);
        if (dialog.path === `/codes/${issued?.id}/cancel`) setIssued(null);
        if (dialog.current) { location.reload(); return; }
        await refresh();
      });
    }
    const dialogTitle = dialog && (dialog.name ? (zh ? `停用 ${dialog.name}` : `Disable ${dialog.name}`) : tr(dialog.title));
    const active = state?.codes.filter(code => code.expires > clock) ?? [];
    const formatTime = time => {
      const seconds = Math.max(0, Math.ceil((time - clock) / 1000));
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    };
    return h('div', { className: 'space-y-5' },
      h('h2', { className: 'text-xl font-semibold' }, tr('Device')),
      error && h('p', { role: 'alert', className: 'text-sm text-red-600 dark:text-red-400' }, tr(error)),
      notice && h('p', { role: 'status', className: 'text-sm' }, tr(notice)),
      h('section', { className: frame },
        h('h3', { className: 'font-medium' }, tr('One-time codes')),
        h('p', { className: 'text-sm text-muted-foreground' }, tr('A new device can use a code once within 15 minutes.')),
        h('button', { type: 'button', className: button, disabled: busy, onClick: () => setDialog({ title: 'Generate a device code', path: '/codes' }) }, tr('Generate code')),
        issued && active.some(code => code.id === issued.id) && h('div', { className: 'flex flex-wrap items-center gap-3' },
          h('code', { className: 'break-all font-semibold', 'aria-label': tr('Device code') }, issued.code),
          h('button', { type: 'button', className: button, onClick: () => navigator.clipboard.writeText(issued.code)
            .then(() => setNotice('Code copied.')).catch(() => setError('Select the displayed code to copy it.')) }, tr('Copy'))),
        ...active.map(code => h('div', { key: code.id, className: 'flex items-center justify-between gap-3 text-sm' },
          h('span', null, `${code.id === issued?.id ? tr('New code') : `${zh ? '授权码' : 'Code'} ${code.id.slice(-6)}`} · ${zh ? `剩余 ${formatTime(code.expires)}` : `${formatTime(code.expires)} left`}`),
          h('button', { type: 'button', className: button, disabled: busy, onClick: () => setDialog({ title: 'Cancel this code', path: `/codes/${code.id}/cancel` }) }, tr('Cancel code'))))),
      dialog && h('section', { className: frame, 'aria-label': dialogTitle },
        h('h3', { className: 'font-medium' }, dialogTitle),
        dialog.current && h('p', { className: 'text-sm' }, tr('You will need a new code or server access to return on this device.')),
        dialog.path.endsWith('/revoke') && h('p', { className: 'text-sm' }, tr('This device will be disconnected. Tasks already started may keep running.')),
        h('form', { className: 'space-y-2', onSubmit: confirm },
          h('label', { className: 'block text-sm' }, tr('Confirm with your CloudCLI password'), h('input', { className: input, type: 'password', name: 'password', autoComplete: 'current-password', required: true, autoFocus: true })),
          h('button', { className: button, type: 'submit', disabled: busy }, tr('Confirm')), ' ',
          h('button', { className: button, type: 'button', disabled: busy, onClick: () => setDialog(null) }, tr('Back')))),
      h('section', { className: 'space-y-3' },
        h('h3', { className: 'font-medium' }, tr('Devices')),
        !state && h('button', { type: 'button', className: button, disabled: busy, onClick: () => perform(refresh) }, tr('Refresh')),
        ...(state?.devices ?? []).map(device => h(DeviceRow, {
          key: device.id, device, busy, zh, tr, current: state.current === device.id,
          save: note => perform(async () => { await request(`/devices/${device.id}/note`, { note }); await refresh(); }),
          ask: () => setDialog({ name: device.note || tr(device.type), path: `/devices/${device.id}/revoke`, current: state.current === device.id }),
        }))));
  };
}
