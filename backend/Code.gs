/**
 * Keuangan Apps - Google Apps Script Backend REST API
 *
 * Deployment:
 * 1. Buka Google Sheets database Anda -> Extensions -> Apps Script.
 * 2. Tempel seluruh isi file ini ke Code.gs.
 * 3. Atur API_SECRET_KEY di Project Settings -> Script Properties
 *    (key: API_SECRET_KEY), atau ubah konstanta DEFAULT_API_SECRET di bawah.
 * 4. Deploy -> New deployment -> Web app:
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Salin Web App URL dan masukkan di tab Pengaturan pada aplikasi frontend.
 */

const DEFAULT_API_SECRET = '';
const APP_TIMEZONE = 'Asia/Jakarta';
const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // Auto logout jika tidak aktif 7 hari
const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000; // Wajib login ulang maksimal 30 hari
const GEMINI_SCAN_MODEL = 'gemini-3.5-flash-lite';

const SHEETS = Object.freeze({
  TRANSAKSI: 'Transaksi',
  DOMPET: 'Dompet',
  PIUTANG: 'Piutang',
  KATEGORI: 'Kategori',
  KRIPTO: 'Kripto',
  CONFIG: 'Config',
  PIHAK: 'Pihak',
  CATATAN_MIGRASI: 'Catatan Migrasi', // Hanya log historis - jangan diubah
});

/**
 * HTTP GET handler
 * Mendukung action=ping, action=getAuthConfig, dan action=getAllData
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || 'ping').trim();
    const apiKey = String(params.apiKey || '').trim();

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const configMap = readConfigMap_(ss);
    validateApiKey_(apiKey, configMap);

    if (action === 'ping') {
      return jsonResponse_({
        ok: true,
        message: 'Keuangan Apps API aktif',
        timestamp: formatIsoJakarta_(new Date()),
      });
    }

    if (action === 'getAuthConfig') {
      return jsonResponse_({
        ok: true,
        clientId: String(configMap.GOOGLE_CLIENT_ID || '').trim(),
        tahun: String(configMap.TAHUN || '').trim(),
        users: [
          String(configMap.NAMA_1 || '').trim(),
          String(configMap.NAMA_2 || '').trim(),
        ].filter(Boolean),
      });
    }

    if (action === 'getAllData') {
      const idToken = String(params.idToken || '').trim();
      const user = authenticateUser_(idToken, configMap);
      const data = buildAllData_(ss, configMap, user);
      return jsonResponse_({ ok: true, ...data });
    }

    return jsonResponse_({ ok: false, error: 'Action GET tidak dikenal: ' + action });
  } catch (err) {
    return jsonError_(err);
  }
}

/**
 * HTTP POST handler
 * Frontend mengirim Content-Type: text/plain;charset=utf-8 agar bebas CORS preflight.
 */
function doPost(e) {
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (_parseErr) {
      throw appError_('BAD_REQUEST', 'Payload JSON tidak valid.');
    }

    const action = String(body.action || '').trim();
    const apiKey = String(body.apiKey || '').trim();
    const idToken = String(body.idToken || '').trim();
    const sessionToken = String(body.sessionToken || '').trim();
    const payload = body.payload || {};

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const configMap = readConfigMap_(ss);
    validateApiKey_(apiKey, configMap);

    if (action === 'getAuthConfig') {
      return jsonResponse_({
        ok: true,
        clientId: String(configMap.GOOGLE_CLIENT_ID || '').trim(),
        tahun: String(configMap.TAHUN || '').trim(),
        users: [
          String(configMap.NAMA_1 || '').trim(),
          String(configMap.NAMA_2 || '').trim(),
        ].filter(Boolean),
      });
    }

    const auth = authenticateRequest_(idToken, sessionToken, configMap);
    const user = auth.user;

    switch (action) {
      case 'verifyAuth':
        return jsonResponse_(attachSession_({
          ok: true,
          user: user,
          config: sanitizePublicConfig_(configMap),
        }, auth));

      case 'getAllData':
        return jsonResponse_(attachSession_({
          ok: true,
          ...buildAllData_(ss, configMap, user),
        }, auth));

      case 'addTransaction':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleAddTransaction_(ss, configMap, user, payload), auth));
        });

      case 'deleteTransaction':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleDeleteTransaction_(ss, configMap, user, payload), auth));
        });

      case 'addDebt':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleAddDebt_(ss, configMap, user, payload), auth));
        });

      case 'addDebtPayment':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleAddDebtPayment_(ss, configMap, user, payload), auth));
        });

      case 'refreshCrypto':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleRefreshCrypto_(ss, configMap, user), auth));
        });

      case 'scanReceipt':
        return jsonResponse_(attachSession_(handleScanReceipt_(ss, configMap, user, payload), auth));

      case 'batchSync':
        return withScriptLock_(function () {
          return jsonResponse_(attachSession_(handleBatchSync_(ss, configMap, user, payload), auth));
        });

      default:
        throw appError_('BAD_REQUEST', 'Action POST tidak dikenal: ' + action);
    }
  } catch (err) {
    return jsonError_(err);
  }
}

/* ==========================================================================
 * AUTHENTICATION & SECURITY
 * ========================================================================== */

function getConfiguredApiSecret_(configMap) {
  const propSecret = PropertiesService.getScriptProperties().getProperty('API_SECRET_KEY');
  if (propSecret && String(propSecret).trim() !== '') {
    return String(propSecret).trim();
  }
  if (configMap && configMap.API_SECRET_KEY && String(configMap.API_SECRET_KEY).trim() !== '') {
    return String(configMap.API_SECRET_KEY).trim();
  }
  return DEFAULT_API_SECRET;
}

function validateApiKey_(providedKey, configMap) {
  const expected = getConfiguredApiSecret_(configMap);
  if (!expected) return;
  if (!providedKey || providedKey !== expected) {
    throw appError_('UNAUTHORIZED_API_KEY', 'API_SECRET_KEY tidak valid atau belum diisi.');
  }
}

function authenticateRequest_(idToken, sessionToken, configMap) {
  const now = Date.now();
  if (idToken) {
    const user = authenticateUser_(idToken, configMap);
    const issuedAt = now;
    const lastSeenAt = now;
    return {
      user: user,
      sessionToken: signSessionToken_(user, issuedAt, lastSeenAt),
      sessionMeta: {
        issuedAt: issuedAt,
        lastSeenAt: lastSeenAt,
        idleExpiresAt: lastSeenAt + SESSION_IDLE_MS,
        maxExpiresAt: issuedAt + SESSION_MAX_MS,
      },
    };
  }

  if (sessionToken) {
    const verified = verifySessionToken_(sessionToken, configMap, now);
    const refreshedToken = signSessionToken_(verified.user, verified.issuedAt, now);
    return {
      user: verified.user,
      sessionToken: refreshedToken,
      sessionMeta: {
        issuedAt: verified.issuedAt,
        lastSeenAt: now,
        idleExpiresAt: now + SESSION_IDLE_MS,
        maxExpiresAt: verified.issuedAt + SESSION_MAX_MS,
      },
    };
  }

  throw appError_('UNAUTHORIZED', 'Sesi login tidak ditemukan. Silakan login ulang dengan Google.');
}

function attachSession_(obj, auth) {
  if (!auth) return obj;
  obj.sessionToken = auth.sessionToken;
  obj.sessionMeta = auth.sessionMeta;
  return obj;
}

function getSessionSigningSecret_() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('SESSION_SECRET');
  if (secret && String(secret).trim() !== '') {
    return String(secret).trim();
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    secret = props.getProperty('SESSION_SECRET');
    if (!secret || String(secret).trim() === '') {
      secret = Utilities.getUuid() + '-' + Utilities.getUuid();
      props.setProperty('SESSION_SECRET', secret);
    }
    return String(secret).trim();
  } finally {
    lock.releaseLock();
  }
}

function base64UrlEncodeStr_(str) {
  const bytes = Utilities.newBlob(String(str), 'application/json', 'p').getBytes();
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function base64UrlEncodeBytes_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function signSessionToken_(user, issuedAt, lastSeenAt) {
  const payloadObj = {
    email: user.email,
    oleh: user.oleh,
    name: user.name || user.oleh,
    picture: user.picture || '',
    issuedAt: issuedAt,
    lastSeenAt: lastSeenAt,
  };
  const payloadB64 = base64UrlEncodeStr_(JSON.stringify(payloadObj));
  const sigBytes = Utilities.computeHmacSha256Signature(payloadB64, getSessionSigningSecret_());
  const sigB64 = base64UrlEncodeBytes_(sigBytes);
  return payloadB64 + '.' + sigB64;
}

function verifySessionToken_(token, configMap, nowMs) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw appError_('INVALID_TOKEN', 'Format sesi login tidak valid. Silakan login ulang.');
  }

  const payloadB64 = parts[0];
  const sigB64 = parts[1];
  const expectedSigBytes = Utilities.computeHmacSha256Signature(payloadB64, getSessionSigningSecret_());
  const expectedSigB64 = base64UrlEncodeBytes_(expectedSigBytes);

  if (!timingSafeEqual_(sigB64, expectedSigB64)) {
    throw appError_('INVALID_TOKEN', 'Tanda tangan sesi tidak valid. Silakan login ulang.');
  }

  let payload;
  try {
    const padded = payloadB64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((payloadB64.length + 3) % 4);
    const decoded = Utilities.newBlob(Utilities.base64Decode(padded)).getDataAsString('UTF-8');
    payload = JSON.parse(decoded);
  } catch (_e) {
    throw appError_('INVALID_TOKEN', 'Data sesi tidak dapat dibaca. Silakan login ulang.');
  }

  const issuedAt = Number(payload.issuedAt || 0);
  const lastSeenAt = Number(payload.lastSeenAt || 0);
  if (!issuedAt || !lastSeenAt) {
    throw appError_('INVALID_TOKEN', 'Metadata sesi tidak lengkap. Silakan login ulang.');
  }

  if (nowMs - issuedAt > SESSION_MAX_MS) {
    throw appError_('SESSION_EXPIRED_MONTHLY', 'Sesi bulanan (30 hari) telah berakhir. Silakan login ulang dengan Google.');
  }

  if (nowMs - lastSeenAt > SESSION_IDLE_MS) {
    throw appError_('SESSION_EXPIRED_IDLE', 'Sesi berakhir karena tidak aktif selama 7 hari. Silakan login ulang.');
  }

  const user = resolveAuthorizedUser_(
    {
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
    },
    configMap
  );

  return {
    user: user,
    issuedAt: issuedAt,
    lastSeenAt: lastSeenAt,
  };
}

function timingSafeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function authenticateUser_(idToken, configMap) {
  if (!idToken) {
    throw appError_('UNAUTHORIZED', 'Token Google Sign-In tidak ditemukan. Silakan login ulang.');
  }

  const tokenInfo = verifyGoogleIdToken_(idToken, configMap);
  return resolveAuthorizedUser_(tokenInfo, configMap);
}

function resolveAuthorizedUser_(tokenInfo, configMap) {
  const email = String(tokenInfo.email || '').trim().toLowerCase();

  const email1 = String(configMap.EMAIL_1 || '').trim().toLowerCase();
  const email2 = String(configMap.EMAIL_2 || '').trim().toLowerCase();
  const nama1 = String(configMap.NAMA_1 || 'Pengguna 1').trim();
  const nama2 = String(configMap.NAMA_2 || 'Pengguna 2').trim();

  if (email1 && email === email1) {
    return {
      email: tokenInfo.email,
      oleh: nama1,
      name: tokenInfo.name || nama1,
      picture: tokenInfo.picture || '',
    };
  }

  if (email2 && email === email2) {
    return {
      email: tokenInfo.email,
      oleh: nama2,
      name: tokenInfo.name || nama2,
      picture: tokenInfo.picture || '',
    };
  }

  throw appError_(
    'FORBIDDEN_EMAIL',
    'Akses ditolak: email "' + tokenInfo.email + '" tidak terdaftar di sheet Config (EMAIL_1 / EMAIL_2).'
  );
}

function verifyGoogleIdToken_(idToken, configMap) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'gtok_' + computeShortHash_(idToken);
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed && Number(parsed.exp) * 1000 > Date.now() + 5000) {
        return parsed;
      }
    } catch (_e) {
      // Abaikan cache rusak dan verifikasi ulang
    }
  }

  const url = 'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken);
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const status = res.getResponseCode();
  const text = res.getContentText();

  if (status !== 200) {
    throw appError_('INVALID_TOKEN', 'Sesi Google tidak valid atau telah kedaluwarsa. Silakan login kembali.');
  }

  let info;
  try {
    info = JSON.parse(text);
  } catch (_e) {
    throw appError_('INVALID_TOKEN', 'Gagal memparsing respons verifikasi Google.');
  }

  const expectedClientId = String(configMap.GOOGLE_CLIENT_ID || '').trim();
  if (expectedClientId && String(info.aud || '').trim() !== expectedClientId) {
    throw appError_('INVALID_TOKEN_AUD', 'Google Client ID pada token tidak cocok dengan Config.');
  }

  const emailVerified = info.email_verified === true || String(info.email_verified).toLowerCase() === 'true';
  if (!emailVerified || !info.email) {
    throw appError_('UNVERIFIED_EMAIL', 'Email akun Google belum terverifikasi.');
  }

  const expSeconds = Number(info.exp || 0);
  if (expSeconds * 1000 <= Date.now()) {
    throw appError_('TOKEN_EXPIRED', 'Sesi login Google telah berakhir. Silakan login ulang.');
  }

  const remainingSec = Math.min(600, Math.max(30, Math.floor(expSeconds - Date.now() / 1000)));
  try {
    cache.put(
      cacheKey,
      JSON.stringify({
        email: info.email,
        name: info.name || '',
        picture: info.picture || '',
        aud: info.aud,
        exp: expSeconds,
      }),
      remainingSec
    );
  } catch (_cacheErr) {
    // Non-fatal
  }

  return info;
}

/* ==========================================================================
 * READ & AGGREGATION
 * ========================================================================== */

function buildAllData_(ss, configMap, user) {
  const tz = getTz_(ss);
  const rawWallets = readWallets_(ss);
  const transactions = readTransactions_(ss, tz);
  const debts = readDebts_(ss, tz);
  const categories = readCategories_(ss);
  const cryptos = readCryptos_(ss, tz);
  const counterparties = readCounterparties_(ss, debts, transactions);

  const wallets = computeWalletsWithBalances_(rawWallets, transactions, debts);
  const summary = computeSummary_(wallets, debts, cryptos, configMap);

  return {
    user: user,
    config: sanitizePublicConfig_(configMap),
    wallets: wallets,
    transactions: transactions,
    debts: debts,
    categories: categories,
    cryptos: cryptos,
    counterparties: counterparties,
    summary: summary,
    syncedAt: formatIsoJakarta_(new Date(), tz),
  };
}

function readConfigMap_(ss) {
  const sheet = getRequiredSheet_(ss, SHEETS.CONFIG);
  const values = sheet.getDataRange().getValues();
  const map = {};
  for (let i = 1; i < values.length; i++) {
    const key = String(values[i][0] || '').trim();
    if (!key) continue;
    map[key] = values[i][1];
  }
  return map;
}

function sanitizePublicConfig_(configMap) {
  return {
    nama1: String(configMap.NAMA_1 || 'Mirza').trim(),
    nama2: String(configMap.NAMA_2 || 'Fira').trim(),
    danaDarurat: toNumber_(configMap.DANA_DARURAT),
    tahun: String(configMap.TAHUN || new Date().getFullYear()).trim(),
    clientId: String(configMap.GOOGLE_CLIENT_ID || '').trim(),
  };
}

/**
 * Sheet Dompet: Nama | Pemilik | Saldo Awal | Aktif
 */
function readWallets_(ss) {
  const sheet = getRequiredSheet_(ss, SHEETS.DOMPET);
  const values = sheet.getDataRange().getValues();
  const wallets = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const nama = String(row[0] || '').trim();
    const pemilik = String(row[1] || '').trim();
    if (!nama || !pemilik) continue;
    const aktif = isTrue_(row[3]);
    if (!aktif) continue;
    wallets.push({
      nama: nama,
      pemilik: pemilik,
      saldoAwal: toNumber_(row[2]),
      aktif: true,
    });
  }
  return wallets;
}

/**
 * Sheet Transaksi:
 * ID | Tanggal | Jenis | Oleh | Kategori | Dompet | Tujuan Pemilik | Tujuan Dompet | Nominal | Biaya Admin | Keterangan | Dicatat | Akun | Cek | Pihak
 */
function readTransactions_(ss, tz) {
  const sheet = getRequiredSheet_(ss, SHEETS.TRANSAKSI);
  const values = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const id = String(row[0] || '').trim();
    if (!id) continue;
    list.push({
      id: id,
      tanggal: formatDateStr_(row[1], tz),
      jenis: String(row[2] || '').trim(),
      oleh: String(row[3] || '').trim(),
      kategori: String(row[4] || '').trim(),
      dompet: String(row[5] || '').trim(),
      tujuanPemilik: String(row[6] || '').trim(),
      tujuanDompet: String(row[7] || '').trim(),
      nominal: toNumber_(row[8]),
      biayaAdmin: toNumber_(row[9]),
      keterangan: String(row[10] || '').trim(),
      dicatat: formatDateTimeStr_(row[11], tz),
      akun: String(row[12] || '').trim(),
      cek: String(row[13] || '').trim(),
      pihak: String(row[14] || '').trim(),
      rowIndex: i + 1,
    });
  }
  // Urutkan terbaru di atas berdasarkan Tanggal lalu Dicatat / ID
  list.sort(function (a, b) {
    if (a.tanggal !== b.tanggal) return b.tanggal.localeCompare(a.tanggal);
    if (a.dicatat !== b.dicatat) return b.dicatat.localeCompare(a.dicatat);
    return b.rowIndex - a.rowIndex;
  });
  return list;
}

/**
 * Sheet Piutang:
 * ID | Tanggal | Jenis | Nama | Nominal | Oleh | Dompet | Induk | Keterangan | Ubah Saldo | Dicatat | Akun | Terbayar | Sisa | Status
 */
function readDebts_(ss, tz) {
  const sheet = getRequiredSheet_(ss, SHEETS.PIUTANG);
  const values = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const id = String(row[0] || '').trim();
    if (!id) continue;
    list.push({
      id: id,
      tanggal: formatDateStr_(row[1], tz),
      jenis: String(row[2] || '').trim(),
      nama: String(row[3] || '').trim(),
      nominal: toNumber_(row[4]),
      oleh: String(row[5] || '').trim(),
      dompet: String(row[6] || '').trim(),
      induk: String(row[7] || '').trim(),
      keterangan: String(row[8] || '').trim(),
      ubahSaldo: String(row[9] || 'Tidak').trim(),
      dicatat: formatDateTimeStr_(row[10], tz),
      akun: String(row[11] || '').trim(),
      terbayar: toNumber_(row[12]),
      sisa: row[13] === '' || row[13] === null ? 0 : toNumber_(row[13]),
      status: String(row[14] || '').trim(),
      rowIndex: i + 1,
    });
  }
  return list;
}

/**
 * Sheet Kategori: Nama | Jenis | Kelompok
 */
function readCategories_(ss) {
  const sheet = getRequiredSheet_(ss, SHEETS.KATEGORI);
  const values = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const nama = String(row[0] || '').trim();
    if (!nama) continue;
    list.push({
      nama: nama,
      jenis: String(row[1] || '').trim(),
      kelompok: String(row[2] || '').trim(),
    });
  }
  return list;
}

/**
 * Sheet Kripto: Simbol | Nama | CoinGecko ID | Jumlah | Harga IDR | Diperbarui
 */
function readCryptos_(ss, tz) {
  const sheet = getRequiredSheet_(ss, SHEETS.KRIPTO);
  const values = sheet.getDataRange().getValues();
  const list = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const simbol = String(row[0] || '').trim();
    if (!simbol) continue;
    const jumlah = toNumber_(row[3]);
    const hargaIdr = toNumber_(row[4]);
    let updated = row[5];
    if (updated instanceof Date) {
      updated = formatIsoJakarta_(updated, tz);
    } else {
      updated = String(updated || '').trim();
    }
    list.push({
      simbol: simbol,
      nama: String(row[1] || '').trim(),
      coinGeckoId: String(row[2] || '').trim(),
      jumlah: jumlah,
      hargaIdr: hargaIdr,
      totalIdr: jumlah * hargaIdr,
      diperbarui: updated,
      rowIndex: i + 1,
    });
  }
  return list;
}

/**
 * Sheet Pihak: Nama | Saldo Awal | Catatan
 * Digabungkan dengan nama pihak dari riwayat Piutang & Transaksi untuk autocomplete.
 */
function readCounterparties_(ss, debts, transactions) {
  const sheet = ss.getSheetByName(SHEETS.PIHAK);
  const map = {};

  if (sheet) {
    const values = sheet.getDataRange().getValues();
    for (let i = 1; i < values.length; i++) {
      const nama = String(values[i][0] || '').trim();
      if (!nama) continue;
      map[nama.toLowerCase()] = {
        nama: nama,
        saldoAwal: toNumber_(values[i][1]),
        catatan: String(values[i][2] || '').trim(),
        fromSheet: true,
      };
    }
  }

  for (let i = 0; i < debts.length; i++) {
    const nama = String(debts[i].nama || '').trim();
    if (!nama) continue;
    const key = nama.toLowerCase();
    if (!map[key]) {
      map[key] = { nama: nama, saldoAwal: 0, catatan: '', fromSheet: false };
    }
  }

  for (let i = 0; i < transactions.length; i++) {
    const nama = String(transactions[i].pihak || '').trim();
    if (!nama) continue;
    const key = nama.toLowerCase();
    if (!map[key]) {
      map[key] = { nama: nama, saldoAwal: 0, catatan: '', fromSheet: false };
    }
  }

  return Object.keys(map)
    .map(function (k) { return map[k]; })
    .sort(function (a, b) { return a.nama.localeCompare(b.nama); });
}

/* ==========================================================================
 * BALANCE & SUMMARY CALCULATIONS
 * ========================================================================== */

/**
 * Saldo Terkini = Saldo Awal
 *   + Total Transaksi Masuk (Dompet & Oleh cocok)
 *   - Total Transaksi Keluar (Dompet & Oleh cocok)
 *   - Total Biaya Admin (Dompet & Oleh cocok)
 *   - Total Transfer Keluar (Dompet & Oleh cocok)
 *   + Total Transfer Masuk (Tujuan Dompet & Tujuan Pemilik cocok)
 *   + Dampak Piutang/Pembayaran yang kolom "Ubah Saldo" == "Ya"
 */
function computeWalletsWithBalances_(rawWallets, transactions, debts) {
  const walletMap = {};
  const result = rawWallets.map(function (w) {
    const obj = {
      nama: w.nama,
      pemilik: w.pemilik,
      saldoAwal: w.saldoAwal,
      saldoTerkini: w.saldoAwal,
      aktif: true,
    };
    walletMap[walletKey_(w.pemilik, w.nama)] = obj;
    return obj;
  });

  for (let i = 0; i < transactions.length; i++) {
    const t = transactions[i];
    const sourceKey = walletKey_(t.oleh, t.dompet);
    const sourceWallet = walletMap[sourceKey];

    if (t.jenis === 'Masuk') {
      if (sourceWallet) sourceWallet.saldoTerkini += t.nominal;
    } else if (t.jenis === 'Keluar') {
      if (sourceWallet) sourceWallet.saldoTerkini -= t.nominal;
    } else if (t.jenis === 'Transfer') {
      if (sourceWallet) sourceWallet.saldoTerkini -= t.nominal;
      const targetKey = walletKey_(t.tujuanPemilik, t.tujuanDompet);
      const targetWallet = walletMap[targetKey];
      if (targetWallet) targetWallet.saldoTerkini += t.nominal;
    }

    if (t.biayaAdmin > 0 && sourceWallet) {
      sourceWallet.saldoTerkini -= t.biayaAdmin;
    }
  }

  // Petakan baris induk Piutang/Hutang untuk menentukan arah dampak Pembayaran
  const debtParentMap = {};
  for (let i = 0; i < debts.length; i++) {
    const d = debts[i];
    if (d.jenis === 'Piutang' || d.jenis === 'Hutang') {
      debtParentMap[d.id] = d;
    }
  }

  for (let i = 0; i < debts.length; i++) {
    const d = debts[i];
    if (String(d.ubahSaldo || '').trim().toLowerCase() !== 'ya') continue;
    if (!d.dompet || !d.oleh) continue;

    const w = walletMap[walletKey_(d.oleh, d.dompet)];
    if (!w) continue;

    if (d.jenis === 'Piutang') {
      // Piutang baru mengurangi saldo Dompet (uang dipinjamkan keluar)
      w.saldoTerkini -= d.nominal;
    } else if (d.jenis === 'Hutang') {
      // Hutang baru menambah saldo Dompet (uang pinjaman masuk)
      w.saldoTerkini += d.nominal;
    } else if (d.jenis === 'Pembayaran') {
      const parent = debtParentMap[d.induk];
      if (!parent) continue;
      if (parent.jenis === 'Piutang') {
        // Pembayaran Piutang menambah saldo Dompet
        w.saldoTerkini += d.nominal;
      } else if (parent.jenis === 'Hutang') {
        // Pembayaran Hutang mengurangi saldo Dompet
        w.saldoTerkini -= d.nominal;
      }
    }
  }

  return result;
}

function computeSummary_(wallets, debts, cryptos, configMap) {
  let totalSaldoLikuid = 0;
  for (let i = 0; i < wallets.length; i++) {
    totalSaldoLikuid += wallets[i].saldoTerkini;
  }

  const danaDarurat = toNumber_(configMap.DANA_DARURAT);
  const saldoBebasPakai = totalSaldoLikuid - danaDarurat;

  let totalPiutangBelumLunas = 0;
  let totalHutangBelumLunas = 0;
  for (let i = 0; i < debts.length; i++) {
    const d = debts[i];
    if (d.status !== 'Belum lunas') continue;
    if (d.jenis === 'Piutang') {
      totalPiutangBelumLunas += Math.max(0, d.sisa);
    } else if (d.jenis === 'Hutang') {
      totalHutangBelumLunas += Math.max(0, d.sisa);
    }
  }

  let totalKriptoIdr = 0;
  for (let i = 0; i < cryptos.length; i++) {
    totalKriptoIdr += cryptos[i].totalIdr;
  }

  return {
    totalSaldoLikuid: totalSaldoLikuid,
    danaDarurat: danaDarurat,
    saldoBebasPakai: saldoBebasPakai,
    totalPiutangBelumLunas: totalPiutangBelumLunas,
    totalHutangBelumLunas: totalHutangBelumLunas,
    totalKriptoIdr: totalKriptoIdr,
  };
}

/* ==========================================================================
 * WRITE HANDLERS & BATCH SYNC
 * ========================================================================== */

function resolveClientId_(providedId, expectedPrefix, now, tz) {
  const clean = String(providedId || '').trim();
  if (clean && clean.indexOf(expectedPrefix) === 0 && clean.length >= 10 && clean.length <= 32) {
    return clean;
  }
  return generateId_(expectedPrefix, now, tz);
}

function resolveClientDicatat_(providedDicatat, now, tz) {
  const clean = String(providedDicatat || '').trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(clean)) {
    return clean;
  }
  return formatDateTimeStr_(now, tz);
}

function getColumnAIdSet_(sheet) {
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow < 2) return map;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    const id = String(ids[i][0] || '').trim();
    if (id) map[id] = i + 2;
  }
  return map;
}

function buildTransactionRow_(ss, user, payload) {
  const tz = getTz_(ss);
  const jenis = String(payload.jenis || '').trim();
  if (['Masuk', 'Keluar', 'Transfer'].indexOf(jenis) === -1) {
    throw appError_('VALIDATION', 'Jenis transaksi harus Masuk, Keluar, atau Transfer.');
  }

  const tanggal = normalizeInputDate_(payload.tanggal, tz);
  const oleh = String(payload.oleh || user.oleh || '').trim();
  const dompet = String(payload.dompet || '').trim();
  const nominal = toNumber_(payload.nominal);
  const biayaAdmin = Math.max(0, toNumber_(payload.biayaAdmin));
  const keterangan = String(payload.keterangan || '').trim();
  const pihak = String(payload.pihak || '').trim();

  if (!oleh) throw appError_('VALIDATION', 'Pemilik (Oleh) wajib diisi.');
  if (!dompet) throw appError_('VALIDATION', 'Dompet wajib dipilih.');
  if (!(nominal > 0)) throw appError_('VALIDATION', 'Nominal harus lebih dari 0.');

  let kategori = String(payload.kategori || '').trim();
  let tujuanPemilik = String(payload.tujuanPemilik || '').trim();
  let tujuanDompet = String(payload.tujuanDompet || '').trim();

  if (jenis === 'Transfer') {
    kategori = '';
    if (!tujuanPemilik || !tujuanDompet) {
      throw appError_('VALIDATION', 'Tujuan Pemilik dan Tujuan Dompet wajib diisi untuk Transfer.');
    }
    if (walletKey_(oleh, dompet) === walletKey_(tujuanPemilik, tujuanDompet)) {
      throw appError_('VALIDATION', 'Dompet asal dan dompet tujuan tidak boleh sama.');
    }
  } else {
    tujuanPemilik = '';
    tujuanDompet = '';
    if (!kategori) {
      throw appError_('VALIDATION', 'Kategori wajib dipilih.');
    }
  }

  const now = new Date();
  const id = resolveClientId_(payload.id, 'T', now, tz);
  const dicatat = resolveClientDicatat_(payload.dicatat, now, tz);
  const akun = user.email;
  const cek = '';

  return {
    id: id,
    jenis: jenis,
    row: [
      id,
      tanggal,
      jenis,
      oleh,
      kategori,
      dompet,
      tujuanPemilik,
      tujuanDompet,
      nominal,
      biayaAdmin,
      keterangan,
      dicatat,
      akun,
      cek,
      pihak,
    ],
  };
}

function handleAddTransaction_(ss, configMap, user, payload) {
  const built = buildTransactionRow_(ss, user, payload);
  const sheet = getRequiredSheet_(ss, SHEETS.TRANSAKSI);
  const existing = getColumnAIdSet_(sheet);

  if (!existing[built.id]) {
    sheet.appendRow(built.row);
    SpreadsheetApp.flush();
  }

  const data = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: 'Transaksi ' + built.jenis + ' berhasil dicatat.',
    createdId: built.id,
    ...data,
  };
}

function applyDeleteTransaction_(ss, payload, throwIfMissing) {
  const targetId = String(payload.id || '').trim();
  if (!targetId) throw appError_('VALIDATION', 'ID transaksi tidak valid.');

  const sheet = getRequiredSheet_(ss, SHEETS.TRANSAKSI);
  const values = sheet.getDataRange().getValues();
  let rowToDelete = -1;
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0] || '').trim() === targetId) {
      rowToDelete = i + 1;
      break;
    }
  }
  if (rowToDelete === -1) {
    if (throwIfMissing) {
      throw appError_('NOT_FOUND', 'Transaksi dengan ID ' + targetId + ' tidak ditemukan.');
    }
    return false;
  }

  sheet.deleteRow(rowToDelete);
  return true;
}

function handleDeleteTransaction_(ss, configMap, user, payload) {
  applyDeleteTransaction_(ss, payload, true);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: 'Transaksi ' + String(payload.id || '').trim() + ' berhasil dihapus.',
    ...data,
  };
}

function applyAddDebt_(ss, user, payload, existingDebtIds) {
  const tz = getTz_(ss);
  const jenis = String(payload.jenis || '').trim();
  if (jenis !== 'Piutang' && jenis !== 'Hutang') {
    throw appError_('VALIDATION', 'Jenis harus Piutang atau Hutang.');
  }

  const tanggal = normalizeInputDate_(payload.tanggal, tz);
  const nama = String(payload.nama || '').trim();
  const nominal = toNumber_(payload.nominal);
  const oleh = String(payload.oleh || user.oleh || '').trim();
  const ubahSaldo = String(payload.ubahSaldo || 'Ya').trim() === 'Tidak' ? 'Tidak' : 'Ya';
  const dompet = String(payload.dompet || '').trim();
  const keterangan = String(payload.keterangan || '').trim();

  if (!nama) throw appError_('VALIDATION', 'Nama pihak wajib diisi.');
  if (!(nominal > 0)) throw appError_('VALIDATION', 'Nominal harus lebih dari 0.');
  if (ubahSaldo === 'Ya' && !dompet) {
    throw appError_('VALIDATION', 'Dompet wajib dipilih jika Ubah Saldo = Ya.');
  }

  const now = new Date();
  const id = resolveClientId_(payload.id, 'U', now, tz);
  const dicatat = resolveClientDicatat_(payload.dicatat, now, tz);
  const akun = user.email;
  const terbayar = 0;
  const sisa = nominal;
  const status = 'Belum lunas';

  const sheet = getRequiredSheet_(ss, SHEETS.PIUTANG);
  const existing = existingDebtIds || getColumnAIdSet_(sheet);

  if (!existing[id]) {
    sheet.appendRow([
      id,
      tanggal,
      jenis,
      nama,
      nominal,
      oleh,
      dompet,
      '',
      keterangan,
      ubahSaldo,
      dicatat,
      akun,
      terbayar,
      sisa,
      status,
    ]);
    existing[id] = sheet.getLastRow();
  }

  if (payload.savePihak === true) {
    ensureCounterpartyExists_(ss, nama);
  }

  return { id: id, jenis: jenis, nama: nama };
}

function handleAddDebt_(ss, configMap, user, payload) {
  const res = applyAddDebt_(ss, user, payload, null);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: res.jenis + ' baru untuk ' + res.nama + ' berhasil dicatat.',
    createdId: res.id,
    ...data,
  };
}

function applyAddDebtPayment_(ss, user, payload, existingDebtIds) {
  const tz = getTz_(ss);
  const induk = String(payload.induk || '').trim();
  const tanggal = normalizeInputDate_(payload.tanggal, tz);
  const nominal = toNumber_(payload.nominal);
  const oleh = String(payload.oleh || user.oleh || '').trim();
  const ubahSaldo = String(payload.ubahSaldo || 'Ya').trim() === 'Tidak' ? 'Tidak' : 'Ya';
  const dompet = String(payload.dompet || '').trim();
  const keterangan = String(payload.keterangan || '').trim();

  if (!induk) throw appError_('VALIDATION', 'ID Induk Piutang/Hutang wajib diisi.');
  if (!(nominal > 0)) throw appError_('VALIDATION', 'Nominal pembayaran harus lebih dari 0.');
  if (ubahSaldo === 'Ya' && !dompet) {
    throw appError_('VALIDATION', 'Dompet wajib dipilih jika Ubah Saldo = Ya.');
  }

  const sheet = getRequiredSheet_(ss, SHEETS.PIUTANG);
  const existing = existingDebtIds || getColumnAIdSet_(sheet);
  const values = sheet.getDataRange().getValues();
  let parentRow = null;
  let parentRowIndex = -1;

  for (let i = 1; i < values.length; i++) {
    const rowId = String(values[i][0] || '').trim();
    const rowJenis = String(values[i][2] || '').trim();
    if (rowId === induk && (rowJenis === 'Piutang' || rowJenis === 'Hutang')) {
      parentRow = values[i];
      parentRowIndex = i + 1;
      break;
    }
  }

  if (!parentRow) {
    throw appError_('NOT_FOUND', 'Data induk dengan ID "' + induk + '" tidak ditemukan.');
  }

  const nama = String(parentRow[3] || '').trim();
  const now = new Date();
  const id = resolveClientId_(payload.id, 'B', now, tz);
  const dicatat = resolveClientDicatat_(payload.dicatat, now, tz);
  const akun = user.email;

  if (!existing[id]) {
    sheet.appendRow([
      id,
      tanggal,
      'Pembayaran',
      nama,
      nominal,
      oleh,
      dompet,
      induk,
      keterangan,
      ubahSaldo,
      dicatat,
      akun,
      '',
      '',
      '',
    ]);
    existing[id] = sheet.getLastRow();
  }

  // Hitung ulang Terbayar, Sisa, dan Status pada baris induk
  const updatedValues = sheet.getDataRange().getValues();
  let totalTerbayar = 0;
  for (let i = 1; i < updatedValues.length; i++) {
    const rJenis = String(updatedValues[i][2] || '').trim();
    const rInduk = String(updatedValues[i][7] || '').trim();
    if (rJenis === 'Pembayaran' && rInduk === induk) {
      totalTerbayar += toNumber_(updatedValues[i][4]);
    }
  }

  const parentNominal = toNumber_(parentRow[4]);
  const sisa = parentNominal - totalTerbayar;
  const status = sisa <= 0 ? 'Lunas' : 'Belum lunas';

  sheet.getRange(parentRowIndex, 13, 1, 3).setValues([[totalTerbayar, sisa, status]]);

  return { id: id, nama: nama, status: status };
}

function handleAddDebtPayment_(ss, configMap, user, payload) {
  const res = applyAddDebtPayment_(ss, user, payload, null);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: 'Pembayaran untuk ' + res.nama + ' berhasil dicatat (' + res.status + ').',
    createdId: res.id,
    ...data,
  };
}

/**
 * Memproses antrean update batch dari frontend sekaligus (hemat waktu & idempoten).
 */
function handleBatchSync_(ss, configMap, user, payload) {
  const ops = Array.isArray(payload.operations) ? payload.operations : [];
  if (ops.length === 0) {
    return {
      ok: true,
      message: 'Tidak ada antrean yang perlu disinkronkan.',
      appliedCount: 0,
      ...buildAllData_(ss, configMap, user),
    };
  }

  const txSheet = getRequiredSheet_(ss, SHEETS.TRANSAKSI);
  const debtSheet = getRequiredSheet_(ss, SHEETS.PIUTANG);
  const existingTxIds = getColumnAIdSet_(txSheet);
  const existingDebtIds = getColumnAIdSet_(debtSheet);

  let pendingTxRows = [];
  let appliedCount = 0;

  function flushTxRows() {
    if (pendingTxRows.length === 0) return;
    const startRow = txSheet.getLastRow() + 1;
    txSheet.getRange(startRow, 1, pendingTxRows.length, 15).setValues(pendingTxRows);
    pendingTxRows = [];
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] || {};
    const type = String(op.type || '').trim();
    const data = op.data || {};

    if (type === 'addTransaction') {
      const built = buildTransactionRow_(ss, user, data);
      if (!existingTxIds[built.id]) {
        pendingTxRows.push(built.row);
        existingTxIds[built.id] = true;
        appliedCount++;
      }
    } else if (type === 'deleteTransaction') {
      flushTxRows();
      const targetId = String(data.id || '').trim();
      if (applyDeleteTransaction_(ss, data, false)) {
        delete existingTxIds[targetId];
        appliedCount++;
      }
    } else if (type === 'addDebt') {
      flushTxRows();
      const res = applyAddDebt_(ss, user, data, existingDebtIds);
      appliedCount++;
    } else if (type === 'addDebtPayment') {
      flushTxRows();
      applyAddDebtPayment_(ss, user, data, existingDebtIds);
      appliedCount++;
    }
  }

  flushTxRows();
  SpreadsheetApp.flush();

  const allData = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: appliedCount + ' perubahan berhasil disinkronkan ke Google Sheets.',
    appliedCount: appliedCount,
    ...allData,
  };
}

function handleRefreshCrypto_(ss, configMap, user) {
  const tz = getTz_(ss);
  const sheet = getRequiredSheet_(ss, SHEETS.KRIPTO);
  const values = sheet.getDataRange().getValues();

  const ids = [];
  for (let i = 1; i < values.length; i++) {
    const cgId = String(values[i][2] || '').trim().toLowerCase();
    if (cgId && ids.indexOf(cgId) === -1) {
      ids.push(cgId);
    }
  }

  if (ids.length === 0) {
    throw appError_('VALIDATION', 'Tidak ada CoinGecko ID yang terdaftar di sheet Kripto.');
  }

  const url =
    'https://api.coingecko.com/api/v3/simple/price?ids=' +
    encodeURIComponent(ids.join(',')) +
    '&vs_currencies=idr';

  const res = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    headers: { Accept: 'application/json' },
  });
  const code = res.getResponseCode();
  if (code !== 200) {
    throw appError_(
      'COINGECKO_ERROR',
      'Gagal mengambil harga CoinGecko (HTTP ' + code + '). Coba beberapa saat lagi.'
    );
  }

  let prices;
  try {
    prices = JSON.parse(res.getContentText());
  } catch (_e) {
    throw appError_('COINGECKO_ERROR', 'Respons CoinGecko tidak valid.');
  }

  const nowIso = formatIsoJakarta_(new Date(), tz);
  let updatedCount = 0;

  for (let i = 1; i < values.length; i++) {
    const cgId = String(values[i][2] || '').trim().toLowerCase();
    if (!cgId || !prices[cgId] || typeof prices[cgId].idr !== 'number') continue;
    const priceIdr = prices[cgId].idr;
    // Kolom 5 = Harga IDR, Kolom 6 = Diperbarui
    sheet.getRange(i + 1, 5, 1, 2).setValues([[priceIdr, nowIso]]);
    updatedCount++;
  }

  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return {
    ok: true,
    message: 'Harga ' + updatedCount + ' aset kripto berhasil diperbarui dari CoinGecko.',
    ...data,
  };
}

function getConfiguredGeminiKey_(configMap) {
  const propKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (propKey && String(propKey).trim() !== '') {
    return String(propKey).trim();
  }
  if (configMap && configMap.GEMINI_API_KEY && String(configMap.GEMINI_API_KEY).trim() !== '') {
    return String(configMap.GEMINI_API_KEY).trim();
  }
  return '';
}

/**
 * Memindai screenshot nota / transaksi bank / e-wallet menggunakan Gemini Vision API.
 */
function handleScanReceipt_(ss, configMap, user, payload) {
  const apiKey = getConfiguredGeminiKey_(configMap);
  if (!apiKey) {
    throw appError_(
      'MISSING_GEMINI_KEY',
      'GEMINI_API_KEY belum diatur. Tambahkan kunci gratis dari Google AI Studio di sheet Config (Kunci: GEMINI_API_KEY) atau Script Properties Apps Script.'
    );
  }

  let base64Data = String(payload.imageBase64 || '').trim();
  if (!base64Data) {
    throw appError_('VALIDATION', 'Gambar screenshot nota tidak ditemukan.');
  }
  const dataPrefixIdx = base64Data.indexOf(',');
  if (dataPrefixIdx !== -1) {
    base64Data = base64Data.slice(dataPrefixIdx + 1);
  }

  const mimeType = String(payload.mimeType || 'image/jpeg').trim();
  const tz = getTz_(ss);
  const todayStr = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');

  const wallets = readWallets_(ss);
  const categories = readCategories_(ss);
  const walletNames = [];
  for (let i = 0; i < wallets.length; i++) {
    if (walletNames.indexOf(wallets[i].nama) === -1) {
      walletNames.push(wallets[i].nama);
    }
  }
  const keluarCats = categories
    .filter(function (c) { return c.jenis === 'Keluar'; })
    .map(function (c) { return c.nama; });
  const masukCats = categories
    .filter(function (c) { return c.jenis === 'Masuk'; })
    .map(function (c) { return c.nama; });

  const prompt = [
    'Anda adalah asisten pencatatan keuangan keluarga Indonesia.',
    'Analisis gambar screenshot transaksi bank/e-wallet/QRIS atau foto struk belanja ini.',
    'Tanggal hari ini (fallback jika tidak ada tanggal di gambar): ' + todayStr + '.',
    'Pengguna yang sedang login: ' + user.oleh + ' (opsi pemilik: ' + String(configMap.NAMA_1 || 'Mirza') + ', ' + String(configMap.NAMA_2 || 'Fira') + ').',
    'Daftar nama Dompet aktif yang tersedia: ' + walletNames.join(', ') + '.',
    'Petunjuk pencocokan dompet dari tampilan/logo/teks:',
    '- Livin by Mandiri / Bank Mandiri / warna biru-kuning Mandiri -> "Livin"',
    '- SeaBank / Shopee SeaBank / warna oranye SeaBank -> "Sea Bank"',
    '- Bank Jago / Kantong Jago / warna kuning-ungu Jago -> "Bank Jago"',
    '- ShopeePay / warna oranye Shopee -> "Shopee Pay"',
    '- DANA / warna biru DANA -> "Dana"',
    '- OrderKuota -> "Order Kuota"',
    '- Struk kasir kertas / pembayaran tunai -> "Cash"',
    'Daftar Kategori Keluar: ' + keluarCats.join(', ') + '.',
    'Daftar Kategori Masuk: ' + masukCats.join(', ') + '.',
    'Aturan ekstraksi:',
    '1. "jenis": "Keluar" (pembelian, bayar QRIS, tagihan, top up keluar), "Masuk" (terima dana/refund), atau "Transfer" (kirim ke rekening sendiri).',
    '2. "tanggal": format YYYY-MM-DD. Jika tahun tidak terlihat, gunakan tahun ' + todayStr.slice(0, 4) + '. Jika tanggal tidak terlihat sama sekali, pakai ' + todayStr + '.',
    '3. "nominal": angka bulat Rupiah (tanpa titik/koma/Rp). Jika biaya admin dipisah di struk, pisahkan ke "biayaAdmin".',
    '4. "biayaAdmin": angka bulat biaya admin jika ada di struk, selain itu 0.',
    '5. "dompet": pilih tepat satu nama dari daftar Dompet aktif di atas, atau "" jika tidak bisa dikenali.',
    '6. "kategoriSaran": pilih tepat satu kategori yang paling sesuai dari daftar Kategori di atas (kosong "" jika Transfer).',
    '7. "keterangan": ringkasan singkat nama merchant/toko/keperluan (maksimal 60 karakter).',
    '8. "pihak": nama toko/merchant/penerima jika relevan, atau "".',
    'Balas HANYA JSON valid sesuai schema.'
  ].join('\n');

  const geminiUrl =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(GEMINI_SCAN_MODEL) +
    ':generateContent';

  const reqBody = {
    contents: [
      {
        parts: [
          {
            inlineData: {
              mimeType: mimeType,
              data: base64Data,
            },
          },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: {
        type: 'object',
        properties: {
          jenis: { type: 'string', enum: ['Keluar', 'Masuk', 'Transfer'] },
          tanggal: { type: 'string' },
          nominal: { type: 'integer' },
          biayaAdmin: { type: 'integer' },
          dompet: { type: 'string' },
          kategoriSaran: { type: 'string' },
          keterangan: { type: 'string' },
          pihak: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['jenis', 'tanggal', 'nominal', 'biayaAdmin', 'dompet', 'kategoriSaran', 'keterangan'],
      },
    },
  };

  const res = UrlFetchApp.fetch(geminiUrl, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify(reqBody),
    muteHttpExceptions: true,
  });

  const statusCode = res.getResponseCode();
  const respText = res.getContentText();
  if (statusCode !== 200) {
    let errMsg = 'Gagal memindai nota via Gemini (HTTP ' + statusCode + ').';
    try {
      const errJson = JSON.parse(respText);
      if (errJson && errJson.error && errJson.error.message) {
        errMsg = 'Gemini API error: ' + errJson.error.message;
      }
    } catch (_e) {}
    throw appError_('GEMINI_ERROR', errMsg);
  }

  let parsedResp;
  try {
    parsedResp = JSON.parse(respText);
  } catch (_e) {
    throw appError_('GEMINI_ERROR', 'Respons Gemini API tidak valid.');
  }

  const rawCandidateText =
    parsedResp &&
    parsedResp.candidates &&
    parsedResp.candidates[0] &&
    parsedResp.candidates[0].content &&
    parsedResp.candidates[0].content.parts &&
    parsedResp.candidates[0].content.parts[0] &&
    parsedResp.candidates[0].content.parts[0].text;

  if (!rawCandidateText) {
    throw appError_('GEMINI_ERROR', 'Gemini tidak mengembalikan hasil pembacaan gambar.');
  }

  let scan;
  try {
    const cleaned = String(rawCandidateText)
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    scan = JSON.parse(cleaned);
  } catch (_e) {
    throw appError_('GEMINI_ERROR', 'Gagal memparsing hasil JSON pemindaian nota.');
  }

  const jenis = ['Keluar', 'Masuk', 'Transfer'].indexOf(scan.jenis) !== -1 ? scan.jenis : 'Keluar';
  const validCats = jenis === 'Masuk' ? masukCats : jenis === 'Keluar' ? keluarCats : [];

  return {
    ok: true,
    scan: {
      jenis: jenis,
      tanggal: /^\d{4}-\d{2}-\d{2}$/.test(String(scan.tanggal || '')) ? String(scan.tanggal) : todayStr,
      nominal: Math.max(0, Math.round(toNumber_(scan.nominal))),
      biayaAdmin: Math.max(0, Math.round(toNumber_(scan.biayaAdmin))),
      dompet: matchExactIgnoreCase_(scan.dompet, walletNames),
      kategoriSaran: matchExactIgnoreCase_(scan.kategoriSaran, validCats),
      keterangan: String(scan.keterangan || '').trim().slice(0, 120),
      pihak: String(scan.pihak || '').trim().slice(0, 60),
      confidence: scan.confidence || 'medium',
    },
  };
}

function matchExactIgnoreCase_(val, candidates) {
  const target = String(val || '').trim().toLowerCase();
  if (!target) return '';
  for (let i = 0; i < candidates.length; i++) {
    if (String(candidates[i]).trim().toLowerCase() === target) {
      return candidates[i];
    }
  }
  return '';
}

function ensureCounterpartyExists_(ss, nama) {
  const sheet = ss.getSheetByName(SHEETS.PIHAK);
  if (!sheet) return;
  const values = sheet.getDataRange().getValues();
  const target = nama.trim().toLowerCase();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0] || '').trim().toLowerCase() === target) {
      return;
    }
  }
  sheet.appendRow([nama.trim(), 0, 'Ditambahkan dari Keuangan Apps']);
}

/* ==========================================================================
 * UTILITIES
 * ========================================================================== */

function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function getRequiredSheet_(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) {
    throw appError_('MISSING_SHEET', 'Sheet "' + name + '" tidak ditemukan di Google Spreadsheet.');
  }
  return sheet;
}

function getTz_(ss) {
  try {
    return ss.getSpreadsheetTimeZone() || APP_TIMEZONE;
  } catch (_e) {
    return APP_TIMEZONE;
  }
}

function walletKey_(pemilik, dompet) {
  return String(pemilik || '').trim().toLowerCase() + '||' + String(dompet || '').trim().toLowerCase();
}

function generateId_(prefix, dateObj, tz) {
  const stamp = Utilities.formatDate(dateObj || new Date(), tz || APP_TIMEZONE, 'yyMMddHHmmss');
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz';
  const c1 = chars.charAt(Math.floor(Math.random() * chars.length));
  const c2 = chars.charAt(Math.floor(Math.random() * chars.length));
  return prefix + stamp + c1 + c2;
}

function normalizeInputDate_(val, tz) {
  if (!val) return Utilities.formatDate(new Date(), tz || APP_TIMEZONE, 'yyyy-MM-dd');
  if (val instanceof Date) return Utilities.formatDate(val, tz || APP_TIMEZONE, 'yyyy-MM-dd');
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, tz || APP_TIMEZONE, 'yyyy-MM-dd');
  }
  throw appError_('VALIDATION', 'Format tanggal harus YYYY-MM-DD.');
}

function formatDateStr_(val, tz) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, tz || APP_TIMEZONE, 'yyyy-MM-dd');
  }
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  return str;
}

function formatDateTimeStr_(val, tz) {
  if (!val) return '';
  if (val instanceof Date) {
    return Utilities.formatDate(val, tz || APP_TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  }
  return String(val).trim();
}

function formatIsoJakarta_(val, tz) {
  const dateObj = val instanceof Date ? val : new Date();
  return Utilities.formatDate(dateObj, tz || APP_TIMEZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

function toNumber_(val) {
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  if (val === null || val === undefined || val === '') return 0;
  const cleaned = String(val).replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return isNaN(n) ? 0 : n;
}

function isTrue_(val) {
  if (val === true) return true;
  return String(val || '').trim().toLowerCase() === 'true';
}

function computeShortHash_(text) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text));
  return Utilities.base64EncodeWebSafe(digest).slice(0, 32);
}

function appError_(code, message) {
  const err = new Error(message);
  err.appCode = code;
  return err;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function jsonError_(err) {
  const code = (err && err.appCode) || 'INTERNAL_ERROR';
  const message = (err && err.message) || String(err);
  return jsonResponse_({
    ok: false,
    code: code,
    error: message,
  });
}
