/**
 * battle-render.js — バトル画面DOM描画
 *
 * renderAll() を呼べば全エリアが更新される
 * 各render関数は対応するHTML要素にカード/ゲージを描画
 */

import { bs, MEM_MIN, MEM_MAX } from './battle-state.js';
import { updateScrollArrows, addLog, showConfirm } from './battle-ui.js';
import { getCardImageUrl, getGoogleDriveDirectLink } from './cards.js';
import { isTargetSelecting, hasRecipeTrigger, hasOwnMainEffect, mainEffectButtonState, evoSourceEffectLabel, hasTrainingKeyword, showHandSelection, canUseZoneMainEffect, zoneMainConfirmsInEngine, placedOptionMainUsable } from './effect-engine.js';

// ===== カード画像ヘルパー =====
export const cardBackUrl = getGoogleDriveDirectLink('https://drive.google.com/file/d/1NKWqHuWnKpBbfMY9OPPpuYDtJcsVy9i9/view');
if (typeof window !== 'undefined') window._cardBackUrl = cardBackUrl; // effect-engine.js の選択UIで裏向きのカードを表示する用
// 裏面のHTML（入れ物いっぱい）。その側のデッキにスリーブ（js/sleeve.js）があればスリーブ、無ければいつもの裏面
export function backFaceHtml(side, opts) {
  const s = (typeof window !== 'undefined' && window._sleeveBackHtml) ? window._sleeveBackHtml(side === 'ai' ? 'ai' : 'player', opts || { radius: 4 }) : '';
  return s || (cardBackUrl ? '<img src="' + cardBackUrl + '" style="width:100%;height:100%;object-fit:cover;">' : '');
}
// 演出のラベル（「相手のセキュリティ」等）から、そのカードの持ち主を決める（ラベルはこちらの画面から見た言い方）
export const sideFromLabels = (...ls) => (ls.some((l) => /相手/.test(String(l || ''))) ? 'ai' : 'player');
if (typeof window !== 'undefined') { window._backFaceHtml = backFaceHtml; window._sideFromLabels = sideFromLabels; }
const tamaBackUrl = getGoogleDriveDirectLink('https://drive.google.com/file/d/1-Os-ZfmgLlQeYGkTU1uUXrt7iowy0FLD/view');

// 「効果を発動しますか？」等の確認画面（#effect-confirm-img）にカード画像を入れる。card が無ければ画像の枠を隠す（12/13: 画像が出ていなかった）
window._setConfirmImg = function (card) {
  const el = document.getElementById('effect-confirm-img');
  if (!el) return;
  const src = card ? cardImg(card) : '';
  el.innerHTML = src ? '<img src="' + src + '" style="width:100%;height:100%;object-fit:cover;">' : '';
  el.style.display = src ? '' : 'none';
  // 画像の右（名前の下）に Lv・DP・コスト（12/13: 画像は左上・その右に名前と数値・効果は下）
  let st = document.getElementById('effect-confirm-stats');
  const nm = document.getElementById('effect-confirm-name');
  if (!st && nm && nm.parentNode) { st = document.createElement('div'); st.id = 'effect-confirm-stats'; st.style.cssText = 'font-size:11px;color:#9cdfe6;margin:-4px 0 8px;text-align:left;'; nm.parentNode.insertBefore(st, nm.nextSibling); }
  if (st) { st.textContent = card ? formatCardStats(card) : ''; st.style.display = card ? '' : 'none'; }
};
export function cardImg(card) {
  return card.imgSrc || getCardImageUrl(card) || '';
}

// ===== オンラインモード参照 =====
let _onlineMode = false;
let _onlineMyKey = null;

export function setOnlineInfo(online, myKey) {
  _onlineMode = online;
  _onlineMyKey = myKey;
}

// ===== キーワード付与時のバナー演出 =====
// 続けて付与したとき（「【速攻】と【エグゼキュート】を得る」等）は重ならないよう順番に出す。
// 自分の画面で出したときは、オンラインの相手の画面にも同じ演出を出す（fx_kwGrant。remote=true は受信側）
let _kwBannerChain = Promise.resolve();
window._showKeywordGrantBanner = function(card, keywordName, remote) {
  // 対戦の振り返り: キーワードの付与
  try { if (window._replayEvent) window._replayEvent({ k: 'kw', nm: (card && card.name) || '', n: (card && card.cardNo) || '', kw: keywordName || '' }); } catch (_) {}
  if (!remote && _onlineMode && typeof window._onlineSendCommand === 'function' && !window._suppressFxSend) {
    try { window._onlineSendCommand({ type: 'fx_kwGrant', cardName: (card && card.name) || '', keyword: keywordName || '' }); } catch (_) {}
  }
  _kwBannerChain = _kwBannerChain.then(() => new Promise((resolve) => {
    _showKeywordGrantBannerNow(card, keywordName);
    setTimeout(resolve, 1800);
  }));
};
// 常在型のキーワードが効いたことを知らせる説明（≪プログレス≫のアタック宣言時等）。自動で消える。
// オンラインでは相手の画面にも出す（fx_kwRule）
window._showKeywordRuleFlash = function(card, code, remote) {
  if (!remote && _onlineMode && typeof window._onlineSendCommand === 'function' && !window._suppressFxSend) {
    try { window._onlineSendCommand({ type: 'fx_kwRule', cardName: (card && card.name) || '', code: code || '' }); } catch (_) {}
  }
  const name = _kwDisplayName(code);
  const rule = (window._keywordRuleText && window._keywordRuleText(code)) || '';
  _kwBannerChain = _kwBannerChain.then(() => new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;top:25%;left:50%;transform:translate(-50%,-50%);z-index:70000;background:linear-gradient(135deg,#001a2e,#003366);border:2px solid #44ddcc;border-radius:14px;padding:14px 20px;box-shadow:0 0 30px #44ddcc;text-align:center;animation:fadeIn 0.25s ease;pointer-events:none;max-width:min(90vw,520px);';
    const esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    wrap.innerHTML = '<div style="color:#fff;font-size:13px;font-weight:bold;margin-bottom:4px;">「' + esc(card && card.name || '?') + '」</div>'
      + '<div style="color:#44ddcc;font-size:18px;font-weight:bold;text-shadow:0 0 8px #44ddcc;margin-bottom:6px;">【' + esc(name) + '】</div>'
      + (rule ? '<div style="color:#ddd;font-size:12px;line-height:1.6;text-align:left;">' + esc(rule) + '</div>' : '');
    document.body.appendChild(wrap);
    setTimeout(() => { wrap.style.transition = 'opacity 0.3s'; wrap.style.opacity = '0'; }, 2400);
    setTimeout(() => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); resolve(); }, 2750);
  }));
};
function _showKeywordGrantBannerNow(card, keywordName) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:fixed;top:25%;left:50%;transform:translate(-50%,-50%);z-index:70000;background:linear-gradient(135deg,#001a2e,#003366);border:2px solid #00fbff;border-radius:14px;padding:16px 24px;box-shadow:0 0 30px #00fbff;text-align:center;animation:fadeIn 0.25s ease;pointer-events:none;';
  wrap.innerHTML = '<div style="color:#00fbff;font-size:13px;font-weight:bold;text-shadow:0 0 6px #00fbff;margin-bottom:6px;">✨ キーワード付与</div>'
    + '<div style="color:#fff;font-size:14px;font-weight:bold;margin-bottom:4px;">「' + (card && card.name || '?') + '」</div>'
    + '<div style="color:#ffcc00;font-size:18px;font-weight:bold;text-shadow:0 0 8px #ffcc00;">【' + keywordName + '】</div>';
  document.body.appendChild(wrap);
  setTimeout(() => { wrap.style.transition = 'opacity 0.3s'; wrap.style.opacity = '0'; }, 1400);
  setTimeout(() => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }, 1750);
}

// ===== キーワード効果バッジ表示 =====
// 内部コード→日本語表示名 マッピング
const KEYWORD_DISPLAY_NAMES = {
  blocker: 'ブロッカー', rush: '速攻', piercing: '突進', penetrate: '貫通',
  jamming: 'ジャミング', reboot: '再起動', michizure: '道連れ',
  charge: '進撃', barrier: '防壁', evade: '回避', armor_break: 'アーマー解除',
  indomitable: '不屈', combo: '連携', collision: '衝突', decoy: 'デコイ',
  scapegoat: 'スケープゴート', save: 'セーブ', delay: 'ディレイ',
  absorb_evolve: '吸収進化', mind_link: 'マインドリンク',
  partition: 'パーティション', material_save: 'マテリアルセーブ',
  blast_evolve: 'ブラスト進化', blast_jogress: 'ブラストジョグレス',
  vortex: 'ヴォルテクス', overclock: 'オーバークロック',
  ice_armor: '氷装', decode: 'デコード', fragment: 'フラグメント',
  execute: 'エグゼキュート', attack_immunity: 'プログレス', training: 'トレーニング',
  prevent_destroy: '消滅耐性', prevent_battle_destroy: 'バトル耐性', prevent_nonbattle_destroy: 'バトル以外で消滅しない',
  immune: '効果耐性',
  // 耐性バフ（cant_* のバフから _collectActiveKeywords が変換する。巨神兵器 BT26-085 等）
  no_dp_minus: 'DP-されない', no_discard: '破棄されない', no_return_hand: '手札に戻らない', no_return_deck: 'デッキに戻らない', no_redirect: 'アタック対象変更不可',
};

// キーワード→色カテゴリ
function _keywordColor(code) {
  if (['michizure', 'penetrate', 'piercing', 'rush', 'charge', 'execute', 'vortex', 'overclock'].includes(code)) return '#ff5577'; // 攻撃系
  if (['barrier', 'evade', 'armor_break', 'indomitable', 'scapegoat', 'fragment', 'prevent_destroy', 'prevent_battle_destroy', 'prevent_nonbattle_destroy', 'ice_armor', 'no_dp_minus', 'no_discard', 'no_return_hand', 'no_return_deck', 'no_redirect'].includes(code)) return '#5599ff'; // 防御系
  if (['blocker', 'combo', 'collision', 'decoy', 'force_block'].includes(code)) return '#44dd88'; // ブロック・支援系
  if (['jamming', 'attack_immunity', 'immune', 'reboot'].includes(code)) return '#44ddcc'; // 状態系
  if (['absorb_evolve', 'blast_evolve', 'blast_jogress', 'save', 'material_save', 'mind_link', 'partition', 'delay'].includes(code)) return '#cc77ff'; // 進化・配置系
  return '#aaaaaa';
}

// 耐性バフ（buff.type）→ バッジ用コード
const _RESIST_BUFF_BADGE = { cant_dp_minus: 'no_dp_minus', cant_discard: 'no_discard', cant_return_hand: 'no_return_hand', cant_return_deck: 'no_return_deck', cant_redirect_attack: 'no_redirect' };

// トークンが元から持つキーワード（レシピの passive。【ブロッカー】【守護】等）。トークンは印刷されたカードが無く、
// カード詳細で確認できないので、バッジ・カード詳細の「付与中」にも出す（パイシュー TK_18 / イーランモン EX12-057）
const _TOKEN_KW_SKIP = new Set(['Inherit', 'digixros', 'assembly']);
function _tokenOwnKeywords(card) {
  if (!card || !(card._isToken || /^TK[-_]/.test(String(card.cardNo || '')))) return [];
  let r = card.recipe;
  try { if (typeof r === 'string') r = JSON.parse(r.replace(/[\x00-\x1F\x7F]\s*/g, '')); } catch (_) { r = null; }
  const ps = r && r.passive ? (Array.isArray(r.passive) ? r.passive : [r.passive]) : [];
  return ps.map(p => p && (typeof p === 'string' ? p : p.flag)).filter(f => f && !_TOKEN_KW_SKIP.has(f));
}

// カードに「効果で付与された」キーワード一覧を抽出
// 元から持っているキーワード（カードテキスト/進化元/recipe.passive）はカード詳細で確認できるためバッジ表示しない
// （トークンは例外で、元から持つキーワードも出す。_tokenOwnKeywords）
function _collectActiveKeywords(card) {
  const set = new Set(_tokenOwnKeywords(card));
  if (Array.isArray(card.buffs)) {
    card.buffs.forEach(b => {
      if (b && b.type && typeof b.type === 'string' && b.type.indexOf('keyword_') === 0) {
        set.add(b.type.slice('keyword_'.length));
      }
      // 「DPをマイナスされない」「重ねられているカードは破棄されない」等の耐性も、付与中はバッジで見せる
      const _resist = b && _RESIST_BUFF_BADGE[b.type];
      if (_resist) set.add(_resist);
    });
  }
  // 進化元由来の「条件成立時のみ」のキーワード付与（グレイモン「再起動を持つ間
  // ジャミングを得る」等）。カード自身が常に持つ静的passiveと違い、今有効かどうか
  // カード詳細だけでは分からないためバッジ表示する。
  if (card._evoGrantedKeywords) {
    card._evoGrantedKeywords.forEach(kw => set.add(kw));
  }
  // 効果で付与されたレシピ型のキーワード（【エグゼキュート】等。grant_effect の _grantedRecipes[].kwFlag）。
  // 相手のカードは state_sync の _grantedKw で受け取る
  if (Array.isArray(card._grantedRecipes)) card._grantedRecipes.forEach(g => { if (g && g.kwFlag) set.add(g.kwFlag); });
  if (Array.isArray(card._grantedKw)) card._grantedKw.forEach(kw => { if (kw) set.add(kw); });
  // 継続効果の「相手の効果を受けない」が今有効なら「効果耐性」（シーヴァモンACE LM-024 のレスト状態の間など。バフではないので別に見る）
  try { if (typeof window !== 'undefined' && typeof window._continuousImmuneActive === 'function' && window._continuousImmuneActive(card)) set.add('immune'); } catch (_) {}
  return [...set];
}

// バッジHTMLを生成（カード名の上に配置、カード名と被らない位置）
// 効果によるDPの増減（バフの合計）。カード詳細の「付与中の効果」と同じ計算にする（dpModifier は進化等の後に
// 更新されず古いことがあり、盤面に DP+3000 が出ていなかった）
function _dpModFromBuffs(card) {
  if (!card || !Array.isArray(card.buffs)) return (card && card.dpModifier) || 0;
  let m = 0;
  card.buffs.forEach((b) => { if (!b) return; if (b.type === 'dp_plus') m += (parseInt(b.value) || 0); else if (b.type === 'dp_minus') m -= (parseInt(b.value) || 0); });
  return m;
}
function _renderKeywordBadges(card) {
  const codes = _collectActiveKeywords(card);
  // DPの増減はバッジにせず、DPの数字の横に「+3000」と出すだけ（下の s-dp）
  const _dpChip = '';
  const visible = codes.filter(c => KEYWORD_DISPLAY_NAMES[c] || _kwDisplayName(c) !== c);
  if (visible.length === 0) return '';
  // 多すぎる場合は3件 + "+N" で省略表示
  const MAX = 3;
  const showItems = visible.slice(0, MAX);
  const overflow = visible.length - MAX;
  let html = _dpChip + showItems.map(code => {
    const name = _kwDisplayName(code);
    const color = _keywordColor(code);
    return `<span style="background:${color};color:#fff;font-size:7px;font-weight:bold;padding:1px 3px;border-radius:2px;border:1px solid rgba(255,255,255,0.7);white-space:nowrap;line-height:1;box-shadow:0 0 3px rgba(0,0,0,0.6);">${name}</span>`;
  }).join('');
  if (overflow > 0) {
    html += `<span style="background:#444;color:#fff;font-size:7px;font-weight:bold;padding:1px 3px;border-radius:2px;border:1px solid rgba(255,255,255,0.6);">+${overflow}</span>`;
  }
  // カード名(.s-name)は bottom:13px なので、その上(28px)に配置してかぶらないように
  return `<div style="position:absolute;bottom:28px;left:1px;right:1px;display:flex;flex-wrap:wrap;gap:1px;justify-content:center;pointer-events:none;z-index:4;">${html}</div>`;
}

// カードに「効果で付与された」もの一覧（DP / Sアタック / キーワード / 行動制限）を
// 表示用ラベル配列で返す。カード詳細画面（showBCD）で使用。
// レスト状態で盤面バッジが見えないときでも詳細で付与状況を確認できるようにするため。
function _buildGrantBadges(card) {
  if (!card) return [];
  const items = [];
  let dpMod = 0;
  let saMod = 0;
  const kwSet = new Set(_tokenOwnKeywords(card)); // トークンは元から持つキーワードも出す
  if (Array.isArray(card.buffs)) {
    card.buffs.forEach((b) => {
      if (!b || !b.type) return;
      if (b.type === 'dp_plus') dpMod += (parseInt(b.value) || 0);
      else if (b.type === 'dp_minus') dpMod -= (parseInt(b.value) || 0);
      else if (b.type === 'security_attack_plus') saMod += (parseInt(b.value) || 0);
      else if (b.type === 'security_attack_minus') saMod -= (parseInt(b.value) || 0);
      else if (b.type.indexOf('keyword_') === 0) kwSet.add(b.type.slice('keyword_'.length));
      else if (_RESIST_BUFF_BADGE[b.type] && b.type !== 'cant_redirect_attack') kwSet.add(_RESIST_BUFF_BADGE[b.type]); // アタック対象変更不可は下の行動制限で出す
    });
  }
  if (dpMod !== 0) items.push({ label: 'DP' + (dpMod > 0 ? '+' : '') + dpMod, color: dpMod > 0 ? '#00aa55' : '#cc3333' });
  if (saMod !== 0) items.push({ label: 'Sアタック' + (saMod > 0 ? '+' : '') + saMod, color: saMod > 0 ? '#cc2222' : '#2266cc' });
  // 進化元由来の「条件成立時のみ」のキーワード付与（グレイモン「再起動を持つ間
  // ジャミングを得る」等）もここに含める（盤面バッジと同じ扱い）
  if (card._evoGrantedKeywords) {
    card._evoGrantedKeywords.forEach((code) => kwSet.add(code));
  }
  // キーワードとして得た効果（grant_keyword →【プログレス】【エグゼキュート】等）はキーワード名で出す
  if (Array.isArray(card._grantedRecipes)) {
    card._grantedRecipes.forEach((g) => { if (g && g.kwFlag) kwSet.add(g.kwFlag); });
  }
  // 相手のカードは state_sync の _grantedKw で受け取る
  if (Array.isArray(card._grantedKw)) card._grantedKw.forEach((kw) => { if (kw) kwSet.add(kw); });
  kwSet.forEach((code) => {
    items.push({ label: _kwDisplayName(code), color: _keywordColor(code) });
  });
  if (card.cantAttack && card.cantBlock) items.push({ label: 'アタック・ブロック不可', color: '#9933ff' });
  else if (card.cantAttack) items.push({ label: 'アタック不可', color: '#9933ff' });
  else if (card.cantBlock) items.push({ label: 'ブロック不可', color: '#9933ff' });
  // 「プレイヤーにアタックできない」「デジモンにアタックできない」（buffs の cant_attack_player / cant_attack_digimon。
  // 以前は表示が無く、ジャスティモン：アクセルアーム P-203 で「進化不可」しか出ていなかった）
  if (!card.cantAttack && Array.isArray(card.buffs)) {
    if (card.buffs.some(b => b && b.type === 'cant_attack_player')) items.push({ label: 'プレイヤーにアタック不可', color: '#9933ff' });
    if (card.buffs.some(b => b && b.type === 'cant_attack_digimon')) items.push({ label: 'デジモンにアタック不可', color: '#9933ff' });
  }
  if (card.cantEvolve) items.push({ label: '進化不可', color: '#9933ff' });
  if (card.cantRest) items.push({ label: 'レスト不可', color: '#9933ff' });
  if (card.cantRedirectAttack) items.push({ label: 'アタック対象変更不可', color: '#9933ff' });
  // 効果で付いた「アタックされない」（シャコモン P-086。以前は付いても何も表示されなかった）
  if (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_be_attacked')) {
    items.push({ label: 'アタックされない', color: '#9933ff' });
  }
  if (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'prevent_unsuspend')) {
    items.push({ label: 'アクティブにならない', color: '#9933ff' });
  }
  // 「【進化時】効果は発揮しない」等（メディックモン BT26-028 のリンク効果）
  if (Array.isArray(card.buffs)) {
    const _ngLbl = { on_evolve: '【進化時】', on_play: '【登場時】', on_attack: '【アタック時】', on_destroy: '【消滅時】' };
    [...new Set(card.buffs.filter(b => b && b.type === 'negate_trigger').map(b => b.value))].forEach((v) => {
      items.push({ label: (_ngLbl[v] || v) + '効果を発揮しない', color: '#9933ff' });
    });
  }
  if (Array.isArray(card._grantedRecipes) && card._grantedRecipes.length > 0) {
    card._grantedRecipes.forEach((g) => {
      if (g && g.kwFlag) return; // キーワード（上でキーワード名のバッジにしている）
      items.push({ label: '付与効果' + (g && g.granterName ? '（' + g.granterName + '）' : ''), color: '#c084fc' });
    });
  } else if (Array.isArray(card._grantedOther)) {
    // 相手のカード（state_sync の _grantedOther。持ち主の端末で付いている付与効果）
    card._grantedOther.forEach((g) => {
      items.push({ label: '付与効果' + (g && g.granterName ? '（' + g.granterName + '）' : ''), color: '#c084fc' });
    });
  }
  return items;
}

// 盤面の演出（battle-fx.js の boardStateDiff）が「効果で新しく付いたもの」を見つけるために使う
if (typeof window !== 'undefined') window._grantBadgesOf = (card) => { try { return _buildGrantBadges(card); } catch (_) { return []; } };

// トークン（_isToken）はバトルエリア以外には存在しない。
// 場を離れたトークンはトラッシュ等に残さず消滅させる（各 trash.push 箇所を
// 個別に直す代わりに、描画前に一括で除去する）。
function _purgeTokens() {
  ['player', 'ai'].forEach(side => {
    const p = bs[side];
    if (!p) return;
    ['trash', 'hand', 'deck', 'security'].forEach(zone => {
      // トークンがある時だけ配列を作り直す（毎回作り直すと、配列を参照で持っている処理が追従できなくなる）
      if (Array.isArray(p[zone]) && p[zone].some(c => c && c._isToken)) p[zone] = p[zone].filter(c => !(c && c._isToken));
    });
  });
}

// ===== メイン描画 =====
let _syncTimer = null;
export function renderAll(force) {
  // 対戦の振り返り（js/replay.js）: 盤面が変わったかもしれないので、少し後に1コマ記録する（同じ盤面なら記録しない）
  if (window._replayPoke) { try { window._replayPoke(); } catch (_) {} }
  // 対戦の振り返り（js/replay.js）を見ている間: 記録した盤面を描くだけ（効果の再計算・同期・演出等はしない）
  if (window._replayViewing) {
    renderSecurity(); renderBattleRows(); renderTamerRows(); renderIkusei(); renderHand();
    updateCounts(); updateMemGauge(); updatePhaseBadge(); applyBackImages();
    setTimeout(updateScrollArrows, 0);
    return;
  }
  _placeBattleTools();
  // ターンプレイヤー側の盤面を大きく（スマホ横向き。css/battle.css の .turn-ai）
  try { const _sc = document.getElementById('battle-screen'); if (_sc) _sc.classList.toggle('turn-ai', !bs.isPlayerTurn); } catch (_) {}
  // スマホ横向き: ページがずれて（スクロールして）いたら戻す
  try { if (window.scrollY && window.matchMedia && window.matchMedia('(orientation: landscape) and (max-height: 540px) and (pointer: coarse)').matches) window.scrollTo(0, 0); } catch (_) {}
  // 「ターン終了」ボタンは自分のターンだけ押せる（相手のターンは押せない見た目にする。12/10）
  try { const _eb = document.querySelector('#battle-screen .a-btn-end'); if (_eb) _eb.disabled = !bs.isPlayerTurn || !!bs._turnPassed; } catch (_) {}
  // 対象選択中は再描画しない（UIが壊れるため）
  if (!force && isTargetSelecting()) return;
  // 【衝突】で付けたブロッカーは、アタック中だけのもの。どちらのアタックも行われていないのに残っていれば外す
  // （アルクトゥルスモン P-239 の【衝突】のアタックが終わってもブロッカーのフラグが残っていた）
  try {
    const _atkNow = (typeof window._isAttackInProgress === 'function' && window._isAttackInProgress()) || !!bs._oppAttackInProgress || !!bs._collisionBlockPending;
    if (!_atkNow && typeof window._clearCollisionBlockers === 'function') window._clearCollisionBlockers(bs);
  } catch (_) {}
  // トークンが場を離れていたら消滅させる
  _purgeTokens();
  // 《オーバーフロー》: 場や下のカードから他の場所へ移ったカードのメモリー処理（どの経路で移っても拾うよう描画前に確認）
  if (window._checkOverflow) { try { window._checkOverflow(); } catch(_) {} }
  // 永続効果を再計算（SA+/DP+等が最新の進化元状態を反映するように）
  if (window._applyPermanentEffects) { try { window._applyPermanentEffects(); } catch(_) {} }
  renderSecurity();
  renderBattleRows();
  renderTamerRows();
  renderIkusei();
  renderHand();
  updateCounts();
  updateMemGauge();
  updatePhaseBadge();
  applyBackImages();
  setTimeout(updateScrollArrows, 0);
  // オンライン: 自分のターン中は定期的に状態同期（デバウンス500ms）
  // 戦闘演出中は同期しない（バチバチ防止）
  // 戦闘演出中フラグ window._isCombatAnimating は battle-online.js が battle-combat.js から橋渡しして登録
  if (_onlineMode && bs.isPlayerTurn && window._onlineSendStateSync && !(window._isCombatAnimating?.())) {
    if (_syncTimer) clearTimeout(_syncTimer);
    _syncTimer = setTimeout(() => window._onlineSendStateSync(), 500);
  }
  // 発揮待ちの効果の表示（場を離れて発揮できなくなったものを消す）
  if (typeof window !== 'undefined' && window._hudRefresh) window._hudRefresh();
  // 効果の処理中に変わったレスト/アクティブ・DP・アタック/ブロック不可を、盤面のカードの上で演出する
  if (typeof window !== 'undefined' && window._fxBoardStateDiff) window._fxBoardStateDiff();
}

// ===== セキュリティ描画 =====
function renderSecurity() {
  const backHtml0 = cardBackUrl
    ? `<img src="${cardBackUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:2px;">`
    : '🛡';

  ['ai', 'pl'].forEach(side => {
    const sec = side === 'ai' ? bs.ai.security : bs.player.security;
    // スリーブ（js/sleeve.js）があればその裏面
    const _slv = window._sleeveBackHtml ? window._sleeveBackHtml(side === 'ai' ? 'ai' : 'player', { radius: 2, thin: true }) : '';
    const backHtml = _slv || backHtml0;
    const el = document.getElementById(side + '-sec-area');
    const cnt = document.getElementById(side + '-sec-count');
    if (!el) return;

    if (sec.length > 0) {
      // 表向きで置かれたカード（card._faceUp。［セキュリティ］効果を持つレイヴモン BT26-082 /
      // ダーク・フィールド BT26-100 等）は両プレイヤーに表を見せる（タップで詳細）
      el.innerHTML = `<div style="position:relative;width:36px;height:${28 + (sec.length - 1) * 10}px;">` +
        sec.map((c, i) => {
          const faceUp = !!(c && (c._faceUp === true || c.faceUp === true));
          const fSrc = faceUp ? cardImg(c) : '';
          const inner = !faceUp ? backHtml
            : (fSrc ? `<img src="${fSrc}" title="${c.name || ''}（表向き）" style="width:100%;height:100%;object-fit:cover;border-radius:2px;outline:1px solid #ffaa00;">`
              : `<div style="font-size:6px;color:#ffaa00;line-height:1.1;overflow:hidden;height:100%;">${c.name || ''}</div>`);
          const click = faceUp ? ` onclick="event.stopPropagation();showFaceUpSecurity('${side}',${i})" onmouseenter="window._bcdHoverOpen&&_bcdHoverOpen(()=>showFaceUpSecurity('${side}',${i}),this)" onmouseleave="window._bcdHoverLeave&&_bcdHoverLeave()"` : '';
          return `<div class="sec-card ${side === 'ai' ? 'ai-sec' : 'pl-sec'}" style="position:absolute;top:${i * 10}px;left:0;width:36px;height:28px;${faceUp ? 'cursor:pointer;' : ''}"${click}>${inner}</div>`;
        }).join('') + '</div>';
    } else {
      el.innerHTML = '<div class="sec-card empty">0</div>';
    }
    if (cnt) cnt.innerText = sec.length;

    // セキュリティバフ表示
    const buffOwner = side === 'pl' ? 'player' : 'ai';
    const buffs = bs._securityBuffs;
    if (buffs && buffs.length > 0 && sec.length > 0) {
      let totalPlus = 0;
      // secSide＝相手のセキュリティへのバフ（ヴァイクモン LM-040 の DP-6000）。無ければ付与本人(owner)のセキュリティ
      buffs.forEach(b => {
        if ((b.secSide || b.owner) !== buffOwner) return;
        if (b.type === 'dp_plus') totalPlus += (parseInt(b.value) || 0);
        if (b.type === 'dp_minus') totalPlus -= (parseInt(b.value) || 0);
      });
      if (totalPlus !== 0) {
        const badge = document.createElement('div');
        const _neg = totalPlus < 0;
        badge.style.cssText = 'position:absolute;bottom:-2px;left:50%;transform:translateX(-50%);background:' + (_neg ? 'rgba(255,68,68,0.9)' : 'rgba(0,255,136,0.9)') + ';color:#000;font-size:7px;font-weight:900;padding:1px 4px;border-radius:3px;white-space:nowrap;z-index:1;box-shadow:0 0 6px ' + (_neg ? 'rgba(255,68,68,0.5)' : 'rgba(0,255,136,0.5)') + ';';
        badge.innerText = 'DP' + (_neg ? '' : '+') + totalPlus;
        el.style.position = 'relative';
        el.appendChild(badge);
      }
    }
  });
}

// ===== 進化元（テイマーは下に置かれたカード）を、枚数ぶんカードの下に重ねて見せる =====
// 1枚ごとに少しずつ下へずらす（ずらす幅は css/battle.css の .has-under）。stack[0]＝すぐ下のカード。
// 裏向きのカードは裏面で見せる。演出・ドラッグ等がカード本体の img を探すので、ここでは img を先頭に置かず背景画像にする
function underCardsHtml(card, side) {
  const st = (card && Array.isArray(card.stack)) ? card.stack.filter(Boolean) : [];
  let html = '';
  for (let k = st.length; k >= 1; k--) { // 一番下のカードから順に置く（後に置いたものが手前になる）
    const u = st[k - 1];
    const src = u._faceDown ? '' : cardImg(u);
    const bg = src ? `background-image:url('${String(src).replace(/['"()\\\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0'))}');` : '';
    html += `<div class="u-card" style="--k:${k};${bg}">${u._faceDown ? backFaceHtml(side, { radius: 3, thin: true }) : ''}</div>`;
  }
  return html;
}
// 進化元（テイマーは下に置かれたカード）の枚数の札（カードの右上）
function stackCountHtml(card) {
  const n = (card && Array.isArray(card.stack)) ? card.stack.filter(Boolean).length : 0;
  return n > 0 ? `<div class="stack-n" style="position:absolute;top:1px;right:2px;background:rgba(0,0,0,0.8);color:#ffaa00;font-size:6px;padding:1px 2px;border-radius:2px;">${n}枚</div>` : '';
}
// 枠の要素に「下にカードがある」印と枚数を付ける（ずらす幅・となりのカードとの間隔の計算に使う）
function markUnderCards(el, card) {
  const n = (card && Array.isArray(card.stack)) ? card.stack.filter(Boolean).length : 0;
  el.classList.toggle('has-under', n > 0);
  if (n > 0) el.style.setProperty('--un', String(n)); else el.style.removeProperty('--un');
}

// ===== バトルエリア描画 =====
// レスト中（横向き）のカードは重なりが左に出るので、左どなりのカードの下に入るように重なりの順を付ける。
// ほかのカードは今までどおり（右のカードほど手前）。2段に並んだときは下の段を手前にする（上の段の重なりが下の段のカードを隠さない）
function layerRestedPiles(row, restClass) {
  if (!row) return;
  const slots = [...row.children];
  if (!slots.some((el) => el.classList.contains('has-under') && el.classList.contains(restClass))) return;
  let z = 0, line = -1, top = null;
  slots.forEach((el) => {
    if (top === null || el.offsetTop > top + 4) { line++; top = el.offsetTop; z = 20 + line * 40; }
    else z += (el.classList.contains('has-under') && el.classList.contains(restClass)) ? -1 : 1;
    el.style.zIndex = String(z);
  });
}

function renderBattleRows() {
  ['ai', 'pl'].forEach(side => {
    const isPlayer = side === 'pl';
    const area = isPlayer ? bs.player.battleArea : bs.ai.battleArea;
    const row = document.getElementById(side + '-battle-row');
    if (!row) return;
    row.innerHTML = '';

    const slotCount = Math.max(area.length, 1);
    const renderCount = isPlayer ? slotCount + 1 : slotCount;

    for (let i = 0; i < renderCount; i++) {
      const card = area[i];
      const sl = document.createElement('div');
      sl.className = 'b-slot' + (card ? (isPlayer ? ' pl-card' : ' ai-card') : '');
      if (card) sl.dataset.cardNo = card.cardNo || '';
      if (card && card.suspended) sl.classList.add('suspended');
      // バトルの演出中は、演出のカードが動いているので元の場所のカードを隠す（battle-combat.js _vsHideBoardCards）
      if (card && window._isVsAwayCard && window._isVsAwayCard(card)) sl.classList.add('vs-away');

      if (card) {
        const src = cardImg(card);
        let html = src
          ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;border-radius:4px;">`
          : `<div style="font-size:8px;color:${isPlayer ? '#00fbff' : '#ff00fb'};padding:3px;">${card.name}</div>`;

        // DP表示（実効ベース + dpModifier内訳）
        // dp_set（元々のDP変更）対応: 実効ベース = 現DP - 修正値
        const dpMod = _dpModFromBuffs(card);
        const effBaseDp = (typeof card.dp === 'number') ? (card.dp - dpMod) : (card.baseDp || card.dp);
        // 本来のDPの横に修正値（+N / -N）を小さく添える（両方の盤面共通）
        // 増減があるときは文字を小さくしてカードの幅に収める（css: .s-dp.s-dp-mod）
        let dpHtml = `${effBaseDp}`;
        if (dpMod > 0) dpHtml += `<span class="s-dp-n" style="color:#00ff88;">+${dpMod}</span>`;
        else if (dpMod < 0) dpHtml += `<span class="s-dp-n" style="color:#ff4444;">${dpMod}</span>`;
        html += `<div class="s-dp${dpMod ? ' s-dp-mod' : ''}">${dpHtml}</div>`;

        // 進化元枚数（右上）
        html += stackCountHtml(card);

        // Sアタック+/-表示（左上）
        // _permEffects.securityAttackPlus: 永続効果（during_own_turn等）→ 自分ターンのみ表示
        // card.buffs の SA+/SA-: 効果で付与されたバフ → 常時表示
        const isMySide = (side === 'pl');
        const isMyTurn = bs.isPlayerTurn;
        const showPermSA = isMySide ? isMyTurn : !isMyTurn; // 永続SA+は自分のターンのみ有効
        let saExtra = 0;
        if (showPermSA && card._permEffects && card._permEffects.securityAttackPlus) {
          saExtra += card._permEffects.securityAttackPlus;
        }
        if (card.buffs) card.buffs.forEach(b => {
          if (b.type === 'security_attack_plus') saExtra += (parseInt(b.value) || 0);
          if (b.type === 'security_attack_minus') saExtra -= (parseInt(b.value) || 0);
        });
        if (saExtra > 0) {
          html += `<div style="position:absolute;top:1px;left:2px;background:rgba(255,0,0,0.8);color:#fff;font-size:6px;padding:1px 3px;border-radius:2px;">チェック+${saExtra}</div>`;
        } else if (saExtra < 0) {
          html += `<div style="position:absolute;top:1px;left:2px;background:rgba(0,128,255,0.85);color:#fff;font-size:6px;padding:1px 3px;border-radius:2px;">チェック${saExtra}</div>`;
        }

        // 付与効果インジケータ（grant_effect で得た効果。ヘブンズリッパー等）
        // 相手のカードは state_sync の _grantedOther（キーワード以外の付与効果の数）で受け取る
        if ((Array.isArray(card._grantedRecipes) && card._grantedRecipes.some(g => g && !g.kwFlag)) || (Array.isArray(card._grantedOther) && card._grantedOther.length > 0)) {
          html += `<div style="position:absolute;top:14px;left:2px;background:rgba(192,132,252,0.92);color:#fff;font-size:6px;font-weight:bold;padding:1px 3px;border-radius:2px;z-index:5;box-shadow:0 0 5px #c084fc;">付与効果</div>`;
        }

        // バフ表示（状態異常マーク）— カード右上に1行で表示
        // 「次のアクティブフェイズでアクティブにならない」: 個別バフ or 全体スキップ
        // フラグ（_skipUnsuspend）。全体フラグ時はレスト中のデジモンに表示する。
        const _suSide = isPlayer ? 'player' : 'ai';
        const _skipFlag = !!(bs._skipUnsuspend && bs._skipUnsuspend[_suSide]);
        const _hasPreventUnsuspend = (Array.isArray(card.buffs)
          && card.buffs.some(b => b && b.type === 'prevent_unsuspend'))
          || (_skipFlag && card.suspended);
        // 「【進化時】効果は発揮しない」（negate_trigger）
        const _hasNegEvo = Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'negate_trigger');
        // 「レストできない」（cant_rest。メールモン BT26-019 の【リンク時】等）
        const _hasCantRest = !!card.cantRest || (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_rest'));
        // 「アタックされない」（cant_be_attacked。シャコモン P-086）
        const _hasCantBeAtk = Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_be_attacked');
        // 「プレイヤーにアタックできない」「デジモンにアタックできない」（ジャスティモン：アクセルアーム P-203。以前は印が出ず「進化不可」だけだった）
        const _hasCantAtkPl = !card.cantAttack && Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_attack_player');
        const _hasCantAtkDg = !card.cantAttack && Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_attack_digimon');
        if (card.cantAttack || card.cantBlock || card.cantEvolve || _hasPreventUnsuspend || _hasNegEvo || _hasCantRest || _hasCantBeAtk || _hasCantAtkPl || _hasCantAtkDg) {
          let mark = '';
          if (card.cantAttack && card.cantBlock) mark = '⚔🛡✖';
          else if (card.cantAttack) mark = '⚔✖';
          else if (card.cantBlock) mark = '🛡✖';
          if (_hasCantAtkPl) mark += '⚔👤✖';
          if (_hasCantAtkDg) mark += '⚔🐉✖';
          if (card.cantEvolve) mark += '進❌';
          if (_hasPreventUnsuspend) mark += '🔄✖';
          if (_hasCantRest) mark += 'レスト✖';
          if (_hasNegEvo) mark += '進時✖';
          if (_hasCantBeAtk) mark += '被⚔✖';
          html += `<div style="position:absolute;top:1px;right:1px;background:#9933ff;color:#fff;font-size:8px;font-weight:bold;padding:1px 4px;border-radius:3px;border:1px solid #fff;box-shadow:0 0 5px #9933ff;z-index:5;white-space:nowrap;">${mark}</div>`;
        }

        // キーワード効果バッジ — カード下部に表示（カード画像を隠さない）
        const kwBadges = _renderKeywordBadges(card);
        if (kwBadges) html += kwBadges;

        // カード名
        html += `<div class="s-name">${card.name}</div>`;

        sl.innerHTML = underCardsHtml(card, isPlayer ? 'player' : 'ai') + html;
        markUnderCards(sl, card);

        // タップで詳細表示
        sl.onclick = (() => {
          const idx = i;
          return () => window.showBCD && window.showBCD(idx, isPlayer ? 'plBattle' : 'aiBattle');
        })();
        // PC: カーソルを合わせると右上に効果
        bindBCDHover(sl, ((idx) => () => showBCD(idx, isPlayer ? 'plBattle' : 'aiBattle'))(i));

        // プレイヤーのデジモン → 長押し/スワイプでアクションメニュー
        if (isPlayer && (card.type === 'デジモン' || card.type === 'デュアル')) {
          setupLongpress(sl, i, card);
          // リンクを持つカードは、ほかの自分のデジモンの上へドラッグしてリンクできる
          if (card.linkCost != null) setupFieldLinkDrag(sl, i, card);
        }
      }

      row.appendChild(sl);
    }
    layerRestedPiles(row, 'suspended');
  });
}

// ===== バトルエリアのカードをリンク（公式ルール 6-5-1-4「手札/バトルエリアのカードのリンク」） =====
// リンクを持つ自分のデジモンを、ほかの自分のデジモンの上へドラッグして離すとリンクする（確認してから）。
// タッチの左スワイプ・マウスの長押しはアクションメニューなので、ドラッグは「左以外の方向へ動かし始めた」
// （マウスは長押しの前に動かした）ときに始める
let _fieldDragDone = false;
function setupFieldLinkDrag(el, slotIdx, card) {
  let sx = 0, sy = 0, dragging = false, ghost = null, active = false;
  const canStart = () => bs.phase === 'main' && bs.isPlayerTurn && !(window._isAttackInProgress && window._isAttackInProgress())
    && bs.player.battleArea[slotIdx] === card
    && bs.player.battleArea.some((c, i) => c && i !== slotIdx);
  const slotsEls = () => { const row = document.getElementById('pl-battle-row'); return row ? Array.from(row.querySelectorAll('.b-slot')) : []; };
  const targetAt = (x, y) => {
    let hit = -1;
    slotsEls().forEach((s, i) => {
      if (i === slotIdx || !bs.player.battleArea[i]) return;
      const r = s.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hit = i;
    });
    return hit;
  };
  const mark = (idx) => {
    slotsEls().forEach((s, i) => {
      if (i === slotIdx || !bs.player.battleArea[i]) return;
      s.style.outline = i === idx ? '3px solid #ffaa00' : '2px dashed #ffaa0088';
      s.style.outlineOffset = '1px';
    });
  };
  const clearMarks = () => slotsEls().forEach((s) => { s.style.outline = ''; s.style.outlineOffset = ''; });
  const startDrag = (x, y) => {
    dragging = true;
    const src = cardImg(card);
    ghost = document.createElement('div');
    ghost.style.cssText = 'position:fixed;width:60px;height:84px;border-radius:5px;border:2px solid #ffaa00;overflow:hidden;z-index:99990;pointer-events:none;box-shadow:0 0 14px #ffaa00;opacity:0.9;transform:rotate(90deg);';
    ghost.innerHTML = src ? '<img src="' + src + '" style="width:100%;height:100%;object-fit:cover;">' : '<div style="color:#ffaa00;font-size:8px;padding:3px;">' + card.name + '</div>';
    document.body.appendChild(ghost);
    move(x, y);
  };
  const move = (x, y) => {
    if (!ghost) return;
    ghost.style.left = (x - 30) + 'px'; ghost.style.top = (y - 42) + 'px';
    mark(targetAt(x, y));
  };
  const end = (x, y) => {
    const wasDrag = dragging;
    dragging = false; active = false;
    if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
    ghost = null;
    clearMarks();
    if (!wasDrag) return;
    _fieldDragDone = true; setTimeout(() => { _fieldDragDone = false; }, 80);
    const ti = targetAt(x, y);
    if (ti === -1) return;
    const base = bs.player.battleArea[ti];
    if (!base) return;
    if (window._meetsLinkCondition && !window._meetsLinkCondition(card, base)) { addLog('🚨 リンク条件を満たしていません‼（' + (card.linkCond || '') + '）'); return; }
    showConfirm({
      title: '🔗 リンク',
      message: '「' + card.name + '」をバトルエリアから「' + base.name + '」にリンクしますか？（リンクコスト ' + card.linkCost + '）\n「' + card.name + '」の下のカードはトラッシュに置かれます。',
      yesText: '🔗 リンクする', noText: 'やめる', color: '#ffaa00',
    }).then((yes) => {
      if (!yes) return;
      const fi = bs.player.battleArea.indexOf(card);
      if (fi === -1 || window.doLink === undefined) return;
      window.doLink(card, -1, ti, { fromField: true, fromIdx: fi });
    });
  };
  // タッチ
  el.addEventListener('touchstart', (e) => { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; active = canStart(); }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!active) return;
    const t = e.touches[0];
    if (!dragging) {
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.hypot(dx, dy) < 14) return;
      if (-dx > 20 && -dx > Math.abs(dy)) { active = false; return; } // 左スワイプ＝アクションメニュー
      if (dy < -12 && -dy > Math.abs(dx) * 0.4) { active = false; return; } // 上へ＝アタック（12/13）
      startDrag(t.clientX, t.clientY);
    }
    if (e.cancelable) e.preventDefault();
    move(t.clientX, t.clientY);
  }, { passive: false });
  el.addEventListener('touchend', (e) => { const t = e.changedTouches[0]; end(t.clientX, t.clientY); });
  // マウス（長押し 400ms の前に動かしたらドラッグ）
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !canStart()) return;
    sx = e.clientX; sy = e.clientY; active = true;
    const t0 = Date.now();
    const onMove = (ev) => {
      if (!active) return;
      if (!dragging) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
        if (Date.now() - t0 > 380) { active = false; return; } // 長押しメニューが開く
        { const dx = ev.clientX - sx, dy = ev.clientY - sy; if (!(window._tutorialRunner && window._tutorialRunner.active) && dy < -8 && -dy > Math.abs(dx) * 0.4) { active = false; return; } } // 上へ＝アタック（12/13）
        startDrag(ev.clientX, ev.clientY);
        // 長押しメニューを開かせない
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      }
      move(ev.clientX, ev.clientY);
    };
    const onUp = (ev) => {
      if (ev.isTrusted === false) return; // 長押しを止めるために送った mouseup
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      end(ev.clientX, ev.clientY);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
  // ドラッグの後のクリック（カード詳細）は出さない
  el.addEventListener('click', (e) => { if (_fieldDragDone) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
}

// ===== 長押し/スワイプメニュー（バトルエリアカード） =====
let _longpressSlotIdx = null;
let _wasAlreadySuspended = false;

// 12/13 ユーザー指定のアタックの操作（チュートリアル中は従来の「左スワイプ／長押し→メニュー」）:
//   スマホ: 長押し→上へスライドでレストして矢印で対象を選ぶ。離した所が対象でなければアタックしない。長押しして離すと効果のメニュー
//   PC: 上へドラッグでレストして矢印で対象を選ぶ。長押しで効果のメニュー
//   アタックできないデジモンは、スライド・ドラッグしても矢印を出さない
function _canAttackNow(c) {
  if (!c || bs.phase !== 'main' || !bs.isPlayerTurn) return false;
  if (window._isAttackInProgress && window._isAttackInProgress()) return false;
  if (!(c.type === 'デジモン' || c.type === 'デュアル')) return false;
  const rush = !!((c._permEffects && c._permEffects.rush) || (c.buffs && c.buffs.some(b => b.type === 'keyword_rush')));
  if (c.summonedThisTurn && !rush) return false;
  return !(c.cantAttack || c.cantRest || c.suspended);
}
function _setupAttackGesture(el, slotIdx) {
  const LP_MS = 350;
  let sx = 0, sy = 0, lpTimer = null, armed = false, started = false, moved = false, menuShown = false;
  const cur = () => bs.player.battleArea[slotIdx];
  // 上・右斜め上・左斜め上（真横から約22度より上）。セキュリティを狙って斜めにスライドしても反応する（12/13）
  const isUp = (dx, dy) => dy < -12 && -dy > Math.abs(dx) * 0.4;
  const openMenu = () => {
    const c = cur(); if (!c || bs.phase !== 'main' || !bs.isPlayerTurn) return;
    if (window._isAttackInProgress && window._isAttackInProgress()) return;
    menuShown = true;
    _wasAlreadySuspended = c.suspended;
    _longpressSlotIdx = slotIdx;
    showLongpressMenu(c, slotIdx, el, { noAttack: true });
  };
  // 矢印を出す（カードを横向き＝レストに見せる。実際のレストはアタックを宣言したとき）
  const beginAttack = () => {
    const c = cur();
    if (!_canAttackNow(c)) return false;
    started = true;
    el.style.transition = 'transform 0.15s ease';
    el.style.transform = 'rotate(90deg) scale(0.92)';
    startAttackModeUI(slotIdx, { drag: true, onDragCancel: () => { el.style.transform = ''; } });
    return true;
  };
  const reset = () => { clearTimeout(lpTimer); lpTimer = null; armed = false; moved = false; el.style.boxShadow = ''; };
  // タッチ
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; started = false; menuShown = false; reset();
    if (bs.phase !== 'main' || !bs.isPlayerTurn) return;
    lpTimer = setTimeout(() => {
      lpTimer = null; armed = true;
      el.style.boxShadow = '0 0 14px #00fbff';
      try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
    }, LP_MS);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const t = e.touches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
    if (started) { if (e.cancelable) e.preventDefault(); return; }
    // 上へスライドしたらすぐアタック（長押しは要らない。12/13 ユーザー指定）
    if (isUp(dx, dy) && _canAttackNow(cur())) { if (e.cancelable) e.preventDefault(); reset(); beginAttack(); return; }
    if (!armed) { if (Math.hypot(dx, dy) > 10) reset(); return; } // 長押しの前に横へ動かした＝スクロール等
    if (e.cancelable) e.preventDefault();
    if (Math.hypot(dx, dy) > 12) moved = true;
    if (isUp(dx, dy)) { el.style.boxShadow = ''; if (!beginAttack()) armed = false; }
  }, { passive: false });
  el.addEventListener('touchend', (e) => {
    const wasArmed = armed && !started && !moved;
    reset();
    // 長押しして離した: メニューを出す（続けて来る click で詳細やメニューの外押しにならないよう止める）
    if (wasArmed) { if (e.cancelable) e.preventDefault(); openMenu(); }
  });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('dragstart', (e) => e.preventDefault());
  // マウス
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    sx = e.clientX; sy = e.clientY; started = false; menuShown = false;
    if (bs.phase !== 'main' || !bs.isPlayerTurn) return;
    lpTimer = setTimeout(() => { lpTimer = null; if (!started) openMenu(); }, 400);
    const onMove = (ev) => {
      if (started || menuShown) return;
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (Math.hypot(dx, dy) > 8) { clearTimeout(lpTimer); lpTimer = null; }
      if (isUp(dx, dy)) { done(); beginAttack(); }
      else if (Math.hypot(dx, dy) > 30) done();
    };
    const done = () => { clearTimeout(lpTimer); lpTimer = null; document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', done); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', done);
  });
}

function setupLongpress(el, slotIdx, card) {
  if (!(window._tutorialRunner && window._tutorialRunner.active)) { _setupAttackGesture(el, slotIdx); return; }
  let lpt = null, touchStartX = 0, touchStartY = 0, swiped = false;

  function triggerMenu() {
    if (bs.phase !== 'main' || !bs.isPlayerTurn) return;
    const c = bs.player.battleArea[slotIdx]; if (!c) return;
    // メニューを開いただけではレストさせない（アタック宣言・【トレーニング】等、ボタンを押して
    // 実際に行動したときにレストする）。元々レスト中かはメニューの表示（アタック不可等）に使う
    _wasAlreadySuspended = c.suspended;
    _longpressSlotIdx = slotIdx;
    requestAnimationFrame(() => {
      const updatedEl = document.getElementById('pl-battle-row')?.querySelectorAll('.b-slot')[slotIdx];
      showLongpressMenu(c, slotIdx, updatedEl || el);
    });
  }
  // タッチ: 左スワイプ
  el.addEventListener('touchstart', e => { const t = e.touches[0]; touchStartX = t.clientX; touchStartY = t.clientY; swiped = false; }, { passive: true });
  el.addEventListener('touchmove', e => { const t = e.touches[0]; const dx = touchStartX - t.clientX; if (dx > 20 && dx > Math.abs(t.clientY - touchStartY) && !swiped) { swiped = true; triggerMenu(); } }, { passive: true });
  // マウス: 長押し(400ms)
  el.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    lpt = setTimeout(() => triggerMenu(), 400);
    const cancel = () => { clearTimeout(lpt); document.removeEventListener('mouseup', cancel); };
    document.addEventListener('mouseup', cancel);
  });
}

function showLongpressMenu(card, slotIdx, el, mopts) {
  const _noAtk = !!(mopts && mopts.noAttack);
  const menu = document.getElementById('longpress-action-menu');
  const btns = document.getElementById('longpress-action-buttons');
  const backdrop = document.getElementById('longpress-backdrop');
  if (!menu || !btns) return;

  let html = '';
  const canAtk = card.type === 'デジモン' || card.type === 'デュアル'; // バトルエリアのデュアルカードもデジモン
  // 速攻判定: _permEffects.rush（applyPermanentEffects が recipe.passive から構築）/ buffs[keyword_rush]
  const hasRushFlag = !!(
    (card._permEffects && card._permEffects.rush)
    || (card.buffs && card.buffs.some(b => b.type === 'keyword_rush'))
  );
  const notSick = !card.summonedThisTurn || hasRushFlag;
  if (canAtk && notSick && !_noAtk) {
    if (card.cantAttack || card.cantRest) {
      html += '<button class="lp-action-btn lp-atk-btn" disabled style="opacity:0.3;cursor:not-allowed;">⚔ アタック不可</button>';
    } else if (_wasAlreadySuspended) {
      html += '<button class="lp-action-btn lp-atk-btn" disabled style="opacity:0.3;cursor:not-allowed;">⚔ アタック（レスト中）</button>';
    } else {
      html += `<button class="lp-action-btn lp-atk-btn" onclick="startAttackMode(${slotIdx})">⚔ アタック</button>`;
    }
  }
  if (!card._usedEffects) card._usedEffects = [];
  // デュアルカードが進化してデジモンになった場合、recipe.mainはオプション使用時の
  // 効果であり進化後に再発動できるものではないため、_noMainAbilityが立っていれば
  // 「⚡ 効果」ボタン自体を出さない
  // 【トレーニング】等、専用ボタンで起動するキーワードの【メイン】しか無いカードには出さない（hasOwnMainEffect）
  if (hasOwnMainEffect(card) && !card._noMainAbility) {
    // 「使用済み」は【ターンに1回】等の回数を使い切ったときだけ。払えないコスト（デジバーストの進化元不足）は「使用不可」
    const _mst = mainEffectButtonState(card);
    html += _mst.usedUp
      ? '<button class="lp-action-btn lp-effect-btn" disabled style="opacity:0.3;">⚡ 効果（使用済み）</button>'
      : _mst.unusable
        ? '<button class="lp-action-btn lp-effect-btn" disabled style="opacity:0.3;">⚡ 効果（使用不可）</button>'
        : `<button class="lp-action-btn lp-effect-btn" onclick="activateEffect(${slotIdx},'self')">⚡ 効果</button>`;
  }
  // 【トレーニング】: レシピ非依存のキーワード起動効果（このデジモンをレストさせることで
  // デッキの上1枚を進化元の下に裏向きで置く）。_wasAlreadySuspended で元々レスト中と分かる
  // 場合は「レストできない＝発動条件を満たさない」ため出さない
  if (hasTrainingKeyword(card) && !_wasAlreadySuspended && !card.cantRest) {
    html += `<button class="lp-action-btn lp-effect-btn" onclick="activateTraining(${slotIdx}, false)">🎓 トレーニング</button>`;
  }
  // アプ合体（公式ルール8-4）: このカードを本体として使えるアプ合体候補が手札にあれば表示。
  // レストの要否は無い（通常進化と同じ）ため suspended 状態に関わらず表示する
  const appGattaiCandidates = (window._getAppGattaiCandidates && window._getAppGattaiCandidates(slotIdx)) || [];
  if (appGattaiCandidates.length > 0) {
    html += `<button class="lp-action-btn lp-effect-btn" onclick="startAppGattaiMenu(${slotIdx})">🔗 アプ合体</button>`;
  }
  html += `<button class="lp-action-btn lp-cancel-btn" onclick="cancelLongpress(${slotIdx})">✕ キャンセル</button>`;
  btns.innerHTML = html;

  menu.style.visibility = 'hidden'; menu.style.display = 'block';
  const menuH = menu.offsetHeight, menuW = menu.offsetWidth;
  menu.style.visibility = ''; menu.style.display = 'none';
  const rect = el.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(rect.left + rect.width / 2 - menuW / 2, window.innerWidth - menuW - 4)) + 'px';
  menu.style.top = Math.max(4, rect.top - menuH - 6) + 'px';
  backdrop.style.display = 'block'; menu.style.display = 'block';
}

function hideLongpressMenu() {
  const menu = document.getElementById('longpress-action-menu');
  const backdrop = document.getElementById('longpress-backdrop');
  if (menu) menu.style.display = 'none';
  if (backdrop) backdrop.style.display = 'none';
}

// ===== アタック矢印UI =====
// opts（効果によるアタック。effect-engine.js _confirmAndDeclareEffectAttack から）:
//   allowActive: アクティブ状態の相手デジモンも選べる（≪エグゼキュート≫）
//   noSecurity:  セキュリティ（プレイヤー）は選べない（「相手のデジモンにアタックできる」）
//   onPick(type, idx): 選んだ対象を返す（アタックの宣言は呼び出し元が行う）／onCancel(): 選ばずに離したとき
function startAttackModeUI(slotIdx, opts) {
  opts = opts || {};
  const _fromEffect = typeof opts.onPick === 'function';
  const canHitActive = !!opts.allowActive;
  // 「プレイヤーにアタックできない」（cant_attack_player）状態なら、セキュリティ（プレイヤー）は選べない
  const _noSec = !!opts.noSecurity || (() => { const c = bs.player.battleArea[slotIdx]; return !!(c && Array.isArray(c.buffs) && c.buffs.some(b => b && b.type === 'cant_attack_player')); })();
  hideLongpressMenu();
  const card = bs.player.battleArea[slotIdx]; if (!card) { if (_fromEffect && opts.onCancel) opts.onCancel(); return; }
  // アタックできる相手か（効果のアタックでアクティブも可＝canHitActive／「アタックされない」／継続効果の「アクティブ状態にもアタックできる」）
  const _atkTargetOk = (def) => {
    if (!def) return false;
    // 効果のアタックの「アタック先の条件」（opts.targetOk。雪片の絆 ED01-10「進化元枚数が選んだデジモンより少ない相手のデジモン」）
    if (typeof opts.targetOk === 'function' && !opts.targetOk(def)) return false;
    // 「デジモンにアタックできない」（cant_attack_digimon。双葉＆ジャミング P-135）
    if (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_attack_digimon')) return false;
    if (window._canAttackDigimonTarget) {
      if (window._canAttackDigimonTarget(card, def, bs, 'player')) return true;
      if (def.suspended) return false; // アタックされない
    } else if (def.suspended) return true;
    return canHitActive && (!def.type || def.type === 'デジモン' || def.type === 'デュアル');
  };
  addLog('⚔ 「' + card.name + '」でアタック！ → 対象を選んでください');

  // チュートリアル通知: アタックボタン押下時点で attack_declared を発火
  // (この時点では対象未選択なので isDirect は false 固定。
  //  ダイレクトアタックの本確定は battle-combat.js の直接攻撃分岐で再発火する)
  if (!_fromEffect && window._tutorialRunner && window._tutorialRunner.active) {
    try {
      window._tutorialRunner.notifyEvent('attack_declared', {
        cardNo: card.cardNo, cardName: card.name,
        target: null, isDirect: false, side: 'player',
      });
    } catch (e) {}
  }

  let arrowSvg = document.getElementById('attack-arrow-svg');
  if (!arrowSvg) {
    arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    arrowSvg.id = 'attack-arrow-svg';
    arrowSvg.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:99998;pointer-events:none;';
    document.body.appendChild(arrowSvg);
  }
  const slotEl = document.getElementById('pl-battle-row')?.querySelectorAll('.b-slot')[slotIdx];
  const slotRect = slotEl ? slotEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const sx = slotRect.left + slotRect.width / 2, sy = slotRect.top;
  arrowSvg.innerHTML = `<defs><marker id="atkArrowHead" markerWidth="10" markerHeight="7" refX="10" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="#00fbff"/></marker></defs><line id="atk-arrow-line" x1="${sx}" y1="${sy}" x2="${sx}" y2="${sy}" stroke="#00fbff" stroke-width="3" stroke-dasharray="8,4" marker-end="url(#atkArrowHead)" opacity="0.9"/>`;
  arrowSvg.style.display = 'block';

  // アタック対象ハイライト（アクティブ状態のデジモンには宣言できない。突進は宣言後に
  // 任意で対象を差し替える効果のため、ここでの対象拡張は無い）
  const aiRow = document.getElementById('ai-battle-row');
  if (aiRow) aiRow.querySelectorAll('.b-slot').forEach((s, i) => {
    const def = bs.ai.battleArea[i]; if (!def) return;
    if (_atkTargetOk(def)) {
      s.style.boxShadow = '0 0 10px #ff444488'; s.style.cursor = 'pointer';
    } else {
      // アクティブ状態＝アタック不可 → 🚫マーク表示
      const ban = document.createElement('div');
      ban.className = '_atk-ban-mark';
      ban.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:24px;z-index:2;pointer-events:none;opacity:0.8;text-shadow:0 0 6px rgba(0,0,0,0.8);';
      ban.innerText = '🚫';
      s.style.position = 'relative';
      s.appendChild(ban);
      s.style.opacity = '0.5';
    }
  });
  const secArea = document.getElementById('ai-sec-area');
  // セキュリティ0枚でもプレイヤーへのアタック（ダイレクトアタック）は選べる
  if (secArea && !_noSec) { secArea.style.boxShadow = '0 0 10px #ff444488'; secArea.style.cursor = 'pointer'; }
  // プレイヤーにアタックできない（cant_attack_player・効果のアタックで「相手のデジモンにアタックできる」）なら、
  // セキュリティに✖を付けてアタックできないことを示す（ジャスティモン：アクセルアーム P-203 台帳）
  if (secArea && _noSec) {
    const ban = document.createElement('div');
    ban.className = '_atk-ban-mark';
    ban.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:3;pointer-events:none;'
      + 'background:rgba(0,0,0,0.45);border-radius:6px;';
    ban.innerHTML = '<div style="font-size:34px;font-weight:900;color:#ff3b3b;line-height:1;text-shadow:0 0 8px #000,0 0 12px #ff0000;">✖</div>'
      + '<div style="font-size:8px;font-weight:bold;color:#fff;white-space:nowrap;text-shadow:0 0 4px #000;margin-top:2px;">プレイヤーにアタック不可</div>';
    if (getComputedStyle(secArea).position === 'static') { secArea.dataset.atkBanPos = '1'; secArea.style.position = 'relative'; }
    secArea.appendChild(ban);
  }

  // 透明な操作レイヤー（クリック/タッチ/ドラッグを全て受け取る）
  const inputLayer = document.createElement('div');
  inputLayer.style.cssText = 'position:fixed;inset:0;z-index:99997;cursor:crosshair;';
  document.body.appendChild(inputLayer);

  // 相手のデジモンのスロットに当たったか。バトルエリアは横スクロールなので、スクロールで隠れている
  // スロットは当たりにしない（隠れたスロットの位置がセキュリティと重なり、セキュリティを押したのに
  // 見えていない相手のデジモンへのアタックになっていた）
  function _slotHit(s, x, y) {
    const r = s.getBoundingClientRect();
    if (!(x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return false;
    const v = aiRow.getBoundingClientRect();
    return x >= v.left && x <= v.right && y >= v.top && y <= v.bottom;
  }

  function onMove(e) {
    const t = e.touches ? e.touches[0] : e;
    const line = document.getElementById('atk-arrow-line');
    if (line) { line.setAttribute('x2', t.clientX); line.setAttribute('y2', t.clientY); }
    // ホバー効果（アタック可能な対象のみ浮かせる）
    if (aiRow) aiRow.querySelectorAll('.b-slot').forEach((s, i) => {
      const def = bs.ai.battleArea[i]; if (!def) return;
      const canTarget = _atkTargetOk(def);
      if (!canTarget) return; // アタック不可は浮かせない
      const hit = _slotHit(s, t.clientX, t.clientY);
      s.style.transform = hit ? 'translateY(-4px) scale(1.05)' : '';
    });
    if (secArea && !_noSec) {
      const r = secArea.getBoundingClientRect();
      const hit = t.clientX >= r.left && t.clientX <= r.right && t.clientY >= r.top && t.clientY <= r.bottom;
      secArea.style.transform = hit ? 'translateY(-2px) scale(1.02)' : '';
    }
    if (e.preventDefault) e.preventDefault();
  }

  function cleanup() {
    if (inputLayer.parentNode) inputLayer.parentNode.removeChild(inputLayer);
    inputLayer.removeEventListener('mousemove', onMove);
    inputLayer.removeEventListener('touchmove', onMove);
    inputLayer.removeEventListener('mouseup', onEnd);
    inputLayer.removeEventListener('touchend', onEnd);
    inputLayer.removeEventListener('click', onClick);
    arrowSvg.style.display = 'none';
    if (aiRow) aiRow.querySelectorAll('.b-slot').forEach(s => { s.style.boxShadow = ''; s.style.cursor = ''; s.style.transform = ''; s.style.opacity = ''; s.querySelectorAll('._atk-ban-mark').forEach(m => m.remove()); });
    if (secArea) {
      secArea.style.boxShadow = ''; secArea.style.cursor = ''; secArea.style.transform = '';
      secArea.querySelectorAll('._atk-ban-mark').forEach(m => m.remove());
      if (secArea.dataset.atkBanPos) { secArea.style.position = ''; delete secArea.dataset.atkBanPos; }
    }
  }

  // 効果によるアタック: 選んだ対象を呼び出し元へ返す（宣言は呼び出し元）
  const _declare = (type, idx) => {
    if (_fromEffect) { opts.onPick(type, idx); return; }
    if (window.startAttack) window.startAttack(card, slotIdx, (ok) => { if (ok) { if (type === 'digimon') window.resolveAttackTarget('digimon', idx); else window.resolveAttackTarget('security'); } });
  };
  function resolveTarget(cx, cy) {
    let resolved = false;
    // 相手デジモン
    if (aiRow) aiRow.querySelectorAll('.b-slot').forEach((s, di) => {
      if (resolved) return;
      const def = bs.ai.battleArea[di]; if (!def) return;
      if (_slotHit(s, cx, cy)) {
        // 選べない対象（アクティブ等。🚫表示）を離しても宣言しない（通常のアタックも。以前は宣言してから
        // 「アクティブ状態のデジモンにはアタックできません」で止まり、レスト・アタック回数・相手への開始通知が残っていた）
        if (!_atkTargetOk(def)) { resolved = true; addLog('🚨 このデジモンにはアタックできません'); if (_fromEffect && opts.onCancel) opts.onCancel(); return; }
        resolved = true;
        _declare('digimon', di);
      }
    });
    // セキュリティ
    // 効果によるアタック（≪急襲≫等）も、セキュリティ0枚ならダイレクトアタックとして選べる（公式ルール 1-2-3-1）
    const _secOk = !_noSec;
    if (!resolved && secArea && _secOk) {
      const r = secArea.getBoundingClientRect();
      if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
        resolved = true;
        _declare('security');
      }
    }
    // 上方向全体 → セキュリティ
    if (!resolved && _secOk) {
      const aiZone = document.querySelector('.ai-zone');
      if (aiZone) {
        const r = aiZone.getBoundingClientRect();
        if (cy >= r.top && cy <= r.bottom) {
          resolved = true;
          _declare('security');
        }
      }
    }
    if (!resolved) {
      if (typeof opts.onDragCancel === 'function') { try { opts.onDragCancel(); } catch (_) {} }
      if (_fromEffect) { renderAll(); if (opts.onCancel) opts.onCancel(); return; }
      renderAll();
    }
  }

  function onEnd(e) {
    const t = e.changedTouches ? e.changedTouches[0] : e;
    cleanup();
    resolveTarget(t.clientX, t.clientY);
  }

  function onClick(e) {
    cleanup();
    resolveTarget(e.clientX, e.clientY);
  }

  // 指・マウスを押したまま始めたアタック（_setupAttackGesture）: 指のイベントは押した要素に届き続けるので document で受ける。
  // 離した所で決める（クリックでは決めない）
  if (opts.drag) {
    const dMove = (e) => onMove(e);
    const dEnd = (e) => {
      document.removeEventListener('touchmove', dMove, { passive: false });
      document.removeEventListener('touchend', dEnd, true);
      document.removeEventListener('mousemove', dMove, true);
      document.removeEventListener('mouseup', dEnd, true);
      const t = e.changedTouches ? e.changedTouches[0] : e;
      cleanup();
      resolveTarget(t.clientX, t.clientY);
    };
    document.addEventListener('touchmove', dMove, { passive: false });
    document.addEventListener('touchend', dEnd, true);
    document.addEventListener('mousemove', dMove, true);
    document.addEventListener('mouseup', dEnd, true);
    return;
  }
  const _attach = () => {
    inputLayer.addEventListener('mousemove', onMove);
    inputLayer.addEventListener('touchmove', onMove, { passive: false });
    inputLayer.addEventListener('mouseup', onEnd);
    inputLayer.addEventListener('touchend', onEnd);
    // クリックでも発動可能（メニューから遷移した直後のクリック対応）
    inputLayer.addEventListener('click', onClick);
  };
  // 効果によるアタック（「アタックしますか？」の「はい」の直後に出る）は、その「はい」のクリックを矢印の操作として
  // 拾わないよう、少し待ってから受け付ける（対象を選ばずに離した扱い→確認→同じクリックで「いいえ」になり、
  // エグゼキュートのアタックをしないままターンが進んでいた）
  if (_fromEffect) setTimeout(_attach, 350);
  else _attach();
}

// window公開（HTMLのonclickから呼ばれる）
window.startAttackMode = startAttackModeUI;
window.hideLongpressMenu = hideLongpressMenu;
window.cancelLongpress = function(slotIdx) {
  hideLongpressMenu();
  renderAll();
  if (window._tutorialRunner && window._tutorialRunner.active) {
    try { window._tutorialRunner.notifyEvent('action_cancelled', { context: 'longpress' }); } catch (e) {}
  }
};
window.activateEffect = function(slotIdx, effectSource) {
  hideLongpressMenu();
  const card = bs.player.battleArea[slotIdx]; if (!card) return;
  if (!card._usedEffects) card._usedEffects = [];
  let effectText = card.effect, effectName = card.name;
  if (effectSource && effectSource.startsWith('evo-')) {
    const evoIdx = parseInt(effectSource.split('-')[1]);
    const evoCard = card.stack && card.stack[evoIdx];
    if (evoCard && evoCard.evoSourceEffect) { effectText = evoCard.evoSourceEffect; effectName = evoCard.name + '（' + evoSourceEffectLabel(evoCard) + '）'; }
  }
  renderAll();
  // 任意効果（「〜できる」・コスト持ち）なら効果エンジンが「効果を発動しますか？」を確認するので、
  // ここでの確認は出さない（確認が2回出ていた。ゲコモン BT26-021【メイン】）
  if (!(effectSource && effectSource.startsWith('evo-')) && typeof window._mainEffectConfirmsInEngine === 'function'
      && window._mainEffectConfirmsInEngine(card) && window._triggerMainEffect) {
    card._usedEffects.push(effectSource || 'self');
    delete card._mainDeclined;
    window._triggerMainEffect(card, async () => {
      if (card._mainDeclined) {
        delete card._mainDeclined;
        const _ui = card._usedEffects.lastIndexOf(effectSource || 'self');
        if (_ui !== -1) card._usedEffects.splice(_ui, 1);
      }
      if (window._tutorialInterruptAfter) await window._tutorialInterruptAfter('use_effect');
      renderAll();
      if (window._flushPendingEffectAttacks) window._flushPendingEffectAttacks();
    });
    return;
  }
  document.getElementById('effect-confirm-name').innerText = effectName;
  document.getElementById('effect-confirm-text').innerText = effectText;
  window._setConfirmImg((effectSource && effectSource.startsWith('evo-') && card.stack && card.stack[parseInt(effectSource.split('-')[1])]) || card);
  document.getElementById('effect-confirm-overlay').style.display = 'flex';
  // confirmEffect のコールバックで効果エンジンを呼ぶ
  window._effectConfirmCallback = function(yes) {
    document.getElementById('effect-confirm-overlay').style.display = 'none';
    if (!yes) {
      renderAll();
      return;
    }
    card._usedEffects.push(effectSource || 'self');
    // effect-engine の checkAndTriggerEffect を window 経由で呼ぶ
    if (window._triggerMainEffect) {
      window._triggerMainEffect(card, async () => {
        if (window._tutorialInterruptAfter) await window._tutorialInterruptAfter('use_effect');
        renderAll();
        // 起動効果の解決中に保留した「そのデジモンでアタックできる」を全効果処理後に行う
        if (window._flushPendingEffectAttacks) window._flushPendingEffectAttacks();
      });
    } else {
      renderAll();
    }
  };
};
// 【トレーニング】起動: fromIkusei=true なら育成エリアのカード（バトルエリアに出ていない）が対象。
// レストすること自体がこのキーワードのコスト（doTrainingEffect がレストさせる）
window.activateTraining = function(slotIdx, fromIkusei) {
  hideLongpressMenu();
  const card = fromIkusei ? bs.player.ikusei : bs.player.battleArea[slotIdx];
  if (!card) return;
  renderAll();
  document.getElementById('effect-confirm-name').innerText = card.name + '（トレーニング）';
  window._setConfirmImg(card);
  document.getElementById('effect-confirm-text').innerText = '【トレーニング】このデジモンをレストさせることで、自分のデッキの上から1枚をこのデジモンの進化元の下に裏向きで置く。';
  document.getElementById('effect-confirm-overlay').style.display = 'flex';
  window._effectConfirmCallback = function(yes) {
    document.getElementById('effect-confirm-overlay').style.display = 'none';
    if (!yes) {
      renderAll();
      return;
    }
    // レストは【トレーニング】の処理（doTrainingEffect）の中で行う
    if (window._doTrainingEffect) window._doTrainingEffect(card, 'player');
    renderAll();
  };
};

// アプ合体（公式ルール8-4）: 長押しメニュー「🔗 アプ合体」から呼ばれる。
// 1) 手札の候補が複数あれば選ばせる 2) 消費するリンクカードが複数あれば選ばせる
// （通常はどちらも1択なので即実行される。リンク+1等で候補が増えたときのための選択UI）
window.startAppGattaiMenu = function(slotIdx) {
  hideLongpressMenu();
  renderAll();
  const candidates = (window._getAppGattaiCandidates && window._getAppGattaiCandidates(slotIdx)) || [];
  if (candidates.length === 0) return;

  const proceedWithHandCard = (chosen) => {
    const partners = (chosen.appGattai && chosen.appGattai.linkedPartners) || [];
    if (partners.length <= 1) {
      if (window._doAppGattaiEvolve) window._doAppGattaiEvolve(chosen.handIdx, slotIdx, partners);
      return;
    }
    showLinkedPartnerPicker(partners, (pickedPartners) => {
      if (!pickedPartners || pickedPartners.length === 0) return; // キャンセル
      if (window._doAppGattaiEvolve) window._doAppGattaiEvolve(chosen.handIdx, slotIdx, pickedPartners);
    });
  };

  if (candidates.length === 1) { proceedWithHandCard(candidates[0]); return; }
  showHandSelection(bs.player.hand, candidates.map(c => c.handIdx), '#ff00fb', (handIdx) => {
    const chosen = candidates.find(c => c.handIdx === handIdx);
    if (chosen) proceedWithHandCard(chosen);
  });
};

// アプ合体で消費するリンクカードの選択UI（候補が2枚以上の場合のみ呼ばれる。
// 1枚以上を選択させ、「決定」で確定。「キャンセル」はcallback(null)）
function showLinkedPartnerPicker(candidates, callback) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:70000;display:flex;flex-direction:column;align-items:center;justify-content:center;';

  const title = document.createElement('div');
  title.style.cssText = 'color:#ff00fb;font-size:16px;font-weight:bold;margin-bottom:16px;text-shadow:0 0 10px #ff00fb;';
  title.innerText = '🔗 アプ合体で使うリンクカードを選んでください（1枚以上）';
  overlay.appendChild(title);

  const cardRow = document.createElement('div');
  cardRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;justify-content:center;max-width:90%;';
  overlay.appendChild(cardRow);

  const picked = [];
  candidates.forEach((card) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'border:2px solid #555;border-radius:8px;padding:4px;text-align:center;width:80px;cursor:pointer;transition:all 0.2s;';
    const img = document.createElement('img');
    img.src = card.imageUrl || card.imgSrc || '';
    img.alt = card.name;
    img.style.cssText = 'width:72px;height:auto;border-radius:4px;';
    img.onerror = function () { this.style.display = 'none'; };
    wrap.appendChild(img);
    const name = document.createElement('div');
    name.style.cssText = 'color:#fff;font-size:10px;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    name.innerText = card.name;
    wrap.appendChild(name);
    wrap.addEventListener('click', () => {
      const pi = picked.indexOf(card);
      if (pi >= 0) { picked.splice(pi, 1); wrap.style.borderColor = '#555'; wrap.style.boxShadow = ''; }
      else { picked.push(card); wrap.style.borderColor = '#ff00fb'; wrap.style.boxShadow = '0 0 12px #ff00fb'; }
      confirmBtn.disabled = picked.length === 0;
      confirmBtn.style.opacity = picked.length === 0 ? '0.4' : '1';
    });
    cardRow.appendChild(wrap);
  });

  const actionRow = document.createElement('div');
  actionRow.style.cssText = 'display:flex;gap:10px;margin-top:16px;';
  const confirmBtn = document.createElement('button');
  confirmBtn.innerText = '✓ 決定';
  confirmBtn.disabled = true;
  confirmBtn.style.cssText = 'background:#ff00fb;color:#fff;border:none;padding:8px 20px;border-radius:8px;font-size:14px;cursor:pointer;opacity:0.4;';
  confirmBtn.addEventListener('click', () => {
    if (picked.length === 0) return;
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    callback(picked.slice());
  });
  const cancelBtn = document.createElement('button');
  cancelBtn.innerText = '✕ キャンセル';
  cancelBtn.style.cssText = 'background:#333;color:#fff;border:1px solid #666;padding:8px 20px;border-radius:8px;font-size:14px;cursor:pointer;';
  cancelBtn.addEventListener('click', () => {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    callback(null);
  });
  actionRow.appendChild(confirmBtn);
  actionRow.appendChild(cancelBtn);
  overlay.appendChild(actionRow);

  document.body.appendChild(overlay);
}

// ===== テイマーエリア描画 =====
function renderTamerRows() {
  ['ai', 'pl'].forEach(side => {
    const isPlayer = side === 'pl';
    const tamers = isPlayer ? bs.player.tamerArea : bs.ai.tamerArea;
    const row = document.getElementById(side + '-tamer-row');
    if (!row) return;
    row.innerHTML = '';

    tamers.forEach((card, i) => {
      if (!card) return;
      const sl = document.createElement('div');
      sl.className = 'tamer-slot';
      sl.dataset.tamerIdx = String(i); // テイマーエリア内の位置（手札からテイマーへ進化するドロップ先の判定に使う）
      sl.dataset.cardNo = card.cardNo || '';
      sl.dataset.cardName = card.name || '';
      if (card.suspended) { sl.style.transform = 'rotate(90deg)'; sl.classList.add('t-rest'); }
      const src = cardImg(card);
      markUnderCards(sl, card);
      sl.innerHTML = underCardsHtml(card, isPlayer ? 'player' : 'ai') + (src
        ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;border-radius:3px;">`
        : `<div style="font-size:7px;color:#ffaa00;padding:2px;">${card.name}</div>`)
        + `<div class="s-name">${card.name}</div>` + stackCountHtml(card);
      // 「次のアクティブフェイズでアクティブにならない」（ピッコロモン BT26-043 等はテイマーにも付く）: デジモンと同じマーク
      const _tSkip = !!(bs._skipUnsuspend && bs._skipUnsuspend[isPlayer ? 'player' : 'ai']) && card.suspended;
      const _tPrev = (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'prevent_unsuspend')) || _tSkip;
      // 「レストできない」（cant_rest）もテイマーに付く（メールモン BT26-019 の【リンク時】は相手のデジモン/テイマー）
      const _tCantRest = !!card.cantRest || (Array.isArray(card.buffs) && card.buffs.some(b => b && b.type === 'cant_rest'));
      if (_tPrev || _tCantRest) {
        if (!sl.style.position) sl.style.position = 'relative';
        // 右上に下のカードの枚数が出ているときは、その下にずらす
        sl.innerHTML += `<div style="position:absolute;top:${stackCountHtml(card) ? 18 : 1}px;right:1px;background:#9933ff;color:#fff;font-size:8px;font-weight:bold;padding:1px 4px;border-radius:3px;border:1px solid #fff;box-shadow:0 0 5px #9933ff;z-index:5;white-space:nowrap;">${(_tPrev ? '🔄✖' : '') + (_tCantRest ? 'レスト✖' : '')}</div>`;
      }

      sl.onclick = () => window.showBCD && window.showBCD(card, isPlayer ? 'plTamer' : 'aiTamer');
      bindBCDHover(sl, () => showBCD(card, isPlayer ? 'plTamer' : 'aiTamer'));

      // プレイヤーテイマー → 長押し/スワイプで効果発動メニュー
      // （効果でバトルエリアに置かれたオプション（place_in_battle_area）は【メイン】を再使用できないので出さない）
      // バトルエリアに置かれたオプションでも、【メイン】【ディレイ】（巨大肉 EX12-073 等）は置かれた次のターンから使える
      // 押して使う【メイン】が無いテイマーには出さない（久遠寺マコト BT26-095 は【自分のメインフェイズ開始時】【お互いのターン】だけ。
      // デジモンの「⚡ 効果」と同じ判定）
      if (isPlayer && ((card.type !== 'オプション' && hasOwnMainEffect(card)) || placedOptionMainUsable(card, bs))) {
        let touchSX = 0, swiped = false;
        sl.addEventListener('touchstart', e => { touchSX = e.touches[0].clientX; swiped = false; }, { passive: true });
        sl.addEventListener('touchmove', e => {
          if (touchSX - e.touches[0].clientX > 20 && !swiped) { swiped = true; showTamerMenu(card, i, sl); }
        }, { passive: true });
        sl.addEventListener('mousedown', e => {
          if (e.button !== 0) return;
          const t = setTimeout(() => showTamerMenu(card, i, sl), 400);
          const cancel = () => { clearTimeout(t); document.removeEventListener('mouseup', cancel); };
          document.addEventListener('mouseup', cancel);
        });
      }

      row.appendChild(sl);
    });
    layerRestedPiles(row, 't-rest');
  });
}

// テイマー効果メニュー
function showTamerMenu(card, tamerIdx, el) {
  if (bs.phase !== 'main' || !bs.isPlayerTurn) return;
  // ここではテイマーをレストさせない。
  // テイマー【メイン】効果のコスト「このテイマーをレストする」はレシピ側
  // （cost: rest self）で処理される。先にレストしてしまうと、そのコストが
  // 「既にレスト中」で支払えず効果が不発になる（泉光子郎/太刀川ミミ等）。
  renderAll();
  // renderAll で作り直された同じテイマーの要素を探す（作り直し前の el は DOM から外れて位置が 0,0 になり、
  // メニューが画面左上に出てしまう）。テイマーの枠は .tamer-slot で、空き（null）は描画されないため
  // 描画済みの枠の中での並び順で引く
  const tamerRow = document.getElementById('pl-tamer-row');
  const renderedIdx = bs.player.tamerArea.filter(Boolean).indexOf(card);
  const updatedEl = (tamerRow && renderedIdx !== -1) ? tamerRow.querySelectorAll('.tamer-slot')[renderedIdx] : null;
  el = updatedEl || el;

  const menu = document.getElementById('longpress-action-menu');
  const btns = document.getElementById('longpress-action-buttons');
  const backdrop = document.getElementById('longpress-backdrop');
  if (!menu || !btns) return;

  // デジモンの長押しメニューと同じく、回数を使い切った・使っても何も起きない（条件を満たさない・コストを払えない・
  // 対象が無い）ときは押せないようにする（太刀川ミミ BT1-089「緑のLv.5以上の自分のデジモンがいるとき」）
  const _tst = mainEffectButtonState(card);
  let html = _tst.usedUp
    ? '<button class="lp-action-btn lp-effect-btn" disabled style="opacity:0.3;">⚡ 効果（使用済み）</button>'
    : _tst.unusable
      ? '<button class="lp-action-btn lp-effect-btn" disabled style="opacity:0.3;">⚡ 効果（使用不可）</button>'
      : `<button class="lp-action-btn lp-effect-btn" onclick="activateTamerEffect(${tamerIdx})">⚡ 効果</button>`;
  html += `<button class="lp-action-btn lp-cancel-btn" onclick="cancelTamerLongpress(${tamerIdx})">✕ キャンセル</button>`;
  btns.innerHTML = html;

  menu.style.visibility = 'hidden'; menu.style.display = 'block';
  const menuH = menu.offsetHeight, menuW = menu.offsetWidth;
  menu.style.visibility = ''; menu.style.display = 'none';
  const rect = el.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(rect.left + rect.width / 2 - menuW / 2, window.innerWidth - menuW - 4)) + 'px';
  menu.style.top = Math.max(4, rect.top - menuH - 6) + 'px';
  backdrop.style.display = 'block'; menu.style.display = 'block';
}

window.activateTamerEffect = function(tamerIdx) {
  hideLongpressMenu();
  const card = bs.player.tamerArea[tamerIdx]; if (!card) return;
  // 確認ダイアログは effect-engine 側に委譲する。
  // ここで独自に effect-confirm-overlay を出すと、engine の showConfirmDialog と
  // 同じ要素・同じ _effectConfirmCallback を奪い合い、確認が二重化して効果が止まる。
  // コスト持ち効果（cost: rest self 等）は engine が確認ダイアログを出す。
  if (window._triggerMainEffect) window._triggerMainEffect(card, () => { renderAll(); if (window._flushPendingEffectAttacks) window._flushPendingEffectAttacks(); });
  else renderAll();
};
window.cancelTamerLongpress = function(tamerIdx) {
  hideLongpressMenu();
  // メニューを開いてもレストさせていないので、状態は戻さない（以前はレスト中のテイマーまでアクティブに戻していた）
  renderAll();
};

// ===== 育成エリア描画 =====
// 育成操作コールバック（battle.jsから注入）
let _ikuCallbacks = {
  onHatch: null,        // (card) => {} 孵化時
  onBreedMove: null,    // (card) => {} バトルエリア移動時
};
export function setIkuCallbacks(callbacks) { Object.assign(_ikuCallbacks, callbacks); }

function renderIkusei() {
  ['pl', 'ai'].forEach(side => {
    const isPlayer = side === 'pl';
    const iku = document.getElementById(side + '-iku-slot');
    const info = document.getElementById(side + '-iku-info');
    if (!iku) return;
    const c = isPlayer ? bs.player.ikusei : bs.ai.ikusei;

    if (c) {
      const src = cardImg(c);
      // レスト中（【トレーニング】等）は横向き、進化元があれば枚数バッジ（バトルエリアと同じ表示）
      const _ikuRot = c.suspended ? ' iku-rest' : '';
      // 進化元ごと横向きにするので、重ねたカードとまとめて回す
      iku.innerHTML = `<div class="iku-pile${_ikuRot}">` + underCardsHtml(c, isPlayer ? 'player' : 'ai') + (src
        ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;border-radius:3px;">`
        : `<div style="font-size:8px;color:${isPlayer ? '#00ff88' : '#ff00fb'};padding:2px;">${c.name}</div>`) + '</div>'
        + stackCountHtml(c);
      iku.classList.add('occupied');
      markUnderCards(iku, c);
      if (info) info.innerText = c.name;

      if (isPlayer) {
        // プレイヤー側: ドラッグで移動（移動可否はdoIkuMove内判定）+ 長押しでカード詳細
        attachIkuDrag(iku);
        bindBCDHover(iku, () => showBCD(null, 'plIkusei'));
      } else {
        // AI側: タップでカード詳細
        iku.onclick = () => { if (window.showBCD) window.showBCD(null, 'aiIkusei'); };
        bindBCDHover(iku, () => showBCD(null, 'aiIkusei'));
      }
    } else {
      if (isPlayer) iku._ikuDragAttached = false;
      const hasTamaDeck = isPlayer
        ? (bs.player.tamaDeck && bs.player.tamaDeck.length > 0)
        : (bs.ai.tamaDeck && bs.ai.tamaDeck.length > 0);
      if (hasTamaDeck) {
        const _slvT = window._tamaSleeveBackHtml ? window._tamaSleeveBackHtml(isPlayer ? 'player' : 'ai', { radius: 3, thin: true }) : '';
        iku.innerHTML = _slvT || (tamaBackUrl
          ? `<img src="${tamaBackUrl}" style="width:100%;height:100%;object-fit:cover;border-radius:3px;">`
          : '');
      } else {
        iku.innerHTML = '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:8px;color:#333;">空</div>';
      }
      iku.classList.remove('occupied');
      markUnderCards(iku, null);
      if (info) info.innerText = '';

      // 育成フェーズ中 + プレイヤー + デジタマあり → タップで孵化
      // 育成フェイズで既に移動した（孵化・移動はどちらか1回だけ）なら孵化できない。移動の演出・【移動時】の処理中も
      // 育成フェイズのままなので、空いた育成エリアをタップして孵化できてしまっていた
      if (isPlayer && bs.phase === 'breed' && !bs._breedActed && bs.player.tamaDeck && bs.player.tamaDeck.length > 0) {
        iku.onclick = () => {
          if (bs._breedActed || bs.phase !== 'breed') return;
          bs._breedActed = true;
          const nc = bs.player.tamaDeck.splice(0, 1)[0];
          bs.player.ikusei = nc;
          addLog('🥚 「' + nc.name + '」を孵化！');
          if (_ikuCallbacks.onHatch) _ikuCallbacks.onHatch(nc);
        };
      }
    }
  });
}

// 育成エリアの長押しメニュー（🎓トレーニング可能なら表示 + 📋詳細 + ✕キャンセル）。
// 【トレーニング】は「育成エリアでも発揮できる」ため、バトルエリアの長押しメニュー
// （showLongpressMenu）とは別に、育成エリア専用のこの軽量メニューから起動する
function showIkuseiActionMenu(card, el) {
  const menu = document.getElementById('longpress-action-menu');
  const btns = document.getElementById('longpress-action-buttons');
  const backdrop = document.getElementById('longpress-backdrop');
  if (!menu || !btns) return;
  const canTrain = !!(hasTrainingKeyword(card) && !card.suspended && !card.cantRest && bs.phase === 'main');
  let html = '';
  if (canTrain) {
    html += `<button class="lp-action-btn lp-effect-btn" onclick="activateTraining(0, true)">🎓 トレーニング</button>`;
  }
  html += `<button class="lp-action-btn lp-effect-btn" onclick="hideLongpressMenu(); if(window.showBCD) window.showBCD(null,'plIkusei');">📋 詳細</button>`;
  html += `<button class="lp-action-btn lp-cancel-btn" onclick="hideLongpressMenu()">✕ キャンセル</button>`;
  btns.innerHTML = html;
  menu.style.visibility = 'hidden'; menu.style.display = 'block';
  const menuH = menu.offsetHeight, menuW = menu.offsetWidth;
  menu.style.visibility = ''; menu.style.display = 'none';
  const rect = el.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(rect.left + rect.width / 2 - menuW / 2, window.innerWidth - menuW - 4)) + 'px';
  menu.style.top = Math.max(4, rect.top - menuH - 6) + 'px';
  backdrop.style.display = 'block'; menu.style.display = 'block';
}

// 育成エリアドラッグ移動 + 長押しでカード詳細
function attachIkuDrag(iku) {
  if (iku._ikuDragAttached) return;
  iku._ikuDragAttached = true;

  let ghostEl = null, dragging = false, dragMoved = false;
  let startCx = 0, startCy = 0, longPressTimer = null;

  function startDrag(cx, cy) {
    dragging = true; dragMoved = false;
    startCx = cx; startCy = cy;
    // 長押し(500ms)でカード詳細（【トレーニング】可能なら軽量メニュー経由）
    longPressTimer = setTimeout(() => {
      dragging = false; // ドラッグをキャンセル
      const card = bs.player.ikusei;
      if (!card) return;
      const canTrain = !!(hasTrainingKeyword(card) && !card.suspended && !card.cantRest && bs.phase === 'main');
      if (canTrain) {
        showIkuseiActionMenu(card, iku);
      } else if (window.showBCD) {
        window.showBCD(null, 'plIkusei');
      }
    }, 500);
  }
  function createGhost(cx, cy) {
    if (ghostEl) return;
    const card = bs.player.ikusei; if (!card) return;
    ghostEl = document.createElement('div');
    ghostEl.style.cssText = 'position:fixed;width:48px;height:66px;border-radius:5px;overflow:hidden;z-index:99999;pointer-events:none;opacity:0.85;border:2px solid #00ff88;box-shadow:0 0 15px rgba(0,255,136,0.5);';
    const src = cardImg(card);
    ghostEl.innerHTML = src ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;">` : `<div style="color:#00ff88;font-size:7px;padding:4px;">${card.name}</div>`;
    document.body.appendChild(ghostEl);
    ghostEl.style.left = (cx - 24) + 'px'; ghostEl.style.top = (cy - 33) + 'px';
  }
  function moveDrag(cx, cy) {
    if (!dragging) return;
    if (!dragMoved) {
      const dist = Math.abs(cx - startCx) + Math.abs(cy - startCy);
      if (dist < 8) return;
      dragMoved = true;
      clearTimeout(longPressTimer); // ドラッグ開始 → 長押しキャンセル
      createGhost(cx, cy);
    }
    if (ghostEl) { ghostEl.style.left = (cx - 24) + 'px'; ghostEl.style.top = (cy - 33) + 'px'; }
  }
  function endDrag(cx, cy) {
    clearTimeout(longPressTimer);
    if (!dragging) return;
    dragging = false;
    if (ghostEl && ghostEl.parentNode) document.body.removeChild(ghostEl);
    ghostEl = null;
    if (!dragMoved) return; // タップ → 何もしない（長押しならshowBCD済み）
    // ドラッグ先判定
    const plRow = document.getElementById('pl-battle-row');
    if (plRow) {
      let dropped = false;
      plRow.querySelectorAll('.b-slot').forEach((slot, i) => {
        if (dropped || bs.player.battleArea[i]) return;
        const r = slot.getBoundingClientRect();
        if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) { dropped = true; doIkuMove(); }
      });
      if (!dropped) {
        const startRect = iku.getBoundingClientRect();
        const dist = Math.sqrt(Math.pow(cx - startRect.left - startRect.width / 2, 2) + Math.pow(cy - startRect.top - startRect.height / 2, 2));
        if (dist > 50) doIkuMove();
      }
    }
  }
  iku.addEventListener('touchstart', e => { startDrag(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
  iku.addEventListener('touchmove', e => { if (dragging) { moveDrag(e.touches[0].clientX, e.touches[0].clientY); e.preventDefault(); } }, { passive: false });
  iku.addEventListener('touchend', e => { endDrag(e.changedTouches[0].clientX, e.changedTouches[0].clientY); });
  iku.addEventListener('mousedown', e => { if (e.button !== 0) return; startDrag(e.clientX, e.clientY); });
  document.addEventListener('mousemove', e => { if (dragging) moveDrag(e.clientX, e.clientY); });
  document.addEventListener('mouseup', e => { if (dragging) endDrag(e.clientX, e.clientY); });
}

// 育成エリア → バトルエリア移動
export function doIkuMove() {
  if (!bs.player.ikusei) return;
  if (bs.phase !== 'breed') return;
  if (bs._breedActed) return; // 育成フェイズの行動（孵化・移動）は1回だけ
  if (parseInt(bs.player.ikusei.level) < 3) {
    addLog('🚨 レベル3以上に進化してからバトルエリアへ移動できます');
    return;
  }
  let slot = bs.player.battleArea.findIndex(s => s === null);
  if (slot === -1) { slot = bs.player.battleArea.length; bs.player.battleArea.push(null); }
  const moved = bs.player.ikusei;
  bs._breedActed = true;
  bs.player.battleArea[slot] = moved;
  bs.player.ikusei = null;
  addLog('🐾 「' + moved.name + '」をバトルエリアへ移動！');
  if (_ikuCallbacks.onBreedMove) _ikuCallbacks.onBreedMove(moved);
}

// ===== 手札描画 =====
export function renderHand() {
  const hw = document.getElementById('hand-wrap');
  if (!hw) return;
  hw.innerHTML = '';

  bs.player.hand.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'h-card' + (bs.selHand === i ? ' h-selected' : '');
    el.dataset.cardNo = c.cardNo || '';
    el.style.zIndex = i;
    if (i > 0) el.style.marginLeft = '4px';

    // コスト表示（手札にある間の登場/使用コストの増減＝summon_cost を反映。ユピテルモン＆ワイドプラズメント BT26-033
    // 「自分のセキュリティ1枚ごとに使用コスト+1」等。元のコストと違うときは色を変える）
    let costLabel = '';
    let _pc = c.playCost;
    if (_pc !== null && _pc !== undefined && typeof window._getEffectivePlayCost === 'function') {
      try { const e = window._getEffectivePlayCost(c, bs, 'player'); if (typeof e === 'number' && !isNaN(e)) _pc = e; } catch (_) {}
    }
    const _pcColor = (_pc !== c.playCost) ? (_pc > c.playCost ? '#ff6677' : '#66ddff') : '#ffaa00';
    if (c.playCost !== null && c.evolveCost !== null)
      costLabel = `<span style="color:${_pcColor};">${_pc}</span><span style="color:#555;font-size:6px;">/</span><span style="color:#00ff88;font-size:7px;">進${c.evolveCost}</span>`;
    else if (c.playCost !== null)
      costLabel = `<span style="color:${_pcColor};">${_pc}</span>`;
    else
      costLabel = `<span style="color:#00ff88;">進${c.evolveCost || '?'}</span>`;

    const src = cardImg(c);
    el.innerHTML = (src
      ? `<img src="${src}">`
      : `<div style="font-size:8px;color:#aaa;padding:4px;height:100%;display:flex;align-items:center;justify-content:center;">${c.name}</div>`)
      + `<div class="h-cost">${costLabel}</div>`;

    // ［手札］【メイン】（モナークリザモン BT27-050 等）: 自分のメインフェイズ中に今使えるなら「⚡ 効果」ボタンを出す
    // （手札を小さくしている間はボタンを隠し、枠だけ光らせる。css/battle.css の .h-zone-main）
    if (bs.phase === 'main' && bs.isPlayerTurn && canUseZoneMainEffect(c, 'player', bs, 'hand')) {
      el.classList.add('h-zone-main');
      const zb = document.createElement('button');
      zb.className = 'h-zone-btn';
      zb.innerText = '⚡ 効果';
      // ボタンを押したときは、カードのドラッグ・選択を始めない
      ['mousedown', 'touchstart'].forEach(ev => zb.addEventListener(ev, e => e.stopPropagation(), { passive: true }));
      zb.onclick = ((card) => e => { e.stopPropagation(); window.useHandZoneEffect(card); })(c);
      el.appendChild(zb);
    }

    // ドラッグ＆ドロップ + タップ
    let _dragDone = false;
    el.onclick = ((card, idx) => e => {
      if (_dragDone) return;
      e.stopPropagation();
      bs.selHand = (bs.selHand === idx) ? null : idx;
      renderHand();
      if (window.showBCD) window.showBCD(idx, 'hand');
    })(c, i);
    bindBCDHover(el, ((idx) => () => showBCD(idx, 'hand'))(i));

    el.draggable = false;
    el.addEventListener('dragstart', e => e.preventDefault());

    // 手札ドラッグ開始
    const attachDrag = ((card, idx, cardEl) => {
      let isDragging = false, startX = 0, startY = 0;

      function onStart(e) {
        if (bs.phase !== 'main' || !bs.isPlayerTurn) {
          console.log('[handDrag] blocked: phase=' + bs.phase + ' isPlayerTurn=' + bs.isPlayerTurn + ' card=' + (card && card.name));
          return;
        }
        console.log('[handDrag] start card=' + (card && card.name) + ' type=' + (card && card.type));
        if (e.type === 'mousedown') e.preventDefault();
        const t = e.touches ? e.touches[0] : e;
        startX = t.clientX; startY = t.clientY; isDragging = false;
        const moveH = ev => onMove(ev);
        const upH = ev => { onEnd(ev); document.removeEventListener('mousemove', moveH); document.removeEventListener('mouseup', upH); document.removeEventListener('touchmove', moveH); document.removeEventListener('touchend', upH); };
        document.addEventListener(e.touches ? 'touchmove' : 'mousemove', moveH, { passive: false });
        document.addEventListener(e.touches ? 'touchend' : 'mouseup', upH);
      }
      function onMove(ev) {
        const t = ev.touches ? ev.touches[0] : ev;
        if (!isDragging && (Math.abs(t.clientX - startX) > 10 || Math.abs(t.clientY - startY) > 10)) {
          isDragging = true;
          highlightDropZones(true, card);
          { const _bsc = document.getElementById('battle-screen'); if (_bsc) _bsc.classList.add('hand-dragging'); } // スマホ横向き: 手札の枠を隠して盤面を見せる
          cardEl.style.position = 'fixed'; cardEl.style.zIndex = '99999';
          cardEl.style.pointerEvents = 'none'; cardEl.style.transform = 'scale(1.1)'; cardEl.style.transition = 'none';
        }
        // 位置は最初に1回だけ決め、動かすのは transform（毎回の配置計算をしないのでスマホでカクつきにくい。12/13）
        if (isDragging) {
          if (!cardEl._dragBase) { cardEl._dragBase = { x: t.clientX, y: t.clientY }; cardEl.style.left = (t.clientX - 26) + 'px'; cardEl.style.top = (t.clientY - 36) + 'px'; }
          cardEl.style.transform = 'translate(' + (t.clientX - cardEl._dragBase.x) + 'px,' + (t.clientY - cardEl._dragBase.y) + 'px) scale(1.1)';
        }
        if (ev.preventDefault) ev.preventDefault();
      }
      function onEnd(ev) {
        { const _bsc = document.getElementById('battle-screen'); if (_bsc) _bsc.classList.remove('hand-dragging'); }
        const wasDrag = isDragging;
        const t = ev.changedTouches ? ev.changedTouches[0] : ev;
        cardEl.style.position = ''; cardEl.style.zIndex = ''; cardEl.style.left = ''; cardEl.style.top = '';
        cardEl.style.transform = ''; cardEl.style.pointerEvents = ''; cardEl.style.transition = ''; cardEl._dragBase = null;
        highlightDropZones(false);
        console.log('[handDrag] end card=' + (card && card.name) + ' wasDrag=' + wasDrag);
        if (!wasDrag) return;
        _dragDone = true; setTimeout(() => { _dragDone = false; }, 50);
        const cx = t.clientX, cy = t.clientY;
        console.log('[handDrag] drop coords=(' + cx + ',' + cy + ')');
        let dropped = false;
        // 育成エリアに進化
        const ikuEl = document.getElementById('pl-iku-slot');
        if (!dropped && ikuEl && bs.player.ikusei) {
          const r = ikuEl.getBoundingClientRect(), pad = 20;
          if (cx >= r.left - pad && cx <= r.right + pad && cy >= r.top - pad && cy <= r.bottom + pad) {
            console.log('[handDrag] drop on iku slot');
            if (window.doEvolveIku) window.doEvolveIku(card, idx); dropped = true;
          }
        }
        // 自分のテイマーに進化（進化条件「特徴「倉田軍団」を持つテイマー」BT27-048 等）
        if (!dropped && (card.type === 'デジモン' || card.type === 'デュアル')) {
          const tRow = document.getElementById('pl-tamer-row');
          (tRow ? tRow.querySelectorAll('.tamer-slot') : []).forEach((slot) => {
            if (dropped) return;
            const r = slot.getBoundingClientRect();
            if (!(cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom)) return;
            const ti = parseInt(slot.dataset.tamerIdx, 10);
            if (isNaN(ti) || !bs.player.tamerArea[ti]) return;
            console.log('[handDrag] drop on tamer slot ' + ti);
            if (window.doEvolveTamer) window.doEvolveTamer(card, idx, ti);
            dropped = true;
          });
        }
        // バトルエリアに登場 or 進化
        if (!dropped) {
          const plRow = document.getElementById('pl-battle-row');
          const slots = plRow ? plRow.querySelectorAll('.b-slot') : [];
          console.log('[handDrag] battle slots count=' + slots.length);
          if (plRow) slots.forEach((slot, si) => {
            if (dropped) return;
            const r = slot.getBoundingClientRect();
            const inside = (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom);
            if (inside) {
              const occupied = !!bs.player.battleArea[si];
              console.log('[handDrag] drop on slot ' + si + ' occupied=' + occupied + ' hasDoPlay=' + !!window.doPlay + ' hasDoEvolve=' + !!window.doEvolve);
              if (occupied && card.isLink) {
                // リンクありのカードを既存デジモンにドロップ → 進化かリンクかを選ばせる
                showConfirm({
                  title: '進化 or リンク',
                  message: '「' + card.name + '」をどうしますか？',
                  yesText: '⬆ 進化', noText: '🔗 リンク', color: '#00fbff',
                }).then((evolve) => {
                  if (evolve) { if (window.doEvolve) window.doEvolve(card, idx, si); }
                  else { if (window.doLink) window.doLink(card, idx, si); }
                });
              } else if (occupied) { if (window.doEvolve) window.doEvolve(card, idx, si); }
              // 空いている所に［ジョグレス進化］を持つカード: 場の2体でジョグレス進化できるなら先に確認する
              else if (window.offerHandJogressOnEmpty && window.offerHandJogressOnEmpty(card, idx, si,
                () => { if (window.offerAssemblyThenPlay) window.offerAssemblyThenPlay(card, idx, si); else if (window.doPlay) window.doPlay(card, idx, si); })) { /* 確認中 */ }
              else if (window.offerAssemblyThenPlay) window.offerAssemblyThenPlay(card, idx, si);
              else if (window.doPlay) window.doPlay(card, idx, si);
              dropped = true;
            }
          });
        }
        if (!dropped) console.log('[handDrag] not dropped on any zone');
      }
      cardEl.addEventListener('mousedown', onStart);
      cardEl.addEventListener('touchstart', onStart, { passive: true });
    })(c, i, el);

    hw.appendChild(el);
  });
  // 手札再描画で tutorial-card-* クラスが剥がれるため、チュートリアル UI を再適用
  if (typeof window._tutorialReapplyUiControl === 'function') {
    window._tutorialReapplyUiControl();
  }
}

// ドロップゾーンハイライト
function highlightDropZones(on, card) {
  document.querySelectorAll('#pl-battle-row .b-slot').forEach(s => {
    s.style.borderColor = on ? '#ffffff55' : '';
    s.style.background = on ? '#1a1a1a' : '';
  });
  // 進化できるテイマーを光らせる（テイマーから進化 BT27-048 等）
  document.querySelectorAll('#pl-tamer-row .tamer-slot').forEach(s => {
    const t = bs.player.tamerArea[parseInt(s.dataset.tamerIdx, 10)];
    let ok = false;
    if (on && card && t && typeof window.canEvolveOntoTamer === 'function') { try { ok = window.canEvolveOntoTamer(card, t); } catch (_) {} }
    s.style.boxShadow = ok ? '0 0 10px #00ff88' : '';
  });
}

// ===== メモリーゲージ描画 =====
// 効果でメモリーが増減したときの演出: 動かした先のマス（今のメモリーの位置）を光らせ（+ は青・- は赤）、
// 「メモリー+N」を表示する。全カードのメモリー増減（memory_plus / memory_minus）で共通。相手の画面にも出す（fx_memoryChange）
// delta: 効果の持ち主から見た増減（+2 / -1）。remote: 相手の効果（「相手のメモリー+N」と表示）
export function fxMemoryChange(delta, remote) {
  try {
    const n = parseInt(delta, 10) || 0;
    if (!n) return;
    const row = document.getElementById('memory-gauge-row');
    const cell = row && row.querySelector('.m-cell.m-active');
    if (!cell) return;
    if (!document.getElementById('fx-memchg-style')) {
      const st = document.createElement('style');
      st.id = 'fx-memchg-style';
      st.textContent = '@keyframes memGlow{0%{opacity:0;transform:translate(-50%,-50%) scale(0.6)}25%{opacity:1;transform:translate(-50%,-50%) scale(1.5)}70%{opacity:1;transform:translate(-50%,-50%) scale(1.3)}100%{opacity:0;transform:translate(-50%,-50%) scale(1.8)}}'
        + '@keyframes memLbl{0%{opacity:0;transform:translate(-50%,6px) scale(0.7)}20%{opacity:1;transform:translate(-50%,0) scale(1.15)}75%{opacity:1;transform:translate(-50%,0) scale(1)}100%{opacity:0;transform:translate(-50%,-8px) scale(1)}}';
      document.head.appendChild(st);
    }
    const col = n > 0 ? '#3d8bff' : '#ff3b3b';
    const r = cell.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const glow = document.createElement('div');
    glow.style.cssText = 'position:fixed;left:' + cx + 'px;top:' + cy + 'px;width:' + Math.max(26, r.width * 1.6) + 'px;height:' + Math.max(26, r.height * 1.6) + 'px;border-radius:6px;'
      + 'border:2px solid ' + col + ';background:' + col + '55;box-shadow:0 0 14px ' + col + ',0 0 28px ' + col + ';pointer-events:none;z-index:60000;animation:memGlow 1.6s ease-out forwards;';
    const lbl = document.createElement('div');
    lbl.style.cssText = 'position:fixed;left:' + cx + 'px;top:' + (r.bottom + 6) + 'px;white-space:nowrap;font-size:15px;font-weight:900;color:#fff;'
      + 'padding:3px 10px;border-radius:8px;background:' + col + 'dd;box-shadow:0 0 12px ' + col + ';text-shadow:0 0 4px #000;pointer-events:none;z-index:60001;animation:memLbl 1.8s ease-out forwards;';
    lbl.innerText = (remote ? '相手の' : '') + 'メモリー' + (n > 0 ? '+' : '-') + Math.abs(n);
    document.body.appendChild(glow); document.body.appendChild(lbl);
    setTimeout(() => { glow.remove(); lbl.remove(); }, 1900);
  } catch (e) { console.error('[fxMemoryChange]', e); }
}
if (typeof window !== 'undefined') window._fxMemoryChange = fxMemoryChange;

export function updateMemGauge() {
  const row = document.getElementById('memory-gauge-row');
  if (!row) return;
  row.innerHTML = '';

  const isFirst = !_onlineMode || !!window._isFirstPlayer;

  for (let i = MEM_MAX; i >= MEM_MIN; i--) {
    const el = document.createElement('div');
    el.className = 'm-cell';
    el.innerText = i === 0 ? '0' : Math.abs(i);
    if (i === 0) el.classList.add('m-zero');
    else if (i > 0) el.classList.add(isFirst ? 'm-pl' : 'm-ai');
    else el.classList.add(isFirst ? 'm-ai' : 'm-pl');
    if (i === bs.memory) el.classList.add('m-active');
    row.appendChild(el);
  }

  const lbl = document.getElementById('m-turn-lbl');
  if (lbl) {
    lbl.innerText = bs.isPlayerTurn ? 'あなたのターン' : (_onlineMode ? '相手のターン' : 'AIのターン');
    lbl.className = 'm-turn-label ' + (bs.isPlayerTurn ? 'pl' : 'ai');
    // 先攻=シアン、後攻=ピンク（bs.isPlayerTurnとisFirstで判定）
    const isFirst = !_onlineMode || bs.isPlayerTurn === (bs.turn <= 1 || _onlineMyKey === null);
    const myColor = (!_onlineMode || window._isFirstPlayer) ? '#00fbff' : '#ff00fb';
    const oppColor = (!_onlineMode || window._isFirstPlayer) ? '#ff00fb' : '#00fbff';
    lbl.style.color = bs.isPlayerTurn ? myColor : oppColor;
  }
  const tCount = document.getElementById('t-count');
  const _tn = bs._turnNo || bs.turn || 1;
  if (tCount && tCount.innerText !== String(_tn)) {
    tCount.innerText = _tn;
    // ターンが進んだらバッジを一度弾ませる（アニメーションを再始動）
    const badge = document.getElementById('turn-badge');
    if (badge) { badge.classList.remove('turn-pop'); void badge.offsetWidth; badge.classList.add('turn-pop'); }
  }
}

// ===== カウント更新 =====
function updateCounts() {
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
  set('pl-deck-count', bs.player.deck.length);
  set('ai-deck-count', bs.ai.deck.length);
  set('pl-hand-count', bs.player.hand.length);
  set('hand-toggle-count', bs.player.hand.length);
  set('pl-tama-count', bs.player.tamaDeck.length);
  set('pl-trash-count', bs.player.trash.length);
  set('pl-trash-count2', bs.player.trash.length);
  set('ai-trash-count', bs.ai.trash.length);
  // 相手側の枚数表示（相手ゾーン上端）
  set('ai-hand-count', bs.ai.hand.length);
  // テスト用: AI対戦（オフライン）の間だけ「AIの手札を見る」ボタンを出す（js/ai-battle.js の AI_HAND_PEEK で切り替え）
  { const pb = document.getElementById('ai-hand-peek-btn'); if (pb) pb.style.display = (window._aiBattleActive && window._aiHandPeekEnabled && !_onlineMode) ? 'inline-block' : 'none'; }
  { const wb = document.getElementById('ai-why-btn'); if (wb) wb.style.display = (window._aiBattleActive && !_onlineMode) ? 'inline-block' : 'none'; }
  set('ai-tama-count', bs.ai.tamaDeck.length);
  set('ai-trash-count2', bs.ai.trash.length);
}

// ===== フェーズバッジ更新 =====
const PHASE_NAMES = {
  standby: '準備中',
  unsuspend: '🔄 アクティブ',
  draw: '🃏 ドロー',
  breed: '🥚 育成',
  main: '⚡ メイン',
};

// 「誰のターン」＋ アクティブ › ドロー › 育成 › メイン の流れを表示し、現在のフェーズを光らせる。
// 相手のターン中は相手の現在フェーズ（bs._oppPhase）を表示する。
const PHASE_ORDER = ['unsuspend', 'draw', 'breed', 'main'];
const PHASE_STEP_LABELS = { unsuspend: 'アクティブ', draw: 'ドロー', breed: '育成', main: 'メイン' };

export function updatePhaseBadge() {
  const badge = document.getElementById('phase-badge');
  if (!badge) return;
  const mine = !!bs.isPlayerTurn;
  const phase = mine ? bs.phase : (bs._oppPhase || null);
  const cur = PHASE_ORDER.indexOf(phase);
  badge.dataset.owner = mine ? 'me' : 'opp';
  badge.title = mine ? ('自分: ' + (PHASE_NAMES[phase] || '準備中')) : ('相手: ' + (PHASE_NAMES[phase] || '準備中'));
  const steps = PHASE_ORDER.map((p, i) => {
    const cls = i < cur ? 'ph-step done' : (i === cur ? 'ph-step on' : 'ph-step');
    return '<span class="' + cls + '">' + PHASE_STEP_LABELS[p] + '</span>';
  }).join('<span class="ph-sep">›</span>');
  badge.innerHTML = '<span class="ph-owner">' + (mine ? '自分' : '相手') + '</span><span class="ph-steps">' + steps + '</span>';
}

// ===== カード裏面画像セット =====
function applyBackImages() {
  const plBack = document.getElementById('pl-deck-back');
  const aiBack = document.getElementById('ai-deck-back');
  const plTama = document.getElementById('pl-tama-back');
  const aiTama = document.getElementById('ai-tama-back');
  if (plBack && cardBackUrl) plBack.src = cardBackUrl;
  if (aiBack && cardBackUrl) aiBack.src = cardBackUrl;
  // スリーブ（js/sleeve.js）: デッキの山の上に重ねる（無ければ外して、いつもの裏面）
  [['pl-deck-img', plBack, 'player'], ['ai-deck-img', aiBack, 'ai'], [null, plTama, 'player', 1], [null, aiTama, 'ai', 1]].forEach(([boxId, img, side, isTama]) => {
    const box = boxId ? document.getElementById(boxId) : (img && img.parentNode);
    if (!box) return;
    if (!boxId && getComputedStyle(box).position === 'static') box.style.position = 'relative';
    const html = isTama ? (window._tamaSleeveBackHtml ? window._tamaSleeveBackHtml(side, { radius: 3, thin: true }) : '')
      : (window._sleeveBackHtml ? window._sleeveBackHtml(side, { radius: 3, thin: true }) : '');
    let el = box.querySelector('.slv-deck');
    if (!html) { if (el) el.remove(); if (img) img.style.visibility = ''; return; }
    if (!el) { el = document.createElement('div'); el.className = 'slv-deck'; el.style.cssText = 'position:absolute;inset:0;'; box.insertBefore(el, box.firstChild); }
    if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
    if (img) img.style.visibility = 'hidden';
  });
  if (plTama && tamaBackUrl) plTama.src = tamaBackUrl;
  if (aiTama && tamaBackUrl) aiTama.src = tamaBackUrl;
}

// ===== カード詳細用ステータス文字列 =====
// デジモン: Lv. / DP / 登場コスト
// テイマー: 登場コスト〇
// オプション: 使用コスト〇
export function formatCardStats(card) {
  if (!card) return '';
  // レベル・DP が無い（「なし」「?」）カードは出さない（12/13）
  const _hasStat = (v) => v != null && !['', '?', 'なし', '-', '—', 'ー'].includes(String(v).trim());
  const _lvDp = () => [_hasStat(card.level) ? 'Lv.' + card.level : '', _hasStat(card.dp) ? 'DP:' + card.dp : ''].filter(Boolean);
  const playCost = (card.playCost != null) ? card.playCost : (card.cost != null ? card.cost : null);
  const costStr = (playCost != null ? playCost : '—');
  if (card.type === 'テイマー') return '登場コスト:' + costStr;
  if (card.type === 'オプション') return '使用コスト:' + costStr;
  if (card.type === 'デュアル') {
    const evoStr = (card.evolveCost != null ? card.evolveCost : '—');
    return _lvDp().concat(['使用コスト:' + costStr]).join(' ／ ')
         + ' ／ 進化コスト:' + evoStr;
  }
  return _lvDp().concat(['登場コスト:' + costStr]).join(' ／ ');
}

// 特徴行: "特徴：XXX/YYY"（特徴が無いカードは null）
export function formatFeature(card) {
  const f = String((card && card.feature) || '').trim();
  if (!f || f === 'なし' || f === '-') return null;
  return '特徴：' + f;
}

// 進化コスト行: "進化コスト：[進化条件]から[コスト]"（進化不可なら null）
export function formatEvolveCost(card) {
  if (!card || card.evolveCost == null) return null;
  const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c]));
  const cond = (card.evolveCond || '').trim();
  // 進化条件ごとのコスト（色/特徴/名称）は battle-combat.js の formatEvolveCostDetail と同じ規則で出す
  if (typeof window !== 'undefined' && typeof window._formatEvolveCostDetail === 'function') {
    return '進化コスト：' + esc(window._formatEvolveCostDetail(card));
  }
  return '進化コスト：' + (cond ? esc(cond) + 'から' : '') + card.evolveCost + 'コスト';
}

// リンクコスト行: "リンクコスト：[リンク条件を持つデジモンに]N（リンク時DP+M）"（リンク不可なら null）
export function formatLinkCost(card) {
  if (!card || card.linkCost == null) return null;
  const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c]));
  const cond = (card.linkCond || '').trim();
  let text = 'リンクコスト：' + (cond ? esc(cond) + 'を持つデジモンに' : '') + card.linkCost;
  if (card.linkDp) text += '（リンク時DP+' + card.linkDp + '）';
  return text;
}

// カード詳細: 進化元のタブを閉じて、本体の詳細（隠していた項目）を出す
function _bcdRestoreMain(bcd) {
  delete bcd.dataset.sub;
  const box = bcd.firstElementChild;
  if (!box) return;
  Array.from(box.children).forEach((el) => {
    if (el.id === 'bcd-evo-view') { el.style.display = 'none'; return; }
    if (el.dataset.bcdHidden) { el.style.display = el.dataset.bcdPrevDisplay || ''; delete el.dataset.bcdHidden; delete el.dataset.bcdPrevDisplay; }
  });
}

// ===== カード詳細画面 =====
export function showBCD(idxOrCard, source) {
  // 対象選択中はカード詳細を開かない（タップ干渉防止）
  if (isTargetSelecting()) return;
  let card;
  // null は typeof が 'object' になるので除く（育成エリアは showBCD(null, 'plIkusei') で呼ばれる）
  if (idxOrCard && typeof idxOrCard === 'object') card = idxOrCard;
  else if (source === 'hand') card = bs.player.hand[idxOrCard];
  else if (source === 'mulliganHand') card = bs.player.hand[idxOrCard];
  else if (source === 'plBattle') card = bs.player.battleArea[idxOrCard];
  else if (source === 'aiBattle') card = bs.ai.battleArea[idxOrCard];
  else if (source === 'plIkusei') card = bs.player.ikusei;
  else if (source === 'aiIkusei') card = bs.ai.ikusei;
  else card = idxOrCard;
  if (!card) return;

  const bcd = document.getElementById('b-card-detail');
  if (!bcd) return;
  // カーソルを当てたままの盤面の描き直しなどで同じカードをもう一度開くとき、進化元のタブを開いている・下まで読んでいる途中なら、
  // 上に戻さずそのままにする
  const _bcdKey = [source || '', card.cardNo || '', card.name || ''].join('|');
  if (window._bcdFromHover && bcd.dataset.panel === '1' && bcd.style.display !== 'none' && bcd.dataset.key === _bcdKey
      && (bcd.dataset.sub === '1' || bcd.scrollTop > 0)) return;
  bcd.dataset.key = _bcdKey;
  _bcdRestoreMain(bcd); // 前回、進化元のタブを開いたまま閉じていたら、隠していた本体の項目を戻しておく
  // 相手のデッキオープンの観戦画面（z-index 65000）の上に出す（相手が手札に加えたカードの詳細を開いたとき、後ろに隠れていた）
  bcd.style.zIndex = source === 'remoteReveal' ? '67000' : '50000';
  // 右上パネル（画像なし・効果だけ）で出す。チュートリアル中は従来の全画面
  const _bcdPanelMode = !(window._tutorialRunner && window._tutorialRunner.active);
  // 12/13: 詳細（パネル）はドロー・進化などの演出より手前に出す（相手のターンで演出のたびに隠れて消えたように見えた）。
  // 閉じるのは詳細の外を押したときだけ
  if (_bcdPanelMode) bcd.style.zIndex = '68000';
  window._bcdOpenedAt = Date.now();

  document.getElementById('bcd-img').src = cardImg(card);
  // パラレル（〇〇_P1）の「_P1」は見分け用なので、見せるカードNoは通常のカードと同じにする
  document.getElementById('bcd-name').innerText = card.name + ' (' + String(card.cardNo || '').replace(/_P\d+$/, '') + ')';
  const statsEl = document.getElementById('bcd-stats');
  statsEl.innerText = formatCardStats(card);
  // 特徴行（特徴指定の進化・効果の対象確認でよく参照するため）
  let featureEl = document.getElementById('bcd-feature');
  if (!featureEl) {
    featureEl = document.createElement('div');
    featureEl.id = 'bcd-feature';
    featureEl.style.cssText = 'font-size:12px; color:#ffcc66; margin-top:-4px; margin-bottom:10px;';
    statsEl.parentNode.insertBefore(featureEl, statsEl.nextSibling);
  }
  const featureText = formatFeature(card);
  featureEl.innerText = featureText || '';
  featureEl.style.display = featureText ? 'block' : 'none';
  // 進化コスト行は別要素に分離（チュートリアルでスポットライト指定可能にするため）
  let evoCostEl = document.getElementById('bcd-evo-cost');
  if (!evoCostEl) {
    evoCostEl = document.createElement('div');
    evoCostEl.id = 'bcd-evo-cost';
    evoCostEl.style.cssText = 'font-size:12px; color:#00ff88; margin-top:-4px; margin-bottom:10px;';
    featureEl.parentNode.insertBefore(evoCostEl, featureEl.nextSibling);
  }
  const evoCostText = formatEvolveCost(card);
  if (evoCostText) {
    evoCostEl.innerText = evoCostText;
    evoCostEl.style.display = 'block';
  } else {
    evoCostEl.style.display = 'none';
  }

  // 付与中の効果（DP / Sアタック / キーワード / 行動制限など、効果で付与されたもの）
  // レスト状態で盤面バッジが見えないときでも詳細画面で確認できるようにする
  let grantEl = document.getElementById('bcd-grants');
  if (!grantEl) {
    grantEl = document.createElement('div');
    grantEl.id = 'bcd-grants';
    grantEl.style.cssText = 'margin:6px 0;display:flex;flex-wrap:wrap;gap:4px;align-items:center;';
    evoCostEl.parentNode.insertBefore(grantEl, evoCostEl.nextSibling);
  }
  const grantItems = _buildGrantBadges(card);
  if (grantItems.length > 0) {
    grantEl.innerHTML = '<div style="width:100%;color:#ffd24a;font-size:10px;font-weight:bold;margin-bottom:2px;">✨ 付与中の効果</div>'
      + grantItems.map((it) =>
          `<span style="background:${it.color};color:#fff;font-size:10px;font-weight:bold;padding:2px 6px;border-radius:3px;border:1px solid rgba(255,255,255,0.6);white-space:nowrap;">${it.label}</span>`
        ).join('');
    grantEl.style.display = 'flex';
  } else {
    grantEl.style.display = 'none';
  }

  // 【ターンに1回】等の効果をこのターン使っていたら、効果テキストの【ターンに1回】の横に ✅ を付ける（自分の場のカードのみ。
  // 相手のカードの使用状況は相手の端末にある）
  const _onMyFieldLm = !!(bs.player && ((bs.player.battleArea || []).includes(card) || (bs.player.tamerArea || []).includes(card)));
  const _limitUsed = (src) => {
    if (!_onMyFieldLm || typeof window._getLimitUsage !== 'function') return false;
    const u = src ? window._getLimitUsage(card, src) : window._getLimitUsage(card);
    return !!(u && u.used > 0);
  };
  const _markLimit = (text, used) => used ? String(text).replace(/【ターンに(\d+)回】/g, '【ターンに$1回】✅') : text;

  // リンクコスト（リンク可能なカードのみ表示。カード一覧の「リンク条件」「リンクDP」を反映）
  let linkCostEl = document.getElementById('bcd-link-cost');
  if (!linkCostEl) {
    linkCostEl = document.createElement('div');
    linkCostEl.id = 'bcd-link-cost';
    linkCostEl.style.cssText = 'font-size:12px; color:#4ad8ff; margin-top:-4px; margin-bottom:10px;';
    grantEl.parentNode.insertBefore(linkCostEl, grantEl.nextSibling);
  }
  const linkCostText = formatLinkCost(card);
  if (linkCostText) {
    linkCostEl.innerText = linkCostText;
    linkCostEl.style.display = 'block';
  } else {
    linkCostEl.style.display = 'none';
  }

  // 「効果」「進化元効果」は見出しを押して開閉する（縦に長くなってスクロールしないように）。開閉の状態は対戦中は覚えておく。
  // 最初は「効果」を開き「進化元効果」を閉じる。効果が無いカードは進化元効果を開く。チュートリアル中は全て開く
  const _hasMainEff = !!(card.effect && card.effect !== 'なし');
  if (!window._bcdOpen) window._bcdOpen = { effect: true, evo: false };
  const _tutOpen = !!(window._tutorialRunner && window._tutorialRunner.active);
  const _secOpen = (key) => _tutOpen || _bcdPanelMode || (key === 'evo' && !_hasMainEff) || !!window._bcdOpen[key];
  const _collapsible = (key, label, color, body) => {
    const open = _secOpen(key);
    return '<div class="bcd-sec-head" data-key="' + key + '" style="display:flex;align-items:center;gap:6px;color:' + color + ';font-size:10px;font-weight:bold;cursor:pointer;user-select:none;' + (open ? 'margin-bottom:4px;' : '') + '">'
      + '<span>' + label + '</span><span class="bcd-sec-caret" style="margin-left:auto;font-size:10px;">' + (open ? '▲ 閉じる' : '▼ 開く') + '</span></div>'
      + '<div class="bcd-sec-body" style="display:' + (open ? 'block' : 'none') + ';">' + body + '</div>';
  };
  // 効果
  const effectEl = document.getElementById('bcd-effect');
  effectEl.innerHTML = _hasMainEff
    ? _collapsible('effect', '効果', 'var(--main-cyan)', _markLimit(card.effect, _limitUsed(null)))
    : '<span style="color:#555;">効果なし</span>';

  // 進化元効果（タイプにより表示ラベルが変わる: デュアル=オプション効果/リンク=リンク効果）
  const evoEl = document.getElementById('bcd-evo-source');
  const evoLabel = evoSourceEffectLabel(card);
  let evoHtml = '';
  if (card.evoSourceEffect && card.evoSourceEffect.trim() && card.evoSourceEffect !== 'なし') {
    evoHtml += _collapsible('evo', evoLabel, '#ffaa00', card.evoSourceEffect);
  }
  // 進化元（テイマーは下のカード）は、効果・進化元効果・セキュリティ効果の下に、上から「名前／進化元効果」で並べる。
  // 名前を押すと、別のタブでそのカードの効果を全部見られる（12/28 ユーザー指定。12/16〜は「進化元カード」ボタンで切り替えていて、
  // カーソルがカードから離れると消えて読めなかった）。表示順: 直前の進化形 (stack[0]) → Lv.2 デジタマ (stack[N-1])
  // 要素の番号: 0 = 一番下 (デジタマ) → N-1 = 直前の進化形（チュートリアルの設定画面で「1枚目=一番下」と指定するため）
  // トラッシュのカードは消滅時に stack がクリアされないため、トラッシュ表示時だけ内訳を出さない
  // チュートリアル中は、進化元の各行をスポットライトで指すことがあるため、従来どおり進化元効果の枠の中に並べる
  const _box = bcd.firstElementChild;
  let _evoView = document.getElementById('bcd-evo-view'); // 進化元1枚の詳細（別のタブ）
  if (!_evoView && _box) {
    _evoView = document.createElement('div');
    _evoView.id = 'bcd-evo-view';
    _evoView.style.cssText = 'display:none;';
    const _closeBtn = document.getElementById('bcd-close-btn');
    _box.insertBefore(_evoView, _closeBtn && _closeBtn.parentNode === _box ? _closeBtn : null);
  }
  let _mainScroll = 0; // タブを開く前に読んでいた位置（戻ったときに同じ所から読めるように）
  // 前回開いたときに進化元のタブのままなら本体の詳細に戻しておく
  const _showMainView = () => {
    _bcdRestoreMain(bcd);
    bcd.scrollTop = _mainScroll;
  };
  const _showEvoView = () => {
    if (!_box || !_evoView) return;
    _mainScroll = bcd.scrollTop;
    Array.from(_box.children).forEach((el) => {
      if (el === _evoView || el.id === 'bcd-close-btn' || el.id === 'bcd-zoom-btn' || el.id === 'bcd-x-btn' || el.id === 'bcd-drag-handle') return;
      el.dataset.bcdHidden = '1';
      el.dataset.bcdPrevDisplay = el.style.display || '';
      el.style.display = 'none';
    });
    _evoView.style.display = 'block';
    bcd.dataset.sub = '1';
    bcd.scrollTop = 0;
  };
  if (_evoView) _evoView.innerHTML = '';
  const _esc = (t) => String(t == null ? '' : t).replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c]));
  const _tutOn = typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active;
  // 裏向きで重ねられているカードは、持ち主（自分）の画面でだけ中身を見られる。相手のカードなら伏せる
  const _ownCard = source === 'plBattle' || source === 'plIkusei'
    || ((source !== 'aiBattle' && source !== 'aiIkusei') && !!(bs.player && ((bs.player.battleArea || []).includes(card) || (bs.player.tamerArea || []).includes(card) || bs.player.ikusei === card)));
  // テイマーの下のカード（デジクロス等で表向きに置いたカード）は、進化元効果だけでなくカード全体の効果を見せる（12/16 P-096 台帳）
  const _tamerHost = card.type === 'テイマー';
  const _hasTxt = (t) => !!(t && String(t).trim() && t !== 'なし');
  const _fullStackTxt = (sc) => {
    const parts = [];
    if (_hasTxt(sc.effect)) parts.push('<div style="color:#ddd;">' + _markLimit(sc.effect, _limitUsed(sc)) + '</div>');
    if (_hasTxt(sc.evoSourceEffect)) parts.push('<div style="color:#ffaa00;font-size:9px;margin-top:3px;">進化元効果</div><div style="color:#ddd;">' + _markLimit(sc.evoSourceEffect, _limitUsed(sc)) + '</div>');
    if (_hasTxt(sc.securityEffect)) parts.push('<div style="color:#ffaa00;font-size:9px;margin-top:3px;">セキュリティ効果</div><div style="color:#ddd;">' + _markLimit(sc.securityEffect, _limitUsed(sc)) + '</div>');
    return parts.length ? parts.join('') : '<div style="color:#555;">効果なし</div>';
  };
  const _under = (source !== 'trash' && Array.isArray(card.stack)) ? card.stack.filter(Boolean) : [];
  if (_under.length > 0 && _tutOn) {
    let stackHtml = '<div id="bcd-evo-source-stack">';
    _under.forEach((s, i) => {
      const idForDom = _under.length - 1 - i; // 一番下=0, 直前=N-1
      if (s._faceDown && !_ownCard) {
        stackHtml += '<div id="bcd-evo-source-stack-' + idForDom + '" style="margin-top:6px;border-top:1px solid #222;padding-top:4px;color:#888;font-size:10px;">裏向きのカード</div>';
        return;
      }
      const hasEvo = _hasTxt(s.evoSourceEffect);
      const sLabel = _tamerHost ? 'テイマーの下' : evoSourceEffectLabel(s);
      stackHtml += '<div id="bcd-evo-source-stack-' + idForDom + '" style="margin-top:6px;border-top:1px solid #222;padding-top:4px;">'
        + '<div style="color:#ffaa00;font-size:9px;margin-bottom:2px;">' + sLabel + ': ' + s.name + (s.level ? ' (Lv.' + s.level + ')' : '') + (s._faceDown ? '（裏向き）' : '') + '</div>'
        + (_tamerHost ? '<div style="font-size:10px;">' + _fullStackTxt(s) + '</div></div>'
          : '<div style="font-size:10px;color:' + (hasEvo ? '#ddd' : '#555') + ';">' + (hasEvo ? _markLimit(s.evoSourceEffect, _limitUsed(s)) : 'なし') + '</div></div>');
    });
    stackHtml += '</div>';
    evoHtml += stackHtml;
  }
  // 進化元（下のカード）・リンクカードの一覧（セキュリティ効果の下に出す。右上パネルのとき）
  const _linked = (source !== 'trash' && Array.isArray(card.linkedCards)) ? card.linkedCards.filter(Boolean) : [];
  const _subCards = []; // 名前を押したら開くカード { c, kind }
  const _hasLv = (c) => c.level != null && !['', '?', 'なし', '-', '—', 'ー'].includes(String(c.level).trim());
  const _subRow = (c, i, kind, body, id) => {
    const k = _subCards.push({ c, kind }) - 1;
    const label = c._faceDown ? '裏向きのカード<span style="color:#888;font-size:10px;font-weight:normal;">（押すと自分だけ確認できます）</span>'
      : _esc(c.name) + (_hasLv(c) ? '（Lv.' + _esc(c.level) + '）' : '');
    return '<div' + (id ? ' id="' + id + '"' : '') + ' style="border-top:1px solid #2a2a2a;padding:5px 0 6px;">'
      + '<button type="button" class="bcd-sub-open" data-k="' + k + '" style="display:flex;width:100%;align-items:center;gap:6px;background:none;border:none;padding:2px 0;margin:0;color:#00fbff;font-size:12px;font-weight:bold;text-align:left;cursor:pointer;font-family:inherit;">'
      + '<span style="min-width:0;">' + (i + 1) + '. <span style="text-decoration:underline;text-underline-offset:2px;">' + label + '</span></span>'
      + '<span style="margin-left:auto;flex:none;color:#00fbff;font-size:10px;border:1px solid #00fbff66;border-radius:999px;padding:0 7px;">詳細 ›</span></button>'
      + (c._faceDown ? '' : body) + '</div>';
  };
  const _smallTxt = (label, text) => '<div style="color:#ffaa00;font-size:9px;margin-top:2px;">' + label + '</div><div style="color:#ddd;font-size:11px;line-height:1.6;white-space:pre-line;">' + text + '</div>';
  const _noTxt = (t) => '<div style="color:#666;font-size:10px;">' + t + '</div>';
  const _subHead = (t, note) => '<div style="color:#ffaa00;font-size:11px;font-weight:bold;margin:2px 0 4px;">' + t + '<span style="color:#888;font-size:10px;font-weight:normal;">　' + note + '</span></div>';
  let _underHtml = '';
  if (_under.length > 0 && !_tutOn) {
    _underHtml += _subHead('🃏 ' + (_tamerHost ? '下のカード' : '進化元') + '（' + _under.length + '枚）', '上から順')
      + '<div id="bcd-evo-source-stack">' + _under.map((c, i) => {
        const id = 'bcd-evo-source-stack-' + (_under.length - 1 - i);
        // 裏向きのカードは、持ち主（自分）だけが中身を確認できる
        if (c._faceDown && !_ownCard) return '<div id="' + id + '" style="border-top:1px solid #2a2a2a;padding:6px 0;color:#888;font-size:12px;">' + (i + 1) + '. 裏向きのカード</div>';
        // テイマーの下のカードは進化元ではないので、進化元効果は出さない（名前を押すとカード全体の効果。12/16 P-096 台帳）
        const body = _tamerHost ? '' : _hasTxt(c.evoSourceEffect) ? _smallTxt(evoSourceEffectLabel(c), _markLimit(c.evoSourceEffect, _limitUsed(c))) : _noTxt(evoSourceEffectLabel(c) + 'なし');
        return _subRow(c, i, _tamerHost ? '下のカード' : '進化元', body, id);
      }).join('') + '</div>';
  }
  if (_linked.length > 0) {
    _underHtml += (_underHtml ? '<div style="height:8px;"></div>' : '') + _subHead('🔗 リンクカード（' + _linked.length + '枚）', '')
      + '<div id="bcd-linked-list">' + _linked.map((c, i) => _subRow(c, i, 'リンクカード',
        (parseInt(c.linkDp, 10) > 0 ? '<div style="color:#00ff88;font-size:10px;">リンクDP +' + _esc(c.linkDp) + '</div>' : '')
        + (_hasTxt(c.evoSourceEffect) ? _smallTxt('リンク効果', _markLimit(c.evoSourceEffect, _limitUsed(c))) : _noTxt('リンク効果なし')), '')).join('') + '</div>';
  }
  if (!evoHtml) evoHtml = '<div style="color:#555;font-size:10px;">' + evoLabel + 'なし</div>';
  evoEl.innerHTML = evoHtml;
  evoEl.style.display = 'block';
  // 見出しを押して開閉（状態を覚える）
  [effectEl, evoEl].forEach((el) => el.querySelectorAll('.bcd-sec-head').forEach((head) => {
    head.onclick = (e) => {
      e.stopPropagation();
      const body = head.nextElementSibling;
      if (!body) return;
      const open = body.style.display === 'none';
      body.style.display = open ? 'block' : 'none';
      head.style.marginBottom = open ? '4px' : '0';
      const caret = head.querySelector('.bcd-sec-caret');
      if (caret) caret.textContent = open ? '▲ 閉じる' : '▼ 開く';
      window._bcdOpen[head.getAttribute('data-key')] = open;
    };
  }));
  // 進化元（リンクカード・テイマーの下のカード）1枚の詳細を、別のタブで開く
  const _openSubTab = ({ c, kind }) => {
    if (!_evoView) return;
    const _tab = (id, text, on) => '<button type="button"' + (id ? ' id="' + id + '"' : '') + ' style="min-width:0;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:5px 9px;font-size:11px;font-weight:bold;font-family:inherit;border-radius:7px 7px 0 0;'
      + (on ? 'background:#00fbff;color:#001218;border:1px solid #00fbff;' : 'background:#0a1a20;color:#00fbff;border:1px solid #00fbff66;border-bottom:none;cursor:pointer;') + '">' + text + '</button>';
    const _line = (t, color) => t ? '<div style="font-size:12px;color:' + color + ';margin-bottom:4px;">' + t + '</div>' : '';
    const _blk = (label, color, text) => _hasTxt(text) ? '<div style="background:#111;border:1px solid #333;border-radius:6px;padding:8px;margin-top:8px;"><div style="color:' + color + ';font-size:10px;font-weight:bold;margin-bottom:4px;">' + label + '</div>'
      + '<div style="color:#ddd;font-size:11px;line-height:1.7;white-space:pre-line;">' + _markLimit(text, _limitUsed(c)) + '</div></div>' : '';
    const _blks = _blk('効果', 'var(--main-cyan)', c.effect) + _blk(evoSourceEffectLabel(c), '#ffaa00', c.evoSourceEffect) + _blk('🛡 セキュリティ効果', '#ff6644', c.securityEffect);
    _evoView.innerHTML = '<div style="display:flex;gap:4px;border-bottom:2px solid #00fbff;margin-bottom:8px;">' + _tab('bcd-evo-back', '‹ ' + _esc(card.name), false) + _tab('', _esc(c.name), true) + '</div>'
      + '<div style="color:#888;font-size:10px;">「' + _esc(card.name) + '」の' + kind + (c._faceDown ? '（裏向き・自分だけ確認できます）' : '') + '</div>'
      + '<div style="color:#fff;font-weight:bold;font-size:14px;margin:2px 0 6px;">' + _esc(c.name) + (c.cardNo ? ' (' + _esc(String(c.cardNo).replace(/_P\d+$/, '')) + ')' : '') + '</div>'
      + _line(_esc(formatCardStats(c)), 'var(--main-cyan)') + _line(_esc(formatFeature(c) || ''), '#ffcc66') + _line(formatEvolveCost(c) || '', '#00ff88')
      + (_blks || '<div style="color:#666;font-size:11px;margin-top:8px;">効果なし</div>');
    const _back = document.getElementById('bcd-evo-back');
    if (_back) _back.onclick = (e) => { e.stopPropagation(); _showMainView(); };
    _showEvoView();
  };
  // セキュリティ効果
  let secEl = document.getElementById('bcd-security-effect');
  if (!secEl) {
    secEl = document.createElement('div');
    secEl.id = 'bcd-security-effect';
    secEl.style.cssText = 'margin-top:8px;';
    evoEl.parentNode.insertBefore(secEl, evoEl.nextSibling);
  }
  if (card.securityEffect && card.securityEffect.trim() && card.securityEffect !== 'なし') {
    secEl.innerHTML = '<div style="color:#ff6644;font-size:10px;margin-bottom:4px;font-weight:bold;">🛡 セキュリティ効果</div><div style="font-size:11px;color:#ddd;line-height:1.6;">' + card.securityEffect + '</div>';
  } else {
    secEl.innerHTML = '';
  }
  // 進化元・リンクカードの一覧（セキュリティ効果の下）
  let underEl = document.getElementById('bcd-under');
  if (!underEl) {
    underEl = document.createElement('div');
    underEl.id = 'bcd-under';
    underEl.style.cssText = 'margin-top:10px;text-align:left;background:#0a0a0a;padding:8px 10px;border-radius:6px;border:1px solid #443300;';
    secEl.parentNode.insertBefore(underEl, secEl.nextSibling);
  }
  underEl.innerHTML = _underHtml;
  underEl.style.display = _underHtml ? 'block' : 'none';
  underEl.querySelectorAll('.bcd-sub-open').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); _openSubTab(_subCards[+b.getAttribute('data-k')]); }; });

  document.body.appendChild(bcd);
  _applyBCDLayout(bcd, _bcdPanelMode);
  bcd.style.display = 'flex';
  // 縦に長い内容でも上から見られるように、開くたびに一番上へ
  bcd.scrollTop = 0;

  // チュートリアル: カード詳細を開いた
  if (typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active) {
    // 進行条件用イベント（action ステップで card_detail_opened を待っているとき）
    try { window._tutorialRunner.notifyEvent('card_detail_opened', {}); } catch (e) {}
    // 割り込みトリガー（on_card_detail_open ブロックを発火）
    try { window._tutorialRunner.checkInterrupt('on_card_detail_open'); } catch (e) {}
  }
}

// ===== カード詳細の「右上パネル」表示（12/13 ユーザー指定） =====
// 画像なしで効果だけを画面右上に出す。PC（マウス）はカードにカーソルを合わせると出る。スマホはカードをタップすると出る。
// どちらも、カーソルを外しても出たままで、詳細以外の場所を押すか ✕ で閉じる（盤面の操作はそのまま効く。12/28 ユーザー指定。
// 以前の PC は外すと消えていて、詳細までカーソルを動かす間に消えて進化元を見られなかった）。
// チュートリアル中は従来の全画面の詳細（スポットライト・「閉じる」待ちがこの形に依存している）
let _bcdModalCss = null;     // 全画面表示のときの style（チュートリアル用に戻す）
let _bcdModalBoxCss = null;
function _bcdBig() { try { return localStorage.getItem('bcdBig') === '1'; } catch (_) { return false; } }
function _bcdIsHoverDevice() {
  try { return !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches); } catch (_) { return false; }
}
function _applyBCDLayout(bcd, panel) {
  const box = bcd.firstElementChild;
  if (_bcdModalCss === null) { _bcdModalCss = bcd.style.cssText; _bcdModalBoxCss = box ? box.style.cssText : ''; }
  const img = document.getElementById('bcd-img');
  const closeBtn = document.getElementById('bcd-close-btn');
  const nameEl = document.getElementById('bcd-name');
  if (nameEl) nameEl.style.paddingRight = panel ? '78px' : ''; // 右上の 🔍 ボタンに名前が隠れないように
  const z = bcd.style.zIndex || '50000';
  if (!panel) {
    bcd.style.cssText = _bcdModalCss;
    bcd.style.zIndex = z;
    bcd.style.display = 'none';
    if (box) box.style.cssText = _bcdModalBoxCss;
    if (img) img.style.display = '';
    if (closeBtn) closeBtn.style.display = '';
    bcd.dataset.panel = '';
    const zb = document.getElementById('bcd-zoom-btn'); if (zb) zb.style.display = 'none';
    const xb = document.getElementById('bcd-x-btn'); if (xb) xb.style.display = 'none';
    const dh = document.getElementById('bcd-drag-handle'); if (dh) dh.style.display = 'none';
    return;
  }
  // 12/13: ふだんは小さめ（文字も小さく）。右上の 🔍 で大きくできる（選んだ大きさは覚えておく）
  const big = _bcdBig();
  bcd.style.cssText = 'display:none; position:fixed; top:8px; right:8px; left:auto; bottom:auto; z-index:' + z + ';'
    + ' width:min(' + (big ? 380 : 250) + 'px, calc(100vw - 16px)); max-height:calc(100vh - 16px); overflow-y:auto; -webkit-overflow-scrolling:touch;'
    + ' background:transparent; padding:0; align-items:flex-start; justify-content:flex-end;';
  if (box) box.style.cssText = 'background:rgba(10,10,10,0.96); border:1px solid var(--main-cyan); border-radius:10px; padding:' + (big ? 12 : 8) + 'px;'
    + ' width:100%; box-sizing:border-box; text-align:left; box-shadow:0 0 18px rgba(0,251,255,0.35); position:relative; zoom:' + (big ? 1.12 : 0.82) + ';';
  if (box) {
    let zb = document.getElementById('bcd-zoom-btn');
    if (!zb) {
      zb = document.createElement('button');
      zb.id = 'bcd-zoom-btn'; zb.type = 'button';
      zb.style.cssText = 'position:absolute; top:4px; right:36px; z-index:2; padding:2px 8px; border-radius:999px; border:1px solid #00fbff88; background:#001a22; color:#00fbff; font-size:11px; font-weight:bold; cursor:pointer;';
      zb.onclick = (e) => { e.stopPropagation(); try { localStorage.setItem('bcdBig', _bcdBig() ? '0' : '1'); } catch (_) {} _applyBCDLayout(bcd, true); bcd.style.display = 'flex'; };
      box.insertBefore(zb, box.firstChild);
    }
    zb.textContent = big ? '🔍－ 小さく' : '🔍＋ 大きく';
    zb.style.display = '';
    let xb = document.getElementById('bcd-x-btn');
    if (!xb) {
      xb = document.createElement('button');
      xb.id = 'bcd-x-btn'; xb.type = 'button'; xb.textContent = '✕'; xb.title = '閉じる';
      xb.style.cssText = 'position:absolute; top:4px; right:4px; z-index:2; padding:2px 8px; border-radius:999px; border:1px solid #ff888888; background:#220a0a; color:#ff8888; font-size:11px; font-weight:bold; cursor:pointer;';
      xb.onclick = (e) => { e.stopPropagation(); closeBCD(); };
      box.insertBefore(xb, zb);
    }
    xb.style.display = '';
    _ensureBCDDragHandle(bcd, box);
  }
  _applyBCDSavedPos(bcd);
  if (img) img.style.display = 'none';
  if (closeBtn) closeBtn.style.display = 'none';
  bcd.dataset.panel = '1';
}
// 12/16: カード詳細パネルは上の「✥ ここをつかんで移動」をドラッグして好きな場所へ動かせる（トラッシュの一覧等のカードに
// 重なって選べなかった）。動かした位置は覚えておき（localStorage bcdPos）、↺ で右上に戻す
function _bcdLoadPos() {
  try { const p = JSON.parse(localStorage.getItem('bcdPos') || 'null'); return (p && isFinite(p.left) && isFinite(p.top)) ? p : null; } catch (_) { return null; }
}
function _bcdClampPos(bcd, left, top) {
  const w = bcd.offsetWidth || 250;
  const maxL = Math.max(0, window.innerWidth - Math.min(w, window.innerWidth));
  const maxT = Math.max(0, window.innerHeight - 40);
  return { left: Math.min(Math.max(0, left), maxL), top: Math.min(Math.max(0, top), maxT) };
}
function _applyBCDSavedPos(bcd) {
  const p = _bcdLoadPos();
  if (!p) return;
  const c = _bcdClampPos(bcd, p.left, p.top);
  bcd.style.left = c.left + 'px'; bcd.style.top = c.top + 'px'; bcd.style.right = 'auto';
  bcd.style.maxHeight = 'calc(100vh - ' + (c.top + 8) + 'px)';
}
function _ensureBCDDragHandle(bcd, box) {
  let dh = document.getElementById('bcd-drag-handle');
  if (!dh) {
    dh = document.createElement('div');
    dh.id = 'bcd-drag-handle';
    dh.style.cssText = 'display:flex; align-items:center; gap:6px; margin:-2px 0 6px; padding:3px 6px; border-radius:6px; background:#00fbff1a; border:1px dashed #00fbff66;'
      + ' color:#9ff; font-size:11px; font-weight:bold; cursor:move; touch-action:none; user-select:none; -webkit-user-select:none; width:max-content; max-width:calc(100% - 122px);';
    const lbl = document.createElement('span');
    lbl.textContent = '✥ つかんで移動';
    const rs = document.createElement('button');
    rs.type = 'button'; rs.textContent = '↺'; rs.title = '右上に戻す';
    rs.style.cssText = 'padding:0 6px; border-radius:999px; border:1px solid #00fbff88; background:#001a22; color:#00fbff; font-size:11px; cursor:pointer;';
    rs.onpointerdown = (e) => e.stopPropagation();
    rs.onclick = (e) => {
      e.stopPropagation();
      try { localStorage.removeItem('bcdPos'); } catch (_) {}
      bcd.style.left = 'auto'; bcd.style.right = '8px'; bcd.style.top = '8px'; bcd.style.maxHeight = 'calc(100vh - 16px)';
    };
    dh.appendChild(lbl); dh.appendChild(rs);
    let drag = null;
    dh.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      const r = bcd.getBoundingClientRect();
      drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
      window._bcdDragging = true;
      try { dh.setPointerCapture(e.pointerId); } catch (_) {}
    });
    dh.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const c = _bcdClampPos(bcd, e.clientX - drag.dx, e.clientY - drag.dy);
      bcd.style.left = c.left + 'px'; bcd.style.top = c.top + 'px'; bcd.style.right = 'auto';
      bcd.style.maxHeight = 'calc(100vh - ' + (c.top + 8) + 'px)';
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      setTimeout(() => { window._bcdDragging = false; }, 0);
      const r = bcd.getBoundingClientRect();
      try { localStorage.setItem('bcdPos', JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) })); } catch (_) {}
    };
    dh.addEventListener('pointerup', end);
    dh.addEventListener('pointercancel', end);
    const zb = document.getElementById('bcd-zoom-btn');
    box.insertBefore(dh, zb ? zb.nextSibling : box.firstChild);
  }
  dh.style.display = 'flex';
}
// PC のカーソルの動き（止まったか・ボタンを押しているか）
const _bcdMouse = { x: 0, y: 0, at: 0, buttons: 0, clickAt: 0 };
if (typeof document !== 'undefined') {
  document.addEventListener('mousemove', (e) => { _bcdMouse.x = e.clientX; _bcdMouse.y = e.clientY; _bcdMouse.at = Date.now(); _bcdMouse.buttons = e.buttons; }, { capture: true, passive: true });
  document.addEventListener('mousedown', () => { _bcdMouse.buttons = 1; _bcdMouse.clickAt = Date.now(); _bcdHoverCancel(); }, { capture: true, passive: true });
  document.addEventListener('mouseup', () => { _bcdMouse.buttons = 0; _bcdMouse.clickAt = Date.now(); }, { capture: true, passive: true });
}
const _bcdPanelShown = () => { const b = document.getElementById('b-card-detail'); return !!(b && b.dataset.panel === '1' && b.style.display !== 'none'); };
let _bcdHover = null; // いまカーソルが乗っているカード（開くのを待っている間）
function _bcdHoverCancel() { if (_bcdHover && _bcdHover.timer) clearTimeout(_bcdHover.timer); _bcdHover = null; }
// カーソルが乗ったカードの詳細を開く。
// ・詳細が出ていなければすぐ開く
// ・別のカードの詳細が出ている間は、カーソルが止まってから切り替える（詳細まで動かす途中で通っただけのカードに変わらないように）
// ・カーソルを動かしていないのに乗った扱いになった（盤面の描き直し・押した直後）ときは、動かすまで開かない
function _bcdHoverBegin(open, el) {
  _bcdHoverCancel();
  const h = _bcdHover = { t0: Date.now(), x: _bcdMouse.x, y: _bcdMouse.y, timer: null };
  const run = () => {
    _bcdHoverCancel();
    window._bcdFromHover = true;
    try { open(); } catch (e) { console.error('[bcd hover]', e); } finally { window._bcdFromHover = false; }
  };
  const still = h.t0 - _bcdMouse.at > 300 || h.t0 - _bcdMouse.clickAt < 600;
  if (!still && !_bcdMouse.buttons && !_bcdPanelShown()) { run(); return; }
  const poll = () => {
    if (_bcdHover !== h) return;
    h.timer = null;
    if (el && (!el.isConnected || !el.matches(':hover'))) { _bcdHover = null; return; }
    const waiting = _bcdMouse.buttons || (still && _bcdMouse.at <= h.t0);
    if (!waiting && Math.hypot(_bcdMouse.x - h.x, _bcdMouse.y - h.y) <= 8) { run(); return; }
    h.x = _bcdMouse.x; h.y = _bcdMouse.y;
    h.timer = setTimeout(poll, 90);
  };
  h.timer = setTimeout(poll, 90);
}
// PC: カードにカーソルを合わせたら open() で詳細を出す（スマホでは何もしない。タップは各カードの onclick）。
// 再描画で同じ要素に何度も付けても重ならないよう onmouseenter/onmouseleave に入れる
export function bindBCDHover(el, open) {
  if (!el || !_bcdIsHoverDevice()) return;
  el.onmouseenter = () => {
    if (window._tutorialRunner && window._tutorialRunner.active) return;
    _bcdHoverBegin(open, el);
  };
  el.onmouseleave = () => _bcdHoverCancel();
}
// ===== TURN の下の ⚙ 設定（投了・ゲートを出る・サウンド）。12/13 ユーザー指定 =====
// 「ゲートを出る」の行（サウンドボタンも js/audio.js がこの行に入れる）を設定メニューへ移す。
// チュートリアル中は「ゲートを出る」を指して押させる場面があるので、元の位置（盤面の下）に戻す
function _placeBattleTools() {
  const row = document.getElementById('exit-gate-row');
  const menu = document.getElementById('battle-settings-menu');
  if (!row || !menu) return;
  const tut = !!(window._tutorialRunner && window._tutorialRunner.active);
  if (!tut && row.parentElement !== menu) {
    if (!row._origParent) { row._origParent = row.parentElement; row._origNext = row.nextSibling; }
    menu.appendChild(row);
  } else if (tut && row.parentElement === menu && row._origParent) {
    row._origParent.insertBefore(row, row._origNext && row._origNext.parentNode === row._origParent ? row._origNext : null);
    menu.classList.remove('open');
  }
  const endBtn = document.querySelector('#battle-screen .a-btn-end');
  if (endBtn) { const want = tut ? '⏭ ターン終了' : 'TURN END'; if (endBtn.textContent !== want) endBtn.textContent = want; }
  // PC（マウス）の手札は右下に縮める（チュートリアル中は従来の形）
  { const sc = document.getElementById('battle-screen'); if (sc) { sc.classList.toggle('pc-hand', !tut && _isPcHand()); _placePcMiniHand(sc); } }
  // 設定メニューの一番下に版（スマホで新しい版が読み込まれているかの確認用）
  { const m = document.getElementById('battle-settings-menu'); if (m && !document.getElementById('_bver')) { const v = document.createElement('div'); v.id = '_bver'; v.style.cssText = 'font-size:9px;color:#667;text-align:right;padding:4px 6px 0;'; v.textContent = 'ver 12/26-4'; m.appendChild(v); } }
  const gear = document.getElementById('turn-settings-btn');
  if (gear) gear.style.display = tut ? 'none' : '';
}
window.toggleBattleSettings = function (ev) {
  if (ev) ev.stopPropagation();
  _placeBattleTools();
  const menu = document.getElementById('battle-settings-menu');
  if (menu) menu.classList.toggle('open');
};
if (typeof document !== 'undefined') {
  // メニューの外を押したら閉じる（メニューの中のボタンを押したときも、その処理の後に閉じる）
  document.addEventListener('click', (e) => {
    const menu = document.getElementById('battle-settings-menu');
    if (!menu || !menu.classList.contains('open')) return;
    if (e.target && e.target.closest && (e.target.closest('#turn-settings-btn') || e.target.closest('#dtcg-audio-panel'))) return;
    if (menu.contains(e.target) && e.target.closest('#dtcg-audio-btn')) return; // サウンドは設定の画面を開くだけ
    menu.classList.remove('open');
  });
}

// ===== 相手のターン中でも盤面のカードをタップして詳細を開けるように（12/13）=====
// 相手（AI）が動いている間は盤面が何度も描き直され、指を置いてから離すまでの間にカードの要素が作り直されると
// ブラウザが click を出さない（相手の育成エリア・バトルエリアの詳細が開かなかった）。
// 押した要素が消えていたら、離した位置にあるカードの click を代わりに呼ぶ
if (typeof document !== 'undefined') {
  let _tapStart = null;
  document.addEventListener('pointerdown', (e) => {
    _tapStart = (e.target && e.target.closest && e.target.closest('#battle-screen')) ? { x: e.clientX, y: e.clientY, t: Date.now(), target: e.target } : null;
  }, true);
  document.addEventListener('pointerup', (e) => {
    const st = _tapStart; _tapStart = null;
    if (!st || !st.target || document.contains(st.target)) return; // 要素が残っていれば通常の click に任せる
    if (Math.abs(e.clientX - st.x) > 10 || Math.abs(e.clientY - st.y) > 10 || Date.now() - st.t > 700) return;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const slot = under && under.closest && under.closest('#ai-battle-row .b-slot, #pl-battle-row .b-slot, #ai-iku-slot, #pl-iku-slot, #ai-tamer-row > *, #pl-tamer-row > *');
    if (slot && typeof slot.onclick === 'function') { try { slot.onclick(new MouseEvent('click')); } catch (_) {} }
  }, true);
}

// ===== デッキオープン・効果の確認など、幕が出ている間も手札のカード詳細を見られるように（12/13）=====
// 幕（.b-ov-light）は手札の上を覆っているので、手札の位置を押したらその下の手札のカードの詳細を開く。
// スマホ横向き（手札は右下に小さく重ねている）は、押すと手札の一覧を幕の手前に出し、そこから選ぶ
function _openOverlayCover(x, y) {
  const els = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
  const top = els[0];
  if (!top) return null;
  const ov = top.closest && top.closest('.b-ov-light');
  return (ov && ov.style.display !== 'none') ? { ov, els } : null;
}
function _showHandPeek() {
  let p = document.getElementById('_hand-peek');
  if (p) { p.remove(); return; }
  const hand = (bs && bs.player && bs.player.hand) || [];
  if (!hand.length) return;
  p = document.createElement('div');
  p.id = '_hand-peek';
  p.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:67500;display:flex;gap:6px;justify-content:center;align-items:flex-end;padding:8px;background:rgba(0,0,0,0.85);border-top:1px solid #00fbff66;overflow-x:auto;';
  hand.forEach((c, i) => {
    const im = document.createElement('img');
    im.src = cardImg(c);
    im.alt = c.name || '';
    im.style.cssText = 'height:min(110px, 30vh);border-radius:5px;border:1px solid #00fbff;cursor:pointer;flex:none;';
    im.onclick = (e) => { e.stopPropagation(); showBCD(c, 'handPeek'); };
    p.appendChild(im);
  });
  document.body.appendChild(p);
}
if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    if (window._tutorialRunner && window._tutorialRunner.active) return;
    const sc = document.getElementById('battle-screen');
    if (!sc || !sc.classList.contains('active')) return;
    const peek = document.getElementById('_hand-peek');
    if (peek && !peek.contains(e.target)) { const b = document.getElementById('b-card-detail'); if (!(b && b.contains(e.target))) peek.remove(); }
    const hw = document.querySelector('#battle-screen .scroll-wrap[data-scroll-target="hand-wrap"]');
    if (!hw) return;
    const r = hw.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    const cov = _openOverlayCover(e.clientX, e.clientY);
    if (!cov) return;
    // 幕の中身（ボタン・カード等）を押したときは幕の操作を優先する。幕の地の部分だけ
    if (cov.els[0] !== cov.ov) return;
    e.stopPropagation(); e.preventDefault();
    if (_isLandscapePhone() || sc.classList.contains('pc-hand')) { _showHandPeek(); return; }
    const hc = cov.els.find(el => el.classList && el.classList.contains('h-card'));
    if (!hc) return;
    const list = Array.from(document.querySelectorAll('#hand-wrap .h-card'));
    const idx = list.indexOf(hc);
    const card = bs.player.hand[idx];
    if (card) showBCD(card, 'handPeek');
  }, true);
}

// ===== PC の手札: カーソルを当てると広げ、外へ出すとしまう（12/13）=====
// 盤面のカード（バトルエリア・テイマー・育成・セキュリティ）
const _BOARD_CARD_SEL = '#pl-battle-row .b-slot, #ai-battle-row .b-slot, #pl-tamer-row > *, #ai-tamer-row > *, #pl-iku-slot, #ai-iku-slot, #pl-sec-area, #ai-sec-area';
function _isPcHand() {
  try { return !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine) and (min-width: 641px) and (min-height: 541px)').matches); } catch (_) { return false; }
}
// PC の小さい手札の置き場所: 自分のトラッシュのすぐ下（右端をトラッシュにそろえる）。盤面からはみ出さないよう、
// 盤面の下端より下には置かない（12/17 ユーザー指定。以前は画面の右下で、盤面の外にはみ出していた）
function _placePcMiniHand(sc) {
  if (!sc || !sc.classList.contains('pc-hand')) return;
  try {
    const cnt = document.getElementById('pl-trash-count');
    const tr = cnt && (cnt.closest('[onclick^="showTrash"]') || cnt.parentElement);
    if (!tr || !tr.offsetParent) { sc.style.removeProperty('--mh-top'); sc.style.removeProperty('--mh-right'); sc.style.removeProperty('--mh-bottom'); return; }
    const r = tr.getBoundingClientRect();
    const scr = sc.getBoundingClientRect();
    const handH = 62;
    let top = r.bottom + 4;
    const maxTop = Math.min(window.innerHeight, scr.bottom) - handH - 4;
    if (top > maxTop) top = Math.max(0, maxTop);
    const right = Math.max(4, window.innerWidth - r.right);
    sc.style.setProperty('--mh-top', Math.round(top) + 'px');
    sc.style.setProperty('--mh-right', Math.round(right) + 'px');
    sc.style.setProperty('--mh-bottom', 'auto');
  } catch (_) {}
}
if (typeof window !== 'undefined') window.addEventListener('resize', () => { const sc = document.getElementById('battle-screen'); if (sc) _placePcMiniHand(sc); });
// PC の手札: 小さい手札をクリックしたら広げ、手札の外をクリックしたら小さく戻す（12/17 ユーザー指定。以前はカーソルを当てると広げていた）。
// 手札をドラッグ中は閉じない。カード詳細（右上）・盤面の外の確認画面や演出を押したときも閉じない
if (typeof document !== 'undefined') {
  const inHand = (t) => !!(t && t.closest && t.closest('#battle-screen .scroll-wrap[data-scroll-target="hand-wrap"]'));
  document.addEventListener('click', (e) => {
    const sc = document.getElementById('battle-screen');
    if (!sc || !sc.classList.contains('pc-hand') || sc.classList.contains('hand-open')) return;
    if (!inHand(e.target)) return;
    // 小さいときのクリックは広げるだけ（カードを選ぶ操作にはしない）
    e.stopPropagation(); e.preventDefault();
    sc.classList.add('hand-open');
    if (typeof window.updateScrollArrows === 'function') { try { window.updateScrollArrows(); } catch (_) {} }
  }, true);
  document.addEventListener('mousedown', (e) => {
    const sc = document.getElementById('battle-screen');
    if (!sc || !sc.classList.contains('pc-hand') || !sc.classList.contains('hand-open')) return;
    if (inHand(e.target) || sc.classList.contains('hand-dragging')) return;
    if (!(e.target && e.target.closest && e.target.closest('#battle-screen'))) return;
    if (e.target.closest('#b-card-detail')) return;
    sc.classList.remove('hand-open');
  }, true);
}

// ===== スマホ横向きの手札（12/13 ユーザー指定）=====
// ふだんは右下に小さく重ねて置き（セキュリティのような重ね方）、押すと盤面の下に大きく広げる。広げた手札の外を押すとしまう
const _landscapeMQ = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(orientation: landscape) and (max-height: 540px) and (pointer: coarse)') : null;
function _isLandscapePhone() { return !!(_landscapeMQ && _landscapeMQ.matches); }
if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    if (!_isLandscapePhone()) return;
    const sc = document.getElementById('battle-screen');
    const hw = e.target && e.target.closest ? e.target.closest('#battle-screen .scroll-wrap[data-scroll-target="hand-wrap"]') : null;
    if (sc && hw && !sc.classList.contains('hand-open')) { e.stopPropagation(); window.toggleLandscapeHand(true); }
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (!_isLandscapePhone()) return;
    const sc = document.getElementById('battle-screen');
    if (!sc || !sc.classList.contains('hand-open')) return;
    const hw = document.getElementById('hand-wrap');
    if (hw && hw.contains(e.target)) return;
    // カード詳細（右上）や効果の確認画面を押したときは閉じない
    if (e.target && e.target.closest && e.target.closest('#b-card-detail, [id^="_target-"], [id^="_hp-"], button')) return;
    // 場に出した後の確認画面・演出など、盤面の外を押したときはしまわない（盤面のほかの場所を押したらしまう。12/13）
    if (!(e.target && e.target.closest && e.target.closest('#battle-screen'))) return;
    // 盤面のカード（詳細を見る）を押したときもしまわない（12/13）
    if (e.target.closest(_BOARD_CARD_SEL)) return;
    window.toggleLandscapeHand(false);
  }, true);
}

// スマホ横向き: 手札を開閉する（css/battle.css。縦向き・PC ではボタンも出ず、手札は常に見える）
window.toggleLandscapeHand = function (force) {
  const el = document.getElementById('battle-screen');
  if (!el) return;
  const open = (typeof force === 'boolean') ? force : !el.classList.contains('hand-open');
  el.classList.toggle('hand-open', open);
  if (open && typeof window.updateScrollArrows === 'function') { try { window.updateScrollArrows(); } catch (_) {} }
};
// 効果で手札から選ぶときは開いておく（横向きでないときは見た目は変わらない）
window._landscapeHandOpen = function (open) { window.toggleLandscapeHand(open !== false); };

// HTML の文字列で作るカード（セキュリティ・トラッシュ）用
window.bindBCDHover = (el, open) => bindBCDHover(el, open);
window._bcdHoverOpen = function (open, el) {
  if (!_bcdIsHoverDevice() || (window._tutorialRunner && window._tutorialRunner.active)) return;
  _bcdHoverBegin(open, el);
};
window._bcdHoverLeave = function () { _bcdHoverCancel(); };
window._bcdHoverTrash = function (side, idx, el) {
  const isPlayer = (side === 'player' || side === 'pl');
  const card = (isPlayer ? bs.player.trash : bs.ai.trash)[idx];
  if (card) window._bcdHoverOpen(() => showBCD(card, 'trash'), el);
};
// 詳細（右上パネル）以外の場所を押したら閉じる（PC・スマホとも）。押した先の操作（カードを選ぶ等）はそのまま効く。
// 別のカードを押したときは、そのカードの onclick でまた開く
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => {
    const bcd = document.getElementById('b-card-detail');
    if (!bcd || bcd.dataset.panel !== '1' || bcd.style.display === 'none') return;
    if (bcd.contains(e.target)) return;
    // 開いた直後（同じタップの続き・二度押し）では閉じない
    if (Date.now() - (window._bcdOpenedAt || 0) < 400) return;
    closeBCD();
  }, true);
}

// 盤面のカードを選ぶ画面が始まるとき等: 出したままの詳細パネルを閉じる（effect-engine.js / battle-combat.js から呼ぶ）
window._bcdAutoClose = function () { if (_bcdPanelShown()) closeBCD(); };

export function closeBCD() {
  const bcd = document.getElementById('b-card-detail');
  if (bcd) { bcd.style.display = 'none'; delete bcd.dataset.sub; }
  _bcdHoverCancel();
  if (typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active) {
    try {
      window._tutorialRunner.notifyEvent('card_detail_closed', {});
      window._tutorialRunner.notifyEvent('modal_closed', { modal: 'card_detail' });
    } catch (e) {}
  }
}

// ===== トラッシュ表示 =====
export function showTrash(side) {
  // 'ai' も 'player' 以外もAI側として扱う
  const isPlayer = (side === 'player' || side === 'pl');
  const trash = isPlayer ? bs.player.trash : bs.ai.trash;
  const title = isPlayer ? '自分のトラッシュ' : '相手のトラッシュ';
  const modal = document.getElementById('trash-modal');
  const titleEl = document.getElementById('trash-modal-title');
  const grid = document.getElementById('trash-modal-grid');
  if (!modal) return;
  window._trashSide = side;
  titleEl.innerText = `🗑 ${title}（${trash.length}枚）`;
  if (trash.length === 0) {
    grid.innerHTML = '<div style="color:#555;text-align:center;padding:20px;">カードがありません</div>';
  } else {
    // ［トラッシュ］【メイン】（ゾンビプルートモン BT26-079）: 自分のメインフェイズ中は、条件を満たして
    // 使えるカードに「効果を使う」ボタンを出す（ユーザー決定事項）
    const canZoneMain = isPlayer && bs.phase === 'main' && bs.isPlayerTurn && !isTargetSelecting();
    grid.innerHTML = trash.map((c, i) => {
      const src = cardImg(c);
      const zoneBtn = (canZoneMain && canUseZoneMainEffect(c, 'player', bs, 'trash'))
        ? `<button class="menu-btn" style="font-size:8px;padding:2px 4px;margin-top:3px;width:100%;" onclick="event.stopPropagation();useTrashZoneEffect(${i})">⚡ 効果を使う</button>`
        : '';
      return `<div id="trash-card-${i}" data-card-no="${c.cardNo || ''}" data-card-name="${c.name || ''}" style="text-align:center;cursor:pointer;padding:3px;border:2px solid transparent;border-radius:6px;transition:all 0.2s;" onclick="selectTrashCard('${side}',${i})" onmouseenter="window._bcdHoverTrash&&_bcdHoverTrash('${side}',${i},this)" onmouseleave="window._bcdHoverLeave&&_bcdHoverLeave()" onmouseover="this.style.transform='translateY(-3px)';this.style.boxShadow='0 4px 12px rgba(0,251,255,0.3)'" onmouseout="this.style.transform='';this.style.boxShadow=''">
        ${src ? `<img src="${src}" style="width:100%;border-radius:4px;">` : `<div style="height:60px;background:#111;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:7px;color:#aaa;">${c.name}</div>`}
        <div style="font-size:7px;color:#888;margin-top:2px;">${c.name}</div>
        ${zoneBtn}
      </div>`;
    }).join('');
  }
  modal.style.display = 'block';
}

// 表向きのセキュリティのカード詳細
window.showFaceUpSecurity = function(side, idx) {
  const sec = (side === 'ai') ? bs.ai.security : bs.player.security;
  const c = sec && sec[idx];
  if (c && (c._faceUp === true || c.faceUp === true) && window.showBCD) window.showBCD(c, 'security');
};

// トラッシュのカードの［トラッシュ］【メイン】効果を使う（確認 → トラッシュ一覧を閉じて発揮）
window.useTrashZoneEffect = function(idx) {
  const card = bs.player.trash[idx];
  if (!card || bs.phase !== 'main' || !bs.isPlayerTurn) return;
  if (!canUseZoneMainEffect(card, 'player', bs, 'trash')) return;
  const modal = document.getElementById('trash-modal');
  if (modal) modal.style.display = 'none';
  _useZoneMainEffect(card, 'trash', 'トラッシュ');
};

// 手札のカードの［手札］【メイン】効果を使う（手札の「⚡ 効果」ボタン）
window.useHandZoneEffect = function(card) {
  if (!card || bs.phase !== 'main' || !bs.isPlayerTurn || isTargetSelecting()) return;
  // 他の効果の処理中・アタック中は使えない
  if (window._isEffectProcessing && window._isEffectProcessing()) return;
  if (window._isAttackInProgress && window._isAttackInProgress()) return;
  if (!canUseZoneMainEffect(card, 'player', bs, 'hand')) return;
  if (window.closeBCD) window.closeBCD();
  _useZoneMainEffect(card, 'hand', '手札');
};

// ゾーン（トラッシュ／手札）にあるカードの【メイン】効果を確認して発揮する
function _useZoneMainEffect(card, zone, zoneLabel) {
  const overlay = document.getElementById('effect-confirm-overlay');
  const run = () => {
    if (!window._activateZoneMainEffect) { renderAll(); return; }
    window._activateZoneMainEffect(card, 'player', zone, () => {
      renderAll();
      // 効果で支払ったコストでメモリーが相手側へ移ったらターン終了
      if (bs.memory < 0) bs._pendingTurnEnd = true;
      if (window._checkPendingTurnEndOnly) window._checkPendingTurnEndOnly();
    });
  };
  // 任意の効果・コスト持ちの効果は効果エンジンが「発動しますか？」を確認するので、ここでは確認しない（確認が2回出る）
  if (!overlay || zoneMainConfirmsInEngine(card, zone)) { run(); return; }
  document.getElementById('effect-confirm-name').innerText = card.name + '（' + zoneLabel + '）';
  window._setConfirmImg(card);
  document.getElementById('effect-confirm-text').innerText = card.effect || '';
  overlay.style.display = 'flex';
  window._effectConfirmCallback = function(yes) {
    overlay.style.display = 'none';
    if (!yes) { renderAll(); return; }
    run();
  };
}

// トラッシュカード選択
window.selectTrashCard = function(side, idx) {
  const isPlayer = (side === 'player' || side === 'pl');
  const trash = isPlayer ? bs.player.trash : bs.ai.trash;
  for (let i = 0; i < trash.length; i++) {
    const el = document.getElementById('trash-card-' + i);
    if (el) el.style.borderColor = (i === idx) ? 'var(--main-cyan)' : 'transparent';
  }
  setTimeout(() => {
    const card = trash[idx];
    if (card && window.showBCD) window.showBCD(card, 'trash');
  }, 200);
};

// キーワードの表示名（盤面のバッジ・カード詳細の「付与中の効果」・キーワード説明）。表に無いもの（天昇 ascension 等）は
// キーワード辞書の表示名から引く（内部コードのまま英語で出ていた）
function _kwDisplayName(code) {
  if (KEYWORD_DISPLAY_NAMES[code]) return KEYWORD_DISPLAY_NAMES[code];
  try { if (typeof window._keywordJpName === 'function') return window._keywordJpName(code) || code; } catch (_) {}
  return code;
}
