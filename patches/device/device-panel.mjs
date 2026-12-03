const endpoint = '/__cloudcli_device/admin';
const labels = {
  incorrect_password: 'Incorrect CloudCLI password.',
  try_later: 'Too many attempts. Wait a minute and retry.',
  too_many_codes: 'There are already 10 active codes. Cancel one or let it expire.',
  invalid_note: 'The note can contain up to 100 characters.',
};
const date = value => value ? new Date(value).toLocaleString() : '—';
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

  function DeviceRow({ device, current, busy, save, ask }) {
    const [note, setNote] = React.useState(device.note);
    React.useEffect(() => { setNote(device.note); }, [device.note]);
    const label = device.revoked ? 'Disabled' : device.activated ? 'Authorized' : 'Awaiting account sign-in';
    return h('article', { className: frame },
      h('p', { className: 'font-medium break-words' }, `${device.type}${current ? ' · Current device' : ''}`),
      h('p', { className: 'text-sm text-muted-foreground' }, `${label} · Added ${date(device.created)} · Last used ${date(device.seen)}`),
      h('form', { className: 'grid gap-2 sm:grid-cols-[1fr_auto_auto]', onSubmit: event => { event.preventDefault(); save(note); } },
        h('input', { className: input, value: note, maxLength: 100, placeholder: 'Device note', 'aria-label': `Note for ${device.type}`, onChange: event => setNote(event.target.value) }),
        h('button', { className: button, type: 'submit', disabled: busy || note.trim() === device.note }, 'Save note'),
        !device.revoked && h('button', { className: button, type: 'button', disabled: busy, onClick: ask }, 'Disable')));
  }

  return function DevicePanel() {
    const [state, setState] = React.useState(null);
    const [issued, setIssued] = React.useState(null);
    const [error, setError] = React.useState('');
    const [notice, setNotice] = React.useState('');
    const [dialog, setDialog] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [clock, setClock] = React.useState(Date.now);
    const refresh = () => request().then(setState);
    React.useEffect(() => {
      refresh().catch(error => setError(error.message));
      const timer = setInterval(() => setClock(Date.now()), 1000);
      const update = setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 15000);
      return () => { clearInterval(timer); clearInterval(update); };
    }, []);
    async function perform(action) {
      setBusy(true);
      setError('');
      setNotice('');
      try { await action(); }
      catch (error) { setError(error.message); }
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
    const active = state?.codes.filter(code => code.expires > clock) ?? [];
    const formatTime = time => {
      const seconds = Math.max(0, Math.ceil((time - clock) / 1000));
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    };
    return h('div', { className: 'space-y-5' },
      h('h2', { className: 'text-xl font-semibold' }, 'Device'),
      error && h('p', { role: 'alert', className: 'text-sm text-red-600 dark:text-red-400' }, error),
      notice && h('p', { role: 'status', className: 'text-sm' }, notice),
      h('section', { className: frame },
        h('h3', { className: 'font-medium' }, 'One-time codes'),
        h('p', { className: 'text-sm text-muted-foreground' }, 'A new device can use a code once within 15 minutes.'),
        h('button', { type: 'button', className: button, disabled: busy, onClick: () => setDialog({ title: 'Generate a device code', path: '/codes' }) }, 'Generate code'),
        issued && active.some(code => code.id === issued.id) && h('div', { className: 'flex flex-wrap items-center gap-3' },
          h('code', { className: 'break-all font-semibold', 'aria-label': 'Device code' }, issued.code),
          h('button', { type: 'button', className: button, onClick: () => navigator.clipboard.writeText(issued.code)
            .then(() => setNotice('Code copied.')).catch(() => setError('Select the displayed code to copy it.')) }, 'Copy')),
        ...active.map(code => h('div', { key: code.id, className: 'flex items-center justify-between gap-3 text-sm' },
          h('span', null, `${code.id === issued?.id ? 'New code' : `Code ${code.id.slice(-6)}`} · ${formatTime(code.expires)} left`),
          h('button', { type: 'button', className: button, disabled: busy, onClick: () => setDialog({ title: 'Cancel this code', path: `/codes/${code.id}/cancel` }) }, 'Cancel code')))),
      dialog && h('section', { className: frame, 'aria-label': dialog.title },
        h('h3', { className: 'font-medium' }, dialog.title),
        dialog.current && h('p', { className: 'text-sm' }, 'You will need a new code or server access to return on this device.'),
        dialog.path.endsWith('/revoke') && h('p', { className: 'text-sm' }, 'This device will be disconnected. Tasks already started may keep running.'),
        h('form', { className: 'space-y-2', onSubmit: confirm },
          h('label', { className: 'block text-sm' }, 'Confirm with your CloudCLI password', h('input', { className: input, type: 'password', name: 'password', autoComplete: 'current-password', required: true, autoFocus: true })),
          h('button', { className: button, type: 'submit', disabled: busy }, 'Confirm'), ' ',
          h('button', { className: button, type: 'button', disabled: busy, onClick: () => setDialog(null) }, 'Back'))),
      h('section', { className: 'space-y-3' },
        h('h3', { className: 'font-medium' }, 'Devices'),
        !state && h('button', { type: 'button', className: button, disabled: busy, onClick: () => perform(refresh) }, 'Refresh'),
        ...(state?.devices ?? []).map(device => h(DeviceRow, {
          key: device.id, device, busy, current: state.current === device.id,
          save: note => perform(async () => { await request(`/devices/${device.id}/note`, { note }); await refresh(); }),
          ask: () => setDialog({ title: `Disable ${device.note || device.type}`, path: `/devices/${device.id}/revoke`, current: state.current === device.id }),
        }))));
  };
}
