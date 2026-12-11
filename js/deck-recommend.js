// デッキ作成画面の「このカードを使うデッキのおすすめ」
// カードのテキスト・特徴・進化のつながりだけから、選んだカードと一緒に使うとよいカードを点数順に出す。
//   1. 選んだカードのテキストが指名している特徴・名称を持つカード（いちばん強い）
//   2. 選んだカードの特徴・名称をテキストで指名しているカード（逆向き）
//   3. 進化のつながり（色が同じで Lv が1つ違い、特徴を共有する）
//   4. 特徴の共有（多くのカードが持つありふれた特徴は軽く）

const TEXT_FIELDS = ['効果', '効果テキスト', '進化元効果', '進化元テキスト', 'セキュリティ効果', 'セキュリティテキスト',
  '進化条件', 'リンク条件', '使用条件（オプション）'];
const _none = (v) => { const t = String(v == null ? '' : v).trim(); return !t || t === 'なし' || t === '-'; };

function textOf(c) {
  const seen = new Set();
  return TEXT_FIELDS.map((k) => c[k]).filter((v) => !_none(v)).map(String)
    .filter((v) => { if (seen.has(v)) return false; seen.add(v); return true; }).join('\n');
}
function featuresOf(c) {
  const f = String(c['特徴'] || '');
  if (_none(f)) return [];
  return f.split(/[\/／・,、]/).map((s) => s.trim()).filter(Boolean);
}
function colorsOf(c) {
  return String(c['色'] || '').split(/[\/／・,、\s]/).map((s) => s.trim()).filter((s) => s && s !== 'なし');
}
function lvOf(c) {
  const v = parseInt(c['レベル'] != null && c['レベル'] !== '' ? c['レベル'] : c['Lv'], 10);
  return Number.isFinite(v) ? v : null;
}

// テキストが指名しているもの: 特徴「X」・特徴に「X」を含む・名称に「X」を含む・「カード名」
function refsOf(text, nameSet) {
  const feat = new Set(), featContains = new Set(), nameContains = new Set(), names = new Set();
  let m;
  const reFeat = /特徴(?:に)?「([^」]+)」(を含む)?/g;
  while ((m = reFeat.exec(text))) (m[2] ? featContains : feat).add(m[1]);
  const reName = /名称に「([^」]+)」を含む/g;
  while ((m = reName.exec(text))) nameContains.add(m[1]);
  // それ以外の「〜」は、実在するカード名のときだけ名称として扱う（「【メイン】〜」のような効果の引用は外れる）
  const reQuote = /「([^」]+)」/g;
  while ((m = reQuote.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 3), m.index);
    if (/特徴(に)?$|名称に$/.test(before)) continue;
    if (nameSet.has(m[1])) names.add(m[1]);
  }
  return { feat, featContains, nameContains, names };
}

// 特徴の重み: 持っているカードが少ない特徴ほど重い（「獣人型」より「氷雪型」）
let _cache = null;
function prep(allCards) {
  if (_cache && _cache.src === allCards && _cache.len === allCards.length) return _cache;
  const featCount = {};
  const nameSet = new Set();
  allCards.forEach((c) => {
    featuresOf(c).forEach((f) => { featCount[f] = (featCount[f] || 0) + 1; });
    const n = String(c['名前'] || '').trim();
    if (n) nameSet.add(n);
  });
  _cache = { src: allCards, len: allCards.length, featCount, nameSet, texts: new Map() };
  return _cache;
}
function featWeight(P, f) {
  const n = P.featCount[f] || 0;
  if (n <= 40) return 1;
  if (n <= 120) return 0.6;
  if (n <= 300) return 0.35;
  return 0.15;
}

/**
 * 選んだカードのおすすめ
 * @param {object} sel 選んだカード
 * @param {object[]} candidates 候補（デッキに入れられるカード。呼び出し側で絞り込み済み）
 * @param {object[]} allCards 特徴の重みを数える全カード
 * @returns {{card:object, score:number, reasons:string[]}[]} 点数の高い順
 */
export function recommendFor(sel, candidates, allCards) {
  if (!sel) return [];
  const P = prep(allCards);
  const selName = String(sel['名前'] || '').trim();
  const selText = textOf(sel);
  const selRefs = refsOf(selText, P.nameSet);
  const selFeats = featuresOf(sel);
  const selColors = colorsOf(sel);
  const selLv = lvOf(sel);
  const selNo = String(sel['カードNo'] || '').split('_')[0];

  const out = [];
  candidates.forEach((c) => {
    if (String(c['カードNo'] || '').split('_')[0] === selNo) return;
    const name = String(c['名前'] || '').trim();
    const feats = featuresOf(c);
    let score = 0;
    const reasons = [];
    const add = (pt, why) => { score += pt; if (why && !reasons.includes(why)) reasons.push(why); };

    // 1. 選んだカードのテキストが指名している
    feats.forEach((f) => {
      if (selRefs.feat.has(f)) add(10, '特徴「' + f + '」');
    });
    selRefs.featContains.forEach((x) => { if (feats.some((f) => f.includes(x))) add(9, '特徴に「' + x + '」'); });
    selRefs.nameContains.forEach((x) => { if (name.includes(x)) add(12, '名称に「' + x + '」'); });
    if (selRefs.names.has(name)) add(12, '「' + name + '」を指名');

    // 2. このカードのテキストが、選んだカードを指名している（逆向き）
    let t = P.texts.get(c);
    if (t === undefined) { t = textOf(c); P.texts.set(c, t); }
    if (t) {
      const r = refsOf(t, P.nameSet);
      selFeats.forEach((f) => { if (r.feat.has(f)) add(6 * featWeight(P, f) + 2, '「' + f + '」を使う効果'); });
      r.featContains.forEach((x) => { if (selFeats.some((f) => f.includes(x))) add(5, '「' + x + '」を使う効果'); });
      r.nameContains.forEach((x) => { if (selName.includes(x)) add(8, '「' + x + '」を使う効果'); });
      if (selName && r.names.has(selName)) add(8, '「' + selName + '」を使う効果');
    }

    // 3. 進化のつながり（色が同じ・Lv が1つ違い・特徴を共有）
    const lv = lvOf(c);
    const shared = feats.filter((f) => selFeats.includes(f));
    const sameColor = colorsOf(c).some((x) => selColors.includes(x));
    if (selLv != null && lv != null && Math.abs(lv - selLv) === 1 && sameColor && shared.length > 0) {
      const w = Math.max(...shared.map((f) => featWeight(P, f)));
      add(4 + 4 * w, lv < selLv ? 'Lv' + lv + '→' + selLv + ' の進化元' : 'Lv' + selLv + '→' + lv + ' の進化先');
    }

    // 4. 特徴の共有（ありふれた特徴は軽く）
    if (shared.length > 0) {
      const w = shared.reduce((s, f) => s + featWeight(P, f), 0);
      add(3 * w, shared.filter((f) => featWeight(P, f) >= 0.6).map((f) => '同じ特徴「' + f + '」')[0] || '');
    }

    if (score >= 4) out.push({ card: c, score, reasons: reasons.filter(Boolean) });
  });
  return out.sort((a, b) => b.score - a.score);
}
