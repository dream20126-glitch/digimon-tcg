// カードデータ・画像管理
// 読み込み戦略:
//   1) data/cards.json (静的) → 50-300ms
//   2) localhost なら GAS API (常時最新) → 1-5s
//   3) 静的が無ければ GAS にフォールバック
import { gasGet } from './firebase-config.js';

// グローバルキャッシュ
window.allCards = [];
window.keywords = [];
window.masterKeywords = [];
// キーワード効果の説明（スプレッドシート「キーワード効果」シート）。[{ keyword, description }]
window.keywordEffects = [];
window.cardImages = {};

// ===== パラレルカード（12/6） =====
// カード情報一覧の通常カードの行の「パラレル」列に、1行に1枚ずつ「P1 画像URL」と書く。読み込むときに
// 「カードNo_P1」のカードを作る（カードNoと画像だけパラレルのもの、ほかは元のカードと同じ）。
// 以前の「〇〇_P1」「〇〇-P1」の行がまだあれば、その行をそのまま使う（同じカードNoは作らない）
export const PARALLEL_COL = 'パラレル';
export function parseParallelCell(v) {
  const out = [];
  String(v == null ? '' : v).split(/\r?\n/).forEach((line) => {
    const m = line.trim().match(/^[_-]?P\s*(\d+)\s*[:：\s]\s*(\S+)/i);
    if (m && !out.some((x) => x.n === Number(m[1]))) out.push({ n: Number(m[1]), url: m[2] });
  });
  return out;
}
export function parallelCardsOf(card, haveNo) {
  const base = String((card && card['カードNo']) || '').trim();
  if (!base || !card[PARALLEL_COL]) return [];
  return parseParallelCell(card[PARALLEL_COL]).map((p) => {
    const no = base + '_P' + p.n;
    if (haveNo && haveNo(no)) return null;
    const c = Object.assign({}, card);
    delete c[PARALLEL_COL];
    c['カードNo'] = no;
    c['ImageURL'] = p.url;
    c._parallelOf = base;
    return c;
  }).filter(Boolean);
}
export function expandParallelCards(cards) {
  const have = new Set((cards || []).map((c) => String((c && c['カードNo']) || '')));
  const out = [];
  (cards || []).forEach((c) => {
    out.push(c);
    parallelCardsOf(c, (no) => have.has(no)).forEach((p) => { have.add(p['カードNo']); out.push(p); });
  });
  return out;
}

// 静的 JSON のパス（リポジトリルート相対）
const CARDS_JSON_PATH = 'data/cards.json';

// localhost / file:// は開発モード扱い（GAS 直 → 常に最新）
function isDevMode() {
  if (typeof window === 'undefined') return false;
  const h = window.location && window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '' || (window.location && window.location.protocol === 'file:');
}

// data/cards-version.json からバージョン文字列を取得（cache buster用）。
// 取得できなければ Date.now() をフォールバックに使う（キャッシュは効かないが動作はする）
let _cachedVersionParam = null;
async function getVersionParam() {
  if (_cachedVersionParam) return _cachedVersionParam;
  try {
    const vRes = await fetch('data/cards-version.json?_=' + Date.now(), { cache: 'no-store' });
    if (vRes.ok) {
      const v = await vRes.json();
      if (v && v.version) { _cachedVersionParam = '?v=' + v.version; return _cachedVersionParam; }
    }
  } catch (_) {}
  return '?v=' + Date.now();
}

// キーワード効果の説明を読み込む（効果ポップアップでキーワードの説明を出すため）。
// 本番は静的な data/keyword-effects.json、開発モード（localhost）や静的ファイルが無いときは GAS の listDict から読む。
// 失敗してもカード読み込み自体は止めない（説明が出ないだけ）
async function loadKeywordEffects() {
  const fromRows = (rows) => (rows || []).map((r) => ({
    keyword: String(r.keyword || r['キーワード'] || '').trim(),
    description: String(r.description || r['効果説明'] || '').trim(),
  })).filter((r) => r.keyword && r.description);
  if (!isDevMode()) {
    try {
      const versionParam = await getVersionParam();
      const res = await fetch('data/keyword-effects.json' + versionParam);
      if (res.ok) { const j = await res.json(); window.keywordEffects = fromRows(j.keywords); if (window.keywordEffects.length) return; }
    } catch (_) {}
  }
  try {
    const d = await gasGet('listDict');
    window.keywordEffects = fromRows(d && d.keywords);
  } catch (e) { console.warn('[cards] キーワード効果の説明を読み込めませんでした', e); }
}

// 静的 JSON から読み込み（version は cache buster として URL に付与）
async function loadFromStaticJson() {
  const versionParam = await getVersionParam();
  const url = CARDS_JSON_PATH + versionParam;
  const res = await fetch(url);
  if (!res.ok) throw new Error('static cards.json not found: ' + res.status);
  return await res.json();
}

// カード1件分の列名正規化（新旧スプシ両対応）。loadCardAndKeywordData / loadCardsByNo で共用
function normalizeCard(card) {
  // スプシのヘッダー改行・列名変更に対応
  // Lv → レベル
  if (card["レベル"] === undefined && card["Lv"] !== undefined) card["レベル"] = card["Lv"];
  // 「登場\nコスト」→「登場コスト」（セル内改行対応）
  // 「進化\nコスト」→「進化コスト」（セル内改行対応）
  for (const key of Object.keys(card)) {
    const normalized = key.replace(/\n/g, '');
    if (normalized !== key && card[normalized] === undefined) {
      card[normalized] = card[key];
    }
  }
  // Lv が「Lv.4」の形で入っている行（BT27・ST26 等）は数字だけにする（進化条件・Lv の判定は数字で比べるため）
  ["Lv", "レベル"].forEach((k) => {
    if (typeof card[k] === 'string') { const m = card[k].trim().match(/^Lv\.?\s*(\d+)$/i); if (m) card[k] = Number(m[1]); }
  });
  // デュアルカードの「色（下段）」は「なし」＝デジモン側の色と同じ（空欄扱い）
  if (card["色（下段）"] === 'なし' || card["色（下段）"] === '-') card["色（下段）"] = '';
  // 新列名 → 旧列名にコピー（parseDeckや他のコードが旧名を参照するため）
  if (!card["効果"] && card["効果テキスト"]) card["効果"] = card["効果テキスト"];
  if (!card["進化元効果"] && card["進化元テキスト"]) card["進化元効果"] = card["進化元テキスト"];
  if (!card["セキュリティ効果"] && card["セキュリティテキスト"]) card["セキュリティ効果"] = card["セキュリティテキスト"];
  // レシピの制御文字除去（スプシのセル内改行対策）
  if (card["レシピ"] && typeof card["レシピ"] === 'string') card["レシピ"] = card["レシピ"].replace(/[\x00-\x1F\x7F]/g, '');
  if (card["効果レシピ"] && typeof card["効果レシピ"] === 'string') card["効果レシピ"] = card["効果レシピ"].replace(/[\x00-\x1F\x7F]/g, '');
  if (!card["効果レシピ"] && card["レシピ"]) card["効果レシピ"] = card["レシピ"];
  // 旧列名 → 新列名にもコピー（逆方向の互換性）
  if (!card["効果テキスト"] && card["効果"]) card["効果テキスト"] = card["効果"];
  if (!card["進化元テキスト"] && card["進化元効果"]) card["進化元テキスト"] = card["進化元効果"];
  if (!card["セキュリティテキスト"] && card["セキュリティ効果"]) card["セキュリティテキスト"] = card["セキュリティ効果"];
  if (!card["レシピ"] && card["効果レシピ"]) card["レシピ"] = card["効果レシピ"];
  // キーワードコードの別名をエンジンが扱う正規コードへ置き換える（スプシ辞書の登録コードが
  // エンジンと食い違っているもの。例: 辞書「Sアタック+」= attack_plus → security_attack_plus）
  ["レシピ", "効果レシピ"].forEach((k) => {
    if (typeof card[k] === 'string' && card[k]) card[k] = normalizeRecipeKeywordAliases(card[k]);
  });
  return card;
}

// 辞書コード → エンジンの正規コード
export const KEYWORD_CODE_ALIASES = {
  attack_plus: 'security_attack_plus',
  attack_minus: 'security_attack_minus',
  Link_plus: 'link_plus',
  Execute: 'execute',
  // 辞書のコードを小文字へ変更した後も、旧コードのまま保存されているレシピを動かすため
  Decode: 'decode',
  Ascension: 'ascension',
  Vortex: 'vortex',
};
function normalizeKeywordCode(code) {
  return Object.prototype.hasOwnProperty.call(KEYWORD_CODE_ALIASES, code) ? KEYWORD_CODE_ALIASES[code] : code;
}
// レシピJSON文字列中の passive の flag / grant_keyword の keyword（カンマ区切り可）を正規化する。
// 解析できない文字列はそのまま返す
export function normalizeRecipeKeywordAliases(recipeStr) {
  let obj;
  try { obj = JSON.parse(recipeStr); } catch (_) { return recipeStr; }
  let changed = false;
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if (typeof v.flag === 'string') {
      const n = normalizeKeywordCode(v.flag);
      if (n !== v.flag) { v.flag = n; changed = true; }
    }
    if (typeof v.keyword === 'string' && v.keyword) {
      const n = v.keyword.split(',').map((s) => normalizeKeywordCode(s.trim())).join(',');
      if (n !== v.keyword) { v.keyword = n; changed = true; }
    }
    Object.values(v).forEach(walk);
  };
  walk(obj);
  return changed ? JSON.stringify(obj) : recipeStr;
}

// Google Drive URL → 直リンク変換（GAS経由Base64不要に）
// 挙動確認済みのカードか（スプレッドシート「カード情報一覧」の「挙動OK」列＝X列にチェックが入っているもの）。
// デッキ作成画面などでは、これに当てはまるカードだけを出す
export function isBehaviorOk(card) {
  const v = card && card['挙動OK'];
  return v === true || v === 'TRUE' || v === 'true' || v === '✅' || v === 1;
}

export function getGoogleDriveDirectLink(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('data:')) return url;
  if (url.includes('drive.google.com/thumbnail')) return url;
  if (url.includes('lh3.googleusercontent.com')) return url;
  const match = url.match(/\/d\/([^/]+)/) || url.match(/id=([^&]+)/);
  if (match && match[1]) {
    // thumbnail形式なら認証不要で表示可能
    return 'https://drive.google.com/thumbnail?id=' + match[1] + '&sz=w400';
  }
  return url;
}

// カード画像URLを取得（Drive直リンク）
export function getCardImageUrl(card) {
  if (!card) return '';
  const cardNo = card["カードNo"] || card.cardNo;
  if (cardImages[cardNo]) return cardImages[cardNo];
  const url = card["ImageURL"] || card.imageUrl || '';
  const directUrl = getGoogleDriveDirectLink(url);
  if (directUrl) cardImages[cardNo] = directUrl;
  return directUrl;
}

// デッキの中身を Lv ごと（デジタマ・Lv3〜7・テイマー・オプション）に分ける
// entries: [{ card, count }] → [{ label, total, items }]（Lv順、各Lv内はカードNo順）
export function groupDeckByLevel(entries) {
  const groups = [];
  const groupOf = (c) => {
    const lv = String(c["レベル"] == null ? '' : c["レベル"]).trim();
    const type = String(c["タイプ"] || '');
    if (lv === '2') return { key: '0', label: 'デジタマ（Lv.2）' };
    if (type.includes('テイマー')) return { key: '8', label: 'テイマー' };
    if (type.includes('オプション')) return { key: '9', label: 'オプション' };
    if (/^\d+$/.test(lv)) return { key: lv, label: `Lv.${lv}` };
    return { key: '7z', label: 'Lv.なし' };
  };
  (entries || []).forEach((e) => {
    const g = groupOf(e.card);
    let grp = groups.find((x) => x.key === g.key);
    if (!grp) { grp = { ...g, items: [], total: 0 }; groups.push(grp); }
    grp.items.push(e);
    grp.total += e.count;
  });
  groups.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  groups.forEach((g) => g.items.sort((a, b) => String(a.card["カードNo"]).localeCompare(String(b.card["カードNo"]))));
  return groups;
}

// Lv ごとの画像一覧（見出し＋小計＋各カードに枚数バッジ）の HTML
// thumbExtra(entry) で画像の下に付ける HTML、onImgClick(entry) で画像タップ時の onclick 文字列を指定できる
// wide: true で確認画面向け（横に並ぶ数を画面幅に合わせる）
export function renderDeckByLevelHtml(entries, { thumbExtra, onImgClick, wide } = {}) {
  const q = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return groupDeckByLevel(entries).map((g) => `
    <div class="deck-lv-head"><span>${g.label}</span><b>${g.total}枚</b></div>
    <div class="deck-lv-grid${wide ? ' wide' : ''}">${g.items.map((e) => `
      <div class="deck-thumb" title="${q(e.card["名前"])}">
        <img src="${q(getCardImageUrl(e.card))}" loading="lazy"${onImgClick ? ` onclick="${q(onImgClick(e))}"` : ''}>
        <span class="deck-thumb-qty">x${e.count}</span>
        ${thumbExtra ? thumbExtra(e) : ''}
      </div>`).join('')}</div>`).join('');
}

// デッキの Lv ごとの枚数バー（Lv2〜7・テイマー・オプション。0枚の Lv も出して見比べやすくする）
// entries: [{ card, count }]
export function renderLevelBarHtml(entries) {
  const cols = [
    { key: '2', label: 'Lv2' }, { key: '3', label: 'Lv3' }, { key: '4', label: 'Lv4' }, { key: '5', label: 'Lv5' },
    { key: '6', label: 'Lv6' }, { key: '7', label: 'Lv7' }, { key: 'T', label: 'テイマー' }, { key: 'O', label: 'オプション' },
  ];
  const cnt = {};
  (entries || []).forEach((e) => {
    const c = e.card || {};
    const lv = String(c["レベル"] == null ? '' : c["レベル"]).trim();
    const type = String(c["タイプ"] || '');
    let k;
    if (lv === '2') k = '2';
    else if (type.includes('テイマー')) k = 'T';
    else if (type.includes('オプション')) k = 'O';
    else if (/^\d+$/.test(lv)) k = lv;
    else k = '-';
    if (!cols.some((x) => x.key === k)) cols.push({ key: k, label: k === '-' ? 'Lvなし' : `Lv${k}` });
    cnt[k] = (cnt[k] || 0) + e.count;
  });
  const max = Math.max(1, ...cols.map((x) => cnt[x.key] || 0));
  return `<div class="lv-bar">${cols.map((x) => {
    const n = cnt[x.key] || 0;
    return `<div class="lv-bar-col${n ? '' : ' zero'}">
      <span class="lv-bar-num">${n}</span>
      <div class="lv-bar-track"><div class="lv-bar-fill${x.key === '2' ? ' tama' : ''}" style="height:${Math.round(n / max * 100)}%"></div></div>
      <span class="lv-bar-label">${x.label}</span>
    </div>`;
  }).join('')}</div>`;
}

// カードデータ読み込み（静的JSON優先 → GAS フォールバック）
export async function loadCardAndKeywordData() {
  // 全件を読み込み済みのときだけ読み直さない。バトル（loadCardsByNo）はそのバトルで使うカードだけを allCards に入れるので、
  // 枚数があるだけで済ませると、バトルの後にデッキ作成を開いてもそのバトルのカードしか出なかった
  if (window._allCardsFull && allCards.length > 0) return { cards: allCards, keywords };

  let data = null;
  let source = '';

  // 1) 開発モード以外はまず静的 JSON を試す
  if (!isDevMode()) {
    try {
      data = await loadFromStaticJson();
      source = 'static (' + (data.exportedAt || '?') + ')';
    } catch (e) {
      console.warn('[cards] 静的 JSON 失敗、GAS にフォールバック:', e.message);
    }
  }

  // 2) フォールバック: GAS API
  if (!data) {
    try {
      data = await gasGet('getCards');
      source = 'GAS';
    } catch (e) {
      console.error('[cards] GAS API 失敗:', e);
      return { cards: [], keywords: [] };
    }
  }

  try {
    if (data.error) {
      console.error('カード読み込みエラー:', data.error);
      return { cards: [], keywords: [] };
    }

    // カードNoの無い行（チェックボックスだけ下まで伸びた空行等）はカードとして扱わない
    allCards = (data.cards || []).filter(c => c && String(c['カードNo'] || '').trim());
    keywords = data.keywords || [];
    masterKeywords = keywords;
    loadKeywordEffects();

    // 列名の正規化（新旧スプシ両対応）
    allCards.forEach(normalizeCard);
    // 「パラレル」列からパラレルのカードを作る（同期の時点で作ってあれば同じカードNoは作らない）
    allCards = expandParallelCards(allCards);

    // 画像URLをキャッシュ
    allCards.forEach(card => {
      const url = card["ImageURL"] || '';
      if (url) {
        cardImages[card["カードNo"]] = getGoogleDriveDirectLink(url);
      }
    });

    console.log('[cards] Loaded:', allCards.length, 'cards,', keywords.length, 'keywords (source: ' + source + ')');
    window._allCardsFull = true;
    return { cards: allCards, keywords };
  } catch (e) {
    console.error("カードデータ読み込みエラー:", e);
    return { cards: [], keywords: [] };
  }
}

// キーワード辞書が空なら読み込む（静的 JSON の keywords。失敗したら GAS）。1回だけ
let _keywordsLoading = null;
async function _ensureKeywordsLoaded() {
  if (Array.isArray(window.keywords) && window.keywords.length > 0) return;
  if (_keywordsLoading) return _keywordsLoading;
  _keywordsLoading = (async () => {
    try {
      const versionParam = await getVersionParam();
      const res = await fetch(CARDS_JSON_PATH + versionParam);
      if (res.ok) {
        const j = await res.json();
        if (j && Array.isArray(j.keywords) && j.keywords.length > 0) {
          keywords = j.keywords; masterKeywords = keywords;
          console.log('[cards] keywords loaded for battle:', keywords.length);
          return;
        }
      }
    } catch (e) { console.warn('[cards] keywords (static) failed:', e.message); }
    try {
      const d = await gasGet('getCards');
      if (d && Array.isArray(d.keywords)) { keywords = d.keywords; masterKeywords = keywords; }
    } catch (e) { console.warn('[cards] keywords (GAS) failed:', e.message); }
  })();
  try { await _keywordsLoading; } finally { _keywordsLoading = null; }
}

// カードNo指定で、指定分だけをピンポイントで読み込む（バトル開始時・効果テスト実行時用）。
// カード数が将来大きく増えても、デッキ/シナリオに実際に使うカードだけを取得すれば
// 全件読み込みを避けられる。データ層は data/cards/<カードNo>.json（1枚1ファイル）を使う。
// 既に allCards に読み込み済みのカードは再取得しない（累積キャッシュとして使える）。
// dev モード（localhost）は個別ファイルが無い場合があるため、素直に全件読み込みに任せる。
// カード一覧（図鑑・デッキ作成等）が全件読み込み済みか。バトル開始時の loadCardsByNo はデッキのカードだけを allCards に
// 入れるので、allCards が空でないことでは判断できない（バトルの後にデッキ作成を開くと、そのバトルのカードしか出なかった）
export function isAllCardsLoaded() { return !!window._allCardsFull && allCards.length > 0; }

export async function loadCardsByNo(cardNos) {
  const wanted = Array.from(new Set((cardNos || []).filter(Boolean)));
  if (wanted.length === 0) return { cards: allCards, keywords };

  if (isDevMode()) {
    // dev モードは GAS 直叩きの全件取得のみサポート（開発時は件数が少なく実害小さい）
    return await loadCardAndKeywordData();
  }

  // キーワード辞書（≪急襲≫≪デジクロス≫等のキーワード効果のレシピのひな形）は、カードを1枚ずつ読む経路では読まれない。
  // 空のままだとキーワード由来の効果が一切発動しない（AI対戦・オンラインで、それより前に全件読み込みをする画面を
  // 開いていないと ≪急襲≫ のレプティリモンがアタックしなかった）ので、空なら静的 JSON から一度だけ読む
  await _ensureKeywordsLoaded();

  const existingNos = new Set(allCards.map(c => c["カードNo"]));
  const missing = wanted.filter(no => !existingNos.has(no));
  if (missing.length === 0) return { cards: allCards, keywords };

  const versionParam = await getVersionParam();
  const results = await Promise.all(missing.map(async (no) => {
    try {
      const res = await fetch('data/cards/' + encodeURIComponent(no) + '.json' + versionParam);
      if (!res.ok) {
        // パラレル（〇〇_P1）の個別ファイルが無ければ、元のカードの「パラレル」列から作る
        const pm = String(no).match(/^(.+)_P(\d+)$/);
        if (pm) {
          const rb = await fetch('data/cards/' + encodeURIComponent(pm[1]) + '.json' + versionParam);
          if (rb.ok) { const p = parallelCardsOf(await rb.json()).find((x) => x['カードNo'] === no); if (p) return p; }
        }
        console.warn('[cards] カード「' + no + '」が見つかりません (' + res.status + ')'); return null;
      }
      return await res.json();
    } catch (e) {
      console.warn('[cards] カード「' + no + '」の取得に失敗:', e.message);
      return null;
    }
  }));

  results.filter(Boolean).forEach(card => {
    normalizeCard(card);
    const url = card["ImageURL"] || '';
    if (url) cardImages[card["カードNo"]] = getGoogleDriveDirectLink(url);
    allCards.push(card);
  });

  console.log('[cards] loadCardsByNo: ' + missing.length + '件要求 → ' + results.filter(Boolean).length + '件取得（allCards合計 ' + allCards.length + '件）');
  return { cards: allCards, keywords };
}

// カード画像を表示用のHTMLとして返す
export function cardImageHtml(card, style = 'width:100%') {
  const url = getCardImageUrl(card);
  if (url) return `<img src="${url}" style="${style}" onerror="this.style.display='none'">`;
  return '';
}

// 検索結果のサムネイルにカード画像を設定
export function loadCardImage(card, callback) {
  const cardNo = card["カードNo"];
  const safeId = cardNo.replace(/[^a-z0-9]/gi, '');
  const url = getCardImageUrl(card);
  if (url) {
    const el = document.getElementById(`img-box-${safeId}`);
    if (el) el.innerHTML = `<img src="${url}" style="width:100%">`;
    if (callback) callback(url);
  }
}

// カバー画像読み込み
export function loadCoverImage(url, imgEl) {
  if (!url) return;
  const directUrl = getGoogleDriveDirectLink(url);
  if (directUrl) imgEl.src = directUrl;
}
