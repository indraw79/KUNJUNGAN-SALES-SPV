// Arsip kunjungan lama per bulan.
//
// Latar belakang (2026-11-30): seluruh kunjungan disimpan di satu hash Redis (sft-visits-hash-v1)
// dan aplikasi mengunduh SEMUANYA tiap kali dibuka. Data Malang mencapai >10 MB sehingga Upstash
// menolak (batas 10 MB per respons) dan aplikasi mati untuk semua sales. Solusi permanen:
//   - Hash utama hanya berisi kunjungan BULAN INI + BULAN LALU (dan kunjungan yang masih aktif).
//   - Bulan-bulan sebelumnya dipindah ke hash arsip per bulan: sft-visits-archive-v1:YYYY-MM.
//   - Daftar bulan yang sudah diarsip: set sft-visits-archive-months-v1.
//   - Ringkasan per toko dari data arsip (jumlah kunjungan/order/bayar): hash sft-visits-archive-stats-v1,
//     supaya info "N kunjungan" di Kelola Toko tetap lengkap tanpa mengunduh arsip.
//   - Pemindahan jalan otomatis tiap malam (Vercel Cron -> /api/archive-visits) dan aman diulang:
//     tulis ke arsip dulu, baru hapus dari hash utama.
// Aplikasi mengambil arsip satu bulan saja, dan hanya saat laporan memang meminta periode lama.
// Bulan dihitung dalam WIB (UTC+7) -- ketiga cabang ada di zona WIB.

export const HASH_KEY = 'sft-visits-hash-v1';
export const CHANGES_KEY = 'sft-visits-changes-v1';
export const ARCHIVE_PREFIX = 'sft-visits-archive-v1:';
export const ARCHIVE_MONTHS_KEY = 'sft-visits-archive-months-v1';
export const ARCHIVE_STATS_KEY = 'sft-visits-archive-stats-v1';

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const BATCH = 500;

export function parseVal(v) {
  if (v == null) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (e) { return null; }
  }
  return v;
}

// Ambil seluruh hash bertahap (HSCAN per potongan) -- jangan HGETALL, Upstash menolak respons > 10 MB.
export async function hgetallChunked(r, key) {
  var out = {};
  var cursor = '0';
  var guard = 0;
  do {
    var res = await r.hscan(key, cursor, { count: 1000 });
    cursor = String(res[0]);
    var arr = res[1] || [];
    for (var i = 0; i + 1 < arr.length; i += 2) out[arr[i]] = arr[i + 1];
  } while (cursor !== '0' && ++guard < 100000);
  return out;
}

export function monthOfIso(iso) {
  var t = new Date(iso).getTime();
  if (!isFinite(t)) return null;
  return new Date(t + WIB_OFFSET_MS).toISOString().slice(0, 7);
}

// Bulan paling lama yang masih disimpan di hash utama (= bulan lalu, WIB). Bulan < ini diarsip.
export function cutoffMonth(nowMs) {
  var d = new Date((nowMs || Date.now()) + WIB_OFFSET_MS);
  var y = d.getUTCFullYear(), m = d.getUTCMonth(); // m = bulan ini (0-based)
  m -= 1;
  if (m < 0) { m = 11; y -= 1; }
  return y + '-' + String(m + 1).padStart(2, '0');
}

export function archiveKey(month) { return ARCHIVE_PREFIX + month; }

function orderTotalOf(v) {
  return (Array.isArray(v.orders) ? v.orders : []).reduce(function (s, o) {
    return s + (Number(o.qty) || 0) * (Number(o.price) || 0);
  }, 0);
}

function addToStats(stats, v, sign) {
  var name = String(v.storeName || '');
  if (!name) return;
  var s = stats[name] || { count: 0, order: 0, payment: 0 };
  s.count += sign;
  s.order += sign * orderTotalOf(v);
  s.payment += sign * (Number(v.payment) || 0);
  stats[name] = s;
}

async function writeStats(r, stats) {
  var names = Object.keys(stats);
  var toDel = [];
  for (var i = 0; i < names.length; i += BATCH) {
    var chunk = {};
    names.slice(i, i + BATCH).forEach(function (n) {
      if (stats[n].count <= 0) toDel.push(n);
      else chunk[n] = JSON.stringify(stats[n]);
    });
    if (Object.keys(chunk).length) await r.hset(ARCHIVE_STATS_KEY, chunk);
  }
  for (var j = 0; j < toDel.length; j += BATCH) await r.hdel(ARCHIVE_STATS_KEY, ...toDel.slice(j, j + BATCH));
}

async function readStats(r) {
  var raw = await hgetallChunked(r, ARCHIVE_STATS_KEY);
  var stats = {};
  Object.keys(raw).forEach(function (k) { var s = parseVal(raw[k]); if (s) stats[k] = s; });
  return stats;
}

export async function archiveMonths(r) {
  var months = await r.smembers(ARCHIVE_MONTHS_KEY);
  return (months || []).map(String).sort();
}

// Pindahkan kunjungan selesai yang bulannya < cutoff dari hash utama ke arsip bulanannya.
export async function runArchive(r, nowMs) {
  var cutoff = cutoffMonth(nowMs);
  var all = await hgetallChunked(r, HASH_KEY);
  var byMonth = {};
  var ids = Object.keys(all);
  var moved = 0;
  ids.forEach(function (id) {
    var v = parseVal(all[id]);
    if (!v || v.status === 'active') return;
    var m = monthOfIso(v.checkinTime);
    if (!m || m >= cutoff) return;
    (byMonth[m] = byMonth[m] || []).push({ id: id, raw: typeof all[id] === 'string' ? all[id] : JSON.stringify(all[id]), v: v });
  });
  var months = Object.keys(byMonth).sort();
  if (months.length === 0) return { cutoff: cutoff, moved: 0, months: [], mainBefore: ids.length };

  var stats = await readStats(r);
  for (var mi = 0; mi < months.length; mi++) {
    var m = months[mi];
    var list = byMonth[m];
    // Kalau id ini sudah ada di arsip (proses sebelumnya terputus sebelum hapus), jangan dobel hitung stats.
    var existing = {};
    for (var e = 0; e < list.length; e += BATCH) {
      var part = list.slice(e, e + BATCH);
      var got = await r.hmget(archiveKey(m), ...part.map(function (x) { return x.id; }));
      part.forEach(function (x) { if (got && got[x.id] != null) existing[x.id] = parseVal(got[x.id]); });
    }
    for (var i = 0; i < list.length; i += BATCH) {
      var chunk = {};
      list.slice(i, i + BATCH).forEach(function (x) { chunk[x.id] = x.raw; });
      await r.hset(archiveKey(m), chunk);
    }
    list.forEach(function (x) {
      if (existing[x.id]) addToStats(stats, existing[x.id], -1);
      addToStats(stats, x.v, 1);
    });
    await r.sadd(ARCHIVE_MONTHS_KEY, m);
  }
  await writeStats(r, stats);
  // Baru hapus dari hash utama setelah semua tersimpan di arsip.
  for (var mj = 0; mj < months.length; mj++) {
    var l = byMonth[months[mj]];
    for (var k = 0; k < l.length; k += BATCH) {
      await r.hdel(HASH_KEY, ...l.slice(k, k + BATCH).map(function (x) { return x.id; }));
    }
    moved += l.length;
  }
  return { cutoff: cutoff, moved: moved, months: months, mainBefore: ids.length };
}

export async function getArchiveMonth(r, month) {
  var raw = await hgetallChunked(r, archiveKey(month));
  return Object.keys(raw).map(function (k) { return parseVal(raw[k]); }).filter(Boolean);
}

// Simpan perubahan kunjungan yang sudah diarsip (mis. Owner mengedit kunjungan lama) ke arsipnya,
// bukan ke hash utama -- supaya tidak dobel. Return true kalau ditangani di arsip.
export async function upsertIfArchived(r, visit) {
  var m = monthOfIso(visit.checkinTime);
  if (!m || m >= cutoffMonth()) return false;
  var old = parseVal(await r.hget(archiveKey(m), visit.id));
  if (!old) return false;
  var field = {};
  field[visit.id] = JSON.stringify(visit);
  await r.hset(archiveKey(m), field);
  var stats = {};
  var names = [old.storeName, visit.storeName].filter(Boolean);
  var cur = names.length ? await r.hmget(ARCHIVE_STATS_KEY, ...names) : null;
  names.forEach(function (n) { var s = cur && parseVal(cur[n]); if (s) stats[n] = s; });
  addToStats(stats, old, -1);
  addToStats(stats, visit, 1);
  await writeStats(r, stats);
  return true;
}

// Gabung toko: ganti nama toko di semua kunjungan arsip + gabungkan ringkasannya.
export async function renameStoreInArchive(r, fromName, toName) {
  var months = await archiveMonths(r);
  var moved = 0;
  for (var i = 0; i < months.length; i++) {
    var raw = await hgetallChunked(r, archiveKey(months[i]));
    var chunk = {};
    Object.keys(raw).forEach(function (id) {
      var v = parseVal(raw[id]);
      if (v && v.storeName === fromName) {
        v.storeName = toName;
        chunk[id] = JSON.stringify(v);
        moved++;
      }
    });
    var ids = Object.keys(chunk);
    for (var j = 0; j < ids.length; j += BATCH) {
      var part = {};
      ids.slice(j, j + BATCH).forEach(function (id) { part[id] = chunk[id]; });
      await r.hset(archiveKey(months[i]), part);
    }
  }
  var cur = await r.hmget(ARCHIVE_STATS_KEY, fromName, toName);
  var a = cur && parseVal(cur[fromName]);
  if (a) {
    var b = (cur && parseVal(cur[toName])) || { count: 0, order: 0, payment: 0 };
    var merged = {};
    merged[toName] = JSON.stringify({ count: b.count + a.count, order: b.order + a.order, payment: b.payment + a.payment });
    await r.hset(ARCHIVE_STATS_KEY, merged);
    await r.hdel(ARCHIVE_STATS_KEY, fromName);
  }
  return moved;
}

export async function clearArchive(r) {
  var months = await archiveMonths(r);
  for (var i = 0; i < months.length; i++) await r.del(archiveKey(months[i]));
  await r.del(ARCHIVE_MONTHS_KEY);
  await r.del(ARCHIVE_STATS_KEY);
}
