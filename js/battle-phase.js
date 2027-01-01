/**
 * battle-phase.js — フェーズ進行の状態マシン
 *
 * ターン開始 → アクティブ → ドロー → 育成 → メイン → ターン終了
 * プレイヤー側・AI側の両方を管理
 */
console.log('[LOADED] battle-phase.js version=player_pre_diagnostic_v2');

import { bs, spendMemory, addMemory, endTurnManual, isMemoryOverflow, drawCards, isDeckEmpty } from './battle-state.js';
import { addLog, showOverlay, removeOverlay } from './battle-ui.js';
import { renderAll, renderHand, updateMemGauge, updatePhaseBadge, cardImg } from './battle-render.js';
import { expireBuffs as _expireBuffs, applyPermanentEffects as _applyPermanent, hasRecipeTrigger as _hasRecipeTrigger, processBurstEvolvePendingDiscard as _processBurstEvolvePendingDiscard, runTurnEndDelayedEffects as _runTurnEndDelayedEffects } from './effect-engine.js';

// ===== 定数 =====

const PHASE_NAMES = {
  unsuspend: { icon: '🔄', name: 'アクティブフェイズ' },
  draw:      { icon: '🃏', name: 'ドローフェイズ' },
  breed:     { icon: '🥚', name: '育成フェイズ' },
  main:      { icon: '⚡', name: 'メインフェイズ' },
};

const PHASE_COLORS = {
  unsuspend: '#00fbff',
  draw:      '#00ff88',
  breed:     '#ff9900',
  main:      '#ff00fb',
};

// ===== 効果フック =====
// Phase 4以降で差し替え可能。デフォルトはスルー

let _hooks = {
  /** ターン開始時効果 (side, callback) */
  checkTurnStartEffects: (_side, cb) => cb(),
  /** ターン終了時効果 (callback) */
  checkTurnEndEffects: (cb) => cb(),
  /** 永続効果再計算 (side) */
  refreshPermanentEffects: (_side) => {},
  /** バフ期限切れ (timing, ownerSide?, endingSide?) */
  expireBuffs: (timing, ownerSide, endingSide) => {
    try { _expireBuffs(bs, timing, ownerSide, endingSide); } catch (_) { /* effect-engine未接続時は無視 */ }
  },
  /** 永続効果適用 (side) */
  applyPermanentEffects: (side) => {
    try { _applyPermanent(bs, side, { bs, side }); } catch (_) { /* effect-engine未接続時は無視 */ }
  },
  /** カードがキーワードを持つか（テキスト一致は廃止し、recipe トリガーで判定） */
  hasKeyword: (card, kw) => {
    if (!card) return false;
    const map = {
      '【登場時】': 'on_play', '【進化時】': 'on_evolve',
      '【アタック時】': 'on_attack', '【アタック終了時】': 'on_attack_end',
      '【消滅時】': 'on_destroy', '【セキュリティ】': 'security',
      '【自分のターン終了時】': 'on_own_turn_end', '【相手のターン終了時】': 'on_opp_turn_end',
      '【メイン】': 'main', '【リンク時】': 'on_link', 'リンク時': 'on_link',
    };
    const trig = map[kw];
    return trig ? _hasRecipeTrigger(card, trig) : false;
  },
  /** 効果トリガー (card, triggerType, callback, side) */
  checkAndTriggerEffect: (_card, _trigger, cb, _side) => cb(),
  /** デッキ切れ負け */
  onDeckOut: () => { addLog('⚠ デッキ切れ！'); },
  /** AI メインフェイズ処理 (callback) */
  aiMainPhase: (cb) => cb(),
  /** AI アタックフェイズ処理 (callback) */
  aiAttackPhase: (cb) => cb(),
  /** 【自分のメインフェイズ開始時】発火 (turnSide, callback) */
  fireOnMainPhaseStartTriggers: (_turnSide, cb) => cb(),
  /** 【相手のメインフェイズ開始時】発火 (turnSide, callback) */
  fireOnOppMainPhaseStartTriggers: (_turnSide, cb) => cb(),
};

/**
 * 外部からフックを登録
 * @param {Object} hooks - 上書きしたいフック関数のオブジェクト
 */
export function setPhaseHooks(hooks) {
  Object.assign(_hooks, hooks);
}

// ===== オンラインモード参照 =====
let _onlineMode = false;
let _onlineMyKey = null;
let _sendCommand = null;
let _sendStateSync = null;
let _sendMemoryUpdate = null;

export function setOnlineHandlers(online, myKey, handlers = {}) {
  _onlineMode = online;
  _onlineMyKey = myKey;
  _sendCommand = handlers.sendCommand || null;
  _sendStateSync = handlers.sendStateSync || null;
  _sendMemoryUpdate = handlers.sendMemoryUpdate || null;
}

// ===== 告知の長さ（12/26 テンポ改善） =====
// チュートリアル中は、説明を読みながら進めるので今までの長さ・流れのまま
function _isTut() { return !!(typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active); }
function _yourTurnMs(text) {
  if (_isTut()) return 1800;
  if (/アタック/.test(text)) return 900;
  if (/終了/.test(text)) return 700;
  if (/移動/.test(text)) return 1000;
  return 1200;
}
// フェイズ名の表示。アクティブ・ドローは小さく短く（mini）
const PHASE_ANNOUNCE = { unsuspend: { ms: 600, mini: true }, draw: { ms: 500, mini: true }, breed: { ms: 700 }, main: { ms: 700 } };
function _phaseAnnounceSpec(text, opts) {
  if (_isTut()) return { ms: 1500 };
  const p = opts && opts.phase && PHASE_ANNOUNCE[opts.phase];
  if (p) return { ms: (opts && opts.ms) || p.ms, mini: !!p.mini };
  if (/アタック/.test(text)) return { ms: 900 };
  if (/移動/.test(text)) return { ms: 1000 };
  return { ms: 1500 };
}
// 続けて表示したとき、前の表示のタイマーが後の表示を消さないようにする番号
let _yourTurnTok = 0, _phaseAnnTok = 0;

// ===== 演出: ターン開始オーバーレイ =====

export function showYourTurn(text, sub, color, callback) {
  // 効果音（js/audio.js）: 表示の文で分ける。自分のターン開始／相手のターン開始／ターン終了／相手のアタック
  try {
    const _tx = String(text || '');
    // ターン開始・終了の音は無し（12/9 ユーザー指定）。「相手アタック！」だけアタックの音
    const _nm = /アタック/.test(_tx) ? 'attack' : '';
    if (_nm && window._sfx) window._sfx(_nm);
  } catch (_) {}
  const overlay = document.getElementById('your-turn-overlay');
  const textEl = document.getElementById('your-turn-text');
  const subEl = document.getElementById('your-turn-sub');
  const flashBg = document.getElementById('turn-flash-bg');
  const lineTop = document.getElementById('turn-line-top');
  const lineBottom = document.getElementById('turn-line-bottom');

  const ms = _yourTurnMs(String(text || ''));
  const animS = ms >= 1800 ? 1.5 : Math.max(0.5, (ms - 200) / 1000);
  let c = color || 'var(--main-cyan)';
  if (_onlineMode) {
    if (text.includes('自分のターン開始')) c = getMyTurnColor();
    else if (text.includes('相手のターン') && !text.includes('終了')) c = getOppTurnColor();
  }

  textEl.innerText = text;
  textEl.style.color = c;
  textEl.style.textShadow = `0 0 30px ${c}, 0 0 60px ${c}, 0 0 100px ${c}`;

  if (sub) { subEl.innerText = sub; subEl.style.opacity = '1'; }
  else { subEl.innerText = ''; subEl.style.opacity = '0'; }

  flashBg.style.background = c;
  flashBg.style.animation = 'none'; void flashBg.offsetWidth;
  flashBg.style.animation = 'turnFlash ' + animS + 's ease forwards';

  lineTop.style.background = `linear-gradient(90deg, transparent, ${c}, transparent)`;
  lineTop.style.animation = 'none'; void lineTop.offsetWidth;
  lineTop.style.animation = 'turnLineExpand ' + animS + 's ease forwards';

  lineBottom.style.background = `linear-gradient(90deg, transparent, ${c}, transparent)`;
  lineBottom.style.animation = 'none'; void lineBottom.offsetWidth;
  lineBottom.style.animation = 'turnLineExpand ' + animS + 's ease 0.1s forwards';

  overlay.style.display = 'flex';
  const tok = ++_yourTurnTok;
  setTimeout(() => {
    if (tok === _yourTurnTok) overlay.style.display = 'none';
    if (bs._battleAborted) return;
    if (callback) callback();
  }, ms);
}

// ===== 演出: フェーズアナウンス =====

// opts.phase: フェイズ名（長さと大きさを PHASE_ANNOUNCE で決める）
export function showPhaseAnnounce(text, color, callback, opts) {
  const overlay = document.getElementById('phase-announce-overlay');
  const textEl = document.getElementById('phase-announce-text');
  const bar = document.getElementById('phase-highlight-bar');
  const c = color || 'var(--main-cyan)';

  const spec = _phaseAnnounceSpec(String(text || ''), opts);
  const animS = spec.ms >= 1500 ? 1.4 : Math.max(0.4, (spec.ms - 50) / 1000);
  overlay.classList.toggle('pa-mini', !!spec.mini);
  textEl.innerText = text;
  textEl.style.color = '#fff';
  textEl.style.textShadow = `0 0 20px ${c}`;

  bar.style.background = `linear-gradient(90deg, transparent, ${c}33, ${c}55, ${c}33, transparent)`;
  bar.style.animation = 'none'; void bar.offsetWidth;
  bar.style.animation = 'phaseHighlight ' + animS + 's ease forwards';

  textEl.style.animation = 'none'; void textEl.offsetWidth;
  textEl.style.animation = 'phaseSlideIn ' + animS + 's ease forwards';

  overlay.style.display = 'flex';
  const tok = ++_phaseAnnTok;
  setTimeout(() => {
    if (tok === _phaseAnnTok) overlay.style.display = 'none';
    if (bs._battleAborted) return;
    if (callback) callback();
  }, spec.ms);
}

// ===== 演出: スキップアナウンス =====
// 12/26: 「スキップ！」の表示はチュートリアル中だけ。ふだんは表示せずにすぐ次へ進む（_skipThen）
function _skipThen(text, callback) {
  if (_isTut()) { showSkipAnnounce(text, callback); return; }
  setTimeout(() => { if (bs._battleAborted) return; callback && callback(); }, 0);
}
// フェイズの間の待ち（チュートリアル中は今までの長さ）
const _gap = (normal, tutorial) => (_isTut() ? tutorial : normal);

export function showSkipAnnounce(text, callback) {
  const overlay = document.getElementById('skip-announce-overlay');
  const textEl = document.getElementById('skip-announce-text');

  textEl.innerText = text;
  textEl.style.animation = 'none'; void textEl.offsetWidth;
  textEl.style.animation = 'skipFadeUp 1s ease forwards';

  overlay.style.display = 'flex';
  setTimeout(() => {
    overlay.style.display = 'none';
    if (bs._battleAborted) return;
    if (callback) callback();
  }, 1100);
}

// ===== 演出: ドロー =====

export function doDraw(side, reason, callback, options) {
  const deck = bs[side].deck;
  const hand = bs[side].hand;
  if (deck.length === 0) { callback && callback(); return; }

  const c = deck.splice(0, 1)[0];
  hand.push(c);
  // 相手（CPU）のドローは引いたカードを見せない（相手の手札は非公開）
  if (side !== 'player') {
    addLog('🃏 相手が' + reason);
    renderAll();
    callback && callback(() => {});
    return;
  }
  const isLv6 = parseInt(c.level) >= 6;
  addLog('🃏 ' + reason + '：「' + c.name + '」');
  showDrawEffect(c, isLv6, (dismiss) => { renderAll(); callback && callback(dismiss); }, options);
}

// options.deferDismiss=true の場合、overlay を閉じずに callback(dismiss) を呼ぶ。
// 呼び元は好きなタイミングで dismiss() を実行して演出を閉じる。
// 効果エンジンのドロー演出のフォールバック用に公開（effect-engine.js の draw アクション）
if (typeof window !== 'undefined') window._showDrawEffect = (...args) => showDrawEffect(...args);
export function showDrawEffect(card, isLv6Plus, callback, options) {
  try { window._sfx && window._sfx('draw'); } catch (_) {} // 効果音（js/audio.js）
  const overlay = document.getElementById('draw-overlay');
  if (!overlay) { callback && callback(); return; }

  const imgEl = document.getElementById('draw-card-img');
  const nameEl = document.getElementById('draw-card-name');
  const labelEl = document.getElementById('draw-label');

  imgEl.style.opacity = '0'; imgEl.style.transform = 'translateY(40px)';
  nameEl.style.opacity = '0'; labelEl.style.opacity = '0';

  const src = cardImg(card);
  imgEl.innerHTML = src
    ? `<img src="${src}" style="width:100%;height:100%;object-fit:cover;">`
    : `<div style="color:#fff;font-size:10px;padding:8px;">${card.name}</div>`;
  nameEl.innerText = card.name;

  if (isLv6Plus) {
    imgEl.style.borderColor = '#ff00fb';
    imgEl.style.boxShadow = '0 0 80px rgba(255,0,251,0.9), 0 0 150px rgba(255,0,251,0.5)';
    imgEl.style.width = '160px'; imgEl.style.height = '224px'; imgEl.style.borderWidth = '3px';
    labelEl.style.color = '#ff00fb'; labelEl.innerText = '★ MEGA DRAW! ★';
    labelEl.style.fontSize = '1.3rem'; labelEl.style.textShadow = '0 0 20px #ff00fb, 0 0 40px #ff00fb';
    nameEl.style.fontSize = '1.2rem';
  } else {
    imgEl.style.borderColor = '#00ff88';
    imgEl.style.boxShadow = '0 0 30px rgba(0,255,136,0.6)';
    imgEl.style.width = '100px'; imgEl.style.height = '140px'; imgEl.style.borderWidth = '2px';
    labelEl.style.color = '#00ff88'; labelEl.innerText = 'DRAW!';
    labelEl.style.fontSize = '0.8rem'; labelEl.style.textShadow = '';
    nameEl.style.fontSize = '1rem';
  }

  // バトルの途中（黒い背景 _combat-backdrop z-index:46999 が出ている間）のドローは、その上に出す。
  // ピヨモン P-002「バトルで相手のデジモンだけを消滅させたとき【1ドロー】」で、ドロー演出が背景の下に隠れて
  // 真っ黒な画面になっていた
  const _bd = document.getElementById('_combat-backdrop');
  overlay.style.zIndex = (_bd && _bd.style.display !== 'none') ? '47500' : '46000';
  overlay.style.display = 'flex';

  if (isLv6Plus) {
    // ===== 前兆演出（暗転→振動→光の筋→「...!?」→パルスリング）→ カード登場 =====
    overlay.style.background = 'rgba(0,0,0,0.97)';
    const premon = document.getElementById('draw-premonition');
    const streak1 = document.getElementById('draw-light-streak1');
    const streak2 = document.getElementById('draw-light-streak2');
    const prText = document.getElementById('draw-premonition-text');
    const pulseRing = document.getElementById('draw-pulse-ring');
    const shakeLayer = document.getElementById('draw-shake-layer');

    if (premon) {
      premon.style.display = 'block';
      // Phase1: 画面振動（0～800ms）
      shakeLayer.style.animation = 'megaDrawShake 0.3s ease infinite';
      // Phase2: 光の筋が横切る（200ms, 500ms）
      setTimeout(() => { streak1.style.animation = 'megaDrawLightStreak 0.4s ease forwards'; }, 200);
      setTimeout(() => { streak2.style.animation = 'megaDrawLightStreak 0.35s ease forwards'; }, 500);
      // Phase3: 「...!?」テキスト（400ms）
      setTimeout(() => { prText.style.opacity = '1'; }, 400);
      // Phase4: パルスリング（700ms）
      setTimeout(() => { pulseRing.style.animation = 'megaDrawPulseRing 0.5s ease-out forwards'; }, 700);
      // Phase5: 振動停止、前兆消去、カード登場へ（1200ms）
      setTimeout(() => {
        shakeLayer.style.animation = '';
        prText.style.opacity = '0';
        premon.style.display = 'none';
        streak1.style.animation = ''; streak2.style.animation = ''; pulseRing.style.animation = '';
        // カード登場
        labelEl.style.opacity = '1';
        setTimeout(() => {
          imgEl.style.opacity = '1';
          imgEl.style.transform = 'translateY(0) scale(1.2)';
          imgEl.style.transition = 'opacity 0.4s, transform 0.5s cubic-bezier(0.2,0.8,0.2,1)';
        }, 100);
        setTimeout(() => { imgEl.style.transform = 'translateY(0) scale(1)'; nameEl.style.opacity = '1'; }, 500);
        setTimeout(() => {
          imgEl.style.boxShadow = '0 0 100px rgba(255,0,251,1), 0 0 200px rgba(255,0,251,0.6)';
          setTimeout(() => { imgEl.style.boxShadow = '0 0 80px rgba(255,0,251,0.9), 0 0 150px rgba(255,0,251,0.5)'; }, 200);
        }, 800);
      }, 1200);
    }
    setTimeout(async () => {
      await _maybeWaitTutorialDrawInterrupt();
      const dismiss = () => {
        overlay.style.display = 'none'; overlay.style.background = ''; imgEl.style.transition = '';
      };
      if (!options || !options.deferDismiss) dismiss();
      callback && callback(dismiss);
    }, 4200);
  } else {
    // ===== 通常ドロー =====
    overlay.style.background = 'rgba(0,0,0,0.85)';
    setTimeout(() => { imgEl.style.opacity = '1'; imgEl.style.transform = 'translateY(0)'; labelEl.style.opacity = '1';
      setTimeout(() => { nameEl.style.opacity = '1'; }, 200);
    }, 100);
    setTimeout(async () => {
      await _maybeWaitTutorialDrawInterrupt();
      const dismiss = () => {
        overlay.style.display = 'none'; overlay.style.background = '';
      };
      if (!options || !options.deferDismiss) dismiss();
      callback && callback(dismiss);
    }, (options && options.fast && !_isTut()) ? 800 : 1300);
  }
}

// チュートリアルで on_draw 割り込みブロックがあればドロー演出維持のまま await
async function _maybeWaitTutorialDrawInterrupt() {
  const runner = (typeof window !== 'undefined') ? window._tutorialRunner : null;
  if (!runner || !runner.active) return;
  try { await runner.checkInterrupt('on_draw'); } catch (e) {}
}

// ===== オンラインターン色 =====

// 先攻=シアン、後攻=ピンク（_isFirstPlayer はゲーム開始時に設定）
let _isFirstPlayer = true;

export function setFirstPlayer(isFirst) { _isFirstPlayer = isFirst; }

export function getMyTurnColor() {
  if (!_onlineMode) return '#00fbff';
  return _isFirstPlayer ? '#00fbff' : '#ff00fb';
}

export function getOppTurnColor() {
  if (!_onlineMode) return '#ff00fb';
  return _isFirstPlayer ? '#ff00fb' : '#00fbff';
}

// ===== プレイヤーターン開始 =====

export function startPlayerTurn(sub) {
  bs.isPlayerTurn = true; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn);
  showYourTurn('自分のターン開始', typeof sub === 'string' ? sub : '', '#00fbff', async () => {
    // チュートリアル: プレイヤーターンの AIスクリプト (block/select_target 意図セット)
    //   通算ターン番号 = 2 * bs.turn - 1 (プレイヤー N 回目 = 2N-1)
    const runner = window._tutorialRunner;
    if (runner && runner.active && runner.opponentScriptRunner) {
      const turnNumber = Math.max(1, 2 * ((bs && bs.turn) || 1) - 1);
      await new Promise(res => runner.opponentScriptRunner.runPhase(turnNumber, 'player_pre', res));
    }
    // チュートリアル割り込み: 自分のターン開始
    if (window._tutorialRunner && window._tutorialRunner.active) {
      await window._tutorialRunner.checkInterrupt('turn_start_self');
    }
    _hooks.checkTurnStartEffects('player', () => {
      // 両サイドの永続効果を再計算
      _hooks.applyPermanentEffects('player');
      _hooks.applyPermanentEffects('ai');
      renderAll();
      setTimeout(() => startPhase('unsuspend'), _gap(100, 300));
    });
  });
}

/**
 * ゲーム開始直後の初回ターン開始（先攻表示付き）
 */
export function startFirstTurn() {
  console.log('[診断] startFirstTurn called @', new Date().toISOString(), 'runner=', !!window._tutorialRunner, 'opponentScriptRunner=', !!window._tutorialRunner?.opponentScriptRunner);
  bs.isPlayerTurn = true; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn);
  showYourTurn('自分のターン開始', '【先攻プレイヤー】', '#00fbff', async () => {
    console.log('[診断] startFirstTurn showYourTurn cb @', new Date().toISOString(), 'opponentScriptRunner=', !!window._tutorialRunner?.opponentScriptRunner);
    // チュートリアル: プレイヤーターンの AIスクリプト (block/select_target 意図セット)
    //   通算ターン番号 = 2 * bs.turn - 1 (プレイヤー N 回目 = 2N-1)
    const runner = window._tutorialRunner;
    if (runner && runner.active && runner.opponentScriptRunner) {
      const turnNumber = Math.max(1, 2 * ((bs && bs.turn) || 1) - 1);
      await new Promise(res => runner.opponentScriptRunner.runPhase(turnNumber, 'player_pre', res));
    }
    // チュートリアル割り込み: 自分のターン開始（初回）
    if (window._tutorialRunner && window._tutorialRunner.active) {
      await window._tutorialRunner.checkInterrupt('turn_start_self');
    }
    _hooks.checkTurnStartEffects('player', () => {
      _hooks.applyPermanentEffects('player');
      _hooks.applyPermanentEffects('ai');
      renderAll();
      // チュートリアル: initialPhase が指定されていれば該当フェーズから開始
      //   先攻1ターン目の draw スキップ処理を回避するため main 指定時は isFirstTurn も切る
      const initPhase = bs._tutorialInitialPhase;
      bs._tutorialInitialPhase = null;
      if (initPhase) {
        if (initPhase === 'main' || initPhase === 'breed') bs.isFirstTurn = false;
        setTimeout(() => startPhase(initPhase), 300);
      } else {
        setTimeout(() => startPhase('unsuspend'), _gap(100, 300));
      }
    });
  });
}

// ===== フェーズ進行 =====

export async function startPhase(phase) {
  bs.phase = phase;
  if (_onlineMode && _sendStateSync) { _sendStateSync(); }
  if (_onlineMode && _sendCommand) { _sendCommand({ type: 'phase', phase }); }

  const info = PHASE_NAMES[phase];

  // チュートリアル: フェーズ変更通知（指差し表示/非表示制御用）
  const runner = (typeof window !== 'undefined') ? window._tutorialRunner : null;
  if (runner && runner.active && typeof runner.onPhaseChange === 'function') {
    try { runner.onPhaseChange(phase); } catch (e) {}
  }

  // チュートリアル: 成功演出が残っていれば必ず終わってからフェーズアニメへ
  // （GREAT! とフェーズ名アニメが被るのを防ぐ）
  if (typeof window !== 'undefined' && window._tutorialAwaitSuccess) {
    try { await window._tutorialAwaitSuccess(); } catch (_) {}
  }

  // チュートリアル: フェーズ進行は「アナウンス演出 → 説明ポップ(次へ待ち) → execPhase」の順
  //   notifyPhaseChange は内部で
  //     1) showPhaseGuide=true なら説明ポップアップ表示（await で次へ待ち）
  //     2) flow に該当フェーズのブロックがあればステップブロックを発火
  const isTutorial = runner && runner.active && typeof runner.notifyPhaseChange === 'function';

  if (isTutorial) {
    if (info) {
      // アナウンス演出 → 完了後にポップ → ポップ閉じてから execPhase
      showPhaseAnnounce(`${info.icon} ${info.name}`, PHASE_COLORS[phase], () => {
        runner.notifyPhaseChange(phase).then(() => execPhase(phase));
      });
    } else {
      runner.notifyPhaseChange(phase).then(() => execPhase(phase));
    }
  } else {
    if (!info) { execPhase(phase); return; }
    // 先攻1ターン目はドローが無いので、フェイズ名と一緒に知らせる（以前の「スキップ！」の代わり）
    const _noDraw = phase === 'draw' && bs.isFirstTurn && bs.turn <= 1;
    showPhaseAnnounce(`${info.icon} ${info.name}` + (_noDraw ? '（先攻1ターン目はドローなし）' : ''), PHASE_COLORS[phase], () => execPhase(phase), { phase, ms: _noDraw ? 1100 : 0 });
  }
}

function execPhase(phase) {
  if (phase === 'unsuspend') execUnsuspend();
  else if (phase === 'draw') execDraw();
  else if (phase === 'breed') execBreed();
  else if (phase === 'main') execMain();
}

// ----- アクティブフェイズ -----

// テキストの各行で、行頭から続く【…】の並びに【kw】があるか（文が始まったらそこで打ち切る）
function _leadingKeywordHas(text, kw) {
  return String(text || '').split(/\r?\n/).some(line => {
    const m = /^\s*((?:【[^】]*】\s*)+)(.*)$/.exec(line);
    if (!m) return false;
    if (/^\s*を/.test(m[2])) return false;
    return m[1].indexOf('【' + kw + '】') >= 0;
  });
}

// ≪再起動≫判定: _permEffects.reboot or buffs[keyword_reboot] or キーワード欄/効果テキスト
function _hasReboot(c) {
  if (!c) return false;
  if (c._permEffects && c._permEffects.reboot) return true;
  if (c.buffs && c.buffs.some(b => b.type === 'keyword_reboot')) return true;
  // 効果テキストの行頭に並ぶキーワード（例「【Sアタック+1】【再起動】【ブロッカー】」）に【再起動】がある＝自身が持つ。
  // 「〜は【再起動】を得る」（ST5-12）・「【再起動】を持つ間」（BT2-005）のような文中の記述や、キーワード欄（記述があるだけでも入る）は見ない
  if (_leadingKeywordHas(c.effect, '再起動')) return true;
  if (Array.isArray(c.stack) && c.stack.some(s => s && !s._faceDown && _leadingKeywordHas(s.evoSourceEffect, '再起動'))) return true;
  // 進化元のレシピ passive に reboot がある場合
  if (Array.isArray(c.stack)) {
    for (const s of c.stack) {
      if (!s || !s.recipe) continue;
      try {
        const raw = typeof s.recipe === 'string' ? s.recipe.replace(/[\x00-\x1F\x7F]/g, '') : s.recipe;
        const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
        // 進化元として持つときは evo_source.passive のみ参照（本体 passive にフォールバックしない）。
        // 本体の passive は「そのカードがメインで居るとき」限定の効果のため。
        const passives = r.evo_source && r.evo_source.passive;
        if (Array.isArray(passives) && passives.some(p => (p && (p.flag === 'reboot' || p === 'reboot')))) return true;
      } catch(_) {}
    }
  }
  return false;
}

// 自分のターンの始まりに、バトルエリアに置かれたオプションの「置かれたターン」の印を外す（≪ディレイ≫は置かれたターンには
// 使えない。公式 16-17-3）。以前はターン数（bs.turn）で比べていたが、オンラインでは bs.turn が増えないため、
// 次の自分のターンになっても「置かれたターン」のままで【メイン】【ディレイ】を使えなかった（レッド・メモリーブースト‼ P-035）
function _clearPlacedTurnMarks(player) {
  [...(player.tamerArea || []), ...(player.battleArea || [])].forEach(c => { if (c && c._placedTurnKey) delete c._placedTurnKey; });
}

function execUnsuspend() {
  _clearPlacedTurnMarks(bs.player);
  // 再起動判定の前に永続効果を再評価（直前の付与状態を確実に反映）
  try { _applyPermanent(bs, 'player', { bs, side: 'player' }); _applyPermanent(bs, 'ai', { bs, side: 'ai' }); } catch(_) {}
  // 育成エリアのデジモンも対象（【トレーニング】は育成エリアでもレストする）
  const hasRested = bs.player.battleArea.some(c => c && c.suspended && !c.cantBeActive)
    || bs.player.tamerArea.some(c => c && c.suspended)
    || !!(bs.player.ikusei && bs.player.ikusei.suspended);

  // ≪再起動≫: 相手のアクティブフェイズでもアクティブになる
  // 自分(プレイヤー)のアクティブフェイズで、相手(AI)側の再起動持ちカードもアクティブにする
  // オンラインの場合、bs.ai は相手の自カード視点なので fx_remoteSuspend で同期する
  bs.ai.battleArea.forEach((c, idx) => {
    if (c && c.suspended && _hasReboot(c)) {
      c.suspended = false;
      addLog('🔄 【再起動】「' + c.name + '」がアクティブに');
      // オンラインでは相手の本体カードもアクティブにするため通知
      if (typeof window !== 'undefined' && window._isOnlineMode && window._isOnlineMode() && window._onlineSendCommand) {
        try {
          window._onlineSendCommand({
            type: 'fx_remoteSuspend',
            targetIdx: idx,
            targetName: c.name || '',
            suspended: false,
          });
        } catch(_) {}
      }
    }
  });

  // prevent_unsuspend バフを持つカードは suspend 解除をスキップ（バフは本フェーズ後失効）
  const _hasPreventUnsuspend = (c) => !!(c && Array.isArray(c.buffs)
    && c.buffs.some(b => b && b.type === 'prevent_unsuspend'));

  // 「次のアクティブフェイズで全デジモンがアクティブにならない」継続効果フラグ。
  // 効果適用後にレストしたデジモンも含め、本フェーズの解除を丸ごとスキップする。
  const _skipAllUnsuspend = !!(bs._skipUnsuspend && bs._skipUnsuspend.player);
  // 相手の効果なら { src: 効果の側, type: 種別 }。その効果を受けないカードはアクティブになる
  const _skipAllSrc = (_skipAllUnsuspend && typeof bs._skipUnsuspend.player === 'object') ? bs._skipUnsuspend.player : null;
  const _skipAllHits = (c) => _skipAllUnsuspend && !(_skipAllSrc && typeof window !== 'undefined' && typeof window._isImmuneFrom === 'function'
    && window._isImmuneFrom(c, _skipAllSrc.src, _skipAllSrc.type === 'any' ? undefined : _skipAllSrc.type));
  if (_skipAllUnsuspend) {
    bs._skipUnsuspend.player = false;
    addLog('🔒 アクティブフェイズ: 全デジモンがアクティブにならない');
    if (typeof window !== 'undefined' && window._isOnlineMode && window._isOnlineMode() && window._onlineSendCommand) {
      try { window._onlineSendCommand({ type: 'fx_preventUnsuspendAll', side: 'player', clear: true }); } catch (_) {}
    }
  }

  if (hasRested) {
    const _onActiveCards = [];
    bs.player.battleArea.forEach(c => {
      if (c) {
        if (!c.cantBeActive && !_hasPreventUnsuspend(c) && !_skipAllHits(c)) {
          if (c.suspended) _onActiveCards.push(c);
          c.suspended = false;
        }
        c.summonedThisTurn = false; c._usedEffects = [];
      }
    });
    // テイマーも「アクティブにならない」（prevent_unsuspend）を持つ間はレストのまま（ロゼモン：バーストモード BT26-050
    // 「相手のデジモン/テイマー2体はアクティブにならない」）
    bs.player.tamerArea.forEach(c => {
      if (c) { if (!c.cantBeActive && !_hasPreventUnsuspend(c) && !_skipAllHits(c)) c.suspended = false; c._usedEffects = []; c.summonedThisTurn = false; }
    });
    // 育成エリアのデジモンもアクティブにする（【トレーニング】でレストしたもの）
    { const _ik = bs.player.ikusei; if (_ik) { if (!_ik.cantBeActive && !_hasPreventUnsuspend(_ik) && !_skipAllUnsuspend) _ik.suspended = false; _ik._usedEffects = []; _ik.summonedThisTurn = false; } }
    // prevent_unsuspend バフを本フェーズ（＝このプレイヤーのアクティブフェイズ）で失効。
    // 「次のアクティブフェイズではアクティブにならない」効果は、その対象カードの
    // 持ち主のアクティブフェイズで1回スキップした後に消費される。execUnsuspend は
    // 自分(player)のアクティブフェイズなので、player 側のカードから除去する。
    // 「相手のターン終了まで」等の期間つき（dur_next_opp_turn 等）は、このターンの終了まで効果が続くので消さない
    // （以前は期間に関係なく消していて、相手のターンになると「アクティブにならない」の印が外れていた）。
    // 期間を持たない「次のアクティブフェイズでアクティブにならない」だけを、ここで使い切る
    const _turnBound = (d) => /^dur_(this_turn|next_opp_turn|next_own_turn)$/.test(String(d || ''));
    [...bs.player.battleArea, ...(bs.player.tamerArea || [])].forEach(c => {
      if (c && Array.isArray(c.buffs)) {
        c.buffs = c.buffs.filter(b => !(b && b.type === 'prevent_unsuspend' && !_turnBound(b.duration)));
      }
    });
    addLog('🔄 アクティブフェイズ完了');
    renderAll();
    // on_active 誘発: アクティブフェイズでアクティブになったカード1枚ずつ発火
    const _fireOnActiveSeq = (cards, idx, done) => {
      if (idx >= cards.length) { done(); return; }
      const te = window._triggerEffectFn;
      if (te) {
        bs._onActivePhase = 'unsuspend';
        te('on_active', cards[idx], 'player', null, () => {
          delete bs._onActivePhase;
          _fireOnActiveSeq(cards, idx + 1, done);
        });
      } else {
        _fireOnActiveSeq(cards, idx + 1, done);
      }
    };
    _fireOnActiveSeq(_onActiveCards, 0, () => {
      setTimeout(() => startPhase('draw'), _gap(200, 500));
    });
  } else {
    // レスト無しでもリセットは実行
    bs.player.battleArea.forEach(c => { if (c) { c.summonedThisTurn = false; c._usedEffects = []; } });
    bs.player.tamerArea.forEach(c => { if (c) { c.suspended = false; c.summonedThisTurn = false; } });
    // 育成エリアに登場したデジモンも、次の自分のターンには「登場したターン」ではなくなる（公式Q2568。以前は育成エリアだけ印が残り、
    // 前のターンに育成エリアへ登場したデジモンが、バトルエリアへ移動してもアタックできなかった）
    if (bs.player.ikusei) { bs.player.ikusei.summonedThisTurn = false; bs.player.ikusei._usedEffects = []; }
    renderAll();
    _skipThen('🔄 アクティブフェイズ スキップ！', () => {
      addLog('🔄 アクティブフェイズ スキップ');
      setTimeout(() => startPhase('draw'), _gap(50, 300));
    });
  }
}

// ----- ドローフェイズ -----

function execDraw() {
  // 先攻1ターン目はドローなし
  if (bs.isFirstTurn && bs.turn <= 1) {
    bs.isFirstTurn = false;
    _skipThen('🃏 ドローフェイズ スキップ！（先攻1ターン目）', () => {
      addLog('🃏 先攻1ターン目：ドローなし');
      setTimeout(() => startPhase('breed'), _gap(50, 300));
    });
    return;
  }

  if (bs.player.deck.length > 0) {
    doDraw('player', 'ドロー', () => {
      setTimeout(() => startPhase('breed'), _gap(100, 300));
    }, { fast: true });
  } else {
    _hooks.onDeckOut();
    return;
  }
}

// ----- 育成フェイズ -----

function execBreed() {
  const hasTama = bs.player.tamaDeck && bs.player.tamaDeck.length > 0;
  const iku = bs.player.ikusei;
  // 孵化できるのは育成エリアが空いているときだけ。移動できるのは Lv.3 以上のデジモンがいるときだけ
  // （12/6。以前はデジタマデッキが残っていれば、孵化した Lv.2 が育成エリアにいて何もできないときも止まっていた）
  const canHatch = hasTama && !iku;
  const _ikuLv = iku ? parseInt(iku.level, 10) : NaN;
  const canMove = !!iku && !(_ikuLv <= 2);
  // チュートリアル中は自動スキップしない（指示を表示するため）
  const isTutorial = window._tutorialRunner && window._tutorialRunner.active;
  if (!canHatch && !canMove && !isTutorial) {
    addLog('🥚 育成フェイズ スキップ（' + (iku ? '育成エリアのデジモンが Lv.3 未満で移動できない' : 'デジタマなし') + '）');
    setTimeout(() => startPhase('main'), _gap(100, 300));
    return;
  }

  addLog('🥚 育成フェイズ');
  // 育成フェイズでできるのは「孵化」「移動」のどちらか1つだけ（公式ルール）。行ったら印を立て、もう一方はできなくする
  bs._breedActed = false;
  const actionBar = document.getElementById('breed-action-bar');
  if (actionBar) {
    actionBar.innerHTML = '<button id="breed-skip-btn" class="a-btn a-btn-cyan" onclick="skipBreedPhase()" style="width:100%;">何もしない → メインフェイズへ</button>';
    actionBar.style.display = 'block';
  }
  const ikuEl = document.getElementById('pl-iku-slot');
  if (ikuEl) ikuEl.classList.add('breed-hover-active');
  renderAll();
  // チュートリアルUI制御の再適用（breed-skip-btn が今生成されたため）
  if (typeof window._tutorialReapplyUiControl === 'function') {
    try { window._tutorialReapplyUiControl(); } catch (e) {}
  }
  // プレイヤーの操作を待つ（孵化/移動/パス）
}

export function exitBreedPhase() {
  const actionBar = document.getElementById('breed-action-bar');
  if (actionBar) actionBar.style.display = 'none';
  const ikuEl = document.getElementById('pl-iku-slot');
  if (ikuEl) {
    ikuEl.classList.remove('breed-hover-active');
    ikuEl.style.border = ''; ikuEl.style.boxShadow = '';
    ikuEl.onclick = null; ikuEl.ontouchstart = null; ikuEl.ontouchend = null;
  }
}

export function breedActionDone() {
  renderAll();
  exitBreedPhase();
  setTimeout(() => startPhase('main'), _gap(150, 600));
}

export function skipBreedPhase() {
  // 続けて押されても1回だけ進む（表示を挟まずにボタンを消すので、2回目は押せない）
  if (!_isTut()) exitBreedPhase();
  _skipThen('🥚 育成フェイズ スキップ！', () => {
    addLog('🥚 育成フェイズをスキップ');
    breedActionDone();
  });
}

// ----- メインフェイズ -----

function execMain() {
  exitBreedPhase();
  addLog('⚡ メインフェイズ');
  renderAll();
  // 【自分のメインフェイズ開始時】(on_main_phase_start) 発火
  _hooks.fireOnMainPhaseStartTriggers('player', () => {
    renderAll();
    // 【相手のメインフェイズ開始時】(on_opp_main_phase_start): 自分のターンが始まったので
    // 相手側の盤面（AI）が反応する
    _hooks.fireOnOppMainPhaseStartTriggers('player', () => {
      renderAll();
      // メインフェイズ開始時の効果で「このデジモンでアタックする」（効果で与えられたものを含む。ベアキャットモン＆
      // ペネトレイトブロウ BT26-057）は、効果の処理が終わってから行う（保留していたアタックをここで宣言する。
      // 以前は対象を選んだあと保留したまま、アタックせずに終わっていた）
      if (((Array.isArray(bs._pendingEffectAttacks) && bs._pendingEffectAttacks.length > 0) || (Array.isArray(bs._heldAttackResumes) && bs._heldAttackResumes.length > 0))
          && typeof window._runPendingEffectAttack === 'function') {
        window._runPendingEffectAttack(bs, () => { renderAll(); });
      }
    });
  });
  // プレイヤーの操作を待つ（登場/進化/アタック/ターン終了）
}

// ----- オンライン: ターンを渡した側の切り替え -----
// 「自分のターン終了」と「相手のターン」を1回の表示にまとめた（12/26）ので、表示の終わりではなく、相手の端末でターンが始まったとき
// （turnStarted）に isPlayerTurn を切り替える。相手の「相手のターン終了時」の効果の間は、まだこちらのターンとして扱う。
// 知らせが届かないとき（相手が読み込み直した・古い版）は、今までと同じ 1.8 秒で切り替える
let _turnPassFn = null;
function _armTurnPass() {
  const gen = window._battleGen;
  const fn = () => {
    if (_turnPassFn !== fn) return;
    _turnPassFn = null;
    if (bs._battleAborted || window._battleGen !== gen) return;
    bs.isPlayerTurn = false; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn); bs._oppPhase = null; bs._usedLimits = {}; // 【ターンに1回】等の使用回数は相手のターンになったらリセット（オンラインでは相手のターン開始で自分の分がリセットされていなかった）
    // ターン中アタック回数のリセット
    bs._currentTurnAttackCount = 0;
    bs._evolveCountThisTurn = 0;
  };
  _turnPassFn = fn;
  setTimeout(fn, 1800);
}
// 相手の端末から「ターンを始めた」と届いた（battle-online.js turnStarted / phase）
if (typeof window !== 'undefined') window._oppTurnStartedNow = () => { if (_turnPassFn) _turnPassFn(); };

// ===== 手動ターン終了 =====

// ターン終了時メモリー変動（memory_plus の revert_at_turn_end 等）を
// 確定後の bs.memory に適用してキューをクリアする。
// グラビティブレス「このターン終了時メモリー-2」等、ターン終了時に
// bs.memory が固定値へ上書きされた後で変動を反映させるために使う。
function applyTurnEndMemoryShift() {
  if (bs._turnEndMemoryShift) {
    bs.memory += bs._turnEndMemoryShift;
    addLog('💎 ターン終了時メモリー変動 ' + (bs._turnEndMemoryShift > 0 ? '+' : '') + bs._turnEndMemoryShift);
    bs._turnEndMemoryShift = 0;
  }
}

// 公式ルール 6-6-4「ターン終了時にメモリーが0以上になった場合、ターン終了にはならず、そのフェイズのままです」。
// 【ターン終了時】の効果・「このターン終了時、〜する」の予約（メモリーの変動 _turnEndMemoryShift も）を全て処理した後に見る
// （ルーチェモンを【自分のターン終了時】で進化させ、或馬読尊 EX11-067 の「メモリー+1」2枚でメモリー0に戻ったのに、
// 相手のターンになっていた）。チュートリアルは説明の順番どおりに進めるので対象外
function _turnStaysAtEnd() {
  return !_isTut() && !bs._battleAborted && (bs.memory + (bs._turnEndMemoryShift || 0)) >= 0;
}
function _continuePlayerTurn() {
  applyTurnEndMemoryShift();
  bs._endingTurn = false;
  bs._autoTurnEnding = false;
  bs._pendingTurnEnd = false;
  bs._endTurnTok = null; // 続けた後に、前のターン終了の処理が動き出さないように
  updateMemGauge();
  addLog('💾 ターン終了時の処理の後、メモリーが' + bs.memory + 'なので、ターンは終わらず続く');
  if (_onlineMode) {
    if (_sendMemoryUpdate) _sendMemoryUpdate();
    if (_sendCommand) _sendCommand({ type: 'turn_continue', memory: bs.memory });
    if (_sendStateSync) _sendStateSync();
  }
  renderAll();
  showYourTurn('自分のターン続行', 'メモリーが' + bs.memory + 'に戻ったので、ターンは終わりません', '#00fbff', () => {
    // メインフェイズの前に「ターン終了」を押していたときは、メインフェイズへ
    if (bs.isPlayerTurn && bs.phase !== 'main') startPhase('main');
  });
}
// AI対戦・テスト画面: CPU のカードの「相手のターン終了時」効果（場・表向きのセキュリティ/トラッシュのゾーン効果。レイヴモン BT26-082 等）
async function _fireAiOppTurnEnd() {
  if (_isTut()) return;
  try {
    const te = window._triggerEffectFn;
    const anyAi = (bs.ai.battleArea || []).find(c => c) || (bs.ai.tamerArea || []).find(c => c) || null;
    if (te) await new Promise(res => te('on_opp_turn_end', anyAi, 'ai', null, res));
  } catch (_) {}
}
// オンライン: 自分のターン終了時の処理が終わった後、ターンを渡すか続けるかを決める。end(oppEndDone): 渡すときの続き。
// メモリーが0以上に戻っていても、相手の【相手のターン終了時】【お互いのターン終了時】は既に誘発している（公式ルール 15-8-3-6）ので、
// 先に相手の端末で発揮してもらってから決める（oppEndDone: 発揮済みなので、ターンを渡すときに重ねて発揮しない）
function _endOrContinueOnline(end) {
  if (!_turnStaysAtEnd()) { end(false); return; }
  if (_sendMemoryUpdate) _sendMemoryUpdate();
  const decide = () => {
    if (bs._battleAborted) return;
    if (_turnStaysAtEnd()) _continuePlayerTurn(); else end(true);
  };
  if (typeof window._requestOppTurnEndEffects === 'function') window._requestOppTurnEndEffects(decide); else decide();
}

// AI対戦・テスト画面: ターン終了の処理中にもう一度ボタンを押されたとき。処理中なら何もしない。
// 何も動いていない（効果・アタック・選択のどれも無い）状態が5秒続いたら、処理が途中で止まったものとして、ターン終了をやり直す
let _stuckTurnEndTimer = null;
let _redoTurnEnd = false; // 止まっていたターン終了のやり直し中（メモリーを相手側の3にし直さない）
function _watchStuckTurnEnd() {
  if (_onlineMode || _stuckTurnEndTimer || !bs._endingTurn) return;
  const gen = window._battleGen, tok = bs._endTurnTok;
  let idleSince = 0;
  const tick = () => {
    _stuckTurnEndTimer = null;
    if (window._battleGen !== gen || !bs.isPlayerTurn || !bs._endingTurn || bs._endTurnTok !== tok) return;
    const busy = _isTurnEndBlocked() || !!(window._isEffectRunning && window._isEffectRunning());
    if (busy) idleSince = 0; else if (!idleSince) idleSince = Date.now();
    if (idleSince && Date.now() - idleSince >= 5000) {
      console.warn('[onEndTurn] ターン終了の処理が止まっているので、やり直す');
      bs._endingTurn = false;
      _redoTurnEnd = true;
      try { onEndTurn(); } finally { _redoTurnEnd = false; }
      return;
    }
    _stuckTurnEndTimer = setTimeout(tick, 300);
  };
  _stuckTurnEndTimer = setTimeout(tick, 300);
}

export function onEndTurn() {
  if (!bs.isPlayerTurn || bs._turnPassed) return;
  // オンラインの、最初のターンが始まる前（マリガン・セキュリティの配布中。bs._preGame）はターンを終了しない
  // （2戦目のマリガン中に先攻のターンが終わり、後攻のターンが始まっていた）
  if (bs._preGame) { console.warn('[onEndTurn] 最初のターンの前なので終了しない'); return; }
  // メモリーが相手側に移ったことによる自動のターン終了の処理中なら、ボタンでは終了しない（二重に endTurn を送らない）
  if (bs._autoTurnEnding || bs._endingTurn) { _watchStuckTurnEnd(); return; }
  // 効果の処理中（カードの選択画面を開いている間も含む）なら、終わってからターン終了に進む
  // （効果の途中で【自分のターン終了時】の順番選択等が重なって出ないように）
  if (window._isEffectRunning && window._isEffectRunning()) {
    if (onEndTurn._waiting) return;
    onEndTurn._waiting = true;
    addLog('⏳ 効果の処理が終わってからターンを終了します');
    const _gen = window._battleGen;
    const t = () => {
      if (window._battleGen !== _gen || !bs.isPlayerTurn) { onEndTurn._waiting = false; return; } // 次のバトルになった／待っている間に自分のターンが終わった
      if (window._isEffectRunning && window._isEffectRunning()) { setTimeout(t, 300); return; }
      onEndTurn._waiting = false;
      onEndTurn();
    };
    setTimeout(t, 300);
    return;
  }
  exitBreedPhase();

  if (_onlineMode) {
    // ターン終了処理中の二重押し防止（【自分のターン終了時】効果の解決待ちの間もボタンは押せるため）
    if (bs._endingTurn) return;
    bs._endingTurn = true;
    if (!_redoTurnEnd) bs.memory = -3; // 止まっていた処理のやり直しなら、効果で増減した後のメモリーのまま
    updateMemGauge();
    // 相手の端末にも先に知らせる（ターン終了時の効果の間に相手から返ってくる memory_update が、終了前の値に戻してしまい、
    // 相手のターンがメモリーマイナスで始まることがあった）
    if (_sendMemoryUpdate) _sendMemoryUpdate();
    // 相手の端末で処理中の効果（消滅時効果等）が全て終わってから、ターン終了の処理に進む
    const _waitIdle = (cb) => (window._waitRemoteIdle ? window._waitRemoteIdle(cb) : cb());
    // 【自分のターン終了時】効果（≪急襲≫「自分のターン終了時、このデジモンでアタックできる」等）を
    // 解決してから相手にターンを渡す。以前はオンラインの手動ターン終了だけこの発火が無く、
    // 急襲（クロノモン：ホーリーモード BT26-016）等が発動しなかった
    _waitIdle(() => _hooks.checkTurnEndEffects(() => _waitIdle(() => _processBurstEvolvePendingDiscard(bs, 'player', () => _endOrContinueOnline((oppEndDone) => {
    bs._endingTurn = false;
    applyTurnEndMemoryShift();
    // ターンを相手に渡した印（「相手のターン」表示が終わって isPlayerTurn が false になるまでの間に、メモリーが相手側の
    // ままなのを見た自動ターン終了の見張り等が、もう一度ターン終了時の効果を始めないように）
    bs._turnPassed = true;
    updateMemGauge();
    // オンライン: 相手のターンが始まるので、自分のカードの【相手のターン開始時】をここで発揮する（相手の端末は
    // 相手のカードの【自分のターン開始時】だけを発揮する。クオンタモン LM-020）。
    // 発揮し終えてから相手にターンを渡す（以前は先に渡していたので、カテゴリーを選んでいる間に相手の端末でアクティブフェイズ・
    // 育成フェイズ…と進んでいた）
    let _endSent = false; const _sendEndTurn = () => { if (_endSent) return; _endSent = true; if (_sendCommand) _sendCommand({ type: 'endTurn', memory: bs.memory, oppEndDone: !!oppEndDone }); };
    if (_onlineMode && window._fireOppTurnStart) window._fireOppTurnStart('player', _sendEndTurn); else _sendEndTurn();
    // プレイヤーのターン終了 → endingSide='player'
    _hooks.expireBuffs('dur_this_turn', null, 'player');
    _hooks.expireBuffs('dur_next_opp_turn', null, 'player');
    _hooks.expireBuffs('dur_next_own_turn', null, 'player');
    _hooks.expireBuffs('permanent', 'player');
    // バースト進化の保留処理は、相手にターンを渡す前（上の _processBurstEvolvePendingDiscard）で済ませている
    // ≪再起動≫: 相手のアクティブフェイズで自分の本体側カードをアクティブにする
    // (相手側マシンからは fx_remoteSuspend が来るが、テスト/scripted opp 環境のため
    //  自分側でもローカルに活性化しておく)
    bs.player.battleArea.forEach((c, idx) => {
      if (c && c.suspended && _hasReboot(c)) {
        c.suspended = false;
        addLog('🔄 【再起動】「' + c.name + '」がアクティブに（相手のアクティブフェイズ）');
      }
    });
    renderAll();
    _armTurnPass();
    showYourTurn('相手のターン', '自分のターン終了 ▶ 🎮 相手の操作待ち', '#ff00fb', () => {
      addLog('⏳ 相手のターン（操作待ち）');
    });
    })))));
    return;
  }

  // AI対戦・テスト画面
  // ターン終了の処理中の印（オンラインと同じ）。以前は付けていなかったので、ボタンを2回押す（または【自分のターン終了時】の
  // アタックの演出中にもう一度押す）と、終わった後に【自分のターン終了時】の効果がもう一度始まり、トラッシュに2枚ある
  // パラダイスロスト EX10-071 で2回アタックできてしまっていた。処理中にメモリーが相手側へ移ったときの自動のターン終了も二重に動いていた
  const _endTok = bs._endTurnTok = {};
  if (!_isTut()) {
    bs._endingTurn = true;
    // パスの宣言: 【ターン終了時】の効果より先に、メモリーが相手側の3になる（公式ルール 6-5-1-7-1。オンラインと同じ）。
    // 以前は効果を処理した後に3にしていたので、ターン終了時の効果で増減したメモリーが捨てられていた
    if (!_redoTurnEnd) { bs.memory = -3; updateMemGauge(); }
  }
  _hooks.checkTurnEndEffects(async () => {
    if (bs._endTurnTok !== _endTok) return; // 止まっていた処理をやり直した後（または次のバトル）に、前の処理が動き出した
    // チュートリアル割り込み: ターン終了直前
    if (window._tutorialRunner && window._tutorialRunner.active) {
      await window._tutorialRunner.checkInterrupt('before_end_turn');
    }
    // バースト進化の保留処理（進化したターンの終了時、重ねられているカードを1枚破棄）と「このターン終了時、〜する」の予約:
    // 自動のターン終了・CPU のターン終了と同じく、相手の「相手のターン終了時」・期限切れより先に行う
    try { await new Promise((res) => _processBurstEvolvePendingDiscard(bs, 'player', res)); } catch (_) {}
    // CPU のカードの「相手のターン終了時」効果。endAiTurn のプレイヤー側と対になる処理（チュートリアル中は従来通り行わない）
    await _fireAiOppTurnEnd();
    if (bs._endTurnTok !== _endTok) return;
    if (_turnStaysAtEnd()) { _continuePlayerTurn(); return; } // メモリーが0以上に戻った（公式ルール 6-6-4）
    if (_isTut()) bs.memory = -3;
    applyTurnEndMemoryShift();
    updateMemGauge();
    // プレイヤーのターン終了
    _hooks.expireBuffs('dur_this_turn', null, 'player');
    _hooks.expireBuffs('dur_next_opp_turn', null, 'player');
    _hooks.expireBuffs('dur_next_own_turn', null, 'player');
    _hooks.expireBuffs('permanent', 'player');
    renderAll();
    await _ruleCheckAfterExpire();
    const _toAi = () => {
      bs._endingTurn = false;
      if (bs._battleAborted) return;
      bs.isPlayerTurn = false; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn); bs._oppPhase = null; bs._usedLimits = {}; // 【ターンに1回】等の使用回数は相手のターンになったらリセット（オンラインでは相手のターン開始で自分の分がリセットされていなかった）
      setTimeout(() => aiTurn(), _gap(100, 500));
    };
    // 「自分のターン終了」はすぐ後の「相手のターン開始」とまとめる（12/26。チュートリアル中は今までどおり別々に出す）
    if (_isTut()) showYourTurn('自分のターン終了', '', '#555555', _toAi); else _toAi();
  });
}

// ===== 自動ターン終了（メモリーオーバーフロー時） =====

// 効果処理・アタック処理がまだ途中か（途中ならターンを終了しない）
// ドロー演出（進化ドロー等）を表示中か
function _drawOverlayVisible() {
  try {
    const el = document.getElementById('draw-overlay');
    return !!(el && el.style.display && el.style.display !== 'none');
  } catch (_) { return false; }
}
function _isTurnEndBlocked() {
  try {
    if (typeof window === 'undefined') return false;
    if (_drawOverlayVisible()) return true;
    if (window._isEffectProcessing && window._isEffectProcessing()) return true;
    // 自分の効果の「次の効果」（発揮待ち）が残っている間も終了しない
    if (window._hasOwnPendingEffectsShown && window._hasOwnPendingEffectsShown()) return true;
    if (window._isAttackInProgress && window._isAttackInProgress()) return true;
    // 相手の端末の処理（ブロックの解決・相手の「離れるとき」・相手の消滅時効果等）の返事待ちの間も終了しない
    if (window._isOnlineWaiting && window._isOnlineWaiting()) return true;
  } catch (_) {}
  return false;
}
let _turnEndWaitTimer = null;
// 保険: 自分のメインフェイズでメモリーが相手側に移っているのにターン終了の判定が始まっていなければ始める（1秒ごと）。
// 効果の終わりの判定（triggerEffect の _crossed 等）が呼ばれない経路があっても止まったままにならないように
// （ナイトキロプモンの【メイン】からスカージキロプモンにアーツ進化してメモリーが相手側に移ったのに、ターン終了にならなかった）。
// 効果の処理中なら checkAutoTurnEnd が終わるまで待つ（2分たっても処理中なら「ターン終了に進む」ボタン）
let _watchIdleSince = 0;
if (typeof window !== 'undefined' && !window._autoTurnEndWatch) {
  window._autoTurnEndWatch = setInterval(() => {
    try {
      if (!bs || bs._battleAborted || bs._preGame || window._replayViewing || !bs.isPlayerTurn || bs.phase !== 'main') return;
      if (window._tutorialRunner && window._tutorialRunner.active) return; // チュートリアルはシナリオがターンを進める
      if (!(bs.memory < 0) || bs._autoTurnEnding || bs._endingTurn || bs._turnPassed || _turnEndWaitTimer) return;
      // 手動の操作（進化・登場等）でメモリーが相手側に移ったときは、その操作の続き（進化ドローの演出 → 【進化時】等）が
      // 終わってから判定される（checkPlayerPendingTurnEnd）。その間は始めない（進化ドローの演出中に始めてしまい、
      // メルヴァモン BT26-081 の【進化時】と【自分のターン終了時】が同時に出ていた）。
      // ただし何も処理していない状態が5秒続いたら、続きの判定が呼ばれなかったものとして始める
      if (bs._actionDeferTurnEnd) {
        const busy = _isTurnEndBlocked() || _drawOverlayVisible();
        if (busy || !_watchIdleSince) { _watchIdleSince = busy ? 0 : Date.now(); return; }
        if (Date.now() - _watchIdleSince < 5000) return;
        delete bs._actionDeferTurnEnd;
      }
      _watchIdleSince = 0;
      console.log('[autoTurnEndWatch] メモリーが相手側（' + bs.memory + '）なのでターン終了の判定を始める');
      checkAutoTurnEnd();
    } catch (e) { console.error('[autoTurnEndWatch]', e); }
  }, 1000);
}
let _turnEndWaitStartedAt = 0;
const TURN_END_WAIT_INTERVAL = 300;
const TURN_END_WAIT_MAX_MS = 120000; // 処理中の判定が2分残ったら「ターン終了に進む」ボタンを出す（自動では終えない）
let _turnEndForceRequested = false;
function _showTurnEndForceButton() {
  if (typeof document === 'undefined' || document.getElementById('_turn-end-force-btn')) return;
  const b = document.createElement('button');
  b.id = '_turn-end-force-btn';
  b.type = 'button';
  b.innerText = '⏭ 効果の処理が終わらない場合はタップしてターン終了に進む';
  b.style.cssText = 'position:fixed;left:50%;bottom:14%;transform:translateX(-50%);z-index:56000;background:#552200;color:#ffcc88;border:1px solid #ffaa00;border-radius:999px;padding:8px 16px;font-size:12px;font-weight:bold;cursor:pointer;box-shadow:0 0 12px #ffaa0066;';
  b.onclick = () => { _turnEndForceRequested = true; _hideTurnEndForceButton(); };
  document.body.appendChild(b);
}
function _hideTurnEndForceButton() {
  const b = typeof document !== 'undefined' && document.getElementById('_turn-end-force-btn');
  if (b && b.parentNode) b.parentNode.removeChild(b);
}

export function checkAutoTurnEnd() {
  if (window._replayViewing) return false; // 対戦の振り返りを見ている間は進めない
  if (bs._preGame) return false; // オンラインの最初のターンの前（マリガン中）は終了しない
  if (bs.memory >= 0) return false;
  if (bs._turnPassed) return true; // 既にターンを相手に渡した
  // ターン終了時の効果（エグゼキュート等のアタック）を処理中に、その処理の終わりから再び呼ばれても二重に終了しない
  if (bs._autoTurnEnding) return true;
  // ターン終了ボタンでのターン終了の処理中なら、こちらでは終了しない（endTurn を2回送り、相手のターンの始まりが2回動いていた）
  if (bs._endingTurn) return true;
  // 公式ルール: メモリーが相手側へ移っても、効果処理とアタック処理が全て終わってからターン終了する。
  // 途中なら終了を保留し、処理が終わるのを待ってから改めて判定する
  // （進化時効果の途中で「相手のアクティブフェイズ」が始まってしまう不具合の対策）
  if (_isTurnEndBlocked()) {
    bs._pendingTurnEnd = true;
    if (!_turnEndWaitTimer) {
      _turnEndWaitStartedAt = Date.now();
      const _pollGen = window._battleGen;
      const poll = () => {
        _turnEndWaitTimer = null;
        if (window._battleGen !== _pollGen) { _hideTurnEndForceButton(); _turnEndForceRequested = false; return; } // 次のバトルになった
        if (!bs.isPlayerTurn || bs._battleAborted) { _hideTurnEndForceButton(); _turnEndForceRequested = false; return; } // 既にターンが移っている / バトル中断
        if (!bs._pendingTurnEnd) { _hideTurnEndForceButton(); _turnEndForceRequested = false; return; } // 別経路で処理済み
        const waited = Date.now() - _turnEndWaitStartedAt;
        // 処理中の間は待ち続ける。以前は2分で強制的にターンを終えていたため、効果の対象を選ぶのに時間がかかると
        // 効果の途中で相手のターンになっていた（ロゼモン：バーストモード BT26-050）。2分たっても処理中のままなら、
        // 処理中の印が残ってしまった不具合に備えて「ターン終了に進む」ボタンを出し、押されたら進める
        if (_isTurnEndBlocked() && !_turnEndForceRequested) {
          // 何も処理していないのに後回しにした非ターンプレイヤー側の効果だけが残っていれば、ここで発揮する
          if (window._hasNonTurnDeferred && window._hasNonTurnDeferred() && !(window._isEffectRunning && window._isEffectRunning())
              && !poll._flushing && typeof window._flushNonTurnDeferred === 'function') {
            poll._flushing = true;
            try { window._flushNonTurnDeferred(() => { poll._flushing = false; }); } catch (_) { poll._flushing = false; }
          }
          // 何も処理していないのに保留中の「〜したとき」の反応・処理待ちの効果が残っていれば、ここで処理する
          // （残ったままだと処理中扱いが続き、ターンを終了できなかった）
          if (waited >= 1500 && !poll._flushing && !poll._resolving && !(window._isEffectRunning && window._isEffectRunning())
              && typeof window._resolveLeftoverPending === 'function' && window._diagPending) {
            const d = window._diagPending();
            if (d && (d.reactions > 0 || (d.queue || []).some(q => /:waiting$/.test(q)))) {
              poll._resolving = true;
              console.log('[turnEnd] 残っていた保留中の効果を処理します', d);
              try { window._resolveLeftoverPending(() => { poll._resolving = false; try { renderAll(); } catch (_) {} }); }
              catch (e) { console.error('[turnEnd resolveLeftover]', e); poll._resolving = false; }
            }
          }
          if (waited >= TURN_END_WAIT_MAX_MS) _showTurnEndForceButton();
          // 調査用: 5秒以上止まっていたら、何が止めているかを3秒ごとにコンソールへ出す
          if (waited >= 5000 && (!poll._lastLog || Date.now() - poll._lastLog > 3000)) {
            poll._lastLog = Date.now();
            try {
              console.log('[turnEnd blocked]', {
                effectProcessing: !!(window._isEffectProcessing && window._isEffectProcessing()),
                effectRunning: !!(window._isEffectRunning && window._isEffectRunning()),
                pendingShown: !!(window._hasOwnPendingEffectsShown && window._hasOwnPendingEffectsShown()),
                attack: !!(window._isAttackInProgress && window._isAttackInProgress()),
                onlineWaiting: !!(window._isOnlineWaiting && window._isOnlineWaiting()),
                pending: window._diagPending && window._diagPending(),
              });
            } catch (_) {}
          }
          _turnEndWaitTimer = setTimeout(poll, TURN_END_WAIT_INTERVAL);
          return;
        }
        if (_turnEndForceRequested) {
          console.warn('[checkAutoTurnEnd] 処理中のままだが、ボタンでターン終了に進む');
          // 処理中の数が残ったままだと以降のターン終了も毎回待たされるので戻す
          try { if (window._resetEffectProcessing) window._resetEffectProcessing(); } catch (_) {}
        }
        _hideTurnEndForceButton();
        _turnEndForceRequested = false;
        bs._pendingTurnEnd = false;
        checkAutoTurnEnd();
      };
      _turnEndWaitTimer = setTimeout(poll, TURN_END_WAIT_INTERVAL);
    }
    return false;
  }
  if (_turnEndWaitTimer) { clearTimeout(_turnEndWaitTimer); _turnEndWaitTimer = null; }

  const over = Math.abs(bs.memory);
  addLog('💾 メモリー' + over + 'で相手側へ');
  renderAll(true);

  // 【自分のターン終了時】の効果は、まだ自分のターンのうち（ターン終了時）に、「ターン終了まで」の効果が
  // 切れる前に処理する（以前は先にターンを相手に移して期限切れにしていたため、ケルビモン BT26-078 で
  // 「ターン終了まで」得た【エグゼキュート】が、メモリーが相手側に移ってのターン終了で発動しなかった。
  // ターン終了ボタン（onEndTurn）と同じ順番）
  bs._autoTurnEnding = true;
  // オンライン: 相手の端末で処理中の効果（消滅時効果等）が全て終わってから「自分のターン終了」を出す
  const _waitIdleAuto = (cb) => ((_onlineMode && window._waitRemoteIdle) ? window._waitRemoteIdle(cb) : cb());
  // 「自分のターン終了」の表示を先に出してから【自分のターン終了時】の効果（エグゼキュート等）を処理する
  _waitIdleAuto(() => showYourTurn('自分のターン終了', '', '#555555', () => {
  _hooks.checkTurnEndEffects(() => _waitIdleAuto(async () => {
    // バースト進化の保留処理（ターン終了時、バースト進化したカードを破棄）。相手にターンを渡す前に行う
    await new Promise((res) => { try { _processBurstEvolvePendingDiscard(bs, 'player', res); } catch (_) { res(); } });
    // ターンを渡す前に: 相手の【相手のターン終了時】等（オンラインは、メモリーが0以上に戻ったときだけ先に頼む）→
    // メモリーが0以上なら、ターンは終わらず続く（公式ルール 6-6-4）
    let _oppEndDone = false;
    if (_onlineMode) _oppEndDone = await new Promise((res) => _endOrContinueOnline(res)); // 続くときは戻ってこない
    else {
      await _fireAiOppTurnEnd();
      if (_turnStaysAtEnd()) { _continuePlayerTurn(); return; }
    }
    bs._autoTurnEnding = false;
    bs.isPlayerTurn = false; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn); bs._oppPhase = null; bs._usedLimits = {}; // 【ターンに1回】等の使用回数は相手のターンになったらリセット（オンラインでは相手のターン開始で自分の分がリセットされていなかった）
    // プレイヤーのターン終了。AI対戦では CPU のカードの「相手のターン終了時」効果を解決してから期間を切る
    // （公式ルール6-6-3。CPU が「次の相手のターン終了まで」与えた『【相手のターン終了時】〜』が先に消えないように。
    // ディルビットモンACE LM-013）
    const _expirePlayerTurn = () => {
      _hooks.expireBuffs('dur_this_turn', null, 'player');
      _hooks.expireBuffs('dur_next_opp_turn', null, 'player');
      _hooks.expireBuffs('dur_next_own_turn', null, 'player');
      _hooks.expireBuffs('permanent', 'player');
    };
    if (_onlineMode) _expirePlayerTurn();
    renderAll(true);
    // チュートリアル割り込み: メモリー相手側到達
    if (window._tutorialRunner && window._tutorialRunner.active) {
      await window._tutorialRunner.checkInterrupt('memory_crossed');
      await window._tutorialRunner.checkInterrupt('before_end_turn');
    }
    if (_onlineMode) {
      applyTurnEndMemoryShift();
      bs._turnPassed = true;
      // 自分のカードの【相手のターン開始時】を発揮し終えてから相手にターンを渡す（手動ターン終了と同じ。クオンタモン LM-020）
      let _endSent2 = false; const _sendEndTurn2 = () => { if (_endSent2) return; _endSent2 = true; if (_sendCommand) _sendCommand({ type: 'endTurn', memory: bs.memory, oppEndDone: !!_oppEndDone }); };
      let _afterDone = false; const _afterOppStart = () => { if (_afterDone) return; _afterDone = true; _sendEndTurn2(); showYourTurn('相手のターン', '🎮 相手の操作を待っています...', '#ff00fb', () => {}); };
      if (window._fireOppTurnStart) window._fireOppTurnStart('player', _afterOppStart); else _afterOppStart();
    } else {
      _expirePlayerTurn();
      renderAll(true);
      await _ruleCheckAfterExpire();
      // AI対戦: 相手のメモリーは、ターン終了時の効果で増減した後の値（以前はターン終了の前の値に戻していた）。
      // チュートリアルは、ターン終了になった時点の値のまま
      if (_isTut()) bs.memory = -over;
      applyTurnEndMemoryShift();
      updateMemGauge();
      setTimeout(() => aiTurn(), _gap(100, 500));
    }
  }));
  }));
  return true;
}

// ===== AI ターン =====

// ターンの終わりに期間が切れて、DP が0以下になったデジモン（「効果を受けない」が切れて、発揮待ちだった DP- が付いた等）を、
// 次のターンに進む前に消滅させる（オンラインは持ち主の端末が _scheduleRuleDestroyCheck で行う）
async function _ruleCheckAfterExpire() {
  try {
    if (_onlineMode || typeof window._runRuleDestroyCheckNow !== 'function') return;
    if (!['player', 'ai'].some((sd) => (bs[sd].battleArea || []).some((c) => c && c._pendingDestroy && (parseInt(c.dp, 10) || 0) <= 0))) return;
    await new Promise((res) => window._runRuleDestroyCheckNow(res));
    if (window._aiBattleActive && typeof window._cpuFxIdle === 'function') await new Promise((res) => window._cpuFxIdle(res));
  } catch (e) { console.error('[ruleCheckAfterExpire]', e); }
}

export async function aiTurn() {
  // AI対戦（マスター）: あなたのターンを見て、このターンの方針を「AIの考え」に出す
  try { if (window._aiBattleActive && window._aiObserveTurnStart) window._aiObserveTurnStart(); } catch (_) {}
  if (bs._battleAborted || window._replayViewing) return;
  if (_onlineMode) return;

  // チュートリアル割り込み: 相手ターン開始前
  if (window._tutorialRunner && window._tutorialRunner.active) {
    await window._tutorialRunner.checkInterrupt('before_opponent_turn');
  }

  bs.turn++;
  // ターン中アタック回数のリセット（cond_opp_no_attack_this_turn 等で使用）
  bs._currentTurnAttackCount = 0;
  bs._evolveCountThisTurn = 0;
  bs._aiTurnStayCount = 0;
  showYourTurn('相手のターン開始', '🤖 ' + (window._aiBattleActive && window._aiName ? window._aiName : 'デジモンマスター'), '#ff00fb', () => {
    _hooks.checkTurnStartEffects('ai', () => {
      _hooks.applyPermanentEffects('player');
      _hooks.applyPermanentEffects('ai');
      renderAll();
      addLog('🤖 AIのターン');
      aiPhaseUnsuspend();
    });
  });
}

// 相手（AI/オンライン相手）の現在フェーズ。フェーズ表示に使う（自分のフェーズは bs.phase）
function setOppPhase(phase) { bs._oppPhase = phase; updatePhaseBadge(); }

// ----- AI アクティブフェイズ -----

function aiPhaseUnsuspend() {
  _clearPlacedTurnMarks(bs.ai);
  setOppPhase('unsuspend');
  // テイマーの「登場したターン」の記録を外す（テイマーから進化したデジモンのアタック可否に使う）
  (bs.ai.tamerArea || []).forEach(t => { if (t) t.summonedThisTurn = false; });
  // 再起動判定の前に永続効果を再評価（直前の付与状態を確実に反映）
  try { _applyPermanent(bs, 'player', { bs, side: 'player' }); _applyPermanent(bs, 'ai', { bs, side: 'ai' }); } catch(_) {}
  // テイマーのレストも数える（以前は数えておらず、CPU のテイマーはレストしたまま戻らなかった）
  const hasRested = bs.ai.battleArea.some(c => c && c.suspended) || !!(bs.ai.ikusei && bs.ai.ikusei.suspended)
    || (bs.ai.tamerArea || []).some(c => c && c.suspended);
  // ≪再起動≫: 相手(AI)のアクティブフェイズで、自分(プレイヤー)側の再起動持ちカードもアクティブにする
  bs.player.battleArea.forEach(c => {
    if (c && c.suspended && _hasReboot(c)) {
      c.suspended = false;
      addLog('🔄 【再起動】「' + c.name + '」がアクティブに');
    }
  });
  // 「次のアクティブフェイズで全デジモンがアクティブにならない」継続効果フラグ
  const _aiSkipAllUnsuspend = !!(bs._skipUnsuspend && bs._skipUnsuspend.ai);
  // 相手の効果なら { src: 効果の側, type: 種別 }。その効果を受けないカードはアクティブになる
  const _aiSkipAllSrc = (_aiSkipAllUnsuspend && typeof bs._skipUnsuspend.ai === 'object') ? bs._skipUnsuspend.ai : null;
  const _aiSkipAllHits = (c) => _aiSkipAllUnsuspend && !(_aiSkipAllSrc && typeof window !== 'undefined' && typeof window._isImmuneFrom === 'function'
    && window._isImmuneFrom(c, _aiSkipAllSrc.src, _aiSkipAllSrc.type === 'any' ? undefined : _aiSkipAllSrc.type));
  if (_aiSkipAllUnsuspend) {
    bs._skipUnsuspend.ai = false;
    addLog('🔒 アクティブフェイズ: 全デジモンがアクティブにならない');
  }
  if (hasRested) {
    showPhaseAnnounce('🔄 アクティブフェイズ', '#00fbff', () => {
      // プレイヤーのアクティブフェイズ（execUnsuspend）と同じ処理: バトルエリア・テイマー・育成エリアをアクティブにし、
      // 「このターン1回」の使用記録を消し、アクティブになったカードの【アクティブになったとき】（on_active）を発揮する
      const _hasPU = (c) => Array.isArray(c.buffs) && c.buffs.some(b => b && b.type === 'prevent_unsuspend');
      const _onActiveCards = [];
      bs.ai.battleArea.forEach(c => {
        if (!c) return;
        if (!c.cantBeActive && !_hasPU(c) && !_aiSkipAllHits(c)) { if (c.suspended) _onActiveCards.push(c); c.suspended = false; }
        c.summonedThisTurn = false; c._usedEffects = [];
      });
      (bs.ai.tamerArea || []).forEach(c => {
        if (!c) return;
        if (!c.cantBeActive && !_hasPU(c) && !_aiSkipAllHits(c)) c.suspended = false;
        c._usedEffects = []; c.summonedThisTurn = false;
      });
      { const _ik = bs.ai.ikusei; if (_ik) { if (!_ik.cantBeActive && !_hasPU(_ik) && !_aiSkipAllUnsuspend) _ik.suspended = false; _ik._usedEffects = []; _ik.summonedThisTurn = false; } }
      // 期間を持たない「次のアクティブフェイズでアクティブにならない」だけをここで使い切る（期間つきはこのターンの終了まで残す）
      [...bs.ai.battleArea, ...(bs.ai.tamerArea || [])].forEach(c => {
        if (c && Array.isArray(c.buffs)) c.buffs = c.buffs.filter(b => !(b && b.type === 'prevent_unsuspend' && !/^dur_(this_turn|next_opp_turn|next_own_turn)$/.test(String(b.duration || ''))));
      });
      addLog('🤖 アクティブフェイズ完了');
      renderAll();
      const _fireOnActiveSeq = (cards, idx, done) => {
        if (idx >= cards.length) { done(); return; }
        const te = window._triggerEffectFn;
        if (!te) { _fireOnActiveSeq(cards, idx + 1, done); return; }
        bs._onActivePhase = 'unsuspend';
        te('on_active', cards[idx], 'ai', null, () => { delete bs._onActivePhase; _fireOnActiveSeq(cards, idx + 1, done); });
      };
      _fireOnActiveSeq(_onActiveCards, 0, () => setTimeout(() => aiPhaseDraw(), _gap(200, 500)));
    }, { phase: 'unsuspend' });
  } else {
    renderAll();
    _skipThen('🔄 アクティブフェイズ スキップ！', () => {
      bs.ai.battleArea.forEach(c => { if (c) { c.summonedThisTurn = false; c._usedEffects = []; } });
      (bs.ai.tamerArea || []).forEach(c => { if (c) { c._usedEffects = []; c.summonedThisTurn = false; } });
      if (bs.ai.ikusei) { bs.ai.ikusei._usedEffects = []; bs.ai.ikusei.summonedThisTurn = false; }
      setTimeout(() => aiPhaseDraw(), _gap(50, 300));
    });
  }
}

// ----- AI ドローフェイズ -----

function aiPhaseDraw() {
  setOppPhase('draw');
  // 先攻プレイヤーの最初のターンはドローしない（公式ルール）
  if (bs._aiSkipFirstDraw) {
    bs._aiSkipFirstDraw = false;
    _skipThen('🃏 ドローフェイズ スキップ！（先攻1ターン目）', () => {
      setTimeout(() => aiPhaseBreed(), _gap(50, 300));
    });
    return;
  }
  if (bs.ai.deck.length > 0) {
    const c = bs.ai.deck.splice(0, 1)[0];
    bs.ai.hand.push(c);
    showPhaseAnnounce('🃏 ドローフェイズ', '#00ff88', () => {
      addLog('🤖 AIがドロー');
      renderAll();
      setTimeout(() => aiPhaseBreed(), _gap(200, 500));
    }, { phase: 'draw' });
  } else {
    addLog('⚠ AIのデッキ切れ！');
    // デッキが0枚でドローできない → 相手（AI）の敗北（公式ルール）
    if (typeof window.battleVictory === 'function') window.battleVictory('デッキ切れ');
    return;
  }
}

// ----- AI 育成フェイズ -----

// AI対戦「中」: 育成エリアのデジモンを育成エリアに残すか（true＝残す）。
// 出す: バトルエリアにデジモンがいない／Lv.5以上（もう戦える）／今のメモリーで手札から進化できない（残しても育たない）／
//       自分のセキュリティが2枚以下で、相手にアタックできるデジモンがいて、このデジモンがブロッカーか相手の一番強いデジモン以上のDP（守りに出す）
// 残す: それ以外（育成エリアで安全に進化させて、進化ドローも得る）
function _aiMidHoldInNursery(iku) {
  if (!iku) return false;
  const lv = parseInt(iku.level) || 0;
  const isDigi = (c) => c && (c.type === 'デジモン' || c.type === 'デュアル');
  if (!(bs.ai.battleArea || []).some(isDigi)) return false;
  if (lv >= 5) return false;
  // 【移動時】を持つデジモンは移動して効果を使う（育成エリアで進化させると一番上が変わり【移動時】が使えなくなる）
  if (typeof window._aiHasOnMove === 'function' && window._aiHasOnMove(iku)) return false;
  // 高（デジモンマスター）: 育成エリアでは効果が使えないので、基本は出して場で育てる。相手の次の行動を読んで「今出すと危ない」と
  // 判断したとき（battle-combat.js _aiMasterNurseryHoldReason）だけ育成エリアで育て続ける（続けて残すのは2ターンまで）
  if (window._aiLevel === 'high') {
    const _why = typeof window._aiMasterNurseryHoldReason === 'function' ? window._aiMasterNurseryHoldReason(iku) : null;
    if (_why && (iku._aiHighHold = (iku._aiHighHold || 0) + 1) <= 2) { bs._aiNurseryHoldWhy = _why; return true; }
    return false;
  }
  // 中（ベテランテイマー）: 育成エリアで育てるのは Lv.3 → Lv.4 の1段だけ（それ以上は場に出して効果を使う）
  if (lv >= 4) return false;
  if (!(window._aiCanEvolveNow && window._aiCanEvolveNow(iku))) return false;
  const oppDigi = (bs.player.battleArea || []).filter(isDigi);
  if ((bs.ai.security || []).length <= 2 && oppDigi.length > 0) {
    const maxOppDp = Math.max(...oppDigi.map(c => parseInt(c.dp) || 0));
    const blocker = !!(iku._permEffects && iku._permEffects.blocker) || /【ブロッカー】|≪ブロッカー≫/.test(String(iku.effect || ''));
    if (blocker || (parseInt(iku.dp) || 0) >= maxOppDp) return false;
  }
  return true;
}

function aiPhaseBreed() {
  setOppPhase('breed');
  // チュートリアル: AIスクリプトがあれば育成系アクションをここで実行
  const runner = window._tutorialRunner;
  if (runner && runner.active && runner.opponentScriptRunner) {
    // AIスクリプトの「ターン N」は "通算ターン番号" (プレイヤー=奇数, AI=偶数)。
    // bs.turn は AI ターン開始時のみ ++ されるので、AI's N回目ターンで bs.turn=N+1 → 通算ターン = 2N = 2*(bs.turn-1)
    const turnNumber = Math.max(2, 2 * (((bs && bs.turn) || 1) - 1));
    if (runner.opponentScriptRunner.hasActionsForPhase(turnNumber, 'breed')) {
      showPhaseAnnounce('🥚 育成フェイズ', '#ff9900', async () => {
        // チュートリアル: 相手育成フェイズの説明を挿入
        if (typeof runner.notifyPhaseChange === 'function') {
          await runner.notifyPhaseChange('opp_breed');
        }
        runner.opponentScriptRunner.runPhase(turnNumber, 'breed', () => {
          setTimeout(() => aiPhaseMain(), 500);
        });
      });
    } else {
      _skipThen('🥚 育成フェイズ スキップ！', () => {
        setTimeout(() => aiPhaseMain(), _gap(50, 300));
      });
    }
    return;
  }
  // 育成エリアにLv3以上 → バトルエリアへ移動
  // 中（ベテランテイマー）は状況を見て決める（_aiMidHoldInNursery）。低は Lv3 以上ならすぐ出す
  const _ikuLv = bs.ai.ikusei ? (parseInt(bs.ai.ikusei.level) || 0) : 0;
  const _midHold = !!(window._aiBattleActive && (window._aiLevel === 'mid' || window._aiLevel === 'high') && _ikuLv >= 3 && _aiMidHoldInNursery(bs.ai.ikusei));
  if (window._aiWhy && bs.ai.ikusei && _ikuLv >= 3 && (window._aiLevel === 'mid' || window._aiLevel === 'high')) {
    window._aiWhy(_midHold ? '育成エリアの「' + bs.ai.ikusei.name + '」は、まだ育成エリアに残します ← ' + ((window._aiLevel === 'high' && bs._aiNurseryHoldWhy) ? bs._aiNurseryHoldWhy : '育成エリアなら狙われずに進化させられて、進化ドローも得られるからです（Lv.3からLv.4までは育成エリアで育てる）。')
      : '育成エリアの「' + bs.ai.ikusei.name + '」をバトルエリアへ移動させます ← ' + ((window._aiHasOnMove && window._aiHasOnMove(bs.ai.ikusei)) ? '【移動時】の効果を使いたいからです。' : '場で戦うデジモンが必要だからです（場のデジモンが少ない、Lv.5以上で十分戦える、または育成エリアではこれ以上進化できないため）。'));
  }
  if (bs.ai.ikusei && _ikuLv >= 3 && !_midHold) {
    let slot = bs.ai.battleArea.findIndex(s => s === null);
    if (slot === -1) { slot = bs.ai.battleArea.length; bs.ai.battleArea.push(null); }
    showPhaseAnnounce('🥚 育成フェイズ', '#ff9900', () => {
      const moved = bs.ai.ikusei;
      bs.ai.battleArea[slot] = moved;
      bs.ai.ikusei = null;
      addLog('🤖 AIが「' + moved.name + '」を育成エリアからバトルエリアへ移動');
      renderAll();
      // 自分が移動したときと同じく「バトルエリアへ移動！」を出してから【移動時】へ
      showPhaseAnnounce('🚀 バトルエリアへ移動！', '#ff9900', () => {
      // 【移動時】: 育成→バトルエリア移動は「登場」ではないため on_play ではなく on_move で誘発する
      // 育成フェイズでできるのは「孵化」「移動」のどちらか1つだけ（公式ルール）。移動したら孵化はしない
      // プレイヤーの移動と同じく、移動後の継続効果を計算してから【移動時】へ
      try { _applyPermanent(bs, 'ai', { bs, side: 'ai' }); } catch (_) {}
      _hooks.checkAndTriggerEffect(moved, '【移動時】', () => {
        setTimeout(() => aiPhaseMain(), _gap(200, 500));
      }, 'ai');
      });
    }, { phase: 'breed' });
  }
  // 育成エリアが空でデジタマあり → 孵化
  else if (!bs.ai.ikusei && bs.ai.tamaDeck && bs.ai.tamaDeck.length > 0) {
    const c = bs.ai.tamaDeck.splice(0, 1)[0];
    bs.ai.ikusei = c;
    showPhaseAnnounce('🥚 育成フェイズ', '#ff9900', () => {
      addLog('🤖 AIがデジタマを孵化！');
      renderAll();
      setTimeout(() => aiPhaseMain(), _gap(300, 500));
    }, { phase: 'breed' });
  }
  // スキップ
  else {
    _skipThen('🥚 育成フェイズ スキップ！', () => {
      setTimeout(() => aiPhaseMain(), _gap(50, 300));
    });
  }
}

// ----- AI メインフェイズ -----

function aiPhaseMain() {
  setOppPhase('main');
  // チュートリアル: AIスクリプトがあればメインフェイズでスクリプトを実行
  const runner = window._tutorialRunner;
  if (runner && runner.active && runner.opponentScriptRunner) {
    // 通算ターン番号 (aiPhaseBreed と同一): AI's N回目 → 2N = 2*(bs.turn-1)
    const turnNumber = Math.max(2, 2 * (((bs && bs.turn) || 1) - 1));
    if (runner.opponentScriptRunner.hasActionsForPhase(turnNumber, 'main')) {
      showPhaseAnnounce('⚡ メインフェイズ', '#ff00fb', async () => {
        addLog('🤖 メインフェイズ（スクリプト制御）');
        // チュートリアル: 相手メインフェイズの説明を挿入
        if (typeof runner.notifyPhaseChange === 'function') {
          await runner.notifyPhaseChange('opp_main');
        }
        runner.opponentScriptRunner.runPhase(turnNumber, 'main', () => {
          setTimeout(() => endAiTurn(), 600);
        });
      });
    } else {
      showSkipAnnounce('⚡ メインフェイズ スキップ！', () => {
        endAiTurn();
      });
    }
    return;
  }
  showPhaseAnnounce('⚡ メインフェイズ', '#ff00fb', () => {
    addLog('🤖 メインフェイズ');
    // 【自分のメインフェイズ開始時】(on_main_phase_start) 発火
    _hooks.fireOnMainPhaseStartTriggers('ai', () => {
      renderAll();
      // 【相手のメインフェイズ開始時】(on_opp_main_phase_start): AIのターンが始まったので
      // 相手側（プレイヤー）の盤面が反応する
      _hooks.fireOnOppMainPhaseStartTriggers('ai', () => {
        renderAll();
        _aiMainThenEnd();
      });
    });
  }, { phase: 'main' });
}
// CPU のメインフェイズの行動 → アタック → ターン終了
function _aiMainThenEnd() {
  _hooks.aiMainPhase(() => {
    _hooks.aiAttackPhase(() => {
      // AI対戦: アタックの後、残りのメモリー（相手側に渡る分も含めて）で使えるものを使ってからターン終了
      // 中（ベテランテイマー）も行う（相手に渡すメモリーは3まで。battle-combat.js aiAvailableMemory）
      if (window._aiBattleActive && !bs._battleAborted && bs.memory <= 0 && window._aiSetOverflow) {
        if (window._aiWhy) window._aiWhy(((bs._currentTurnAttackCount || 0) > 0 ? 'アタックを終えた。' : 'このターンはアタックしない。') + 'ここからは残りのメモリーの使い道を考えます ← ターンの終わりに、あなたにメモリーを渡しすぎない範囲（何もしなくても渡る3くらいまで）で、得になる行動があれば使います。');
        window._aiSetOverflow(true);
        _hooks.aiMainPhase(() => { window._aiSetOverflow(false); endAiTurn(); });
        return;
      }
      endAiTurn();
    });
  });
}

// ----- AI ターン終了 -----

async function endAiTurn() {
  // AI対戦（中・高）: メモリーを残してターンを終えるのは「これ以上、意味のある行動がない」と判断したとき（ターン終了ボタンと同じ。
  // 相手のメモリーは3になる）
  if (window._aiBattleActive && (window._aiLevel === 'mid' || window._aiLevel === 'high') && bs.memory < 0) {
    addLog('🤖 ターン終了（メモリー' + (-bs.memory) + 'を残して終了: これ以上、意味のある行動がない）');
    if (window._aiWhy) window._aiWhy('ターンを終了します（メモリー' + (-bs.memory) + 'を残して） ← これ以上、得になる行動がないからです。何もせずに終えても、あなたのメモリーは3から始まります。');
  }
  // メモリーを残して終えるのはパスの宣言: 【ターン終了時】の効果より先に、メモリーがあなたの側の3になる（公式ルール 6-5-1-7-1）
  if (!_isTut() && !bs._battleAborted && bs.memory <= 0) { bs.memory = 3; updateMemGauge(); }
  // CPU の【自分のターン終了時】の候補（調査用）
  try { console.log('[ai turn end]', (bs.ai.battleArea || []).filter(Boolean).map(c => c.name + (c.suspended ? '(レスト)' : '(アクティブ)') + ' DP' + c.dp + ' evoKw=' + (c._evoGrantedKeywords ? [...c._evoGrantedKeywords].join('/') : '') + ' perm=' + JSON.stringify(c._permEffects || {})).join(' | ')); } catch (_) {}
  // AI対戦: 画面の演出が終わってからターン終了の処理に進む
  if (window._aiBattleActive && typeof window._cpuFxIdle === 'function') {
    try { await new Promise((res) => window._cpuFxIdle(res)); } catch (_) {}
  }
  // CPU の【自分のターン終了時】（≪急襲≫「このデジモンでアタックできる」・【ディレイ】等）: プレイヤーのターン終了と同じく
  // エンジンの誘発・確認・表示で発揮する（効果のアタックは battle-combat.js window._aiEffectAttack が行う）
  if (window._aiBattleActive) {
    try {
      const te = window._triggerEffectFn;
      const anyAi = (bs.ai.battleArea || []).find(c => c) || (bs.ai.tamerArea || []).find(c => c) || null;
      if (te && (anyAi || (window._hasZoneTrigger && window._hasZoneTrigger(bs, 'ai', 'on_own_turn_end')))) await new Promise(res => te('on_own_turn_end', anyAi, 'ai', null, res));
    } catch (e) { console.error('[ai on_own_turn_end]', e); }
    if (bs._battleAborted) return;
    if (typeof window._cpuFxIdle === 'function') { try { await new Promise((res) => window._cpuFxIdle(res)); } catch (_) {} }
  }
  // CPU の「このターン終了時、〜する」（at_turn_end）の予約を実行する
  // ＋ バースト進化したデジモンの、重ねられているカードを1枚破棄（プレイヤーのターン終了と同じ processBurstEvolvePendingDiscard）
  try { await new Promise((res) => _processBurstEvolvePendingDiscard(bs, 'ai', res)); } catch (_) {}
  // 自分(プレイヤー)のカードの「相手のターン終了時」効果を発火
  // 「次の相手のターン終了まで」等の期間は、ターン終了時の効果を解決し終えてターンが終わるときに切れる
  // （公式ルール6-6-3）ので、期限切れ除去より先に発火する（ディルビットモンACE LM-013 で与えた
  // 『【相手のターン終了時】このデジモンを手札に戻す』が、付与の期限切れで先に消えて発揮しなかった）
  // scanTriggersが盤面全体（本体 + 進化元レシピ）を走査するので
  // 任意の自分カード1枚を source として triggerEffect を1度だけ呼ぶ。
  // 場にカードが無くても、表向きのセキュリティ/トラッシュのゾーン効果（レイヴモン BT26-082
  // 「［セキュリティ］【相手のターン終了時】」）があるので source 無しでも走査する
  try {
    const te = window._triggerEffectFn;
    const anyOwn = (bs.player.battleArea || []).find(c => c)
      || (bs.player.tamerArea || []).find(c => c) || null;
    if (te) {
      await new Promise(res => te('on_opp_turn_end', anyOwn, 'player', null, res));
    }
  } catch(_) {}
  // ターン終了時の処理が全て終わってメモリーが CPU の側（0を含む）に戻っていれば、CPU のターンは終わらず続く（公式ルール 6-6-4。
  // プレイヤーの _continuePlayerTurn と同じ）。同じターンの中で続けるのは5回まで（終わらなくなるのを防ぐ）
  if (!_isTut() && !bs._battleAborted && (bs.memory + (bs._turnEndMemoryShift || 0)) <= 0 && (bs._aiTurnStayCount || 0) < 5) {
    bs._aiTurnStayCount = (bs._aiTurnStayCount || 0) + 1;
    applyTurnEndMemoryShift();
    updateMemGauge();
    addLog('💾 ターン終了時の処理の後、メモリーが相手側の' + Math.abs(bs.memory) + 'なので、相手のターンは終わらず続く');
    renderAll();
    showYourTurn('相手のターン続行', 'メモリーが' + (bs.memory === 0 ? '0' : '相手側の' + (-bs.memory)) + 'に戻ったので、ターンは終わりません', '#ff00fb', () => _aiMainThenEnd());
    return;
  }
  // AIのターン終了 → endingSide='ai'
  _hooks.expireBuffs('dur_this_turn', null, 'ai');
  _hooks.expireBuffs('dur_next_opp_turn', null, 'ai');
  _hooks.expireBuffs('dur_next_own_turn', null, 'ai');
  _hooks.expireBuffs('permanent', 'ai');
  renderAll();
  await _ruleCheckAfterExpire();

  // チュートリアル割り込み: 相手ターン終了（自分ターン開始前）
  if (window._tutorialRunner && window._tutorialRunner.active) {
    await window._tutorialRunner.checkInterrupt('turn_end_opp');
  }

  // プレイヤー側にメモリ移動
  // AIがコストを消費して自動終了した場合はその値を維持、
  // それ以外（パス等）はメモリー3で開始
  if (bs.memory <= 0) bs.memory = 3;
  applyTurnEndMemoryShift();
  updateMemGauge();

  // 「相手のターン終了」は「自分のターン開始」とまとめて1回で出す（12/26。チュートリアル中は今までどおり別々）
  const _toPlayer = () => {
    if (bs._battleAborted) return;
    bs.isPlayerTurn = true; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn);
    // ターン中アタック回数のリセット
    bs._currentTurnAttackCount = 0;
    bs._evolveCountThisTurn = 0;
    startPlayerTurn(_isTut() ? '' : '相手のターン終了');
  };
  if (_isTut()) showYourTurn('相手のターン終了', '', '#555555', _toPlayer); else _toPlayer();
}

// ===== エクスポート: フェーズ定数 =====

export { PHASE_NAMES, PHASE_COLORS };
