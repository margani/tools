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
    assert((await page.textContent('#blobs')).includes('1 unreadable lines'), 'bad line reported');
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
