// Instagramの一覧ページから各投稿モーダルを安全に巡回し、元画像（複数枚含む）を収集するスクリプト

(() => {
  const CRAWLER_VERSION = 5;
  const STORAGE_KEY_PROCESSED = 'processedShortcodes';
  const MAX_STORED_SHORTCODES = 5000;

  // 同一バージョンが初期化済み、または巡回実行中なら再定義しない
  if (
    window.__instaCrawler?.version === CRAWLER_VERSION ||
    window.__instaCrawler?.isRunning?.()
  ) {
    return;
  }

  const MAX_CAROUSEL_SLIDES = 20;

  const state = {
    running: false,
    stopRequested: false,
    overlayHost: null,
    statusTextEl: null,
    detailTextEl: null,
    actionBtnEl: null
  };

  /**
   * 指定ミリ秒待機する（停止要求があれば早期終了）
   * @param {number} ms
   * @returns {Promise<void>}
   */
  async function sleepInterruptible(ms) {
    const step = 150;
    let elapsed = 0;
    while (elapsed < ms) {
      if (state.stopRequested) return;
      const wait = Math.min(step, ms - elapsed);
      await new Promise((resolve) => setTimeout(resolve, wait));
      elapsed += wait;
    }
  }

  /**
   * ランダムジッター付きの待機時間を算出する
   * @param {number} baseMs
   * @param {number} jitterMs
   * @returns {number}
   */
  function withJitter(baseMs, jitterMs) {
    return baseMs + Math.floor(Math.random() * jitterMs);
  }

  /**
   * 現在のURLからデフォルトの保存フォルダ名を生成する
   * @returns {string}
   */
  function suggestFolderName() {
    const parts = window.location.pathname
      .split('/')
      .map((segment) => segment.trim())
      .filter(Boolean);

    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    if (parts.length === 0) {
      return `instagram_${today}`;
    }

    const label = decodeURIComponent(parts.slice(0, 3).join('_'))
      .replace(/[<>:"/\\|?*\x00-\x1F\s]+/g, '_')
      .slice(0, 40);

    return `instagram_${label}_${today}`;
  }

  /**
   * リンク要素から投稿ショートコードを抽出する
   * @param {HTMLAnchorElement} link
   * @returns {string}
   */
  function extractShortcodeFromLink(link) {
    const href = link.getAttribute('href') || '';
    const match = href.match(/\/(?:p|reel)\/([a-zA-Z0-9_-]+)/);
    return match ? match[1] : '';
  }

  /**
   * ページ内に表示されている投稿エントリのリンク一覧を収集する
   * @param {{ includeReels?: boolean }} options
   * @returns {Array<{ link: HTMLAnchorElement, shortcode: string, href: string }>}
   */
  function collectEntryLinks(options = {}) {
    const includeReels = Boolean(options.includeReels);
    const root = document.querySelector('main') || document.body;
    const selector = includeReels ? 'a[href*="/p/"], a[href*="/reel/"]' : 'a[href*="/p/"]';
    const links = Array.from(root.querySelectorAll(selector));

    const seen = new Set();
    const entries = [];

    for (const link of links) {
      // モーダル内のリンクは除外
      if (link.closest('div[role="dialog"]')) continue;

      const shortcode = extractShortcodeFromLink(link);
      if (!shortcode || seen.has(shortcode)) continue;
      seen.add(shortcode);

      entries.push({
        link,
        shortcode,
        href: link.getAttribute('href') || ''
      });
    }

    return entries;
  }

  /**
   * srcset属性から最大解像度の画像URLを選ぶ
   * @param {HTMLImageElement} img
   * @returns {string}
   */
  function pickBestImageUrl(img) {
    const srcset = img.getAttribute('srcset');
    if (srcset) {
      const candidates = srcset
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const parts = entry.split(/\s+/);
          const url = parts[0];
          const descriptor = parts[1] || '';
          let score = 0;
          if (descriptor.endsWith('w')) {
            score = parseInt(descriptor.slice(0, -1), 10) || 0;
          } else if (descriptor.endsWith('x')) {
            score = (parseFloat(descriptor.slice(0, -1)) || 1) * 1000;
          }
          return { url, score };
        })
        .filter((item) => item.url && item.url.startsWith('https://'));

      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        return candidates[0].url;
      }
    }

    return img.currentSrc || img.src || '';
  }

  /**
   * 重複判定用の正規化URLキーを返す
   * @param {string} url
   * @returns {string}
   */
  function normalizeUrlKey(url) {
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return url;
    }
  }

  /**
   * UIアセット等を除外すべきか判定する
   * @param {string} url
   * @returns {boolean}
   */
  function isExcludedAsset(url) {
    if (!url || !url.startsWith('https://')) return true;
    try {
      const parsed = new URL(url);
      if (parsed.hostname.startsWith('static.')) return true;
      if (parsed.pathname.includes('/rsrc.php/')) return true;
    } catch {
      return true;
    }
    return false;
  }

  /**
   * 画面に表示されている投稿モーダル要素を返す
   * @returns {HTMLElement | null}
   */
  function findActiveDialog() {
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 100 && rect.height > 100;
    });
    if (dialogs.length === 0) return null;
    // 最前面（最後）のダイアログを返す
    return dialogs[dialogs.length - 1];
  }

  /**
   * 対象ショートコードの投稿モーダルが開き、メディアが描画されるまで待機する
   * @param {string} shortcode
   * @param {number} timeoutMs
   * @returns {Promise<HTMLElement | null>}
   */
  async function waitForEntryDialogOpen(shortcode, timeoutMs = 8000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (state.stopRequested) return null;

      // URLが対象エントリのショートコードに遷移したか確認
      const urlMatched = window.location.pathname.includes(shortcode);
      const dialog = findActiveDialog();

      if (urlMatched && dialog) {
        const hasMedia = dialog.querySelector('img, video');
        if (hasMedia) {
          // 高解像度画像の読み込み完了を少し待つ
          await sleepInterruptible(600);
          return dialog;
        }
      }
      await sleepInterruptible(150);
    }

    // タイムアウト時でもURLが一致してダイアログがあれば返す（不一致なら誤取得防止のためnull）
    if (window.location.pathname.includes(shortcode)) {
      return findActiveDialog();
    }
    return null;
  }

  /**
   * モーダル内のカルーセル「次へ」ボタンを探す
   * モーダル外側の「次の投稿へ」ボタンを誤クリックしないよう article 内に限定する
   * @param {HTMLElement} dialog
   * @returns {HTMLElement | null}
   */
  function findCarouselNextButton(dialog) {
    const article = dialog.querySelector('article');
    if (!article) return null;

    const directSelectors = [
      'button[aria-label="次へ"]',
      'button[aria-label="Next"]',
      'button[aria-label="次へ進む"]',
      'button[aria-label="Go to next slide"]'
    ];
    for (const selector of directSelectors) {
      const btn = article.querySelector(selector);
      if (btn && !btn.disabled) return btn;
    }

    // SVGラベルから親ボタンを探す（article内に限定）
    const svg = article.querySelector('svg[aria-label="次へ"], svg[aria-label="Next"]');
    if (svg) {
      const parentBtn = svg.closest('button, [role="button"]');
      if (parentBtn && article.contains(parentBtn) && !parentBtn.disabled) {
        return parentBtn;
      }
    }

    return null;
  }

  /**
   * モーダルを確実に閉じ、元のURLへ戻す
   * @param {string} originUrl
   */
  async function closeActiveDialog(originUrl) {
    const isClosed = () => !findActiveDialog() && (!originUrl || window.location.href === originUrl);
    if (isClosed()) return;

    // 1. 閉じるボタンを検索してクリック
    const closeSvg = document.querySelector('svg[aria-label="閉じる"], svg[aria-label="Close"]');
    const closeBtn =
      document.querySelector('button[aria-label="閉じる"], button[aria-label="Close"]') ||
      (closeSvg ? closeSvg.closest('button, [role="button"]') : null);

    if (closeBtn) {
      closeBtn.click();
      const started = Date.now();
      while (Date.now() - started < 2500) {
        if (isClosed()) return;
        await sleepInterruptible(150);
      }
    }

    // 2. Escapeキーで閉じる
    if (!isClosed()) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          keyCode: 27,
          bubbles: true
        })
      );
      const started = Date.now();
      while (Date.now() - started < 1500) {
        if (isClosed()) return;
        await sleepInterruptible(150);
      }
    }

    // 3. URLが投稿ページに遷移したままなら history.back() で元のページへ戻す
    if (originUrl && window.location.href !== originUrl) {
      window.history.back();
      const started = Date.now();
      while (Date.now() - started < 3000) {
        if (isClosed()) return;
        await sleepInterruptible(150);
      }
    }
  }

  /**
   * モーダル内に現在表示されている投稿画像を抽出する
   * @param {HTMLElement} dialog
   * @param {Set<string>} seenKeys
   * @param {Array<string>} collectedUrls
   * @returns {number} 新たに追加された画像数
   */
  function extractVisibleDialogImages(dialog, seenKeys, collectedUrls) {
    const scope = dialog.querySelector('article') || dialog;
    const imgs = Array.from(scope.querySelectorAll('img'));
    let added = 0;

    for (const img of imgs) {
      // 投稿ヘッダー（プロフィール画像）やコメント欄のアバターを除外
      if (img.closest('header')) continue;

      const url = pickBestImageUrl(img);
      if (isExcludedAsset(url)) continue;

      const rect = img.getBoundingClientRect();
      const width = img.naturalWidth || Math.round(rect.width);
      const height = img.naturalHeight || Math.round(rect.height);

      // 小さなアバターやUI画像を除外
      if (width < 200 || height < 200) continue;

      const key = normalizeUrlKey(url);
      if (seenKeys.has(key)) continue;

      seenKeys.add(key);
      collectedUrls.push(url);
      added += 1;
    }

    return added;
  }

  /**
   * モーダル内のカルーセルを含めて全画像を収集する
   * @param {HTMLElement} dialog
   * @param {string} expectedShortcode
   * @returns {Promise<string[]>}
   */
  async function collectAllImagesInDialog(dialog, expectedShortcode) {
    const seenKeys = new Set();
    const collectedUrls = [];

    extractVisibleDialogImages(dialog, seenKeys, collectedUrls);

    let unchangedStreak = 0;
    for (let slide = 0; slide < MAX_CAROUSEL_SLIDES; slide += 1) {
      if (state.stopRequested) break;

      // URLが別の投稿に変わっていたら即座に終了
      if (expectedShortcode && !window.location.pathname.includes(expectedShortcode)) {
        break;
      }

      const nextBtn = findCarouselNextButton(dialog);
      if (!nextBtn) break;

      // カルーセル送り前に人間らしい間隔を空ける
      await sleepInterruptible(withJitter(650, 450));
      if (state.stopRequested) break;

      nextBtn.click();
      await sleepInterruptible(550);

      // クリック後に別投稿へ遷移してしまった場合は回収せず終了
      if (expectedShortcode && !window.location.pathname.includes(expectedShortcode)) {
        break;
      }

      const added = extractVisibleDialogImages(dialog, seenKeys, collectedUrls);
      if (added === 0) {
        unchangedStreak += 1;
        if (unchangedStreak >= 2) break;
      } else {
        unchangedStreak = 0;
      }
    }

    return collectedUrls;
  }

  /**
   * ページ右下に Shadow DOM で進捗＆停止パネルを作成する
   */
  function ensureOverlay() {
    if (state.overlayHost && document.body.contains(state.overlayHost)) {
      return;
    }

    const host = document.createElement('div');
    host.id = 'insta-crawler-overlay-host';
    host.style.position = 'fixed';
    host.style.right = '16px';
    host.style.bottom = '16px';
    host.style.zIndex = '2147483647';

    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .panel {
        width: 280px;
        padding: 13px 15px;
        border-radius: 12px;
        background: linear-gradient(145deg, rgba(15, 23, 42, 0.96), rgba(30, 27, 75, 0.95));
        border: 1px solid rgba(34, 211, 238, 0.35);
        color: #f1f5f9;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 0 16px rgba(34, 211, 238, 0.16);
      }
      .title {
        font-weight: 800;
        font-size: 14px;
        letter-spacing: 0.04em;
        margin-bottom: 6px;
        background: linear-gradient(90deg, #67e8f9, #a78bfa);
        -webkit-background-clip: text;
        background-clip: text;
        color: transparent;
      }
      .status {
        margin-bottom: 4px;
        line-height: 1.45;
        color: #e2e8f0;
      }
      .detail {
        color: #94a3b8;
        font-size: 11px;
        margin-bottom: 10px;
        line-height: 1.4;
      }
      .btn {
        width: 100%;
        padding: 7px 10px;
        border: none;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        background: linear-gradient(135deg, #f43f5e, #e11d48);
        color: #ffffff;
      }
      .btn.close {
        background: rgba(51, 65, 85, 0.9);
      }
    `;

    const panel = document.createElement('div');
    panel.className = 'panel';

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'vacuuuum';

    const statusEl = document.createElement('div');
    statusEl.className = 'status';
    statusEl.textContent = '吸引を準備中...';

    const detailEl = document.createElement('div');
    detailEl.className = 'detail';
    detailEl.textContent = '';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = '吸引を停止';
    btn.addEventListener('click', () => {
      if (state.running) {
        state.stopRequested = true;
        btn.disabled = true;
        btn.textContent = '停止処理中...';
      } else {
        removeOverlay();
      }
    });

    panel.appendChild(title);
    panel.appendChild(statusEl);
    panel.appendChild(detailEl);
    panel.appendChild(btn);

    shadow.appendChild(style);
    shadow.appendChild(panel);
    document.body.appendChild(host);

    state.overlayHost = host;
    state.statusTextEl = statusEl;
    state.detailTextEl = detailEl;
    state.actionBtnEl = btn;
  }

  function removeOverlay() {
    if (state.overlayHost) {
      state.overlayHost.remove();
      state.overlayHost = null;
      state.statusTextEl = null;
      state.detailTextEl = null;
      state.actionBtnEl = null;
    }
  }

  /**
   * オーバーレイと chrome.storage.local の進捗を更新する
   * @param {object} progress
   */
  async function updateProgress(progress) {
    if (state.statusTextEl) {
      state.statusTextEl.textContent = progress.message || '';
    }
    if (state.detailTextEl) {
      state.detailTextEl.textContent = progress.detail || '';
    }
    if (state.actionBtnEl && !progress.running) {
      state.actionBtnEl.disabled = false;
      state.actionBtnEl.classList.add('close');
      state.actionBtnEl.textContent = 'パネルを閉じる';
    }

    try {
      await chrome.storage.local.set({ crawlStatus: progress });
    } catch {
      // ストレージ更新失敗時は無視
    }
  }

  /**
   * 処理済みショートコード集合をストレージから読み込む
   * @returns {Promise<Set<string>>}
   */
  async function loadProcessedShortcodes() {
    try {
      const data = await chrome.storage.local.get(STORAGE_KEY_PROCESSED);
      const list = Array.isArray(data[STORAGE_KEY_PROCESSED])
        ? data[STORAGE_KEY_PROCESSED]
        : [];
      return new Set(list);
    } catch {
      return new Set();
    }
  }

  /**
   * 処理済みショートコードをストレージへ追記する
   * @param {string} shortcode
   * @param {Set<string>} processedSet
   */
  async function markShortcodeProcessed(shortcode, processedSet) {
    if (!shortcode) return;
    processedSet.add(shortcode);
    try {
      // 上限を超えた場合は古いものから切り捨てる
      const list = Array.from(processedSet).slice(-MAX_STORED_SHORTCODES);
      await chrome.storage.local.set({ [STORAGE_KEY_PROCESSED]: list });
    } catch {
      // ストレージ保存失敗時は無視
    }
  }

  /**
   * 単一リンクに「済」マークを付与または解除する（DOM削除は行わない）
   * @param {HTMLAnchorElement} link
   * @param {boolean} marked
   */
  function setLinkProcessedMark(link, marked) {
    if (!link || !link.isConnected) return;

    const existingBadge = link.querySelector('[data-insta-dl-badge="true"]');

    if (!marked) {
      if (link.dataset.instaDlDone === 'true') {
        link.style.opacity = '';
        link.style.filter = '';
        delete link.dataset.instaDlDone;
      }
      if (existingBadge) {
        existingBadge.remove();
      }
      return;
    }

    link.dataset.instaDlDone = 'true';
    link.style.opacity = '0.28';
    link.style.filter = 'grayscale(100%)';

    if (getComputedStyle(link).position === 'static') {
      link.style.position = 'relative';
    }

    if (!existingBadge) {
      const badge = document.createElement('span');
      badge.dataset.instaDlBadge = 'true';
      badge.textContent = '✓ 済';
      badge.style.position = 'absolute';
      badge.style.top = '6px';
      badge.style.left = '6px';
      badge.style.zIndex = '5';
      badge.style.padding = '2px 6px';
      badge.style.borderRadius = '4px';
      badge.style.background = 'linear-gradient(135deg, #06b6d4, #8b5cf6)';
      badge.style.color = '#ffffff';
      badge.style.fontSize = '11px';
      badge.style.fontWeight = '700';
      badge.style.pointerEvents = 'none';
      link.appendChild(badge);
    }
  }

  /**
   * ページ上の全エントリに対して「済」マーク表示を一括反映する
   * @param {Set<string>} processedSet
   * @param {boolean} enabled
   */
  function applyProcessedMarks(processedSet, enabled) {
    const root = document.querySelector('main') || document.body;
    const links = Array.from(root.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]'));

    for (const link of links) {
      if (link.closest('div[role="dialog"]')) continue;
      const shortcode = extractShortcodeFromLink(link);
      const shouldMark = Boolean(enabled && shortcode && processedSet.has(shortcode));
      setLinkProcessedMark(link, shouldMark);
    }
  }

  /**
   * モーダル巡回を実行するメイン処理
   * @param {{ maxEntries?: number, delayMs?: number, includeReels?: boolean, markProcessed?: boolean, folderName?: string }} options
   */
  async function startCrawl(options = {}) {
    if (state.running) {
      return { ok: false, error: 'すでに巡回を実行中です。' };
    }

    const maxEntries = Math.max(1, Math.min(100, Number(options.maxEntries) || 20));
    const delayMs = Math.max(1000, Math.min(10000, Number(options.delayMs) || 2000));
    const includeReels = Boolean(options.includeReels);
    const markProcessed = Boolean(options.markProcessed);
    const folderName = (options.folderName || '').trim() || suggestFolderName();

    const processedSet = await loadProcessedShortcodes();
    applyProcessedMarks(processedSet, markProcessed);

    const allEntries = collectEntryLinks({ includeReels });
    const pendingEntries = allEntries.filter((entry) => !processedSet.has(entry.shortcode));
    const targetEntries = pendingEntries.slice(0, maxEntries);

    if (targetEntries.length === 0) {
      const msg =
        allEntries.length > 0
          ? '表示中のエントリはすべて処理済みです。スクロールして再スキャンするか、済履歴をリセットしてください。'
          : '投稿エントリ（/p/...）が見つかりませんでした。一覧ページで実行してください。';
      return { ok: false, error: msg };
    }

    state.running = true;
    state.stopRequested = false;
    ensureOverlay();

    const originUrl = window.location.href;
    const globalSeenImageKeys = new Set();

    let processedEntries = 0;
    let savedImages = 0;
    let failedImages = 0;

    await updateProgress({
      running: true,
      processed: 0,
      total: targetEntries.length,
      savedImages: 0,
      message: `巡回を開始します（対象 ${targetEntries.length} 件）`,
      detail: '実行中はページ操作を控えてください'
    });

    // 非同期ループをバックグラウンドで継続実行し、呼び出し元には即座に開始成功を返す
    (async () => {
      try {
        for (let i = 0; i < targetEntries.length; i += 1) {
          if (state.stopRequested) break;

          const entry = targetEntries[i];
          const entryNumber = i + 1;

          await updateProgress({
            running: true,
            processed: i,
            total: targetEntries.length,
            savedImages,
            message: `エントリ ${entryNumber} / ${targetEntries.length} を取得中...`,
            detail: `保存済み: ${savedImages} 枚（ID: ${entry.shortcode}）`
          });

          // 既存モーダルがあれば確実に閉じて元のURLへ戻す
          await closeActiveDialog(originUrl);
          if (state.stopRequested) break;

          // DOM再描画でリンク要素が切り離されていた場合は再取得する
          let targetLink = entry.link;
          if (!targetLink || !targetLink.isConnected) {
            targetLink = document.querySelector(
              `main a[href*="/${entry.shortcode}/"], a[href*="/${entry.shortcode}/"]`
            );
          }

          if (!targetLink) {
            processedEntries = entryNumber;
            continue;
          }

          // 対象エントリを画面内にスクロールしてクリック
          targetLink.scrollIntoView({ block: 'center', behavior: 'instant' });
          await sleepInterruptible(350);
          if (state.stopRequested) break;

          targetLink.click();

          const dialog = await waitForEntryDialogOpen(entry.shortcode, 8000);
          if (state.stopRequested) {
            await closeActiveDialog(originUrl);
            break;
          }

          if (dialog) {
            const rawUrls = await collectAllImagesInDialog(dialog, entry.shortcode);
            // 巡回全体で既に保存済みの画像は重複ダウンロードしない
            const urls = rawUrls.filter((url) => {
              const key = normalizeUrlKey(url);
              if (globalSeenImageKeys.has(key)) return false;
              globalSeenImageKeys.add(key);
              return true;
            });

            if (urls.length > 0) {
              const items = urls.map((url, idx) => ({
                url,
                shortcode: entry.shortcode,
                entryIndex: entryNumber,
                slideIndex: urls.length > 1 ? idx + 1 : 0
              }));

              try {
                const res = await chrome.runtime.sendMessage({
                  type: 'DOWNLOAD_ENTRY_IMAGES',
                  items,
                  folderName
                });
                if (res?.ok) {
                  savedImages += res.completed || 0;
                  failedImages += res.failed || 0;
                } else {
                  failedImages += items.length;
                }
              } catch (err) {
                console.error('ダウンロード依頼エラー:', err);
                failedImages += items.length;
              }
            }

            await closeActiveDialog(originUrl);

            // 処理済みとして記録し、オプション有効時はページ上に「済」マークを付与
            await markShortcodeProcessed(entry.shortcode, processedSet);
            if (markProcessed) {
              const markedLink =
                targetLink.isConnected
                  ? targetLink
                  : document.querySelector(
                      `main a[href*="/${entry.shortcode}/"], a[href*="/${entry.shortcode}/"]`
                    );
              if (markedLink) {
                setLinkProcessedMark(markedLink, true);
              }
            }
          }

          processedEntries = entryNumber;

          // 次のエントリへ進む前に安全な待機（ランダムジッター付き）
          if (i < targetEntries.length - 1 && !state.stopRequested) {
            const waitMs = withJitter(delayMs, 1000);
            await updateProgress({
              running: true,
              processed: processedEntries,
              total: targetEntries.length,
              savedImages,
              message: `次のエントリまで待機中... (${processedEntries} / ${targetEntries.length})`,
              detail: `保存済み: ${savedImages} 枚`
            });
            await sleepInterruptible(waitMs);
          }
        }

        const stoppedNote = state.stopRequested ? '（途中で停止しました）' : '';
        const failNote = failedImages > 0 ? ` / 失敗 ${failedImages} 枚` : '';
        await updateProgress({
          running: false,
          processed: processedEntries,
          total: targetEntries.length,
          savedImages,
          message: `完了: ${savedImages} 枚を保存しました${stoppedNote}`,
          detail: `フォルダ: ${folderName}（${processedEntries}件処理${failNote}）`
        });
      } catch (error) {
        console.error('巡回中にエラーが発生しました:', error);
        await closeActiveDialog(originUrl);
        await updateProgress({
          running: false,
          processed: processedEntries,
          total: targetEntries.length,
          savedImages,
          message: `エラーで中断しました: ${error.message || '不明なエラー'}`,
          detail: `保存済み: ${savedImages} 枚`
        });
      } finally {
        state.running = false;
        state.stopRequested = false;
      }
    })();

    return {
      ok: true,
      totalEntries: targetEntries.length,
      folderName
    };
  }

  /**
   * 実行中の巡回を安全に停止する
   */
  function stopCrawl() {
    if (!state.running) {
      return { ok: true, wasRunning: false };
    }
    state.stopRequested = true;
    return { ok: true, wasRunning: true };
  }

  /**
   * 現在のページのエントリ件数と状態を返す
   * @param {{ includeReels?: boolean, markProcessed?: boolean }} options
   */
  async function inspectEntries(options = {}) {
    const processedSet = await loadProcessedShortcodes();
    applyProcessedMarks(processedSet, Boolean(options.markProcessed));

    const entries = collectEntryLinks(options);
    const pendingEntries = entries.filter((entry) => !processedSet.has(entry.shortcode));

    return {
      running: state.running,
      totalCount: entries.length,
      entryCount: pendingEntries.length,
      processedCount: entries.length - pendingEntries.length,
      suggestedFolder: suggestFolderName()
    };
  }

  /**
   * ページ上の「済」マーク表示を切り替える
   * @param {boolean} enabled
   */
  async function toggleProcessedMarks(enabled) {
    const processedSet = await loadProcessedShortcodes();
    applyProcessedMarks(processedSet, Boolean(enabled));
    return { ok: true };
  }

  window.__instaCrawler = {
    version: CRAWLER_VERSION,
    isRunning: () => state.running,
    inspectEntries,
    startCrawl,
    stopCrawl,
    toggleProcessedMarks
  };
})();
