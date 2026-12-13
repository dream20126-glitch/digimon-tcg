/**
 * battle.js --- バトル画面エントリポイント
 *
 * 各サブモジュールをimportし、window公開・イベント配線を行う
 * ロジック本体はサブモジュール側に記述
 */

import { getCardImageUrl, loadCardsByNo, loadCardAndKeywordData } from './cards.js';
// Phase 1: 状態管理
import { bs, resetBattleState, drawCards } from './battle-state.js';
import { buildDeckProfile, describeProfile } from './ai-brain.js';
// Phase 2: UI・描画
import { addLog, showConfirm, showScreen } from './battle-ui.js';
import { renderAll, showBCD, closeBCD, showTrash, cardImg, updateMemGauge, setOnlineInfo, setIkuCallbacks, doIkuMove } from './battle-render.js';
// Phase 3: フェーズ進行
import { startFirstTurn, startPhase, onEndTurn, skipBreedPhase, breedActionDone, showYourTurn, showPhaseAnnounce, showSkipAnnounce, doDraw, aiTurn, setPhaseHooks, setOnlineHandlers, setFirstPlayer } from './battle-phase.js';
// Phase 4: 戦闘
import { doPlay, doEvolve, doEvolveIku, canEvolveOnto, startAttack, cancelAttack, resolveAttackTarget, aiAttackPhase, aiMainPhase, battleVictory, battleDefeat, showPlayEffect, showEvolveEffect, showAppGattaiEffect, showOptionEffect, showSecurityCheck, showBattleResult, showDestroyEffect, showDirectAttack, showBlockConfirm, showBlockerSelection, showGameEndOverlay, setCombatHooks, setCombatOnlineHandlers } from './battle-combat.js';
// Phase 5: 演出
import { registerFxRunners } from './effect-engine.js';
import { getFxRunners, fxSAttackPlus, fxHatchEffect, fxRemoteEffect, fxRemoteEffectClose, fxCardMove } from './battle-fx.js';
import { expireBuffs as _expireBuffsEE, applyPermanentEffects as _applyPermanentEE, triggerEffect as _triggerEffectEE } from './effect-engine.js';
// Phase 6: オンライン
import { initOnline, resumeOnline, startOnlineListener, sendCommand, sendStateSync, sendMemoryUpdate, cleanupOnline, isOnlineMode, setOnlineModules, markMulliganDone, waitOppMulliganDone } from './battle-online.js';

// 共通コード
import { makeEffectContext, checkTurnStartEffects, buildOnlineEffectHooks, setupCommonHooks } from './battle-common.js';

// ===== スプシ列名揺れ対応ヘルパー =====
function _f(obj, ...names) {
  for (const n of names) {
    const v = obj[n];
    if (v !== undefined && v !== null && v !== '' && v !== 'なし') return v;
  }
  return undefined;
}

// deckData.list（"名前(カードNo)x枚数,..."）からカードNoの一覧だけを取り出す。
// カードDBを読み込む前でも使える軽量パーサー（バトル開始時に必要なカードだけを
// ピンポイントで読み込むための事前チェックに使う）
function extractCardNos(deckData) {
  if (!deckData || !deckData.list) return [];
  const nos = [];
  deckData.list.split(',').forEach(line => {
    const m = line.match(/(.+)\((.+)\)x(\d+)/);
    if (m) nos.push(m[2]);
  });
  return nos;
}

// 指定カード群のレシピ（本体 + evo_source）から summon_token が参照するカードNoを集める。
// デッキ由来のカードだけを読み込んだ直後に呼び、トークン用カードを追加読み込みするために使う
function collectTokenCardNos(cards) {
  const nos = new Set();
  const scanSteps = (steps) => {
    if (!Array.isArray(steps)) return;
    steps.forEach(s => {
      if (s && s.action === 'summon_token') {
        const tno = s.tokenNo || s.token || s.value;
        if (tno) nos.add(String(tno));
      }
    });
  };
  (cards || []).forEach(card => {
    const rec = card && (card['レシピ'] || card['効果レシピ']);
    if (!rec) return;
    let parsed;
    try { parsed = typeof rec === 'string' ? JSON.parse(rec.replace(/[\x00-\x1F\x7F]/g, '')) : rec; }
    catch (_) { return; }
    if (!parsed || typeof parsed !== 'object') return;
    Object.keys(parsed).forEach(key => {
      if (key === 'evo_source' && parsed.evo_source && typeof parsed.evo_source === 'object') {
        Object.values(parsed.evo_source).forEach(scanSteps);
      } else {
        scanSteps(parsed[key]);
      }
    });
  });
  return Array.from(nos);
}

// ===== デッキパーサー =====
function parseDeck(deckData) {
  if (!deckData || !deckData.list) return [];
  const out = [];
  deckData.list.split(',').forEach(line => {
    const m = line.match(/(.+)\((.+)\)x(\d+)/);
    if (!m) return;
    const cardNo = m[2], count = parseInt(m[3]);
    const obj = allCards.find(c => c["カードNo"] === cardNo) || {};
    const type = obj["タイプ"] || '';
    // タイプ=オプション/デュアルは「使用コスト」列、それ以外(デジモン/テイマー)は
    // 「登場コスト」列を実効コストの元にする（デュアルは登場コストを持たないため）
    const isUseCostType = type === 'オプション' || type === 'デュアル';
    const playCost = isUseCostType ? _f(obj, '使用コスト', '使用\nコスト') : _f(obj, '登場コスト', '登場\nコスト');
    // 進化コスト（色）が無い（＝色/特徴分割前の旧カード）場合は従来通り「進化コスト」列にフォールバック
    const evolveCost = obj["進化コスト（色）"] !== undefined ? obj["進化コスト（色）"] : _f(obj, '進化コスト', '進化\nコスト');
    const evolveCostFeature = obj["進化コスト（特徴）"];
    const evolveCostName = obj["進化コスト（名称）"];
    const linkCost = _f(obj, 'リンクコスト', 'リンク\nコスト');
    const level = _f(obj, 'レベル', 'Lv');
    // 「なし」「-」等の文字列はコストなしとして null に正規化
    const isNoCost = (v) => v === undefined || v === null || v === '' || v === 'なし' || v === '-';
    const hasPlay = !isNoCost(playCost) && !isNaN(parseInt(playCost));
    const hasEvolve = !isNoCost(evolveCost) && !isNaN(parseInt(evolveCost));
    const hasLink = !isNoCost(linkCost) && !isNaN(parseInt(linkCost));
    for (let i = 0; i < count; i++) out.push({
      name: obj["名前"] || m[1], cardNo, level: String(level ?? '?'),
      dp: parseInt(obj["DP"] || 0), baseDp: parseInt(obj["DP"] || 0), dpModifier: 0,
      playCost: hasPlay ? parseInt(playCost) : null,
      // 進化コスト（色）が「なし」でも特徴/名称の進化コストがあれば進化できる（例: BT26-086「特徴「アプモン」Lv.6」のみ）。
      // 代表値は特徴→名称の順で最初の数値（条件ごとのコストは getEvolveCostFor が各列から引く）
      evolveCost: hasEvolve ? parseInt(evolveCost) : ([evolveCostFeature, evolveCostName].map(v => parseInt(v)).find(n => !isNaN(n)) ?? null),
      evolveCostRaw: hasEvolve ? String(evolveCost) : null,
      evolveCostFeatureRaw: (evolveCostFeature !== undefined && evolveCostFeature !== null && evolveCostFeature !== '') ? String(evolveCostFeature) : null,
      evolveCostNameRaw: (evolveCostName !== undefined && evolveCostName !== null && evolveCostName !== '') ? String(evolveCostName) : null,
      linkCost: hasLink ? parseInt(linkCost) : null,
      linkDp: parseInt(obj["リンクDP"] || 0) || 0,
      linkCond: obj["リンク条件"] || '',
      evolveCond: obj["進化条件"] || '',
      useCond: obj["使用条件（オプション）"] || '',
      cost: hasPlay ? parseInt(playCost) : hasEvolve ? parseInt(evolveCost) : 0,
      effect: obj["効果テキスト"] || obj["効果"] || '', evoSourceEffect: obj["進化元テキスト"] || obj["進化元効果"] || '',
      securityEffect: obj["セキュリティテキスト"] || obj["セキュリティ効果"] || '', recipe: obj["レシピ"] || obj["効果レシピ"] || null,
      imageUrl: obj["ImageURL"] || '', imgSrc: getCardImageUrl(obj) || '',
      type, color: obj["色"] || '', feature: obj["特徴"] || '',
      // デュアルカードのオプション側（下段）の色。空ならデジモン側の「色」と同じ
      optionColor: obj["色（下段）"] || '',
      isLink: hasLink,
      stack: [], suspended: false, buffs: [],
      cantBeActive: false, cantAttack: false, cantBlock: false,
      summonedThisTurn: false, _pendingDestroy: false,
    });
  });
  return out;
}

// ===== シャッフル =====
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function strToSeed(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function seededShuffle(arr, seed) {
  const a = [...arr];
  let s = seed;
  function next() { s = (s * 1664525 + 1013904223) & 0xFFFFFFFF; return (s >>> 0) / 0xFFFFFFFF; }
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ===== 共通フック・window公開セットアップ =====
setupCommonHooks();

// チュートリアルランナー用: parseDeck を公開（cardNo→カードオブジェクト変換に使用）
window.parseDeck = parseDeck;

// 戦績用: デッキの色（カードの「色」を数える。2色のカードは半分ずつ。2割以上の色を多い順に最大3色 → '赤/黄'）
// 対戦の開始後（デッキのカードを読み込んだ後）に呼ぶ
window._deckColorsOf = function(list) {
  if (!list) return '';
  const cnt = {};
  let total = 0;
  parseDeck({ list }).forEach((c) => {
    const cols = String(c.color || '').split('/').map((x) => x.trim()).filter(Boolean);
    cols.forEach((col) => { cnt[col] = (cnt[col] || 0) + 1 / cols.length; });
    if (cols.length) total++;
  });
  if (!total) return '';
  return Object.entries(cnt).filter(([, v]) => v / total >= 0.2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k).join('/');
};

// HTML onclick から呼ばれる補助関数（battle.js固有）
window.confirmExitGate = function() {
  // チュートリアル: ボタン押下時点で通知（確認ダイアログ表示前の進行条件用）
  if (window._tutorialRunner && window._tutorialRunner.active) {
    try { window._tutorialRunner.notifyEvent('exit_gate_clicked', {}); } catch (_) {}
  }
  showConfirm({ title: '⚠ 退室確認', message: 'ゲートを出ますか？\nバトルの進行状況は失われます。', yesText: 'はい', noText: 'いいえ', color: '#ff4444' }).then(yes => {
    if (!yes) return;
    // チュートリアル: ゲート退出イベント通知（クリア条件 exit_room 用）
    //   onClear が cleared=true を立てると以降の screen 遷移はクリアモーダル側で処理される
    if (window._tutorialRunner && window._tutorialRunner.active) {
      try { window._tutorialRunner.notifyEvent('exit_room', {}); } catch (_) {}
      if (window._tutorialRunner.cleared) return; // クリアモーダル → シナリオ一覧へ遷移するので以降をスキップ
    }
    const wasOnline = isOnlineMode();
    // 途中で出た: 戦績は「中断」
    try { if (window._matchRecord) window._matchRecord.abort(); } catch (_) {}
    if (wasOnline) sendCommand({ type: 'player_exit', playerName: '' });
    cleanupOnline();
    // AI対戦: 準備画面に戻る（CPU の続きの行動は止める）
    if (!wasOnline && window._aiBattleActive) {
      window._aiBattleActive = false;
      window._onGameEnd = null;
      bs._battleAborted = true;
      if (typeof window.showAiBattleSetup === 'function') { window.showAiBattleSetup(); return; }
    }
    showScreen(wasOnline ? 'room-entrance-screen' : 'tutorial-screen');
  });
};

// 投了（オンライン対戦・AI対戦だけ）。自分の負けで終わり、決着の理由は「投了」
window.confirmSurrender = function() {
  if (!(isOnlineMode() || window._aiBattleActive)) return;
  showConfirm({ title: '🏳 投了', message: '投了しますか？\nこの対戦は負けになります。', yesText: '投了する', noText: 'やめる', color: '#ff4444' }).then(yes => {
    if (!yes) return;
    if (bs._battleAborted) return;
    addLog('🏳 投了しました');
    battleDefeat('投了');
  });
};
// 投了ボタンは戦績を付ける対戦（オンライン・AI）だけ出す
function _updateSurrenderBtn() {
  const b = document.getElementById('surrender-btn');
  if (b) b.style.display = (isOnlineMode() || window._aiBattleActive) && !(window._tutorialRunner && window._tutorialRunner.active) ? '' : 'none';
}
window._updateSurrenderBtn = _updateSurrenderBtn;

// ===== マリガン =====
let _mulliganUsed = false;

function showMulliganOverlay() {
  _mulliganUsed = false;
  const btn = document.getElementById('mulligan-btn');
  // チュートリアル中: 引き直しを無効化（管理画面のステップでハイライト/グレーアウト制御するため）
  const runner = window._tutorialRunner;
  const isTutorialRestricted = runner && runner.active && runner.scenario;
  if (btn) {
    if (isTutorialRestricted) {
      btn.disabled = true; btn.style.opacity = '0.3'; btn.innerText = '引き直す（使用不可）';
    } else {
      btn.disabled = false; btn.style.opacity = '1'; btn.innerText = '引き直す';
    }
  }
  document.getElementById('mulligan-overlay').style.display = 'flex';
  renderMulliganPreview(true);
  if (typeof window._tutorialNotifyMulligan === 'function') window._tutorialNotifyMulligan('shown');
}

function renderMulliganPreview(animate) {
  const area = document.getElementById('mulligan-hand-preview'); if (!area) return;
  const backUrl = 'https://drive.google.com/thumbnail?id=1NKWqHuWnKpBbfMY9OPPpuYDtJcsVy9i9&sz=w200';
  // 引き直しの画面の裏面もスリーブに（js/sleeve.js）
  const _slvBack = window._sleeveBackHtml ? window._sleeveBackHtml('player', { radius: 4 }) : '';
  area.innerHTML = '';
  const cards = [];
  bs.player.hand.forEach((c, i) => {
    const src = cardImg(c);
    const div = document.createElement('div');
    div.className = 'mulligan-card';
    div.dataset.cardNo = c.cardNo || '';
    div.style.perspective = '200px';
    div.innerHTML = `<div class="mulligan-card-inner" style="width:100%;height:100%;position:relative;transition:transform 0.5s;transform-style:preserve-3d;">
      <div style="position:absolute;inset:0;backface-visibility:hidden;">${_slvBack || (backUrl ? `<img src="${backUrl}" style="width:100%;height:100%;object-fit:cover;">` : '<div style="width:100%;height:100%;background:#1a1a3a;border-radius:4px;"></div>')}</div>
      <div style="position:absolute;inset:0;backface-visibility:hidden;transform:rotateY(180deg);">${src ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;">` : `<div style="font-size:7px;color:#aaa;padding:3px;">${c.name}</div>`}</div>
    </div>`;
    // タップでカード詳細
    div.onclick = ((idx) => () => { if (window.showBCD) window.showBCD(idx, 'mulliganHand'); })(i);
    if (window.bindBCDHover) window.bindBCDHover(div, ((idx) => () => window.showBCD && window.showBCD(idx, 'mulliganHand'))(i));
    div.style.cursor = 'pointer';
    if (animate) { div.style.animation = `mulliganDeal 0.4s ease ${i * 0.15}s forwards`; setTimeout(() => { try { window._sfx && window._sfx('draw'); } catch (_) {} }, i * 150); } // 配る「シュッ」（js/audio.js）
    else { div.style.opacity = '1'; const inner = div.querySelector('.mulligan-card-inner'); if (inner) inner.style.transform = 'rotateY(180deg)'; }
    area.appendChild(div);
    cards.push(div);
  });
  if (animate) {
    const flipDelay = 5 * 150 + 400 + 200;
    setTimeout(() => {
      cards.forEach((div, i) => {
        const inner = div.querySelector('.mulligan-card-inner');
        if (inner) { inner.style.transition = `transform 0.5s ease ${i * 0.08}s`; inner.style.transform = 'rotateY(180deg)'; }
        setTimeout(() => { try { window._sfx && window._sfx('flip'); } catch (_) {} }, i * 80); // めくる音（js/audio.js）
      });
      // 反転完了後にチュートリアルUI（ハイライト/グレーアウト）を再適用
      if (typeof window._tutorialReapplyUiControl === 'function') {
        try { window._tutorialReapplyUiControl(); } catch (e) {}
      }
    }, flipDelay);
  } else {
    if (typeof window._tutorialReapplyUiControl === 'function') {
      try { window._tutorialReapplyUiControl(); } catch (e) {}
    }
  }
}

function animateSecuritySet(callback) {
  const tempPlSec = bs.player.security;
  const tempAiSec = bs.ai.security;
  bs.player.security = []; bs.ai.security = [];
  // 演出中に相手から security_init（相手セキュリティの実データ5枚）が届くと bs.ai.security が
  // 丸ごと置き換わる。その後も残りを足し続けると 5 枚を超える（例: 7枚）ので、
  // 演出開始後に security_init を受信していたら相手側は足さない（受信回数 _aiSecurityInitSeq で判定）
  const aiInitSeqAtStart = bs._aiSecurityInitSeq || 0;
  renderAll();
  let count = 0;
  const total = tempPlSec.length;
  function placeNext() {
    if (count >= total) { setTimeout(callback, 400); return; }
    bs.player.security.push(tempPlSec[count]);
    if ((bs._aiSecurityInitSeq || 0) === aiInitSeqAtStart && tempAiSec[count]) bs.ai.security.push(tempAiSec[count]);
    count++;
    renderAll();
    try { window._sfx && window._sfx('draw'); } catch (_) {} // セキュリティを置く「シュッ」（js/audio.js）
    // セキュリティエリアにアニメーション
    ['pl', 'ai'].forEach(side => {
      const area = document.getElementById(side + '-sec-area'); if (!area) return;
      const cards = area.querySelectorAll('.sec-card');
      const last = cards[cards.length - 1]; if (!last) return;
      last.style.transition = 'none'; last.style.opacity = '0'; last.style.transform = 'translateX(60px) scale(0.5)';
      requestAnimationFrame(() => {
        last.style.transition = 'all 0.3s cubic-bezier(0.2,0.8,0.2,1)';
        last.style.opacity = '1'; last.style.transform = 'translateX(0) scale(1)';
      });
    });
    setTimeout(placeNext, 250);
  }
  setTimeout(placeNext, 300);
}

window.acceptHand = function() {
  document.getElementById('mulligan-overlay').style.display = 'none';
  // オンライン: マリガンを終えたことを相手に知らせる（二人とも終えてから最初のターンを始める。_aiAfterSecuritySet）
  if (isOnlineMode()) markMulliganDone();
  // チュートリアル進行通知
  if (window._tutorialRunner && typeof window._tutorialRunner.notifyEvent === 'function') {
    try { window._tutorialRunner.notifyEvent('mulligan_accepted', {}); } catch (e) {}
  }
  if (typeof window._tutorialNotifyMulligan === 'function') window._tutorialNotifyMulligan('accepted');
  // チュートリアル等で初期盤面が既にセキュリティをセットしている場合は
  // そのまま尊重して上書きしない（二重にデッキから引かないように）
  if (!bs.player.security || bs.player.security.length === 0) {
    bs.player.security = bs.player.deck.splice(0, 5);
  }
  // 相手のセキュリティ:
  // - オフライン: 自分でAIのセキュリティをセット
  // - オンライン: 相手から security_init で送られてくる
  //   既にsecurity_initが届いて bs._aiSecuritySynced=true なら、ローカル推測で上書きしない
  //   （上書きすると相手側のデバッグ仕込み等が消えて不整合になる）
  if (!bs.ai.security || bs.ai.security.length === 0) {
    const aiSecGuess = bs.ai.deck.splice(0, 5);
    if (!isOnlineMode() || !bs._aiSecuritySynced) {
      bs.ai.security = aiSecGuess;
    }
  }

  // === デバッグ: セキュリティの先頭にテイマーを仕込む ===
  if (window._DEBUG_TAMER_IN_SECURITY) {
    const side = bs.player; // 自分のセキュリティにのみ仕込む
    const tamers = [...side.deck, ...side.hand, ...side.security].filter(c => c.type === 'テイマー').slice(0, 2);
    if (tamers.length > 0) { side.security.unshift(...tamers); console.log('[DEBUG] テイマー仕込み:', tamers.map(t => t.name)); }
    else {
      const dummies = [
        { name: '石田ヤマト(テスト)', cardNo: 'DEBUG-T1', type: 'テイマー', level: '', dp: 0, cost: 3, playCost: 3, effect: '【自分のターン開始時】メモリー+1する。', securityEffect: 'なし', evoSourceEffect: '', color: '青', feature: '', imgSrc: '', suspended: false, buffs: [], stack: [] },
        { name: '八神太一(テスト)', cardNo: 'DEBUG-T2', type: 'テイマー', level: '', dp: 0, cost: 4, playCost: 4, effect: '【自分のターン開始時】メモリー+1する。', securityEffect: 'なし', evoSourceEffect: '', color: '赤', feature: '', imgSrc: '', suspended: false, buffs: [], stack: [] },
      ];
      side.security.unshift(...dummies); console.log('[DEBUG] ダミーテイマー仕込み');
    }
  }

  // === デバッグ: 任意のカードをセキュリティの1番上(=最初にめくれる位置)に仕込む ===
  // 使い方:
  //   コンソールで window._DEBUG_INSERT_SECURITY_TOP = 'シャドーウィング' と入力してから新しいバトルを開始
  //   配列でも可: window._DEBUG_INSERT_SECURITY_TOP = ['シャドーウィング','スターライトエクスプロージョン']
  //   後方互換: window._DEBUG_SHADOW_WING_IN_SECURITY = true でもシャドーウィングを仕込める
  {
    const debugNames = window._DEBUG_INSERT_SECURITY_TOP
      ? (Array.isArray(window._DEBUG_INSERT_SECURITY_TOP) ? window._DEBUG_INSERT_SECURITY_TOP : [window._DEBUG_INSERT_SECURITY_TOP])
      : (window._DEBUG_SHADOW_WING_IN_SECURITY ? ['シャドーウィング'] : []);
    if (debugNames.length > 0) {
      const side = bs.player;
      // 配列順に unshift すると逆順に並ぶので、後ろから unshift して順序を保つ
      for (let i = debugNames.length - 1; i >= 0; i--) {
        const targetName = debugNames[i];
        // ① まずデッキ/手札/セキュリティから探す
        let card = null;
        let foundIn = null;
        const findIn = (arr) => {
          const idx = arr.findIndex(c => c && c.name === targetName);
          return idx !== -1 ? { arr, idx } : null;
        };
        let found = findIn(side.deck) || findIn(side.hand) || findIn(side.security);
        if (found) {
          card = found.arr.splice(found.idx, 1)[0];
          foundIn = found.arr === side.deck ? 'デッキ' : found.arr === side.hand ? '手札' : 'セキュリティ';
        } else {
          // ② allCards から探して新規生成（パース処理は parseDeck と同じ形式）
          const obj = (window.allCards || []).find(c => c['名前'] === targetName);
          if (obj) {
            const _f = (o, k1, k2) => o[k1] !== undefined ? o[k1] : o[k2];
            const type = obj['タイプ'] || '';
            const isUseCostType = type === 'オプション' || type === 'デュアル';
            const playCost = isUseCostType ? _f(obj, '使用コスト', '使用\nコスト') : _f(obj, '登場コスト', '登場\nコスト');
            const evolveCost = obj['進化コスト（色）'] !== undefined ? obj['進化コスト（色）'] : _f(obj, '進化コスト', '進化\nコスト');
            const evolveCostFeature = obj['進化コスト（特徴）'];
            const evolveCostName = obj['進化コスト（名称）'];
            const linkCost = _f(obj, 'リンクコスト', 'リンク\nコスト');
            const level = _f(obj, 'レベル', 'Lv');
            const isNoCost = (v) => v === undefined || v === null || v === '' || v === 'なし' || v === '-';
            const hasPlay = !isNoCost(playCost) && !isNaN(parseInt(playCost));
            const hasEvolve = !isNoCost(evolveCost) && !isNaN(parseInt(evolveCost));
            const hasLink = !isNoCost(linkCost) && !isNaN(parseInt(linkCost));
            card = {
              name: obj['名前'], cardNo: obj['カードNo'] || '', level: String(level ?? '?'),
              dp: parseInt(obj['DP'] || 0), baseDp: parseInt(obj['DP'] || 0), dpModifier: 0,
              playCost: hasPlay ? parseInt(playCost) : null,
              // 進化コスト（色）が「なし」でも特徴/名称の進化コストがあれば進化できる（例: BT26-086「特徴「アプモン」Lv.6」のみ）。
              // 代表値は特徴→名称の順で最初の数値（条件ごとのコストは getEvolveCostFor が各列から引く）
              evolveCost: hasEvolve ? parseInt(evolveCost) : ([evolveCostFeature, evolveCostName].map(v => parseInt(v)).find(n => !isNaN(n)) ?? null),
              evolveCostRaw: hasEvolve ? String(evolveCost) : null,
              evolveCostFeatureRaw: (evolveCostFeature !== undefined && evolveCostFeature !== null && evolveCostFeature !== '') ? String(evolveCostFeature) : null,
              evolveCostNameRaw: (evolveCostName !== undefined && evolveCostName !== null && evolveCostName !== '') ? String(evolveCostName) : null,
              linkCost: hasLink ? parseInt(linkCost) : null,
              linkDp: parseInt(obj['リンクDP'] || 0) || 0,
              linkCond: obj['リンク条件'] || '',
              evolveCond: obj['進化条件'] || '',
              useCond: obj['使用条件（オプション）'] || '',
              cost: hasPlay ? parseInt(playCost) : hasEvolve ? parseInt(evolveCost) : 0,
              effect: obj['効果テキスト'] || obj['効果'] || '',
              evoSourceEffect: obj['進化元テキスト'] || obj['進化元効果'] || '',
              securityEffect: obj['セキュリティテキスト'] || obj['セキュリティ効果'] || '',
              recipe: obj['レシピ'] || obj['効果レシピ'] || null,
              imageUrl: obj['ImageURL'] || '', imgSrc: getCardImageUrl(obj) || '',
              type, color: obj['色'] || '', feature: obj['特徴'] || '',
              optionColor: obj['色（下段）'] || '',
              isLink: hasLink,
              stack: [], suspended: false, buffs: [],
              cantBeActive: false, cantAttack: false, cantBlock: false,
              summonedThisTurn: false, _pendingDestroy: false,
            };
            foundIn = 'allCards (新規生成)';
          }
        }
        if (card) {
          side.security.unshift(card);
          console.log('[DEBUG] 「' + targetName + '」をセキュリティ1番上に仕込み (' + foundIn + ')');
        } else {
          console.error('[DEBUG] 「' + targetName + '」が見つかりません (allCards にも存在しない)');
        }
      }
      // 5枚を超えた場合は末尾を切り捨て（公式ルールでは初期セキュリティは5枚）
      if (side.security.length > 5) {
        const removed = side.security.splice(5);
        console.log('[DEBUG] 5枚超過分は破棄:', removed.map(c => c.name));
      }
    }
  }

  // オンライン: 自分のセキュリティの実データを相手に送信（相手のbs.ai.securityを正しいデータで上書き）
  if (isOnlineMode()) {
    const serializeCard = (c) => {
      if (!c) return null;
      const safe = (v) => (v === undefined || v === null || isNaN(v)) ? 0 : v;
      const safeNull = (v) => (v === undefined || v === null || isNaN(v)) ? null : v;
      return { cardNo: c.cardNo||'', name: c.name||'', type: c.type||'', level: c.level||'', dp: safe(c.dp), baseDp: safe(c.baseDp), cost: safe(c.cost), playCost: safeNull(c.playCost), evolveCost: safeNull(c.evolveCost), effect: c.effect||'', evoSourceEffect: c.evoSourceEffect||'', securityEffect: c.securityEffect||'', imgSrc: c.imgSrc||'', imageUrl: c.imageUrl||'', color: c.color||'', feature: c.feature||'', evolveCond: c.evolveCond||'', recipe: c.recipe||'', suspended: false, buffs: [], stack: [] };
    };
    sendCommand({ type: 'security_init', cards: bs.player.security.map(serializeCard) });
  }

  addLog('🛡 セキュリティをセットしています...');
  animateSecuritySet(() => {
    addLog('🛡 セキュリティセット完了！');
    // AI対戦「中」: 相手（AI）がマリガンしたかを画面に出してから始める
    if (window._aiBattleActive && (window._aiLevel === 'mid' || window._aiLevel === 'high') && !bs._aiMullAnnounced) {
      bs._aiMullAnnounced = true;
      showPhaseAnnounce(bs._aiMulliganed ? '🔄 相手はマリガンしました' : '✋ 相手はマリガンしませんでした', '#ff00fb', () => window._aiAfterSecuritySet());
      return;
    }
    window._aiAfterSecuritySet();
  });
};
// 相手がマリガンを選んでいる間の表示
function _showOppMulliganWait(show) {
  let el = document.getElementById('_opp-mulligan-wait');
  if (!show) { if (el && el.parentNode) el.parentNode.removeChild(el); return; }
  if (el) return;
  el = document.createElement('div');
  el.id = '_opp-mulligan-wait';
  el.style.cssText = 'position:fixed;inset:0;z-index:60000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.55);pointer-events:auto;';
  el.innerHTML = '<div style="background:#0a0a14;border:2px solid #ff00fb;border-radius:12px;padding:18px 28px;color:#fff;font-size:15px;font-weight:bold;text-align:center;box-shadow:0 0 18px rgba(255,0,251,0.5);">⏳ 相手がマリガン選択中…<div style="color:#aaa;font-size:11px;font-weight:normal;margin-top:6px;">相手が手札を決めたら対戦を始めます</div></div>';
  document.body.appendChild(el);
}
window._aiAfterSecuritySet = function() {
  // オンライン: 二人ともマリガンを終えるまで最初のターンを始めない（先に終えた側は「相手がマリガン選択中…」）
  if (isOnlineMode() && !bs._oppMulliganChecked) {
    const _gen = window._battleGen;
    waitOppMulliganDone(() => {
      _showOppMulliganWait(false);
      if (window._battleGen !== _gen || bs._battleAborted) return; // 待っている間に対戦が終わった
      bs._oppMulliganChecked = true;
      window._aiAfterSecuritySet();
    }, () => _showOppMulliganWait(true));
    return;
  }
  {
    // 最初のターンが始まる（マリガン・セキュリティの配布が終わった）
    delete bs._preGame;
    if (isOnlineMode() && !bs.isPlayerTurn) {
      showYourTurn('相手のターン', '🎮 相手の操作を待っています...', '#ff00fb', () => {
        addLog('⏳ 相手のターン（操作待ち）'); renderAll();
        // マリガン中に届いていた相手のターン終了があれば、ここで受け取る
        if (window._onlineFlushHeldEndTurn) window._onlineFlushHeldEndTurn();
      });
    } else if (window._aiBattleActive && !bs.isPlayerTurn) {
      // AI対戦で AI が先攻: AI のターンから始める。先攻1ターン目のドローは無し（AI 側で飛ばす）。
      // aiTurn がターン数を+1するので 0 にしておく（自分の最初のターンは後攻なのでドローする＝isFirstTurn は切る）
      bs.turn = 0;
      bs.isFirstTurn = false;
      bs._aiSkipFirstDraw = true;
      aiTurn();
    } else {
      startFirstTurn();
    }
  }
};

window.doMulligan = function() {
  if (_mulliganUsed) return;
  _mulliganUsed = true;
  bs.player.deck = bs.player.deck.concat(bs.player.hand);
  bs.player.hand = [];
  bs.player.deck = shuffle(bs.player.deck);
  drawCards('player', 5);
  const btn = document.getElementById('mulligan-btn');
  if (btn) { btn.disabled = true; btn.style.opacity = '0.3'; btn.innerText = '引き直し済み'; }
  renderMulliganPreview(true);
  addLog('🔄 マリガン！手札を引き直しました');
};

// Phase 3 フック（aiMainPhase/aiAttackPhase/onDeckOut）
setPhaseHooks({
  aiMainPhase: aiMainPhase,
  aiAttackPhase: aiAttackPhase,
  onDeckOut: () => { addLog('⚠ デッキ切れ！'); battleDefeat('デッキ切れ'); },
});

// Phase 6: オンラインモジュールに各演出/フェーズ関数を注入
setOnlineModules({
  showYourTurn, showPhaseAnnounce, startPhase,
  showPlayEffect, showEvolveEffect, showAppGattaiEffect, showSecurityCheck, showBattleResult,
  showDestroyEffect, showDirectAttack, showOptionEffect,
  showBlockConfirm, showBlockerSelection,
  showGameEndOverlay,
  fxSAttackPlus, fxRemoteEffect, fxRemoteEffectClose,
  ...buildOnlineEffectHooks(),
});

// Phase 3/4 にオンラインハンドラーを接続（初期はオフライン）
setOnlineHandlers(false, null, { sendCommand, sendStateSync, sendMemoryUpdate });
setCombatOnlineHandlers(false, null, { sendCommand, sendStateSync, sendMemoryUpdate });

// ===== 全画面表示の切り替え（PCのみボタン表示） =====
window.toggleBattleFullscreen = function() {
  const doc = document;
  const root = doc.documentElement;
  const isFs = !!(doc.fullscreenElement || doc.webkitFullscreenElement);
  try {
    if (!isFs) {
      const req = root.requestFullscreen || root.webkitRequestFullscreen;
      if (req) {
        const p = req.call(root);
        // スマホは全画面にしたら横向きに固定する（Android の Chrome 等。iPhone の Safari は全画面も向きの固定もできない）。12/13
        const lockLand = () => { try { if (window.matchMedia('(pointer: coarse)').matches && screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {}); } catch (_) {} };
        if (p && p.then) p.then(lockLand).catch(e => console.warn('[fullscreen]', e)); else lockLand();
      }
    } else {
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      if (exit) { const p = exit.call(doc); if (p && p.catch) p.catch(e => console.warn('[fullscreen]', e)); }
    }
  } catch (e) { console.warn('[fullscreen]', e); }
};
function updateFullscreenBtn() {
  const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
  // 全画面中は縦に広く使えるのでカード等を大きくする（css/theme-battle.css の html.is-fullscreen）
  document.documentElement.classList.toggle('is-fullscreen', isFs);
  const btn = document.getElementById('fullscreen-btn');
  if (!btn) return;
  btn.classList.toggle('is-fs', isFs);
  btn.title = isFs ? '元の表示に戻す' : '全画面表示';
  const label = btn.querySelector('.fs-label');
  if (label) label.textContent = isFs ? '元に戻す' : '全画面表示';
}
// 全画面に対応していないブラウザ（iPhone の Safari 等）ではボタンを隠す
if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
  document.documentElement.classList.add('fs-unsupported');
}
// 縦向きのスマホで対戦画面にいるとき「横向きで遊ぶ」ボタンを出す（押すと全画面＋横向き固定。css/battle.css .rotate-land-btn）
// 画面の向きはページから勝手には変えられず、利用者がボタンを押したときだけ変えられる（ブラウザの決まり）
(function () {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'rotate-land-btn'; b.id = 'rotate-land-btn'; b.textContent = '📱↻ 横向きで遊ぶ';
  b.onclick = () => window.toggleBattleFullscreen();
  const add = () => { const sc = document.getElementById('battle-screen'); if (sc && !document.getElementById('rotate-land-btn')) sc.appendChild(b); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
  setTimeout(add, 1500);
})();
document.addEventListener('fullscreenchange', updateFullscreenBtn);
document.addEventListener('webkitfullscreenchange', updateFullscreenBtn);

// ===== ローディング＆ゲートオープン演出 =====

function showLoading() {
  const ov = document.createElement('div');
  ov.id = '_loading-overlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:50000;background:#000;display:flex;align-items:center;justify-content:center;flex-direction:column;overflow:hidden;';
  ov.innerHTML = '<div style="position:absolute;inset:0;opacity:0;background:#ffaa00;animation:turnFlash 2s ease infinite;"></div>'
    + '<div style="position:absolute;top:38%;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,#ffaa00,transparent);animation:turnLineExpand 2s ease infinite;"></div>'
    + '<div style="position:absolute;top:62%;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,#ffaa00,transparent);animation:turnLineExpand 2s ease 0.1s infinite;"></div>'
    + '<div style="position:relative;z-index:1;font-size:1.5rem;font-weight:900;color:#ffaa00;letter-spacing:4px;text-shadow:0 0 30px #ffaa00,0 0 60px #ffaa00,0 0 100px #ffaa00;">Loading...</div>'
    + '<div style="position:relative;z-index:1;font-size:0.8rem;color:#ffffff66;margin-top:8px;">データを読み込み中</div>';
  document.body.appendChild(ov);
  return ov;
}

function showGateOpen(callback) {
  // 「デジタルゲートオープン」が出る前に対戦曲へ切り替え、ゲートの効果音（js/audio.js。以前はマリガンの画面で切り替わっていた）
  try { window._audioBattleStart && window._audioBattleStart(); } catch (_) {}
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;inset:0;z-index:45000;display:flex;align-items:center;justify-content:center;flex-direction:column;background:#000;overflow:hidden;';

  // 背景（放射状の光）
  ov.innerHTML = '<div style="position:absolute;inset:0;background:radial-gradient(circle at center,rgba(0,251,255,0.15) 0%,rgba(0,0,0,0) 70%);animation:gateGlow 2s ease-in-out;"></div>';

  // 横ライン
  const lt = document.createElement('div');
  lt.style.cssText = 'position:absolute;top:30%;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,#00fbff,transparent);animation:gateLineExpand 1.5s ease forwards;transform:scaleX(0);';
  ov.appendChild(lt);
  const lb = document.createElement('div');
  lb.style.cssText = 'position:absolute;top:70%;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,#00fbff,transparent);animation:gateLineExpand 1.5s ease 0.1s forwards;transform:scaleX(0);';
  ov.appendChild(lb);

  // メインテキスト
  const txt = document.createElement('div');
  txt.style.cssText = 'position:relative;z-index:1;font-size:clamp(1.8rem,9vw,3.5rem);font-weight:900;color:#00fbff;letter-spacing:clamp(3px,2vw,10px);text-shadow:0 0 30px #00fbff,0 0 60px #00fbff,0 0 100px #00fbff,0 0 150px rgba(0,251,255,0.3);opacity:0;animation:gateTextAppear 1.8s ease 0.3s forwards;text-align:center;padding:0 12px;line-height:1.4;';
  txt.innerHTML = 'デジタルゲート<br>オープン！';
  ov.appendChild(txt);

  // サブテキスト
  const sub = document.createElement('div');
  sub.style.cssText = 'position:relative;z-index:1;font-size:clamp(0.7rem,3vw,0.9rem);color:#ffffff88;letter-spacing:clamp(1px,1vw,3px);margin-top:12px;opacity:0;animation:gateTextAppear 1.5s ease 0.8s forwards;text-align:center;';
  sub.innerText = '— デジタルワールドへようこそ —';
  ov.appendChild(sub);

  // パーティクル
  for (let i = 0; i < 20; i++) {
    const p = document.createElement('div');
    const x = Math.random() * 100, y = Math.random() * 100, sz = 2 + Math.random() * 4, del = Math.random() * 1.5;
    p.style.cssText = `position:absolute;left:${x}%;top:${y}%;width:${sz}px;height:${sz}px;background:#00fbff;border-radius:50%;opacity:0;animation:gateParticle 2s ease ${del}s forwards;box-shadow:0 0 ${sz * 3}px #00fbff;`;
    ov.appendChild(p);
  }

  document.body.appendChild(ov);
  let called = false;
  function finish() {
    if (called) return; called = true;
    try { callback(); } catch (e) { console.error('[showGateOpen] callback error:', e); }
    requestAnimationFrame(() => {
      ov.style.transition = 'opacity 0.4s ease';
      ov.style.opacity = '0';
      setTimeout(() => { if (ov.parentNode) ov.parentNode.removeChild(ov); }, 400);
    });
  }

  // チュートリアル: gate_open フェーズブロックがあれば演出中にメッセージを表示
  const runner = window._tutorialRunner;
  if (runner && runner.active && typeof runner.notifyPhaseChange === 'function') {
    // テキスト表示後（1.5s）にチュートリアルメッセージを開始
    setTimeout(async () => {
      await runner.notifyPhaseChange('gate_open');
      // メッセージ終了後にクリックまたは自動で閉じる
      setTimeout(finish, 800);
    }, 1500);
  } else {
    setTimeout(finish, 5000);
    ov.addEventListener('click', finish, { once: true });
  }
}

// ===== ゲーム開始 =====
window.startBattleGame = async function(playerDeckData, aiDeckData, playerFirst) {
  // ローディング表示
  const loadingOv = showLoading();

  addLog('🎮 バトル開始');

  // カードDB読み込み: 図鑑全件ではなく、両プレイヤーのデッキに実際に入っている
  // カードだけをピンポイントで読み込む（カード数が増えても軽い）
  const deckCardNos = Array.from(new Set([...extractCardNos(playerDeckData), ...extractCardNos(aiDeckData)]));
  await loadCardsByNo(deckCardNos);
  // レシピでトークンとして参照されるカード（summon_token）も追加読み込み
  const deckCards = deckCardNos.map(no => allCards.find(c => c["カードNo"] === no)).filter(Boolean);
  const tokenCardNos = collectTokenCardNos(deckCards);
  if (tokenCardNos.length > 0) await loadCardsByNo(tokenCardNos);

  // 状態リセット
  resetBattleState(playerFirst);
  bs.phase = 'standby';
  // オンライン: 最初のターンが始まるまで（マリガン・セキュリティの配布中）の印。この間はターンを終了せず、
  // 相手のターン終了も最初のターンの準備ができてから受け取る（_aiAfterSecuritySet で外す）
  if (isOnlineMode()) bs._preGame = true;
  // スリーブ（js/sleeve.js）: AI対戦・オンライン対戦が始める前に置いたもの。チュートリアル等は無し（いつもの裏面）
  window._sleeves = window._nextSleeves || {};
  window._nextSleeves = null;

  // 盤面の色: オンライン対戦は P1（先攻）＝シアン、P2（後攻）＝ピンクで固定。
  // 自分が後攻なら自分側（下）をピンクにする（css/theme-battle.css の .side-p2）
  const battleScreenEl = document.getElementById('battle-screen');
  if (battleScreenEl) battleScreenEl.classList.toggle('side-p2', isOnlineMode() && !playerFirst);
  // 自分側の名前（下端のリボン）
  const myNameLabel = document.getElementById('my-name-label');
  if (myNameLabel) myNameLabel.innerText = window.currentPlayerName || 'あなた';
  _updateSurrenderBtn();

  // デッキパース
  const plCards = parseDeck(playerDeckData);
  const aiCards = parseDeck(aiDeckData);
  // AI対戦（中・高）: AIに持たせたデッキの中身を読んで「設計図」（勝ち筋・進化の流れ・型）を作る（js/ai-brain.js）。
  // 相手のデッキの読み・作戦の記録は対戦ごとに消す
  bs._aiSeenOpp = null; bs._aiOppRead = null; bs._aiOppLabel = null; bs._aiOppReadN = 0; bs._aiPlanLog = null;
  window._aiProfile = null;
  if (typeof window._aiWhyReset === 'function') window._aiWhyReset();
  if (window._aiBattleActive && (window._aiLevel === 'mid' || window._aiLevel === 'high')) {
    try {
      window._aiProfile = buildDeckProfile(aiCards);
      addLog('🧠 ' + (window._aiName || 'AI') + 'のデッキの設計図: ' + describeProfile(window._aiProfile));
      if (window._aiWhy) window._aiWhy('このデッキの戦い方を確認しました ← ' + describeProfile(window._aiProfile));
    } catch (e) { console.error('[aiProfile]', e); window._aiProfile = null; }
  }

  // シャッフル & デッキセット
  bs.player.tamaDeck = shuffle(plCards.filter(c => c.level === '2'));
  bs.player.deck = shuffle(plCards.filter(c => c.level !== '2'));
  bs.ai.tamaDeck = shuffle(aiCards.filter(c => c.level === '2'));
  bs.ai.deck = shuffle(aiCards.filter(c => c.level !== '2'));

  // 手札5枚ドロー
  drawCards('player', 5);
  drawCards('ai', 5);
  // AI対戦「中」（ベテランテイマー）のマリガン: 序盤に出せるデジモン（Lv.3 か登場コスト3以下）が1枚も無ければ、
  // プレイヤーの引き直し（doMulligan）と同じく手札をデッキに戻してシャッフルし、5枚引き直す（1回だけ）。低はしない
  bs._aiMulliganed = false; bs._aiMullAnnounced = false;
  // 高（デジモンマスター）: 序盤に出せるデジモンに加えて、次につながる Lv.4（または2枚目の序盤のデジモン）も無ければ引き直す
  if (window._aiBattleActive && (window._aiLevel === 'mid' || window._aiLevel === 'high')) {
    const _early = (c) => c && c.type === 'デジモン'
      && (String(c.level) === '3' || (c.playCost !== null && c.playCost !== undefined && c.playCost !== '' && (parseInt(c.playCost, 10) || 0) <= 3));
    const _earlyN = bs.ai.hand.filter(_early).length;
    const _hasLv4 = bs.ai.hand.some(c => c && c.type === 'デジモン' && String(c.level) === '4');
    const _bad = window._aiLevel === 'high' ? (_earlyN === 0 || (!_hasLv4 && _earlyN < 2)) : _earlyN === 0;
    if (_bad) {
      bs.ai.deck = shuffle(bs.ai.deck.concat(bs.ai.hand));
      bs.ai.hand = [];
      drawCards('ai', 5);
      bs._aiMulliganed = true;
      addLog('🔄 相手がマリガン！手札を引き直しました');
    }
  }

  addLog('🃏 手札: ' + bs.player.hand.length + '枚 / デッキ: ' + bs.player.deck.length + '枚');

  // ローディング消去 → ゲートオープン演出
  if (loadingOv.parentNode) loadingOv.parentNode.removeChild(loadingOv);
  showGateOpen(() => {
    showScreen('battle-screen');
    renderAll();
    addLog('✅ バトル画面描画完了');

    // チュートリアル: initialBoard.skipMulligan / initialPhase を反映
    const runner = window._tutorialRunner;
    const ib = (runner && runner.active && runner.scenario && runner.scenario.initialBoard) || null;
    if (ib && ib.initialPhase) {
      bs._tutorialInitialPhase = ib.initialPhase;
    }
    if (ib && ib.skipMulligan) {
      // マリガン画面を飛ばして即 acceptHand（セキュリティセット + startFirstTurn）
      if (typeof window.acceptHand === 'function') window.acceptHand();
      return;
    }

    // 演出終了直前に即マリガン画面を準備（バトルエリアが見えないようにする）
    showMulliganOverlay();

    // チュートリアル中は配布演出が落ち着いてから notifyPhaseChange を呼ぶ
    // （ポップアップが配布演出と被らないように）
    // 配布演出: 5枚 * 150ms + 400ms + フリップ約900ms ≈ 約2.3秒
    if (runner && runner.active && typeof runner.notifyPhaseChange === 'function') {
      setTimeout(() => { runner.notifyPhaseChange('mulligan'); }, 2400);
    }
  });
};

// ===== デモ用: ダミーデッキでバトル開始 =====
window.startBattleDemo = async function() {
  // デモは図鑑全体からランダムにデッキを組むため、ここだけは全件読み込みが必要
  await loadCardAndKeywordData();
  // ダミーのデッキデータ（50枚になるよう各カードを複数枚入れる）
  // 挙動確認済み（カード情報一覧の「挙動OK」にチェック）のカードだけで組む
  const _okCard = (c) => { const v = c && c['挙動OK']; return v === true || v === 'TRUE' || v === 'true' || v === '✅' || v === 1; };
  const mainCards = allCards.filter(c => _okCard(c) && c["タイプ"] !== 'デジタマ' && c["タイプ"] !== 'トークン' && c["タイプ"]);
  const tamaCards = allCards.filter(c => _okCard(c) && c["タイプ"] === 'デジタマ');

  // メインデッキ: 50枚になるまでカードを繰り返す
  const mainList = [];
  let idx = 0;
  while (mainList.length < 50 && mainCards.length > 0) {
    const c = mainCards[idx % mainCards.length];
    mainList.push(c["名前"] + '(' + c["カードNo"] + ')x1');
    idx++;
  }

  // デジタマデッキ: 最大5枚
  const tamaList = tamaCards.slice(0, 5).map(c =>
    c["名前"] + '(' + c["カードNo"] + ')x1'
  );

  const dummyDeck = { list: mainList.join(',') + ',' + tamaList.join(',') };

  addLog('📦 ダミーデッキ: メイン' + mainList.length + '枚 + タマ' + tamaList.length + '枚');
  await window.startBattleGame(dummyDeck, dummyDeck, true);
};

// ===== オンラインバトル開始 =====
window.startOnlineBattle = async function(playerDeckData, oppDeckData, playerFirst, roomId, myKey, oppName) {
  await initOnline(roomId, myKey);
  // 先攻/後攻を設定（色分けに使用）
  setFirstPlayer(playerFirst);
  window._isFirstPlayer = playerFirst;
  // Phase 3/4 のオンラインハンドラーを有効化
  setOnlineHandlers(true, myKey, { sendCommand, sendStateSync, sendMemoryUpdate });
  setCombatOnlineHandlers(true, myKey, { sendCommand, sendStateSync, sendMemoryUpdate });
  setOnlineInfo(true, myKey);
  // ゲーム開始
  await window.startBattleGame(playerDeckData, oppDeckData, playerFirst);
  // 戦績の記録を始める（デッキ名は online.js がルームの情報から渡す）
  try {
    const mi = window._onlineMatchInfo || {};
    if (window._matchRecord) window._matchRecord.start({ mode: 'online', opp: oppName || '', myDeck: mi.myDeck || '', oppDeck: mi.oppDeck || '',
      myCover: mi.myCover || '', oppCover: mi.oppCover || '', myList: playerDeckData && playerDeckData.list, oppList: oppDeckData && oppDeckData.list,
      first: playerFirst, roomId });
  } catch (e) { console.warn('[戦績] 開始の記録に失敗', e); }
  // 相手の名前を表示
  const oppLabel = document.getElementById('opponent-name-label');
  if (oppLabel) oppLabel.innerText = '🎮 ' + (oppName || '相手プレイヤー');
  // リスナー開始
  startOnlineListener();
  // 読み込み直しても対戦に戻れるよう、ルームと自分の情報を端末に覚える（online-resume.js）
  try {
    if (window._onlineResume) window._onlineResume.onBattleStarted({
      roomId, myKey, playerFirst, oppName: oppName || '', sleeves: window._sleeves || {},
      myName: window.currentPlayerName || '', password: window.currentSessionPassword || '',
      myList: playerDeckData && playerDeckData.list, oppList: oppDeckData && oppDeckData.list,
      // 読み込み直したとき、Firebase のルームに戻す自分の参加情報（onDisconnect で消えるため）
      myNode: { name: window.currentPlayerName || '', active: true, ready: true, enterBattle: true, dice: 0,
        deckName: '', deckList: (playerDeckData && playerDeckData.list) || '' },
    });
  } catch (e) { console.warn('[online-resume] 開始の記録に失敗', e); }
};

// ===== 読み込み直した後、オンライン対戦に戻る（online-resume.js から） =====
// 端末に保存しておいた盤面（snap）を戻し、ルームのコマンドの続きから再開する。相手には盤面を送り直してもらう
window.resumeOnlineBattle = async function(info, snap, applySnapshot) {
  const { roomId, myKey, playerFirst, oppName, myList, oppList } = info;
  await resumeOnline(roomId, myKey);
  window._sleeves = info.sleeves || {};
  // 戦績: 端末に残した記録の続きから
  try { if (window._matchRecord) window._matchRecord.resume(roomId); } catch (_) {}
  setFirstPlayer(playerFirst);
  window._isFirstPlayer = playerFirst;
  setOnlineHandlers(true, myKey, { sendCommand, sendStateSync, sendMemoryUpdate });
  setCombatOnlineHandlers(true, myKey, { sendCommand, sendStateSync, sendMemoryUpdate });
  setOnlineInfo(true, myKey);
  // カードDB（両方のデッキのカードと、レシピで登場させるトークン）
  const deckCardNos = Array.from(new Set([...extractCardNos({ list: myList }), ...extractCardNos({ list: oppList })]));
  await loadCardsByNo(deckCardNos);
  const deckCards = deckCardNos.map(no => allCards.find(c => c["カードNo"] === no)).filter(Boolean);
  const tokenCardNos = collectTokenCardNos(deckCards);
  if (tokenCardNos.length > 0) await loadCardsByNo(tokenCardNos);
  // 盤面を戻す
  resetBattleState(playerFirst);
  // 保存では省いた効果の文・レシピ等は、カードNoからカードデータで作り直して補う
  const makeCard = (cardNo, name) => { try { return parseDeck({ list: (name || '?') + '(' + cardNo + ')x1' })[0] || null; } catch (_) { return null; } };
  if (!applySnapshot(bs, snap, makeCard)) throw new Error('保存した盤面が読めません');
  delete bs._preGame; delete bs._heldRemoteEndTurn;
  const battleScreenEl = document.getElementById('battle-screen');
  if (battleScreenEl) battleScreenEl.classList.toggle('side-p2', !playerFirst);
  const myNameLabel = document.getElementById('my-name-label');
  if (myNameLabel) myNameLabel.innerText = window.currentPlayerName || 'あなた';
  const oppLabel = document.getElementById('opponent-name-label');
  if (oppLabel) oppLabel.innerText = '🎮 ' + (oppName || '相手プレイヤー');
  showScreen('battle-screen');
  updateMemGauge();
  renderAll();
  _updateSurrenderBtn();
  addLog('🔌 対戦に戻りました。相手の盤面を受け取っています…');
  // コマンドの受信を再開 → 相手に盤面・ターンを送り直してもらい、こちらの盤面も送る
  startOnlineListener();
  sendCommand({ type: 'resync_request' });
  sendStateSync();
};

// ===== 初期化 =====
console.log('[battle.js] 新バトルモジュール読み込み完了');
