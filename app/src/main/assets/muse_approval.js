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
  // 小窓を右上に隠したまま使う場合、hidden で完全停止すると隠れている間
  // 一切承認できず、2秒だけ出しても間に合わない。自動承認が有効な間は
  // 低頻度で走査を続け、表示に戻ったら即時＋短い追走査で処理を急ぐ。
  // Android/HyperOS が隠れた小窓の WebView 自体を凍結する場合は JS では
  // どうにもならないため、その場合も復帰直後の追走査で拾う。
  var HIDDEN_SCAN_INTERVAL_MS = 5000;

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
    switchAttempts: new Map(),
    lastSwitchAt: 0,
    expandClicks: new WeakMap(),
    diag: { reviewAnchors: 0, reviewRows: 0, expandClicks: 0, expandRejected: '' },
    lastDiag: '',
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
    // 起点が見つかっても client が無い場合も 5 秒で再試行する（30 秒待つと
    // 待審 ID の取得が長く遅れる）。provider は通常 start の祖先にいるので、
    // まず祖先チェーンだけを安く確認し、全走査は上限を絞って最後の手段にする。
    RT.queryClientRetryAt = now + 5000;
    for (var anc = start; anc; anc = anc.return) {
      var ancProps = anc.memoizedProps;
      var ancValue = ancProps && ancProps.value;
      if (!ancValue || typeof ancValue.getQueryCache !== 'function') ancValue = ancProps && ancProps.client;
      if (ancValue && typeof ancValue.getQueryCache === 'function') {
        RT.queryClient = ancValue;
        return ancValue;
      }
    }
    var root = start;
    while (root.return) root = root.return;
    var stack = [root];
    for (var n = 0; stack.length && n < 20000; n++) {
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

  // すべての待審（ほかのチャット・予定タスクを含む）を react-query から取る。
  // 確認できている欄位は approvalId / decidedAtMs / policySubject /
  // payloadPreview だけ。チャット識別欄位があるかは実機未確認なので、
  // 自動切換は識別子が正確に対応した場合だけ行う（文言では推測しない）。
  function pendingApprovals() {
    var client = findQueryClient();
    if (!client) return [];
    var all = client.getQueryCache().getAll();
    for (var i = 0; i < all.length; i++) {
      var data = all[i].state && all[i].state.data;
      if (data && Array.isArray(data.pending) && Array.isArray(data.recent)) {
        return data.pending.filter(function (a) { return isApproval(a) && !a.decidedAtMs; });
      }
    }
    return [];
  }

  function markPending() {
    var ids = pendingApprovals().map(function (a) { return a.approvalId; }).join(' ');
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

  function previewDescriptor(preview, surface, rowText) {
    var token = tokenFor(preview);
    RT.tokens.set(token, {
      node: preview, body: preview, buttons: null, preview: true,
      review: surface === 'review'
    });
    // ID・policy はカード本体側に付いていることがあるので、近い祖先も見る。
    var holder = preview.closest('[data-testid="hatch-inline-approval-card"]') || preview;
    function attr(name) {
      return preview.getAttribute(name) || holder.getAttribute(name) || '';
    }
    return {
      t: token,
      text: rowText || textOf(holder) || textOf(preview),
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

  function isAllowOrDenyLabel(el) {
    if (!RT.regex) return false;
    var label = buttonLabel(el);
    return RT.regex.once.test(label) || RT.regex.always.test(label) || RT.regex.deny.test(label);
  }

  // 承認カードの文言として十分に具体的なものだけ。「ウェブサイト」「請求」のような
  // 広い語は一般の設定行にも出るので、畳まれた行の判定には使わない。
  var APPROVAL_ROW_TEXT = /(需要批准|需要核准|待核准|待批准|approval required|needs approval|承認待ち|承認が必要)/i;

  // 入力欄の上に出る「一項工作需要檢閱 / 檢閱」行。開くと承認カードが出る
  // 形態が実機で確認された。ただし「檢閱」単体のボタンは一般の閲覧操作にも
  // 出るので、行全体に「需要檢閱」級の具体的な文言がある場合だけ対象にする。
  var REVIEW_ROW_TEXT = /(需要檢閱|需要審閱|需要审阅|needs review|review required|レビューが必要)/i;
  var REVIEW_ACTION_TEXT = /^(檢閱|審閱|审阅|review|レビュー)$/i;

  // 展開ではなく別の操作をするボタン（並び替え・リンクコピー・設定など）。
  // aria-expanded を持っていても展開対象にはしない。
  var NON_EXPAND_LABEL = /^(排序|sort|複製|复制|copy|分享|share|設定|设置|settings|更多|more|關閉|关闭|close|編輯|编辑|edit|刪除|删除|delete|下載|下载|download|開啟連結|打开链接|open link)/i;

  // 展開対象として認めるのは、構造で確認できる切換控件だけ:
  // aria-expanded="false" を持ち、承認アクション（primary 印・許可/拒否文言）でも
  // メニュー・リンク・別操作ボタンでもないもの。見つからなければ展開を諦める。
  // 以前のように「許可/拒否らしくない最初のボタン」やカード自体へ
  // フォールバックすると、並び替えやコピー等の無関係なボタンを押してしまう。
  function isExpandToggle(el) {
    if (!el || el.getAttribute('aria-expanded') !== 'false') return false;
    if (!isClickable(el)) return false;
    if (matchesAny(el, PRIMARY_SELECTOR)) return false;
    if (el.getAttribute('aria-haspopup') === 'menu') return false;
    if (el.tagName === 'A' && el.getAttribute('href')) return false;
    if (isAllowOrDenyLabel(el)) return false;
    if (NON_EXPAND_LABEL.test(buttonLabel(el))) return false;
    return true;
  }

  // 「需要檢閱」行は実機で入口が button とは限らない（div/span の可能性）、
  // 入力欄のボタンが同じ容器に入る、祖先が深い、入口文言にアイコンや空白が
  // 付く、といった形態差で旧判定（button のみ・容器内ボタン1つ・深さ5・
  // 160字）が丸ごと漏らしていた。そこで「需要檢閱」という具体的な文言を
  // アンカーにテキストノードから行を探し、構造の守衛で誤収集を防ぐ:
  //  - 入力欄（textarea/input/contenteditable）を含む祖先は行ではない
  //    （チャット本文の言及＋近くの「檢閱」ボタンを拾わないため、そこで打ち切る）
  //  - 許可/拒否/primary を含む祖先は既に展開済みのカードなので打ち切る
  //  - 本文要素（p/article/pre 等）を含む祖先はチャット本文として認めない
  //  - 行の高さと文字数に上限を置き、ページ全体を指す祖先を認めない
  // 入口は行の中で文言が「檢閱」だけ（アイコン・空白・記号を除く）の要素。
  // 外部リンク・メニュー・許可/拒否・並び替え等の別操作は入口にしない。
  var REVIEW_ROW_MAX_TEXT = 280;
  var REVIEW_ROW_MAX_HEIGHT = 160;
  var REVIEW_ANCHOR_MAX_VISITS = 30000;

  function reviewActionLabel(el) {
    // アイコン文字・空白・装飾記号を落として「檢閱」だけかを見る。
    return buttonLabel(el).replace(/[^\p{L}]/gu, '');
  }

  function isReviewActionElement(el) {
    if (!el || !isClickable(el)) return false;
    if (el.getAttribute('aria-expanded') === 'true') return false;
    if (matchesAny(el, PRIMARY_SELECTOR)) return false;
    if (el.getAttribute('aria-haspopup') === 'menu') return false;
    if (el.tagName === 'A') {
      var href = el.getAttribute('href') || '';
      // 同じページ内の入口だけ。外站・別パスへのリンクは展開ではない。
      if (href && href.charAt(0) !== '#') {
        try {
          var url = new URL(href, location.href);
          if (url.origin !== location.origin || url.pathname !== location.pathname) return false;
        } catch (e) { return false; }
      }
    }
    if (isAllowOrDenyLabel(el)) return false;
    if (NON_EXPAND_LABEL.test(buttonLabel(el))) return false;
    return REVIEW_ACTION_TEXT.test(reviewActionLabel(el));
  }

  function looksClickable(el) {
    if (el.tagName === 'BUTTON' || el.tagName === 'A') return true;
    if (el.getAttribute('role') === 'button' || el.hasAttribute('aria-expanded')) return true;
    if (el.hasAttribute('tabindex')) return true;
    try {
      return window.getComputedStyle(el).cursor === 'pointer';
    } catch (e) {
      return false;
    }
  }

  // 行の中の「檢閱」入口。クリック可能な外側要素を優先し、無ければ
  // 文言そのものの要素（クリックは親のハンドラへ伝播する）を返す。
  function reviewActionIn(row) {
    var descendants = row.querySelectorAll('*');
    var fallback = null;
    for (var i = 0; i < descendants.length && i < 300; i++) {
      var el = descendants[i];
      if (!isReviewActionElement(el)) continue;
      if (looksClickable(el)) return el;
      if (!fallback || fallback.contains(el)) fallback = el;
    }
    return fallback;
  }

  function reviewRowCandidate(node) {
    if (!node || node === document.body || node === document.documentElement) return null;
    if (node.closest('[data-testid="hatch-inline-approval-card"]')) return null;
    var text = textOf(node);
    if (!text || text.length > REVIEW_ROW_MAX_TEXT) return null;
    if (!REVIEW_ROW_TEXT.test(text)) return null;
    var rect = node.getBoundingClientRect();
    if (rect.height > REVIEW_ROW_MAX_HEIGHT || rect.width < 80) return null;
    var action = reviewActionIn(node);
    if (action) return { row: node, action: action, text: text };
    // 入口要素が無くても、行自体が切換控件なら行を押して開く。
    if (looksClickable(node) && isClickable(node) &&
        !matchesAny(node, PRIMARY_SELECTOR) &&
        node.getAttribute('aria-haspopup') !== 'menu' &&
        !isAllowOrDenyLabel(node) && !NON_EXPAND_LABEL.test(buttonLabel(node))) {
      return { row: node, action: node, text: text };
    }
    return null;
  }

  // アンカーのテキストノードから祖先をたどり、最初に成立する行を返す。
  // 入力欄や許可/拒否を含む祖先に当たったら、それより上は行ではない。
  function reviewRowFromAnchor(anchorEl) {
    var node = anchorEl;
    for (var i = 0; node && i < 9; i++, node = node.parentElement) {
      if (node.querySelector &&
          node.querySelector('textarea, input, [contenteditable="true"]')) return null;
      if (node.querySelector && node.querySelector(PRIMARY_SELECTOR)) return null;
      var buttons = node.querySelectorAll ? node.querySelectorAll(BUTTON_SELECTOR) : [];
      var hasDecision = false;
      for (var j = 0; j < buttons.length; j++) {
        if (isAllowOrDenyLabel(buttons[j])) { hasDecision = true; break; }
      }
      if (hasDecision) return null;
      // チャット本文の言及は本文要素の中にある。行のラベルは本文要素ではない。
      if (node.querySelector &&
          node.querySelector('p, article, blockquote, pre, code, h1, h2, h3, h4, h5, h6')) {
        continue;
      }
      var found = reviewRowCandidate(node);
      if (found) return found;
    }
    return null;
  }

  function findReviewRows() {
    var rows = [];
    var seenActions = new Set();
    if (!document.body) return rows;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var anchors = 0;
    for (var visits = 0; visits < REVIEW_ANCHOR_MAX_VISITS; visits++) {
      var textNode = walker.nextNode();
      if (!textNode) break;
      if (!REVIEW_ROW_TEXT.test(textNode.nodeValue || '')) continue;
      var parent = textNode.parentElement;
      if (!parent || parent.closest('script, style, textarea')) continue;
      anchors++;
      var found = reviewRowFromAnchor(parent);
      if (!found || seenActions.has(found.action)) continue;
      seenActions.add(found.action);
      rows.push(found);
    }
    RT.diag.reviewAnchors = anchors;
    RT.diag.reviewRows = rows.length;
    return rows;
  }

  // 展開直前の再検証: 同じ入口が今も検閱行として成立しているか。
  function isReviewExpandTarget(el) {
    if (!el || !el.isConnected) return false;
    var rows = findReviewRows();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].action === el) return true;
    }
    return false;
  }

  // 畳まれた承認行を開くためのクリック先。確認済みの切換控件だけを返し、
  // 無ければ null（展開しない）。許可・拒否ボタン自体は決して選ばない。
  function expandTarget(card) {
    if (isExpandToggle(card)) return card;
    var toggles = card.querySelectorAll('button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
    var fallback = null;
    for (var i = 0; i < toggles.length; i++) {
      if (!isExpandToggle(toggles[i])) continue;
      // 承認らしい文言を持つ行を優先する（同じカード内の別トグルより先に開く）。
      if (APPROVAL_ROW_TEXT.test(textOf(toggles[i])) || REVIEW_ROW_TEXT.test(textOf(toggles[i]))) return toggles[i];
      if (!fallback) fallback = toggles[i];
    }
    return fallback;
  }

  function collect() {
    var out = [];
    var seen = new Set();
    var seenIds = new Set();
    var collectedScopes = [];

    // approvalId が分かるカードは経路（inline・fallback・preview・バッチ子カード）を
    // またいでも1件だけにする。ID が無いものはノードの重なりで二重収集を防ぐ。
    function pushCard(descriptor, scopeNode) {
      if (descriptor.approvalId) {
        if (seenIds.has(descriptor.approvalId)) return false;
        seenIds.add(descriptor.approvalId);
      }
      out.push(descriptor);
      if (scopeNode) {
        seen.add(scopeNode);
        collectedScopes.push(scopeNode);
      }
      return true;
    }

    function overlapsCollected(node) {
      if (!node) return false;
      for (var i = 0; i < collectedScopes.length; i++) {
        var scope = collectedScopes[i];
        if (scope === node || scope.contains(node) || node.contains(scope)) return true;
      }
      return false;
    }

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
        pushCard(cardDescriptor(scope.node, card, buttons, scope.heading), scope.node);
      }
    }

    // マーキングが無い古い/別レイアウト用のフォールバック: 拒否ボタンから上にたどる
    var allButtons = RT.regex ? document.querySelectorAll(BUTTON_SELECTOR) : [];
    for (var n = 0; n < allButtons.length; n++) {
      var deny = allButtons[n];
      if (!mayBeDenyButton(deny)) continue;
      // 印のあるカード（background 含む）の中は専用経路で扱う。fallback で
      // 同じカードを inline として二重に拾わない。
      if (deny.closest('[data-testid="hatch-inline-approval-card"]') || seen.has(deny)) continue;
      if (!RT.regex.deny.test(buttonLabel(deny)) || !isClickable(deny)) continue;
      var node = deny.parentElement;
      for (var depth = 0; node && depth < MAX_DEPTH; depth++, node = node.parentElement) {
        if (seen.has(node)) break;
        var allow = findAllowButtons(node);
        if (!allow) continue;
        var body = approvalBody(node);
        if (body && !overlapsCollected(node)) {
          pushCard(cardDescriptor(node, body, allow, ''), node);
        }
        break;
      }
    }

    // 右側パネルの「承認待ち」は1件だけ展開され、ほかはプレビュー行になる。
    // パネル内でも一般の開閉行は拾わない: 承認らしい具体的な文言か、
    // マーキング済みの approvalId / policy を持つ切換控件だけを対象にする。
    var panelCard = document.querySelector(PANEL_CARD_SELECTOR);
    var panel = panelCard && panelCard.closest('section');
    if (panel) {
      var previews = panel.querySelectorAll('button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
      for (var p = 0; p < previews.length; p++) {
        var preview = previews[p];
        if (seen.has(preview) || preview.closest(CARD_SELECTOR)) continue;
        if (!isExpandToggle(preview)) continue;
        var markedPreview = preview.hasAttribute(ID_ATTR) || preview.hasAttribute(POLICY_ATTR);
        if (!markedPreview && !APPROVAL_ROW_TEXT.test(textOf(preview)) &&
            !REVIEW_ROW_TEXT.test(textOf(preview))) continue;
        if (overlapsCollected(preview)) continue;
        pushCard(previewDescriptor(preview), preview);
      }
    }

    // ほかのチャットの承認は background surface として畳まれた行で出ることがある
    // （狭い画面では右上パネルの代わりに入力欄の上に出る形態を含む）。
    // そのままでは許可ボタンが見えないので、プレビューとして開いてから判定する。
    // すでに inline カードとして集めた承認は二重に開かない。展開先が構造で
    // 確認できないカードは、誤クリックを避けるため開かずに残す。
    var backgroundCards = document.querySelectorAll(BACKGROUND_CARD_SELECTOR);
    for (var b = 0; b < backgroundCards.length; b++) {
      var bgCard = backgroundCards[b];
      var target = expandTarget(bgCard);
      if (!target || seen.has(target) || overlapsCollected(bgCard)) continue;
      pushCard(previewDescriptor(target, 'background'), target);
    }

    // surface の印が無い畳まれた承認行へのフォールバック。具体的な承認文言を
    // 持つ切換控件だけを対象にし、「ウェブサイト」「請求」のような広い語で
    // 一般の設定行を拾わない。真の容器が実機で確認できたら、ここをその
    // 容器の中だけに限定するのが次の改善。
    if (RT.regex) {
      var rows = document.querySelectorAll(
        'button[aria-expanded="false"], [role="button"][aria-expanded="false"]');
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        if (seen.has(row) || !isExpandToggle(row)) continue;
        if (row.closest('[data-testid="hatch-inline-approval-card"]')) continue;
        if (!APPROVAL_ROW_TEXT.test(textOf(row)) && !REVIEW_ROW_TEXT.test(textOf(row))) continue;
        if (overlapsCollected(row)) continue;
        pushCard(previewDescriptor(row, 'collapsed'), row);
      }
    }

    // 「一項工作需要檢閱 / 檢閱」行。aria-expanded を持たない形態があるため
    // 上の切換控件経路では拾えない。行に具体的な検閱文言があり、クリック先が
    // 構造で確認できる場合だけ preview として開き、中の承認カードは次の
    // 走査で通常の核准規則に判定させる。開くこと自体は核准ではない。
    if (RT.regex) {
      var reviewRows = findReviewRows();
      for (var v = 0; v < reviewRows.length; v++) {
        var review = reviewRows[v];
        if (seen.has(review.action)) continue;
        if (overlapsCollected(review.row) || overlapsCollected(review.action)) continue;
        pushCard(previewDescriptor(review.action, 'review', review.text), review.row);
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

  /* ---------------------- auto-switch to pending chat ---------------------- */

  var SWITCH_MIN_INTERVAL_MS = 5000;
  var SWITCH_MAX_ATTEMPTS = 3;
  var SWITCH_BACKOFF_MS = 10000;

  function idString(value) {
    return (typeof value === 'string' || typeof value === 'number') && String(value)
      ? String(value) : '';
  }

  // pending 物件からチャット識別子を取り出す。欄位名は実機未確認のため、
  // 一般的な候補だけを見る。無ければ空（＝切換しない）。
  function chatIdOfApproval(approval) {
    var direct = idString(approval.chatId) || idString(approval.threadId) ||
      idString(approval.conversationId);
    if (direct) return direct;
    var nested = approval.chat || approval.thread || approval.conversation;
    return nested && typeof nested === 'object' ? idString(nested.id) : '';
  }

  function chatUrlOfApproval(approval) {
    var raw = approval.url || approval.href || approval.chatUrl ||
      approval.threadUrl || approval.conversationUrl || approval.path;
    if (typeof raw !== 'string' || !raw) return '';
    try {
      var url = new URL(raw, location.href);
      // 同站（現在開いている muse.ai）の別パスだけ許可する。
      if (url.origin !== location.origin) return '';
      if (url.pathname === location.pathname) return '';
      return url.href;
    } catch (e) {
      return '';
    }
  }

  // チャット一覧の行から識別子候補を集める（属性・リンク・React props）。
  function chatRowIds(row) {
    var ids = new Set();
    ['data-chat-id', 'data-thread-id', 'data-conversation-id', 'data-id'].forEach(function (name) {
      var value = row.getAttribute(name);
      if (value) ids.add(value);
    });
    var link = row.querySelector('a[href]');
    if (link) {
      try {
        var parts = new URL(link.href, location.href).pathname.split('/').filter(Boolean);
        parts.forEach(function (part) { ids.add(decodeURIComponent(part)); });
      } catch (e) { /* ignore */ }
    }
    var fiber = fiberOf(row);
    for (var i = 0; fiber && i < 12; i++, fiber = fiber.return) {
      var props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      ['chatId', 'threadId', 'conversationId'].forEach(function (name) {
        var value = idString(props[name]);
        if (value) ids.add(value);
      });
      var nested = props.chat || props.thread || props.conversation;
      if (nested && typeof nested === 'object' && idString(nested.id)) ids.add(idString(nested.id));
    }
    return ids;
  }

  function isTyping() {
    var el = document.activeElement;
    if (!el) return false;
    if (el.isContentEditable) return !!textOf(el);
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return !!String(el.value || '');
    return false;
  }

  // 現在のページにカードが無く、ほかのチャットに待審があるときだけ、
  // 識別子が正確に対応するチャット行をクリックして WebView 内で切り替える。
  // 対応が取れない待審は推測で切り替えず、退避して次を見る。公式アプリの
  // 画面には一切触れない（ここは WebView 内の DOM だけ）。
  function maybeSwitchToPendingChat(cards) {
    var now = Date.now();
    var config = RT.config || {};
    if (!config.enabled || !config.autoSwitchChat || !config.openBackground || config.dryRun || config.emergencyStopped) return;
    if (cards.length) {
      // カードが見えている間はそちらを先に処理する。見えた ID の試行は消す。
      cards.forEach(function (card) {
        if (card.approvalId) RT.switchAttempts.delete(card.approvalId);
      });
      // ただし preview を何度開いても展開しないまま残る場合、それが切換を
      // 永久に塞がないよう、展開が行き詰まった preview だけなら切換も試す。
      var blocking = cards.some(function (card) {
        if (!card.preview) return true;
        var entry = RT.tokens.get(card.t);
        var clicks = entry && RT.expandClicks.get(entry.node);
        return !(clicks && clicks.count >= 2 && now - clicks.lastAt >= 3000);
      });
      if (blocking) return;
    }
    if (isTyping()) return;
    if (now - RT.lastSwitchAt < SWITCH_MIN_INTERVAL_MS) return;
    var pending = pendingApprovals();
    for (var i = 0; i < pending.length; i++) {
      var approval = pending[i];
      var attempt = RT.switchAttempts.get(approval.approvalId);
      if (attempt && (attempt.count >= SWITCH_MAX_ATTEMPTS || now < attempt.nextAt)) continue;
      var chatId = chatIdOfApproval(approval);
      var targetRow = null;
      if (chatId) {
        var rows = document.querySelectorAll(CHAT_ROW_SELECTOR);
        for (var r = 0; r < rows.length; r++) {
          if (chatRowIds(rows[r]).has(chatId)) { targetRow = rows[r]; break; }
        }
      }
      var targetUrl = targetRow ? '' : chatUrlOfApproval(approval);
      if (!targetRow && !targetUrl) {
        // 対応が取れないものは退避して次の待審へ。乱クリックはしない。
        var missCount = (attempt ? attempt.count : 0) + 1;
        RT.switchAttempts.set(approval.approvalId, {
          count: missCount,
          nextAt: now + SWITCH_BACKOFF_MS * missCount
        });
        continue;
      }
      var count = (attempt ? attempt.count : 0) + 1;
      RT.switchAttempts.set(approval.approvalId, {
        count: count,
        nextAt: now + SWITCH_BACKOFF_MS * count
      });
      RT.lastSwitchAt = now;
      if (targetRow) targetRow.click();
      else location.assign(targetUrl);
      schedule(600);
      return;
    }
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
    maybeSwitchToPendingChat(cards);
    var payload = JSON.stringify(cards);
    var now = Date.now();
    // カードがある間は内容が同じでも毎回送る。限速で後回しにされたカードが
    // 次の走査で再評価されず、15秒のハートビートまで待たされるのを防ぐため。
    // カードが無いときだけ従来どおり送信を抑えて省電力にする。
    if (!force && !cards.length && payload === RT.lastSignature && now - RT.lastHeartbeat < HEARTBEAT_MS) return;
    RT.lastSignature = payload;
    RT.lastHeartbeat = now;
    try { window.MuseApprove.onCards(payload); } catch (e) { /* bridge is optional */ }
    reportDiagnostics();
    reportChats();
    reportTasks(force);
  }

  // 件数と失敗カテゴリだけを送る。ページ本文・チャット名は含めない。
  function reportDiagnostics() {
    if (!window.MuseApprove || !window.MuseApprove.onDiagnostics) return;
    var json = JSON.stringify(RT.diag);
    if (json === RT.lastDiag) return;
    RT.lastDiag = json;
    try { window.MuseApprove.onDiagnostics(json); } catch (e) { /* bridge is optional */ }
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
        // 展開は中身を読むための操作。実行直前にもう一度、同じ preview の
        // 切換控件でまだ畳まれていること・承認アクションでないことを構造で
        // 確認する。乾跑・緊急停止ではページを一切クリックしない。
        var config = RT.config || {};
        if (config.dryRun || config.emergencyStopped) {
          RT.diag.expandRejected = 'gated';
          notifyResult(action.c, 'expand-rejected:gated');
          return;
        }
        if (!entry.preview) {
          RT.diag.expandRejected = 'not-preview';
          notifyResult(action.c, 'expand-rejected:not-preview');
          return;
        }
        // 検閱行は aria-expanded を持たない形態があるため専用の構造検証を使う。
        // どちらも実行直前に再確認し、承認アクションは決して押さない。
        var stillValid = entry.review
          ? isReviewExpandTarget(entry.node)
          : isExpandToggle(entry.node);
        if (!stillValid) {
          RT.diag.expandRejected = 'revalidate';
          notifyResult(action.c, 'expand-rejected:revalidate');
          reportDiagnostics();
          return;
        }
        var prior = RT.expandClicks.get(entry.node);
        RT.expandClicks.set(entry.node, {
          count: (prior ? prior.count : 0) + 1,
          lastAt: Date.now()
        });
        RT.diag.expandClicks += 1;
        RT.diag.expandRejected = '';
        entry.node.click();
        notifyResult(action.c, 'expand-clicked');
        reportDiagnostics();
        schedule(600);
        return;
      }
      // 直前のクリック直後で触れない場合は、黙って捨てず「押していない」と
      // 区別できる blocked として報告する。Kotlin 側は送信時点で処理済みに
      // しているため、無報告だと成功に見えてしまう。blocked はクリックが
      // 確実に実行されていないので、Kotlin 側で回数・今回だけ許可を戻せる。
      if (RT.settleUntil.get(entry.body) > Date.now()) {
        notifyResult(action.c, 'blocked');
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
    if (!RT.alive) return;
    if (document.visibilityState === 'hidden') {
      // 隠れている間は DOM 変更に即応せず、低頻度の定期走査に任せる。
      if (!(RT.config && RT.config.enabled)) return;
      delay = Math.max(delay, HIDDEN_SCAN_INTERVAL_MS);
    }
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
    if (!RT.alive) return;
    var hidden = document.visibilityState === 'hidden';
    if (hidden && !(RT.config && RT.config.enabled)) return;
    RT.lastScanAt = performance.now();
    RT.timer = setTimeout(function () { RT.scan(); },
      hidden ? HIDDEN_SCAN_INTERVAL_MS : SCAN_INTERVAL_MS);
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
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      // 隠れたら低頻度走査へ切り替える（有効時のみ）。
      RT.scan();
      return;
    }
    // 小窓を数秒だけ出す使い方に合わせ、復帰直後は定時を待たず即走査し、
    // 展開・切換の描画を拾う追走査を短い間隔で2回入れる。
    RT.scan(true);
    setTimeout(function () { RT.scan(true); }, 500);
    setTimeout(function () { RT.scan(true); }, 1100);
  });

  installViewportFix();
  RT.scan(true);
})();
