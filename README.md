# Day's Flight Schedule

GeezerGeek Pilot app — plan a flying day from wheels up at home to wheels down at home.
Live: https://days-flight-schedule.netlify.app/

- `site/` — what Netlify publishes (index.html, claude.md, airport-tz.json, icons/, and sw.js, which from V7.4 only removes the old service worker; the app is no longer installable)
- `netlify/functions/sync.mjs` — cross-device sync (current function format; strongly consistent reads) of saved schedules (Netlify Blobs store `days-flight-schedule-sync`; dependency-free)
- Sync (V7.1; V7.2 iPhone-proof wait): accounts by email address, the Tracking Piston GA Accidents pattern (emailed link + 6-digit code, 30 min;
  session per device until Sign out). Old sync codes keep working until a device signs in (its list moves to the account
  and the code then answers 410) or until 01-Feb-2027; remove the code path and `codemap` after that.
  Env (Functions scope, secret): `RESEND_API_KEY` (same Resend key as Tracking; sender schedule@alerts.wamware.com). Optional `SYNC_FROM`.
- `netlify.toml` — publish dir and functions dir; no build step

Every push to `main` redeploys the site.
