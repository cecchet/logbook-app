// Vercel cron job (vercel.json, once a day) -- deletes event tech sheet photos past their retention
// (app_settings 'tech_photo_days', default 30 days after the event), except those something still
// uses: an annual inspection, a logbook's inspection, a sticker, a sticker application. See
// supabase/migrations/20261212000000_tech_photo_cleanup.sql.
//
// The database lists what may go (expired_tech_photos, with the cron secret); the files are deleted
// through the Storage API with the public key -- its policies only let a due photo be deleted;
// then finish_tech_photo_cleanup marks the sheets. ?dry=1 only counts.
//
// Vercel environment variables: DIGEST_SECRET (the cron secret, as for api/sticker-digest.js, the
// same value as app_settings.digest_secret) and CRON_SECRET (recommended: when set, only Vercel's
// cron calls, which send it, are accepted).
const SUPABASE_URL = process.env.SUPABASE_URL || "https://opltqtjxrzlgucrgznft.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9wbHRxdGp4cnpsZ3Vjcmd6bmZ0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTExNjk0NTAsImV4cCI6MjEwNjc0NTQ1MH0.zp9-mI7BUpjIltkZLa707tayiQ-9SvdOomYONU36wPI";
const BUCKET = "tech-sheet-photos";
const headers = { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + SUPABASE_ANON_KEY, "Content-Type": "application/json" };

async function rpc(fn, args) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/rpc/" + fn, { method: "POST", headers, body: JSON.stringify(args) });
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error((out && out.message) || fn + " failed (" + r.status + ")");
  return out;
}

module.exports = async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== "Bearer " + process.env.CRON_SECRET) return res.status(401).json({ error: "Not allowed" });
  if (!process.env.DIGEST_SECRET) return res.status(500).json({ error: "Not set up (DIGEST_SECRET)" });
  const dry = /^(1|true)$/.test(String((req.query && req.query.dry) || ""));
  try {
    const names = (await rpc("expired_tech_photos", { p_secret: process.env.DIGEST_SECRET, p_limit: 2000 })) || [];
    if (dry) return res.status(200).json({ due: names.length });
    let deleted = 0;
    for (let i = 0; i < names.length; i += 100) {
      const batch = names.slice(i, i + 100);
      const r = await fetch(SUPABASE_URL + "/storage/v1/object/" + BUCKET, { method: "DELETE", headers, body: JSON.stringify({ prefixes: batch }) });
      const out = await r.json().catch(() => []);
      if (!r.ok) return res.status(502).json({ error: "Storage refused the deletion", detail: out && out.message, deleted });
      deleted += Array.isArray(out) ? out.length : 0;
    }
    const sheets = await rpc("finish_tech_photo_cleanup", { p_secret: process.env.DIGEST_SECRET });
    return res.status(200).json({ due: names.length, deleted, sheetsMarked: sheets });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
};
