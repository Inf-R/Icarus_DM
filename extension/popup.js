'use strict';

const $ = (id) => document.getElementById(id);

function formatSpeed(bps) {
  if (!bps || bps <= 0) return '0 B/s';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bps) / Math.log(1024)));
  const val = bps / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}/s`;
}

function sendMsg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: false }));
  });
}

async function refreshState() {
  const res = await sendMsg({ type: 'GET_STATE' });
  if (!res.ok) return;

  const { settings, status } = res;
  $('opt-enabled').checked = Boolean(settings.enabled);
  $('opt-autostart').checked = Boolean(settings.autoStart);
  $('opt-minsize').value = String(settings.minSizeMB ?? 1);
  $('opt-excluded').value = (settings.excludedDomains || []).join(', ');

  const badge = $('conn-badge');
  const liveBar = $('live-bar');

  if (status && status.online) {
    badge.textContent = 'Terhubung';
    badge.className = 'conn-badge online';
    liveBar.classList.remove('hidden');
    const info = status.info || {};
    $('live-active').textContent = `${info.activeCount || 0} aktif · ${info.queuedCount || 0} antrean`;
    $('live-speed').textContent = formatSpeed(info.totalSpeed || 0);
  } else {
    badge.textContent = 'Desktop Offline';
    badge.className = 'conn-badge offline';
    liveBar.classList.add('hidden');
  }
}

$('opt-enabled').addEventListener('change', async (e) => {
  await sendMsg({ type: 'SAVE_SETTINGS', payload: { enabled: e.target.checked } });
});

$('opt-autostart').addEventListener('change', async (e) => {
  await sendMsg({ type: 'SAVE_SETTINGS', payload: { autoStart: e.target.checked } });
});

$('opt-minsize').addEventListener('change', async (e) => {
  await sendMsg({ type: 'SAVE_SETTINGS', payload: { minSizeMB: Number(e.target.value) } });
});

$('btn-save-excluded').addEventListener('click', async () => {
  const list = $('opt-excluded')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await sendMsg({ type: 'SAVE_SETTINGS', payload: { excludedDomains: list } });
  const fb = $('quick-feedback');
  fb.textContent = 'Daftar pengecualian disimpan';
  fb.className = 'feedback ok';
});

$('quick-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('quick-url').value.trim();
  const fb = $('quick-feedback');
  const btn = $('btn-send');
  btn.disabled = true;
  fb.textContent = 'Mengirim ke Icarus DM...';
  fb.className = 'feedback';

  const res = await sendMsg({ type: 'SEND_URL', url });
  btn.disabled = false;

  if (res.ok) {
    $('quick-url').value = '';
    const mode = res.result && res.result.mode;
    fb.textContent =
      mode === 'auto'
        ? 'Unduhan langsung dimulai di Icarus DM'
        : 'Dialog konfirmasi dibuka di jendela Icarus DM';
    fb.className = 'feedback ok';
    refreshState();
  } else {
    fb.textContent = res.error || 'Pastikan aplikasi desktop Icarus DM sedang berjalan';
    fb.className = 'feedback err';
  }
});

refreshState();
