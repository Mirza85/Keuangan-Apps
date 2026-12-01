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

const DEFAULT_API_SECRET = 'ganti-dengan-secret-key-anda';
const APP_TIMEZONE = 'Asia/Jakarta';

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

    const user = authenticateUser_(idToken, configMap);

    switch (action) {
      case 'verifyAuth':
        return jsonResponse_({
          ok: true,
          user: user,
          config: sanitizePublicConfig_(configMap),
        });

      case 'getAllData':
        return jsonResponse_({
          ok: true,
          ...buildAllData_(ss, configMap, user),
        });

      case 'addTransaction':
        return withScriptLock_(function () {
          return handleAddTransaction_(ss, configMap, user, payload);
        });

      case 'deleteTransaction':
        return withScriptLock_(function () {
          return handleDeleteTransaction_(ss, configMap, user, payload);
        });

      case 'addDebt':
        return withScriptLock_(function () {
          return handleAddDebt_(ss, configMap, user, payload);
        });

      case 'addDebtPayment':
        return withScriptLock_(function () {
          return handleAddDebtPayment_(ss, configMap, user, payload);
        });

      case 'refreshCrypto':
        return withScriptLock_(function () {
          return handleRefreshCrypto_(ss, configMap, user);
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

function authenticateUser_(idToken, configMap) {
  if (!idToken) {
    throw appError_('UNAUTHORIZED', 'Token Google Sign-In tidak ditemukan. Silakan login ulang.');
  }

  const tokenInfo = verifyGoogleIdToken_(idToken, configMap);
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
 * WRITE HANDLERS
 * ========================================================================== */

function handleAddTransaction_(ss, configMap, user, payload) {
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
  const id = generateId_('T', now, tz);
  const dicatat = formatDateTimeStr_(now, tz);
  const akun = user.email;
  const cek = '';

  const sheet = getRequiredSheet_(ss, SHEETS.TRANSAKSI);
  // Urutan kolom persis:
  // ID | Tanggal | Jenis | Oleh | Kategori | Dompet | Tujuan Pemilik | Tujuan Dompet | Nominal | Biaya Admin | Keterangan | Dicatat | Akun | Cek | Pihak
  sheet.appendRow([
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
  ]);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return jsonResponse_({
    ok: true,
    message: 'Transaksi ' + jenis + ' berhasil dicatat.',
    createdId: id,
    ...data,
  });
}

function handleDeleteTransaction_(ss, configMap, user, payload) {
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
    throw appError_('NOT_FOUND', 'Transaksi dengan ID ' + targetId + ' tidak ditemukan.');
  }

  sheet.deleteRow(rowToDelete);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return jsonResponse_({
    ok: true,
    message: 'Transaksi ' + targetId + ' berhasil dihapus.',
    ...data,
  });
}

function handleAddDebt_(ss, configMap, user, payload) {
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
  const dompet = ubahSaldo === 'Ya' ? String(payload.dompet || '').trim() : String(payload.dompet || '').trim();
  const keterangan = String(payload.keterangan || '').trim();

  if (!nama) throw appError_('VALIDATION', 'Nama pihak wajib diisi.');
  if (!(nominal > 0)) throw appError_('VALIDATION', 'Nominal harus lebih dari 0.');
  if (ubahSaldo === 'Ya' && !dompet) {
    throw appError_('VALIDATION', 'Dompet wajib dipilih jika Ubah Saldo = Ya.');
  }

  const now = new Date();
  const id = generateId_('U', now, tz);
  const dicatat = formatDateTimeStr_(now, tz);
  const akun = user.email;
  const terbayar = 0;
  const sisa = nominal;
  const status = 'Belum lunas';

  const sheet = getRequiredSheet_(ss, SHEETS.PIUTANG);
  // Urutan kolom persis:
  // ID | Tanggal | Jenis | Nama | Nominal | Oleh | Dompet | Induk | Keterangan | Ubah Saldo | Dicatat | Akun | Terbayar | Sisa | Status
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

  if (payload.savePihak === true) {
    ensureCounterpartyExists_(ss, nama);
  }

  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return jsonResponse_({
    ok: true,
    message: jenis + ' baru untuk ' + nama + ' berhasil dicatat.',
    createdId: id,
    ...data,
  });
}

function handleAddDebtPayment_(ss, configMap, user, payload) {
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
  const id = generateId_('B', now, tz);
  const dicatat = formatDateTimeStr_(now, tz);
  const akun = user.email;

  // Append pembayaran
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

  // Kolom 13 = Terbayar, 14 = Sisa, 15 = Status
  sheet.getRange(parentRowIndex, 13, 1, 3).setValues([[totalTerbayar, sisa, status]]);
  SpreadsheetApp.flush();

  const data = buildAllData_(ss, configMap, user);
  return jsonResponse_({
    ok: true,
    message: 'Pembayaran untuk ' + nama + ' berhasil dicatat (' + status + ').',
    createdId: id,
    ...data,
  });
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
  return jsonResponse_({
    ok: true,
    message: 'Harga ' + updatedCount + ' aset kripto berhasil diperbarui dari CoinGecko.',
    ...data,
  });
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
