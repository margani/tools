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
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript' };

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
  const server = await serve();
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();

  async function open(url, opts = {}) {
    const context = await browser.newContext({ viewport: { width: opts.width || 1280, height: 900 }, colorScheme: opts.scheme || 'light' });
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
    for (const tool of ['pwd-gen', 'azure-logs', 'reader']) {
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

  // ---------- shared: languages, layout, tabs ----------
  for (const tool of ['pwd-gen', 'azure-logs', 'reader']) {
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
