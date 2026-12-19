// Instagramの現在表示中ページから投稿画像を抽出するスクリプト

(() => {
  /**
   * srcset属性から最大解像度の画像URLを取得する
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
   * 親リンクから投稿のショートコードを抽出する
   * @param {HTMLImageElement} img
   * @returns {string}
   */
  function extractShortcode(img) {
    const link = img.closest('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
    if (!link) return '';
    const href = link.getAttribute('href') || '';
    const match = href.match(/\/(?:p|reel|tv)\/([a-zA-Z0-9_-]+)/);
    return match ? match[1] : '';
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
   * 重複判定用の正規化キーを生成する（署名クエリが変わっても同一画像とみなす）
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
   * UIアセットなど投稿以外の画像を除外すべきか判定する
   * @param {string} url
   * @returns {boolean}
   */
  function isExcludedAsset(url) {
    if (!url.startsWith('https://')) return true;
    try {
      const parsed = new URL(url);
      // 静的UIアイコンや絵文字アセットを除外
      if (parsed.hostname.startsWith('static.')) return true;
      if (parsed.pathname.includes('/rsrc.php/')) return true;
    } catch {
      return true;
    }
    return false;
  }

  /**
   * ページ内の投稿画像を抽出するメイン関数
   * @param {{ minSize?: number, excludeHeader?: boolean }} options
   */
  window.__instaImageExtractor = function extractInstagramImages(options = {}) {
    const minSize = Number(options.minSize) || 180;
    const excludeHeader = options.excludeHeader !== false;

    const root = document.querySelector('main') || document.body;
    const imgElements = Array.from(root.querySelectorAll('img'));

    const seenKeys = new Set();
    const images = [];

    for (const img of imgElements) {
      // ヘッダー内のプロフィール画像等を除外
      if (excludeHeader && img.closest('header')) {
        continue;
      }

      const url = pickBestImageUrl(img);
      if (!url || isExcludedAsset(url)) {
        continue;
      }

      const rect = img.getBoundingClientRect();
      const width = img.naturalWidth || Math.round(rect.width);
      const height = img.naturalHeight || Math.round(rect.height);

      // 小さなアバターやアイコンを除外
      if (width < minSize || height < minSize) {
        continue;
      }

      const key = normalizeUrlKey(url);
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);

      images.push({
        url,
        width,
        height,
        alt: (img.alt || '').slice(0, 120),
        shortcode: extractShortcode(img)
      });
    }

    return {
      pageUrl: window.location.href,
      suggestedFolder: suggestFolderName(),
      images
    };
  };
})();
