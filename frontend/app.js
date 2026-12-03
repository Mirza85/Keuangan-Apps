const DEFAULT_GOOGLE_CLIENT_ID =
  '268735095702-j00o7p9mugpn549e5ok8d0vhi2kehn3i.apps.googleusercontent.com';
const LEGACY_ANDROID_CLIENT_ID =
  '268735095702-r5dsbvmjq1e3dnmd5geoc943omh9gt5s.apps.googleusercontent.com';
const DEFAULT_GAS_URL =
  'https://script.google.com/macros/s/AKfycbyHj6CVCQkaDIZY7UdB3uH3rh656ohGE0ZvGcG79zUtSOygwoZlIjnxzBlnjIvUDvivwQ/exec';
const DEFAULT_API_KEY = 'keuangan-keluarga-mirza-fira';
const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // Auto logout jika tidak aktif 7 hari
const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000; // Wajib login ulang maksimal 30 hari
const BATCH_FLUSH_INTERVAL_MS = 5 * 60 * 1000; // Sinkronisasi antrean ke Sheets tiap 5 menit

const STORAGE_KEYS = {
  GAS_URL: 'keuangan_gas_url',
  API_KEY: 'keuangan_api_key',
  CLIENT_ID: 'keuangan_client_id',
  SESSION: 'keuangan_session',
  DATA_CACHE: 'keuangan_data_cache',
  PENDING_QUEUE: 'keuangan_pending_queue',
  THEME: 'keuangan_theme',
};

function getInitialClientId() {
  const saved = localStorage.getItem(STORAGE_KEYS.CLIENT_ID);
  if (!saved || saved === LEGACY_ANDROID_CLIENT_ID) {
    localStorage.setItem(STORAGE_KEYS.CLIENT_ID, DEFAULT_GOOGLE_CLIENT_ID);
    return DEFAULT_GOOGLE_CLIENT_ID;
  }
  return saved;
}

const state = {
  gasUrl: localStorage.getItem(STORAGE_KEYS.GAS_URL) || DEFAULT_GAS_URL,
  apiKey: localStorage.getItem(STORAGE_KEYS.API_KEY) || DEFAULT_API_KEY,
  clientId: getInitialClientId(),
  idToken: '',
  sessionToken: '',
  sessionMeta: null,
  lastSyncedAtMs: 0,
  user: null,
  serverData: null,
  data: null,
  pendingQueue: [],
  isFlushing: false,
  flushQueuedAgain: false,
  flushNotifyPending: false,
  activeTab: 'dashboard',
  walletOwnerFilter: 'Semua',
  txLimit: 40,
  selectedTxForDetail: null,
  selectedDebtForPayment: null,
  deferredInstallPrompt: null,
  charts: {
    category: null,
    needsWants: null,
  },
};

/* ==========================================================================
 * INITIALIZATION
 * ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  registerServiceWorker();
  setupInstallPrompt();
  setupThemeToggles();
  setupNavigation();
  setupRupiahInputs();
  setupReceiptScanner();
  setupTransactionForm();
  setupTransactionFilters();
  setupDebtForm();
  setupDebtFilters();
  setupPaymentModal();
  setupTxDetailModal();
  setupCryptoAndSettings();
  setupSessionLifecycleListeners();
  setupPendingQueueScheduler();

  hydrateInitialState();
});

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('SW registration skipped:', err);
    });
  }
}

function setupInstallPrompt() {
  const btn = document.getElementById('install-pwa-btn');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    btn.classList.remove('hidden');
  });

  btn.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const result = await state.deferredInstallPrompt.userChoice;
    if (result && result.outcome === 'accepted') {
      btn.classList.add('hidden');
    }
    state.deferredInstallPrompt = null;
  });
}

function setupThemeToggles() {
  document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const isDark = document.documentElement.classList.toggle('dark');
      localStorage.setItem(STORAGE_KEYS.THEME, isDark ? 'dark' : 'light');
      if (state.data) renderDashboardCharts();
    });
  });
}

function getValidSavedSession() {
  const saved = safeJsonParse(localStorage.getItem(STORAGE_KEYS.SESSION));
  if (!saved) return { valid: false, reason: null };

  const now = Date.now();
  const issuedAt = Number(saved.issuedAt || saved.savedAt || 0);
  const lastActivityAt = Number(saved.lastActivityAt || saved.savedAt || 0);

  if (!issuedAt || !lastActivityAt) {
    return { valid: false, reason: null };
  }
  if (now - issuedAt > SESSION_MAX_MS) {
    return {
      valid: false,
      reason: 'Sesi bulanan (30 hari) telah berakhir. Silakan login ulang dengan Google.',
    };
  }
  if (now - lastActivityAt > SESSION_IDLE_MS) {
    return {
      valid: false,
      reason: 'Sesi berakhir karena tidak aktif selama 7 hari. Silakan login ulang.',
    };
  }

  const hasAppToken = Boolean(saved.sessionToken);
  const hasValidGoogleJwt = Boolean(saved.idToken && isJwtStillValid(saved.idToken));
  if (!hasAppToken && !hasValidGoogleJwt) {
    return { valid: false, reason: 'Sesi login telah berakhir. Silakan login ulang dengan Google.' };
  }

  return { valid: true, session: saved };
}

function saveSessionState(res, fallbackIdToken = '') {
  const now = Date.now();
  const prev = safeJsonParse(localStorage.getItem(STORAGE_KEYS.SESSION)) || {};
  const sessionToken = (res && res.sessionToken) || state.sessionToken || prev.sessionToken || '';
  const sessionMeta = (res && res.sessionMeta) || state.sessionMeta || prev.sessionMeta || null;
  const user = (res && res.user) || state.user || prev.user || null;

  state.sessionToken = sessionToken;
  state.sessionMeta = sessionMeta;
  if (user) state.user = user;
  if (sessionToken) {
    state.idToken = '';
  } else if (fallbackIdToken) {
    state.idToken = fallbackIdToken;
  }

  const issuedAt = (sessionMeta && Number(sessionMeta.issuedAt)) || Number(prev.issuedAt) || now;
  const payload = {
    sessionToken: sessionToken,
    idToken: sessionToken ? '' : (fallbackIdToken || state.idToken || ''),
    user: user,
    issuedAt: issuedAt,
    lastActivityAt: now,
    sessionMeta: sessionMeta || {
      issuedAt: issuedAt,
      lastSeenAt: now,
      idleExpiresAt: now + SESSION_IDLE_MS,
      maxExpiresAt: issuedAt + SESSION_MAX_MS,
    },
  };
  localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(payload));
}

function touchSessionActivity() {
  const check = getValidSavedSession();
  if (!check.valid) return false;
  const saved = check.session;
  const now = Date.now();
  // Throttle tulis localStorage maks 1 menit sekali
  if (now - Number(saved.lastActivityAt || 0) > 60000) {
    saved.lastActivityAt = now;
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(saved));
  }
  return true;
}

function setupSessionLifecycleListeners() {
  const onResume = () => {
    if (document.visibilityState === 'hidden') return;
    if (!state.sessionToken && !state.idToken) return;
    const check = getValidSavedSession();
    if (!check.valid) {
      logout(check.reason || 'Sesi berakhir. Silakan login ulang.');
      return;
    }
    touchSessionActivity();
    if (Date.now() - state.lastSyncedAtMs > 15 * 60 * 1000) {
      syncAllData({ silent: true });
    }
  };
  document.addEventListener('visibilitychange', onResume);
  window.addEventListener('focus', onResume);
}

function hydrateInitialState() {
  const check = getValidSavedSession();
  const savedCache = safeJsonParse(localStorage.getItem(STORAGE_KEYS.DATA_CACHE));
  state.pendingQueue = loadPendingQueue();

  if (check.valid) {
    const saved = check.session;
    state.sessionToken = saved.sessionToken || '';
    state.idToken = saved.sessionToken ? '' : (saved.idToken || '');
    state.sessionMeta = saved.sessionMeta || null;
    state.user = saved.user || null;
    touchSessionActivity();

    if (savedCache) {
      state.serverData = savedCache;
      state.data = applyPendingQueueToData(savedCache, state.pendingQueue);
      enterApp();
      // Sinkronisasi di latar belakang (flush antrean dulu jika sudah >= 5 menit)
      if (isQueueDueForFlush()) {
        flushPendingQueue({ silent: true });
      } else {
        syncAllData({ silent: true });
      }
      return;
    }

    enterApp();
    syncAllData({ silent: false });
    return;
  }

  localStorage.removeItem(STORAGE_KEYS.SESSION);
  showAuthScreen();
  if (check.reason) {
    const errBox = document.getElementById('auth-error-msg');
    errBox.textContent = check.reason;
    errBox.classList.remove('hidden');
  }
  initGoogleSignIn(state.clientId);
}

/* ==========================================================================
 * AUTH & GOOGLE IDENTITY SERVICES
 * ========================================================================== */

function initGoogleSignIn(clientId) {
  const container = document.getElementById('gsi-button-container');
  const attempt = (retries = 0) => {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      container.innerHTML = '';
      window.google.accounts.id.initialize({
        client_id: clientId || DEFAULT_GOOGLE_CLIENT_ID,
        callback: handleGsiCredential,
        auto_select: false,
      });
      window.google.accounts.id.renderButton(container, {
        theme: document.documentElement.classList.contains('dark') ? 'filled_black' : 'outline',
        size: 'large',
        shape: 'pill',
        text: 'signin_with',
        width: 280,
      });
      return;
    }
    if (retries < 30) {
      setTimeout(() => attempt(retries + 1), 200);
    } else {
      container.innerHTML =
        '<p class="text-xs text-rose-500 text-center">Gagal memuat Google Sign-In. Pastikan koneksi internet aktif.</p>';
    }
  };
  attempt();
}

async function handleGsiCredential(response) {
  const errBox = document.getElementById('auth-error-msg');
  errBox.classList.add('hidden');

  const idToken = response && response.credential ? response.credential : '';
  if (!idToken) {
    showToast('Token Google tidak diterima.', 'error');
    return;
  }

  showLoader('Memverifikasi Akun...', 'Mencocokkan email dengan sheet Config');
  try {
    const res = await apiPost('getAllData', {}, idToken);
    state.serverData = res;
    state.pendingQueue = loadPendingQueue();
    state.data = applyPendingQueueToData(res, state.pendingQueue);
    state.lastSyncedAtMs = Date.now();
    saveSessionState(res, idToken);
    localStorage.setItem(STORAGE_KEYS.DATA_CACHE, JSON.stringify(res));

    enterApp();
    showToast(`Selamat datang, ${res.user.oleh}!`, 'success');
  } catch (err) {
    errBox.textContent = err.message || 'Login ditolak.';
    errBox.classList.remove('hidden');
    showToast(err.message || 'Autentikasi gagal.', 'error');
  } finally {
    hideLoader();
  }
}

function showAuthScreen() {
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('app-shell').classList.add('hidden');
}

function enterApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  if (state.data) {
    renderAll();
  }
}

function logout(reasonMsg) {
  state.idToken = '';
  state.sessionToken = '';
  state.sessionMeta = null;
  state.user = null;
  localStorage.removeItem(STORAGE_KEYS.SESSION);
  if (window.google && window.google.accounts && window.google.accounts.id) {
    window.google.accounts.id.disableAutoSelect();
  }
  showAuthScreen();
  initGoogleSignIn(state.clientId || DEFAULT_GOOGLE_CLIENT_ID);

  const errBox = document.getElementById('auth-error-msg');
  if (typeof reasonMsg === 'string' && reasonMsg) {
    errBox.textContent = reasonMsg;
    errBox.classList.remove('hidden');
    showToast(reasonMsg, 'info');
  } else {
    errBox.classList.add('hidden');
    showToast('Anda telah keluar dari akun.', 'info');
  }
}

/* ==========================================================================
 * NETWORK & API CLIENT
 * ========================================================================== */

async function apiPost(action, payload = {}, overrideIdToken = null, options = {}) {
  const gasUrl = state.gasUrl || DEFAULT_GAS_URL;
  if (!gasUrl) {
    throw new Error('URL Apps Script belum diatur.');
  }

  const idToken = overrideIdToken !== null ? overrideIdToken : state.idToken;
  const sessionToken = overrideIdToken ? '' : state.sessionToken;

  if (!options.skipAuthCheck) {
    if (!idToken && !sessionToken) {
      throw new Error('Sesi login belum tersedia.');
    }
    if (!overrideIdToken) {
      const check = getValidSavedSession();
      if (!check.valid) {
        logout(check.reason || 'Sesi login telah berakhir.');
        throw new Error(check.reason || 'Sesi login telah berakhir.');
      }
    }
  }

  let res;
  try {
    res = await fetch(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify({
        action,
        apiKey: state.apiKey || DEFAULT_API_KEY,
        idToken: idToken || '',
        sessionToken: sessionToken || '',
        payload,
      }),
    });
  } catch (_netErr) {
    throw new Error('Gagal terhubung ke server Apps Script. Periksa koneksi internet atau URL Web App.');
  }

  if (!res.ok) {
    throw new Error(`Server merespons status HTTP ${res.status}.`);
  }

  let json;
  try {
    json = await res.json();
  } catch (_parseErr) {
    throw new Error('Respons server bukan JSON valid. Pastikan Web App di-deploy dengan akses "Anyone".');
  }

  if (!json.ok) {
    const authCodes = [
      'TOKEN_EXPIRED',
      'INVALID_TOKEN',
      'UNAUTHORIZED',
      'INVALID_TOKEN_AUD',
      'SESSION_EXPIRED_IDLE',
      'SESSION_EXPIRED_MONTHLY',
    ];
    if (authCodes.includes(json.code) && !options.skipAuthCheck) {
      logout(json.error || 'Sesi berakhir. Silakan login ulang.');
    }
    throw new Error(json.error || 'Terjadi kesalahan pada server.');
  }

  if (json.sessionToken && !options.skipAuthCheck) {
    saveSessionState(json, idToken);
  }

  return json;
}

async function syncAllData({ silent = false } = {}) {
  const statusEl = document.getElementById('sync-status-text');
  if (state.pendingQueue.length > 0) {
    await flushPendingQueue({ silent, force: true });
    return;
  }

  if (!silent) {
    showLoader('Menyinkronkan Data...', 'Mengambil data terbaru dari Google Sheets');
  } else {
    statusEl.textContent = 'Menyinkronkan di latar belakang...';
  }

  try {
    const res = await apiPost('getAllData', {});
    state.serverData = res;
    state.data = applyPendingQueueToData(res, state.pendingQueue);
    state.lastSyncedAtMs = Date.now();
    if (res.user) state.user = res.user;
    if (res.config && res.config.clientId) {
      state.clientId = res.config.clientId;
      localStorage.setItem(STORAGE_KEYS.CLIENT_ID, res.config.clientId);
    }
    localStorage.setItem(STORAGE_KEYS.DATA_CACHE, JSON.stringify(res));
    renderAll();
    if (!silent) showToast('Data berhasil disinkronkan.', 'success');
  } catch (err) {
    statusEl.textContent = 'Mode offline / cache lokal';
    if (!silent) showToast(err.message, 'error');
  } finally {
    if (!silent) hideLoader();
  }
}

/* ==========================================================================
 * 5-MINUTE BACKGROUND QUEUE & OPTIMISTIC STATE
 * ========================================================================== */

function loadPendingQueue() {
  const arr = safeJsonParse(localStorage.getItem(STORAGE_KEYS.PENDING_QUEUE));
  return Array.isArray(arr) ? arr : [];
}

function savePendingQueue() {
  localStorage.setItem(STORAGE_KEYS.PENDING_QUEUE, JSON.stringify(state.pendingQueue));
  updatePendingSyncBadge();
}

function isQueueDueForFlush() {
  if (state.pendingQueue.length === 0) return false;
  const oldest = Number(state.pendingQueue[0].queuedAt || Date.now());
  return Date.now() - oldest >= BATCH_FLUSH_INTERVAL_MS;
}

function setupPendingQueueScheduler() {
  const pendingBtn = document.getElementById('pending-sync-btn');
  if (pendingBtn) {
    pendingBtn.addEventListener('click', () => {
      flushPendingQueue({ silent: false, force: true, notifyResult: true });
    });
  }

  // Retry otomatis di latar belakang jika sebelumnya gagal/offline
  setInterval(() => {
    if (state.pendingQueue.length > 0 && navigator.onLine !== false) {
      flushPendingQueue({ silent: true });
    }
  }, 30 * 1000);

  window.addEventListener('online', () => {
    if (state.pendingQueue.length > 0) {
      flushPendingQueue({ silent: true, notifyResult: true });
    }
  });
}

function updatePendingSyncBadge() {
  const btn = document.getElementById('pending-sync-btn');
  const countEl = document.getElementById('pending-sync-count');
  if (!btn || !countEl) return;

  const count = state.pendingQueue.length;
  countEl.textContent = String(count);
  btn.classList.toggle('hidden', count === 0);
  if (state.isFlushing) {
    btn.textContent = `🔄 Mengirim (${count})...`;
  } else {
    btn.innerHTML = `⏳ <span id="pending-sync-count">${count}</span> Antrean`;
  }
}

function enqueueOperation(type, data) {
  // Jika menghapus transaksi yang belum sempat dikirim ke server, batalkan langsung di antrean lokal
  if (type === 'deleteTransaction') {
    const idx = state.pendingQueue.findIndex(
      (op) => op.type === 'addTransaction' && op.data && op.data.id === data.id
    );
    if (idx !== -1) {
      state.pendingQueue.splice(idx, 1);
      savePendingQueue();
      state.data = applyPendingQueueToData(state.serverData, state.pendingQueue);
      renderAll();
      showToast('✓ Input sukses', 'success', 1500);
      return;
    }
  }

  state.pendingQueue.push({
    opId: generateClientId('OP'),
    type,
    queuedAt: Date.now(),
    data,
  });
  savePendingQueue();

  if (state.serverData) {
    state.data = applyPendingQueueToData(state.serverData, state.pendingQueue);
  }
  renderAll();

  // Langsung kirim di latar belakang tanpa menunggu
  flushPendingQueue({ silent: true, force: true, notifyResult: true });
}

async function flushPendingQueue({ silent = true, force = true, notifyResult = false } = {}) {
  if (state.pendingQueue.length === 0) return;
  if (state.isFlushing) {
    state.flushQueuedAgain = true;
    if (notifyResult) state.flushNotifyPending = true;
    return;
  }
  if (!force && !isQueueDueForFlush()) return;

  state.isFlushing = true;
  state.flushQueuedAgain = false;
  const shouldNotify = notifyResult || state.flushNotifyPending;
  state.flushNotifyPending = false;
  updatePendingSyncBadge();
  const batch = state.pendingQueue.slice();

  try {
    const res = await apiPost('batchSync', { operations: batch });
    const sentOpIds = new Set(batch.map((o) => o.opId));
    state.pendingQueue = state.pendingQueue.filter((o) => !sentOpIds.has(o.opId));
    savePendingQueue();

    state.serverData = res;
    state.data = applyPendingQueueToData(res, state.pendingQueue);
    state.lastSyncedAtMs = Date.now();
    if (res.user) state.user = res.user;
    localStorage.setItem(STORAGE_KEYS.DATA_CACHE, JSON.stringify(res));

    renderAll();
    if (shouldNotify || !silent) {
      showToast('✓ Input sukses', 'success', 1500);
    }
  } catch (err) {
    if (shouldNotify) {
      showToast('✕ Input gagal', 'error', 1500);
    } else if (!silent) {
      showToast(`Input gagal: ${err.message}`, 'error', 2800);
    }
  } finally {
    state.isFlushing = false;
    updatePendingSyncBadge();
    if (state.flushQueuedAgain && state.pendingQueue.length > 0) {
      flushPendingQueue({ silent, force: true, notifyResult: state.flushNotifyPending });
    }
  }
}

function applyPendingQueueToData(baseData, queue) {
  if (!baseData) return null;
  if (!queue || queue.length === 0) {
    return baseData;
  }

  const cloned = JSON.parse(JSON.stringify(baseData));
  const wallets = cloned.wallets || [];
  const transactions = cloned.transactions || [];
  const debts = cloned.debts || [];
  const counterparties = cloned.counterparties || [];

  const findWallet = (pemilik, nama) =>
    wallets.find(
      (w) =>
        w.pemilik.toLowerCase() === String(pemilik || '').trim().toLowerCase() &&
        w.nama.toLowerCase() === String(nama || '').trim().toLowerCase()
    );

  const adjustTxWallet = (tx, factor) => {
    const src = findWallet(tx.oleh, tx.dompet);
    if (tx.jenis === 'Masuk') {
      if (src) src.saldoTerkini += factor * tx.nominal;
    } else if (tx.jenis === 'Keluar') {
      if (src) src.saldoTerkini -= factor * tx.nominal;
    } else if (tx.jenis === 'Transfer') {
      if (src) src.saldoTerkini -= factor * tx.nominal;
      const dst = findWallet(tx.tujuanPemilik, tx.tujuanDompet);
      if (dst) dst.saldoTerkini += factor * tx.nominal;
    }
    if (tx.biayaAdmin > 0 && src) {
      src.saldoTerkini -= factor * tx.biayaAdmin;
    }
  };

  queue.forEach((op) => {
    const d = op.data || {};
    if (op.type === 'addTransaction') {
      const tx = {
        id: d.id,
        tanggal: d.tanggal,
        jenis: d.jenis,
        oleh: d.oleh,
        kategori: d.kategori || '',
        dompet: d.dompet || '',
        tujuanPemilik: d.tujuanPemilik || '',
        tujuanDompet: d.tujuanDompet || '',
        nominal: Number(d.nominal || 0),
        biayaAdmin: Number(d.biayaAdmin || 0),
        keterangan: d.keterangan || '',
        dicatat: d.dicatat || '',
        akun: (state.user && state.user.email) || '',
        cek: '',
        pihak: d.pihak || '',
        _pending: true,
      };
      transactions.unshift(tx);
      adjustTxWallet(tx, 1);
      if (tx.pihak && !counterparties.some((c) => c.nama.toLowerCase() === tx.pihak.toLowerCase())) {
        counterparties.push({ nama: tx.pihak, saldoAwal: 0, catatan: '' });
      }
    } else if (op.type === 'deleteTransaction') {
      const idx = transactions.findIndex((t) => t.id === d.id);
      if (idx !== -1) {
        const [removed] = transactions.splice(idx, 1);
        adjustTxWallet(removed, -1);
      }
    } else if (op.type === 'addDebt') {
      const nominal = Number(d.nominal || 0);
      const debtObj = {
        id: d.id,
        tanggal: d.tanggal,
        jenis: d.jenis,
        nama: d.nama,
        nominal: nominal,
        oleh: d.oleh,
        dompet: d.dompet || '',
        induk: '',
        keterangan: d.keterangan || '',
        ubahSaldo: d.ubahSaldo || 'Ya',
        dicatat: d.dicatat || '',
        akun: (state.user && state.user.email) || '',
        terbayar: 0,
        sisa: nominal,
        status: 'Belum lunas',
        _pending: true,
      };
      debts.push(debtObj);
      if (String(debtObj.ubahSaldo).toLowerCase() === 'ya' && debtObj.dompet) {
        const w = findWallet(debtObj.oleh, debtObj.dompet);
        if (w) {
          w.saldoTerkini += debtObj.jenis === 'Hutang' ? nominal : -nominal;
        }
      }
      if (debtObj.nama && !counterparties.some((c) => c.nama.toLowerCase() === debtObj.nama.toLowerCase())) {
        counterparties.push({ nama: debtObj.nama, saldoAwal: 0, catatan: '' });
      }
    } else if (op.type === 'addDebtPayment') {
      const nominal = Number(d.nominal || 0);
      const parent = debts.find((x) => x.id === d.induk && (x.jenis === 'Piutang' || x.jenis === 'Hutang'));
      const payObj = {
        id: d.id,
        tanggal: d.tanggal,
        jenis: 'Pembayaran',
        nama: parent ? parent.nama : '',
        nominal: nominal,
        oleh: d.oleh,
        dompet: d.dompet || '',
        induk: d.induk,
        keterangan: d.keterangan || '',
        ubahSaldo: d.ubahSaldo || 'Ya',
        dicatat: d.dicatat || '',
        akun: (state.user && state.user.email) || '',
        terbayar: 0,
        sisa: 0,
        status: '',
        _pending: true,
      };
      debts.push(payObj);

      if (parent) {
        parent.terbayar = Number(parent.terbayar || 0) + nominal;
        parent.sisa = parent.nominal - parent.terbayar;
        parent.status = parent.sisa <= 0 ? 'Lunas' : 'Belum lunas';
        if (String(payObj.ubahSaldo).toLowerCase() === 'ya' && payObj.dompet) {
          const w = findWallet(payObj.oleh, payObj.dompet);
          if (w) {
            w.saldoTerkini += parent.jenis === 'Piutang' ? nominal : -nominal;
          }
        }
      }
    }
  });

  // Urutkan ulang transaksi terbaru di atas
  transactions.sort((a, b) => {
    if (a.tanggal !== b.tanggal) return b.tanggal.localeCompare(a.tanggal);
    return String(b.dicatat || '').localeCompare(String(a.dicatat || ''));
  });

  const totalSaldoLikuid = wallets.reduce((s, w) => s + Number(w.saldoTerkini || 0), 0);
  const danaDarurat = Number((cloned.config && cloned.config.danaDarurat) || (cloned.summary && cloned.summary.danaDarurat) || 0);
  const totalPiutangBelumLunas = debts
    .filter((d) => d.jenis === 'Piutang' && d.status === 'Belum lunas')
    .reduce((s, d) => s + Math.max(0, Number(d.sisa || 0)), 0);
  const totalHutangBelumLunas = debts
    .filter((d) => d.jenis === 'Hutang' && d.status === 'Belum lunas')
    .reduce((s, d) => s + Math.max(0, Number(d.sisa || 0)), 0);

  cloned.summary = {
    ...(cloned.summary || {}),
    totalSaldoLikuid,
    danaDarurat,
    saldoBebasPakai: totalSaldoLikuid - danaDarurat,
    totalPiutangBelumLunas,
    totalHutangBelumLunas,
  };

  return cloned;
}

/* ==========================================================================
 * NAVIGATION
 * ========================================================================== */

const TAB_TITLES = {
  dashboard: 'Dashboard',
  transaksi: 'Input & Riwayat Transaksi',
  piutang: 'Hutang & Piutang',
  kripto: 'Kripto & Pengaturan',
};

function setupNavigation() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.getAttribute('data-tab'));
    });
  });

  document.getElementById('header-sync-btn').addEventListener('click', () => syncAllData({ silent: false }));
  document.getElementById('sidebar-sync-btn').addEventListener('click', () => syncAllData({ silent: false }));
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.getElementById('header-title').textContent = TAB_TITLES[tabName] || 'Keuangan Apps';

  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.add('hidden');
  });
  const activePanel = document.getElementById(`tab-${tabName}`);
  if (activePanel) activePanel.classList.remove('hidden');

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
  });

  if (tabName === 'dashboard' && state.data) {
    renderDashboardCharts();
  }
}

/* ==========================================================================
 * MASTER RENDER
 * ========================================================================== */

function renderAll() {
  if (!state.data) return;

  updatePendingSyncBadge();
  renderUserAndSyncInfo();
  populateFormSelects();
  renderDashboardSummary();
  renderWalletSection();
  renderDashboardCharts();
  renderTransactionList();
  renderDebtSection();
  renderCryptoSection();
  renderSettingsValues();
}

function renderUserAndSyncInfo() {
  const user = state.user || state.data.user || {};
  const config = state.data.config || {};

  document.getElementById('sidebar-year').textContent = `Pembukuan ${config.tahun || '2026'}`;
  document.getElementById('user-role-badge').textContent = user.oleh || '-';
  document.getElementById('sidebar-user-name').textContent = user.name || user.oleh || '-';
  document.getElementById('sidebar-user-email').textContent = user.email || '-';
  document.getElementById('settings-user-name').textContent = user.name || user.oleh || '-';
  document.getElementById('settings-user-email').textContent = user.email || '-';
  document.getElementById('settings-user-oleh').textContent = `Oleh: ${user.oleh || '-'}`;

  if (user.picture) {
    document.getElementById('sidebar-avatar').src = user.picture;
    document.getElementById('settings-avatar').src = user.picture;
  }

  const syncedTime = state.data.syncedAt ? formatSyncTime(state.data.syncedAt) : 'Baru saja';
  document.getElementById('sync-status-text').textContent = `Terakhir sinkron: ${syncedTime}`;

  const sessionInfoEl = document.getElementById('settings-session-info');
  if (sessionInfoEl) {
    const saved = safeJsonParse(localStorage.getItem(STORAGE_KEYS.SESSION));
    if (saved && saved.sessionToken && saved.issuedAt) {
      const daysLeft = Math.max(
        0,
        Math.ceil((Number(saved.issuedAt) + SESSION_MAX_MS - Date.now()) / (24 * 60 * 60 * 1000))
      );
      sessionInfoEl.textContent = `Sesi tersimpan • Auto-logout 7 hari tidak aktif / maks ${daysLeft} hari lagi`;
    } else {
      sessionInfoEl.textContent = 'Sesi aktif (update Code.gs untuk simpan login 7-30 hari)';
    }
  }
}

function populateFormSelects() {
  const config = state.data.config || {};
  const owners = uniqueList([config.nama1, config.nama2, ...(state.data.wallets || []).map((w) => w.pemilik)].filter(Boolean));
  const defaultOleh = (state.user && state.user.oleh) || owners[0] || '';

  // Select Oleh pada semua form
  ['tx-oleh', 'debt-oleh', 'pay-oleh', 'tx-tujuan-pemilik'].forEach((id) => {
    const el = document.getElementById(id);
    const prev = el.value;
    el.innerHTML = owners.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
    if (prev && owners.includes(prev)) {
      el.value = prev;
    } else if (id === 'tx-tujuan-pemilik' && owners.length > 1) {
      el.value = owners.find((o) => o !== defaultOleh) || owners[0];
    } else {
      el.value = defaultOleh;
    }
  });

  // Update dompet options sesuai pemilik terpilih
  syncWalletOptions('tx-oleh', 'tx-dompet');
  syncWalletOptions('tx-tujuan-pemilik', 'tx-tujuan-dompet');
  syncWalletOptions('debt-oleh', 'debt-dompet');
  syncWalletOptions('pay-oleh', 'pay-dompet');

  // Kategori dropdown sesuai jenis transaksi aktif
  renderCategoryOptions(document.getElementById('tx-jenis').value || 'Keluar');

  // Datalist Pihak untuk autocomplete
  const datalist = document.getElementById('pihak-datalist');
  const parties = (state.data.counterparties || []).map((c) => c.nama);
  datalist.innerHTML = parties.map((p) => `<option value="${escapeHtml(p)}"></option>`).join('');

  // Filter Bulan, Oleh, Dompet di Riwayat Transaksi
  populateTxFilterOptions(owners);
}

function syncWalletOptions(ownerSelectId, walletSelectId) {
  const owner = document.getElementById(ownerSelectId).value;
  const select = document.getElementById(walletSelectId);
  const prev = select.value;
  const wallets = (state.data.wallets || []).filter(
    (w) => w.pemilik.toLowerCase() === String(owner).toLowerCase()
  );
  select.innerHTML = wallets
    .map((w) => `<option value="${escapeHtml(w.nama)}">${escapeHtml(w.nama)} (${formatRupiah(w.saldoTerkini)})</option>`)
    .join('');

  if (prev && wallets.some((w) => w.nama === prev)) {
    select.value = prev;
  }
}

function renderCategoryOptions(jenis) {
  const select = document.getElementById('tx-kategori');
  const prev = select.value;
  const targetJenis = jenis === 'Masuk' ? 'Masuk' : 'Keluar';
  const cats = (state.data.categories || []).filter((c) => c.jenis === targetJenis);

  // Kelompokkan berdasarkan Kelompok
  const groups = {};
  cats.forEach((c) => {
    const grp = c.kelompok || 'Lainnya';
    if (!groups[grp]) groups[grp] = [];
    groups[grp].push(c.nama);
  });

  select.innerHTML = Object.keys(groups)
    .map(
      (grp) =>
        `<optgroup label="${escapeHtml(grp)}">${groups[grp]
          .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
          .join('')}</optgroup>`
    )
    .join('');

  if (prev && cats.some((c) => c.nama === prev)) {
    select.value = prev;
  }
}

/* ==========================================================================
 * TAB 1: DASHBOARD & CHARTS
 * ========================================================================== */

function renderDashboardSummary() {
  const s = state.data.summary || {};
  document.getElementById('card-total-likuid').textContent = formatRupiah(s.totalSaldoLikuid || 0);

  const bebasEl = document.getElementById('card-saldo-bebas');
  const bebasVal = s.saldoBebasPakai || 0;
  bebasEl.textContent = formatRupiah(bebasVal);
  bebasEl.className = `text-lg font-bold mt-1 tabular-nums ${
    bebasVal >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
  }`;

  document.getElementById('card-dana-darurat-note').textContent = `Dana darurat: ${formatRupiah(s.danaDarurat || 0)}`;
  document.getElementById('card-total-piutang').textContent = formatRupiah(s.totalPiutangBelumLunas || 0);
  document.getElementById('card-total-hutang').textContent = formatRupiah(s.totalHutangBelumLunas || 0);
  document.getElementById('card-total-kripto').textContent = formatRupiah(s.totalKriptoIdr || 0);

  const monthPicker = document.getElementById('dashboard-month-picker');
  if (!monthPicker.value) {
    monthPicker.value = getCurrentMonthStr();
    monthPicker.addEventListener('change', () => renderDashboardCharts());
  }
}

function renderWalletSection() {
  const wallets = state.data.wallets || [];
  const config = state.data.config || {};
  const owners = ['Semua', ...uniqueList([config.nama1, config.nama2, ...wallets.map((w) => w.pemilik)].filter(Boolean))];

  if (!owners.includes(state.walletOwnerFilter)) {
    state.walletOwnerFilter = 'Semua';
  }

  const filtersEl = document.getElementById('wallet-owner-filters');
  filtersEl.innerHTML = owners
    .map((owner) => {
      const active = state.walletOwnerFilter === owner;
      return `<button type="button" data-wallet-owner="${escapeHtml(owner)}" class="px-3 py-1.5 rounded-lg text-xs font-bold transition ${
        active
          ? 'bg-white dark:bg-slate-900 text-emerald-600 dark:text-emerald-400 shadow-sm'
          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
      }">${escapeHtml(owner)}</button>`;
    })
    .join('');

  filtersEl.querySelectorAll('[data-wallet-owner]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.walletOwnerFilter = btn.getAttribute('data-wallet-owner');
      renderWalletSection();
    });
  });

  const filtered =
    state.walletOwnerFilter === 'Semua'
      ? wallets
      : wallets.filter((w) => w.pemilik === state.walletOwnerFilter);

  const subtotal = filtered.reduce((sum, w) => sum + w.saldoTerkini, 0);
  document.getElementById('wallet-subtotal-text').textContent =
    `${filtered.length} dompet aktif • Total: ${formatRupiah(subtotal)}`;

  const grid = document.getElementById('wallet-cards-grid');
  grid.innerHTML = filtered
    .map((w) => {
      const isNegative = w.saldoTerkini < 0;
      const ownerColor =
        w.pemilik === config.nama1
          ? 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300'
          : 'bg-purple-100 text-purple-700 dark:bg-purple-900/50 dark:text-purple-300';
      return `
        <div class="p-3.5 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="font-bold text-sm truncate">${escapeHtml(w.nama)}</span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${ownerColor}">${escapeHtml(w.pemilik)}</span>
            </div>
            <p class="text-[11px] text-slate-400 mt-0.5 tabular-nums">Awal: ${formatRupiah(w.saldoAwal)}</p>
          </div>
          <p class="text-sm font-extrabold tabular-nums shrink-0 ${
            isNegative ? 'text-rose-600 dark:text-rose-400' : 'text-slate-900 dark:text-slate-100'
          }">${formatRupiah(w.saldoTerkini)}</p>
        </div>
      `;
    })
    .join('');
}

function renderDashboardCharts() {
  if (!window.Chart || !state.data) return;

  const month = document.getElementById('dashboard-month-picker').value || getCurrentMonthStr();
  document.getElementById('chart-cat-subtitle').textContent = `Pengeluaran bulan ${formatMonthLabel(month)}`;

  const expenses = (state.data.transactions || []).filter(
    (t) => t.jenis === 'Keluar' && t.tanggal.startsWith(month)
  );

  const isDark = document.documentElement.classList.contains('dark');
  const textColor = isDark ? '#cbd5e1' : '#334155';
  const gridColor = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)';

  // 1. Pengeluaran per Kategori
  const catMap = {};
  expenses.forEach((t) => {
    const cat = t.kategori || 'Lainnya';
    catMap[cat] = (catMap[cat] || 0) + t.nominal;
  });

  const sortedCats = Object.entries(catMap).sort((a, b) => b[1] - a[1]);
  const catCanvas = document.getElementById('chart-category');
  const catEmpty = document.getElementById('chart-category-empty');

  if (state.charts.category) {
    state.charts.category.destroy();
    state.charts.category = null;
  }

  if (sortedCats.length === 0) {
    catCanvas.parentElement.classList.add('hidden');
    catEmpty.classList.remove('hidden');
  } else {
    catCanvas.parentElement.classList.remove('hidden');
    catEmpty.classList.add('hidden');

    const top = sortedCats.slice(0, 7);
    const othersSum = sortedCats.slice(7).reduce((s, item) => s + item[1], 0);
    if (othersSum > 0) top.push(['Lainnya (Gabungan)', othersSum]);

    const palette = [
      '#059669', '#0284c7', '#f59e0b', '#e11d48',
      '#8b5cf6', '#14b8a6', '#f97316', '#64748b',
    ];

    state.charts.category = new Chart(catCanvas, {
      type: 'doughnut',
      data: {
        labels: top.map((i) => i[0]),
        datasets: [
          {
            data: top.map((i) => i[1]),
            backgroundColor: palette.slice(0, top.length),
            borderWidth: 0,
            hoverOffset: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: {
          legend: {
            position: 'bottom',
            labels: { color: textColor, boxWidth: 10, font: { size: 11 } },
          },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.label}: ${formatRupiah(ctx.parsed)}`,
            },
          },
        },
      },
    });
  }

  // 2. Perbandingan Kebutuhan vs Keinginan (Gaya hidup) + Kelompok lain
  const catGroupLookup = {};
  (state.data.categories || []).forEach((c) => {
    if (c.jenis === 'Keluar') {
      catGroupLookup[c.nama.toLowerCase()] = c.kelompok || 'Lainnya';
    }
  });

  let kebutuhan = 0;
  let keinginan = 0;
  let keluarga = 0;
  let lainnya = 0;

  expenses.forEach((t) => {
    const grp = (catGroupLookup[(t.kategori || '').toLowerCase()] || 'Lainnya').toLowerCase();
    if (grp === 'kebutuhan') {
      kebutuhan += t.nominal;
    } else if (grp === 'keinginan' || grp === 'gaya hidup') {
      keinginan += t.nominal;
    } else if (grp === 'keluarga') {
      keluarga += t.nominal;
    } else {
      lainnya += t.nominal;
    }
  });

  const nwCanvas = document.getElementById('chart-needs-wants');
  if (state.charts.needsWants) {
    state.charts.needsWants.destroy();
    state.charts.needsWants = null;
  }

  state.charts.needsWants = new Chart(nwCanvas, {
    type: 'bar',
    data: {
      labels: ['Kebutuhan', 'Keinginan (Gaya Hidup)', 'Keluarga', 'Lainnya'],
      datasets: [
        {
          label: 'Total (Rp)',
          data: [kebutuhan, keinginan, keluarga, lainnya],
          backgroundColor: ['#10b981', '#f59e0b', '#0ea5e9', '#94a3b8'],
          borderRadius: 10,
          barThickness: 32,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => formatRupiah(ctx.parsed.y),
          },
        },
      },
      scales: {
        x: {
          ticks: { color: textColor, font: { size: 11 } },
          grid: { display: false },
        },
        y: {
          ticks: {
            color: textColor,
            font: { size: 10 },
            callback: (v) => (v >= 1000000 ? `${(v / 1000000).toFixed(1)}jt` : v >= 1000 ? `${v / 1000}rb` : v),
          },
          grid: { color: gridColor },
        },
      },
    },
  });

  const totalNW = kebutuhan + keinginan || 1;
  const pctNeeds = Math.round((kebutuhan / totalNW) * 100);
  const pctWants = kebutuhan + keinginan === 0 ? 0 : 100 - pctNeeds;

  document.getElementById('needs-wants-breakdown').innerHTML = `
    <div class="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/60 dark:border-emerald-800/50">
      <div class="flex justify-between font-semibold text-emerald-700 dark:text-emerald-300">
        <span>Kebutuhan</span><span>${kebutuhan + keinginan === 0 ? 0 : pctNeeds}%</span>
      </div>
      <p class="font-bold text-sm mt-0.5 tabular-nums">${formatRupiah(kebutuhan)}</p>
    </div>
    <div class="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/60 dark:border-amber-800/50">
      <div class="flex justify-between font-semibold text-amber-700 dark:text-amber-300">
        <span>Keinginan</span><span>${pctWants}%</span>
      </div>
      <p class="font-bold text-sm mt-0.5 tabular-nums">${formatRupiah(keinginan)}</p>
    </div>
  `;
}

/* ==========================================================================
 * TAB 2: TRANSAKSI & SCAN NOTA (OPSIONAL)
 * ========================================================================== */

function setupReceiptScanner() {
  const fileInput = document.getElementById('receipt-file-input');
  const uploadBtn = document.getElementById('receipt-upload-btn');
  const clearBtn = document.getElementById('receipt-clear-btn');
  const scanBox = document.getElementById('receipt-scan-box');

  if (!fileInput || !uploadBtn) return;

  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleReceiptImageFile(file);
    fileInput.value = '';
  });

  clearBtn.addEventListener('click', clearReceiptPreview);

  // Drag & drop gambar ke kotak scan
  scanBox.addEventListener('dragover', (e) => {
    e.preventDefault();
    scanBox.classList.add('ring-2', 'ring-emerald-500');
  });
  scanBox.addEventListener('dragleave', () => {
    scanBox.classList.remove('ring-2', 'ring-emerald-500');
  });
  scanBox.addEventListener('drop', (e) => {
    e.preventDefault();
    scanBox.classList.remove('ring-2', 'ring-emerald-500');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) {
      handleReceiptImageFile(file);
    }
  });

  // Paste screenshot (Ctrl+V) saat tab Transaksi terbuka
  document.addEventListener('paste', (e) => {
    if (state.activeTab !== 'transaksi') return;
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) {
          e.preventDefault();
          handleReceiptImageFile(file);
          break;
        }
      }
    }
  });
}

function clearReceiptPreview() {
  const wrap = document.getElementById('receipt-preview-wrap');
  const img = document.getElementById('receipt-preview-img');
  if (wrap) wrap.classList.add('hidden');
  if (img) img.src = '';
}

async function handleReceiptImageFile(file) {
  const wrap = document.getElementById('receipt-preview-wrap');
  const img = document.getElementById('receipt-preview-img');
  const statusEl = document.getElementById('receipt-scan-status');
  const hintEl = document.getElementById('receipt-scan-hint');

  wrap.classList.remove('hidden');
  statusEl.className = 'text-xs font-semibold text-amber-600 dark:text-amber-400 truncate';
  statusEl.textContent = 'Mengompres & memindai nota...';
  hintEl.textContent = 'Mohon tunggu sebentar';

  try {
    const { dataUrl, base64 } = await compressImageToJpeg(file, 1280, 0.82);
    img.src = dataUrl;

    showLoader('Memindai Nota...', 'Mendeteksi dompet, nominal, dan detail transaksi');
    const res = await apiPost('scanReceipt', {
      imageBase64: base64,
      mimeType: 'image/jpeg',
    });

    const scan = res.scan || {};
    applyScannedReceiptToForm(scan);

    statusEl.className = 'text-xs font-semibold text-emerald-700 dark:text-emerald-300 truncate';
    statusEl.textContent = `✓ Terbaca: ${scan.dompet || 'Dompet belum terdeteksi'} • ${formatRupiah(scan.nominal || 0)}`;
    hintEl.textContent = scan.kategoriSaran
      ? `Saran kategori: ${scan.kategoriSaran} — cek & simpan.`
      : 'Silakan pilih Kategori lalu klik Simpan Transaksi.';
    showToast('Nota berhasil dipindai! Silakan cek kategori & simpan.', 'success');
  } catch (err) {
    statusEl.className = 'text-xs font-semibold text-rose-600 dark:text-rose-400 truncate';
    statusEl.textContent = 'Gagal memindai nota';
    hintEl.textContent = err.message || 'Silakan isi manual di bawah.';
    showToast(err.message || 'Gagal memindai nota.', 'error');
  } finally {
    hideLoader();
  }
}

function applyScannedReceiptToForm(scan) {
  const jenis = ['Keluar', 'Masuk', 'Transfer'].includes(scan.jenis) ? scan.jenis : 'Keluar';
  const typeBtn = document.querySelector(`.tx-type-btn[data-tx-type="${jenis}"]`);
  if (typeBtn) typeBtn.click();

  if (scan.tanggal) {
    document.getElementById('tx-tanggal').value = scan.tanggal;
  }

  // Pastikan opsi dompet sesuai pemilik aktif
  syncWalletOptions('tx-oleh', 'tx-dompet');
  if (scan.dompet) {
    const dompetSelect = document.getElementById('tx-dompet');
    const matchedOpt = Array.from(dompetSelect.options).find(
      (opt) => opt.value.toLowerCase() === scan.dompet.toLowerCase()
    );
    if (matchedOpt) {
      dompetSelect.value = matchedOpt.value;
    }
  }

  if (jenis !== 'Transfer') {
    const catSelect = document.getElementById('tx-kategori');
    if (scan.kategoriSaran) {
      const matchedCat = Array.from(catSelect.options).find(
        (opt) => opt.value.toLowerCase() === scan.kategoriSaran.toLowerCase()
      );
      if (matchedCat) {
        catSelect.value = matchedCat.value;
      }
    }
    // Sorot dropdown kategori agar mudah diperiksa / dipilih user
    catSelect.classList.add('ring-2', 'ring-emerald-500');
    setTimeout(() => catSelect.classList.remove('ring-2', 'ring-emerald-500'), 2500);
  } else if (scan.biayaAdmin > 0) {
    document.getElementById('tx-biaya-admin').value = formatThousands(scan.biayaAdmin);
  }

  if (scan.nominal > 0) {
    document.getElementById('tx-nominal').value = formatThousands(scan.nominal);
  }
  if (scan.keterangan) {
    document.getElementById('tx-keterangan').value = scan.keterangan;
  }
  if (scan.pihak) {
    document.getElementById('tx-pihak').value = scan.pihak;
  }
}

function compressImageToJpeg(file, maxDimension = 1280, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          if (width >= height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const base64 = dataUrl.split(',')[1] || '';
        URL.revokeObjectURL(objectUrl);
        resolve({ dataUrl, base64 });
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('File gambar tidak dapat dibaca.'));
    };
    img.src = objectUrl;
  });
}

function setupTransactionForm() {
  document.getElementById('tx-tanggal').value = getTodayStr();

  // Segmented control Keluar / Masuk / Transfer
  const buttons = document.querySelectorAll('.tx-type-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-tx-type');
      document.getElementById('tx-jenis').value = type;

      buttons.forEach((b) => {
        b.className = 'tx-type-btn py-2.5 rounded-xl text-sm font-bold transition text-slate-600 dark:text-slate-300';
      });
      const activeColor =
        type === 'Keluar'
          ? 'bg-rose-600 text-white shadow-sm'
          : type === 'Masuk'
          ? 'bg-emerald-600 text-white shadow-sm'
          : 'bg-sky-600 text-white shadow-sm';
      btn.className = `tx-type-btn py-2.5 rounded-xl text-sm font-bold transition ${activeColor}`;

      const isTransfer = type === 'Transfer';
      document.getElementById('tx-kategori-wrap').classList.toggle('hidden', isTransfer);
      document.getElementById('tx-transfer-wrap').classList.toggle('hidden', !isTransfer);
      document.getElementById('tx-dompet-label').textContent = isTransfer ? 'Dari Dompet' : 'Dompet';

      if (!isTransfer && state.data) {
        renderCategoryOptions(type);
      }
    });
  });

  document.getElementById('tx-oleh').addEventListener('change', () => {
    if (state.data) syncWalletOptions('tx-oleh', 'tx-dompet');
  });

  document.getElementById('tx-tujuan-pemilik').addEventListener('change', () => {
    if (state.data) syncWalletOptions('tx-tujuan-pemilik', 'tx-tujuan-dompet');
  });

  // Tombol cepat nominal
  document.querySelectorAll('[data-quick-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const addVal = Number(btn.getAttribute('data-quick-add'));
      const target = document.getElementById(btn.getAttribute('data-target'));
      const current = parseRupiahInput(target.value);
      target.value = formatThousands(current + addVal);
    });
  });

  document.querySelectorAll('[data-quick-reset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.getAttribute('data-quick-reset'));
      target.value = '';
    });
  });

  document.getElementById('tx-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jenis = document.getElementById('tx-jenis').value;
    const nominal = parseRupiahInput(document.getElementById('tx-nominal').value);
    if (!(nominal > 0)) {
      showToast('Nominal harus lebih dari 0.', 'error');
      return;
    }

    const payload = {
      id: generateClientId('T'),
      dicatat: formatLocalDateTimeStr(),
      jenis,
      tanggal: document.getElementById('tx-tanggal').value,
      oleh: document.getElementById('tx-oleh').value,
      dompet: document.getElementById('tx-dompet').value,
      kategori: jenis === 'Transfer' ? '' : document.getElementById('tx-kategori').value,
      tujuanPemilik: jenis === 'Transfer' ? document.getElementById('tx-tujuan-pemilik').value : '',
      tujuanDompet: jenis === 'Transfer' ? document.getElementById('tx-tujuan-dompet').value : '',
      biayaAdmin: jenis === 'Transfer' ? parseRupiahInput(document.getElementById('tx-biaya-admin').value) : 0,
      nominal,
      keterangan: document.getElementById('tx-keterangan').value.trim(),
      pihak: document.getElementById('tx-pihak').value.trim(),
    };

    if (
      jenis === 'Transfer' &&
      `${payload.oleh}||${payload.dompet}`.toLowerCase() ===
        `${payload.tujuanPemilik}||${payload.tujuanDompet}`.toLowerCase()
    ) {
      showToast('Dompet asal dan dompet tujuan tidak boleh sama.', 'error');
      return;
    }

    enqueueOperation('addTransaction', payload);

    // Reset sebagian input untuk entri cepat berikutnya
    document.getElementById('tx-nominal').value = '';
    document.getElementById('tx-biaya-admin').value = '0';
    document.getElementById('tx-keterangan').value = '';
    document.getElementById('tx-pihak').value = '';
    clearReceiptPreview();
  });
}

function setupTransactionFilters() {
  ['filter-tx-search', 'filter-tx-month', 'filter-tx-oleh', 'filter-tx-dompet'].forEach((id) => {
    const el = document.getElementById(id);
    const evt = el.tagName === 'INPUT' ? 'input' : 'change';
    el.addEventListener(evt, () => {
      state.txLimit = 40;
      renderTransactionList();
    });
  });

  document.getElementById('tx-reset-filter-btn').addEventListener('click', () => {
    document.getElementById('filter-tx-search').value = '';
    document.getElementById('filter-tx-month').value = 'ALL';
    document.getElementById('filter-tx-oleh').value = 'ALL';
    document.getElementById('filter-tx-dompet').value = 'ALL';
    state.txLimit = 40;
    renderTransactionList();
  });

  document.getElementById('tx-load-more-btn').addEventListener('click', () => {
    state.txLimit += 40;
    renderTransactionList();
  });
}

function populateTxFilterOptions(owners) {
  const txs = state.data.transactions || [];
  const months = uniqueList(txs.map((t) => (t.tanggal ? t.tanggal.slice(0, 7) : '')).filter(Boolean)).sort().reverse();
  const wallets = uniqueList((state.data.wallets || []).map((w) => w.nama));

  const monthSel = document.getElementById('filter-tx-month');
  const prevMonth = monthSel.value || 'ALL';
  monthSel.innerHTML =
    '<option value="ALL">Semua Bulan</option>' +
    months.map((m) => `<option value="${m}">${formatMonthLabel(m)}</option>`).join('');
  monthSel.value = months.includes(prevMonth) ? prevMonth : 'ALL';

  const olehSel = document.getElementById('filter-tx-oleh');
  const prevOleh = olehSel.value || 'ALL';
  olehSel.innerHTML =
    '<option value="ALL">Semua Pemilik</option>' +
    owners.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  olehSel.value = owners.includes(prevOleh) ? prevOleh : 'ALL';

  const dompetSel = document.getElementById('filter-tx-dompet');
  const prevDompet = dompetSel.value || 'ALL';
  dompetSel.innerHTML =
    '<option value="ALL">Semua Dompet</option>' +
    wallets.map((w) => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`).join('');
  dompetSel.value = wallets.includes(prevDompet) ? prevDompet : 'ALL';
}

function renderTransactionList() {
  const search = document.getElementById('filter-tx-search').value.trim().toLowerCase();
  const month = document.getElementById('filter-tx-month').value;
  const oleh = document.getElementById('filter-tx-oleh').value;
  const dompet = document.getElementById('filter-tx-dompet').value;

  const filtered = (state.data.transactions || []).filter((t) => {
    if (month !== 'ALL' && !t.tanggal.startsWith(month)) return false;
    if (oleh !== 'ALL' && t.oleh !== oleh && t.tujuanPemilik !== oleh) return false;
    if (dompet !== 'ALL' && t.dompet !== dompet && t.tujuanDompet !== dompet) return false;
    if (search) {
      const hay = `${t.keterangan} ${t.kategori} ${t.pihak} ${t.dompet} ${t.tujuanDompet}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  document.getElementById('tx-count-label').textContent = `${filtered.length} transaksi ditemukan`;

  // Perpanjang slice hingga akhir tanggal terakhir yang tampil agar grup tanggal tidak terpotong
  let endIdx = Math.min(state.txLimit, filtered.length);
  if (endIdx > 0 && endIdx < filtered.length) {
    const lastDate = filtered[endIdx - 1].tanggal;
    while (endIdx < filtered.length && filtered[endIdx].tanggal === lastDate) {
      endIdx++;
    }
  }
  const slice = filtered.slice(0, endIdx);
  const listEl = document.getElementById('tx-list');

  if (slice.length === 0) {
    listEl.innerHTML = '<div class="py-10 text-center text-xs text-slate-400">Tidak ada transaksi yang cocok dengan filter.</div>';
    document.getElementById('tx-load-more-wrap').classList.add('hidden');
    return;
  }

  // Kelompokkan transaksi per tanggal
  const groups = [];
  const groupMap = {};
  slice.forEach((t) => {
    const key = t.tanggal || 'Tanpa Tanggal';
    if (!groupMap[key]) {
      groupMap[key] = { tanggal: key, items: [], netTotal: 0 };
      groups.push(groupMap[key]);
    }
    groupMap[key].items.push(t);
    groupMap[key].netTotal += getTxNetImpact(t, oleh, dompet);
  });

  listEl.innerHTML = groups
    .map((grp) => {
      const net = grp.netTotal;
      const netFormatted = net > 0 ? `+${formatCompactRp(net)}` : net < 0 ? `-${formatCompactRp(Math.abs(net))}` : formatCompactRp(0);
      const netClass = net > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400';

      const rowsHtml = grp.items
        .map((t) => {
          const isMasuk = t.jenis === 'Masuk';
          const isTransfer = t.jenis === 'Transfer';
          const barColor = isMasuk ? 'bg-emerald-500' : isTransfer ? 'bg-sky-500' : 'bg-amber-500';
          const sign = isMasuk ? '+' : isTransfer ? '' : '-';
          const amountClass = isMasuk
            ? 'text-emerald-600 dark:text-emerald-400'
            : isTransfer
            ? 'text-sky-600 dark:text-sky-400'
            : 'text-slate-900 dark:text-slate-100';

          const title = isTransfer
            ? t.keterangan || `Transfer → ${t.tujuanDompet}`
            : t.keterangan || t.kategori || t.jenis;

          const subParts = isTransfer
            ? [`Transfer`, `${t.dompet} (${t.oleh}) → ${t.tujuanDompet} (${t.tujuanPemilik})`]
            : [t.kategori, t.dompet || 'Tanpa Dompet', t.oleh, t.pihak].filter(Boolean);

          return `
            <button type="button" data-tx-id="${escapeHtml(t.id)}" class="w-full text-left py-2.5 px-2 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-xl transition">
              <div class="flex items-stretch gap-3 min-w-0 flex-1">
                <span class="w-1 rounded-full ${barColor} shrink-0 my-0.5"></span>
                <div class="min-w-0 flex-1">
                  <p class="text-sm font-bold truncate">${t._pending ? '<span title="Menunggu sinkronisasi" class="mr-1">⏳</span>' : ''}${escapeHtml(title)}</p>
                  <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">${escapeHtml(subParts.join(' • '))}</p>
                </div>
              </div>
              <div class="text-right shrink-0">
                <p class="text-sm font-extrabold tabular-nums ${amountClass}">${sign}${formatCompactRp(t.nominal)}</p>
                ${t.biayaAdmin > 0 ? `<p class="text-[10px] text-slate-400 tabular-nums">Admin: ${formatCompactRp(t.biayaAdmin)}</p>` : ''}
              </div>
            </button>
          `;
        })
        .join('');

      return `
        <div class="pt-2 first:pt-0">
          <div class="flex items-center justify-between px-2 py-1.5 border-b border-slate-100 dark:border-slate-800/80 text-xs font-semibold">
            <span class="text-slate-500 dark:text-slate-400">${escapeHtml(formatDateGroupLabel(grp.tanggal))}</span>
            <span class="tabular-nums ${netClass}">${netFormatted}</span>
          </div>
          <div class="divide-y divide-slate-100/70 dark:divide-slate-800/50">
            ${rowsHtml}
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-tx-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-tx-id');
      const tx = (state.data.transactions || []).find((x) => x.id === id);
      if (tx) openTxDetailModal(tx);
    });
  });

  document.getElementById('tx-load-more-wrap').classList.toggle('hidden', filtered.length <= endIdx);
}

function getTxNetImpact(t, olehFilter, dompetFilter) {
  if (t.jenis === 'Masuk') return t.nominal - (t.biayaAdmin || 0);
  if (t.jenis === 'Keluar') return -(t.nominal + (t.biayaAdmin || 0));
  if (t.jenis === 'Transfer') {
    let impact = -(t.biayaAdmin || 0);
    if (dompetFilter !== 'ALL') {
      if (t.dompet === dompetFilter) impact -= t.nominal;
      if (t.tujuanDompet === dompetFilter) impact += t.nominal;
    } else if (olehFilter !== 'ALL') {
      if (t.oleh === olehFilter) impact -= t.nominal;
      if (t.tujuanPemilik === olehFilter) impact += t.nominal;
    }
    return impact;
  }
  return 0;
}

function setupTxDetailModal() {
  const modal = document.getElementById('tx-detail-modal');
  document.getElementById('close-tx-detail-modal').addEventListener('click', () => {
    modal.classList.add('hidden');
  });
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  document.getElementById('tx-detail-delete-btn').addEventListener('click', () => {
    const tx = state.selectedTxForDetail;
    if (!tx) return;
    if (!confirm(`Hapus transaksi ${tx.id} (${formatRupiah(tx.nominal)})?`)) return;

    enqueueOperation('deleteTransaction', { id: tx.id });
    modal.classList.add('hidden');
  });
}

function openTxDetailModal(tx) {
  state.selectedTxForDetail = tx;
  const rows = [
    ['ID', tx.id],
    ['Tanggal', tx.tanggal],
    ['Jenis', tx.jenis],
    ['Oleh', tx.oleh],
    ['Kategori', tx.kategori || '-'],
    ['Dompet', tx.dompet || '-'],
    tx.jenis === 'Transfer' ? ['Tujuan', `${tx.tujuanDompet} (${tx.tujuanPemilik})`] : null,
    ['Nominal', formatRupiah(tx.nominal)],
    tx.biayaAdmin > 0 ? ['Biaya Admin', formatRupiah(tx.biayaAdmin)] : null,
    ['Keterangan', tx.keterangan || '-'],
    ['Pihak', tx.pihak || '-'],
    ['Dicatat', tx.dicatat || '-'],
    ['Akun', tx.akun || '-'],
    tx.cek ? ['Cek', tx.cek] : null,
  ].filter(Boolean);

  document.getElementById('tx-detail-body').innerHTML = rows
    .map(
      ([k, v]) => `
        <div class="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800 last:border-0">
          <span class="text-slate-500 dark:text-slate-400 text-xs">${escapeHtml(k)}</span>
          <span class="font-semibold text-right text-xs break-all">${escapeHtml(String(v))}</span>
        </div>
      `
    )
    .join('');

  document.getElementById('tx-detail-modal').classList.remove('hidden');
}

/* ==========================================================================
 * TAB 3: HUTANG & PIUTANG
 * ========================================================================== */

function setupDebtForm() {
  document.getElementById('debt-tanggal').value = getTodayStr();

  const typeButtons = document.querySelectorAll('.debt-type-btn');
  typeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-debt-type');
      document.getElementById('debt-jenis').value = type;
      typeButtons.forEach((b) => {
        b.className = 'debt-type-btn py-2.5 rounded-xl text-sm font-bold transition text-slate-600 dark:text-slate-300';
      });
      btn.className = `debt-type-btn py-2.5 rounded-xl text-sm font-bold transition text-white shadow-sm ${
        type === 'Piutang' ? 'bg-sky-600' : 'bg-rose-600'
      }`;
    });
  });

  document.getElementById('debt-oleh').addEventListener('change', () => {
    if (state.data) syncWalletOptions('debt-oleh', 'debt-dompet');
  });

  document.getElementById('debt-ubah-saldo').addEventListener('change', (e) => {
    const isYa = e.target.value === 'Ya';
    document.getElementById('debt-dompet-wrap').classList.toggle('opacity-50', !isYa);
    document.getElementById('debt-dompet').disabled = !isYa;
  });

  document.getElementById('debt-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jenis = document.getElementById('debt-jenis').value;
    const nama = document.getElementById('debt-nama').value.trim();
    const nominal = parseRupiahInput(document.getElementById('debt-nominal').value);
    const ubahSaldo = document.getElementById('debt-ubah-saldo').value;

    if (!nama) {
      showToast('Nama pihak wajib diisi.', 'error');
      return;
    }
    if (!(nominal > 0)) {
      showToast('Nominal harus lebih dari 0.', 'error');
      return;
    }

    const payload = {
      id: generateClientId('U'),
      dicatat: formatLocalDateTimeStr(),
      jenis,
      nama,
      tanggal: document.getElementById('debt-tanggal').value,
      oleh: document.getElementById('debt-oleh').value,
      ubahSaldo,
      dompet: ubahSaldo === 'Ya' ? document.getElementById('debt-dompet').value : '',
      nominal,
      keterangan: document.getElementById('debt-keterangan').value.trim(),
    };

    enqueueOperation('addDebt', payload);

    document.getElementById('debt-nama').value = '';
    document.getElementById('debt-nominal').value = '';
    document.getElementById('debt-keterangan').value = '';
  });
}

function setupDebtFilters() {
  document.getElementById('filter-debt-type').addEventListener('change', renderDebtSection);
  document.getElementById('filter-debt-status').addEventListener('change', renderDebtSection);
}

function renderDebtSection() {
  const debts = state.data.debts || [];
  const parents = debts.filter((d) => d.jenis === 'Piutang' || d.jenis === 'Hutang');
  const paymentsByInduk = {};
  debts.forEach((d) => {
    if (d.jenis === 'Pembayaran' && d.induk) {
      if (!paymentsByInduk[d.induk]) paymentsByInduk[d.induk] = [];
      paymentsByInduk[d.induk].push(d);
    }
  });

  const activePiutang = parents.filter((d) => d.jenis === 'Piutang' && d.status === 'Belum lunas');
  const activeHutang = parents.filter((d) => d.jenis === 'Hutang' && d.status === 'Belum lunas');

  document.getElementById('debt-piutang-total').textContent = formatRupiah(
    activePiutang.reduce((s, d) => s + Math.max(0, d.sisa), 0)
  );
  document.getElementById('debt-piutang-count').textContent = `${activePiutang.length} aktif`;

  document.getElementById('debt-hutang-total').textContent = formatRupiah(
    activeHutang.reduce((s, d) => s + Math.max(0, d.sisa), 0)
  );
  document.getElementById('debt-hutang-count').textContent = `${activeHutang.length} aktif`;

  const typeFilter = document.getElementById('filter-debt-type').value;
  const statusFilter = document.getElementById('filter-debt-status').value;

  const filtered = parents
    .filter((d) => (typeFilter === 'ALL' ? true : d.jenis === typeFilter))
    .filter((d) => (statusFilter === 'ALL' ? true : d.status === statusFilter))
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'Belum lunas' ? -1 : 1;
      return b.tanggal.localeCompare(a.tanggal);
    });

  const listEl = document.getElementById('debt-list');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="py-10 text-center text-xs text-slate-400">Tidak ada catatan hutang/piutang untuk filter ini.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((d) => {
      const isPiutang = d.jenis === 'Piutang';
      const isUnpaid = d.status === 'Belum lunas';
      const pct = d.nominal > 0 ? Math.min(100, Math.round((d.terbayar / d.nominal) * 100)) : 0;
      const payments = paymentsByInduk[d.id] || [];

      return `
        <div class="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 space-y-3">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-bold text-sm">${d._pending ? '<span title="Menunggu sinkronisasi" class="mr-1">⏳</span>' : ''}${escapeHtml(d.nama)}</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  isPiutang
                    ? 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300'
                    : 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300'
                }">${escapeHtml(d.jenis)}</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  isUnpaid
                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300'
                    : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300'
                }">${escapeHtml(d.status || 'Belum lunas')}</span>
              </div>
              <p class="text-[11px] text-slate-400 mt-1">
                ${escapeHtml(d.tanggal)} • Oleh ${escapeHtml(d.oleh)}${d.dompet ? ` • ${escapeHtml(d.dompet)}` : ''} • Ubah Saldo: ${escapeHtml(d.ubahSaldo)}
              </p>
              ${d.keterangan ? `<p class="text-xs text-slate-600 dark:text-slate-300 mt-1">${escapeHtml(d.keterangan)}</p>` : ''}
            </div>

            <div class="text-right">
              <p class="text-xs text-slate-400">Sisa</p>
              <p class="text-base font-extrabold tabular-nums ${
                isUnpaid ? (isPiutang ? 'text-sky-600 dark:text-sky-400' : 'text-rose-600 dark:text-rose-400') : 'text-emerald-600 dark:text-emerald-400'
              }">${formatRupiah(Math.max(0, d.sisa))}</p>
            </div>
          </div>

          <div class="space-y-1">
            <div class="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div class="h-full rounded-full ${isPiutang ? 'bg-sky-500' : 'bg-rose-500'}" style="width: ${pct}%"></div>
            </div>
            <div class="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <span>Terbayar: ${formatRupiah(d.terbayar)} (${pct}%)</span>
              <span>Total: ${formatRupiah(d.nominal)}</span>
            </div>
          </div>

          ${
            payments.length > 0
              ? `<div class="pt-2 border-t border-slate-200/70 dark:border-slate-700/60 space-y-1">
                  <p class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Riwayat Cicilan (${payments.length}):</p>
                  ${payments
                    .map(
                      (p) => `
                        <div class="flex justify-between text-[11px] text-slate-600 dark:text-slate-300">
                          <span>${escapeHtml(p.tanggal)} • ${escapeHtml(p.dompet || '-')} (${escapeHtml(p.oleh)})</span>
                          <span class="font-bold tabular-nums">${formatRupiah(p.nominal)}</span>
                        </div>
                      `
                    )
                    .join('')}
                </div>`
              : ''
          }

          ${
            isUnpaid
              ? `<button type="button" data-pay-debt="${escapeHtml(d.id)}" class="w-full py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition">
                  Catat Bayar / Cicil
                </button>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-pay-debt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-pay-debt');
      const debt = parents.find((d) => d.id === id);
      if (debt) openPaymentModal(debt);
    });
  });
}

function setupPaymentModal() {
  const modal = document.getElementById('payment-modal');
  document.getElementById('close-payment-modal').addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  document.getElementById('pay-oleh').addEventListener('change', () => {
    if (state.data) syncWalletOptions('pay-oleh', 'pay-dompet');
  });

  document.getElementById('pay-ubah-saldo').addEventListener('change', (e) => {
    const isYa = e.target.value === 'Ya';
    document.getElementById('pay-dompet-wrap').classList.toggle('opacity-50', !isYa);
    document.getElementById('pay-dompet').disabled = !isYa;
  });

  document.getElementById('pay-fill-sisa-btn').addEventListener('click', () => {
    if (!state.selectedDebtForPayment) return;
    document.getElementById('pay-nominal').value = formatThousands(Math.max(0, state.selectedDebtForPayment.sisa));
  });

  document.getElementById('payment-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nominal = parseRupiahInput(document.getElementById('pay-nominal').value);
    if (!(nominal > 0)) {
      showToast('Nominal pembayaran harus lebih dari 0.', 'error');
      return;
    }

    const ubahSaldo = document.getElementById('pay-ubah-saldo').value;
    const payload = {
      id: generateClientId('B'),
      dicatat: formatLocalDateTimeStr(),
      induk: document.getElementById('pay-induk').value,
      tanggal: document.getElementById('pay-tanggal').value,
      oleh: document.getElementById('pay-oleh').value,
      ubahSaldo,
      dompet: ubahSaldo === 'Ya' ? document.getElementById('pay-dompet').value : '',
      nominal,
      keterangan: document.getElementById('pay-keterangan').value.trim(),
    };

    enqueueOperation('addDebtPayment', payload);
    modal.classList.add('hidden');
  });
}

function openPaymentModal(debt) {
  state.selectedDebtForPayment = debt;
  document.getElementById('pay-induk').value = debt.id;
  document.getElementById('pay-tanggal').value = getTodayStr();
  document.getElementById('pay-modal-subtitle').textContent = `${debt.jenis}: ${debt.nama} • Sisa ${formatRupiah(Math.max(0, debt.sisa))}`;
  document.getElementById('pay-nominal').value = formatThousands(Math.max(0, debt.sisa));
  document.getElementById('pay-keterangan').value = '';
  document.getElementById('pay-ubah-saldo').value = 'Ya';
  document.getElementById('pay-dompet').disabled = false;
  document.getElementById('pay-dompet-wrap').classList.remove('opacity-50');
  syncWalletOptions('pay-oleh', 'pay-dompet');
  document.getElementById('payment-modal').classList.remove('hidden');
}

/* ==========================================================================
 * TAB 4: KRIPTO & PENGATURAN
 * ========================================================================== */

function setupCryptoAndSettings() {
  document.getElementById('refresh-crypto-btn').addEventListener('click', async () => {
    showLoader('Memperbarui Harga Kripto...', 'Mengambil kurs IDR dari CoinGecko');
    try {
      const res = await apiPost('refreshCrypto', {});
      state.serverData = res;
      state.data = applyPendingQueueToData(res, state.pendingQueue);
      localStorage.setItem(STORAGE_KEYS.DATA_CACHE, JSON.stringify(res));
      renderAll();
      showToast(res.message || 'Harga kripto diperbarui.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      hideLoader();
    }
  });

  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const gasUrl = document.getElementById('settings-gas-url').value.trim();
    if (!gasUrl) {
      showToast('URL Apps Script wajib diisi.', 'error');
      return;
    }
    state.gasUrl = gasUrl;
    localStorage.setItem(STORAGE_KEYS.GAS_URL, gasUrl);
    showToast('Pengaturan disimpan. Menyinkronkan ulang...', 'info');
    await syncAllData({ silent: false });
  });

  document.getElementById('settings-resync-btn').addEventListener('click', () => syncAllData({ silent: false }));

  document.getElementById('settings-clear-cache-btn').addEventListener('click', async () => {
    if (state.pendingQueue.length > 0) {
      showToast('Mengirim antrean tertunda sebelum membersihkan cache...', 'info');
      await flushPendingQueue({ silent: false, force: true });
      if (state.pendingQueue.length > 0) return;
    }
    localStorage.removeItem(STORAGE_KEYS.DATA_CACHE);
    showToast('Cache lokal dibersihkan. Menyinkronkan ulang...', 'info');
    syncAllData({ silent: false });
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    if (state.pendingQueue.length > 0) {
      showToast('Mengirim antrean tertunda sebelum keluar...', 'info');
      await flushPendingQueue({ silent: true, force: true });
    }
    logout();
  });
}

function renderCryptoSection() {
  const cryptos = state.data.cryptos || [];
  const total = cryptos.reduce((s, c) => s + (c.totalIdr || 0), 0);
  document.getElementById('crypto-total-value').textContent = formatRupiah(total);

  const lastUpdate = cryptos.map((c) => c.diperbarui).filter(Boolean)[0];
  document.getElementById('crypto-updated-label').textContent = `Terakhir diperbarui: ${
    lastUpdate ? formatSyncTime(lastUpdate) : '-'
  }`;

  const tbody = document.getElementById('crypto-table-body');
  if (cryptos.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="py-8 text-center text-xs text-slate-400">Belum ada aset di sheet Kripto.</td></tr>';
    return;
  }

  tbody.innerHTML = cryptos
    .map(
      (c) => `
        <tr>
          <td class="py-3 pr-3">
            <div class="font-bold">${escapeHtml(c.simbol)}</div>
            <div class="text-[11px] text-slate-400">${escapeHtml(c.nama)}</div>
          </td>
          <td class="py-3 px-3 text-right font-medium tabular-nums">${formatCryptoAmount(c.jumlah)}</td>
          <td class="py-3 px-3 text-right text-slate-500 dark:text-slate-400 tabular-nums">${formatRupiah(c.hargaIdr)}</td>
          <td class="py-3 pl-3 text-right font-bold tabular-nums">${formatRupiah(c.totalIdr)}</td>
        </tr>
      `
    )
    .join('');
}

function renderSettingsValues() {
  document.getElementById('settings-gas-url').value = state.gasUrl || DEFAULT_GAS_URL;
}

/* ==========================================================================
 * UI HELPERS (RUPIAH, LOADER, TOAST, DATES)
 * ========================================================================== */

function setupRupiahInputs() {
  document.querySelectorAll('.rupiah-input').forEach((input) => {
    input.addEventListener('input', () => {
      const digits = input.value.replace(/\D/g, '');
      input.value = digits ? formatThousands(Number(digits)) : '';
    });
  });
}

function parseRupiahInput(str) {
  const digits = String(str || '').replace(/\D/g, '');
  return digits ? Number(digits) : 0;
}

function formatThousands(num) {
  return Math.round(Number(num) || 0)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatRupiah(num) {
  const val = Math.round(Number(num) || 0);
  const prefix = val < 0 ? '-Rp ' : 'Rp ';
  return prefix + formatThousands(Math.abs(val));
}

function formatCryptoAmount(num) {
  return Number(num || 0).toLocaleString('id-ID', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 8,
  });
}

function showLoader(title = 'Memproses...', subtitle = 'Mohon tunggu sebentar') {
  document.getElementById('loader-title').textContent = title;
  document.getElementById('loader-subtitle').textContent = subtitle;
  document.getElementById('global-loader').classList.remove('hidden');
}

function hideLoader() {
  document.getElementById('global-loader').classList.add('hidden');
}

function showToast(message, type = 'info', durationMs = null) {
  const container = document.getElementById('toast-container');
  const colors = {
    success: 'bg-emerald-600 text-white',
    error: 'bg-rose-600 text-white',
    info: 'bg-slate-900 dark:bg-slate-800 text-white border border-slate-700',
  };

  const el = document.createElement('div');
  el.className = `toast-enter pointer-events-auto px-4 py-2 rounded-full shadow-lg text-xs font-bold text-center max-w-sm ${colors[type] || colors.info}`;
  el.textContent = String(message || '');
  container.appendChild(el);

  const stayMs = durationMs !== null ? durationMs : (String(message || '').length > 30 ? 2800 : 1500);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    el.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, stayMs);
}

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatLocalDateTimeStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

function generateClientId(prefix) {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz';
  const c1 = chars.charAt(Math.floor(Math.random() * chars.length));
  const c2 = chars.charAt(Math.floor(Math.random() * chars.length));
  return `${prefix}${yy}${mm}${dd}${hh}${mi}${ss}${c1}${c2}`;
}

function getCurrentMonthStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function formatMonthLabel(yyyyMm) {
  if (!yyyyMm || yyyyMm.length < 7) return yyyyMm;
  const [y, m] = yyyyMm.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const idx = Number(m) - 1;
  return `${names[idx] || m} ${y}`;
}

function formatDateGroupLabel(yyyyMmDd) {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd || 'Tanpa Tanggal';
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const currentYear = new Date().getFullYear();
  const base = `${days[dt.getDay()]}, ${d} ${months[m - 1]}`;
  return y !== currentYear ? `${base} ${y}` : base;
}

function formatCompactRp(num) {
  return `Rp${formatThousands(Math.abs(Math.round(Number(num) || 0)))}`;
}

function formatSyncTime(isoStr) {
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return isoStr;
    return d.toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (_e) {
    return isoStr;
  }
}

function isJwtStillValid(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64));
    return Number(payload.exp) * 1000 > Date.now() + 60000;
  } catch (_e) {
    return false;
  }
}

function safeJsonParse(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch (_e) {
    return null;
  }
}

function uniqueList(arr) {
  return [...new Set(arr)];
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
