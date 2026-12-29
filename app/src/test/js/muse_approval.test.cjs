// Optional browser regression test (Node 18+, Playwright >= 1.45 with Chromium).
// From the repository root: node --test app/src/test/js/muse_approval.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

test('approval scans preserve mixed layouts and share one schedule', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main>
      <section>Website request
        <button>De<span hidden>icon</span>ny</button>
        <button id="once">Allow once</button>
        <button>Always allow</button>
      </section>
      <section data-testid="hatch-inline-approval-card">Network request
        <button aria-label="Deny"></button><button>Al<span hidden>icon</span>low once</button>
      </section>
      <section>Ignored request <button disabled>Deny</button><button>Allow once</button></section>
    </main>`);
  await page.evaluate(() => {
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.querySelector('main').__reactFiber$test = {
      memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [] }) } }
    };
    window.clicks = [];
    document.addEventListener('click', e => clicks.push(e.target.id));
    // Count scans, including those whose unchanged result never reaches onCards.
    window.scans = 0;
    const query = document.querySelectorAll.bind(document);
    document.querySelectorAll = selector => {
      if (selector === 'button, [role="button"]') window.scans++;
      return query(selector);
    };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const state = await page.evaluate(() => {
    window.rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: false, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    window.scans = 0;
    return { client: !!rt.queryClient, once: cards.map(c => c.hasOnce), clicks };
  });
  assert.deepEqual(state, { client: true, once: [true, true], clicks: [] });

  // A mutation just before the periodic scan must not trigger a second pass.
  await page.clock.runFor(1800);
  await page.evaluate(() => document.body.append('update'));
  await page.clock.runFor(600);
  assert.equal(await page.evaluate(() => scans), 1);

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    document.body.append('background update');
    rt.scan(true);
  });
  await page.clock.runFor(3000);
  assert.equal(await page.evaluate(() => scans), 1);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    rt.applyCommands([{ t: cards.find(c => c.hasAlways).t, p: false }]);
  });
  assert.deepEqual(await page.evaluate(() => [scans, clicks]), [2, ['once']]);
});

test('continuous streaming in a long chat still scans without busy-looping', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  // A long chat: thousands of message nodes already in the DOM.
  await page.setContent('<main id="chat">' +
    '<div class="msg">message</div>'.repeat(3000) +
    '<section>Website request <button>Deny</button><button>Allow once</button></section></main>');
  await page.evaluate(() => {
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    window.scans = 0;
    const query = document.querySelectorAll.bind(document);
    document.querySelectorAll = selector => {
      if (selector === 'button, [role="button"]') window.scans++;
      return query(selector);
    };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: false, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    window.scans = 0;
  });
  assert.equal(await page.evaluate(() => cards.length), 1);

  // Stream tokens: a DOM mutation every 100 ms for 5 seconds. The debounce
  // keeps being pushed back, so only the periodic timer can guarantee scans.
  for (let i = 0; i < 50; i++) {
    await page.evaluate(() => {
      const el = document.createElement('span');
      el.textContent = 'token ';
      document.querySelector('.msg').append(el);
    });
    await page.clock.runFor(100);
  }
  const scans = await page.evaluate(() => window.scans);
  // Scans still happened during streaming (periodic 2 s timer), but the
  // 50 mutations did not turn into anywhere near 50 scans.
  assert.ok(scans >= 2, `expected periodic scans during streaming, got ${scans}`);
  assert.ok(scans <= 6, `expected coalesced scans during streaming, got ${scans}`);
  assert.equal(await page.evaluate(() => cards.length), 1);
});

test('pending cards are re-reported every scan and settle-blocked clicks report failure', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main><section id="card">Website request
      <button>Deny</button><button id="once">Allow once</button>
    </section></main>`);
  await page.evaluate(() => {
    window.reports = 0;
    window.results = [];
    window.clicks = [];
    window.MuseApprove = {
      onCards: json => { window.reports++; window.cards = JSON.parse(json); },
      onClickResult: (id, kind) => window.results.push([id, kind]),
    };
    document.addEventListener('click', e => clicks.push(e.target.id));
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const pending = await page.evaluate(async () => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: false, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    // The payload never changes, but a pending card must be re-reported on
    // every scan so a rate-limited card is re-evaluated instead of waiting
    // for the 15 s heartbeat.
    rt.scan(true);
    const afterFirst = reports;
    rt.scan();
    rt.scan();
    // A second command for the same card inside the settle window must
    // report failure instead of being silently dropped, and must not click.
    const token = cards[0].t;
    rt.applyCommands([{ t: token, p: false, c: 'first' }]);
    rt.applyCommands([{ t: token, p: false, c: 'second' }]);
    await Promise.resolve();
    return { afterFirst, reports, clicks, results };
  });
  assert.equal(pending.reports, pending.afterFirst + 2);
  assert.deepEqual(pending.clicks, ['once']);
  assert.deepEqual(pending.results, [['second', 'failed'], ['first', 'once']]);

  // With no cards left, unchanged reports are suppressed again.
  const empty = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    document.getElementById('card').remove();
    rt.scan();
    const afterRemoval = reports;
    rt.scan();
    rt.scan();
    return { afterRemoval, reports, cards };
  });
  assert.equal(empty.reports, empty.afterRemoval);
  assert.deepEqual(empty.cards, []);
});

test('background and collapsed approval rows are collected as previews and expand to inline cards', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main>
      <section id="bg" data-testid="hatch-inline-approval-card"
               data-hatch-background-approval-surface="true">
        <button id="bg-row" aria-expanded="false">需要批准：允許執行這項操作</button>
      </section>
      <button id="collapsed" aria-expanded="false">需要核准：存取網站</button>
      <button id="unrelated" aria-expanded="false">一般設定項目</button>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    document.getElementById('bg-row').addEventListener('click', () => {
      document.getElementById('bg').outerHTML =
        '<section data-testid="hatch-inline-approval-card">Website request' +
        '<button>Deny</button><button id="once">Allow once</button></section>';
    });
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const previews = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: false, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request|核准|批准'
    } });
    rt.scan(true);
    return cards.map(c => ({ surface: c.surface, preview: c.preview, t: c.t }));
  });
  // Both collapsed approval rows are previews; the unrelated row is ignored.
  assert.deepEqual(previews.map(p => p.surface), ['background', 'collapsed']);
  assert.ok(previews.every(p => p.preview));

  const afterExpand = await page.evaluate(token => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.applyCommands([{ t: token, a: 'expand' }]);
    rt.scan(true);
    const inline = cards.find(c => !c.preview);
    if (inline) rt.applyCommands([{ t: inline.t, p: false }]);
    return { clicks, inline: !!inline, hasOnce: inline && inline.hasOnce };
  }, previews[0].t);
  assert.equal(afterExpand.inline, true);
  assert.equal(afterExpand.hasOnce, true);
  assert.deepEqual(afterExpand.clicks, ['bg-row', 'once']);
});
