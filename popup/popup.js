// vacuuuum ポップアップUIの制御ロジック（エントリ吸引モード + サムネ吸引モード）

const brandIcon = document.getElementById('brandIcon');
const rescanBtn = document.getElementById('rescanBtn');
const folderInput = document.getElementById('folderInput');

// タブ切り替え
const tabCrawl = document.getElementById('tabCrawl');
const tabThumb = document.getElementById('tabThumb');
const crawlPanel = document.getElementById('crawlPanel');
const thumbPanel = document.getElementById('thumbPanel');

// エントリ巡回モード要素
const maxEntriesInput = document.getElementById('maxEntriesInput');
const delaySecInput = document.getElementById('delaySecInput');
const includeReelsCheck = document.getElementById('includeReelsCheck');
const markProcessedCheck = document.getElementById('markProcessedCheck');
const entryCountText = document.getElementById('entryCountText');
const clearProcessedBtn = document.getElementById('clearProcessedBtn');
const crawlStatusMessage = document.getElementById('crawlStatusMessage');
const startCrawlBtn = document.getElementById('startCrawlBtn');
const stopCrawlBtn = document.getElementById('stopCrawlBtn');

// 一覧サムネモード要素
const minSizeInput = document.getElementById('minSizeInput');
const excludeHeaderCheck = document.getElementById('excludeHeaderCheck');
const countText = document.getElementById('countText');
const toggleAllBtn = document.getElementById('toggleAllBtn');
const statusMessage = document.getElementById('statusMessage');
const gridEl = document.getElementById('grid');
const downloadBtn = document.getElementById('downloadBtn');

/** @type {'crawl' | 'thumb'} */
let activeMode = 'crawl';
let detectedEntryCount = 0;
let processedEntryCount = 0;
let isCrawling = false;

/** @type {Array<{url: string, width: number, height: number, alt: string, shortcode: string}>} */
let detectedImages = [];
/** @type {Set<number>} */
let selectedIndices = new Set();
let isDownloading = false;

/**
 * アクティブなInstagramタブを取得する
 * @returns {Promise<chrome.tabs.Tab | null>}
 */
async function getActiveInstagramTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url) {
    return null;
  }
  if (!tab.url.startsWith('https://www.instagram.com/')) {
    return null;
  }
  return tab;
}

/**
 * モードを切り替える
 * @param {'crawl' | 'thumb'} mode
 */
function switchMode(mode) {
  activeMode = mode;
  const isCrawl = mode === 'crawl';

  tabCrawl.classList.toggle('active', isCrawl);
  tabCrawl.setAttribute('aria-selected', String(isCrawl));
  tabThumb.classList.toggle('active', !isCrawl);
  tabThumb.setAttribute('aria-selected', String(!isCrawl));

  crawlPanel.classList.toggle('hidden', !isCrawl);
  thumbPanel.classList.toggle('hidden', isCrawl);

  if (isCrawl) {
    inspectCrawlEntries();
  } else {
    scanThumbnails();
  }
}

/* =========================================
 * エントリ巡回モード（方式A）
 * ========================================= */

function setCrawlStatus(message, isError = false) {
  crawlStatusMessage.textContent = message;
  crawlStatusMessage.classList.toggle('error', isError);
}

function updateBrandAnimation() {
  if (brandIcon) {
    brandIcon.classList.toggle('spinning', isCrawling || isDownloading);
  }
}

function updateCrawlButtons() {
  const maxEntries = Math.max(1, Math.min(100, Number(maxEntriesInput.value) || 20));
  const targetCount = Math.min(detectedEntryCount, maxEntries);

  const processedNote = processedEntryCount > 0 ? ` / 済 ${processedEntryCount} 件` : '';
  entryCountText.textContent = `未処理 ${detectedEntryCount} 件${processedNote}`;
  clearProcessedBtn.disabled = isCrawling;
  updateBrandAnimation();

  if (isCrawling) {
    startCrawlBtn.classList.add('hidden');
    stopCrawlBtn.classList.remove('hidden');
    stopCrawlBtn.disabled = false;
    rescanBtn.disabled = true;
  } else {
    startCrawlBtn.classList.remove('hidden');
    stopCrawlBtn.classList.add('hidden');
    startCrawlBtn.disabled = targetCount === 0;
    startCrawlBtn.textContent =
      targetCount > 0 ? `吸引スタート (${targetCount}件)` : '吸引スタート';
    rescanBtn.disabled = false;
  }
}

async function inspectCrawlEntries() {
  setCrawlStatus('エントリを確認中...');
  rescanBtn.disabled = true;

  try {
    const tab = await getActiveInstagramTab();
    if (!tab) {
      detectedEntryCount = 0;
      processedEntryCount = 0;
      isCrawling = false;
      updateCrawlButtons();
      setCrawlStatus('Instagram (www.instagram.com) のページを開いてから実行してください。', true);
      return;
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/crawler.js']
    });

    const includeReels = includeReelsCheck.checked;
    const markProcessed = markProcessedCheck.checked;
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (options) => {
        if (window.__instaCrawler) {
          return await window.__instaCrawler.inspectEntries(options);
        }
        return null;
      },
      args: [{ includeReels, markProcessed }]
    });

    const info = results?.[0]?.result;
    if (!info) {
      setCrawlStatus('ページの解析に失敗しました。ページを再読み込みしてお試しください。', true);
      return;
    }

    detectedEntryCount = info.entryCount || 0;
    processedEntryCount = info.processedCount || 0;
    isCrawling = Boolean(info.running);

    if (!folderInput.value.trim() && info.suggestedFolder) {
      folderInput.value = info.suggestedFolder;
    }

    updateCrawlButtons();

    if (isCrawling) {
      const { crawlStatus } = await chrome.storage.local.get('crawlStatus');
      setCrawlStatus(crawlStatus?.message || '巡回を実行中です...');
    } else if (detectedEntryCount === 0 && processedEntryCount > 0) {
      setCrawlStatus('表示中のエントリはすべて処理済みです。スクロールして再スキャンするか、済履歴をリセットしてください。');
    } else if (detectedEntryCount === 0) {
      setCrawlStatus('投稿エントリ（/p/...）が見つかりませんでした。一覧ページを開いて再スキャンしてください。');
    } else {
      setCrawlStatus('準備完了。開始するとモーダルを1件ずつ開いて元画像を保存します。');
    }
  } catch (error) {
    console.error('エントリ確認エラー:', error);
    setCrawlStatus(`エラー: ${error.message}`, true);
  } finally {
    if (!isCrawling) {
      rescanBtn.disabled = false;
    }
  }
}

async function startEntryCrawl() {
  const tab = await getActiveInstagramTab();
  if (!tab) {
    setCrawlStatus('Instagram のページを開いた状態で実行してください。', true);
    return;
  }

  const maxEntries = Math.max(1, Math.min(100, Number(maxEntriesInput.value) || 20));
  const delayMs = Math.round(Math.max(1.0, Math.min(10.0, Number(delaySecInput.value) || 2.0)) * 1000);
  const includeReels = includeReelsCheck.checked;
  const markProcessed = markProcessedCheck.checked;
  const folderName = folderInput.value.trim();

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/crawler.js']
    });

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (options) => {
        if (window.__instaCrawler) {
          return await window.__instaCrawler.startCrawl(options);
        }
        return { ok: false, error: 'クローラーの初期化に失敗しました。' };
      },
      args: [{ maxEntries, delayMs, includeReels, markProcessed, folderName }]
    });

    const res = results?.[0]?.result;
    if (!res?.ok) {
      setCrawlStatus(res?.error || '巡回の開始に失敗しました。', true);
      return;
    }

    isCrawling = true;
    updateCrawlButtons();
    setCrawlStatus(`巡回を開始しました（対象 ${res.totalEntries} 件）。ポップアップを閉じても継続します。`);
  } catch (error) {
    console.error('巡回開始エラー:', error);
    setCrawlStatus(`巡回開始エラー: ${error.message}`, true);
  }
}

/**
 * ページ上の「済」マーク表示オプションを切り替える
 */
async function handleMarkProcessedChange() {
  const enabled = markProcessedCheck.checked;
  await chrome.storage.local.set({ markProcessed: enabled });

  const tab = await getActiveInstagramTab();
  if (!tab) return;

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/crawler.js']
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (flag) => {
        if (window.__instaCrawler?.toggleProcessedMarks) {
          await window.__instaCrawler.toggleProcessedMarks(flag);
        }
      },
      args: [enabled]
    });
  } catch (error) {
    console.error('マーク切替エラー:', error);
  }
}

/**
 * 処理済み履歴をリセットする
 */
async function clearProcessedHistory() {
  if (isCrawling) return;
  await chrome.storage.local.remove('processedShortcodes');
  await inspectCrawlEntries();
  setCrawlStatus('処理済み履歴をリセットしました。');
}

async function stopEntryCrawl() {
  const tab = await getActiveInstagramTab();
  if (!tab) return;

  stopCrawlBtn.disabled = true;
  setCrawlStatus('停止を要求しています...');

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (window.__instaCrawler) {
          return window.__instaCrawler.stopCrawl();
        }
        return null;
      }
    });
  } catch (error) {
    console.error('巡回停止エラー:', error);
    setCrawlStatus(`停止エラー: ${error.message}`, true);
  }
}

/* =========================================
 * 一覧サムネモード（高速）
 * ========================================= */

function setThumbStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle('error', isError);
}

function updateThumbActionState() {
  const total = detectedImages.length;
  const selectedCount = selectedIndices.size;

  countText.textContent = `${total} 件検出（${selectedCount} 件選択中）`;
  toggleAllBtn.disabled = total === 0 || isDownloading;
  toggleAllBtn.textContent = selectedCount === total && total > 0 ? 'すべて解除' : 'すべて選択';
  updateBrandAnimation();

  downloadBtn.disabled = selectedCount === 0 || isDownloading;
  downloadBtn.textContent = isDownloading
    ? '吸引中...'
    : `選択画像を吸引 (${selectedCount}件)`;
}

function renderGrid() {
  gridEl.replaceChildren();

  detectedImages.forEach((item, index) => {
    const card = document.createElement('div');
    card.className = 'card';
    if (selectedIndices.has(index)) {
      card.classList.add('selected');
    }
    card.title = item.alt || `${item.width}x${item.height}`;

    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.alt || `画像 ${index + 1}`;
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      const fallback = document.createElement('div');
      fallback.className = 'card-fallback';
      fallback.textContent = `#${index + 1}\n${item.width}×${item.height}`;
      card.appendChild(fallback);
    });

    const badge = document.createElement('span');
    badge.className = 'card-badge';
    badge.textContent = selectedIndices.has(index) ? '✓' : '';

    const sizeTag = document.createElement('span');
    sizeTag.className = 'card-size';
    sizeTag.textContent = `${item.width}×${item.height}`;

    card.appendChild(img);
    card.appendChild(badge);
    card.appendChild(sizeTag);

    card.addEventListener('click', () => {
      if (isDownloading) return;
      if (selectedIndices.has(index)) {
        selectedIndices.delete(index);
        card.classList.remove('selected');
        badge.textContent = '';
      } else {
        selectedIndices.add(index);
        card.classList.add('selected');
        badge.textContent = '✓';
      }
      updateThumbActionState();
    });

    gridEl.appendChild(card);
  });

  updateThumbActionState();
}

async function scanThumbnails() {
  setThumbStatus('ページをスキャン中...');
  rescanBtn.disabled = true;

  try {
    const tab = await getActiveInstagramTab();
    if (!tab) {
      detectedImages = [];
      selectedIndices = new Set();
      renderGrid();
      setThumbStatus('Instagram (www.instagram.com) のページを開いてから実行してください。', true);
      return;
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/extractor.js']
    });

    const minSize = Math.max(50, Number(minSizeInput.value) || 180);
    const excludeHeader = excludeHeaderCheck.checked;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (options) => {
        if (typeof window.__instaImageExtractor === 'function') {
          return window.__instaImageExtractor(options);
        }
        return null;
      },
      args: [{ minSize, excludeHeader }]
    });

    const payload = results?.[0]?.result;
    if (!payload) {
      setThumbStatus('画像の抽出に失敗しました。ページを再読み込みしてお試しください。', true);
      return;
    }

    detectedImages = Array.isArray(payload.images) ? payload.images : [];
    selectedIndices = new Set(detectedImages.map((_, index) => index));

    if (!folderInput.value.trim() && payload.suggestedFolder) {
      folderInput.value = payload.suggestedFolder;
    }

    renderGrid();

    if (detectedImages.length === 0) {
      setThumbStatus('条件に合う画像が見つかりませんでした。ページをスクロール後に再スキャンしてください。');
    } else {
      setThumbStatus('スキャン完了。不要な画像はクリックして除外できます。');
    }
  } catch (error) {
    console.error('スキャンエラー:', error);
    setThumbStatus(`スキャン中にエラーが発生しました: ${error.message}`, true);
  } finally {
    rescanBtn.disabled = false;
  }
}

async function startThumbnailDownload() {
  if (isDownloading || selectedIndices.size === 0) return;

  const items = detectedImages.filter((_, index) => selectedIndices.has(index));
  const folderName = folderInput.value.trim() || 'instagram';

  isDownloading = true;
  rescanBtn.disabled = true;
  updateThumbActionState();
  setThumbStatus(`0 / ${items.length} 件ダウンロード中...`);

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'START_DOWNLOAD',
      items,
      folderName
    });

    if (response?.ok) {
      const failNote = response.failed > 0 ? `（失敗: ${response.failed}件）` : '';
      setThumbStatus(`完了: ${response.completed}件を「${response.folder}」に保存しました${failNote}`);
    } else {
      setThumbStatus(`ダウンロードに失敗しました: ${response?.error || '不明なエラー'}`, true);
    }
  } catch (error) {
    console.error('ダウンロード送信エラー:', error);
    setThumbStatus(`通信エラーが発生しました: ${error.message}`, true);
  } finally {
    isDownloading = false;
    rescanBtn.disabled = false;
    updateThumbActionState();
  }
}

/* =========================================
 * イベントリスナー
 * ========================================= */

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'DOWNLOAD_PROGRESS') {
    setThumbStatus(`${message.current} / ${message.total} 件ダウンロード中...`);
  }
});

// クローラーの進捗をストレージ経由でリアルタイム反映
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.crawlStatus) return;
  const status = changes.crawlStatus.newValue;
  if (!status) return;

  isCrawling = Boolean(status.running);
  updateCrawlButtons();
  const detailSuffix = status.detail ? ` — ${status.detail}` : '';
  setCrawlStatus(`${status.message || ''}${detailSuffix}`);
});

tabCrawl.addEventListener('click', () => switchMode('crawl'));
tabThumb.addEventListener('click', () => switchMode('thumb'));

rescanBtn.addEventListener('click', () => {
  if (activeMode === 'crawl') {
    inspectCrawlEntries();
  } else {
    scanThumbnails();
  }
});

maxEntriesInput.addEventListener('input', () => updateCrawlButtons());
includeReelsCheck.addEventListener('change', () => inspectCrawlEntries());
markProcessedCheck.addEventListener('change', () => handleMarkProcessedChange());
clearProcessedBtn.addEventListener('click', () => clearProcessedHistory());

startCrawlBtn.addEventListener('click', () => startEntryCrawl());
stopCrawlBtn.addEventListener('click', () => stopEntryCrawl());

toggleAllBtn.addEventListener('click', () => {
  if (selectedIndices.size === detectedImages.length) {
    selectedIndices.clear();
  } else {
    selectedIndices = new Set(detectedImages.map((_, index) => index));
  }
  renderGrid();
});

downloadBtn.addEventListener('click', () => startThumbnailDownload());

// 保存済みオプションを復元してから起動時スキャンを実行
(async () => {
  try {
    const { markProcessed = false } = await chrome.storage.local.get('markProcessed');
    markProcessedCheck.checked = Boolean(markProcessed);
  } catch {
    // 読み込み失敗時はデフォルト（オフ）のまま
  }
  await inspectCrawlEntries();
})();
