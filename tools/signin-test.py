# Usage: python3 tools/signin-test.py site   (Playwright; App Conventions §8d). Run against the old version too.
# Mock of the sync function's sign-in ops; drives the real page as two browsers + a second tab.
import json, sys, os, mimetypes, secrets, time
from playwright.sync_api import sync_playwright
SITE = sys.argv[1]; HOST = 'https://dfs-test.netlify.app'; FN = '/.netlify/functions/sync'
S = {'req': {}, 'link': None, 'fail_waiting': 0, 'calls': []}
def handle(route):
    req = route.request; url = req.url
    if FN in url:
        op = url.split('op=')[1].split('&')[0] if 'op=' in url else ''
        body = json.loads(req.post_data or '{}'); S['calls'].append(op)
        def ok(o, st=200): route.fulfill(status=st, content_type='application/json', body=json.dumps(o))
        if op == 'signin':
            rid = secrets.token_hex(16); S['req'][rid] = False; S['rid'] = rid
            S['link'] = HOST + '/#s=' + 'a'*16 + '.' + 'b'*24; return ok({'ok': True, 'minutes': 30, 'rid': rid})
        if op == 'verify':
            S['req'][S['rid']] = True; return ok({'email': 'w@x.com', 'session': 'sess' + secrets.token_hex(4)})
        if op == 'waiting':
            if S['fail_waiting'] > 0: S['fail_waiting'] -= 1; return route.abort()
            r = body.get('rid')
            if r not in S['req']: return ok({'error': 'expired'}, 410)
            if not S['req'][r]: return ok({'waiting': True})
            del S['req'][r]; return ok({'email': 'w@x.com', 'session': 'sess' + secrets.token_hex(4)})
        if op == 'sync': return ok({'items': [], 'tomb': {}, 'email': 'w@x.com'})
        return ok({'ok': True})
    if url.startswith(HOST):
        path = url[len(HOST):].split('?')[0].split('#')[0]
        if path in ('', '/'): path = '/index.html'
        f = SITE + path
        if os.path.isfile(f): return route.fulfill(status=200, body=open(f, 'rb').read(), content_type=mimetypes.guess_type(f)[0] or 'text/html')
        return route.fulfill(status=404, body='')
    return route.abort()
def status(pg): return pg.evaluate("document.getElementById('syncStatus').textContent + ' || ' + document.getElementById('saveMsg')?.textContent")
def signed(pg): return pg.evaluate("!!(JSON.parse(localStorage.getItem('dfs.sync.v1')||'{}').session)")
def wait_signed(pg, secs=12):
    t = time.time()
    while time.time() - t < secs:
        if signed(pg) and 'Sync on' in status(pg): return True
        pg.wait_for_timeout(300)
    return False
res = {}
with sync_playwright() as p:
    b = p.chromium.launch()
    def newctx():
        c = b.new_context(viewport={'width': 390, 'height': 844}, service_workers='block'); c.route('**/*', handle); return c
    def send(pg):
        pg.fill('#syncEmail', 'w@x.com'); pg.click('#btnSyncSend'); pg.wait_for_function("!document.getElementById('syncOtpRow').hidden")
    # A: Safari asks, iOS reloads it while away, link tapped in "Chrome"
    safari, chrome = newctx(), newctx()
    a = safari.new_page(); a.goto(HOST + '/'); send(a)
    a.reload(); a.wait_for_timeout(500)
    res['A_resumed_after_reload'] = 'Waiting for you to tap' in status(a)
    S['fail_waiting'] = 2   # first checks after "resume" fail (network waking)
    c = chrome.new_page(); c.goto(S['link'])
    res['A_chrome_signed_in'] = wait_signed(c)
    res['A_safari_signed_in_after_reload_and_failures'] = wait_signed(a)
    res['A_pending_cleared'] = a.evaluate("localStorage.getItem('dfs.signin.pending')") is None
    # C: same browser, link opens in a second tab
    mac = newctx(); t1 = mac.new_page(); t1.goto(HOST + '/'); send(t1)
    t2 = mac.new_page(); t2.goto(S['link'])
    res['C_tab2_signed_in'] = wait_signed(t2)
    res['C_tab1_signed_in'] = wait_signed(t1)
    # D: expired pending on load is cleared, page not stuck waiting
    d = newctx().new_page(); d.goto(HOST + '/')
    d.evaluate("localStorage.setItem('dfs.signin.pending', JSON.stringify({rid:'x'.repeat(32), email:'w@x.com', exp: Date.now()-1000}))")
    d.reload(); d.wait_for_timeout(500)
    res['D_expired_cleared'] = d.evaluate("localStorage.getItem('dfs.signin.pending')") is None and d.evaluate("document.getElementById('syncOtpRow').hidden")
    # E: request superseded on server (410) -> stops with a message
    e = newctx().new_page(); e.goto(HOST + '/'); send(e); S['req'].clear(); e.wait_for_timeout(4000)
    res['E_410_stops'] = e.evaluate("localStorage.getItem('dfs.signin.pending')") is None
    errs = []
    b.close()
for k, v in res.items(): print(('PASS ' if v else 'FAIL ') + k)
