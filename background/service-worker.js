// ダウンロード処理を担当する Service Worker

/**
 * フォルダ名として安全な文字列にサニタイズする
 * パストラバーサルやOSの禁止文字を除去する
 * @param {string} rawFolder
 * @returns {string}
 */
function sanitizeFolderName(rawFolder) {
  const cleaned = (rawFolder || '')
    .trim()
    .replace(/\.\./g, '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/^_+|_+$/g, '');

  return cleaned || 'instagram';
}

/**
 * URLから画像拡張子を推定する
 * @param {string} imageUrl
 * @returns {string}
 */
function detectExtension(imageUrl) {
  try {
    const pathname = new URL(imageUrl).pathname.toLowerCase();
    const match = pathname.match(/\.(jpe?g|png|webp|avif|gif)$/);
    if (match) {
      return match[1] === 'jpeg' ? 'jpg' : match[1];
    }
  } catch {
    // URL解析失敗時はデフォルト拡張子を使用
  }
  return 'jpg';
}

/**
 * 指定ミリ秒待機する
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ダウンロード対象URLが安全なHTTPSスキームか検証する
 * @param {string} url
 * @returns {boolean}
 */
function isValidImageUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 画像一覧を順次ダウンロードする
 * @param {Array<{url: string, shortcode?: string, entryIndex?: number, slideIndex?: number}>} items
 * @param {string} folderName
 * @param {boolean} notifyProgress
 */
async function downloadImages(items, folderName, notifyProgress = true) {
  const safeFolder = sanitizeFolderName(folderName);
  const total = items.length;
  let completed = 0;
  let failed = 0;
  /** @type {Map<string, number>} 同一バッチ内の重複名カウント */
  const usedBaseCounts = new Map();
  let fallbackIndex = 0;

  for (let index = 0; index < total; index += 1) {
    const item = items[index];
    if (!item || !isValidImageUrl(item.url)) {
      failed += 1;
      continue;
    }

    const safeCode = (item.shortcode || '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 32);
    const ext = detectExtension(item.url);

    let fileBase;
    if (safeCode) {
      if (item.slideIndex) {
        fileBase = `${safeCode}_${String(item.slideIndex).padStart(2, '0')}`;
      } else {
        const count = (usedBaseCounts.get(safeCode) || 0) + 1;
        usedBaseCounts.set(safeCode, count);
        fileBase = count === 1 ? safeCode : `${safeCode}_${String(count).padStart(2, '0')}`;
      }
    } else {
      fallbackIndex += 1;
      fileBase = `image_${String(fallbackIndex).padStart(3, '0')}`;
    }

    const filename = `${safeFolder}/${fileBase}.${ext}`;

    try {
      await chrome.downloads.download({
        url: item.url,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
      });
      completed += 1;
    } catch (error) {
      console.error('ダウンロード失敗:', item.url, error);
      failed += 1;
    }

    // ポップアップが開いていれば進捗を通知（閉じている場合のエラーは無視）
    if (notifyProgress) {
      try {
        await chrome.runtime.sendMessage({
          type: 'DOWNLOAD_PROGRESS',
          current: index + 1,
          total,
          completed,
          failed
        });
      } catch {
        // 受信側が存在しない場合は無視
      }
    }

    // 短時間の大量リクエストを避けるため少し間隔を空ける
    if (index < total - 1) {
      await sleep(250);
    }
  }

  return { total, completed, failed, folder: safeFolder };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'START_DOWNLOAD') {
    (async () => {
      try {
        const items = Array.isArray(message.items) ? message.items : [];
        const result = await downloadImages(items, message.folderName, true);
        sendResponse({ ok: true, ...result });
      } catch (error) {
        console.error('一括ダウンロード中にエラーが発生しました:', error);
        sendResponse({ ok: false, error: error.message || 'Unknown error' });
      }
    })();
    // 非同期で sendResponse を呼ぶため true を返す
    return true;
  }

  if (message?.type === 'DOWNLOAD_ENTRY_IMAGES') {
    (async () => {
      try {
        const items = Array.isArray(message.items) ? message.items : [];
        const result = await downloadImages(items, message.folderName, false);
        sendResponse({ ok: true, ...result });
      } catch (error) {
        console.error('エントリ画像のダウンロードに失敗しました:', error);
        sendResponse({ ok: false, error: error.message || 'Unknown error' });
      }
    })();
    return true;
  }

  return false;
});
