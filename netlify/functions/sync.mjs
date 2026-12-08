// netlify/functions/sync.mjs  (Day's Flight Schedule; V4 sync, V6.5 strong reads, V7.1 accounts by email)
//
// Keeps one list of saved schedules per account, so every device signed in with the same email address sees
// the same list. Dependency-free on purpose (no @netlify/blobs package, no npm install).
//
// V7.1 (07-Dec-2026): accounts by email address, the Tracking Piston GA Accidents pattern (v0.51) also used by
// Calibrating's Flight Log Hub: POST ?op=signin {email} emails a link and a 6-digit code (30 minutes);
// ?op=verify trades either for a session (`<id>.<token>`, header X-Session) that lasts until Sign out;
// ?op=waiting lets the page that asked sign itself in when the link is tapped in another browser (on iPhone the
// email link opens in Safari, not in the home-screen app).
//
//   POST ?op=signin {email}                 email a link + code (one a minute per address, 40 a day in all)
//   POST ?op=verify {email, otp} | {id, lt} a session
//   POST ?op=waiting {rid}                  {waiting:true} until the link or code is used, then a session
//   POST ?op=sync {items, tomb, code?}      merge this device's list into the account's and return the result.
//                                           `code` = the device's old sync code: its list is merged in once and
//                                           the code then points to this account (codemap)
//   POST ?op=box-put {box, q}               V7.5 mailbox: a day link opened in another browser (on iPhone, Claude's
//                                           link opens in Safari, not the Control Panel window) leaves its query here
//   POST ?op=box-get {box}                  {q} once (then deleted), or {waiting:true}; boxes last 6 hours
//   GET  ?op=me                             {email}
//   POST ?op=signout                        end this device's session
//   POST ?op=delete                         delete the account and its list
//
// Old sync codes (V4 to V7.0): a POST with no op and { code, join, items, tomb } still syncs a code that has a list
// and hasn't moved to an account, until 01-Feb-2027 (CODES_END). A code that has moved answers 410, and the page
// asks that device to sign in (its own saves are merged then). Remove the code path and `codemap` after that date.
//
// Storage (Netlify Blobs, store `days-flight-schedule-sync`): <CODE without dashes> (old lists) · codemap
// {code: id} · user/<id> · sess/<id> · list/<id> · emails {sha256(address): id} · signin-limits · req/<rid> · box/<box>
//
// The read before each merge goes to the uncached edge URL (strongly consistent, V6.5).
// Merge rules must stay identical to merge() in site/index.html:
//   same name (case-insensitive) = same schedule; the newer save wins;
//   a delete (tombstone) wins over any save made before it;
//   tombstones older than 120 days are dropped; at most 100 saves kept.
//
// Env (Functions scope, secret): RESEND_API_KEY (same Resend key as Tracking; sender domain alerts.wamware.com,
// already verified). Optional SYNC_FROM.

const STORE_NAME = 'days-flight-schedule-sync';
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const CODES_END = '2027-02-01';
const MAX_SAVES = 100;
const MAX_BODY = 600 * 1024;
const TOMB_DAYS = 120;
const SIGNIN_MIN = 30, SIGNIN_TRIES = 5, SIGNIN_GAP_S = 60, SIGNIN_DAY = 40;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/;
const ID_RE = /^[a-z0-9]{16}$/;

const env = k => (globalThis.Netlify ? Netlify.env.get(k) : process.env[k]);

// ---------------------------------------------------------------- Blobs
// Same source the @netlify/blobs client reads (getEnvironmentContext): base64 JSON.
function blobsContext() {
  const raw = globalThis.netlifyBlobsContext
    || (globalThis.Netlify && globalThis.Netlify.env && globalThis.Netlify.env.get('NETLIFY_BLOBS_CONTEXT'))
    || (typeof process !== 'undefined' && process.env ? process.env.NETLIFY_BLOBS_CONTEXT : '');
  if (typeof raw !== 'string' || !raw) return {};
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { return {}; }
}
function blobs(context) {
  const ctx = blobsContext();
  if (!ctx.siteID && context && context.site && context.site.id) ctx.siteID = context.site.id;
  const ok = !!(ctx.siteID && ctx.token && ctx.edgeURL);
  const strong = !!ctx.uncachedEdgeURL;
  // old code lists were stored under the bare code (no encoding); new keys have a "/" and are encoded
  const url = (base, key) => new URL(`/${ctx.siteID}/${STORE_NAME}/${key.includes('/') ? encodeURIComponent(key) : key}`, base).toString();
  const auth = { authorization: `Bearer ${ctx.token}` };
  return {
    ok, strong,
    async getText(key) {
      const r = await fetch(url(ctx.uncachedEdgeURL || ctx.edgeURL, key), { headers: auth });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Blobs GET failed (HTTP ${r.status})`);
      return r.text();
    },
    async get(key) {
      const t = await this.getText(key);
      if (t === null) return null;
      try { return JSON.parse(t); } catch (e) { return null; }
    },
    async set(key, value) {
      const r = await fetch(url(ctx.edgeURL, key), { method: 'PUT', headers: { ...auth, 'content-type': 'text/plain' }, body: JSON.stringify(value) });
      if (!r.ok) throw new Error(`Blobs PUT failed (HTTP ${r.status})`);
    },
    async del(key) {
      const r = await fetch(url(ctx.edgeURL, key), { method: 'DELETE', headers: auth });
      if (!r.ok && r.status !== 404) throw new Error(`Blobs DELETE failed (HTTP ${r.status})`);
    },
  };
}

// ---------------------------------------------------------------- helpers
const sha = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
const rnd = (n, a = 'abcdefghijkmnpqrstuvwxyz23456789') => { const b = new Uint8Array(n); crypto.getRandomValues(b); return [...b].map(x => a[x % a.length]).join(''); };
const otp6 = () => { const b = new Uint32Array(1); crypto.getRandomValues(b); return String(b[0] % 1e6).padStart(6, '0'); };
const norm = e => String(e || '').trim().toLowerCase();

async function sendEmail(to, subject, text) {
  const k = env('RESEND_API_KEY');
  if (!k) return { ok: false, why: 'Email sending is not set up on this site yet (RESEND_API_KEY).' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env('SYNC_FROM') || "Day's Flight Schedule <schedule@alerts.wamware.com>", to: [to], subject: String(subject).slice(0, 200), text }),
  });
  let why = '';
  if (!r.ok) { try { why = (await r.json()).message || ''; } catch (e) { /* ignore */ } }
  return { ok: r.ok, status: r.status, why };
}

function cleanDoc(d) {
  const out = { items: [], tomb: {} };
  if (!d || typeof d !== 'object') return out;
  if (Array.isArray(d.items)) {
    d.items.forEach(x => {
      if (!x || typeof x.name !== 'string' || !x.name.trim() || !x.state || typeof x.state !== 'object') return;
      out.items.push({ name: x.name.slice(0, 48), at: typeof x.at === 'string' ? x.at.slice(0, 40) : '', state: x.state });
    });
  }
  if (d.tomb && typeof d.tomb === 'object') {
    Object.keys(d.tomb).slice(0, 1000).forEach(k => { out.tomb[String(k).slice(0, 48).toLowerCase()] = String(d.tomb[k]).slice(0, 40); });
  }
  return out;
}

function merge(a, b) {
  const items = new Map(), tomb = {};
  const cutoff = new Date(Date.now() - TOMB_DAYS * 864e5).toISOString();
  [a, b].forEach(d => {
    if (!d) return;
    (Array.isArray(d.items) ? d.items : []).forEach(x => {
      if (!x || typeof x.name !== 'string' || !x.state) return;
      const k = x.name.toLowerCase(), cur = items.get(k);
      if (!cur || String(x.at || '') > String(cur.at || '')) items.set(k, x);
    });
    const t = (d.tomb && typeof d.tomb === 'object') ? d.tomb : {};
    Object.keys(t).forEach(k => { const v = String(t[k]); if (!tomb[k] || v > tomb[k]) tomb[k] = v; });
  });
  const out = [];
  items.forEach((x, k) => {
    if (tomb[k] && tomb[k] >= String(x.at || '')) return;
    delete tomb[k];
    out.push(x);
  });
  Object.keys(tomb).forEach(k => { if (tomb[k] < cutoff) delete tomb[k]; });
  out.sort((p, q) => (String(q.at) > String(p.at) ? 1 : (String(q.at) < String(p.at) ? -1 : 0)));
  return { items: out.slice(0, MAX_SAVES), tomb };
}

async function newSession(B, id) {
  const tok = rnd(32);
  const s = (await B.get('sess/' + id)) || { h: [] };
  s.h = [{ h: await sha(tok), at: new Date().toISOString() }, ...(s.h || [])].slice(0, 20);
  await B.set('sess/' + id, s);
  return `${id}.${tok}`;
}
async function fromSession(B, req) {
  const m = /^([a-z0-9]{16})\.([a-z0-9]{32})$/.exec(String(req.headers.get('x-session') || ''));
  if (!m) return null;
  const s = await B.get('sess/' + m[1]);
  const h = await sha(m[2]);
  if (!s || !(s.h || []).some(x => x.h === h)) return null;
  const u = await B.get('user/' + m[1]);
  return u ? { u, id: m[1], h } : null;
}

// ---------------------------------------------------------------- handler
export default async (req, context) => {
  const B = blobs(context);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'x-blobs-read': B.strong ? 'strong' : 'eventual' };
  const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers });
  const url = new URL(req.url);
  const op = url.searchParams.get('op') || '';
  if (!B.ok) return reply(503, { error: 'Blobs context unavailable in this function' });

  try {
    let body = {};
    if (req.method === 'POST') {
      const raw = await req.text();
      if (raw.length > MAX_BODY) return reply(413, { error: 'too large' });
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { return reply(400, { error: 'bad JSON' }); }
    }

    // ---- old sync codes (V4 to V7.0), until CODES_END ----
    if (!op) {
      if (req.method !== 'POST') return reply(405, { error: 'POST only' });
      const code = typeof body.code === 'string' ? body.code : '';
      if (!CODE_RE.test(code)) return reply(400, { error: 'bad code' });
      const map = (await B.get('codemap')) || {};
      if (map[code] || new Date().toISOString().slice(0, 10) >= CODES_END)
        return reply(410, { error: 'moved', message: 'Sync now uses your email address. Sign in on this device; its saves come with you.' });
      const key = code.replace(/-/g, '');
      const storedText = await B.getText(key);
      if (storedText === null) return reply(404, { error: 'no list for that code' });   // no new codes since V7.1
      let stored = null; try { stored = cleanDoc(JSON.parse(storedText)); } catch (e) { stored = null; }
      const merged = merge(stored, cleanDoc(body));
      await B.set(key, merged);
      return reply(200, merged);
    }

    // ---- sign-in ----
    if (op === 'signin' && req.method === 'POST') {
      const rawEmail = String(body.email || '').trim(), e = norm(rawEmail);
      if (!EMAIL_RE.test(e)) return reply(400, { error: 'That isn’t an email address.' });
      if (!env('RESEND_API_KEY')) return reply(503, { error: 'Email sending is not set up on this site yet.' });
      const eh = await sha(e), day = new Date().toISOString().slice(0, 10);
      const rl = (await B.get('signin-limits')) || {};
      if (rl.day !== day) { rl.day = day; rl.n = 0; rl.last = {}; }
      if (rl.last[eh] && Date.now() - rl.last[eh] < SIGNIN_GAP_S * 1e3) return reply(429, { error: 'We just sent one. Check your inbox (and spam), or wait a minute to send another.' });
      if (rl.n >= SIGNIN_DAY) return reply(429, { error: 'Too many sign-in emails today. Try again tomorrow.' });
      rl.last[eh] = Date.now(); rl.n++;
      await B.set('signin-limits', rl);
      const index = (await B.get('emails')) || {};
      let u = index[eh] ? await B.get('user/' + index[eh]) : null;
      if (!u) {
        u = { id: rnd(16), email: rawEmail, created: new Date().toISOString() };
        index[eh] = u.id;
        await B.set('emails', index);
      }
      const code = otp6(), lt = rnd(24), rid = rnd(32);
      if (u.signin && u.signin.rid) await B.del('req/' + u.signin.rid).catch(() => {});
      u.signin = { oh: await sha(code), lh: await sha(lt), exp: Date.now() + SIGNIN_MIN * 60e3, tries: 0, rid };
      await B.set('req/' + rid, { id: u.id, exp: u.signin.exp, ok: false });
      await B.set('user/' + u.id, u);
      const link = `${url.origin}/#s=${u.id}.${lt}`;   // a deploy preview links to itself
      const r = await sendEmail(u.email, `Sign in to Day's Flight Schedule (code ${code})`,
        `Tap to sign in:\n${link}\n\nThe page where you asked signs itself in, whichever browser this link opens in. The link works for ${SIGNIN_MIN} minutes.\n\nOr type this code on that page: ${code}\n\nIf you didn't ask for this, ignore this email; nothing changes.\n\n--\nDay's Flight Schedule (GeezerGeek Pilot)`);
      if (!r.ok) return reply(502, { error: 'The email didn’t go out: ' + (r.why || 'HTTP ' + r.status) });
      return reply(200, { ok: true, minutes: SIGNIN_MIN, rid });
    }

    if (op === 'verify' && req.method === 'POST') {
      let u = null;
      if (body.email != null) {
        const index = (await B.get('emails')) || {};
        const id = index[await sha(norm(body.email))];
        u = id ? await B.get('user/' + id) : null;
        const s = u && u.signin;
        if (!s || Date.now() > s.exp || s.tries >= SIGNIN_TRIES) return reply(400, { error: 'That code has expired. Send a new one.' });
        if (s.oh !== await sha(String(body.otp || '').replace(/\D/g, ''))) {
          s.tries++; await B.set('user/' + u.id, u);
          return reply(400, { error: s.tries >= SIGNIN_TRIES ? 'Too many wrong codes. Send a new one.' : 'That code isn’t right. Check the newest email.' });
        }
      } else {
        const id = String(body.id || '');
        u = ID_RE.test(id) ? await B.get('user/' + id) : null;
        if (!(u && body.lt && u.signin && Date.now() <= u.signin.exp && u.signin.lh === await sha(String(body.lt))))
          return reply(400, { error: 'That link has expired or was replaced by a newer one. Enter your email to get a new one.' });
      }
      if (u.signin && u.signin.rid) {
        const rq = await B.get('req/' + u.signin.rid);
        if (rq) await B.set('req/' + u.signin.rid, { ...rq, ok: true });
      }
      delete u.signin;
      await B.set('user/' + u.id, u);
      return reply(200, { email: u.email, session: await newSession(B, u.id) });
    }

    if (op === 'waiting' && req.method === 'POST') {
      const rid = String(body.rid || '');
      if (!/^[a-z0-9]{32}$/.test(rid)) return reply(400, { error: 'Bad request' });
      const rq = await B.get('req/' + rid);
      if (!rq || Date.now() > rq.exp) return reply(410, { error: 'That sign-in request has expired. Send a new code.' });
      if (!rq.ok) return reply(200, { waiting: true });
      await B.del('req/' + rid);
      const u = await B.get('user/' + rq.id);
      if (!u) return reply(410, { error: 'Account not found' });
      return reply(200, { email: u.email, session: await newSession(B, u.id) });
    }

    // ---- mailbox (V7.5): no session needed; the 32-character box id made by the page that opened Claude is the key ----
    if ((op === 'box-put' || op === 'box-get') && req.method === 'POST') {
      const box = String(body.box || '');
      if (!/^[a-z0-9]{32}$/.test(box)) return reply(400, { error: 'Bad request' });
      const cur = await B.get('box/' + box);
      const live = cur && Date.now() < cur.exp;
      if (op === 'box-put') {
        const q = String(body.q || '');
        if (!q || q.length > 8000) return reply(400, { error: 'Bad request' });
        if (live) return reply(200, { ok: true, already: true });   // first delivery wins
        await B.set('box/' + box, { q, exp: Date.now() + 6 * 3600 * 1000 });
        return reply(200, { ok: true });
      }
      if (!live) return reply(200, { waiting: true });
      await B.del('box/' + box);
      return reply(200, { q: cur.q });
    }

    // ---- everything below needs a session ----
    const S = await fromSession(B, req);
    if (!S) return reply(401, { error: 'Signed out. Enter your email to sign in.' });
    const { u, id } = S;

    if (op === 'sync' && req.method === 'POST') {
      let stored = cleanDoc(await B.get('list/' + id));
      let movedCode = '';
      const code = typeof body.code === 'string' ? body.code : '';
      if (CODE_RE.test(code)) {
        const map = (await B.get('codemap')) || {};
        if (!map[code]) {
          const old = await B.get(code.replace(/-/g, ''));
          if (old) stored = merge(stored, cleanDoc(old));
          map[code] = id;
          await B.set('codemap', map);
        }
        movedCode = code;
      }
      const merged = merge(stored, cleanDoc(body));
      await B.set('list/' + id, merged);
      return reply(200, { ...merged, email: u.email, movedCode });
    }

    if (op === 'me') return reply(200, { email: u.email });

    if (op === 'signout' && req.method === 'POST') {
      const s = (await B.get('sess/' + id)) || { h: [] };
      s.h = (s.h || []).filter(x => x.h !== S.h);
      await B.set('sess/' + id, s);
      return reply(200, { ok: true });
    }

    if (op === 'delete' && req.method === 'POST') {
      for (const k of ['list/', 'sess/', 'user/']) await B.del(k + id);
      const index = (await B.get('emails')) || {};
      delete index[await sha(norm(u.email))];
      await B.set('emails', index);
      return reply(200, { ok: true });
    }

    return reply(400, { error: 'Unknown request' });
  } catch (err) {
    return reply(502, { error: err.message });
  }
};
