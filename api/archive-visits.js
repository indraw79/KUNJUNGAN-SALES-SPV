import { Redis } from '@upstash/redis';
import { HASH_KEY, parseVal, hgetallChunked, cutoffMonth, monthOfIso, runArchive, archiveMonths } from '../lib/visit-archive.js';

const redis = Redis.fromEnv();

// Dipanggil Vercel Cron tiap malam (lihat vercel.json). Memindah kunjungan selesai yang lebih lama
// dari bulan lalu ke arsip per bulan -- lihat penjelasan di lib/visit-archive.js.
// ?dryRun=1 -> hanya menghitung apa yang AKAN dipindah, tidak mengubah data.
// Kalau env CRON_SECRET diisi, wajib header Authorization: Bearer <CRON_SECRET> (Vercel Cron
// mengirimkannya otomatis). Tanpa itu pun aman: prosesnya idempoten & hanya memindah data lama.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== 'Bearer ' + secret) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const now = Date.now();
    if (req.query && req.query.dryRun) {
      const all = await hgetallChunked(redis, HASH_KEY);
      const cutoff = cutoffMonth(now);
      const perMonth = {};
      let toMove = 0;
      Object.keys(all).forEach(function (id) {
        const v = parseVal(all[id]);
        if (!v) return;
        const m = monthOfIso(v.checkinTime) || '?';
        perMonth[m] = (perMonth[m] || 0) + 1;
        if (v.status !== 'active' && m !== '?' && m < cutoff) toMove++;
      });
      res.status(200).json({ dryRun: true, cutoff: cutoff, mainTotal: Object.keys(all).length, perMonth: perMonth, toMove: toMove, archivedMonths: await archiveMonths(redis) });
      return;
    }
    const result = await runArchive(redis, now);
    console.log('archive-visits', JSON.stringify(result));
    res.status(200).json(Object.assign({ ok: true }, result));
  } catch (e) {
    console.error('archive-visits error', e);
    res.status(500).json({ error: e && e.message ? e.message : 'internal error' });
  }
}
