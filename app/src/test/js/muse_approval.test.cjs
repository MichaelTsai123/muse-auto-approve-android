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
    return {
      clientBeforeCapture: !!rt.queryClient, clientOnDemand: rt.captureDiagnostics().queryClient,
      once: cards.map(c => c.hasOnce), clicks
    };
  });
  assert.deepEqual(state, { clientBeforeCapture: false, clientOnDemand: true, once: [true, true], clicks: [] });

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
  // 'blocked' means the click definitely did not run, so Kotlin can restore
  // the attempt count and any allow-once grant before the next scan.
  assert.deepEqual(pending.results, [['second', 'blocked'], ['first', 'once']]);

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

test('expand never clicks sort, copy-link, or settings rows', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main>
      <section>
        <div data-testid="hatch-inline-approval-card" data-hatch-approval-surface="panel">
          Website request <button>Deny</button><button>Allow once</button>
        </div>
        <button id="panel-sort" aria-expanded="false">排序</button>
        <button id="panel-copy" aria-expanded="false">複製連結</button>
        <button id="panel-settings" aria-expanded="false">一般網站設定</button>
        <button id="panel-row" aria-expanded="false">需要批准：執行操作</button>
      </section>
      <section data-testid="hatch-inline-approval-card"
               data-hatch-background-approval-surface="true">
        <button id="bg-sort">排序</button>
        <button id="bg-copy">複製連結</button>
        <button id="bg-settings">一般網站設定</button>
      </section>
      <section data-testid="hatch-inline-approval-card"
               data-hatch-background-approval-surface="true">
        <button id="bg-primary" aria-expanded="false"
                data-hatch-approval-primary-action="true"></button>
        <button>Deny</button>
      </section>
      <button id="row-sort" aria-expanded="false">排序</button>
      <button id="row-copy" aria-expanded="false">複製連結</button>
      <button id="row-settings" aria-expanded="false">網站請求設定</button>
      <button id="row-valid" aria-expanded="false">需要核准：存取網站</button>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const previews = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request|網站|請求'
    } });
    rt.scan(true);
    return cards.filter(c => c.preview).map(c => ({ surface: c.surface, text: c.text, t: c.t }));
  });
  // Only the two genuine approval rows are previews. The background card
  // without a toggle and the primary-action-only card produce none.
  assert.deepEqual(previews.map(p => p.surface), ['panel', 'collapsed']);

  const clicks = await page.evaluate(tokens => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    // Even if Kotlin asks to expand every preview, only the genuine
    // approval rows may be clicked.
    tokens.forEach(token => rt.applyCommands([{ t: token, a: 'expand' }]));
    return window.clicks;
  }, previews.map(p => p.t));
  assert.deepEqual(clicks, ['panel-row', 'row-valid']);
});

test('dry run and emergency stop never expand, and duplicate ids are collected once', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main>
      <section data-testid="hatch-inline-approval-card" data-maa-approval-id="dup">
        Website request <button>Deny</button><button>Allow once</button>
      </section>
      <section data-testid="hatch-inline-approval-card" data-maa-approval-id="dup">
        Website request <button>Deny</button><button>Allow once</button>
      </section>
      <button id="row" aria-expanded="false">需要批准：執行操作</button>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    // markItems derives approvalId from React props, so give both cards the
    // same approval object id.
    document.querySelectorAll('[data-testid="hatch-inline-approval-card"]').forEach(el => {
      el.__reactFiber$test = { memoizedProps: { approval: { approvalId: 'dup' } } };
    });
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const result = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    const patterns = {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    };
    rt.configure({ enabled: true, dryRun: true, patterns });
    rt.scan(true);
    const inlineCount = cards.filter(c => !c.preview).length;
    const preview = cards.find(c => c.preview);
    rt.applyCommands([{ t: preview.t, a: 'expand' }]);
    const afterDryRun = clicks.slice();
    rt.configure({ enabled: true, emergencyStopped: true, patterns });
    rt.scan(true);
    rt.applyCommands([{ t: cards.find(c => c.preview).t, a: 'expand' }]);
    const afterEmergency = clicks.slice();
    rt.configure({ enabled: true, patterns });
    rt.scan(true);
    rt.applyCommands([{ t: cards.find(c => c.preview).t, a: 'expand' }]);
    return { inlineCount, afterDryRun, afterEmergency, clicks };
  });
  assert.equal(result.inlineCount, 1);
  assert.deepEqual(result.afterDryRun, []);
  assert.deepEqual(result.afterEmergency, []);
  assert.deepEqual(result.clicks, ['row']);
});

test('auto-switches inside the WebView to the chat holding the pending card', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main id="app">
      <div data-testid="hatch-thread-row" data-slot="context-menu-trigger" data-chat-id="chat-1">
        <span title="目前對話">目前對話</span>
      </div>
      <div id="row-2" data-testid="hatch-thread-row" data-slot="context-menu-trigger" data-chat-id="chat-2">
        <span title="有卡對話">有卡對話</span>
      </div>
      <div id="thread">目前對話內容，沒有卡</div>
      <textarea id="composer"></textarea>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    document.getElementById('app').__reactFiber$test = {
      memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [{
        state: { data: {
          pending: [{ approvalId: 'a1', chatId: 'chat-2' }],
          recent: []
        } }
      }] }) } }
    };
    document.getElementById('row-2').addEventListener('click', () => {
      document.getElementById('thread').innerHTML =
        '<section data-testid="hatch-inline-approval-card" data-maa-approval-id="a1">' +
        'Website request <button>Deny</button><button id="once">Allow once</button></section>';
      document.querySelector('[data-testid="hatch-inline-approval-card"]')
        .__reactFiber$test = { memoizedProps: { approval: { approvalId: 'a1' } } };
    });
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const result = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    const patterns = {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    };
    // Gates closed: auto-switch setting off (default/original mode), dry run,
    // emergency stop, openBackground off, and typing must all prevent it.
    rt.configure({ enabled: true, openBackground: true, patterns });
    rt.scan(true);
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, dryRun: true, patterns });
    rt.scan(true);
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, emergencyStopped: true, patterns });
    rt.scan(true);
    rt.configure({ enabled: true, openBackground: false, autoSwitchChat: true, patterns });
    rt.scan(true);
    // Service/Activity revoked ownership while policy remains enabled:
    // autonomous chat switching must not click either.
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, nativeMonitoring: false, patterns });
    rt.scan(true);
    const composer = document.getElementById('composer');
    composer.value = '打字中';
    composer.focus();
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, patterns });
    rt.scan(true);
    const clicksWhileGated = clicks.slice();
    composer.value = '';
    composer.blur();
    // Gates open: the matching chat row is clicked, then the same-id card
    // appears and is the one approved.
    rt.scan(true);
    const clicksAfterSwitch = clicks.slice();
    rt.scan(true);
    const card = cards.find(c => c.approvalId === 'a1');
    if (card) rt.applyCommands([{ t: card.t, p: false }]);
    return { clicksWhileGated, clicksAfterSwitch, clicks, found: !!card };
  });
  assert.deepEqual(result.clicksWhileGated, []);
  assert.deepEqual(result.clicksAfterSwitch, ['row-2']);
  assert.equal(result.found, true);
  assert.deepEqual(result.clicks, ['row-2', 'once']);
});

test('pending approval without a matching chat is never guessed', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main id="app">
      <div id="row-1" data-testid="hatch-thread-row" data-slot="context-menu-trigger">
        <span title="需要批准的對話">需要批准的對話</span>
      </div>
      <div>目前對話內容，沒有卡</div>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    document.getElementById('app').__reactFiber$test = {
      memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [{
        state: { data: {
          // No chat identifier fields at all: switching must not guess.
          pending: [{ approvalId: 'a1' }],
          recent: []
        } }
      }] }) } }
    };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const clicks = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    rt.scan(true);
    return window.clicks;
  });
  assert.deepEqual(clicks, []);
});

test('hidden small window keeps low-frequency scans and resumes without bursts', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main><section>Website request
      <button>Deny</button><button id="once">Allow once</button>
    </section></main>`);
  await page.evaluate(() => {
    window.reports = 0;
    window.MuseApprove = { onCards: json => { window.reports++; window.cards = JSON.parse(json); } };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, openBackground: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    window.reports = 0;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  // Hidden: no busy loop, but a low-frequency scan still happens so a card
  // can be approved while the small window stays tucked away.
  await page.clock.runFor(4900);
  const hiddenEarly = await page.evaluate(() => reports);
  await page.clock.runFor(200);
  const hiddenLater = await page.evaluate(() => reports);
  assert.ok(hiddenLater > hiddenEarly, `expected hidden scan, got ${hiddenEarly} -> ${hiddenLater}`);
  assert.ok(hiddenLater <= 2, `hidden scans must stay low-frequency, got ${hiddenLater}`);

  // Pulled out for ~2 seconds: immediate scan, without independent burst timers.
  await page.evaluate(() => {
    window.reports = 0;
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const immediate = await page.evaluate(() => reports);
  assert.ok(immediate >= 1, 'return to foreground must scan immediately');
  await page.clock.runFor(1200);
  const afterBurst = await page.evaluate(() => reports);
  assert.equal(afterBurst, 1);
});

test('a structurally marked needs-review row expands to the approval card', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main>
      <p>這段聊天內容提到需要檢閱這個詞，但不是檢閱列。</p>
      <button id="plain-review">檢閱</button>
      <button id="sort" aria-expanded="false">排序</button>
      <div id="review-row" data-testid="hatch-inline-approval-card" data-hatch-background-approval-surface="true">
        <span>一項工作需要檢閱</span><button id="review-action" aria-expanded="false">檢閱</button>
      </div>
      <textarea placeholder="傳送訊息"></textarea>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    document.getElementById('review-action').addEventListener('click', () => {
      document.getElementById('review-row').outerHTML =
        '<section data-testid="hatch-inline-approval-card">Website request' +
        '<button>Deny</button><button id="once">Allow once</button></section>';
    });
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const result = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    const patterns = {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    };
    rt.configure({ enabled: true, dryRun: true, patterns });
    rt.scan(true);
    const previews = cards.filter(c => c.preview);
    // Dry run must not expand the review row either.
    previews.forEach(c => rt.applyCommands([{ t: c.t, a: 'expand' }]));
    const afterDryRun = clicks.slice();
    rt.configure({ enabled: true, emergencyStopped: true, patterns });
    rt.scan(true);
    cards.filter(c => c.preview).forEach(c => rt.applyCommands([{ t: c.t, a: 'expand' }]));
    const afterEmergency = clicks.slice();
    rt.configure({ enabled: true, patterns });
    rt.scan(true);
    const preview = cards.find(c => c.preview);
    rt.applyCommands([{ t: preview.t, a: 'expand' }]);
    rt.scan(true);
    const inline = cards.find(c => !c.preview);
    if (inline) rt.applyCommands([{ t: inline.t, p: false }]);
    return {
      surfaces: previews.map(c => c.surface),
      afterDryRun, afterEmergency,
      inline: !!inline, clicks
    };
  });
  // Only the genuine needs-review row is a preview: the bare 檢閱 button,
  // the chat text mentioning 需要檢閱, and the sort row are all ignored.
  assert.deepEqual(result.surfaces, ['background']);
  assert.deepEqual(result.afterDryRun, []);
  assert.deepEqual(result.afterEmergency, []);
  assert.equal(result.inline, true);
  assert.deepEqual(result.clicks, ['review-action', 'once']);
});

test('unverified review shapes are diagnosed without clicking or exporting text', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 680 } });
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  const longNote = '這是背景說明文字，用來模擬檢閱列帶有較長的補充描述，仍然應該被辨識為同一列。'.repeat(3);
  await page.setContent(`
    <main>
      <p>聊天內容提到需要檢閱，但不是檢閱列。</p>
      <button id="plain-review">檢閱</button>
      <div id="row-a" style="width:640px">
        <div><div><div><div><div><div>
          <span>一項工作需要檢閱</span><span>${longNote}</span>
        </div></div></div></div></div></div>
        <button id="close-a">關閉</button>
        <div id="act-a" style="cursor:pointer"><span id="act-a-icon">›</span> 檢閱 </div>
      </div>
      <div id="row-b">
        <span><span>一項工作需要</span><span>檢閱</span></span>
        <button id="mic-b" aria-label="語音輸入">🎤</button>
        <span id="act-b">檢閱</span>
      </div>
      <div id="row-c" style="cursor:pointer"><span id="row-c-label">一項工作需要檢閱</span></div>
      <div id="row-d">
        <span>一項工作需要檢閱</span>
        <a id="act-d" href="https://example.com/review">檢閱</a>
      </div>
      <textarea placeholder="傳送訊息"></textarea>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.diag = [];
    window.MuseApprove = {
      onCards: json => { window.cards = JSON.parse(json); },
      onDiagnostics: json => { window.diag.push(JSON.parse(json)); },
      onClickResult: (id, kind) => { window.results = (window.results || []).concat(kind); }
    };
    document.addEventListener('click', e => clicks.push(e.target.id));
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const result = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    const before = rt.scans;
    const evidence = rt.captureDiagnostics();
    return { cards, clicks, evidence, scansAdded: rt.scans - before };
  });
  assert.deepEqual(result.cards, []);
  assert.deepEqual(result.clicks, []);
  assert.equal(result.scansAdded, 0);
  assert.equal(result.evidence.scans, 1);
  assert.ok(result.evidence.matches.some(match => match.kind === 'title'));
  assert.ok(result.evidence.matches.some(match => match.kind === 'action'));
  assert.ok(result.evidence.matches.some(match => match.ancestors[0].tag === 'span'));
  const json = JSON.stringify(result.evidence);
  for (const secret of ['act-b', 'review-row', '需要檢閱', 'example.com', '聊天內容']) {
    assert.ok(!json.includes(secret), secret);
  }
});

test('stuck review preview does not block auto-switch forever', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.setContent(`
    <main id="app">
      <div id="row-2" data-testid="hatch-thread-row" data-slot="context-menu-trigger" data-chat-id="chat-2">
        <span title="有卡對話">有卡對話</span>
      </div>
      <div id="review-row" data-testid="hatch-inline-approval-card" data-hatch-background-approval-surface="true">
        <span>一項工作需要檢閱</span><button id="act" aria-expanded="false">檢閱</button>
      </div>
      <textarea id="composer"></textarea>
    </main>`);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.id));
    document.getElementById('app').__reactFiber$test = {
      memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [{
        state: { data: {
          pending: [{ approvalId: 'a1', chatId: 'chat-2' }],
          recent: []
        } }
      }] }) } }
    };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    // Expand is tried first; the row never opens (no handler changes it).
    let preview = cards.find(c => c.preview);
    rt.applyCommands([{ t: preview.t, a: 'expand' }]);
    rt.scan(true);
    preview = cards.find(c => c.preview);
    rt.applyCommands([{ t: preview.t, a: 'expand' }]);
  });
  const beforeWait = await page.evaluate(() => clicks.slice());
  assert.ok(!beforeWait.includes('row-2'), 'switch must wait while expand may still work');
  await page.clock.runFor(4000);
  const afterWait = await page.evaluate(() => {
    window.__MAA_ANDROID_RUNTIME__.scan(true);
    return clicks.slice();
  });
  assert.ok(afterWait.includes('row-2'), 'stuck preview must eventually allow switching');
});


test('ambiguous chat ids and unverified pending URLs cannot switch chats', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <main>
      <button data-testid="hatch-thread-row" data-slot="context-menu-trigger" data-chat-id="same">A</button>
      <button data-testid="hatch-thread-row" data-slot="context-menu-trigger" data-chat-id="same">B</button>
    </main>`);
  await page.evaluate(() => {
    window.clicks = 0;
    document.addEventListener('click', () => clicks++);
    window.MuseApprove = { onCards() {} };
    document.querySelector('main').__reactFiber$test = {
      memoizedProps: { client: { getQueryCache: () => ({ getAll: () => [{
        state: { data: { pending: [
          { approvalId: 'duplicate', chatId: 'same' },
          { approvalId: 'url-only', url: '/unverified' }
        ], recent: [] } }
      }] }) } }
    };
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  assert.deepEqual(await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    rt.configure({ enabled: true, openBackground: true, autoSwitchChat: true, patterns: {
      once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request'
    } });
    rt.scan(true);
    const s = rt.captureDiagnostics();
    return [clicks, s.pendingApprovals, s.pendingWithChatId, s.pendingWithUniqueRow];
  }), [0, 2, 1, 0]);
});

test('a marked compact review row without aria-expanded opens through the expand path', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 406, height: 720 } });
  await page.setContent(`
    <div id="unmarked"><div><p>一項工作需要檢閱</p></div><div><button><span>檢閱</span></button></div></div>
    <div id="row" data-hatch-approval-surface="panel">
      <div><p>一項工作需要檢閱</p></div><div><button id="review"><span>檢閱</span></button></div>
    </div>
    <div data-testid="hatch-inline-approval-card">
      <div><p>一項工作需要檢閱</p></div><div><button data-hatch-approval-primary-action="true"><span>檢閱</span></button></div>
    </div>
  `);
  await page.evaluate(() => {
    window.clicks = [];
    window.MuseApprove = { onCards: json => { window.cards = JSON.parse(json); } };
    document.addEventListener('click', e => clicks.push(e.target.closest('button').id));
    document.getElementById('review').addEventListener('click', () => {
      document.getElementById('row').outerHTML =
        '<section data-testid="hatch-inline-approval-card">Website request' +
        '<button>Deny</button><button id="once">Allow once</button></section>';
    });
  });
  await page.addScriptTag({ path: 'app/src/main/assets/muse_approval.js' });
  const result = await page.evaluate(() => {
    const rt = window.__MAA_ANDROID_RUNTIME__;
    const patterns = { once: '^allow once$', always: '^always allow$', deny: '^deny', context: 'request' };
    rt.configure({ enabled: true, dryRun: true, openBackground: true, patterns });
    rt.scan(true);
    const previews = cards.filter(c => c.preview);
    const token = previews[0]?.t;
    rt.applyCommands([{ t: token, a: 'expand' }]);
    rt.configure({ enabled: true, emergencyStopped: true, openBackground: true, patterns });
    rt.applyCommands([{ t: token, a: 'expand' }]);
    rt.configure({ enabled: true, openBackground: true, patterns });
    const row = document.getElementById('row');
    row.removeAttribute('data-hatch-approval-surface');
    rt.applyCommands([{ t: token, a: 'expand' }]);
    const gatedClicks = clicks.slice();
    row.setAttribute('data-hatch-approval-surface', 'panel');
    rt.applyCommands([{ t: token, a: 'expand' }]);
    rt.scan(true);
    return { surfaces: previews.map(c => c.surface), gatedClicks, clicks, full: cards.some(c => c.hasOnce && !c.preview) };
  });
  assert.deepEqual(result, { surfaces: ['review'], gatedClicks: [], clicks: ['review'], full: true });
});
