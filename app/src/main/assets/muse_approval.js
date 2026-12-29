/*
 * muse.ai の承認カードを読み取り、Kotlin 側の判断に従ってボタンを押すスクリプト。
 *
 * 設計方針:
 *  - 判定（何を許可してよいか）は Kotlin 側の ApprovalPolicy が持つ。ここは DOM の読み取りとクリックだけを行う。
 *  - 許可/拒否ボタンの文字判定に使う正規表現は Kotlin から configure() で渡す（判定の正本を1か所に保つ）。
 *  - クリック対象は必ず「許可」系のボタンに限る。拒否ボタンはカードの特定にしか使わない。
 *  - 同じカードを連続で押さないよう、クリック後は少しの間そのカードを触らない。
 */
(function () {
  'use strict';

  if (window.__MAA_ANDROID_RUNTIME__ && window.__MAA_ANDROID_RUNTIME__.alive) return;

  var CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"]:not([data-hatch-background-approval-surface="true"])';
  var BACKGROUND_CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"][data-hatch-background-approval-surface="true"]';
  var PANEL_CARD_SELECTOR = '[data-testid="hatch-inline-approval-card"][data-hatch-approval-surface="panel"]';
  var SUB_APPROVAL_SELECTOR = '[role="button"][aria-expanded]';
  var PRIMARY_SELECTOR = '[data-hatch-approval-primary-action="true"]';
  var MENU_SELECTOR = '[aria-haspopup="menu"]';
  var BUTTON_SELECTOR = 'button, [role="button"]';
  var ID_ATTR = 'data-maa-approval-id';
  var POLICY_ATTR = 'data-maa-policy';
  var SITE_ATTR = 'data-maa-site';
  var PENDING_ATTR = 'data-maa-pending';
  var CHAT_ROW_SELECTOR = '[data-testid="hatch-thread-row"][data-slot="context-menu-trigger"]';

  var MAX_DEPTH = 6;
  var MAX_CONTEXT_TEXT = 1500;
  var MENU_WAIT_MS = 900;
  var SETTLE_MS = 1000;
  var SCAN_DEBOUNCE_MS = 250;
  var MIN_SCAN_INTERVAL_MS = 500;
  var HEARTBEAT_MS = 15000;
  var SCAN_INTERVAL_MS = 2000;

  var RT = window.__MAA_ANDROID_RUNTIME__ = {
    alive: true,
    config: null,
    regex: null,
    tokens: new Map(),
    nodeTokens: new WeakMap(),
    nextToken: 1,
    settleUntil: new WeakMap(),
    lastSignature: '',
    lastHeartbeat: 0,
    lastChats: '',
    queryClient: null,
    queryClientRetryAt: 0,
    lastScanAt: -MIN_SCAN_INTERVAL_MS,
    observer: null,
    timer: null,
    pendingTimer: null
  };

  /* ----------------------------- helpers ----------------------------- */

  function textOf(el) {
    if (!el) return '';
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function buttonLabel(el) {
    var text = textOf(el);
    if (text) return text;
    return String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  }

  // 子要素の途中に非表示の文字があると textContent と表示文字が異なる。
  // 単純なボタンとアイコンだけを事前に絞り、候補は必ず表示文字で再確認する。
  function mayBeDenyButton(el) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    var text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && el.firstElementChild &&
        (el.firstChild !== el.lastChild || el.firstElementChild.firstElementChild)) return true;
    return RT.regex.deny.test(text || String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim());
  }

  function isClickable(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    return el.getClientRects().length > 0;
  }

  function matchesAny(el, selector) {
    try {
      return el.matches(selector);
    } catch (e) {
      return false;
    }
  }

  /* --------------------------- bridge (MAIN world) --------------------------- */

  function fiberOf(el) {
    if (!el) return null;
    var key = Object.keys(el).find(function (k) { return k.indexOf('__reactFiber$') === 0; });
    return key ? el[key] : null;
  }

  function isApproval(value) {
    return !!value && typeof value === 'object' && typeof value.approvalId === 'string';
  }

  // 上にたどって、props に審批データを持つ最初のコンポーネントを探す。バッチカードの各項目は単体、カード全体は配列。
  function approvalsOf(el) {
    var max = 50000;
    var fiber = fiberOf(el);
    for (var i = 0; fiber && i < 12; i++, fiber = fiber.return) {
      var props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      var keys = Object.keys(props);
      for (var j = 0; j < keys.length; j++) {
        var value = props[keys[j]];
        if (isApproval(value)) return [value];
        if (Array.isArray(value) && value.length && value.every(isApproval)) return value;
      }
    }
    return [];
  }

  function destinationOf(approval) {
    var m = String(approval.payloadPreview == null ? '' : approval.payloadPreview).match(/^Destination:\s*(\S+)/m);
    if (!m) return '';
    try { return new URL(m[1]).hostname; } catch (e) { return ''; }
  }

  function setAttr(el, name, value) {
    if (!value) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  function markItems() {
    var nodes = document.querySelectorAll(
      CARD_SELECTOR + ', ' + BACKGROUND_CARD_SELECTOR + ', ' + SUB_APPROVAL_SELECTOR);
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!matchesAny(el, CARD_SELECTOR) && !el.closest('section, [data-testid="hatch-inline-approval-card"]')) continue;
      var approvals = approvalsOf(el);
      var one = approvals.length === 1 ? approvals[0] : null;
      setAttr(el, ID_ATTR, one && one.approvalId);
      setAttr(el, POLICY_ATTR, one && one.policySubject);
      setAttr(el, SITE_ATTR, one && destinationOf(one));
    }
  }

  // react-query のクライアントを探す。見つからない間は間隔を空けて再試行する
  // （毎回の走査で fiber ツリー全体を歩くと長文チャットで重くなるため）。
  function findQueryClient() {
    if (RT.queryClient) return RT.queryClient;
    var now = Date.now();
    if (now < RT.queryClientRetryAt) return null;
    RT.queryClientRetryAt = now + 5000;
    var start = fiberOf(document.querySelector('[data-testid]') || document.body);
    // 先頭の testid が React 管理外でも、body 全体の NodeList は作らない。
    if (!start && document.body) {
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      for (var i = 0; !start && i < 400; i++) {
        var el = walker.nextNode();
        if (!el) break;
        start = fiberOf(el);
      }
    }
    if (!start) return null;
    RT.queryClientRetryAt = now + 30000;
    var root = start;
    while (root.return) root = root.return;
    var stack = [root];
    for (var n = 0; stack.length && n < 50000; n++) {
      var fiber = stack.pop();
      var props = fiber.memoizedProps;
      var value = props && props.value;
      if (!value || typeof value.getQueryCache !== 'function') value = props && props.client;
      if (value && typeof value.getQueryCache === 'function') {
        RT.queryClient = value;
        return value;
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return null;
  }

  // すべての待審 ID（ほかのチャット・予定タスクを含む）を html に付ける
  function markPending() {
    var client = findQueryClient();
    if (!client) return;
    var all = client.getQueryCache().getAll();
    var query = null;
    for (var i = 0; i < all.length; i++) {
      var data = all[i].state && all[i].state.data;
      if (data && Array.isArray(data.pending) && Array.isArray(data.recent)) { query = all[i]; break; }
    }
    if (!query) return;
    var ids = query.state.data.pending
      .filter(function (a) { return isApproval(a) && !a.decidedAtMs; })
      .map(function (a) { return a.approvalId; })
      .join(' ');
    setAttr(document.documentElement, PENDING_ATTR, ids);
  }

  function bridgeTick() {
    try {
      markItems();
      markPending();
    } catch (e) {
      console.warn('[MAA] bridge failed', e);
    }
  }

  /* ---------------------------- card detection ---------------------------- */

  function findAllowButtons(scope) {
    if (!RT.regex) return null;
    var always = null;
    var once = null;
    var nodes = scope.querySelectorAll(BUTTON_SELECTOR);
    for (var i = 0; i < nodes.length; i++) {
      var b = nodes[i];
      if (!isClickable(b)) continue;
      var text = buttonLabel(b);
      if (!always && RT.regex.always.test(text)) always = b;
      else if (!once && (RT.regex.once.test(text) || matchesAny(b, PRIMARY_SELECTOR))) once = b;
    }
    if (!always && !once) return null;
    return { always: always, once: once, menu: scope.querySelector(MENU_SELECTOR) };
  }

  function hasDeny(scope) {
    if (!RT.regex) return false;
    var nodes = scope.querySelectorAll(BUTTON_SELECTOR);
    for (var i = 0; i < nodes.length; i++) {
      if (RT.regex.deny.test(buttonLabel(nodes[i])) && isClickable(nodes[i])) return true;
    }
    return false;
  }

  // ボタン以外の文字がある最初の親をカード本文とみなす。外聯審批らしい文字が無ければ null。
  function approvalBody(node) {
    for (var i = 0; node && i < MAX_DEPTH; i++, node = node.parentElement) {
      var text = textOf(node);
      var buttons = node.querySelectorAll(BUTTON_SELECTOR);
      for (var j = 0; j < buttons.length; j++) text = text.split(buttonLabel(buttons[j])).join(' ');
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      return text.length <= MAX_CONTEXT_TEXT && RT.regex.context.test(text) ? node : null;
    }
    return null;
  }

  function subHeading(item) {
    var head = item.querySelector('span[title]');
    if (!head) return '';
    var parts = [];
    for (var i = 0; i < head.childNodes.length; i++) parts.push(head.childNodes[i].textContent || '');
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function tokenFor(node) {
    var token = RT.nodeTokens.get(node);
    if (token && RT.tokens.has(token) && RT.tokens.get(token).node === node) return token;
    token = RT.nextToken++;
    RT.nodeTokens.set(node, token);
    return token;
  }

  function bodyWithoutButtons(body) {
    var text = textOf(body);
    var buttons = body.querySelectorAll(BUTTON_SELECTOR);
    for (var i = 0; i < buttons.length; i++) {
      var label = buttonLabel(buttons[i]);
      if (label) text = text.split(label).join(' ');
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  function cardDescriptor(node, body, buttons, heading) {
    var token = tokenFor(node);
    RT.tokens.set(token, { node: node, body: body, buttons: buttons, preview: false });
    return {
      t: token,
      text: bodyWithoutButtons(body),
      heading: heading || '',
      policy: node.getAttribute(POLICY_ATTR) || '',
      site: node.getAttribute(SITE_ATTR) || '',
      approvalId: node.getAttribute(ID_ATTR) || '',
      surface: (node.closest('[data-testid="hatch-inline-approval-card"]') || node).getAttribute('data-hatch-approval-surface') || '',
      preview: false,
      hasAlways: !!buttons.always,
      hasOnce: !!buttons.once,
      u: String(location.href || '').slice(0, 500)
    };
  }

  function previewDescriptor(preview, surface) {
    var token = tokenFor(preview);
    RT.tokens.set(token, { node: preview, body: preview, buttons: null, preview: true });
    // ID・policy はカード本体側に付いていることがあるので、近い祖先も見る。
    var holder = preview.closest('[data-testid="hatch-inline-approval-card"]') || preview;
    function attr(name) {
      return preview.getAttribute(name) || holder.getAttribute(name) || '';
    }
    return {
      t: token,
      text: textOf(holder) || textOf(preview),
      heading: '',
      policy: attr(POLICY_ATTR),
      site: attr(SITE_ATTR),
      approvalId: attr(ID_ATTR),
      surface: surface || 'panel',
      preview: true,
      hasAlways: false,
      hasOnce: false,
      u: String(location.href || '').slice(0, 500)
    };
  }

  // 畳まれた承認行を開くためのクリック先。許可・拒否ボタン自体は決して選ばない
  // （中身を読まずに盲目的に押すことになるため）。
  function expandTarget(card) {
    var toggles = card.querySelectorAll('button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
    for (var i = 0; i < toggles.length; i++) {
      if (isClickable(toggles[i]) && !isAllowOrDenyLabel(toggles[i])) return toggles[i];
    }
    if (card.getAttribute('aria-expanded') === 'false' && isClickable(card)) return card;
    var buttons = card.querySelectorAll(BUTTON_SELECTOR);
    for (var j = 0; j < buttons.length; j++) {
      if (isClickable(buttons[j]) && !isAllowOrDenyLabel(buttons[j])) return buttons[j];
    }
    return isClickable(card) ? card : null;
  }

  function isAllowOrDenyLabel(el) {
    if (!RT.regex) return false;
    var label = buttonLabel(el);
    return RT.regex.once.test(label) || RT.regex.always.test(label) || RT.regex.deny.test(label);
  }

  function collect() {
    var out = [];
    var seen = new Set();

    var cards = document.querySelectorAll(CARD_SELECTOR);
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var itemNodes = card.querySelectorAll(SUB_APPROVAL_SELECTOR);
      var scopes = [];
      for (var j = 0; j < itemNodes.length; j++) {
        if (itemNodes[j].querySelector(PRIMARY_SELECTOR)) {
          scopes.push({ node: itemNodes[j], heading: subHeading(itemNodes[j]) });
        }
      }
      if (!scopes.length) scopes.push({ node: card, heading: '' });
      for (var k = 0; k < scopes.length; k++) {
        var scope = scopes[k];
        var marked = scope.node.hasAttribute(ID_ATTR);
        if (!marked && !hasDeny(scope.node)) continue;
        var buttons = findAllowButtons(scope.node);
        if (!buttons) continue;
        out.push(cardDescriptor(scope.node, card, buttons, scope.heading));
        seen.add(scope.node);
      }
    }

    // マーキングが無い古い/別レイアウト用のフォールバック: 拒否ボタンから上にたどる
    var allButtons = RT.regex ? document.querySelectorAll(BUTTON_SELECTOR) : [];
    for (var n = 0; n < allButtons.length; n++) {
      var deny = allButtons[n];
      if (!mayBeDenyButton(deny)) continue;
      if (deny.closest(CARD_SELECTOR) || seen.has(deny)) continue;
      if (!RT.regex.deny.test(buttonLabel(deny)) || !isClickable(deny)) continue;
      var node = deny.parentElement;
      for (var depth = 0; node && depth < MAX_DEPTH; depth++, node = node.parentElement) {
        if (seen.has(node)) break;
        var allow = findAllowButtons(node);
        if (!allow) continue;
        var body = approvalBody(node);
        if (body) {
          out.push(cardDescriptor(node, body, allow, ''));
          seen.add(node);
        }
        break;
      }
    }

    // 右側パネルの「承認待ち」は1件だけ展開され、ほかはプレビュー行になる
    var panelCard = document.querySelector(PANEL_CARD_SELECTOR);
    var panel = panelCard && panelCard.closest('section');
    if (panel) {
      var previews = panel.querySelectorAll('button[aria-expanded="false"]');
      for (var p = 0; p < previews.length; p++) {
        if (previews[p].closest(CARD_SELECTOR) || !isClickable(previews[p])) continue;
        out.push(previewDescriptor(previews[p]));
        seen.add(previews[p]);
      }
    }

    // ほかのチャットの承認は background surface として畳まれた行で出ることがある
    // （狭い画面では右上パネルの代わりに入力欄の上に出る形態を含む）。
    // そのままでは許可ボタンが見えないので、プレビューとして開いてから判定する。
    // すでに inline カードとして集めた承認は二重に開かない。
    var collectedIds = new Set();
    out.forEach(function (card) { if (card.approvalId) collectedIds.add(card.approvalId); });
    var backgroundCards = document.querySelectorAll(BACKGROUND_CARD_SELECTOR);
    for (var b = 0; b < backgroundCards.length; b++) {
      var bgCard = backgroundCards[b];
      var bgId = bgCard.getAttribute(ID_ATTR) || '';
      if (bgId && collectedIds.has(bgId)) continue;
      var target = expandTarget(bgCard);
      if (!target || seen.has(target)) continue;
      out.push(previewDescriptor(target, 'background'));
      seen.add(target);
      if (bgId) collectedIds.add(bgId);
    }

    // surface の印が無い畳まれた承認行へのフォールバック。承認らしい文言を持つ
    // aria-expanded=false の行だけを対象にし、無関係な開閉行は開かない。
    if (RT.regex) {
      var rows = document.querySelectorAll(
        'button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        if (seen.has(row) || !isClickable(row) || isAllowOrDenyLabel(row)) continue;
        if (row.closest('[data-testid="hatch-inline-approval-card"]')) continue;
        var rowText = textOf(row);
        var approvalish = /(需要批准|需要核准|待核准|待批准|approval required|needs approval|承認待ち|承認が必要)/i
          .test(rowText) || RT.regex.context.test(rowText);
        if (!approvalish) continue;
        out.push(previewDescriptor(row, 'collapsed'));
        seen.add(row);
      }
    }

    return out;
  }

  function cleanupTokens() {
    RT.tokens.forEach(function (entry, token) {
      var live = entry && entry.node && entry.node.isConnected;
      if (!live) RT.tokens.delete(token);
    });
  }

  /* ----------------------------- reporting ----------------------------- */

  function reportChats() {
    if (!window.MuseApprove) return;
    var rows = document.querySelectorAll(CHAT_ROW_SELECTOR);
    var names = [];
    for (var i = 0; i < rows.length; i++) {
      var title = rows[i].querySelector('[title]');
      var name = title && title.getAttribute('title');
      if (name && names.indexOf(name) === -1) names.push(name);
    }
    if (!names.length) return;
    var json = JSON.stringify(names);
    if (json === RT.lastChats) return;
    RT.lastChats = json;
    try { window.MuseApprove.onChats(json); } catch (e) { /* bridge is optional */ }
  }

  function report(force) {
    if (!RT.alive || !window.MuseApprove) return;
    // 自動承認がオフでもカードは必ず集めて送る。押すかどうかは Kotlin 側が決めるので、
    // ここで止めると「オフの間に何が承認待ちだったか」が履歴に残らなくなる。
    var cards = collect();
    cleanupTokens();
    var payload = JSON.stringify(cards);
    var now = Date.now();
    // カードがある間は内容が同じでも毎回送る。限速で後回しにされたカードが
    // 次の走査で再評価されず、15秒のハートビートまで待たされるのを防ぐため。
    // カードが無いときだけ従来どおり送信を抑えて省電力にする。
    if (!force && !cards.length && payload === RT.lastSignature && now - RT.lastHeartbeat < HEARTBEAT_MS) return;
    RT.lastSignature = payload;
    RT.lastHeartbeat = now;
    try { window.MuseApprove.onCards(payload); } catch (e) { /* bridge is optional */ }
    reportChats();
    reportTasks(force);
  }

  /* ------------------------------ clicking ------------------------------ */

  // メニューを開いて、条件に合う項目が出るまで待つ（最大 MENU_WAIT_MS）。
  function openMenuItem(menu, test) {
    return new Promise(function (resolve) {
      if (menu.getAttribute('aria-expanded') !== 'true') {
        menu.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, cancelable: true, button: 0, pointerType: 'mouse'
        }));
      }
      var waited = 0;
      var timer = setInterval(function () {
        waited += 100;
        var list = document.getElementById(menu.getAttribute('aria-controls') || '');
        if (list) {
          var items = list.querySelectorAll('[role="menuitem"]');
          for (var i = 0; i < items.length; i++) {
            if (test(buttonLabel(items[i]))) {
              clearInterval(timer);
              resolve(items[i]);
              return;
            }
          }
          clearInterval(timer);
          resolve(null);
          return;
        }
        if (waited >= MENU_WAIT_MS) {
          clearInterval(timer);
          if (menu.getAttribute('aria-expanded') === 'true') {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }
          resolve(null);
        }
      }, 100);
    });
  }

  function clickAndReport(el, kind) {
    if (!el || !el.isConnected || !isClickable(el)) return 'gone';
    el.click();
    return kind;
  }

  async function clickAllow(entry, preferAlways) {
    var buttons = entry.buttons;
    if (!buttons) return 'gone';

    if (preferAlways && !buttons.always && buttons.once && buttons.menu && isClickable(buttons.menu)) {
      var alwaysItem = await openMenuItem(buttons.menu, function (label) {
        return RT.regex.always.test(label);
      });
      return alwaysItem ? clickAndReport(alwaysItem, 'always') : 'gone';
    }

    // 「今回だけ」しか選んでいないのに「常に許可」を押すと権限が強くなるため、
    // 単発の許可ボタンが無いカードではメニューから単発項目を探し、無ければ何もしない。
    if (!preferAlways && !buttons.once && buttons.always && buttons.menu && isClickable(buttons.menu)) {
      var onceItem = await openMenuItem(buttons.menu, function (label) {
        return RT.regex.once.test(label) && !RT.regex.always.test(label);
      });
      return onceItem ? clickAndReport(onceItem, 'once') : 'gone';
    }

    var target = preferAlways ? (buttons.always || buttons.once) : buttons.once;
    if (!target) return 'gone';
    return clickAndReport(target, target === buttons.always ? 'always' : 'once');
  }

  function applyCommands(json) {
    var actions;
    try {
      actions = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      return;
    }
    if (!Array.isArray(actions)) return;
    // 押してよいかの判断は Kotlin 側が済ませている。ここで enabled を見ると、
    // 自動承認オフのときに「今回だけ許可」も実行できなくなる。
    if (!RT.alive) return;
    actions.forEach(function (action) {
      var entry = RT.tokens.get(action.t);
      if (!entry || !entry.node || !entry.node.isConnected) {
        notifyResult(action.c, 'gone');
        return;
      }
      if (action.a === 'expand') {
        // 展開は中身を読むための操作。許可・拒否ボタン自体は決して押さない。
        if (isClickable(entry.node) && !isAllowOrDenyLabel(entry.node)) entry.node.click();
        return;
      }
      // 直前のクリック直後で触れない場合は、黙って捨てず失敗として報告する。
      // Kotlin 側は送信時点で処理済みにしているため、無報告だと成功に見えてしまう。
      if (RT.settleUntil.get(entry.body) > Date.now()) {
        notifyResult(action.c, 'failed');
        return;
      }
      RT.settleUntil.set(entry.body, Date.now() + SETTLE_MS);
      clickAllow(entry, !!action.p).then(function (kind) {
        notifyResult(action.c, kind);
        schedule(600);
      }).catch(function () {
        notifyResult(action.c, 'failed');
      });
    });
  }

  function notifyResult(clickId, kind) {
    if (!clickId) return;
    try { window.MuseApprove.onClickResult(String(clickId), String(kind || 'failed')); } catch (e) { /* bridge is optional */ }
  }

  /* ------------------------------ task status ------------------------------ */

  // タスクの完了/失敗は DOM ではなく react-query のキャッシュから拾う。
  // Muse 側の内部表現に依存するため、見つからないときは何も送らない（誤検知より無通知を選ぶ）。
  var TASK_DONE = ['completed', 'complete', 'done', 'succeeded', 'success', 'finished'];
  var TASK_FAILED = ['failed', 'error', 'errored', 'failure', 'cancelled', 'canceled'];
  var TASK_SCAN_MS = 5000;
  var TASK_MAX_NODES = 400;
  var TASK_STATES = Object.create(null); // id -> 最後に見た終端状態
  var lastTaskScan = 0;

  function statusOf(value) {
    if (!value || typeof value !== 'object') return null;
    var status = value.status || value.state || value.phase;
    if (typeof status !== 'string') return null;
    var s = status.toLowerCase();
    if (TASK_DONE.indexOf(s) !== -1) return 'completed';
    if (TASK_FAILED.indexOf(s) !== -1) return 'failed';
    return null;
  }

  function taskKey(obj) {
    var id = obj.chatId || obj.threadId || obj.taskId || obj.id;
    return id === undefined || id === null ? '' : String(id);
  }

  function chatNameOf(obj) {
    var name = obj.chatName || (obj.chat && obj.chat.name) || obj.title || obj.name;
    return typeof name === 'string' ? name.trim().slice(0, 80) : '';
  }

  // 直近のキャッシュを浅く走査し、非終端→終端の遷移だけを返す。初回観測は記録のみ。
  function collectTaskTransitions(now) {
    var client = findQueryClient();
    if (!client) return [];
    var cache = client.getQueryCache();
    var queries = cache && typeof cache.getAll === 'function' ? cache.getAll() : [];
    var events = [];
    var seen = 0;
    for (var i = 0; i < queries.length && seen < TASK_MAX_NODES; i++) {
      var stack = [queries[i] && queries[i].state && queries[i].state.data];
      var visits = 0;
      while (stack.length && seen < TASK_MAX_NODES && visits < 400) {
        var node = stack.shift();
        visits++;
        if (!node || typeof node !== 'object') continue;
        seen++;
        var status = statusOf(node);
        if (status) {
          var key = taskKey(node);
          if (key) {
            var prev = TASK_STATES[key];
            TASK_STATES[key] = status;
            if (prev && prev !== status) {
              events.push({ id: key, chat: chatNameOf(node), status: status, at: now });
            }
          }
        }
        if (Array.isArray(node)) {
          for (var j = 0; j < node.length && j < 50; j++) stack.push(node[j]);
        } else {
          var keys = Object.keys(node);
          for (var k = 0; k < keys.length && k < 30; k++) {
            var v = node[keys[k]];
            if (v && typeof v === 'object') stack.push(v);
          }
        }
      }
    }
    return events;
  }

  function reportTasks(force) {
    if (!RT.alive || !window.MuseApprove || !window.MuseApprove.onTasks) return;
    var now = Date.now();
    if (!force && now - lastTaskScan < TASK_SCAN_MS) return;
    // 画面が隠れている間は走査しない。復帰時に再同期して、その間の遷移を拾う。
    if (document.visibilityState === 'hidden') return;
    lastTaskScan = now;
    var events = collectTaskTransitions(now);
    if (!events.length) return;
    try { window.MuseApprove.onTasks(JSON.stringify(events)); } catch (e) { /* bridge is optional */ }
  }

  /* ------------------------------ lifecycle ------------------------------ */

  function schedule(delay) {
    if (!RT.alive || document.visibilityState === 'hidden') return;
    clearTimeout(RT.pendingTimer);
    var wait = Math.max(delay, RT.lastScanAt + MIN_SCAN_INTERVAL_MS - performance.now());
    RT.pendingTimer = setTimeout(function () { RT.scan(); }, wait);
  }

  function configure(json) {
    var config;
    try {
      config = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      return;
    }
    RT.config = config;
    var patterns = config.patterns || {};
    RT.regex = {
      always: new RegExp(patterns.always, 'i'),
      once: new RegExp(patterns.once, 'i'),
      deny: new RegExp(patterns.deny, 'i'),
      context: new RegExp(patterns.context, 'i')
    };
    if (!config.enabled) RT.lastSignature = '';
    schedule(0);
  }

  RT.configure = configure;
  RT.applyCommands = applyCommands;
  RT.scan = function (force) {
    // 定期走査と DOM 変更後の走査をまとめる。変更が続いても 2 秒ごとに走査する。
    clearTimeout(RT.pendingTimer);
    clearTimeout(RT.timer);
    if (!RT.alive || document.visibilityState === 'hidden') return;
    RT.lastScanAt = performance.now();
    RT.timer = setTimeout(function () { RT.scan(); }, SCAN_INTERVAL_MS);
    bridgeTick();
    report(!!force);
  };

  /*
   * Issue #8: 一部の端末の WebView では CSS のビューポート高さが 0 として扱われ、
   * vh / dvh を使う Muse のレイアウト（h-dvh など）が潰れて画面が白紙になる。
   * その状態のときだけ、実測した高さで h-dvh 系のクラスを上書きする。
   */
  function viewportHeightBroken() {
    var probe = document.createElement('div');
    probe.style.cssText =
      'position:absolute;top:0;left:0;width:0;height:100vh;visibility:hidden;pointer-events:none';
    (document.body || document.documentElement).appendChild(probe);
    var height = probe.getBoundingClientRect().height;
    if (probe.parentNode) probe.parentNode.removeChild(probe);
    return height === 0 && window.innerHeight > 0;
  }

  function applyViewportHeight() {
    var height = window.innerHeight;
    if (height > 0) document.documentElement.style.setProperty('--maa-vh', height + 'px');
  }

  function installViewportFix() {
    try {
      if (!viewportHeightBroken()) return;
    } catch (e) {
      return;
    }
    if (!document.getElementById('maa-vh-fix')) {
      var style = document.createElement('style');
      style.id = 'maa-vh-fix';
      style.textContent =
        '.h-dvh{height:var(--maa-vh)!important}' +
        '.min-h-dvh{min-height:var(--maa-vh)!important}' +
        '.h-screen{height:var(--maa-vh)!important}' +
        '.min-h-screen{min-height:var(--maa-vh)!important}';
      (document.head || document.documentElement).appendChild(style);
    }
    applyViewportHeight();
    window.addEventListener('resize', applyViewportHeight);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyViewportHeight);
    }
  }

  RT.observer = new MutationObserver(function () { schedule(SCAN_DEBOUNCE_MS); });
  try {
    RT.observer.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {
    console.warn('[MAA] observer failed', e);
  }
  document.addEventListener('visibilitychange', function () { RT.scan(true); });

  installViewportFix();
  RT.scan(true);
})();
