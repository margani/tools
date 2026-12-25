// Browser tests for the tools, run with Playwright (not a dependency of the
// site; see README "Tests"). Serves the repo on a free local port, blocks
// every request that is not to that server or to the mocked Azure account,
// and exits 1 on any failure, 2 if the checks did not all run.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

let passed = 0, failed = 0, planned = 0;
const tests = [];
function test(name, fn) { planned++; tests.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(msg + ': expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }

function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// ---- Azure mock ----
const ACCOUNT = 'acct1';
const SIG = 'c2VjcmV0LXNpZ25hdHVyZQ%3D%3D';
const SAS = 'sv=2022-11-02&ss=b&srt=sco&sp=rl&se=2030-01-01T00%3A00%3A00Z&spr=https&sig=' + SIG;
const RES_A = '/SUBSCRIPTIONS/0000-1111/RESOURCEGROUPS/RG-WEB/PROVIDERS/MICROSOFT.WEB/SITES/SHOP-API';
const RES_B = '/SUBSCRIPTIONS/0000-1111/RESOURCEGROUPS/RG-DATA/PROVIDERS/MICROSOFT.KEYVAULT/VAULTS/KV-MAIN';
const C = 'insights-logs-appservicehttplogs';
const blobName = (res, h) => 'resourceId=' + res + '/y=2026/m=11/d=02/h=' + h + '/m=00/PT1H.json';
const BLOBS = [blobName(RES_A, '09'), blobName(RES_A, '10'), blobName(RES_B, '10')];
const rec = (res, time, category, op, level, extra) => JSON.stringify({ time, resourceId: res, category, operationName: op, level, properties: extra || {} });
const BODIES = {
  [BLOBS[0]]: [rec(RES_A, '2026-11-02T09:10:00Z', 'AppServiceHTTPLogs', 'GET /a', 'Informational'),
    rec(RES_A, '2026-11-02T09:20:00Z', 'AppServiceHTTPLogs', 'GET /b', 'Error', { msg: '<img src=x onerror="window.__xss=1">' }),
    'not json at all'].join('\n'),
  [BLOBS[1]]: rec(RES_A, '2026-11-02T10:05:00Z', 'AppServiceConsoleLogs', 'Write', 'Warning') + '\n',
  // The {"records":[...]} form some categories still use.
  [BLOBS[2]]: JSON.stringify({ records: [JSON.parse(rec(RES_B, '2026-11-02T10:30:00Z', 'AuditEvent', 'SecretGet', 'Informational'))] }),
};
const xml = s => '<?xml version="1.0" encoding="utf-8"?>' + s;
const listXml = (names, next) => xml('<EnumerationResults><Blobs>' + names.map(n =>
  '<Blob><Name>' + n + '</Name><Properties><Last-Modified>Mon, 02 Nov 2026 10:00:00 GMT</Last-Modified><Content-Length>' + (BODIES[n] || '').length + '</Content-Length></Properties></Blob>').join('') +
  '</Blobs><NextMarker>' + (next || '') + '</NextMarker></EnumerationResults>');

async function mockAzure(page, opts = {}) {
  const seen = [];
  await page.route('https://' + ACCOUNT + '.blob.core.windows.net/**', route => {
    const u = new URL(route.request().url());
    seen.push(u);
    const cors = { 'access-control-allow-origin': '*' };
    if (opts.network) return route.abort('failed');
    if (u.searchParams.get('sig') !== decodeURIComponent(SIG)) {
      return route.fulfill({ status: 403, headers: cors, body: xml('<Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate.\nRequestId:x</Message></Error>') });
    }
    const p = decodeURIComponent(u.pathname);
    if (p === '/' && u.searchParams.get('comp') === 'list') {
      if (opts.noServiceType) return route.fulfill({ status: 403, headers: cors, body: xml('<Error><Code>AuthorizationResourceTypeMismatch</Code><Message>This request is not authorized.</Message></Error>') });
      return route.fulfill({ headers: cors, body: xml('<EnumerationResults><Containers><Container><Name>backups</Name></Container><Container><Name>' + C + '</Name></Container></Containers><NextMarker/></EnumerationResults>') });
    }
    if (p === '/' + C && u.searchParams.get('comp') === 'list') {
      const marker = u.searchParams.get('marker');
      return route.fulfill({ headers: cors, body: marker === 'm2' ? listXml(BLOBS.slice(2), '') : listXml(BLOBS.slice(0, 2), 'm2') });
    }
    const name = p.slice(C.length + 2);
    if (BODIES[name] != null) return route.fulfill({ headers: cors, body: BODIES[name] });
    return route.fulfill({ status: 404, headers: cors, body: xml('<Error><Code>BlobNotFound</Code><Message>nope</Message></Error>') });
  });
  return seen;
}

// ---- CDN stand-in ----
// The reader's libraries are served from the copies in NODE_PATH, so Markdown is
// tested offline with the page's own integrity hashes and CSP left on.
function libFile(url) {
  const m = /^https:\/\/cdn\.jsdelivr\.net\/npm\/([^@/]+)@([^/]+)\/(.+)$/.exec(url);
  if (!m) throw new Error('unexpected CDN URL ' + url);
  const [, pkg, version, file] = m;
  for (const dir of (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)) {
    const meta = path.join(dir, pkg, 'package.json');
    if (fs.existsSync(meta) && JSON.parse(fs.readFileSync(meta, 'utf8')).version === version) return path.join(dir, pkg, file);
  }
  throw new Error(pkg + '@' + version + ' is not in NODE_PATH (README "Tests")');
}
async function mockCdn(page) {
  await page.route('https://cdn.jsdelivr.net/**', route => route.fulfill({
    headers: { 'access-control-allow-origin': '*' }, contentType: 'text/javascript',
    body: fs.readFileSync(libFile(route.request().url())),
  }));
}

(async () => {
  // Fail up front: a missing library inside a route handler would kill the run without a summary.
  const reader = fs.readFileSync(path.join(ROOT, 'reader/index.html'), 'utf8');
  try { for (const m of reader.matchAll(/<script[^>]* src="(https:\/\/cdn\.jsdelivr\.net\/[^"]+)"/g)) libFile(m[1]); }
  catch (e) { console.error(e.message); process.exit(2); }
  const server = await serve();
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();

  async function open(url, opts = {}) {
    const context = await browser.newContext({ viewport: { width: opts.width || 1280, height: 900 }, colorScheme: opts.scheme || 'light', timezoneId: opts.tz });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    // Offline: only the local server and the mocked account are reachable.
    await context.route(u => !u.href.startsWith(base) && !u.hostname.endsWith('.blob.core.windows.net'), r => r.abort());
    if (opts.init) await page.addInitScript(opts.init);
    page.__errors = errors;
    page.__ctx = context;
    if (opts.before) await opts.before(page);
    await page.goto(base + url);
    return page;
  }
  const realErrors = page => page.__errors.filter(e => !/net::ERR_FAILED|ERR_BLOCKED|fonts\.g/.test(e));
  async function noHScroll(page) {
    const w = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(w <= 0, 'horizontal scroll of ' + w + 'px');
  }

  // ---------- pwd-gen ----------
  test('pwd-gen never calls Math.random and makes a 20-character password', async () => {
    const page = await open('/pwd-gen/index.html?lang=en', { init: () => { Math.random = () => { window.__mathRandom = true; throw new Error('Math.random used'); }; } });
    const pw = await page.inputValue('#output');
    eq(pw.length, 20, 'default length');
    await page.click('#regen');
    assert(await page.inputValue('#output') !== pw, 'regenerate gives a new password');
    eq(await page.evaluate(() => window.__mathRandom || false), false, 'Math.random called');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('pwd-gen randomInt rejects the biased tail instead of using modulo', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    const out = await page.evaluate(() => {
      const real = crypto.getRandomValues.bind(crypto);
      const feed = [0xFFFFFFFF, 7]; // 0xFFFFFFFF is past the last full block for n = 3
      let calls = 0;
      crypto.getRandomValues = a => { a[0] = feed[calls++]; return a; };
      const v = window.pwdGen.randomInt(3);
      crypto.getRandomValues = real;
      return { v, calls };
    });
    eq(out.calls, 2, 'draws until a value below the limit');
    eq(out.v, 1, 'value from the accepted draw (7 % 3)');
    const chi = await page.evaluate(() => {
      const n = 6, N = 60000, c = new Array(n).fill(0);
      for (let i = 0; i < N; i++) c[window.pwdGen.randomInt(n)]++;
      return c.reduce((s, x) => s + (x - N / n) ** 2 / (N / n), 0);
    });
    assert(chi < 25, 'chi-square of a fair die should be small, got ' + chi); // df=5, p≈0.0001
    await page.__ctx.close();
  });

  test('pwd-gen honours sets, each-set rule and look-alike filter', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    const r = await page.evaluate(() => {
      const g = window.pwdGen;
      const all = { length: 4, lower: true, upper: true, digits: true, symbols: true, eachSet: true };
      let eachOk = true;
      for (let i = 0; i < 500; i++) {
        const p = g.generate(all);
        const has = s => [...p].some(ch => g.SETS[s].includes(ch));
        if (!(has('lower') && has('upper') && has('digits') && has('symbols'))) eachOk = false;
      }
      let ambOk = true;
      for (let i = 0; i < 200; i++) {
        const p = g.generate({ length: 64, lower: true, upper: true, digits: true, symbols: true, noAmbiguous: true });
        if ([...p].some(ch => g.AMBIGUOUS.includes(ch))) ambOk = false;
      }
      const digitsOnly = g.generate({ length: 30, digits: true });
      return { eachOk, ambOk, digitsOnly, bits: g.entropyBits({ length: 20, lower: true, upper: true, digits: true, symbols: true }) };
    });
    assert(r.eachOk, 'each-set rule broken');
    assert(r.ambOk, 'look-alike character present');
    assert(/^\d{30}$/.test(r.digitsOnly), 'digits only: ' + r.digitsOnly);
    assert(Math.abs(r.bits - 20 * Math.log2(90)) < 1e-9, 'entropy of 20 chars from 90: ' + r.bits);
    await page.__ctx.close();
  });

  test('pwd-gen UI: no set → warning; options stored, password never stored', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    for (const id of ['lower', 'upper', 'digits', 'symbols']) await page.uncheck('#' + id);
    eq(await page.inputValue('#output'), '', 'no password without a set');
    assert((await page.textContent('#warn')).includes('at least one'), 'warning shown');
    eq(await page.isDisabled('#copy'), true, 'copy disabled');
    await page.check('#digits');
    await page.fill('#lengthNum', '12');
    await page.dispatchEvent('#lengthNum', 'change');
    const pw = await page.inputValue('#output');
    assert(/^\d{12}$/.test(pw), 'digits-only 12: ' + pw);
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    assert(!stored.includes(pw), 'password found in localStorage');
    assert(stored.includes('pwd-gen:options'), 'options not stored');
    eq(await page.getAttribute('#strength', 'data-level'), 'weak', '12 digits is weak');
    await page.__ctx.close();
  });

  test('pwd-gen length box: 1e2 is 100, limits and empty still handled', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    for (const [typed, want] of [['1e2', 100], ['12', 12], ['1', 4], ['999', 128], ['', 20]]) {
      await page.fill('#lengthNum', '');
      await page.locator('#lengthNum').pressSequentially(typed);
      await page.press('#lengthNum', 'Tab');
      eq((await page.inputValue('#output')).length, want, 'length for "' + typed + '"');
      eq(await page.inputValue('#lengthNum'), String(want), 'box after "' + typed + '"');
    }
    await page.__ctx.close();
  });

  test('pwd-gen entropy counts the at-least-one-of-each rule', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    const r = await page.evaluate(() => {
      const g = window.pwdGen;
      const all = { lower: true, upper: true, digits: true, symbols: true, eachSet: true };
      return { four: g.entropyBits({ ...all, length: 4 }), long: g.entropyBits({ ...all, length: 128 }),
        three: g.entropyBits({ length: 3, lower: true, digits: true, eachSet: true }),
        one: g.entropyBits({ length: 10, digits: true, eachSet: true }) };
    });
    // Length 4 is one of each set in any of 4! orders.
    assert(Math.abs(r.four - Math.log2(24 * 26 * 26 * 10 * 28)) < 1e-9, 'length 4: ' + r.four);
    // Length 3 from two sets, by going through every outcome of the generator.
    const seen = new Map();
    let total = 0;
    for (let a = 0; a < 26; a++) for (let b = 26; b < 36; b++) for (let c = 0; c < 36; c++) {
      for (const w of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) { seen.set(w.join(), (seen.get(w.join()) || 0) + 1); total++; }
    }
    const exact = [...seen.values()].reduce((h, n) => h - n / total * Math.log2(n / total), 0);
    assert(Math.abs(r.three - exact) < 1e-9, 'length 3: ' + r.three + ', enumerated ' + exact);
    assert(Math.abs(r.one - 10 * Math.log2(10)) < 1e-9, 'one set: ' + r.one);
    assert(r.long < 128 * Math.log2(90) && r.long > 128 * Math.log2(90) - 1, 'length 128: ' + r.long);
    await page.__ctx.close();
  });

  test('pwd-gen shell-safe option: the shell takes the password literally', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    await page.check('#shellSafe');
    const list = await page.evaluate(() => Array.from({ length: 300 }, () =>
      window.pwdGen.generate({ length: 24, lower: true, upper: true, digits: true, symbols: true, eachSet: true, shellSafe: true })));
    const out = require('child_process').execFileSync('sh', ['-c', 'printf "%s\\n" ' + list.join(' ')], { encoding: 'utf8' });
    eq(out, list.join('\n') + '\n', 'passwords after the shell');
    assert(list.every(p => /[^A-Za-z0-9]/.test(p)), 'a symbol in every password');
    const symbols = (await page.inputValue('#output')).replace(/[A-Za-z0-9]/g, '');
    assert(/^[%+,.\/:@_]+$/.test(symbols), 'symbols in the shown password: ' + symbols);
    await page.reload();
    eq(await page.isChecked('#shellSafe'), true, 'option remembered');
    await page.uncheck('#symbols');
    eq(await page.isDisabled('#shellSafe'), true, 'disabled without symbols');
    await page.__ctx.close();
  });

  test('pwd-gen shows a long password whole at 390px, title above the intro', async () => {
    for (const l of ['fa', 'en']) {
      const page = await open('/pwd-gen/index.html?lang=' + l, { width: 390 });
      await page.fill('#lengthNum', '128');
      await page.dispatchEvent('#lengthNum', 'change');
      const r = await page.evaluate(() => {
        const o = document.getElementById('output');
        const box = s => document.querySelector(s).getBoundingClientRect();
        return { cutX: o.scrollWidth - o.clientWidth, cutY: o.scrollHeight - o.clientHeight, title: box('h1').bottom, links: box('.header-end').bottom };
      });
      assert(r.cutX <= 0 && r.cutY <= 0, l + ' password cut off: ' + JSON.stringify(r));
      assert(r.links <= r.title + 8, l + ' links wrapped between the title and the intro: ' + JSON.stringify(r));
      await page.__ctx.close();
    }
  });

  test('pwd-gen copy failure stays, follows the language, and has no Ctrl+C on touch', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no')) } }));
    const page = await context.newPage();
    await page.goto(base + '/pwd-gen/index.html?lang=en');
    await page.click('#copy');
    await page.waitForFunction(() => document.getElementById('status').textContent);
    const msg = await page.textContent('#status');
    assert(!/Ctrl/.test(msg), 'message on touch: ' + msg);
    await page.waitForTimeout(3200);
    eq(await page.textContent('#status'), msg, 'message after 3 s');
    await page.click('#langToggle');
    assert(/^[\u0600-\u06FF]/.test(await page.textContent('#status')), 'message in Persian after the switch');
    await page.click('#regen');
    eq(await page.textContent('#status'), '', 'message after a new password');
    const small = await page.$$eval('button, input[type=range], input[type=number], .check', els => els
      .filter(e => e.offsetParent && e.getBoundingClientRect().height < 44).map(e => e.id || e.className));
    eq(small.join(), '', 'touch targets under 44px');
    await context.close();
  });

  test('pwd-gen has main and no motion when reduced motion is asked for', async () => {
    const page = await open('/pwd-gen/index.html?lang=en');
    eq(await page.locator('main #output').count(), 1, 'password inside <main>');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    eq(await page.$eval('#meterFill', e => getComputedStyle(e).transitionDuration), '0s', 'meter transition');
    await page.__ctx.close();
  });

  // ---------- azure-logs ----------
  test('azure-logs helpers: SAS URL, resource id, records formats', async () => {
    const page = await open('/azure-logs/index.html?lang=en');
    const r = await page.evaluate(({ SAS, RES_A }) => {
      const a = window.azureLogs;
      return {
        url: a.parseSasInput('https://acct1.blob.core.windows.net/insights-logs-x?' + SAS),
        bare: a.parseSasInput('?' + SAS).sas === SAS,
        fromPath: a.resourceFromPath('resourceId=' + RES_A + '/y=2026/m=11/d=02/h=09/m=00/PT1H.json'),
        info: a.parseResourceId(RES_A),
        lines: a.parseRecords('{"a":1}\n\n{"b":2}\nbroken\n'),
        wrapped: a.parseRecords('\uFEFF{"records":[{"a":1},{"b":2}]}'),
      };
    }, { SAS, RES_A });
    eq(r.url.account, 'acct1', 'account from URL');
    eq(r.url.container, 'insights-logs-x', 'container from URL');
    eq(r.url.sas, SAS, 'token from URL');
    assert(r.bare, 'leading ? stripped');
    eq(r.fromPath, RES_A, 'resource from blob path');
    eq(r.info.name, 'SHOP-API', 'resource name');
    eq(r.info.type, 'MICROSOFT.WEB/SITES', 'resource type');
    eq(r.info.group, 'RG-WEB', 'resource group');
    eq(r.lines.records.length, 2, 'JSON lines');
    eq(r.lines.bad, 1, 'bad line counted');
    eq(r.wrapped.records.length, 2, '{"records":[...]} form');
    await page.__ctx.close();
  });

  test('azure-logs end to end: connect, page through blobs, load, group, filter', async () => {
    let seen;
    const page = await open('/azure-logs/index.html?lang=en', { before: async p => { seen = await mockAzure(p); } });
    // Pasting the whole SAS URL fills the account too.
    await page.fill('#sas', 'https://' + ACCOUNT + '.blob.core.windows.net/?' + SAS);
    await page.click('#connect');
    await page.waitForSelector('#browseCard:not([hidden])');
    eq(await page.inputValue('#account'), ACCOUNT, 'account taken from the URL');
    eq(await page.inputValue('#sas'), '', 'token field emptied after connect');
    eq(await page.inputValue('#containerSel'), C, 'insights-logs container listed first');
    await page.selectOption('#pageSize', '25');
    await page.click('#list');
    await page.waitForFunction(() => document.querySelectorAll('#blobs li').length === 2);
    assert(await page.isVisible('#more'), 'next page offered');
    const listReq = seen.find(u => u.searchParams.get('restype') === 'container');
    eq(listReq.searchParams.get('maxresults'), '25', 'page size sent');
    await page.click('#more');
    await page.waitForFunction(() => document.querySelectorAll('#blobs li').length === 3);
    eq(seen.some(u => u.searchParams.get('marker') === 'm2'), true, 'marker sent for page 2');
    eq(await page.isVisible('#more'), false, 'no next page after the last');
    eq(seen.some(u => u.pathname.endsWith('PT1H.json')), false, 'listing must not download blobs');
    await page.click('#loadAll');
    await page.waitForFunction(() => /4 of 4 records/.test(document.getElementById('recordCount').textContent));
    // Grouped by resource: "All" plus two resources.
    const chips = await page.$$eval('.res-chip .name', els => els.map(e => e.textContent));
    eq(chips.length, 3, 'resource chips: ' + chips.join(', '));
    assert(chips[1].startsWith('SHOP-API (3)'), 'busiest resource first: ' + chips[1]);
    // Newest first.
    const times = await page.$$eval('#records .time', els => els.map(e => e.textContent));
    eq(times[0], '2026-11-02 10:30:00 UTC', 'newest record first');
    // The malformed line is reported on its blob.
    assert(/1 unreadable line(?!s)/.test(await page.textContent('#blobs')), 'bad line reported, in the singular');
    // Filters.
    await page.click('.res-chip:nth-child(3)');
    await page.waitForFunction(() => /1 of 4 records/.test(document.getElementById('recordCount').textContent));
    await page.click('.res-chip:nth-child(1)');
    await page.selectOption('#fLevel', 'Error');
    await page.waitForFunction(() => /1 of 4 records/.test(document.getElementById('recordCount').textContent));
    await page.selectOption('#fLevel', '');
    await page.fill('#q', 'consolelogs');
    await page.waitForFunction(() => /1 of 4 records/.test(document.getElementById('recordCount').textContent));
    await page.fill('#q', 'onerror');
    await page.click('#records summary');
    // Log content is shown as text, never run as HTML.
    assert((await page.textContent('#records pre')).includes('<img src=x onerror='), 'payload shown as text');
    eq(await page.evaluate(() => window.__xss || 0), 0, 'payload executed');
    eq(await page.$$eval('#records img', els => els.length), 0, 'payload became an element');
    // The token went only to the account, and is kept nowhere.
    assert(seen.length >= 6 && seen.every(u => u.hostname === ACCOUNT + '.blob.core.windows.net' && u.protocol === 'https:'), 'requests only to the account over https');
    const leak = await page.evaluate(sig => {
      const s = decodeURIComponent(sig);
      return [JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href, document.documentElement.outerHTML, document.title]
        .some(x => x.includes(s) || x.includes(sig));
    }, SIG);
    eq(leak, false, 'SAS signature found in storage, URL or DOM');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    // Disconnect forgets everything.
    await page.click('#disconnect');
    eq(await page.isHidden('#browseCard'), true, 'browse hidden after disconnect');
    eq(await page.isHidden('#logsCard'), true, 'records hidden after disconnect');
    await page.__ctx.close();
  });

  test('azure-logs errors: CORS/network, bad token, container SAS without Service type', async () => {
    let page = await open('/azure-logs/index.html?lang=en', { before: p => mockAzure(p, { network: true }) });
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS);
    await page.click('#connect');
    await page.waitForFunction(() => /CORS/.test(document.getElementById('connectMsg').textContent));
    eq(await page.isHidden('#browseCard'), true, 'not connected after a network error');
    await page.__ctx.close();

    page = await open('/azure-logs/index.html?lang=en', { before: p => mockAzure(p) });
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS.replace(SIG, 'd3Jvbmc%3D'));
    await page.click('#connect');
    await page.waitForFunction(() => /signature was not accepted/.test(document.getElementById('connectMsg').textContent));
    await page.fill('#sas', 'sv=2022-11-02&sp=rl');
    await page.click('#connect');
    await page.waitForFunction(() => /no sig parameter/.test(document.getElementById('connectMsg').textContent));
    await page.__ctx.close();

    // A container SAS URL: no container listing is tried, the container comes from the URL.
    let seen;
    page = await open('/azure-logs/index.html?lang=en', { before: async p => { seen = await mockAzure(p); } });
    await page.fill('#sas', 'https://' + ACCOUNT + '.blob.core.windows.net/' + C + '?sv=2022-11-02&sr=c&sp=rl&sig=' + SIG);
    await page.click('#connect');
    await page.waitForSelector('#browseCard:not([hidden])');
    eq(await page.inputValue('#containerSel'), C, 'container from the SAS URL');
    eq(seen.some(u => u.pathname === '/' && u.searchParams.get('comp') === 'list'), false, 'no container listing with a container SAS');
    await page.__ctx.close();

    page = await open('/azure-logs/index.html?lang=en', { before: p => mockAzure(p, { noServiceType: true }) });
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS);
    await page.click('#connect');
    await page.waitForSelector('#containerName:not([hidden])');
    await page.fill('#containerName', C);
    await page.click('#list');
    await page.waitForFunction(() => document.querySelectorAll('#blobs li').length === 2);
    await page.__ctx.close();
  });

  // ---------- azure-logs: audit fixes (#29, #31-#34) ----------
  // A small account whose blobs, pages and delays each test sets itself.
  // opts: bodies {name: text}, sizes {name: bytes}, containers, containerPages,
  // marker (NextMarker of page 1), delay(url) → promise, lang, width, touch.
  async function azure(opts = {}) {
    const page = await open('/azure-logs/index.html?lang=' + (opts.lang || 'en'), { width: opts.width, init: opts.init, before: async p => {
      p.seen = [];
      p.bodies = opts.bodies || { [BLOBS[0]]: rec(RES_A, '2026-11-02T09:00:00Z', 'Cat', 'op9', 'Info'), [BLOBS[1]]: rec(RES_A, '2026-11-02T10:00:00Z', 'Cat', 'op10', 'Info') };
      await p.__ctx.route(u => u.hostname.includes('.blob.'), async route => {
        const u = new URL(route.request().url());
        p.seen.push(u);
        if (opts.delay) await opts.delay(u);
        const reply = body => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, body }).catch(() => {}); // aborted meanwhile
        const where = decodeURIComponent(u.pathname);
        if (where === '/') {
          const pages = opts.containerPages || [opts.containers || ['c-one', 'c-two']];
          const n = Number(u.searchParams.get('marker') || 0);
          return reply(xml('<E><Containers>' + pages[n].map(c => '<Container><Name>' + c + '</Name></Container>').join('') + '</Containers><NextMarker>' + (n + 1 < pages.length ? n + 1 : '') + '</NextMarker></E>'));
        }
        if (u.searchParams.get('comp') === 'list') {
          const prefix = u.searchParams.get('prefix') || '';
          const names = Object.keys(p.bodies).filter(n => n.startsWith(prefix));
          return reply(xml('<E><Blobs>' + names.map(n => '<Blob><Name>' + n + '</Name><Properties><Content-Length>' + (opts.sizes?.[n] || p.bodies[n].length) + '</Content-Length></Properties></Blob>').join('') +
            '</Blobs><NextMarker>' + (u.searchParams.get('marker') ? '' : opts.marker || '') + '</NextMarker></E>'));
        }
        return reply(p.bodies[where.split('/').slice(2).join('/')] ?? '');
      });
    } });
    page.setDefaultTimeout(4000);
    return page;
  }
  async function azConnect(page) {
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS);
    await page.click('#connect');
    await page.waitForSelector('#browseCard:not([hidden])');
  }
  async function azList(page) {
    await page.click('#list');
    await page.waitForFunction(() => document.querySelector('#blobs li') && !document.getElementById('browseMsg').textContent);
  }
  async function azLoad(page) {
    await page.click('#loadAll');
    await page.waitForFunction(() => document.querySelector('#records li') && !document.getElementById('browseMsg').textContent);
  }
  const counts = page => page.textContent('#recordCount');
  const active = page => page.evaluate(() => { const a = document.activeElement; return a.id || a.className || a.tagName; });
  const off = (page, sel) => page.$eval(sel, b => b.disabled || b.getAttribute('aria-disabled') === 'true');
  const deferred = () => { let release; const gate = new Promise(r => { release = r; }); return { gate, release }; };

  test('azure-logs: listing and loading again replaces records, a grown blob is offered again', async () => {
    const page = await azure();
    await azConnect(page); await azList(page); await azLoad(page);
    eq(await counts(page), '2 of 2 records', 'first load');
    page.bodies[BLOBS[1]] += '\n' + rec(RES_A, '2026-11-02T10:30:00Z', 'Cat', 'op1030', 'Info');
    await azList(page);
    assert(/newer data/.test(await page.textContent('#blobs li:nth-child(2)')), 'grown blob marked');
    await azLoad(page);
    eq(await counts(page), '3 of 3 records', 'after listing and loading again');
    assert((await page.textContent('.res-chip:nth-child(2)')).includes('(3)'), 'resource count');
    await page.__ctx.close();
  });

  test('azure-logs: Reload on one blob replaces its records', async () => {
    const page = await azure();
    await azConnect(page); await azList(page); await azLoad(page);
    page.bodies[BLOBS[1]] += '\n' + rec(RES_A, '2026-11-02T10:30:00Z', 'Cat', 'op1030', 'Info');
    await page.click('#blobs li:nth-child(2) button');
    await page.waitForFunction(() => /3 of 3/.test(document.getElementById('recordCount').textContent));
    eq(await page.locator('#records li').count(), 3, 'rows');
    await page.__ctx.close();
  });

  test('azure-logs: Disconnect during a listing or a load leaves the buttons usable', async () => {
    for (const phase of ['list', 'load']) {
      const { gate, release } = deferred();
      let hold = true;
      const page = await azure({ delay: u => hold && (phase === 'list' ? u.searchParams.has('restype') : u.pathname.endsWith('.json')) ? gate : null });
      await azConnect(page);
      if (phase === 'list') await page.click('#list');
      else { await azList(page); await page.click('#loadAll'); }
      await page.waitForTimeout(100);
      await page.click('#disconnect');
      hold = false; release();
      await page.waitForTimeout(200);
      await azConnect(page);
      eq(await off(page, '#list'), false, 'List disabled after a cut-off ' + phase);
      await azList(page);
      eq(await off(page, '#loadAll'), false, 'Load all disabled after a cut-off ' + phase);
      await azLoad(page);
      await page.__ctx.close();
    }
  });

  test('azure-logs: Next page continues the listing on screen, not the edited fields', async () => {
    const page = await azure({ marker: 'MARK1' });
    await azConnect(page); await azList(page);
    await page.fill('#prefix', 'other');
    await page.click('#more');
    await page.waitForFunction(() => document.getElementById('more').hidden);
    const u = page.seen[page.seen.length - 1];
    eq(u.searchParams.get('marker'), 'MARK1', 'marker');
    eq(u.searchParams.get('prefix'), null, 'prefix of the first page');
    await page.__ctx.close();
  });

  test('azure-logs: a newer listing drops the answer of an older one', async () => {
    const page = await azure({ bodies: { 'slow-blob': '', 'fast-blob': '' }, delay: u => u.searchParams.get('prefix') === 'slow' ? new Promise(r => setTimeout(r, 400)) : null });
    await azConnect(page);
    for (const p of ['slow', 'fast']) { await page.fill('#prefix', p); await page.press('#prefix', 'Enter'); }
    await page.waitForTimeout(700);
    eq((await page.$$eval('#blobs .name', e => e.map(x => x.textContent))).join(), 'fast-blob', 'blobs listed');
    await page.__ctx.close();
  });

  test('azure-logs: switching container clears the old blobs and records', async () => {
    const page = await azure();
    await azConnect(page); await azList(page); await azLoad(page);
    await page.selectOption('#containerSel', 'c-two');
    eq(await page.isVisible('#logsCard'), false, 'old records visible');
    eq(await page.locator('#blobs li').count(), 0, 'old blobs');
    await page.__ctx.close();
  });

  test('azure-logs: times are converted to UTC, and read as UTC without a zone', async () => {
    const page = await azure({ bodies: { a: ['2026-11-02T12:00:00+03:30', '2026-11-02T08:00:00.1234567', '11/2/2026 7:30:00 PM', 'soon'].map(x => rec(RES_A, x, 'C', 'o', 'l')).join('\n') } });
    await azConnect(page); await azList(page); await azLoad(page);
    eq((await page.$$eval('#records .time', e => e.map(x => x.textContent))).join('|'),
      '2026-11-02 19:30:00 UTC|2026-11-02 08:30:00 UTC|2026-11-02 08:00:00 UTC|soon', 'times, newest first');
    await page.__ctx.close();
  });

  test('azure-logs: search finds text with backslashes and quotes', async () => {
    const page = await azure({ bodies: { a: rec(RES_A, '2026-11-02T09:00:00Z', 'C', 'o', 'l', { path: 'C:\\temp\\a', msg: 'say "hi"' }) + '\n' + rec(RES_A, '2026-11-02T09:00:00Z', 'C', 'o', 'l') } });
    await azConnect(page); await azList(page); await azLoad(page);
    for (const q of ['C:\\temp', 'C:\\\\temp', 'say "hi"', 'say \\"hi\\"']) {
      await page.fill('#q', q);
      eq(await counts(page), '1 of 2 records', 'search for ' + q);
    }
    await page.__ctx.close();
  });

  test('azure-logs: a 600 MB blob is streamed, not read as empty', async () => {
    const page = await azure({ bodies: { big: 'x' }, init: () => {
      const real = window.fetch;
      window.fetch = (url, o) => {
        if (!String(url).includes('/big?')) return real(url, o);
        const enc = new TextEncoder(), blank = new Uint8Array(1048576).fill(32);
        blank[blank.length - 1] = 10;
        let i = 0;
        return Promise.resolve(new Response(new ReadableStream({ pull(c) {
          if (i++ < 600) return c.enqueue(blank);
          c.enqueue(enc.encode('{"time":"2026-11-02T09:00:00Z","operationName":"last"}'));
          c.close();
        } })));
      };
    } });
    await azConnect(page); await azList(page);
    await page.click('#loadAll');
    await page.waitForFunction(() => !document.getElementById('logsCard').hidden, null, { timeout: 60000 });
    eq(await page.locator('#records .op').count(), 1, 'records of the large blob');
    eq(await page.textContent('#records .op'), 'last', 'record at its end');
    await page.__ctx.close();
  });

  test('azure-logs: a large blob asks first and is left out of Load all', async () => {
    const page = await azure({ sizes: { [BLOBS[1]]: 200 * 1048576 } });
    await azConnect(page); await azList(page);
    await page.click('#loadAll');
    await page.waitForFunction(() => /1 large blob was left out/.test(document.getElementById('browseMsg').textContent));
    eq(page.seen.filter(u => u.pathname.endsWith('.json')).length, 1, 'blobs downloaded by Load all');
    const btn = page.locator('#blobs li:nth-child(2) button');
    await btn.click();
    assert(/200 MB/.test(await page.textContent('#browseMsg')), 'warning with the size');
    eq(page.seen.filter(u => u.pathname.endsWith('.json')).length, 1, 'downloaded before the second click');
    await btn.click();
    await page.waitForFunction(() => /2 of 2/.test(document.getElementById('recordCount').textContent));
    await page.__ctx.close();
  });

  test('azure-logs: every page of containers is listed', async () => {
    const page = await azure({ containerPages: [['c-one'], ['c-two'], ['c-three']] });
    await azConnect(page);
    eq(await page.textContent('#connectMsg'), 'Connected; 3 containers found.', 'containers');
    eq(await page.locator('#containerSel option').count(), 4, 'options, with the one for typing');
    await page.__ctx.close();
  });

  test('azure-logs: JSON arrays and Storage Analytics lines are parsed', async () => {
    const line = '2.0;2019-02-25T20:06:55.9794046Z;ListBlobs;OAuthSuccess;200;250;46;bearer;samples;samples;blob;"https://samples.blob.core.windows.net/c?restype=container&amp;comp=list";"/samples/c";470b9e55;0;200.59.21.176:52659;2018-03-28;2682;0;295;5184;0;;;""0x8D15"";;;"Mozilla/5.0 (Windows NT 10.0; Win64)";;"e598"';
    const page = await azure({ bodies: { log: line }, containers: [] });
    const r = await page.evaluate(line => {
      const p = window.azureLogs.parseRecords;
      return { one: p('[{"a":1},{"b":2}]'), pretty: p('[\n{"a":1},\n{"b":2}\n]'), wrapped: p('{\n "records": [\n  {"a":1}\n ]\n}'), logs: p(line + '\n1.0;x') };
    }, line);
    eq(r.one.records.length, 2, 'one-line array');
    eq(r.pretty.records.length + '/' + r.pretty.bad, '2/0', 'array over several lines');
    eq(r.wrapped.records.length + '/' + r.wrapped.bad, '1/0', 'pretty-printed records object');
    eq(r.logs.records.length + '/' + r.logs.bad, '1/1', 'storage lines');
    const s = r.logs.records[0];
    eq([s.operationName, s.resultType, s.resultSignature, s.requestUrl, s.etag, s.userAgent].join('|'),
      'ListBlobs|OAuthSuccess|200|https://samples.blob.core.windows.net/c?restype=container&comp=list|0x8D15|Mozilla/5.0 (Windows NT 10.0; Win64)', 'storage fields');
    await azConnect(page);
    await page.fill('#containerName', '$logs');
    await azList(page); await azLoad(page);
    eq(await page.textContent('#records .time'), '2019-02-25 20:06:55 UTC', 'time of a $logs record');
    await page.__ctx.close();
  });

  test('azure-logs: an open record stays open when a blob loads or the language changes', async () => {
    const page = await azure();
    await azConnect(page); await azList(page);
    await page.click('#blobs li:nth-child(1) button');
    await page.click('#records summary');
    await page.waitForSelector('#records pre');
    const open = () => page.$$eval('#records details[open]', e => e.map(d => d.querySelector('.op').textContent + ':' + !!d.querySelector('pre')).join());
    await page.click('#blobs li:nth-child(2) button');
    await page.waitForFunction(() => document.querySelectorAll('#records li').length === 2);
    eq(await open(), 'op9:true', 'after another blob');
    await page.click('#langToggle');
    eq(await open(), 'op9:true', 'after a language switch');
    await page.__ctx.close();
  });

  test('azure-logs: a SAS URL of another account, cloud or endpoint stops before any request', async () => {
    const url = host => 'https://' + host + '/c-one?' + SAS;
    for (const [typed, sas, want] of [
      [ACCOUNT, url('other9.blob.core.windows.net'), /acct1.*other9/],
      [ACCOUNT, url('acct1.blob.core.chinacloudapi.cn'), /chinacloudapi\.cn.*public Azure cloud/],
      ['', url('acct1.blob.core.chinacloudapi.cn'), /chinacloudapi\.cn/],
      [ACCOUNT, 'acct1.blob.core.usgovcloudapi.net/c-one?' + SAS, /usgovcloudapi\.net/],
      [ACCOUNT, url('acct1-secondary.blob.core.windows.net'), /secondary/],
      ['acct1-secondary', SAS, /secondary/],
      [ACCOUNT, url('acct1.blob.core.windows.net').replace('c-one', '%E0%A4'), /URL is damaged/],
      [ACCOUNT, SAS.replace('%3D%3D', '%3'), /percent code/],
      ['averyveryverylongaccountname', SAS, /3 to 24/],
    ]) {
      const page = await azure();
      await page.fill('#account', typed);
      await page.fill('#sas', sas);
      await page.click('#connect');
      await page.waitForTimeout(150);
      const msg = await page.textContent('#connectMsg');
      const name = typed + ' + ' + sas.slice(0, 50);
      eq(page.seen.length, 0, 'requests sent for ' + name);
      assert(want.test(msg), 'message for ' + name + ': ' + msg);
      eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
      await page.__ctx.close();
    }
  });

  test('azure-logs: quoted tokens and http:// URLs connect, over https', async () => {
    for (const sas of ['"' + SAS + '"', "'?" + SAS + "'", 'http://acct1.blob.core.windows.net/?' + SAS, 'acct1.blob.core.windows.net/?' + SAS]) {
      const page = await azure();
      await page.fill('#account', ACCOUNT);
      await page.fill('#sas', sas);
      await page.click('#connect');
      await page.waitForSelector('#browseCard:not([hidden])');
      eq(page.seen[0].protocol + page.seen[0].hostname, 'https:acct1.blob.core.windows.net', 'request');
      eq(page.seen[0].searchParams.get('sig'), decodeURIComponent(SIG), 'signature sent for ' + sas.slice(0, 20));
      await page.__ctx.close();
    }
  });

  test('azure-logs: focus ring and field borders reach 3:1 in both themes', async () => {
    for (const scheme of ['light', 'dark']) {
      const page = await open('/azure-logs/index.html?lang=en', { scheme });
      const r = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement), hex = n => css.getPropertyValue(n).trim();
        const lum = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
        const out = {};
        for (const f of ['--focus', '--control-border']) for (const b of ['--bg', '--surface']) out[f + b] = /^#[0-9a-f]{6}$/i.test(hex(f)) ? ratio(hex(f), hex(b)) : 0;
        const probe = document.createElement('i'); probe.style.color = 'var(--control-border)'; document.body.append(probe);
        return { out, border: getComputedStyle(document.getElementById('sas')).borderTopColor, want: getComputedStyle(probe).color };
      });
      for (const [k, v] of Object.entries(r.out)) assert(v >= 3, scheme + ' ' + k + ' is ' + v.toFixed(2) + ':1');
      eq(r.border, r.want, 'field border colour');
      await page.__ctx.close();
    }
  });

  test('azure-logs: landmarks, named sections, focusable scroll areas, isolated Latin', async () => {
    const page = await azure({ lang: 'fa' });
    eq(await page.locator('main').count(), 1, 'main');
    await azConnect(page); await azList(page); await azLoad(page);
    await page.click('#records summary');
    await page.waitForSelector('#records pre');
    const r = await page.evaluate(() => ({
      unnamed: [...document.querySelectorAll('section')].filter(s => !s.getAttribute('aria-label') && !document.getElementById(s.getAttribute('aria-labelledby'))?.textContent).length,
      pres: [...document.querySelectorAll('pre')].map(p => p.tabIndex + (p.getAttribute('aria-label') ? '' : ' unnamed')).join(),
      paths: [...document.querySelectorAll('ol[data-lang="fa"] bdi[dir="ltr"]')].map(b => b.textContent).join('|'),
    }));
    eq(r.unnamed, 0, 'sections without a name');
    eq(r.pres, '0,0,0', 'pre areas');
    for (const p of ['Settings', 'Resource sharing (CORS)', 'file://']) assert(r.paths.includes(p), p + ' not isolated');
    await page.__ctx.close();
  });

  test('azure-logs: a connection error is tied to its field', async () => {
    const page = await open('/azure-logs/index.html?lang=en', { before: p => mockAzure(p) });
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS.replace(SIG, 'd3Jvbmc%3D'));
    await page.click('#connect');
    await page.waitForFunction(() => /signature was not accepted/.test(document.getElementById('connectMsg').textContent));
    eq(await page.getAttribute('#sas', 'aria-invalid'), 'true', 'aria-invalid');
    assert((await page.getAttribute('#sas', 'aria-describedby') || '').includes('connectMsg'), 'aria-describedby');
    await page.click('#langToggle');
    assert(/[\u0600-\u06FF]/.test(await page.textContent('#connectMsg')), 'error lost or untranslated after a language switch');
    await page.fill('#sas', 'x');
    eq(await page.getAttribute('#sas', 'aria-invalid'), null, 'cleared on typing');
    await page.__ctx.close();
  });

  test('azure-logs: focus after connecting (failure, success) and disconnecting', async () => {
    let page = await open('/azure-logs/index.html?lang=en', { before: p => mockAzure(p) });
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS.replace(SIG, 'd3Jvbmc%3D'));
    await page.focus('#connect'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => /signature/.test(document.getElementById('connectMsg').textContent));
    eq(await active(page), 'sas', 'after a failed connect');
    await page.fill('#sas', SAS);
    await page.focus('#connect'); await page.keyboard.press('Enter');
    await page.waitForSelector('#browseCard:not([hidden])');
    eq(await active(page), 'containerSel', 'after connect');
    await page.focus('#disconnect'); await page.keyboard.press('Enter');
    eq(await active(page), 'account', 'after disconnect');
    await page.__ctx.close();
  });

  test('azure-logs: focus after List, Next page, Load and Load all', async () => {
    const page = await azure({ marker: 'M' });
    await azConnect(page);
    await page.focus('#list'); await page.keyboard.press('Enter');
    await page.waitForSelector('#blobs li'); await page.waitForTimeout(50);
    eq(await active(page), 'list', 'after List');
    page.bodies['third'] = rec(RES_B, '2026-11-02T11:00:00Z', 'Cat', 'op11', 'Info');
    await page.focus('#more'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#blobs li').length === 3); await page.waitForTimeout(50);
    eq(await page.evaluate(() => [...document.querySelectorAll('#blobs button')].indexOf(document.activeElement)), 2, 'first new blob after the last page');
    await page.focus('#blobs button'); await page.keyboard.press('Enter');
    await page.waitForSelector('#records li'); await page.waitForTimeout(50);
    eq(await page.evaluate(() => [...document.querySelectorAll('#blobs button')].indexOf(document.activeElement)), 0, 'after Load');
    await page.focus('#loadAll'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#records li').length === 3); await page.waitForTimeout(50);
    eq(await active(page), 'logsTitle', 'after Load all');
    await page.__ctx.close();
  });

  test('azure-logs: focus after a resource chip and Next on the last page of records', async () => {
    const page = await azure({ bodies: { a: Array.from({ length: 150 }, (_, i) => rec(RES_A, '2026-11-02T09:00:00Z', 'Cat', 'op' + i, 'Info')).join('\n') } });
    await azConnect(page); await azList(page); await azLoad(page);
    await page.focus('.res-chip:nth-child(2)'); await page.keyboard.press('Enter'); await page.waitForTimeout(50);
    eq(await page.evaluate(() => document.activeElement.matches('.res-chip:nth-child(2)[aria-pressed="true"]')), true, 'chip focused');
    await page.focus('#next'); await page.keyboard.press('Enter'); await page.waitForTimeout(50);
    eq(await page.textContent('#pageInfo'), 'Page 2 of 2', 'page');
    eq(await active(page), 'next', 'after Next on the last page');
    await page.keyboard.press('Enter');
    eq(await page.textContent('#pageInfo'), 'Page 2 of 2', 'Next does nothing there');
    await page.__ctx.close();
  });

  test('azure-logs: the language switch updates ?lang= when it is there', async () => {
    const page = await open('/azure-logs/index.html?lang=en&x=1#h');
    await page.click('#langToggle');
    eq(page.url(), base + '/azure-logs/index.html?lang=fa&x=1#h', 'URL');
    await page.reload();
    eq(await page.getAttribute('html', 'lang'), 'fa', 'language after a reload');
    await page.goto(base + '/azure-logs/index.html');
    await page.click('#langToggle');
    eq(page.url(), base + '/azure-logs/index.html', 'no parameter added');
    await page.__ctx.close();
  });

  test('azure-logs: an embedded tool reports tools:dirty to its parent', async () => {
    const page = await open('/index.html', { before: p => mockAzure(p) });
    await page.evaluate(() => {
      window.__dirty = [];
      addEventListener('message', e => { if (e.data?.type === 'tools:dirty') window.__dirty.push(e.data.dirty); });
      const f = document.createElement('iframe');
      f.src = 'azure-logs/index.html?lang=en';
      f.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:99';
      document.body.append(f);
    });
    const frame = page.frameLocator('iframe[src^="azure-logs"]');
    await frame.locator('#account').fill(ACCOUNT);
    await frame.locator('#sas').fill(SAS);
    await frame.locator('#connect').click();
    await frame.locator('#list').click();
    await frame.locator('#loadAll').click();
    await frame.locator('#records li').first().waitFor({ timeout: 5000 });
    eq(await page.evaluate(() => JSON.stringify(window.__dirty)), '[true]', 'after connecting and loading');
    await frame.locator('#disconnect').click();
    await page.waitForTimeout(100);
    eq(await page.evaluate(() => JSON.stringify(window.__dirty)), '[true,false]', 'after disconnecting');
    await page.__ctx.close();
  });

  test('azure-logs on a phone: help closed, connect form on the first screen, 16px fields', async () => {
    for (const lang of ['fa', 'en']) {
      const page = await azure({ width: 390, lang });
      eq(await page.$eval('#help', d => d.open), false, 'help open');
      const box = await page.locator('#connect').boundingBox();
      assert(box.y + box.height < 844, 'Connect at ' + box.y + 'px');
      const small = await page.$$eval('input, select', els => els.filter(e => parseFloat(getComputedStyle(e).fontSize) < 16).map(e => e.id).join());
      eq(small, '', 'fields under 16px');
      await page.__ctx.close();
    }
  });

  test('azure-logs: no horizontal scroll with 200% text or at 320px', async () => {
    for (const lang of ['fa', 'en']) for (const [width, zoom] of [[390, 200], [320, 200], [1280, 200], [320, 100]]) {
      // A long state text ("120 records, 1 unreadable line") is what pushed the row out.
      const bodies = { [BLOBS[0]]: Array(120).fill(rec(RES_A, '2026-11-02T09:00:00Z', 'Cat', 'op', 'Info')).join('\n') + '\nbad' };
      const page = await azure({ width, lang, marker: 'M', bodies });
      await page.addStyleTag({ content: 'html { font-size: ' + zoom + '% }' });
      await page.evaluate(() => { document.getElementById('help').open = true; });
      await azConnect(page); await azList(page); await azLoad(page);
      await noHScroll(page).catch(e => { throw new Error(lang + ' ' + width + 'px ' + zoom + '%: ' + e.message); });
      await page.__ctx.close();
    }
  });

  test('azure-logs: singular counts, and blob rows in columns', async () => {
    const page = await azure({ lang: 'fa', bodies: { [BLOBS[0]]: rec(RES_A, '2026-11-02T09:00:00Z', 'C', 'o', 'l') + '\nbad', short: Array(1500).fill('{"a":1}').join('\n') } });
    await azConnect(page); await azList(page); await azLoad(page);
    for (const cls of ['name', 'meta', 'state']) {
      const xs = await page.$$eval('#blobs .' + cls, els => [...new Set(els.map(e => Math.round(e.getBoundingClientRect().right)))]);
      eq(xs.length, 1, 'start edges of ' + cls + ': ' + xs.join(', '));
    }
    await page.click('#langToggle');
    assert(/(^|\D)1 record · 1 unreadable line(?!s)/.test(await page.textContent('#blobs li')), 'row: ' + await page.textContent('#blobs li'));
    await page.fill('#prefix', 'short');
    await azList(page);
    eq(await page.textContent('#blobCount'), '1 blob listed', 'blob count');
    await page.__ctx.close();
  });

  // ---------- hardening (#24) ----------
  test('azure-logs keeps the token out of global scope and drops loads cut off by Disconnect', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const page = await open('/azure-logs/index.html?lang=en', { before: async p => {
      await mockAzure(p);
      // Blob bodies wait until the test lets them through, so Disconnect lands mid-load.
      await p.route(u => u.pathname.endsWith('PT1H.json'), async r => { await gate; r.fallback(); });
    } });
    eq(await page.evaluate(() => typeof conn), 'undefined', 'connection object reachable as a global');
    await page.fill('#account', ACCOUNT);
    await page.fill('#sas', SAS);
    await page.click('#connect');
    await page.waitForSelector('#browseCard:not([hidden])');
    await page.click('#list');
    await page.waitForFunction(() => document.querySelectorAll('#blobs li').length === 2);
    await page.click('#loadAll');
    await page.click('#disconnect');
    release();
    await page.waitForTimeout(500);
    eq(await page.isHidden('#logsCard'), true, 'records from before Disconnect shown');
    await page.__ctx.close();
  });

  test('tools ignore tools:lang from a parent on another origin', async () => {
    const other = base.replace('127.0.0.1', 'localhost');
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(other + '/index.html');
    for (const tool of ['pwd-gen', 'azure-logs', 'reader', 'time', 'json', 'subtitle-fixer', 'fa-font-picker']) {
      const res = await page.evaluate(async src => {
        const f = document.createElement('iframe');
        f.src = src;
        document.body.append(f);
        await new Promise(r => f.onload = r);
        f.contentWindow.postMessage({ type: 'tools:lang', lang: 'fa' }, '*');
        await new Promise(r => setTimeout(r, 300));
        return f.contentWindow.location.href; // throws if cross-origin, so read lang another way
      }, base + '/' + tool + '/index.html?lang=en').catch(e => 'cross-origin');
      eq(res, 'cross-origin', 'frame should be cross-origin');
      const frame = page.frames().find(f => f.url().startsWith(base + '/' + tool + '/'));
      eq(await frame.evaluate(() => document.documentElement.lang), 'en', tool + ' switched language for a foreign parent');
    }
    await context.close();
  });

  // ---------- reader ----------
  async function markdownPage(text) {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify, null, { timeout: 5000 });
    await page.check('#markdown');
    await page.fill('#input', text);
    return page;
  }

  test('reader renders Markdown with its pinned libraries, a table ending before a numbered list', async () => {
    const page = await markdownPage('# Title\n\n| a |\n|---|\n| 1 |\n2. item');
    eq(await page.textContent('#out h1'), 'Title', 'heading');
    eq(await page.locator('#out tbody tr').count(), 1, 'table rows');
    eq(await page.textContent('#out ol li'), 'item', 'numbered list after the table');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('reader strips scripts, styles and forms from pasted Markdown', async () => {
    // Each block is mostly prose, or the reader would show it as a code block.
    const lead = 'Here is a part of the message that somebody pasted into the chat for us to read ';
    const page = await markdownPage(['<img src="x" onerror="window.__xss=1">', '<script>window.__xss=2</script>',
      '<style>body{color:red}</style>', '<form><input></form>', '[go](javascript:window.__xss=3)']
      .map(html => lead + lead + html).join('\n\n'));
    eq(await page.locator('#out pre').count(), 0, 'blocks shown as code');
    eq(await page.locator('#out img').count(), 1, 'the image itself stays');
    eq(await page.locator('#out script, #out style, #out form, #out [onerror], #out a[href^="javascript"]').count(), 0, 'dangerous markup');
    await page.waitForTimeout(200);
    eq(await page.evaluate(() => window.__xss || 0), 0, 'injected code ran');
    await page.__ctx.close();
  });

  // What the text box becomes, without the page chrome around it.
  const render = async (page, text) => { await page.fill('#input', text); return page.innerHTML('#out'); };
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  test('reader keeps ordinary Markdown out of code blocks (#35)', async () => {
    const page = await markdownPage('');
    const prose = {
      contraction: "It's fine.", parentheses: '(See Figure 2.)', speech: '"Don\'t go," he said. "It\'s late."',
      'nested list': '- one\n    - two\n        - three', 'list paragraph': '1. First step\n\n   Explanation of the first step.\n\n2. Second step',
      'reference link': 'See [docs][1].\n\n[1]: https://example.com/a', details: '<details><summary>More</summary>hidden</details>',
      'table without outer pipes': 'Name | Age\n--- | ---\nAli | 30\nSara | 25', path: 'Home > Settings > Privacy', placeholders: 'Dear {name}, your order {id}',
      semicolons: 'red; green; blue; white', math: '$E=mc^2$ is known', 'colon at the end': 'if you need more than this, for example:',
      'Persian, indented': '    \u0633\u0644\u0627\u0645 \u062F\u0646\u06CC\u0627', 'tool name in prose': 'git commits.',
    };
    assert(Object.keys(prose).length > 10, 'no cases');
    const wrong = [];
    for (const [name, text] of Object.entries(prose)) if (/<pre/.test(await render(page, text))) wrong.push(name);
    eq(wrong.join(', '), '', 'shown as code');
    await render(page, prose['reference link']);
    eq(await page.getAttribute('#out a', 'href'), 'https://example.com/a', 'reference link target');
    await render(page, prose['table without outer pipes']);
    eq(await page.locator('#out tbody tr').count(), 2, 'table rows');
    await render(page, prose['nested list']);
    eq(await page.locator('#out li li li').count(), 1, 'third list level');
    await render(page, prose['list paragraph']);
    eq(await page.locator('#out ol').count(), 1, 'one list, not cut in two');
    await page.__ctx.close();
  });

  test('reader still fences loose code, and keeps blank lines inside fences (#35)', async () => {
    const page = await markdownPage('');
    const code = {
      python: 'def f(x):\n    return x + 1', call: 'print("Hello.")', imports: 'import os\nfrom sys import argv', js: 'const a = [1, 2];\nif (a) {\n  go();\n}',
      assignment: '$a = $b', powershell: 'Get-Process | Where-Object { $_.CPU -gt 5 }', shell: 'python3 run.py --all', json: '{\n  "a": 1,\n  "b": [2]\n}',
      xml: '<configuration>\n  <add key="a" value="b" />\n</configuration>', yaml: 'services:\n  web:\n    image: nginx',
    };
    const lost = [];
    for (const [name, text] of Object.entries(code)) {
      await render(page, text);
      const shown = await page.locator('#out pre').allTextContents();
      if (shown.length !== 1 || shown[0].trimEnd() !== text) lost.push(name + ' ' + JSON.stringify(shown));
    }
    eq(lost.join(' | '), '', 'not shown as code');
    await render(page, 'Ran terminal command: python3 a.py\n\nThen it ended.');
    eq(await page.textContent('#out p'), 'Ran terminal command:', 'label stays prose');
    await render(page, '```python\nimport os\n\n\ndef f():\n    pass\n```\n\nafter');
    eq(await page.textContent('#out pre'), 'import os\n\n\ndef f():\n    pass\n', 'blank lines in a fence');
    eq(await page.textContent('#out > p'), 'after', 'text after the fence');
    await page.__ctx.close();
  });

  test('reader changes Arabic letters in prose only, and remembers the choice (#35)', async () => {
    const YK = '\u0639\u0644\u064A \u0643\u062A\u0627\u0628', FIXED = '\u0639\u0644\u06CC \u06A9\u062A\u0627\u0628', ALI = '\u0639\u0644\u064A';
    const MAKSURA = '\u0645\u0633\u062A\u0634\u0641\u0649';
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    const url = 'https://ar.wikipedia.org/wiki/' + ALI;
    await page.fill('#input', YK + ' ' + MAKSURA + ' ' + url + ' `' + ALI + '`');
    eq(await page.textContent('#out p'), FIXED + ' ' + MAKSURA + ' ' + url + ' `' + ALI + '`', 'plain text');
    await page.check('#markdown');
    await page.fill('#input', '[' + ALI + '](' + url + ') ' + YK + ' `' + ALI + '`\n\n```\n' + ALI + '\n```');
    eq(decodeURI(await page.getAttribute('#out a', 'href')), url, 'link target');
    eq(await page.textContent('#out p code'), ALI, 'inline code');
    eq((await page.textContent('#out pre')).trim(), ALI, 'code block');
    assert((await page.textContent('#out p')).includes(FIXED), 'prose is still changed');
    await page.uncheck('#fixLetters');
    await page.goto('about:blank');
    await page.goto(base + '/reader/index.html?lang=en');
    eq(await page.isChecked('#fixLetters'), false, 'choice after a new visit');
    await page.__ctx.close();
  });

  test('reader directions and languages of mixed lines and lists (#35, #29)', async () => {
    const SALAM = '\u0633\u0644\u0627\u0645', CHIST = '\u0686\u06CC\u0633\u062A\u061F', GOFT = '\u06AF\u0641\u062A \u06A9\u0647';
    const page = await markdownPage('');
    await page.uncheck('#markdown');
    const lines = [['Say ' + SALAM + ' now', 'ltr'], ['Means ' + SALAM + ' in Persian', 'ltr'], ['The word means ' + SALAM, 'ltr'],
      ['Azure Reservation ' + CHIST, 'rtl'], ['Claude ' + GOFT + ' Azure Reservation Group', 'rtl'], [SALAM + ' Azure', 'rtl']];
    await page.fill('#input', lines.map(l => l[0]).join('\n'));
    const got = await page.$$eval('#out p', els => els.map(e => e.dir + ' ' + e.lang));
    eq(got.join(', '), lines.map(l => l[1] === 'rtl' ? 'rtl fa' : 'ltr en').join(', '), 'direction and lang');
    await page.check('#markdown');
    await page.fill('#input', '- English item here\n  - ' + (SALAM + ' ').repeat(8));
    eq((await page.$$eval('#out ul, #out li', els => els.map(e => e.dir + ' ' + e.lang))).join(', '), 'ltr en, ltr en, rtl fa, rtl fa', 'list, item, sub-list, sub-item');
    await page.__ctx.close();
  });

  test('reader shows text entered before its Markdown scripts arrive (#35)', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const page = await open('/index.html');
    await page.route('https://cdn.jsdelivr.net/**', async route => {
      await gate;
      route.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'text/javascript', body: fs.readFileSync(libFile(route.request().url())) });
    });
    await page.evaluate(() => localStorage.setItem('reader:markdown', '1'));
    await page.goto(base + '/reader/index.html?lang=en', { waitUntil: 'commit' });
    await page.waitForFunction(() => document.getElementById('langToggle') && document.getElementById('langToggle').textContent);
    await page.fill('#input', '# Title');
    eq(await page.textContent('#out'), '# Title', 'plain until then');
    assert(/still loading/.test(await page.textContent('#status')), 'says it is loading: ' + await page.textContent('#status'));
    release();
    await page.waitForSelector('#out h1', { timeout: 3000 });
    eq(await page.textContent('#status'), '', 'message gone');
    await page.__ctx.close();
  });

  test('reader shows the restored text after Back (#35)', async () => {
    const page = await open('/reader/index.html?lang=en');
    await page.fill('#input', 'kept text');
    await page.goto(base + '/pwd-gen/index.html');
    await page.goBack();
    await page.waitForFunction(() => document.getElementById('input').value === 'kept text', null, { timeout: 3000 });
    await page.waitForFunction(() => document.getElementById('out').textContent === 'kept text', null, { timeout: 3000 });
    await page.__ctx.close();
  });

  test('reader links open outside the page or not at all (#36)', async () => {
    const page = await markdownPage('[out](https://example.com/) [rel](../index.html) [frag](#x) <a href="https://example.com/b" target="_self">raw</a>');
    const links = await page.$$eval('#out a', els => els.map(a => [a.textContent, a.getAttribute('href'), a.target, /noopener/.test(a.rel)].join(' ')));
    eq(links.join(' | '), 'out https://example.com/ _blank true | rel   false | frag   false | raw https://example.com/b _blank true', 'links');
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#out a >> nth=0')]);
    await popup.close();
    await page.click('#out a >> nth=1');
    assert(page.url().includes('/reader/'), 'left the page: ' + page.url());
    await page.__ctx.close();
  });

  test('reader lets pasted HTML neither cover the page nor ask for input (#36)', async () => {
    // Mostly prose, or the old page showed it as a code block and hid the problem.
    const lead = 'Here is a part of the message that somebody pasted into the chat for us to read, and then some more of it. ';
    const page = await markdownPage(lead + '<a href="https://example.com/" style="position:fixed;inset:0;z-index:99">Session expired</a>\n\n' +
      lead + '<span class="ruler" id="ruler">a</span>\n\n' + lead + '<input type="password"><button>Sign in</button><textarea></textarea><dialog open>x</dialog>\n\n- [x] done');
    eq(await page.locator('#out [style], #out [id], #out .ruler').count(), 0, 'style, id or class kept');
    eq(await page.locator('#out button, #out textarea, #out dialog, #out input:not([type=checkbox])').count(), 0, 'fields kept');
    eq(await page.evaluate(() => !!document.elementFromPoint(5, 5).closest('#out')), false, 'pasted link covers the page');
    eq(await page.locator('#out input[type=checkbox]:disabled:checked').count(), 1, 'task checkbox stays');
    await page.__ctx.close();
  });

  test('reader loads remote images only after the button (#36)', async () => {
    const asked = [];
    const page = await markdownPage('');
    await page.route('https://img.example.com/**', r => { asked.push(r.request().url()); r.fulfill({ contentType: 'image/png', body: Buffer.from(PNG.split(',')[1], 'base64') }); });
    await page.fill('#input', '![pic](https://img.example.com/a.png) ![own](' + PNG + ')\n\n<svg><image href="https://img.example.com/b.png"/></svg>' +
      '<table background="https://img.example.com/c.png"><tr><td>x</td></tr></table><video poster="https://img.example.com/d.png"></video><img srcset="https://img.example.com/e.png 1x">');
    await page.waitForTimeout(400);
    eq(asked.join(), '', 'requests before the button');
    assert(await page.evaluate(() => document.querySelector('#out img[alt=own]').naturalWidth) === 1, 'embedded image shown at once');
    assert((await page.textContent('#images')).includes('img.example.com'), 'names the site');
    await page.click('#loadImages');
    await page.waitForFunction(() => document.querySelector('#out img[alt=pic]').naturalWidth === 1);
    eq(asked.join(), 'https://img.example.com/a.png', 'requests after the button');
    eq(await page.isHidden('#images'), true, 'button gone');
    await page.fill('#input', '![pic](https://img.example.com/a.png) and ![new](https://img.example.com/new.png)');
    await page.waitForTimeout(300);
    eq(asked.some(u => u.includes('new.png')), false, 'an image added later waits again');
    eq(await page.isVisible('#images'), true, 'button back');
    await page.__ctx.close();
  });

  test('reader brings cleared text back, by button and by Ctrl+Z (#36)', async () => {
    const page = await open('/reader/index.html?lang=en');
    await page.fill('#input', 'precious');
    await page.click('#clear');
    eq(await page.inputValue('#input'), '', 'cleared');
    await page.keyboard.press('Control+z');
    eq(await page.inputValue('#input'), 'precious', 'after Ctrl+Z');
    await page.click('#clear');
    await page.click('#undo');
    eq(await page.inputValue('#input'), 'precious', 'after the button');
    eq(await page.textContent('#out'), 'precious', 'shown again');
    eq(await page.isHidden('#undo'), true, 'button gone');
    await page.__ctx.close();
  });

  test('reader colours: text 4.5:1, focus ring and control borders 3:1, in every theme (#29, #31)', async () => {
    const lum = c => { const v = c.map(x => x / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const low = [];
    let checked = 0;
    for (const scheme of ['light', 'dark']) {
      const page = await open('/reader/index.html?lang=en', { scheme });
      const sets = await page.evaluate(() => {
        const read = el => Object.fromEntries(['bg', 'surface', 'code-bg', 'text', 'muted', 'accent', 'focus', 'control-border'].map(k => [k, getComputedStyle(el).getPropertyValue('--' + k).trim()]));
        const all = { page: read(document.documentElement) };
        document.getElementById('settingsToggle').click();
        for (const sw of document.querySelectorAll('.swatch:not(.auto)')) { sw.click(); all[sw.dataset.theme] = read(document.getElementById('out')); }
        return all;
      });
      eq(Object.keys(sets).length, 9, 'themes read');
      for (const [name, c] of Object.entries(sets)) {
        const pairs = [['text', 'surface', 4.5], ['text', 'code-bg', 4.5], ['muted', 'surface', 4.5], ['muted', 'code-bg', 4.5], ['accent', 'surface', 4.5], ['focus', 'surface', 3], ['focus', 'code-bg', 3]];
        if (name === 'page') pairs.push(['focus', 'bg', 3], ['control-border', 'bg', 3], ['control-border', 'surface', 3]);
        for (const [f, b, min] of pairs) {
          checked++;
          const hex = [c[f], c[b]];
          if (!hex.every(h => /^#[0-9a-f]{6}$/i.test(h))) { low.push(scheme + ' ' + name + ' ' + f + ' not opaque: ' + c[f]); continue; }
          const r = ratio(...hex.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))));
          if (r < min) low.push(scheme + ' ' + name + ' ' + f + '/' + b + ' ' + r.toFixed(2));
        }
      }
      const border = await page.$eval('#input', el => getComputedStyle(el).borderTopColor);
      eq(border, scheme === 'light' ? 'rgb(133, 133, 127)' : 'rgb(113, 113, 122)', 'text box border');
      await page.__ctx.close();
    }
    eq(checked, 2 * (9 * 7 + 3), 'pairs checked');
    eq(low.join(', '), '', 'too little contrast');
  });

  test('reader names task boxes, has <main>, and lets the keyboard reach only what scrolls (#29)', async () => {
    const page = await markdownPage('- [ ] buy milk\n\n```\n' + 'x'.repeat(300) + '\n```\n\n```\nshort\n```\n\n| ' + 'wide column | '.repeat(14) + '\n|' + '---|'.repeat(14) + '\n\nthe end\n\n| a |\n|---|\n| 1 |');
    eq(await page.getAttribute('#out input', 'aria-label'), 'buy milk', 'checkbox name');
    eq(await page.locator('main #out').count(), 1, '<main>');
    await page.waitForFunction(() => document.querySelectorAll('#out [tabindex="0"]').length > 0, null, { timeout: 3000 });
    eq((await page.$$eval('#out [tabindex="0"]', els => els.map(e => e.getAttribute('aria-label')))).join(), 'Code,Table', 'scroll areas in the Tab order');
    await page.__ctx.close();
  });

  test('reader font and theme groups are one Tab stop with arrow keys (#31)', async () => {
    const page = await open('/reader/index.html?lang=en');
    await page.click('#settingsToggle');
    eq(await page.locator('[role=radio][tabindex="0"]').count(), 2, 'Tab stops');
    await page.focus('[data-font=vazirmatn]');
    await page.keyboard.press('ArrowRight');
    const at = () => page.evaluate(() => { const d = document.activeElement.dataset; return (d.font || d.theme) + ' ' + document.activeElement.getAttribute('aria-checked'); });
    eq(await at(), 'naskh true', 'right arrow');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    eq(await at(), 'amiri true', 'wraps around');
    await page.click('#langToggle');
    await page.focus('.swatch.auto');
    await page.keyboard.press('ArrowLeft');
    eq(await at(), 'white true', 'left is forward in Persian');
    // The selected swatch shows a focus ring that its selection does not replace.
    const ring = await page.$eval('.theme-white', el => getComputedStyle(el).outlineColor);
    await page.keyboard.press('Tab');
    const unfocused = await page.$eval('.theme-white', el => getComputedStyle(el).outlineStyle);
    eq(ring, 'rgb(47, 111, 94)', 'ring colour');
    eq(unfocused, 'none', 'outline is for focus only');
    await page.__ctx.close();
  });

  test('reader focus view keeps the exit button off the text and hands the focus over (#32)', async () => {
    const page = await open('/reader/index.html?lang=en', { width: 390 });
    await page.fill('#input', Array(80).fill('A line of text to read.').join('\n'));
    await page.focus('#focusOn');
    await page.keyboard.press('Enter');
    eq(await page.evaluate(() => document.activeElement.id), 'focusOff', 'focus in');
    const [button, text] = [await page.locator('#focusOff').boundingBox(), await page.locator('#out p').first().boundingBox()];
    assert(text.y >= button.y + button.height, 'first line at ' + text.y + ', button ends at ' + (button.y + button.height));
    await page.keyboard.press('Escape');
    eq(await page.evaluate(() => document.activeElement.id), 'focusOn', 'focus back');
    await page.__ctx.close();
  });

  test('reader ruler works with the keyboard and stays after a tap (#32)', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('reader:settings', JSON.stringify({ ruler: true })));
    await page.goto(base + '/reader/index.html?lang=en');
    await page.fill('#input', Array(60).fill('A line of text to read.').join('\n'));
    const box = await page.locator('#out').boundingBox();
    await page.touchscreen.tap(box.x + 80, box.y + 60);
    await page.waitForTimeout(150);
    eq(await page.isVisible('#ruler'), true, 'after a tap');
    await page.touchscreen.tap(box.x + 80, box.y - 12);
    eq(await page.isVisible('#ruler'), false, 'after a tap outside');
    await page.focus('#focusOn');
    for (let i = 0; i < 4 && await page.evaluate(() => document.activeElement.id) !== 'out'; i++) await page.keyboard.press('Tab');
    eq(await page.evaluate(() => document.activeElement.id), 'out', 'text reachable with Tab');
    const top = () => page.evaluate(() => document.getElementById('ruler').getBoundingClientRect().top + scrollY);
    const first = await top();
    for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowDown');
    assert(Math.abs(await top() - first - 30 * 40) < 2, '30 lines down moved it ' + (await top() - first) + 'px');
    const r = await page.locator('#ruler').boundingBox();
    assert(r.y >= 0 && r.y + r.height <= 844, 'off the screen at ' + r.y);
    await context.close();
  });

  test('reader messages stay, fit the device, and the empty box follows the page (#32)', async () => {
    const page = await open('/reader/index.html?lang=fa', { init: () => { navigator.clipboard.readText = () => Promise.reject(new Error('denied')); } });
    eq(await page.$eval('#input', el => getComputedStyle(el).direction), 'rtl', 'empty Persian box');
    await page.click('#langToggle');
    await page.click('#paste');
    await page.waitForFunction(() => /Ctrl\+V/.test(document.getElementById('status').textContent));
    await page.waitForTimeout(3300);
    assert(/Ctrl\+V/.test(await page.textContent('#status')), 'message vanished');
    await page.fill('#input', 'x');
    eq(await page.textContent('#status'), '', 'gone once text is there');
    await page.__ctx.close();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    const phone = await context.newPage();
    await phone.addInitScript(() => { navigator.clipboard.readText = () => Promise.reject(new Error('denied')); });
    await phone.goto(base + '/reader/index.html?lang=en');
    await phone.click('#paste');
    await phone.waitForFunction(() => document.getElementById('status').textContent);
    assert(!/Ctrl/.test(await phone.textContent('#status')), 'names a key on a phone');
    const small = await phone.$$eval('button, .check', els => els.filter(e => e.offsetParent && e.getBoundingClientRect().height < 44).map(e => e.id || e.textContent.trim()));
    eq(small.join(), '', 'targets under 44px');
    await context.close();
  });

  test('reader scrolls without animation when motion is reduced (#29)', async () => {
    const page = await open('/reader/index.html?lang=en', { init: () => {
      navigator.clipboard.readText = () => Promise.resolve('pasted');
      Element.prototype.scrollIntoView = function (o) { window.__scroll = o.behavior || 'auto'; };
    } });
    await page.click('#paste');
    await page.waitForFunction(() => window.__scroll);
    eq(await page.evaluate(() => window.__scroll), 'smooth', 'by default');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => { window.__scroll = null; });
    await page.click('#paste');
    await page.waitForFunction(() => window.__scroll);
    eq(await page.evaluate(() => window.__scroll), 'auto', 'with reduced motion');
    await page.__ctx.close();
  });

  test('reader language switch updates ?lang= only when it is there', async () => {
    const page = await open('/reader/index.html?lang=en&x=1#h');
    await page.click('#langToggle');
    assert(page.url().endsWith('?lang=fa&x=1#h'), 'URL: ' + page.url());
    await page.reload();
    eq(await page.getAttribute('html', 'lang'), 'fa', 'after a reload');
    await page.goto(base + '/reader/index.html');
    await page.click('#langToggle');
    assert(page.url().endsWith('/reader/index.html'), 'parameter added: ' + page.url());
    await page.__ctx.close();
  });

  test('reader tells its tab whether it holds text', async () => {
    const page = await open('/index.html');
    await page.evaluate(src => {
      window.__dirty = [];
      window.addEventListener('message', e => { if (e.data && e.data.type === 'tools:dirty') window.__dirty.push(e.data.dirty); });
      const f = document.createElement('iframe');
      f.src = src;
      document.body.append(f);
      return new Promise(r => { f.onload = r; });
    }, base + '/reader/index.html?lang=en');
    const frame = page.frames().find(f => f.url().includes('/reader/'));
    const set = text => frame.evaluate(v => { const el = document.getElementById('input'); el.value = v; el.dispatchEvent(new Event('input')); }, text);
    for (const text of ['a', 'ab', '', ' ']) await set(text);
    await page.waitForTimeout(200);
    eq(JSON.stringify(await page.evaluate(() => window.__dirty)), '[true,false,true]', 'messages');
    await page.__ctx.close();
  });

  test('reader task boxes follow the reading theme, not the page theme', async () => {
    const page = await open('/reader/index.html?lang=en', { scheme: 'dark' });
    await page.click('#settingsToggle');
    const schemes = {};
    for (const theme of ['white', 'cream', 'sepia', 'grey', 'mint', 'sky', 'dark', 'black']) {
      await page.click('.theme-' + theme + '.swatch');
      schemes[theme] = await page.$eval('#out', el => getComputedStyle(el).colorScheme);
    }
    eq(Object.values(schemes).join(), 'light,light,light,light,light,light,dark,dark', 'colour scheme');
    await page.__ctx.close();
  });

  // ---------- json ----------
  async function jsonPage(text, opts = {}) {
    const page = await open('/json/index.html?lang=' + (opts.lang || 'en'), opts);
    if (text !== undefined) await page.fill('#input', text);
    return page;
  }
  const jsonDrop = (page, files) => page.evaluate(list => {
    const dt = new DataTransfer();
    for (const [name, data] of list) dt.items.add(new File([typeof data === 'string' ? data : new Uint8Array(data)], name));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, files);
  const jsonRows = page => page.$$eval('#tree [role=treeitem]', els => els.map(e => e.textContent));
  const jsonText = async (page, indent) => {
    await page.check('input[name=view][value=text]');
    await page.check('input[name=indent][value="' + indent + '"]');
    return page.textContent('#text');
  };

  test('json formats like JSON.stringify, with 2 or 4 spaces or minified', async () => {
    const value = { a: [1, -2.5, { b: null }], empty: {}, list: [], 'quote"d': 'line\nbreak \u0633\u0644\u0627\u0645', t: true, deep: [[[]], [[1]]] };
    const page = await jsonPage(JSON.stringify(value));
    for (const n of [2, 4, 0]) eq(await jsonText(page, n), JSON.stringify(value, null, n), 'indent ' + n);
    eq(await page.evaluate(() => jsonTool.format(jsonTool.parse(' "x" ').doc, 2).text), '"x"', 'a bare value');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('json accepts and refuses the same texts as JSON.parse', async () => {
    const page = await jsonPage();
    const r = await page.evaluate(() => {
      const texts = ['0', '-0', '01', '1.', '.5', '+1', '1e5', '1E-2', '1e', '-', 'NaN', 'nul', 'nulll', '""', '"a', '"\\x"', '"\\u12G4"', '"\\u0041"', '"\t"',
        '[]', '[', ']', '[1', '[1,]', '[,1]', '[1,,2]', '[1 2]', '{}', '{', '}', '{"a"}', '{"a":}', '{"a":1,}', '{,}', '{a:1}', "{'a':1}", '{"a":1 "b":2}', '{"a" 1}', '{1:2}',
        '[1}', '{"a":[1,{"b":[]}]}', '1 2', '[1]]', '/*x*/1', '[1]//', 'true', ' \r\n\t[ 1 ] ', '\u00a01', '{"__proto__":1}', '"\\', '"\\u', '1true', '-01', '[1.5.2]', '["a""b"]'];
      const wrong = texts.filter(s => {
        let ok = true;
        try { JSON.parse(s); } catch (e) { ok = false; }
        return ok !== !!jsonTool.parse(s).doc;
      });
      return { n: texts.length, wrong };
    });
    assert(r.n > 40, 'texts compared');
    eq(JSON.stringify(r.wrong), '[]', 'judged differently');
    await page.__ctx.close();
  });

  test('json names the line, the column and the problem', async () => {
    const page = await jsonPage();
    const cases = [
      ['{\n  "a": 1,\n  "b" 2\n}', /^Line 3, column 7: expected : after the key but found 2/],
      ['{"a": 1,\n}', /^Line 1, column 8: there must be no , after the last item/],
      ['[1 2]', /^Line 1, column 4: expected , or \] but found 2/],
      ['{\n"a": [1', /^Line 2, column 8: the text ends, but the \[ opened on line 2/],
      ['{"a": None}', /^Line 1, column 7: None is not a JSON value/],
      ["{'a': 1}", /^Line 1, column 2: strings and keys need "/],
      ['["\u{1F600}", x]', /^Line 1, column 7: x is not/],
      ['["abc\n"]', /^Line 1, column 2: the string that starts here/],
      ['[\u00a01]', /^Line 1, column 2: expected a value but found U\+00A0/],
      ['{"a":1} {"a":2}', /^Line 1, column 9: the JSON value is complete/],
      ['{"a":1}\n{"a":2\n{"a":3}\n', /^Line 2, column 7: this line ends before its record/],
    ];
    for (const [text, want] of cases) {
      await page.fill('#input', text);
      const got = await page.textContent('#errorText');
      assert(want.test(got), JSON.stringify(text) + ' gives: ' + got);
      eq(await page.isVisible('#result'), false, 'result shown for invalid input');
    }
    await page.fill('#input', cases[0][0]);
    eq(await page.textContent('#errorCode mark'), '2', 'marked character');
    await page.click('#goError');
    eq(await page.evaluate(() => { const i = document.getElementById('input'); return i.value.slice(i.selectionStart, i.selectionEnd) + (document.activeElement === i); }), '2true', 'selection');
    await page.click('#langToggle');
    assert(/^\u062e\u0637 \u06f3/.test(await page.textContent('#errorText')), 'Persian error: ' + await page.textContent('#errorText'));
    await page.fill('#input', '{"a":1}');
    eq(await page.isVisible('#error'), false, 'error left after a fix');
    await page.__ctx.close();
  });

  test('json keeps large numbers and repeated keys, and says so', async () => {
    const src = '{"id":12345678901234567890,"pi":3.14159265358979323846,"id":1.0,"e":1e400,"x":{"id":1},"\\u0069d":2}';
    const page = await jsonPage(src);
    const notes = await page.$$eval('#notes li span', els => els.map(e => e.textContent));
    eq(notes.length, 2, 'notes');
    assert(/^3 numbers are/.test(notes[0]) && /^2 keys are repeated/.test(notes[1]), notes.join(' | '));
    eq(await jsonText(page, 0), src, 'minified text');
    const out = await jsonText(page, 2);
    assert(out.includes('12345678901234567890') && out.includes('1.0,') && out.match(/"id"/g).length === 3, out);
    await page.click('#notes li:nth-child(2) button');
    eq(await page.getAttribute('#tree [aria-selected=true]', 'aria-posinset'), '3', 'Show goes to the repeated key');
    const r = await page.evaluate(() => ['9007199254740993', '9007199254740992', '0.1', '1.50000000000000000', '100000000000000000000000', '1e2', '0.30000000000000004', '-0', '5e-400', '0e999'].map(jsonTool.inexact).map(Number).join(''));
    eq(r, '1000000010', 'inexact');
    await page.fill('#input', '{"id":1,"x":{"id":2}}');
    eq(await page.$$eval('#notes li', e => e.length), 0, 'notes on harmless input');
    await page.__ctx.close();
  });

  test('json reads JSON Lines and minifies them to one record per line', async () => {
    const page = await jsonPage('{"a": 1}\r\n\n{"a": [2, 3]}\n"x"\n');
    assert(/^JSON Lines · 3 records/.test(await page.textContent('#summary')), await page.textContent('#summary'));
    assert((await jsonRows(page))[0].startsWith('#1'), 'record numbers');
    eq(await jsonText(page, 0), '{"a":1}\n{"a":[2,3]}\n"x"', 'minified');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    eq(dl.suggestedFilename(), 'data.min.jsonl', 'file name');
    eq(fs.readFileSync(await dl.path(), 'utf8'), '{"a":1}\n{"a":[2,3]}\n"x"\n', 'file');
    await page.__ctx.close();
  });

  test('json copies and downloads in the chosen format, and reports a refused copy', async () => {
    const page = await jsonPage('{"a":{"b c":[10,"x\\ny"]}}', { init: () => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async s => { if (window.__deny) throw new Error('no'); window.__copied = s; } } });
    } });
    const copied = () => page.evaluate(() => window.__copied);
    await page.check('input[name=indent][value="4"]');
    await page.click('#copy');
    eq(await copied(), JSON.stringify({ a: { 'b c': [10, 'x\ny'] } }, null, 4), 'copy');
    await page.click('#tree [aria-level="4"] >> nth=1');
    await page.click('#copyPath');
    eq(await copied(), '$.a["b c"][1]', 'path');
    await page.click('#copyValue');
    eq(await copied(), 'x\ny', 'value');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    eq(dl.suggestedFilename(), 'data.formatted.json', 'file name');
    await page.evaluate(() => { window.__deny = true; });
    await page.click('#copy');
    assert(/did not allow/.test(await page.textContent('#resultStatus')), 'refused copy');
    await page.__ctx.close();
  });

  test('json opens and drops files, UTF-16 too, and refuses what is not text', async () => {
    const page = await jsonPage();
    await page.setInputFiles('#file', { name: 'a.json', mimeType: 'application/json', buffer: Buffer.from('\ufeff{"a":1}') });
    await page.waitForSelector('#result:not([hidden])');
    eq(await page.inputValue('#input'), '{"a":1}', 'opened');
    await jsonDrop(page, [['b.json', [...Buffer.from('\ufeff{"b":"\u0633"}', 'utf16le')]]]);
    await page.waitForFunction(() => document.getElementById('input').value.includes('"b"'));
    eq(await page.inputValue('#input'), '{"b":"\u0633"}', 'UTF-16');
    await page.click('#undo');
    eq(await page.inputValue('#input'), '{"a":1}', 'the text before the drop comes back');
    await jsonDrop(page, [['c.json', [0x7b, 0x22, 0xe9, 0x22]]]);
    await page.waitForFunction(() => /not UTF-8/.test(document.getElementById('status').textContent));
    eq(await page.inputValue('#input'), '{"a":1}', 'text kept after a refused file');
    await page.click('#clear');
    eq(await page.inputValue('#input'), '', 'cleared');
    await page.click('#undo');
    eq(await page.inputValue('#input'), '{"a":1}', 'brought back');
    await page.__ctx.close();
  });

  test('json never treats its input as HTML', async () => {
    const evil = '<img src=x onerror="window.__xss=1"><b>x</b>';
    const page = await jsonPage(JSON.stringify({ [evil]: evil, n: [evil] }));
    await page.click('#expand');
    await page.fill('#search', '<b>');
    await page.waitForFunction(() => /of 2/.test(document.getElementById('count').textContent));
    await jsonText(page, 2);
    await page.fill('#input', '{"a": ' + evil);
    assert(await page.isVisible('#errorText'), 'error shown');
    eq(await page.$$eval('main img, main b', e => e.length), 0, 'elements made from the input');
    eq(await page.evaluate(() => window.__xss || 0), 0, 'script ran');
    await page.__ctx.close();
  });

  test('json tree: keyboard, levels, one Tab stop, only existing rows named', async () => {
    const page = await jsonPage('{"a":{"b":[1,2]},"c":3}', { lang: 'fa' });
    await page.click('#collapse');
    eq((await jsonRows(page)).length, 1, 'collapsed');
    await page.focus('#tree');
    const active = () => page.evaluate(() => {
      const el = document.getElementById(document.getElementById('tree').getAttribute('aria-activedescendant'));
      return [el.querySelector('.k')?.textContent || '$', el.getAttribute('aria-level'), el.getAttribute('aria-expanded'), el.getAttribute('aria-selected')].join(' ');
    });
    const steps = [['ArrowRight', '$ 1 true true'], ['ArrowRight', 'a 2 false true'], ['Enter', 'a 2 true true'], ['ArrowDown', 'b 3 false true'], ['ArrowLeft', 'a 2 true true'],
      ['ArrowLeft', 'a 2 false true'], ['End', 'c 2  true'], ['ArrowDown', 'c 2  true'], ['Home', '$ 1 true true']];
    for (const [key, want] of steps) { await page.keyboard.press(key); eq(await active(), want, 'after ' + key); }
    eq(await page.$$eval('#tree [tabindex]', e => e.length), 0, 'Tab stops inside the tree');
    await page.click('#tree .node >> nth=1');
    eq(await page.getAttribute('#tree .node >> nth=1', 'aria-expanded'), 'true', 'click opens');
    await page.__ctx.close();
  });

  test('json search opens the way to each match and wraps around', async () => {
    const page = await jsonPage(JSON.stringify({ list: Array.from({ length: 300 }, (_, i) => ({ id: i, msg: i === 250 ? 'The Needle\nhere' : 'hay' })), needleKey: 1 }));
    await page.fill('#search', 'nEEdle');
    await page.waitForFunction(() => document.getElementById('count').textContent === '1 of 2');
    assert(/^Path \$\.list\[250\]\.msg · line 1$/.test(await page.textContent('#where')), await page.textContent('#where'));
    eq(await page.textContent('#tree [aria-selected=true] mark'), 'Needle', 'highlight');
    const seen = await page.evaluate(() => {
      const r = document.querySelector('#tree [aria-selected=true]').getBoundingClientRect(), t = document.getElementById('tree').getBoundingClientRect();
      return r.top >= t.top - 1 && r.bottom <= t.bottom + 1;
    });
    assert(seen, 'match scrolled into view');
    await page.focus('#search');
    await page.keyboard.press('Enter');
    eq(await page.textContent('#count'), '2 of 2', 'Enter goes on');
    await page.click('#next');
    eq(await page.textContent('#count'), '1 of 2', 'wraps');
    await page.click('#prev');
    eq(await page.textContent('#count'), '2 of 2', 'wraps back');
    await page.fill('#search', 'zzz');
    await page.waitForFunction(() => document.getElementById('count').textContent === 'No matches');
    await page.__ctx.close();
  });

  test('json lays out Persian lines, keys, paths and search buttons readably', async () => {
    const page = await jsonPage('{"\u067e\u06cc\u0627\u0645":"' + 'x'.repeat(200) + '","operationName":"' + 'y'.repeat(200) + '"}', { lang: 'fa', width: 390 });
    // Left edges of the given pieces of an element's text, as drawn.
    const lefts = (sel, parts) => page.$eval(sel, (el, parts) => parts.map(part => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) {
        const at = n.data.indexOf(part);
        if (at < 0) continue;
        const r = document.createRange();
        r.setStart(n, at); r.setEnd(n, at + part.length);
        return r.getBoundingClientRect().left;
      }
      throw new Error('not found: ' + part);
    }), parts);
    let [a, b] = await lefts('#summary', ['JSON', '\u06f3']);
    assert(a > b, 'the count comes after JSON, right to left: ' + a + ', ' + b);
    await page.focus('#tree');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    [a, b] = await lefts('#where bdi', ['$', '[']);
    assert(a < b, 'the path starts with $: ' + a + ', ' + b);
    const cut = await page.$$eval('#tree .k', els => els.filter(e => e.scrollWidth > e.clientWidth).map(e => e.textContent));
    eq(cut.join(), '', 'cut keys');
    await page.fill('#search', 'xx');
    await page.waitForSelector('#next:not([hidden])');
    for (const lang of ['fa', 'en']) {
      if (await page.getAttribute('html', 'lang') !== lang) await page.click('#langToggle');
      const [prev, next, expand, collapse] = await page.$$eval('#prev, #next, #expand, #collapse', els => els.map(e => e.getBoundingClientRect().top));
      eq(prev, next, lang + ': Previous and Next on one line');
      eq(expand, collapse, lang + ': Expand all and Collapse all on one line');
    }
    await page.fill('#input', '{"a":1}\n{"a":2}');
    eq(await page.$eval('#tree .k', e => e.scrollWidth <= e.clientWidth), true, 'record number whole');
    await page.__ctx.close();
  });

  test('json shows the start of a pasted text', async () => {
    const page = await jsonPage('{"a":"' + 'x'.repeat(3000) + '"}');
    await page.focus('#input');
    for (const key of ['Control+a', 'Control+x', 'Control+v']) await page.keyboard.press(key);
    eq(await page.$eval('#input', e => e.value.length), 3008, 'pasted');
    await page.waitForFunction(() => document.getElementById('input').scrollLeft === 0, null, { timeout: 3000 });
    await page.__ctx.close();
  });

  test('json stays usable with a 20 MB file: few rows, last row reachable, search, text cut', async () => {
    const page = await jsonPage();
    const n = 200000;
    await page.evaluate(count => {
      const lines = Array.from({ length: count }, (_, i) => '{"time":"2026-11-02T09:00:00Z","id":' + i + ',"level":"Information","text":"request ' + i + ' served"}');
      const dt = new DataTransfer();
      dt.items.add(new File([lines.join('\n')], 'big.jsonl'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, n);
    await page.waitForSelector('#result:not([hidden])', { timeout: 20000 });
    eq(await page.isVisible('#input'), false, 'text box with 20 MB');
    assert(/^big\.jsonl, 1\d(\.\d)? MB/.test(await page.textContent('#held')), await page.textContent('#held'));
    await page.click('#expand');
    await page.focus('#tree');
    const took = await page.evaluate(async () => {
      const t = performance.now();
      document.getElementById('tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      return performance.now() - t;
    });
    assert(took < 500, 'End took ' + took + ' ms');
    assert(/Record 200,000 · path \$\.text · line 200,000/.test(await page.textContent('#where')), await page.textContent('#where'));
    const r = await page.evaluate(() => {
      const row = document.querySelector('#tree [aria-selected=true]').getBoundingClientRect(), t = document.getElementById('tree').getBoundingClientRect();
      return { rows: document.querySelectorAll('.node').length, seen: row.top >= t.top - 1 && row.bottom <= t.bottom + 1 };
    });
    assert(r.rows > 5 && r.rows < 100, r.rows + ' rows in the page');
    assert(r.seen, 'last row not in view');
    await page.fill('#search', 'request 150000 ');
    await page.waitForFunction(() => document.getElementById('count').textContent === '1 of 1', null, { timeout: 10000 });
    assert(/^Record 150,001 /.test(await page.textContent('#where')), await page.textContent('#where'));
    eq((await jsonText(page, 2)).length, 200000, 'characters shown');
    assert(/Only the first 200,000/.test(await page.textContent('#textCut')), 'says it is cut');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('json survives 100,000 nested arrays', async () => {
    const page = await jsonPage();
    await jsonDrop(page, [['deep.json', '['.repeat(100000) + ']'.repeat(100000)]]);
    await page.waitForSelector('#result:not([hidden])');
    eq((await jsonText(page, 0)).length, 200000, 'minified');
    await page.check('input[name=indent][value="2"]');
    await page.click('#copy');
    assert(/too large/.test(await page.textContent('#resultStatus')), 'an impossible size is refused');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('json tells its tab about unsaved text and the file name, stores only preferences', async () => {
    const page = await open('/index.html');
    await page.evaluate(src => {
      window.__got = [];
      window.addEventListener('message', e => { if (/^tools:(dirty|title)$/.test(e.data?.type)) window.__got.push(e.data.dirty ?? e.data.title); });
      const f = document.createElement('iframe');
      f.src = src;
      document.body.append(f);
      return new Promise(r => { f.onload = r; });
    }, base + '/json/index.html?lang=en');
    const frame = page.frames().find(f => f.url().includes('/json/'));
    await frame.evaluate(() => {
      const i = document.getElementById('input');
      for (const v of ['{"s":"SECRET', '{"s":"SECRET"}']) { i.value = v; i.dispatchEvent(new Event('input')); }
      document.querySelector('input[name=indent][value="4"]').click();
    });
    await jsonDrop(frame, [['logs.json', '{"s":"SECRET"}']]);
    await page.waitForFunction(() => window.__got.includes('logs.json'));
    await frame.evaluate(() => document.getElementById('clear').click());
    await page.waitForFunction(() => window.__got.includes(false));
    eq(JSON.stringify(await page.evaluate(() => window.__got)), '[true,"logs.json",false,""]', 'messages');
    const stored = await frame.evaluate(() => JSON.stringify(localStorage));
    assert(stored.includes('json:options') && !stored.includes('SECRET'), 'stored: ' + stored);
    await page.__ctx.close();
  });

  test('json CSP allows no requests', async () => {
    const page = await jsonPage('{"a":1}');
    const csp = await page.getAttribute('meta[http-equiv="Content-Security-Policy"]', 'content');
    assert(/default-src 'none'/.test(csp) && !/connect-src/.test(csp), csp);
    eq(await page.evaluate(() => fetch('/index.html').then(() => 'sent', () => 'blocked')), 'blocked', 'fetch');
    await page.__ctx.close();
  });

  test('json with content: no horizontal scroll at 390px, 320px and 200% text; 44px targets and 16px fields on touch', async () => {
    const text = JSON.stringify({ ['x'.repeat(80)]: 'y'.repeat(500), a: { b: { c: { d: { e: { f: '\u0633\u0644\u0627\u0645' } } } } }, n: '12345678901234567890' }).replace(/"(\d{20})"/, '$1');
    for (const lang of ['fa', 'en']) for (const [width, zoom] of [[390, 100], [320, 100], [390, 200], [1280, 200]]) {
      const page = await jsonPage(text, { width, lang });
      await page.addStyleTag({ content: 'html { font-size: ' + zoom + '% }' });
      await page.click('#expand');
      const where = lang + ' ' + width + 'px ' + zoom + '%: ';
      await noHScroll(page).catch(e => { throw new Error(where + e.message); });
      await jsonText(page, 2);
      await page.fill('#input', text + 'x');
      await noHScroll(page).catch(e => { throw new Error(where + 'error: ' + e.message); });
      await page.__ctx.close();
    }
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    await page.goto(base + '/json/index.html?lang=fa');
    await page.fill('#input', text);
    await page.fill('#search', 'a');
    await page.waitForSelector('#next:not([hidden])');
    const small = await page.$$eval('button, .seg, .node, .back, #search', els => els.filter(e => e.offsetParent && e.getBoundingClientRect().height < 43.5).map(e => e.id || e.className));
    eq(small.join(), '', 'targets under 44px');
    eq(await page.$$eval('textarea, #search', els => els.filter(e => parseFloat(getComputedStyle(e).fontSize) < 16).length), 0, 'fields under 16px');
    await context.close();
  });

  test('json colours: text 4.5:1, focus ring and control borders 3:1, in both themes', async () => {
    for (const scheme of ['light', 'dark']) {
      const page = await open('/json/index.html?lang=en', { scheme });
      const c = await page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        const rgb = n => (/^#[0-9a-f]{6}$/i.exec(s.getPropertyValue('--' + n).trim()) || [''])[0].slice(1).match(/../g)?.map(h => parseInt(h, 16));
        return Object.fromEntries(['bg', 'surface', 'code-bg', 'text', 'muted', 'accent', 'accent-text', 'error', 'warn', 'key', 'string', 'number', 'literal', 'mark', 'mark-text', 'focus', 'control-border'].map(n => [n, rgb(n)]));
      });
      const pairs = [['accent-text', 'accent', 4.5], ['mark-text', 'mark', 4.5], ['surface', 'error', 4.5]];
      for (const b of ['bg', 'surface', 'code-bg']) for (const f of ['text', 'muted', 'warn', 'key', 'string', 'number', 'literal']) pairs.push([f, b, 4.5]);
      for (const b of ['bg', 'surface']) pairs.push(['focus', b, 3], ['control-border', b, 3]);
      const low = pairs.filter(([f, b, min]) => !(contrast(c[f], c[b]) >= min)).map(([f, b]) => scheme + ' ' + f + ' on ' + b + ' ' + contrast(c[f], c[b]).toFixed(2));
      eq(low.join(), '', 'too low');
      await page.__ctx.close();
    }
  });

  // ---------- shared: languages, layout, tabs ----------
  for (const tool of ['pwd-gen', 'azure-logs', 'reader', 'time', 'json', 'subtitle-fixer', 'fa-font-picker']) {
    for (const width of [1280, 390]) {
      for (const l of ['fa', 'en']) {
        test(tool + ' ' + l + ' at ' + width + 'px: direction, strings, no horizontal scroll', async () => {
          const page = await open('/' + tool + '/index.html?lang=' + l, { width, scheme: 'dark' });
          eq(await page.getAttribute('html', 'dir'), l === 'fa' ? 'rtl' : 'ltr', 'dir');
          eq(await page.getAttribute('html', 'lang'), l, 'lang');
          const h1 = await page.textContent('h1');
          assert(l === 'fa' ? /[\u0600-\u06FF]/.test(h1[0]) : /^[A-Z]/.test(h1), 'title in ' + l + ': ' + h1);
          await noHScroll(page);
          eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
          await page.__ctx.close();
        });
      }
    }
  }

  test('root page lists both tools and opens them in tabs, embedded', async () => {
    const page = await open('/index.html');
    await page.evaluate(() => localStorage.setItem('tools:lang', 'en'));
    await page.reload();
    for (const key of ['pwd-gen', 'azure-logs']) {
      const card = page.locator('.card[data-tool="' + key + '"]');
      assert(await card.count() === 1, 'card for ' + key);
      await page.click('#tab-home');
      await card.click();
    }
    const tabs = await page.$$eval('.tab-select', els => els.map(e => e.textContent));
    assert(tabs.includes('Password generator') && tabs.includes('Azure logs'), 'tabs: ' + tabs.join(', '));
    const frame = page.frames().find(f => f.url().includes('/pwd-gen/'));
    await frame.waitForSelector('html.embedded', { state: 'attached' });
    eq(await frame.isHidden('.back'), true, 'back link hidden when embedded');
    eq(await frame.getAttribute('html', 'lang'), 'en', 'tab opened in the bar language');
    await page.click('#langToggle');
    await frame.waitForFunction(() => document.documentElement.lang === 'fa');
    await page.__ctx.close();
  });

  // ---------- root workspace ----------
  const contrast = (a, b) => {
    const lum = c => c.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const activeEl = page => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
  async function workspace(tools, opts = {}) {
    const page = await open('/index.html' + (opts.query || ''), { init: "try { localStorage.getItem('tools:lang') || localStorage.setItem('tools:lang', '" + (opts.lang || 'en') + "') } catch (e) {}", ...opts });
    for (const key of tools) {
      await page.click('#tab-home');
      await page.click('.card[data-tool="' + key + '"]');
    }
    return page;
  }
  const toolFrame = async (page, n) => (await (await page.waitForSelector('#panel-t' + n + ' iframe, iframe#panel-t' + n, { state: 'attached' })).contentFrame());

  for (const tool of ['', 'pwd-gen/']) {
    for (const scheme of ['light', 'dark']) {
      test((tool || 'root') + ' ' + scheme + ': focus ring and control borders reach 3:1', async () => {
        const page = await open('/' + tool + 'index.html?lang=en', { scheme });
        const c = await page.evaluate(() => {
          // Drawn on a canvas, so an alpha colour is seen as it lands on the background.
          const get = n => getComputedStyle(document.documentElement).getPropertyValue('--' + n).trim();
          const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
          const px = (...names) => {
            for (const n of names) { if (!get(n)) return null; ctx.fillStyle = get(n); ctx.fillRect(0, 0, 1, 1); }
            return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
          };
          return ['bg', 'surface'].map(b => ({ b, base: px(b), focus: px(b, 'focus'), border: px(b, 'control-border') }));
        });
        eq(c.length, 2, 'backgrounds measured');
        for (const x of c) {
          assert(contrast(x.focus, x.base) >= 3, '--focus on --' + x.b + ' is ' + contrast(x.focus, x.base).toFixed(2));
          assert(x.border, '--control-border is missing');
          assert(contrast(x.border, x.base) >= 3, '--control-border on --' + x.b + ' is ' + contrast(x.border, x.base).toFixed(2));
        }
        await page.__ctx.close();
      });
    }
  }

  test('root and pwd-gen: the language switch updates ?lang=, so a reload keeps it', async () => {
    for (const url of ['/index.html', '/pwd-gen/index.html']) {
      const page = await open(url + '?lang=fa&x=1');
      eq(await page.getAttribute('html', 'lang'), 'fa', url + ' language from ?lang=');
      await page.click('#langToggle');
      eq(new URL(page.url()).search, '?lang=en&x=1', url + ' address after the switch');
      await page.reload();
      eq(await page.getAttribute('html', 'lang'), 'en', url + ' language after a reload');
      await page.goto(base + url);
      await page.click('#langToggle');
      eq(new URL(page.url()).search, '', url + ' no parameter added');
      await page.__ctx.close();
    }
  });

  test('root: a tab still loading gets a language switch made meanwhile', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const page = await open('/index.html?lang=en', { before: p => p.route('**/pwd-gen/index.html*', async r => { await gate; await r.continue(); }) });
    await page.click('.card[data-tool="pwd-gen"]');
    await page.click('#langToggle');
    release();
    const frame = await toolFrame(page, 1);
    await frame.waitForSelector('#output', { state: 'attached' });
    await frame.waitForFunction(() => document.documentElement.lang === 'fa', null, { timeout: 3000 });
    await page.__ctx.close();
  });

  test('root tabs: roles, one Tab stop, tablist holds only tabs', async () => {
    const page = await workspace(['pwd-gen', 'azure-logs']);
    const r = await page.evaluate(() => {
      const list = document.querySelector('[role=tablist]');
      const tabs = [...document.querySelectorAll('[role=tab]')];
      return {
        name: list.getAttribute('aria-label'),
        foreign: [...list.querySelectorAll('*')].filter(e => !e.closest('[role=tab], [aria-hidden=true]') && e.getAttribute('role') !== 'presentation').length,
        focusable: [...list.querySelectorAll('button, a, [tabindex]')].filter(e => e.getAttribute('role') !== 'tab').length,
        stops: tabs.filter(t => t.tabIndex === 0).map(t => t.id),
        selected: tabs.filter(t => t.getAttribute('aria-selected') === 'true').map(t => t.id),
        panels: tabs.every(t => { const p = document.getElementById(t.getAttribute('aria-controls')); return p.getAttribute('role') === 'tabpanel' && p.getAttribute('aria-labelledby') === t.id; }),
        orientation: list.getAttribute('aria-orientation'),
      };
    });
    eq(JSON.stringify(r), JSON.stringify({ name: 'Tabs', foreign: 0, focusable: 0, stops: ['tab-t2'], selected: ['tab-t2'], panels: true, orientation: 'horizontal' }), 'tabs pattern');
    await page.click('#layoutToggle');
    eq(await page.getAttribute('[role=tablist]', 'aria-orientation'), 'vertical', 'orientation when vertical');
    await page.__ctx.close();
  });

  test('root tabs: arrows (mirrored in Persian, up/down when vertical), Home, End', async () => {
    for (const l of ['en', 'fa']) {
      const page = await workspace(['pwd-gen', 'azure-logs'], { lang: l });
      const [next, prev] = l === 'fa' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowRight', 'ArrowLeft'];
      const walk = async steps => {
        for (const [key, want] of steps) {
          await page.keyboard.press(key);
          eq(await activeEl(page), want, l + ' focus after ' + key);
          eq(await page.getAttribute('#' + want, 'aria-selected'), 'true', l + ' selected after ' + key);
          eq(await page.isVisible('#' + want.replace('tab-', 'panel-')), true, l + ' panel shown after ' + key);
        }
      };
      await page.focus('#tab-t2');
      await walk([['Home', 'tab-home'], [next, 'tab-t1'], [next, 'tab-t2'], [next, 'tab-home'], [prev, 'tab-t2'], [prev, 'tab-t1'], ['End', 'tab-t2']]);
      await page.click('#layoutToggle');
      await page.focus('#tab-t2');
      await walk([['ArrowUp', 'tab-t1'], ['ArrowDown', 'tab-t2'], [next, 'tab-t2'], ['Home', 'tab-home']]);
      await page.__ctx.close();
    }
  });

  test('root tabs: opening and closing keep focus on a tab', async () => {
    const page = await workspace(['pwd-gen', 'azure-logs']);
    await page.click('#tab-home');
    await page.focus('.card[data-tool="pwd-gen"]');
    await page.keyboard.press('Enter');
    eq(await activeEl(page), 'tab-t3', 'focus after opening from a card');
    await page.keyboard.press('Delete');
    eq(await page.locator('.tab').count(), 3, 'tabs after Delete');
    eq(await activeEl(page), 'tab-t2', 'focus after Delete');
    await page.keyboard.press('Tab');
    eq(await activeEl(page), 'closeCurrent', 'close button follows the tabs');
    eq(await page.getAttribute('#closeCurrent', 'aria-label'), 'Close tab Azure logs', 'close button names the tab');
    await page.keyboard.press('Enter');
    eq(await activeEl(page), 'tab-t1', 'focus after the close button');
    await page.click('.card[data-tool="pwd-gen"]', { trial: true, timeout: 300 }).then(() => { throw new Error('home panel visible'); }, () => {});
    await page.click('#tab-home');
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(await activeEl(page), 'tab-home', 'focus after closing another tab with the mouse');
    await page.keyboard.press('Delete');
    eq(await page.locator('.tab').count(), 1, 'home tab cannot be closed');
    await page.__ctx.close();
  });

  test('root: a dirty tab asks before closing and before leaving, a clean one does not', async () => {
    const page = await workspace(['pwd-gen', 'azure-logs']);
    const dialogs = [];
    let accept = false;
    page.on('dialog', d => { dialogs.push(d.type() + ': ' + d.message()); accept ? d.accept() : d.dismiss(); });
    const send = async (n, dirty) => {
      await (await toolFrame(page, n)).evaluate(d => parent.postMessage({ type: 'tools:dirty', dirty: d }, location.origin), dirty);
      await page.waitForTimeout(100);
    };
    // Not from one of the tabs: ignored.
    await page.evaluate(() => window.postMessage({ type: 'tools:dirty', dirty: true }, location.origin));
    await page.waitForTimeout(100);
    await page.reload();
    eq(dialogs.length, 0, 'dialogs for a clean workspace: ' + dialogs.join(' | '));

    for (const key of ['pwd-gen', 'azure-logs']) { await page.click('#tab-home'); await page.click('.card[data-tool="' + key + '"]'); }
    await send(1, true);
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(dialogs.length, 1, 'asked before closing');
    assert(/^confirm: Close the tab .*Password generator/.test(dialogs[0]), 'question: ' + dialogs[0]);
    eq(await page.locator('.tab').count(), 3, 'tab kept after "Cancel"');
    await page.close({ runBeforeUnload: true });
    await page.waitForTimeout(300);
    assert(!page.isClosed() && dialogs.length === 2 && dialogs[1].startsWith('beforeunload'), 'asked before leaving: ' + dialogs.join(' | '));
    await page.click('.tab[data-id="t2"] .tab-close');
    eq(dialogs.length, 2, 'clean tab closed without a question');
    accept = true;
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(await page.locator('.tab').count(), 1, 'tab closed after "OK"');
    await page.reload();
    eq(dialogs.length, 3, 'no question once the dirty tab is gone');

    await page.click('.card[data-tool="pwd-gen"]');
    await send(1, true);
    await send(1, false);
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(dialogs.length, 3, 'no question after dirty: false');
    await page.__ctx.close();
  });

  test('root ignores tools:dirty from a tab that went to another origin', async () => {
    const page = await open('/index.html?lang=en');
    const other = base.replace('127.0.0.1', 'localhost');
    await page.__ctx.unrouteAll();
    await page.click('.card[data-tool="pwd-gen"]');
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    let frame = await toolFrame(page, 1);
    await frame.goto(other + '/pwd-gen/index.html');
    await frame.evaluate(() => parent.postMessage({ type: 'tools:dirty', dirty: true }, '*'));
    await page.waitForTimeout(100);
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(dialogs.length, 0, 'foreign page made the tab dirty');
    // The same message from our own page does count, so the check above means something.
    await page.click('.card[data-tool="pwd-gen"]');
    frame = await toolFrame(page, 2);
    await frame.waitForSelector('#output', { state: 'attached' });
    await frame.evaluate(() => parent.postMessage({ type: 'tools:dirty', dirty: true }, '*'));
    await page.waitForTimeout(100);
    await page.click('.tab[data-id="t2"] .tab-close');
    eq(dialogs.length, 1, 'own page made the tab dirty');
    await page.__ctx.close();
  });

  for (const l of ['fa', 'en']) {
    test('root ' + l + ' at 390px: top bar, home stays, a cue for hidden tabs, 44px targets', async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await context.route(u => !u.href.startsWith(base), r => r.abort());
      await context.addInitScript(() => localStorage.setItem('tools:tab-layout', 'vertical'));
      const page = await context.newPage();
      await page.goto(base + '/index.html?lang=' + l);
      for (const key of ['reader', 'pwd-gen', 'azure-logs', 'reader']) {
        await page.click('#tab-home');
        await page.click('.card[data-tool="' + key + '"]');
      }
      await page.waitForTimeout(100);
      const r = await page.evaluate(() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        const home = box('#tab-home'), bar = box('.tabbar'), list = box('[role=tablist]'), panel = box('#panels');
        return { homeIn: home.left >= 0 && home.right <= innerWidth, bar: bar.height, share: list.width / bar.width, panel: panel.width,
          cue: getComputedStyle(document.getElementById('tabScroll') || document.body).maskImage,
          small: [...document.querySelectorAll('.tabbar button, .tab-close')].filter(e => e.offsetParent && !e.matches('.close-current'))
            .map(e => [e.id || e.className, e.getBoundingClientRect()]).filter(([, b]) => b.width < 44 || b.height < 44).map(([n]) => n) };
      });
      eq(r.panel, 390, 'width left for the tool');
      assert(r.homeIn, 'home tab scrolled away');
      assert(r.share > 0.75, 'tabs get ' + Math.round(r.share * 100) + '% of the bar');
      assert(r.cue !== 'none', 'no cue for the tabs out of sight');
      eq(r.small.join(), '', 'targets under 44px');
      eq(await page.getAttribute('[role=tablist]', 'aria-orientation'), 'horizontal', 'orientation');
      await context.close();
    });
  }

  test('root at 200% text: the toggles stay inside the vertical bar', async () => {
    for (const l of ['fa', 'en']) {
      const page = await workspace(['pwd-gen'], { lang: l });
      await page.click('#layoutToggle');
      await page.addStyleTag({ content: 'html { font-size: 200% }' });
      const over = await page.evaluate(() => {
        const bar = document.querySelector('.tabbar').getBoundingClientRect();
        return [...document.querySelectorAll('#langToggle, #layoutToggle')].filter(b => {
          const r = b.getBoundingClientRect();
          return r.left < bar.left || r.right > bar.right || b.scrollWidth > b.clientWidth;
        }).map(b => b.id);
      });
      eq(over.join(), '', l + ' outside the bar');
      await page.__ctx.close();
    }
  });

  test('.assetsignore and .dockerignore are identical, drop dotfiles and keep _headers', async () => {
    const [a, d] = ['.assetsignore', '.dockerignore'].map(f => fs.readFileSync(path.join(ROOT, f), 'utf8'));
    eq(a, d, 'ignore files');
    const lines = a.split('\n');
    assert(lines.includes('.*'), 'dotfiles such as .claude/ are not ignored');
    assert(!lines.includes('_headers'), 'Cloudflare needs _headers');
  });

  // ---------- time ----------
  // Known days, Nowruz and leap years (1399, 1403 and 1408 have 30 Esfand) included.
  const JALALI_DAYS = [
    ['1979-02-11', '1357/11/22'], ['2000-01-01', '1378/10/11'], ['2000-03-20', '1379/01/01'],
    ['2020-03-20', '1399/01/01'], ['2021-03-20', '1399/12/30'], ['2021-03-21', '1400/01/01'],
    ['2024-03-19', '1402/12/29'], ['2024-03-20', '1403/01/01'], ['2025-03-20', '1403/12/30'],
    ['2025-03-21', '1404/01/01'], ['2026-03-20', '1404/12/29'], ['2026-03-21', '1405/01/01'],
    ['2030-03-20', '1408/12/30'], ['2025-12-24', '1404/10/03'],
  ];
  const openTime = (opts = {}) => open('/time/index.html?lang=' + (opts.lang || 'en'), opts);
  const timeValue = (page, id) => page.textContent('#v-' + id);

  test('time reads every accepted form and says how', async () => {
    const page = await openTime();
    const T = '2025-12-24T10:00:00.000Z';
    const cases = [
      ['1766570400', T, 'Unix seconds'], ['۱۷۶۶۵۷۰۴۰۰', T, 'Unix seconds'], ['١٧٦٦٥٧٠٤٠٠', T, 'Unix seconds'],
      ['1766570400.25', '2025-12-24T10:00:00.250Z', 'Unix seconds'], ['-1', '1969-12-31T23:59:59.000Z', 'Unix seconds'],
      ['-1.5', '1969-12-31T23:59:58.500Z', 'Unix seconds'], ['0', '1970-01-01T00:00:00.000Z', 'Unix seconds'],
      ['1766570400123', '2025-12-24T10:00:00.123Z', 'Unix milliseconds'],
      ['1766570400123456', '2025-12-24T10:00:00.123Z', 'Unix microseconds'],
      ['1766570400123456789', '2025-12-24T10:00:00.123Z', 'Unix nanoseconds'],
      ['639021672000000000', T, '.NET ticks'], ['621355967999999999', '1969-12-31T23:59:59.999Z', '.NET ticks'],
      ['/Date(1766570400000+0330)/', T, '.NET JSON date'], ['"\\/Date(1766570400000)\\/"', T, '.NET JSON date'],
      [' "2025-12-24T10:00:00.1234567Z", ', '2025-12-24T10:00:00.123Z', 'ISO 8601'],
      ['2025-12-24T13:30:00+03:30', T, 'time zone written'], ['2025-12-24 13:30:00.0000000 +03:30', T, 'time zone written'],
      ['2025-12-24T05:00:00-0500', T, 'time zone written'], ['20251224T100000Z', T, 'ISO 8601'],
      ['2025-12-24 10:00', T, 'in UTC'], ['2025-12-24', '2025-12-24T00:00:00.000Z', 'in UTC'],
      ['0001-01-01T00:00:00', '0001-01-01T00:00:00.000Z', 'ISO 8601'],
      ['12/24/2025 10:00:00 AM', T, 'month/day/year'], ['12/24/2025, 10:00:00.000\u202fAM', T, 'month/day/year'],
      ['2/11/2025 12:00:00 AM', '2025-02-11T00:00:00.000Z', 'month/day/year'], ['24/12/2025 10:00:00', T, 'day/month/year'],
      ['Wed, 24 Dec 2025 10:00:00 GMT', T, 'month’s name'],
      ['1404/10/03 13:30', T, 'Jalali date, in Tehran time'], ['۱۴۰۴-۱۰-۰۳ ۱۳:۳۰:۰۰', T, 'Jalali date, in Tehran time'],
      ['چهارشنبه ۳ دی ۱۴۰۴ ساعت ۱۳:۳۰', T, 'Jalali date'], ['1404/10/03 10:00Z', T, 'time zone written'],
      ['۳ د\u064a ۱۴۰۴، ۱۳:۳۰', T, 'Jalali date'],
    ];
    for (const [text, want, how] of cases) {
      await page.fill('#input', text);
      const reading = await page.textContent('#reading');
      eq(await page.getAttribute('#input', 'aria-invalid'), 'false', text + ' (' + reading + ')');
      eq(await timeValue(page, 'utc'), want, text);
      assert(reading.includes(how), text + ' was read as: ' + reading);
    }
    await page.fill('#input', '2025-12-24T10:00:00.1234567Z');
    assert(/dropped/.test(await page.textContent('#reading')), 'dropped digits not mentioned');
    eq(realErrors(page).join(), '', 'page errors');
    await page.__ctx.close();
  });

  test('time refuses what is not a time, and hides the old result', async () => {
    const page = await openTime();
    for (const [text, why] of [['hello', 'cannot be read'], ['2025-13-01', 'Gregorian'], ['2025-02-29', 'Gregorian'], ['1404/12/30', 'Jalali'],
      ['1404/07/31', 'Jalali'], ['1404/13/01', 'Jalali'], ['2025-12-24 25:00', 'time of day'], ['12/24/2025 13:00 PM', 'time of day'],
      ['99999999999999999999999', 'range'], ['-99999999999', 'range'], ['24 Foo 2025', 'cannot be read'], ['2025-12-241:00', 'cannot be read']]) {
      await page.fill('#input', '0');
      eq(await page.isVisible('#results'), true, 'results before ' + text);
      await page.fill('#input', text);
      const msg = await page.textContent('#reading');
      assert(msg.includes(why), text + ': ' + msg);
      eq(await page.getAttribute('#input', 'aria-invalid'), 'true', text);
      eq(await page.isVisible('#results'), false, 'results after ' + text);
    }
    await page.__ctx.close();
  });

  test('time converts Jalali both ways: known days, and every Nowruz of 1206-1498 against another algorithm', async () => {
    const page = await openTime();
    for (const [g, j] of JALALI_DAYS) {
      await page.fill('#input', g + 'T00:00:00+03:30');
      eq((await timeValue(page, 'tehran-jalaliRow')).slice(0, 10), j, g + ' in Jalali');
      await page.fill('#input', j + ' 12:00Z');
      eq((await timeValue(page, 'utc')).slice(0, 10), g, j + ' in Gregorian');
    }
    // Borkowski's break-year table: the day in March that starts a Jalali year.
    const marchDay = jy => {
      const breaks = [-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635];
      const div = (a, b) => Math.trunc(a / b);
      let leapJ = -14, jp = breaks[0], jump;
      for (const jm of breaks.slice(1)) {
        jump = jm - jp;
        if (jy < jm) break;
        leapJ += div(jump, 33) * 8 + div(jump % 33, 4);
        jp = jm;
      }
      const n = jy - jp, gy = jy + 621;
      leapJ += div(n, 33) * 8 + div(n % 33 + 3, 4);
      if (jump % 33 === 4 && jump - n === 4) leapJ++;
      return 20 + leapJ - (div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150);
    };
    const years = Array.from({ length: 293 }, (_, i) => 1206 + i);
    const got = await page.evaluate(ys => ys.map(y => {
      const ms = timeTool.jalaliDay(y, 1, 1), last = timeTool.jalali(ms - 86400000);
      return { day: new Date(ms).toISOString().slice(0, 10), last: last.y + '/' + last.m + '/' + last.d,
        leap: timeTool.jalaliDay(y - 1, 12, 30) !== null };
    }), years);
    years.forEach((y, i) => {
      eq(got[i].day, (y + 621) + '-03-' + marchDay(y), 'Nowruz ' + y);
      eq(got[i].last, y - 1 + '/12/' + (got[i].leap ? 30 : 29), 'last day of ' + (y - 1));
    });
    await page.__ctx.close();
  });

  test('time knows Tehran before and after the end of DST in 2022', async () => {
    const page = await openTime();
    for (const [text, want, jalaliTime] of [
      ['2021-07-01T00:00:00Z', '2021-07-01T04:30:00.000+04:30', '1400/04/10 04:30:00 +04:30'],
      ['2022-03-21T20:29:59Z', '2022-03-21T23:59:59.000+03:30', '1401/01/01 23:59:59 +03:30'],
      ['2022-03-21T20:30:00Z', '2022-03-22T01:00:00.000+04:30', '1401/01/02 01:00:00 +04:30'],
      ['2022-09-21T19:29:59Z', '2022-09-21T23:59:59.000+04:30', '1401/06/30 23:59:59 +04:30'],
      ['2022-09-21T19:30:00Z', '2022-09-21T23:00:00.000+03:30', '1401/06/30 23:00:00 +03:30'],
      ['2023-07-01T00:00:00Z', '2023-07-01T03:30:00.000+03:30', '1402/04/10 03:30:00 +03:30'],
      ['0001-01-01T00:00:00Z', '0001-01-01T03:25:44.000+03:25:44', null],
    ]) {
      await page.fill('#input', text);
      eq(await timeValue(page, 'tehran-gregorian'), want, text);
      if (jalaliTime) eq(await timeValue(page, 'tehran-jalaliRow'), jalaliTime, text);
      // Every value shown can be pasted back.
      for (const id of jalaliTime ? ['tehran-gregorian', 'tehran-jalaliRow', 'local-jalaliRow', 's', 'ms'] : ['tehran-gregorian']) {
        await page.fill('#input', text);
        await page.fill('#input', await timeValue(page, id));
        eq(await timeValue(page, 'utc'), text.replace('Z', '.000Z'), id + ' of ' + text + ' pasted back');
      }
    }
    for (const [text, utc, note] of [
      ['1401/04/10 12:00', '2022-07-01T07:30:00.000Z', null], ['1402/04/10 12:00', '2023-07-01T08:30:00.000Z', null],
      ['1401/06/30 23:30', '2022-09-21T19:00:00.000Z', 'twice'], ['1401/01/02 00:30', '2022-03-21T21:00:00.000Z', 'never came'],
    ]) {
      await page.fill('#input', text);
      eq(await timeValue(page, 'utc'), utc, text);
      const msg = await page.textContent('#reading');
      eq(/twice|never came/.exec(msg)?.[0] || null, note, text + ' note');
    }
    await page.__ctx.close();
  });

  test('time shows the browser\'s own zone, and reads zoneless times in the chosen one', async () => {
    // No timezoneId: the machine's zone (TZ), whatever it is.
    let page = await openTime();
    await page.fill('#input', '1766570400');
    const own = await page.evaluate(() => ({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, off: -new Date(1766570400000).getTimezoneOffset() }));
    const p2 = n => String(Math.floor(n)).padStart(2, '0'), abs = Math.abs(own.off);
    eq(await timeValue(page, 'local-gregorian'), new Date(1766570400000 + own.off * 60000).toISOString().slice(0, -1) + (own.off < 0 ? '-' : '+') + p2(abs / 60) + ':' + p2(abs % 60), 'own zone');
    assert((await page.textContent('#group-local')).includes(own.zone), 'zone not named');
    await page.__ctx.close();

    page = await openTime({ tz: 'America/New_York' });
    await page.fill('#input', '1766570400');
    eq(await timeValue(page, 'local-gregorian'), '2025-12-24T05:00:00.000-05:00', 'New York');
    eq(await timeValue(page, 'local-jalaliRow'), '1404/10/03 05:00:00 -05:00', 'New York, Jalali');
    for (const [zone, g, j] of [['auto', '12:00', '08:30'], ['utc', '12:00', '12:00'], ['tehran', '08:30', '08:30'], ['local', '17:00', '17:00']]) {
      await page.selectOption('#zone', zone);
      await page.fill('#input', '2025-12-24 12:00');
      eq((await timeValue(page, 'utc')).slice(11, 16), g, zone + ', Gregorian');
      await page.fill('#input', '1404/10/03 12:00');
      eq((await timeValue(page, 'utc')).slice(11, 16), j, zone + ', Jalali');
    }
    await page.reload();
    eq(await page.inputValue('#zone'), 'local', 'zone after a reload');
    eq(await page.evaluate(() => JSON.stringify(localStorage)), '{"time:zone":"local"}', 'only the zone is stored');
    await page.__ctx.close();
  });

  test('time relative to now, in both languages', async () => {
    const page = await openTime();
    const rel = sec => page.evaluate(s => { const now = Date.UTC(2025, 11, 24, 10); return timeTool.relative(now + s * 1000, now); }, sec);
    const cases = [[0, 'just now', 'همین حالا'], [-1, '1 second ago', 'حدود ۱ ثانیه پیش'], [-90, '1 minute 30 seconds ago', 'حدود ۱ دقیقه و ۳۰ ثانیه پیش'],
      [7200, 'in 2 hours', 'حدود ۲ ساعت دیگر'], [-(2 * 86400 + 3 * 3600 + 5), '2 days 3 hours ago', 'حدود ۲ روز و ۳ ساعت پیش'],
      [-365 * 86400, '1 year ago', 'حدود ۱ سال پیش'], [366 * 86400, 'in 1 year 1 day', 'حدود ۱ سال و ۱ روز دیگر']];
    for (const [s, en] of cases) eq(await rel(s), en, s + ' s');
    await page.click('#langToggle');
    for (const [s, , fa] of cases) eq(await rel(s), fa, s + ' s');
    await page.fill('#input', String(Math.floor(Date.now() / 1000) - 3600));
    assert((await timeValue(page, 'relative')).startsWith('حدود ۱ ساعت'), 'row: ' + await timeValue(page, 'relative'));
    await page.__ctx.close();
  });

  test('time opens on the current time, and Now returns to it', async () => {
    const page = await openTime();
    const near = async what => { const d = Math.abs(await timeValue(page, 'ms') - Date.now()); assert(d < 5000, what + ' is off by ' + d + ' ms'); };
    await near('first view');
    assert(/current time/.test(await page.textContent('#reading')), 'not said to be the current time');
    await page.fill('#input', '0');
    eq(await timeValue(page, 's'), '0', 'typed');
    await page.click('#now');
    await near('after Now');
    eq(await page.inputValue('#input'), '', 'box after Now');
    eq(await timeValue(page, 'relative'), 'just now', 'relative');
    await page.__ctx.close();
  });

  test('time copies each value; a failure selects it and stays', async () => {
    const page = await openTime({ init: () => Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: s => window.__fail ? Promise.reject(new Error('no')) : (window.__copied = s, Promise.resolve()) } }) });
    await page.fill('#input', '1766570400');
    const buttons = await page.$$eval('.copy', els => els.map(b => ({ id: b.dataset.copy, name: b.getAttribute('aria-label') })));
    eq(buttons.length, 8, 'copy buttons');
    eq(new Set(buttons.map(b => b.name)).size, 8, 'distinct names');
    for (const { id } of buttons) {
      await page.click('[data-copy="' + id + '"]');
      await page.waitForFunction(() => /^Copied/.test(document.getElementById('status').textContent));
      eq(await page.evaluate(() => window.__copied), await timeValue(page, id), id);
    }
    await page.evaluate(() => { window.__fail = true; });
    await page.click('[data-copy="s"]');
    await page.waitForFunction(() => /Ctrl/.test(document.getElementById('status').textContent));
    eq(await page.evaluate(() => String(getSelection()).trim()), '1766570400', 'selected');
    await page.waitForTimeout(3000);
    await page.click('#langToggle');
    assert(/^[\u0600-\u06FF].*Ctrl/.test(await page.textContent('#status')), 'message gone or not in Persian');
    await page.__ctx.close();
  });

  test('time examples are all the same moment and fill the box', async () => {
    const page = await openTime({ lang: 'fa' });
    await page.click('summary');
    const n = await page.locator('#examples button').count();
    assert(n >= 10, n + ' examples');
    for (let i = 0; i < n; i++) {
      await page.locator('#examples button').nth(i).click();
      eq(await timeValue(page, 's'), '1766570400', await page.inputValue('#input'));
    }
    await page.__ctx.close();
  });

  test('time: every Persian line starts with a Persian letter', async () => {
    const page = await openTime({ lang: 'fa' });
    await page.click('summary');
    for (const text of ['1766570400', '1404/12/30', '']) {
      await page.fill('#input', text);
      const r = await page.$$eval('h1, h2, .lead, label, option, .reading, .name, .detail, .words, .copy, summary, #examples span, footer',
        els => els.map(e => e.textContent).filter(Boolean));
      assert(r.length > 25, r.length + ' lines checked');
      eq(r.filter(s => !/^[\u0621-\u06CC]/.test(s)).join(' | '), '', 'lines');
    }
    await page.__ctx.close();
  });

  test('time fits a phone: 44px targets, 16px fields, no scroll at 200% text or 320px', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await context.route(u => !u.href.startsWith(base), r => r.abort());
    const phone = await context.newPage();
    await phone.goto(base + '/time/index.html?lang=fa');
    await phone.click('summary');
    const seen = await phone.$$eval('button, input, select, summary', els => els.filter(e => e.offsetParent).map(e =>
      ({ n: e.id || e.textContent, h: e.getBoundingClientRect().height, f: e.matches('input, select') ? parseFloat(getComputedStyle(e).fontSize) : 16 })));
    assert(seen.length > 20, seen.length + ' targets checked');
    eq(seen.filter(e => e.h < 44 || e.f < 16).map(e => e.n).join(), '', 'too small');
    const wrapped = await phone.$$eval('.value', els => els.filter(e => e.getBoundingClientRect().height > 1.9 * parseFloat(getComputedStyle(e).fontSize)).map(e => e.textContent));
    eq(wrapped.join(), '', 'values broken over two lines');
    await context.close();
    for (const lang of ['fa', 'en']) for (const [width, zoom] of [[390, 200], [320, 200], [1280, 200], [320, 100]]) {
      const page = await openTime({ lang, width });
      await page.addStyleTag({ content: 'html { font-size: ' + zoom + '% }' });
      await page.click('summary');
      await page.fill('#input', '0001-01-01T00:00:00');
      await noHScroll(page).catch(e => { throw new Error(lang + ' ' + width + 'px ' + zoom + '%: ' + e.message); });
      await page.__ctx.close();
    }
  });

  test('time text reaches 4.5:1 and its field borders 3:1 in both themes', async () => {
    for (const scheme of ['light', 'dark']) {
      const page = await openTime({ scheme });
      const c = await page.evaluate(() => Object.fromEntries(['bg', 'surface', 'code-bg', 'text', 'muted', 'accent', 'accent-text', 'weak', 'focus', 'control-border'].map(n => {
        const h = getComputedStyle(document.documentElement).getPropertyValue('--' + n).trim();
        return [n, [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))];
      })));
      for (const [a, b, min] of [['text', 'surface', 4.5], ['text', 'bg', 4.5], ['text', 'code-bg', 4.5], ['muted', 'surface', 4.5], ['muted', 'bg', 4.5],
        ['weak', 'surface', 4.5], ['accent-text', 'accent', 4.5], ['focus', 'surface', 3], ['focus', 'bg', 3], ['control-border', 'surface', 3], ['control-border', 'bg', 3]]) {
        const v = contrast(c[a], c[b]);
        assert(v >= min, scheme + ': --' + a + ' on --' + b + ' is ' + v.toFixed(2));
      }
      await page.__ctx.close();
    }
  });

  test('time in a tab: embedded, follows the bar language, asks before losing typed text', async () => {
    const page = await workspace(['time']);
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    let frame = await toolFrame(page, 1);
    await frame.waitForSelector('html.embedded', { state: 'attached' });
    eq(await frame.isHidden('.back') && await frame.isHidden('#langToggle'), true, 'own header links hidden');
    await page.click('#langToggle');
    await frame.waitForFunction(() => document.documentElement.lang === 'fa');
    await frame.fill('#input', '0');
    await page.waitForTimeout(100);
    await page.click('.tab[data-id="t1"] .tab-close');
    eq(dialogs.length, 1, 'asked with text in the box');
    await page.click('.card[data-tool="time"]');
    frame = await toolFrame(page, 2);
    await frame.waitForSelector('html.embedded', { state: 'attached' });
    await frame.fill('#input', '0');
    await frame.click('#now');
    await page.waitForTimeout(100);
    await page.click('.tab[data-id="t2"] .tab-close');
    eq(dialogs.length, 1, 'not asked with an empty box');
    await page.__ctx.close();
  });

  test('time: the language switch updates ?lang= when it is there', async () => {
    const page = await openTime();
    await page.click('#langToggle');
    eq(page.url(), base + '/time/index.html?lang=fa', 'URL');
    await page.reload();
    eq(await page.getAttribute('html', 'lang'), 'fa', 'after a reload');
    await page.__ctx.close();
  });

  const SITE = 'https://tools.whosane.dev/';
  const PAGES = ['', 'reader/', 'pwd-gen/', 'azure-logs/', 'time/', 'json/', 'subtitle-fixer/', 'fa-font-picker/'];
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

  test('every page has a bilingual static head: description, canonical, hreflang, social tags, icons (#30)', async () => {
    for (const dir of PAGES) {
      const html = read(dir + 'index.html'), url = SITE + dir, where = dir || 'root';
      const desc = /<meta name="description" content="([^"]*)"/.exec(html)[1];
      assert(/[\u0600-\u06ff]/.test(desc) && /[a-z]{4}/i.test(desc), where + ': description is not bilingual');
      assert(/<title>[^<]*[\u0600-\u06ff][^<]* \| [A-Za-z][^<]*<\/title>/.test(html), where + ': title is not bilingual');
      for (const tag of [`rel="canonical" href="${url}"`, `hreflang="fa" href="${url}?lang=fa"`,
        `hreflang="en" href="${url}?lang=en"`, `hreflang="x-default" href="${url}"`, `property="og:url" content="${url}"`,
        'property="og:title"', 'property="og:description"', `property="og:image" content="${SITE}og.png"`,
        'name="twitter:card"', 'rel="icon"', 'name="theme-color"']) assert(html.includes(tag), where + ': missing ' + tag);
    }
  });

  test('description, title and canonical follow the language (#30)', async () => {
    for (const dir of PAGES) {
      for (const lang of ['fa', 'en']) {
        const page = await open('/' + dir + 'index.html?lang=' + lang);
        const got = await page.evaluate(() => ({
          title: document.title,
          desc: document.querySelector('meta[name="description"]').content,
          canonical: document.querySelector('link[rel="canonical"]').href,
          icon: document.querySelector('link[rel="icon"]').href,
        }));
        const fa = /[\u0600-\u06ff]/;
        eq(fa.test(got.desc), lang === 'fa', dir + ' ' + lang + ' description language: ' + got.desc);
        eq(fa.test(got.title), lang === 'fa', dir + ' ' + lang + ' title language');
        eq(got.canonical, SITE + dir + '?lang=' + lang, dir + ' canonical');
        await page.__ctx.close();
      }
    }
  });

  test('sitemap, robots.txt, favicon, social image and 404 page exist and reach both hosts (#30)', async () => {
    const map = read('sitemap.xml');
    for (const dir of PAGES) assert(map.includes('<loc>' + SITE + dir + '</loc>'), 'sitemap misses ' + SITE + dir);
    assert(read('robots.txt').includes('Sitemap: ' + SITE + 'sitemap.xml'), 'robots.txt has no sitemap');
    for (const f of ['favicon.ico', 'og.png', '404.html']) assert(fs.statSync(path.join(ROOT, f)).size > 100, f);
    assert(/"not_found_handling":\s*"404-page"/.test(read('wrangler.jsonc')), 'Cloudflare does not serve 404.html');
    assert(read('Dockerfile').includes('error_page 404 /404.html;'), 'nginx does not serve 404.html');
  });

  test('the 404 page is in the visitor\'s language and links home from any depth (#30)', async () => {
    for (const lang of ['fa', 'en']) {
      const page = await open('/404.html?lang=' + lang);
      eq(await page.getAttribute('html', 'lang'), lang, 'lang');
      eq(await page.getAttribute('html', 'dir'), lang === 'fa' ? 'rtl' : 'ltr', 'dir');
      eq(await page.getAttribute('main a', 'href'), '/', 'home link');
      eq(/[\u0600-\u06ff]/.test(await page.textContent('main')), lang === 'fa', 'text language');
      await page.__ctx.close();
    }
  });

  test('azure-logs refuses a token wrapped in anything else, so it cannot reach another account (#34)', async () => {
    const page = await open('/azure-logs/index.html?lang=en');
    const q = 'sv=2026-01-01&sig=abc%3D';
    const bad = [
      'BlobEndpoint=https://acct1.blob.core.chinacloudapi.cn/;SharedAccessSignature=' + q,
      'SAS URL: https://acct1.blob.core.chinacloudapi.cn/?' + q,
      '//acct1.blob.core.chinacloudapi.cn/?' + q,
      'BlobEndpoint=https://acct1.blob.core.windows.net/;SharedAccessSignature=' + q,
      'Blob SAS URL https://acct1.blob.core.windows.net/?' + q,
      'BlobSASURL=//acct1.blob.core.chinacloudapi.cn/?' + q,
    ];
    const got = await page.evaluate(list => list.map(v => window.azureLogs.parseSasInput(v).error), bad);
    eq(got.join(), bad.map(() => 'errInput').join(), 'errors');
    const good = [q, '?' + q, q + '&', 'sv=2026-01-01&se=2026-12-31T10:00:00Z&sig=a+b//c='];
    eq((await page.evaluate(list => list.map(v => window.azureLogs.parseSasInput(v).error), good)).join(''), '', 'plain tokens');
  });

  test('reader keeps a short English line with one Persian word left to right (#35)', async () => {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    const word = '\u0642\u0647\u0648\u0647', click = '\u062F\u06A9\u0645\u0647';
    const cases = [['I love ' + word, 'ltr'], ['Click ' + click, 'ltr'], ['Say \u0633\u0644\u0627\u0645', 'ltr'],
      ['API \u062C\u062F\u06CC\u062F', 'rtl'], ['Docker \u0686\u06CC\u0633\u062A', 'rtl']];
    for (const [text, dir] of cases) {
      await page.fill('#input', text);
      eq(await page.getAttribute('#out > *', 'dir'), dir, text);
    }
  });

  test('reader keeps code-looking prose as prose, and addresses after ")" untouched (#35)', async () => {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    await page.check('#markdown');
    const wrong = [];
    for (const text of ['Rock && Roll', 'See (Figure 2);', 'E = mc2', '"Yes": he said', 'class action lawsuits:', 'Name = Ali', 'Overview(2026)']) {
      await page.fill('#input', text);
      if (await page.$('#out pre')) wrong.push(text);
    }
    eq(wrong.join(' | '), '', 'shown as code');
    for (const text of ['cd app && npm i', 'x = 5', 'class Foo(Base):', '"name": "x",', 'render(2);']) {
      await page.fill('#input', text);
      if (!await page.$('#out pre')) wrong.push(text);
    }
    eq(wrong.join(' | '), '', 'no longer code');
    await page.check('#fixLetters');
    const path = 'https://example.com/a_(b)_\u064A';
    await page.fill('#input', path);
    assert((await page.textContent('#out')).includes(path), 'bare address was rewritten');
  });

  test('?lang= follows a language chosen on another page, so a reload keeps it (#37)', async () => {
    for (const dir of ['reader', 'pwd-gen', 'azure-logs']) {
      const page = await open('/' + dir + '/index.html?lang=fa');
      const other = await page.__ctx.newPage();
      await other.goto(base + '/' + dir + '/index.html?lang=fa');
      await other.click('#langToggle');
      await page.waitForFunction(() => document.documentElement.lang === 'en');
      eq(new URL(page.url()).searchParams.get('lang'), 'en', dir);
      await page.__ctx.close();
    }
  });

  test('nested dotfiles stay out of the site and the old reader address has a full canonical (#37, #30)', async () => {
    assert(fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8').split('\n').includes('**/.*'), 'nested dotfiles reach the image');
    assert(fs.readFileSync(path.join(ROOT, 'persian-reader/index.html'), 'utf8').includes('rel="canonical" href="https://tools.whosane.dev/reader/"'), 'canonical');
  });

  test('azure-logs takes a bare token only when every name in it is a SAS parameter (#34)', async () => {
    const page = await open('/azure-logs/index.html?lang=en');
    const q = 'sv=2026-01-01&sp=rl&sig=abc%3D', host = 'acct1.blob.core.chinacloudapi.cn/?';
    const bad = [...['sasUrl=https://', 'sas=', 'source=https://', 'src=https://', 'storageurl=https://'].map(k => k + host + q),
      q + '&url=https://' + host, 'AccountName=acct1&' + q, q + '&account=acct1'];
    const errors = list => page.evaluate(l => l.map(v => window.azureLogs.parseSasInput(v).error), list);
    eq((await errors(bad)).join(), bad.map(() => 'errInput').join(), 'errors');
    const good = ['sv=1&ss=b&srt=sco&sp=rl&se=x&st=x&spr=https&sip=1.2.3.4&sig=a',
      '?sv=1&sr=c&si=p&sdd=1&ses=s&rscc=a&rscd=a&rsce=a&rscl=a&rsct=a&sig=a',
      'sv=1&skoid=a&sktid=a&skt=a&ske=a&sks=b&skv=1&saoid=a&suoid=a&scid=a&sr=c&sig=a&restype=container&comp=list'];
    eq((await errors(good)).join(''), '', 'real tokens');
  });

  test('reader still sees statements as code, and keeps Persian lines that open with English RTL (#35)', async () => {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    for (const text of ['Like \u0628\u0632\u0646\u06CC\u062F', 'Type Error \u062E\u0637\u0627', 'Use Case \u0646\u0645\u0648\u0646\u0647',
      'My Account \u06A9\u062C\u0627\u0633\u062A\u061F', 'Hello World \u0628\u0631\u0646\u0627\u0645\u0647']) {
      await page.fill('#input', text);
      eq(await page.getAttribute('#out > *', 'dir'), 'rtl', text);
    }
    await page.check('#markdown');
    const wrong = [];
    for (const text of ['int x = foo();', 'Foo f = new Foo();', 'new Foo();', 'void f(int a);', 'char *s = strdup("a b");',
      'echo $(date);', 'Host = localhost', 'Debug = True', 'Sleep(1000)']) {
      await page.fill('#input', text);
      if (!await page.$('#out pre')) wrong.push(text);
    }
    eq(wrong.join(' | '), '', 'not shown as code');
  });

  test('reader renders long unbroken input quickly (#46)', async () => {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    for (const markdown of [false, true]) {
      await page.setChecked('#markdown', markdown);
      for (const ch of ['a', '(', 'a.']) {
        const ms = await page.evaluate(text => {
          const box = document.querySelector('#input'), from = performance.now();
          box.value = text;
          box.dispatchEvent(new Event('input', { bubbles: true }));
          return document.querySelector('#out').textContent.length ? performance.now() - from : -1;
        }, ch.repeat(50000 / ch.length));
        assert(ms >= 0 && ms < 1500, `50,000 characters of "${ch}" (markdown ${markdown}) took ${Math.round(ms)} ms`);
      }
    }
  });

  test('azure-logs refuses a second address behind a real URL (#34)', async () => {
    const page = await open('/azure-logs/index.html?lang=en');
    const url = a => 'https://' + a + '.blob.core.windows.net/?sv=1&sp=rl&sig=abc%3D';
    const bad = [url('acct1') + ' ' + url('acct2'), url('acct1') + '\n' + url('acct2'),
      url('acct1') + '&sasUrl=https://acct1.blob.core.chinacloudapi.cn/?sig=x', 'sv=1&sig=a&prefix=https://acct1.blob.core.chinacloudapi.cn/', 'si=acct1.blob.core.chinacloudapi.cn/?x&sig=a'];
    const got = await page.evaluate(l => l.map(v => window.azureLogs.parseSasInput(v).error), bad);
    eq(got.join(), bad.map(() => 'errInput').join(), 'errors');
    eq(await page.evaluate(v => window.azureLogs.parseSasInput(v).error, url('acct1')), '', 'one URL');
  });

  test('json shows long escaped Persian text without freezing (#42)', async () => {
    const page = await open('/json/index.html?lang=en');
    const inner = JSON.stringify(Array.from({ length: 12000 }, (_, id) => ({ id, name: '\u0633\u0644\u0627\u0645' })));
    await page.fill('#input', JSON.stringify({ msg: inner }));
    const from = Date.now();
    await page.check('input[name=view][value=text]');
    await page.waitForFunction(() => document.getElementById('text').textContent.length > 1000);
    const ms = Date.now() - from;
    assert(ms < 3000, 'text view took ' + ms + ' ms');
  });

  test('time reads a basic ISO date and a day-first Jalali date (#43)', async () => {
    const page = await open('/time/index.html?lang=en');
    const utc = async v => { await page.fill('#input', v); return page.textContent('main'); };
    for (const [text, want] of [['20251224', '2025-12-24T00:00:00.000Z'], ['03/10/1404', '1404/10/03 00:00:00'], ['\u06F3/\u06F1\u06F0/\u06F1\u06F4\u06F0\u06F4', '1404/10/03 00:00:00']]) {
      assert((await utc(text)).includes(want), text + ' does not give ' + want);
    }
    await page.fill('#input', '"'.repeat(200000) + 'x');
  });

  test('reader renders many line breaks and link signs quickly (#49)', async () => {
    const page = await open('/reader/index.html?lang=en', { before: mockCdn });
    await page.waitForFunction(() => window.marked && window.DOMPurify);
    const slow = [];
    for (const markdown of [false, true]) {
      await page.setChecked('#markdown', markdown);
      for (const [name, text] of [['line breaks', 'a' + '\n'.repeat(50000) + 'b'], ['paragraphs', 'a\n\n'.repeat(16667)], ['link signs', ']('.repeat(25000)]]) {
        const ms = await page.evaluate(value => {
          const box = document.querySelector('#input');
          box.value = '';
          box.dispatchEvent(new Event('input', { bubbles: true }));
          const from = performance.now();
          box.value = value;
          box.dispatchEvent(new Event('input', { bubbles: true }));
          return document.querySelector('#out').textContent.length ? performance.now() - from : -1;
        }, text);
        if (!(ms >= 0 && ms < 1500)) slow.push(`${name} (markdown ${markdown}) ${Math.round(ms)} ms`);
      }
    }
    eq(slow.join(', '), '', 'too slow');
  });

  test('json draws one very long Persian value quickly and copies all of it (#51)', async () => {
    const page = await open('/json/index.html?lang=en', { init: () => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async s => { window.__copied = s; } } });
    } });
    const value = '\u0633\u0644\u0627\u0645'.repeat(50000);
    await page.fill('#input', JSON.stringify({ msg: value }));
    const ms = await page.evaluate(() => {
      const from = performance.now();
      document.querySelector('input[name=view][value=text]').click();
      document.querySelector('#text').offsetHeight;
      return performance.now() - from;
    });
    assert(ms < 1500, 'text view took ' + Math.round(ms) + ' ms');
    assert(/shown shortened/.test(await page.textContent('#textCut')), 'no note');
    await page.click('#copy');
    eq(await page.evaluate(() => JSON.parse(window.__copied).msg.length), value.length, 'copied value');
  });

  test('json compact view shortens long Persian strings only (#54)', async () => {
    const page = await open('/json/index.html?lang=en');
    const view = async value => {
      await page.fill('#input', JSON.stringify(value));
      await page.check('input[name=view][value=text]');
      await page.check('input[name=indent][value="0"]');
      return [await page.textContent('#text'), await page.textContent('#textCut')];
    };
    const word = '\u0633\u0644\u0627\u0645';
    const records = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: word.repeat(3) }));
    const [plain, none] = await view(records);
    eq(plain, JSON.stringify(records), 'records');
    eq(none, '', 'note');
    const long = 'x' + '\ud83d\ude00'.repeat(15000) + word;
    const [cut, note] = await view([long, 1]);
    assert(cut.endsWith('\u2026",1]') && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut), 'shortened string');
    assert(/Strings longer/.test(note), 'note: ' + note);
  });

  // ---------- subtitle fixer (#56) ----------
  // Persian samples are written here for the tests; escapes keep yeh and kaf unambiguous.
  const S = {
    salam: '\u0633\u0644\u0627\u0645', ketab: '\u0643\u062A\u0627\u0628', arabicY: '\u064A\u0643', persianY: '\u06CC\u06A9',
    mi: '\u0645\u06CC', nemi: '\u0646\u0645\u06CC', ravam: '\u0631\u0648\u0645', ha: '\u0647\u0627', haye: '\u0647\u0627\u06CC', man: '\u0645\u0646',
  };
  const RLE = '\u202B', PDF = '\u202C', ZW = '\u200C';
  const ALL = { letters: true, punct: true, rtl: true, zwnj: true, digits: true };
  const only = key => ({ [key]: true });
  const openSubs = opts => open('/subtitle-fixer/index.html?lang=en', opts);
  const fix = (page, line, options) => page.evaluate(([l, o]) => window.subtitleFixer.fixLine(l, o).out, [line, options]);
  async function fixCases(page, options, cases) {
    for (const [input, want] of cases) eq(await fix(page, input, options), want, JSON.stringify(input));
  }

  test('subtitle fixer: decodes UTF-8, UTF-16 and Windows-1256, with or without a mark, and can be overridden', async () => {
    const page = await openSubs();
    const got = await page.evaluate(word => {
      const { decode } = window.subtitleFixer;
      const head = '1\r\n00:00:01,000 --> 00:00:02,000\r\n';
      const text = head + word + '\r\n';
      const utf16 = (s, be, bom) => Uint8Array.from((bom ? '\uFEFF' + s : s).split('').flatMap(c => {
        const n = c.charCodeAt(0);
        return be ? [n >> 8, n & 255] : [n & 255, n >> 8];
      }));
      const table = new TextDecoder('windows-1256').decode(Uint8Array.from({ length: 256 }, (_, i) => i));
      const cp = s => Uint8Array.from(s.split(''), c => table.indexOf(c));
      const damaged = Uint8Array.from([...new TextEncoder().encode(head + (word + ' ').repeat(20)), 0xFF]);
      const cases = {
        'utf-8': new TextEncoder().encode(text), 'utf-8 bom': new TextEncoder().encode('\uFEFF' + text),
        'utf-16le': utf16(text), 'utf-16be': utf16(text, true), 'utf-16le bom': utf16(text, false, true), 'utf-16be bom': utf16(text, true, true),
        'windows-1256': cp(text), damaged,
      };
      const out = {};
      for (const [name, bytes] of Object.entries(cases)) {
        const d = decode(bytes);
        out[name] = [d.encoding, d.damaged, d.text.startsWith(name === 'damaged' ? head : text) && d.text.includes(word)];
      }
      out.forced = decode(cp(text), 'utf-8').damaged;
      return out;
    }, S.ketab);
    for (const name of ['utf-8', 'utf-8 bom', 'utf-16le', 'utf-16be', 'utf-16le bom', 'utf-16be bom', 'windows-1256']) {
      eq(got[name].join(), [name.replace(' bom', ''), false, true].join(), name);
    }
    eq(got.damaged.join(), 'utf-8,true,true', 'a UTF-8 file with a bad byte');
    eq(got.forced, true, 'override is obeyed');
    await page.__ctx.close();
  });

  test('subtitle fixer: Arabic yeh and kaf become Persian, outside tags only', async () => {
    const page = await openSubs();
    await fixCases(page, only('letters'), [
      [S.arabicY, S.persianY],
      ['<font face="' + S.arabicY + '">' + S.arabicY + '</font>', '<font face="' + S.arabicY + '">' + S.persianY + '</font>'],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: punctuation at the start of a Persian line moves to the end', async () => {
    const page = await openSubs();
    const a = S.salam;
    await fixCases(page, only('punct'), [
      ['.' + a, a + '.'], ['!' + a, a + '!'], ['\u061F' + a, a + '\u061F'], ['\u060C ' + a, a + '\u060C'], ['?!' + a, a + '?!'],
      ['- .' + a, '- ' + a + '.'], ['<i>.' + a + '</i>', '<i>' + a + '.</i>'], ['.<i>' + a + '</i>', '.<i>' + a + '</i>'],
      ['{\\an8}.' + a, '{\\an8}' + a + '.'], [RLE + '.' + a + PDF, RLE + a + '.' + PDF],
      ['...' + a, '...' + a], ['\u2026' + a, '\u2026' + a], ['.' + a + '!', '.' + a + '!'], ['.NET ' + a, '.NET ' + a],
      ['.5', '.5'], ['.hello', '.hello'], ['- ' + a, '- ' + a],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: RTL marks wrap Persian lines and leave English ones', async () => {
    const page = await openSubs();
    const mixed = 'OK ' + S.salam + '!';
    await fixCases(page, only('rtl'), [
      [mixed, RLE + mixed + PDF], [RLE + mixed + PDF, RLE + mixed + PDF], ['\u200F' + mixed, RLE + mixed + PDF],
      ['{\\an8}' + mixed, '{\\an8}' + RLE + mixed + PDF], ['<i>' + mixed + '</i>', RLE + '<i>' + mixed + '</i>' + PDF],
      ['Hello.', 'Hello.'], ['<font face="' + S.salam + '">Hi</font>', '<font face="' + S.salam + '">Hi</font>'],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: ZWNJ joins only the clear cases', async () => {
    const page = await openSubs();
    const { mi, nemi, ravam, ha, haye, man, ketab } = S;
    await fixCases(page, only('zwnj'), [
      [mi + ' ' + ravam, mi + ZW + ravam], [nemi + '  ' + ravam, nemi + ZW + ravam],
      [ketab + ' ' + haye + ' ' + man, ketab + ZW + haye + ' ' + man], [ketab + ' ' + ha + ' ' + man, ketab + ZW + ha + ' ' + man],
      [ketab + ' ' + haye, ketab + ZW + haye],
      // wine, a particle, and words that only begin with these letters
      [mi + ' \u0631\u0627', mi + ' \u0631\u0627'], [mi + ' \u0648 ' + man, mi + ' \u0648 ' + man],
      [ravam + ' ' + ha + '!', ravam + ' ' + ha + '!'], ['\u0633' + mi + ' ' + ravam, '\u0633' + mi + ' ' + ravam],
      [haye + ' ' + haye, haye + ' ' + haye], [mi + ravam, mi + ravam],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: digits become Persian, but not in tags, addresses, Latin words or English lines', async () => {
    const page = await openSubs();
    const a = S.salam;
    await fixCases(page, only('digits'), [
      [a + ' 2024', a + ' \u06F2\u06F0\u06F2\u06F4'], ['\u0661\u0669', '\u06F1\u06F9'],
      [a + ' MP3 4K', a + ' MP3 4K'], ['I am 30.', 'I am 30.'],
      ['<font color="#ff0000">' + a + ' 7</font>', '<font color="#ff0000">' + a + ' \u06F7</font>'],
      [a + ' www.a1.com/2', a + ' www.a1.com/2'],
    ]);
    await page.__ctx.close();
  });

  // Numbers, times, blank lines, mixed endings, tags and a digits-only line of speech.
  const nasty = () => [
    '1', '00:00:01,000 --> 00:00:02,500 X1:10 Y1:20', '{\\an8}<i>.' + S.arabicY + ' 12</i>', '',
    '2', '00:00:03,000 --> 00:00:04,000', '1984', '- !' + S.mi + ' ' + S.ravam, '<font color="#00ff00">' + S.ketab + ' ' + S.haye + '</font>', '',
    '3', '00:00:05,000 --> 00:00:06,000', '1984', '',
    '4', '00:00:07,000 --> 00:00:08,000', 'Hello 5.', '',
  ].join('\r\n');
  const kept = text => {
    const all = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g);
    return JSON.stringify([all.length, all.map(l => /[\r\n]*$/.exec(l)[0]), all.filter((l, i) => /-->/.test(l) || /-->/.test(all[i + 1] || '') || !l.trim()),
      text.match(/<[^<>]*>|\{[^{}]*\}/g)]);
  };

  test('subtitle fixer: timing, cue numbers, order, tags and line endings are identical after every fix', async () => {
    const page = await openSubs();
    const input = nasty();
    const out = await page.evaluate(([t, o]) => window.subtitleFixer.fixSrt(t, o).text, [input, ALL]);
    assert(out !== input, 'nothing was fixed');
    eq(kept(out), kept(input), 'kept parts');
    assert(out.includes('00:00:05,000 --> 00:00:06,000\r\n\u06F1\u06F9\u06F8\u06F4\r\n') || out.includes('\r\n1984\r\n'), 'speech that is a number');
    assert(out.includes('\r\nHello 5.\r\n'), 'English line changed');
    await page.__ctx.close();
  });

  test('subtitle fixer: running twice gives the same result as running once', async () => {
    const page = await openSubs();
    const result = await page.evaluate(([t, o]) => {
      const { fixSrt, fixLine, decode, outputBytes } = window.subtitleFixer;
      const once = fixSrt(t, o).text;
      // Through the downloaded bytes, as a second visit would read them.
      const twice = fixSrt(decode(outputBytes(once)).text, o);
      // And random lines of everything the fixes look at.
      const bits = ['.', '!', '\u061F', ' ', ' ', '-', '...', '1', '\u0661', 'a', '<i>', '</i>', '{\\an8}', '\u202B', '\u202C', '\u200F', '\u200C',
        '\u0645\u06CC', '\u0646\u0645\u06CC', '\u0647\u0627', '\u0647\u0627\u06CC', '\u0633', '\u064A', '\u0643', '"', 'www.x.com', '\u00AB', '\u00BB', ':'];
      const keys = Object.keys(o), bad = [];
      let seed = 1;
      const rand = n => (seed = (seed * 48271) % 2147483647) % n;
      for (let i = 0; i < 30000; i++) {
        const line = Array.from({ length: 1 + rand(10) }, () => bits[rand(bits.length)]).join('');
        const opts = i % 2 ? o : Object.fromEntries(keys.map(k => [k, rand(2) === 1]));
        const a = fixLine(line, opts).out;
        if (fixLine(a, opts).out !== a) { bad.push(JSON.stringify([line, opts])); if (bad.length > 3) break; }
      }
      return { same: twice.text === once, left: twice.changes.length, bad };
    }, [nasty(), ALL]);
    eq(result.bad.join(' '), '', 'lines that change again');
    eq(result.same && result.left, 0, 'second run');
    await page.__ctx.close();
  });

  const srtFile = (name, line) => ({ name, mimeType: 'application/x-subrip', buffer: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n' + line + '\n') });
  async function downloaded(page, click) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click(click)]);
    return [download.suggestedFilename(), fs.readFileSync(await download.path())];
  }

  test('subtitle fixer: a file shows its changed lines and counts, and downloads as .fa.srt', async () => {
    const page = await openSubs();
    await page.setInputFiles('#file', srtFile('movie.srt', '.' + S.arabicY));
    await page.waitForSelector('.change');
    eq(await page.textContent('.line.before span'), '.' + S.arabicY, 'before');
    eq(await page.textContent('.line.after span'), RLE + S.persianY + '.' + PDF, 'after');
    assert(await page.isHidden('#downloadAll'), 'a second download button for one file');
    const chips = await page.$$eval('.chips li', l => l.map(e => e.textContent));
    eq(chips.join('|'), 'Yeh and kaf: 2|Punctuation: 1|RTL marks: 1 lines', 'counts');
    const [name, bytes] = await downloaded(page, '.file button:has-text("Download")');
    eq(name, 'movie.fa.srt', 'name');
    eq(bytes.toString('utf8'), '\uFEFF1\n00:00:01,000 --> 00:00:02,000\n' + RLE + S.persianY + '.' + PDF + '\n', 'content');
    await page.uncheck('input[data-fix=punct]');
    eq(await page.textContent('.line.after span'), RLE + '.' + S.persianY + PDF, 'a toggle redoes the file');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('subtitle fixer: several files come as one zip, other files are refused, and nothing is requested', async () => {
    const page = await openSubs();
    const requests = [];
    page.on('request', r => { if (!/^(data|blob):/.test(r.url())) requests.push(r.url()); });
    await page.setInputFiles('#file', [srtFile('a.srt', S.arabicY), srtFile('a.srt', S.salam), srtFile('b.fa.srt', 'Hi'),
      { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
    await page.waitForSelector('.file >> nth=2');
    eq(await page.locator('.file').count(), 3, 'files');
    assert((await page.textContent('#status')).includes('x.txt'), 'refusal is not said');
    const [name, bytes] = await downloaded(page, '#downloadAll');
    eq(name, 'subtitles.fa.zip', 'zip name');
    const zipPath = path.join(require('os').tmpdir(), 'subs-' + process.pid + '.zip');
    fs.writeFileSync(zipPath, bytes);
    // Python's reader checks every CRC.
    const list = require('child_process').execFileSync('python3', ['-I', '-c',
      'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint("|".join(z.namelist()))', zipPath], { encoding: 'utf8' });
    fs.unlinkSync(zipPath);
    eq(list.trim(), 'a.fa.srt|a (2).fa.srt|b.fa.srt', 'zip entries');
    eq(requests.join(), '', 'requests');
    await page.__ctx.close();
  });

  test('subtitle fixer: dropped files open, the encoding can be changed, and a tab with unsaved files asks before closing', async () => {
    const page = await open('/index.html?lang=en');
    await page.click('.card[data-tool="subtitle-fixer"]');
    const frame = await (await page.waitForSelector('iframe')).contentFrame();
    await frame.waitForSelector('html.embedded', { state: 'attached' });
    await frame.evaluate(word => {
      const data = new DataTransfer();
      data.items.add(new File(['1\n00:00:01,000 --> 00:00:02,000\n' + word + '\n'], 'd.srt'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
    }, S.arabicY);
    await frame.waitForSelector('.change');
    await frame.selectOption('.file select', 'windows-1256');
    assert(!(await frame.textContent('.line.before span')).includes(S.arabicY), 'override not applied');
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
    await page.click('.tab-close >> nth=0');
    eq(dialogs.length, 1, 'asked');
    await page.__ctx.close();
  });

  test('subtitle fixer: punctuation stays put where its end is not certain, and moves before a number', async () => {
    const page = await openSubs();
    const a = S.salam;
    await fixCases(page, only('punct'), [
      ['.' + a + ' -', '.' + a + ' -'], ['\u061F' + a + '-', '\u061F' + a + '-'],
      ['.' + a + ' www.site.com', '.' + a + ' www.site.com'], ['.' + a + ' www.site.com {note}', '.' + a + ' www.site.com {note}'],
      ['.' + a + ' www.site.com ' + a, a + ' www.site.com ' + a + '.'], ['<i>.' + a + '</i>{\\i0}', '<i>' + a + '.</i>{\\i0}'],
      ['!\u06F2\u06F0 ' + a, '\u06F2\u06F0 ' + a + '!'], ['.5 ' + a, '.5 ' + a],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: paired direction marks inside a line are not left unbalanced', async () => {
    const page = await openSubs();
    const a = S.salam, LRE = '\u202A';
    await fixCases(page, only('rtl'), [
      [RLE + a + ' John', RLE + a + ' John' + PDF], [LRE + 'John' + PDF + ' ' + a, RLE + LRE + 'John' + PDF + ' ' + a + PDF],
      ['color="#112233">' + a + '</font>', 'color="#112233">' + a + '</font>'], ['<font ' + a, '<font ' + a],
      ['\uFEB3\uFEFC\uFEE1', RLE + '\uFEB3\uFEFC\uFEE1' + PDF],
    ]);
    await page.__ctx.close();
  });

  test('subtitle fixer: ZWNJ leaves the month, wine and laughter alone; entities keep their digits', async () => {
    const page = await openSubs();
    const { mi, ravam, ha, salam } = S;
    const month = '\u0645\u0627\u0647 ' + mi + ' ', wine = mi + ' \u0646\u0627\u0628', laugh = salam + ' ' + ha + ' ' + ha + ' ' + ha;
    await fixCases(page, only('zwnj'), [[month + ravam, month + ravam], [wine, wine], [laugh, laugh]]);
    await fixCases(page, only('digits'), [['&#1740; ' + salam, '&#1740; ' + salam]]);
    await fixCases(page, ALL, [[':\u0646' + mi + '(&' + PDF + '-!1http://', await fix(page, await fix(page, ':\u0646' + mi + '(&' + PDF + '-!1http://', ALL), ALL)]]);
    await page.__ctx.close();
  });

  test('subtitle fixer: a damaged timing line or a stray cue number is never rewritten', async () => {
    const page = await openSubs();
    const times = ['00:00:03, 000 --> 00:00:04, 000', '00:03,000 --> 00:04,000', '-00:00:03,000 --> 00:00:04,000',
      '00:00:03,000 \u2192 00:00:04,000', '\u200F00:00:03,000 --> 00:00:04,000', '00:00:03,000 -> 00:00:04,000', '00:00:03,000  00:00:04,000'];
    const inputs = [...times.map(t => '1\n00:00:01,000 --> 00:00:02,000\nx\n\n2\n' + t + '\ny\n'),
      '1\n00:00:01,000 --> 00:00:02,000\nx\n\n\u200F2\n00:00:03,000 --> 00:00:04,000\ny\n', '1\n00:00:01,000 --> 00:00:02,000\nx\n\n2\n\n'];
    const got = await page.evaluate(([l, o]) => l.map(t => window.subtitleFixer.fixSrt(t, o).text), [inputs, { digits: true }]);
    eq(got.map((t, i) => t === inputs[i] ? '' : i).join(''), '', 'changed inputs');
    await page.__ctx.close();
  });

  test('subtitle fixer: UTF-16 without a mark that opens in Persian, and short UTF-8 with a bad byte, are read right', async () => {
    const page = await openSubs();
    const got = await page.evaluate(word => {
      const { decode } = window.subtitleFixer;
      const text = (word + ' ').repeat(600) + '\n1\n00:00:01,000 --> 00:00:02,000\n' + word + '\n';
      const utf16 = be => Uint8Array.from(text.split('').flatMap(c => {
        const n = c.charCodeAt(0);
        return be ? [n >> 8, n & 255] : [n & 255, n >> 8];
      }));
      const bad = Uint8Array.from([...new TextEncoder().encode('Hello ' + word), 0xFF]);
      return [decode(utf16(false)).encoding, decode(utf16(true)).encoding, decode(bad).encoding];
    }, S.salam);
    eq(got.join(), 'utf-16le,utf-16be,utf-8', 'encodings');
    await page.__ctx.close();
  });

  test('subtitle fixer: the text under a damaged timing line is still fixed, the line itself is not', async () => {
    const page = await openSubs();
    const times = ['00:00:03, 000 --> 00:00:04, 000', '00;00;03,000 --> 00;00;04,000', '00.00.03,000 --> 00.00.04,000', '00:00:03,000 --&gt; 00:00:04,000'];
    const inputs = times.map(t => '1\n00:00:01,000 --> 00:00:02,000\nx\n\n2\n' + t + '\n\u0643 5\n');
    const got = await page.evaluate(([l, o]) => l.map(t => window.subtitleFixer.fixSrt(t, o).text), [inputs, { letters: true, digits: true }]);
    eq(got.map((t, i) => t === inputs[i].replace('\u0643 5', '\u06A9 \u06F5') ? '' : i).join(''), '', 'wrong results');
    await page.__ctx.close();
  });

  test('subtitle fixer: an inner embedding that is paired stays, and a moved mark is counted', async () => {
    const page = await openSubs();
    const a = S.salam, LRE = '\u202A';
    const inner = a + ' ' + LRE + 'C++' + PDF + ' ' + a;
    await fixCases(page, only('rtl'), [
      [inner, RLE + inner + PDF], [RLE + '.' + a + PDF, RLE + '.' + a + PDF], [RLE + a + PDF + ' John', RLE + RLE + a + PDF + ' John' + PDF],
      ['{\\a' + LRE + '} ' + RLE + a, '{\\a' + LRE + '} ' + RLE + a + PDF],
    ]);
    await fixCases(page, ALL, [[RLE + '.' + a + PDF, RLE + a + '.' + PDF]]);
    const n = await page.evaluate(l => window.subtitleFixer.fixLine(l, { rtl: true }).counts.rtl, a + ' ' + RLE + 'John' + PDF + PDF);
    eq(String(n), '1', 'counted');
    await page.__ctx.close();
  });

  test('subtitle fixer: half a tag blocks only what could land inside it', async () => {
    const page = await openSubs();
    const a = S.salam;
    await fixCases(page, ALL, [['<i>.\u0643</i', '<i>.\u06A9</i'], ['\u0643 a<b', '\u06A9 a<b'],
      ['color=red>' + a + '</font>', 'color=red>' + a + '</font>']]);
    await fixCases(page, only('punct'), [[':30 ' + a, ':30 ' + a]]);
    await page.__ctx.close();
  });

  test('subtitle fixer: one stray zero byte is not UTF-16, and curly quotes with a bad byte stay UTF-8', async () => {
    const page = await openSubs();
    const got = await page.evaluate(() => {
      const { decode } = window.subtitleFixer;
      const head = [...new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n')];
      const tiny = [...head, 0xD3, 0xE1, 0xC7, 0xE3, 0x0A];
      const names = [0, 1].map(pad => decode(Uint8Array.from([...tiny, ...Array(pad).fill(32), 0])).encoding);
      const quoted = Uint8Array.from([...new TextEncoder().encode('Hello \u201Cyou\u201D'), 0xFF]);
      const short = Uint8Array.from([...head, 0xC8, 0xD1, 0x90, 0x20, 0xD4, 0x98, 0x0A]);
      return [...names, decode(quoted).encoding, decode(short).encoding];
    });
    eq(got.join(), 'windows-1256,windows-1256,utf-8,windows-1256', 'encodings');
    await page.__ctx.close();
  });

  // ---------- subtitle fixer, ASS/SSA (#58) ----------
  const EV = 'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,';
  // The style's font name and the comment hold an Arabic yeh: neither is speech.
  const assFile = events => ['[Script Info]', 'Title: \u064A, 12', 'ScriptType: v4.00+', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, Encoding', 'Style: Default,\u064A Font,20,178', '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,.\u064A 12', ...events, ''].join('\r\n');
  const fixAss = (page, text, options) => page.evaluate(([t, o]) => window.subtitleFixer.fixAss(t, o), [text, options]);

  test('subtitle fixer: only the Text of Dialogue lines changes in ASS, one \\N line at a time', async () => {
    const page = await openSubs();
    const a = S.salam, y = S.arabicY, Y = S.persianY;
    const cases = [
      ['.' + y + ', ' + y, RLE + Y + ', ' + Y + '.' + PDF],
      ['{\\an8}.' + a + '\\N!' + a, '{\\an8}' + RLE + a + '.' + PDF + '\\N' + RLE + a + '!' + PDF],
      ['{\\i1}' + y + '{\\i0}\\n' + y + '\\h' + y, '{\\i1}' + RLE + Y + '{\\i0}\\n' + Y + '\\h' + Y + PDF],
      ['{\\p1}m 0 0 l 10 10{\\p0}', '{\\p1}m 0 0 l 10 10{\\p0}'],
      ['{\\p1}m 0 0 l 10 10{\\p0}' + a + ' 5', '{\\p1}m 0 0 l 10 10{\\p0}' + RLE + a + ' \u06F5' + PDF],
      ['{\\pos(10,20)\\fn' + y + ' Font}{\\k50}' + y, '{\\pos(10,20)\\fn' + y + ' Font}{\\k50}' + RLE + Y + PDF],
      ['Hello\\N30.', 'Hello\\N30.'],
    ];
    const out = await fixAss(page, assFile(cases.map(c => EV + c[0])), ALL);
    eq(out.text, assFile(cases.map(c => EV + c[1])), 'file');
    eq(out.changes.length, 5, 'changed events');
    eq(out.changes[0].time, '0:00:01.00 --> 0:00:02.00', 'time');
    eq(out.changes[0].cue, '1', 'event number');
    const again = await fixAss(page, out.text, ALL);
    eq(again.changes.length === 0 && again.text === out.text, true, 'second run');
    await page.__ctx.close();
  });

  test('subtitle fixer: ASS blocks, drawings, edge spaces and soft breaks follow libass', async () => {
    const page = await openSubs();
    const a = S.salam, y = S.arabicY, Y = S.persianY;
    const text = async (events, head) => (await fixAss(page, (head || '') + assFile(events.map(e => EV + e)), ALL)).text;
    const same = [
      '{\\pos(300, 100){\\b1}a',
      '{\\fn' + y + ' {\\b1}a',
      '{\\p 1}m 0 0 l 100 0{\\p0}',
      '{\\p(1)}m 0 0 l 100 0{\\p(0)}',
      '{\\p1{\\bord0}m 0 0 l 100 0{\\p0}',
    ];
    eq(await text(same), assFile(same.map(e => EV + e)), 'blocks and drawings');
    const cases = [
      [' ' + a + ' \\N ' + a + ' ', ' ' + RLE + a + PDF + ' \\N ' + RLE + a + PDF + ' '],
      ['{\\i1} ' + a + '{\\i0} ', '{\\i1} ' + RLE + a + '{\\i0}' + PDF + ' '],
      ['{\\p1}m 0 0{\\p0}\\h' + a, '{\\p1}m 0 0{\\p0}\\h' + RLE + a + PDF],
      ['.' + a + '\\h', RLE + a + '.' + PDF + '\\h'],
      ['.' + a + '\\n' + a, RLE + a + '\\n' + a + '.' + PDF],
      ['{\\p}' + y, '{\\p}' + RLE + Y + PDF],
      [S.mi + ' ' + S.ravam, RLE + S.mi + ZW + S.ravam + PDF],
      ['{\\q2}.' + a + '\\n' + a, '{\\q2}' + RLE + a + '.' + PDF + '\\n' + RLE + a + PDF],
    ];
    eq(await text(cases.map(c => c[0])), assFile(cases.map(c => EV + c[1])), 'lines');
    const wrap = '[Script Info]\r\nWrapStyle: 2\r\n';
    eq(await text(['.' + a + '\\n' + a], wrap), wrap + assFile([EV + RLE + a + '.' + PDF + '\\n' + RLE + a + PDF]), 'wrap style 2');
    // A bracketed sound effect on a stray line is not a section.
    const stray = await fixAss(page, assFile(['[' + a + ']', EV + y]), ALL);
    eq(stray.changes.length, 1, 'events after a stray bracketed line');
    const two = await fixAss(page, assFile([EV + a + '\\N' + a]), ALL);
    eq(two.totals.rtl, 1, 'lines counted for RTL');
    await page.__ctx.close();
  });

  test('subtitle fixer: a long drawing is cut in the preview and files download as plain bytes', async () => {
    const page = await openSubs();
    const draw = '{\\p1}m 0 0 ' + 'l 10 10 '.repeat(40) + '{\\p0}';
    await page.evaluate(() => {
      const make = URL.createObjectURL.bind(URL);
      URL.createObjectURL = blob => { window.lastType = blob.type; return make(blob); };
    });
    await page.setInputFiles('#file', { name: 'd.ass', mimeType: 'text/plain', buffer: Buffer.from(assFile([EV + draw + S.arabicY])) });
    await page.waitForSelector('.change');
    const shown = await page.textContent('.line.before span');
    assert(shown.length < 80 && shown.includes('\u2026'), 'drawing not cut: ' + shown.length);
    await downloaded(page, '.file button:has-text("Download")');
    eq(await page.evaluate(() => window.lastType), 'application/octet-stream', 'type');
    await page.__ctx.close();
  });

  test('subtitle fixer: ASS tags, breaks and everything outside the text survive random lines, twice as once', async () => {
    const page = await openSubs();
    const result = await page.evaluate(([head, ev, o]) => {
      const bits = ['.', '!', ' ', ' ', '-', '1', 'a', ',', '{\\an8}', '{\\i1}', '{\\p1}', '{\\p0}', '\\N', '\\n', '\\h', '\u202B', '\u202C', '\u200F',
        '\u0645\u06CC', '\u0647\u0627', '\u0633', '\u064A', '\u0643', '\u00AB', ':', '{', '}', '\\'];
      const keys = Object.keys(o), bad = [];
      const kept = t => (t.match(/\{[^{}]*\}|\\[Nnh]/g) || []).join();
      let seed = 1;
      const rand = n => (seed = (seed * 48271) % 2147483647) % n;
      for (let i = 0; i < 20000 && bad.length < 4; i++) {
        const line = Array.from({ length: 1 + rand(10) }, () => bits[rand(bits.length)]).join('');
        const opts = i % 2 ? o : Object.fromEntries(keys.map(k => [k, rand(2) === 1]));
        const a = window.subtitleFixer.fixAss(head + ev + line, opts).text;
        const b = window.subtitleFixer.fixAss(a, opts).text;
        if (a !== b || !a.startsWith(head + ev) || kept(a) !== kept(head + ev + line)) bad.push(JSON.stringify([line, opts]));
      }
      return bad.join(' ');
    }, [assFile([]), EV, ALL]);
    eq(result, '', 'bad lines');
    await page.__ctx.close();
  });

  test('subtitle fixer: ASS and SSA files open beside SRT and download under their own endings', async () => {
    const page = await openSubs();
    const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    const ssa = '[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:00:01.00,0:00:02.00,D,,0,0,0,,' + S.arabicY + '\n';
    await page.setInputFiles('#file', [file('m.ass', assFile([EV + '.' + S.arabicY + '\\N' + S.salam])), file('m.ssa', ssa),
      srtFile('m.srt', S.salam), file('empty.ass', '[Script Info]\n')]);
    await page.waitForSelector('.file >> nth=2');
    eq(await page.locator('.file').count(), 3, 'files');
    assert((await page.textContent('#status')).includes('empty.ass'), 'a file with no dialogue is not refused');
    const card = page.locator('.file').first();
    await card.locator('summary').click();
    eq(await card.locator('.line.before .code').first().textContent(), '\\N', 'the break shows as a tag');
    const [name] = await downloaded(page, '.file:nth-child(2) button:has-text("Download")');
    eq(name, 'm.fa.ssa', 'ssa name');
    const names = await page.evaluate(() => ['m.fa.ASS', 'm.ass', 'm.srt'].map(window.subtitleFixer.outputName));
    eq(names.join(), 'm.fa.ass,m.fa.ass,m.fa.srt', 'names');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  // ---------- Persian font picker (#60) ----------
  const openFonts = async (opts = {}) => {
    const fetched = [], outside = [];
    const page = await open('/fa-font-picker/index.html?lang=' + (opts.lang || 'en'), {
      ...opts,
      before: p => p.on('request', r => {
        const url = r.url();
        if (url.endsWith('.woff2')) fetched.push(url.split('/').pop());
        if (!url.startsWith(base) && !url.startsWith('data:')) outside.push(url);
      }),
    });
    await page.evaluate(() => document.fonts.ready);
    return Object.assign(page, { fetched, outside });
  };
  // Which fonts Chromium really drew a node with, not what the CSS asked for.
  async function drawnWith(page, selector) {
    // Without two frames the protocol can answer for the text the node held before.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const cdp = await page.__ctx.newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    await cdp.detach();
    return fonts;
  }
  const card = id => '#fonts [data-font="' + id + '"]';
  const fontIds = page => page.evaluate(() => window.fontPicker.FONTS.map(f => f.id));
  async function showCard(page, id) {
    await page.locator(card(id)).scrollIntoViewIfNeeded();
    await page.waitForFunction(s => document.querySelector(s).style.fontFamily !== '', card(id) + ' .sample');
    await page.evaluate(() => document.fonts.ready);
  }

  test('font picker: ten cards, each with its license file and source, and no request leaves the site', async () => {
    const page = await openFonts();
    const ids = await fontIds(page);
    eq(ids.length, 10, 'fonts');
    for (const id of ids) {
      await showCard(page, id);
      const links = await page.$$eval(card(id) + ' .meta a', els => els.map(a => a.getAttribute('href')));
      assert(links.some(h => h === 'fonts/' + id + '/OFL.txt') && links.some(h => h.startsWith('https://github.com/')), id + ' links: ' + links);
      for (const href of links.filter(h => h.startsWith('fonts/'))) {
        const file = path.join(ROOT, 'fa-font-picker', href);
        assert(/SIL OPEN FONT LICENSE|Apache License|Bitstream Vera/.test(fs.readFileSync(file, 'utf8')), href);
      }
    }
    eq(page.outside.join(), '', 'requests outside the site');
    eq(realErrors(page).length, 0, 'page errors: ' + realErrors(page).join(' | '));
    await page.__ctx.close();
  });

  test('font picker: a font file is fetched only once its card is seen', async () => {
    const page = await openFonts({ width: 390 });
    await page.waitForTimeout(300);
    assert(page.fetched.includes('Vazirmatn-Variable.woff2'), 'fetched: ' + page.fetched);
    assert(!page.fetched.some(f => /Noto|Markazi|Lalezar|Gandom/.test(f)), 'fetched too early: ' + page.fetched);
    await showCard(page, 'noto-naskh-arabic');
    assert(page.fetched.includes('NotoNaskhArabic-Variable.woff2'), 'not fetched when seen: ' + page.fetched);
    await page.__ctx.close();
  });

  test('font picker: the text and the settings reach every card at once', async () => {
    const page = await openFonts();
    await page.fill('#text', 'تازه ۱۲۳');
    const texts = await page.$$eval('.sample', els => els.map(e => e.textContent));
    eq(texts.length, 10, 'samples');
    assert(texts.every(t => t === 'تازه ۱۲۳'), 'texts: ' + texts);
    await page.fill('#size', '40');
    await page.fill('#leading', '2.5');
    await page.fill('#weight', '700');
    await page.check('input[name="tone"][value="dark"]');
    const styles = await page.$$eval('.sample', els => els.map(e => {
      const s = getComputedStyle(e);
      return [s.fontSize, s.lineHeight, s.fontWeight, s.backgroundColor].join(' ');
    }));
    assert(styles.length === 10 && styles.every(s => s === '40px 100px 700 rgb(17, 17, 19)'), styles.join(' / '));
    await page.__ctx.close();
  });

  test('font picker: in every font, half-spaces and Persian digits come from that font and do not join', async () => {
    const page = await openFonts();
    const ids = await fontIds(page);
    await page.fill('#text', 'می\u200cخواهم کتاب\u200cها خانه\u200cی ۰۱۲۳۴۵۶۷۸۹ ۲۵٬۰۰۰٫۵ «؟؛،»');
    let checked = 0;
    for (const id of ids) {
      await showCard(page, id);
      const drawn = await drawnWith(page, card(id) + ' .sample');
      assert(drawn.length && drawn.every(f => f.isCustomFont), id + ' drew with ' + JSON.stringify(drawn));
      const w = await page.evaluate(async id => {
        const width = text => {
          const span = document.body.appendChild(document.createElement('span'));
          span.style.cssText = 'font: 100px "fp-' + id + '"; white-space: nowrap';
          span.textContent = text;
          const got = span.getBoundingClientRect().width;
          span.remove();
          return got;
        };
        await document.fonts.load('100px "fp-' + id + '"', 'میخواهم');
        return { split: width('می\u200cخواهم'), parts: width('می') + width('خواهم'), joined: width('میخواهم') };
      }, id);
      assert(Math.abs(w.split - w.parts) < 1.5 && Math.abs(w.split - w.joined) > 1.5, id + ' half-space: ' + JSON.stringify(w));
      checked++;
    }
    eq(checked, 10, 'fonts checked');
    await page.__ctx.close();
  });

  test('font picker: a sample looks the same under the Persian and the English page', async () => {
    const shots = [];
    for (const lang of ['fa', 'en']) {
      const page = await openFonts({ lang });
      await page.fill('#text', '۲۵٬۰۰۰٫۵');
      await showCard(page, 'noto-naskh-arabic');
      shots.push(await page.locator(card('noto-naskh-arabic') + ' .sample').screenshot());
      await page.__ctx.close();
    }
    assert(shots[0].equals(shots[1]), 'the number marks change with the page language');
  });

  test('font picker: a load failure is forgotten once another file loads', async () => {
    const page = await openFonts();
    await page.__ctx.route('**/Sahel.woff2', route => route.abort());
    await page.locator(card('sahel')).scrollIntoViewIfNeeded();
    await page.waitForSelector(card('sahel') + ' .note.problem');
    await page.fill('#weight', '700');
    await showCard(page, 'sahel');
    await page.waitForSelector(card('sahel') + ' .note.problem', { state: 'detached' });
    await page.__ctx.close();
  });

  test('font picker: compared cards off screen fetch nothing, and ending keeps the focus', async () => {
    const page = await openFonts({ width: 390 });
    for (const id of ['sahel', 'samim']) await page.check(card(id) + ' input');
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(300);
    await page.fill('#weight', '700');
    await page.waitForTimeout(300);
    assert(!page.fetched.includes('Samim-Bold.woff2'), 'fetched off screen: ' + page.fetched);
    await page.focus('#closeCompare');
    await page.keyboard.press('Enter');
    eq(await page.evaluate(() => document.activeElement.closest('[data-font]')?.dataset.font), 'samim', 'focus');
    await page.__ctx.close();
  });

  test('font picker: each button says its font, and a copy failure stays on screen', async () => {
    const page = await openFonts();
    eq(await page.getByRole('button', { name: 'Copy CSS, Sahel', exact: true }).count(), 1, 'copy button name');
    eq(await page.getByRole('link', { name: 'Download WOFF2, Gandom', exact: true }).count(), 1, 'download name');
    await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('no')); });
    await page.click(card('vazirmatn') + ' .copy');
    await page.waitForTimeout(4500);
    assert((await page.textContent('#status')).includes('Could not copy'), 'the failure message went away');
    await page.__ctx.close();
  });

  test('font picker: a card names exactly the Persian characters its font lacks', async () => {
    const page = await openFonts();
    const ids = await fontIds(page);
    // Alef to ya, digits, separators, punctuation and the hamza forms Persian uses.
    const chars = [...'\u0627\u0622\u0623\u0624\u0626\u0621\u0628\u067E\u062A\u062B\u062C\u0686\u062D\u062E\u062F\u0630\u0631\u0632\u0698\u0633\u0634\u0635\u0636\u0637\u0638\u0639\u063A\u0641\u0642\u06A9\u06AF\u0644\u0645\u0646\u0648\u0647\u06CC\u06C0\u064B\u064E\u064F\u0650\u0651\u0654\u0640\u066A\u066B\u066C\u060C\u061B\u061F\u00AB\u00BB\u06F0\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7\u06F8\u06F9\u2013\u2014\u2026'];
    let checked = 0;
    for (const id of ids) {
      await showCard(page, id);
      // Each file once: every weight of a static font is its own set of glyphs.
      const weights = await page.evaluate(id => Object.keys(window.fontPicker.FONTS.find(f => f.id === id).files || { 400: 0 }).map(Number), id);
      for (const weight of weights) {
      await page.fill('#weight', String(weight));
      await showCard(page, id);
      const lacking = [];
      for (const ch of chars) {
        await page.evaluate(([s, t]) => { document.querySelector(s).textContent = t; }, [card(id) + ' .sample', ch]);
        const drawn = await drawnWith(page, card(id) + ' .sample');
        if (!drawn.every(f => f.isCustomFont)) lacking.push(ch);
      }
      const said = await page.evaluate(([id, w]) => {
        const font = window.fontPicker.FONTS.find(f => f.id === id);
        return font.missing ? font.missing(w) : [];
      }, [id, weight]);
      eq(lacking.sort().join(' '), said.slice().sort().join(' '), id + ' ' + weight);
      const note = await page.textContent(card(id) + ' .note');
      assert(said.every(c => note.includes(c)), id + ' note: ' + note);
      }
      checked++;
    }
    eq(checked, 10, 'fonts checked');
    await page.__ctx.close();
  });

  test('font picker: the download is the file on screen, byte for byte, for each weight', async () => {
    const page = await openFonts();
    for (const [id, weight, file] of [['vazirmatn', 900, 'Vazirmatn-Variable.woff2'], ['sahel', 500, 'Sahel.woff2'], ['shabnam', 200, 'Shabnam-Thin.woff2'], ['gandom', 700, 'Gandom.woff2']]) {
      await page.fill('#weight', String(weight));
      await showCard(page, id);
      const [name, bytes] = await downloaded(page, card(id) + ' .download');
      eq(name, file, id + ' name at ' + weight);
      assert(bytes.equals(fs.readFileSync(path.join(ROOT, 'fa-font-picker/fonts', id, file))), id + ' bytes differ');
      assert(page.fetched.includes(file), id + ' showed another file than ' + file + ': ' + page.fetched);
    }
    assert((await page.textContent(card('gandom') + ' .note')).includes('no weight 700'), 'missing weight is not said');
    await page.__ctx.close();
  });

  test('font picker: the copied CSS works on a blank page from disk, beside the downloaded file', async () => {
    const page = await openFonts();
    await page.__ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    const ids = await fontIds(page);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fp-'));
    const blank = await page.__ctx.browser().newContext();
    const other = await blank.newPage();
    other.__ctx = blank;
    let checked = 0;
    try {
      for (const id of ids) {
        await showCard(page, id);
        await page.click(card(id) + ' .copy');
        const css = await page.evaluate(() => navigator.clipboard.readText());
        const [name, bytes] = await downloaded(page, card(id) + ' .download');
        fs.writeFileSync(path.join(dir, name), bytes);
        fs.writeFileSync(path.join(dir, id + '.html'), '<!doctype html><meta charset="utf-8"><style>\n' + css + '</style><p id="p" dir="rtl">می\u200cخواهم ۱۲۳۴۵۶۷۸۹۰ «سلام»؟</p><p id="en">Hello</p>');
        await other.goto(require('url').pathToFileURL(path.join(dir, id + '.html')).href);
        await other.evaluate(() => document.fonts.ready);
        const fa = await drawnWith(other, '#p'), en = await drawnWith(other, '#en');
        assert(fa.length && fa.every(f => f.isCustomFont), id + ' Persian drew with ' + JSON.stringify(fa));
        assert(en.length && en.every(f => !f.isCustomFont), id + ' unicode-range let English through: ' + JSON.stringify(en));
        checked++;
      }
      eq(checked, 10, 'fonts checked');
    } finally {
      await blank.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await page.__ctx.close();
  });

  test('font picker: two chosen fonts stand side by side, and one under the other on a phone', async () => {
    for (const width of [1280, 390]) {
      const page = await openFonts({ width });
      await page.check(card('sahel') + ' input');
      assert(await page.isHidden('#compare'), 'compared with one font');
      await page.check(card('samim') + ' input');
      await page.check(card('gandom') + ' input');
      eq(await page.$$eval('#columns .card', els => els.map(e => e.dataset.font).join()), 'samim,gandom', 'the newest two');
      eq(await page.isChecked(card('sahel') + ' input'), false, 'the oldest is unticked');
      // Down among the cards the bar is the way back up to the comparison.
      await page.locator(card('noto-naskh-arabic')).scrollIntoViewIfNeeded();
      await page.click('#show');
      await page.waitForSelector('#bar', { state: 'hidden' });
      await page.fill('#text', 'کنار هم');
      eq(await page.$$eval('#columns .sample', els => els.map(e => e.textContent).join('|')), 'کنار هم|کنار هم', 'compared text');
      const [a, b] = await page.$$eval('#columns .card', els => els.map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, h: r.height }; }));
      if (width === 1280) assert(Math.abs(a.y - b.y) < 1 && a.x + 100 < b.x, 'not side by side: ' + JSON.stringify([a, b]));
      else assert(b.y >= a.y + a.h, 'not stacked: ' + JSON.stringify([a, b]));
      await noHScroll(page);
      await page.click('#closeCompare');
      assert(await page.isHidden('#compare') && await page.isHidden('#bar'), 'still comparing');
      await page.__ctx.close();
    }
  });

  test('font picker: works opened from disk', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(require('url').pathToFileURL(path.join(ROOT, 'fa-font-picker/index.html')).href + '?lang=en');
    page.__ctx = context;
    await showCard(page, 'vazirmatn');
    const drawn = await drawnWith(page, card('vazirmatn') + ' .sample');
    assert(drawn.length && drawn.every(f => f.isCustomFont), 'drew with ' + JSON.stringify(drawn) + ' ' + errors.join(' | '));
    eq(errors.join(' | '), '', 'console errors');
    await context.close();
  });

  for (const { name, fn } of tests) {
    try { await fn(); passed++; console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message.split('\n')[0]); }
  }
  await browser.close();
  server.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + planned + ' planned');
  if (planned === 0 || passed + failed !== planned) process.exit(2);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
