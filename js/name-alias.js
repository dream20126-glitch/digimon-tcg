/**
 * name-alias.js — 「各名称『XXX』を含むものとしても扱う」ルールの共通ヘルパー
 *
 * EX12-041サンダーボールモン等、メイン効果欄に基本ルールとして印刷されている
 * 「各名称「XXX」を含むものとしても扱う。」を読み取り、名称参照系の判定（進化条件・
 * ターゲット選択・効果条件・リンク名称チェック等）すべてで「本来の名前」に加えて
 * XXXでも一致するようにする。カード個別のレシピ登録は不要（効果テキストに印刷された
 * 通りの文言を書くだけで、他のカードにも同じ仕組みがそのまま適用される）。
 */

// 「（各）名称「A」（「B」…）を含むものとしても扱う」。「各」の有無・複数名称の両方に対応
// （P-183 ガイオウモンは「名称「グレイモン」を含むものとしても扱う」で「各」が無い）
const ALIAS_RE = /各?名称((?:「[^」]+」[、，]?)+)を含むものとしても扱う/g;

// 効果テキストの「〜を含むものとしても扱う」由来の名称（部分一致の判定にだけ使う）。
// 公式ルール 2-3-4-4-1: 「名称「X」を含むものとしても扱う」カードは、名称が「X」であるカードとしては扱わない
function textIncludeAliases(card) {
  const text = String((card && card.effect) || '');
  const out = [];
  let m;
  ALIAS_RE.lastIndex = 0;
  while ((m = ALIAS_RE.exec(text))) {
    for (const q of m[1].matchAll(/「([^」]+)」/g)) out.push(q[1]);
  }
  return out;
}

// このカードが「としても扱う」名称を全て返す（該当ルールが無ければ空配列）。
// 「〜を含むものとしても扱う」由来とレシピの alias_names の両方。完全一致の判定には cardAliasHasName を使う
export function getNameAliases(card) {
  if (!card) return [];
  // レシピの alias_names（エディタの「名称としても扱う」。＜ルール：名称「マメモン」としても扱う＞ サンダーボールモン EX12-041）
  return [...textIncludeAliases(card), ...recipeAliasNames(card)];
}

// エイリアス名称が reqName に一致するか。exact=true（完全一致）はレシピの「としても扱う」名称だけを見る
// （「〜を含むものとしても扱う」は部分一致のときだけ一致する）
export function cardAliasHasName(card, reqName, exact) {
  if (!card || !reqName) return false;
  if (exact) return recipeAliasNames(card).some(n => n === reqName);
  return getNameAliases(card).some(n => n.includes(reqName));
}
const _aliasCache = new Map();
function recipeAliasNames(card) {
  const raw = card && card.recipe;
  if (!raw) return [];
  if (typeof raw === 'object') return Array.isArray(raw.alias_names) ? raw.alias_names.map(String) : [];
  const key = String(raw);
  if (_aliasCache.has(key)) return _aliasCache.get(key);
  let out = [];
  if (key.includes('alias_names')) {
    try { const r = JSON.parse(key); if (r && Array.isArray(r.alias_names)) out = r.alias_names.map(String).filter(Boolean); } catch (_) {}
  }
  _aliasCache.set(key, out);
  return out;
}

// カードの名前（またはルールによるエイリアス名）が reqName に一致するか判定する。
// exact=true: 完全一致 / exact=false(またはundefined): 部分一致（includes）
export function cardHasName(card, reqName, exact) {
  if (!card || !reqName) return false;
  // カンマ区切り（レシピエディタの名称タグ入力）: どれか1つに当てはまれば一致（特徴のカンマ区切りと同じ）。
  // 除外（name_not）側で使うと「どれにも当てはまらない」になる
  if (String(reqName).includes(',')) {
    return String(reqName).split(',').map(s => s.trim()).filter(Boolean).some(n => cardHasName(card, n, exact));
  }
  // 公式ルール 2-3-1-4「名称に記述されている『ACE』はそのカードの名称に含まれません」:
  // ディアボロモンACE の名称は「ディアボロモン」（P-016「自分の『ディアボロモン』1体ごとに」で数える）。
  // 参照する側の名称（このカードと同じ名称＝ACE のカードの名称）からも外す
  const _noAce = (n) => String(n || '').replace(/ACE$/, '');
  reqName = _noAce(reqName) || reqName;
  const test = exact ? (n => n === reqName) : (n => n.includes(reqName));
  if (test(String(card.name || '')) || test(_noAce(card.name))) return true;
  // デュアルカード（「ユピテルモン＆ワイドプラズメント」）: デジモン側・オプション側それぞれの名称でも一致する
  // （公式ルール 4-6-5-2 / 4-6-6-2。雷霆の覚醒 BT26-097「手札/トラッシュの『ユピテルモン』に進化」でデュアルカードが候補にならなかった）
  // 場に進化したデュアルカードは type がデジモンになり _noMainAbility が立つ（進化した後の「自分の『ユピテルモン』」でも一致させる）
  if ((String(card.type || '') === 'デュアル' || card._noMainAbility) && String(card.name || '').includes('＆')) {
    if (String(card.name).split('＆').map(s => s.trim()).filter(Boolean).some(n => test(n) || test(_noAce(n)))) return true;
  }
  return cardAliasHasName(card, reqName, exact);
}
