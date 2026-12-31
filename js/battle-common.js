/**
 * battle-common.js --- battle.js / test-battle.js 共通コード
 *
 * 効果エンジン接続、window公開、フック用コールバック実装を集約
 */

// --- 依存モジュール ---
import { bs } from './battle-state.js';
import { addLog } from './battle-ui.js';
import { renderAll, showBCD, closeBCD, showTrash, updateMemGauge, setIkuCallbacks, doIkuMove } from './battle-render.js';
import { onEndTurn, skipBreedPhase, breedActionDone, showYourTurn, showPhaseAnnounce, showSkipAnnounce, doDraw, aiTurn, setPhaseHooks, showDrawEffect } from './battle-phase.js';
import { doPlay, offerAssemblyThenPlay, doEvolve, offerHandJogressOnEmpty, doEvolveIku, doEvolveFromEffect, doJogressFromEffect, doEvolveTamer, doEvolveFromTamer, canEvolveOntoTamer, doLink, meetsLinkCondition, canEvolveOnto, startAttack, cancelAttack, resolveAttackTarget, battleVictory, battleDefeat, showPlayEffect, showEvolveEffect, showDestroyEffect, showDestroyBatch, showSecurityCheck, showBattleResult, showOptionEffect, setCombatHooks, aiScriptPlayCard, aiScriptEvolveBattle, aiScriptEvolveBreed, aiScriptMoveToBattle, aiScriptAttack, doTrainingEffect, getAppGattaiCandidates, doAppGattaiEvolve, doAppGattaiFromEffect } from './battle-combat.js';
import { expireBuffs as _expireBuffsEE, applyPermanentEffects as _applyPermanentEE, triggerEffect as _triggerEffectEE, registerFxRunners, fireWhenOwnBlockTriggers as _fireWhenOwnBlockEE, fireWhenOppRestTriggers as _fireWhenOppRestEE, hasRecipeTrigger as _hasRecipeTriggerEE, hasEvoStackTrigger as _hasEvoStackTriggerEE, fireOnDestroyTriggers as _fireOnDestroyEE, fireOnBattleDestroyTriggers as _fireOnBattleDestroyEE, fireWhenOwnDestroyedTriggers as _fireWhenOwnDestroyedEE, fireWhenOppAttackTriggers as _fireWhenOppAttackEE, fireOnAttackBothSubjectTriggers as _fireOnAttackBothSubjectEE, fireOnAttackOppSubjectTriggers as _fireOnAttackOppSubjectEE, checkOverflow as _checkOverflowEE, handHasBlastCounter as _handHasBlastCounterEE, fireWhenTargetChangedTriggers as _fireWhenTargetChangedEE, fireOnMainPhaseStartTriggers as _fireOnMainPhaseStartEE, fireOnOppMainPhaseStartTriggers as _fireOnOppMainPhaseStartEE, fireDelegatedReactionTriggers as _fireDelegatedReactionEE, runDelegatedHandDiscard as _runDelegatedHandDiscardEE, activateZoneMainEffect as _activateZoneMainEE, getUsableZoneMainEffects as _getUsableZoneMainEE, takeCostRestExtras as _takeCostRestExtrasEE } from './effect-engine.js';
import { getFxRunners, fxSAttackPlus, fxHatchEffect, fxRemoteEffect, fxRemoteEffectClose, fxCardMove, fxCardMoveBatch, fxCardMoveMulti, fxBuffStatus, fxShuffle, fxLinkEffect, fxEffectBattle, fxMultiLinkEffect, fxJogressFusion } from './battle-fx.js';
import { sendCommand, sendStateSync, isOnlineMode } from './battle-online.js';

// ===== TRIGGER_CODE_MAP =====
export const TRIGGER_CODE_MAP = {
  '【登場時】': 'on_play', '【進化時】': 'on_evolve', '【アタック時】': 'on_attack',
  '【アタック終了時】': 'on_attack_end', '【自分のターン開始時】': 'on_own_turn_start',
  '【自分のターン終了時】': 'on_own_turn_end', '【メイン】': 'main',
  '【相手のターン開始時】': 'on_opp_turn_start', '【相手のターン終了時】': 'on_opp_turn_end',
  '【消滅時】': 'on_destroy', '【セキュリティ】': 'security',
  '【レストしたとき】': 'when_rest', '【アタックされたとき】': 'when_attacked',
  '【ブロックされたとき】': 'when_blocked', 'ブロックされた時': 'when_blocked',
  'アタックされた時': 'when_attacked',
  '【リンク時】': 'on_link', 'リンク時': 'on_link',
  '【移動時】': 'on_move',
};

// ===== makeEffectContext =====
export function makeEffectContext(card, side) {
  window._lastBattleState = bs;
  return {
    card, side, bs, addLog, renderAll, updateMemGauge,
    doDraw, showYourTurn, aiTurn,
    showPlayEffect, showEvolveEffect, showDestroyEffect,
    showSecurityCheck, showBattleResult,
    showDrawEffect, showOptionEffect,
  };
}

// ===== チュートリアルイベント種別マッピング（トリガーコード → チュートリアルイベント名）=====
// 注: attack_declared は battle-combat 側で isDirect 情報付きで直接発火するため除外
const TUTORIAL_EVENT_MAP = {
  'on_play': 'play',
  'on_evolve': 'evolve',
  'on_attack_end': 'attack_resolved',
  'on_destroy': 'destroy',
  'main': 'use_effect',
  // 誘発型効果（on_attack / on_own_turn_start / on_opp_turn_start 等）は effect_triggered
  'on_attack': 'effect_triggered',
  'on_own_turn_start': 'effect_triggered',
  'on_opp_turn_start': 'effect_triggered',
  'on_attacked': 'effect_triggered',
  'on_blocked': 'effect_triggered',
};

// ===== チュートリアルランナーへの一括通知ヘルパー =====
function _notifyTutorial(triggerCode, card, side) {
  const runner = (typeof window !== 'undefined') ? window._tutorialRunner : null;
  if (!runner || !runner.active) return;
  const evType = TUTORIAL_EVENT_MAP[triggerCode];
  if (!evType) return;
  // destroy は常に通知、それ以外はプレイヤー操作のみ通知
  if (evType !== 'destroy' && side !== 'player') return;
  const evData = {
    cardNo: card && card.cardNo,
    cardName: card && card.name,
    side,
  };
  if (evType === 'destroy') {
    evData.targetSide = (side === 'ai') ? 'opponent' : 'own';
  }
  // evolve イベントは進化後カードを targetCardNo として渡す (evolve_lv6 等の判定用)
  if (evType === 'evolve') {
    evData.targetCardNo = card && card.cardNo;
  }
  try { runner.notifyEvent(evType, evData); } catch (e) { console.error('[tutorial notify]', e); }
}

// ===== アクション直後の割り込みトリガー発火 =====
// evType: 'play' | 'evolve' | 'hatch' | 'use_effect' など
// 呼び出し側で await する
async function _tutorialInterruptAfter(evType) {
  const runner = (typeof window !== 'undefined') ? window._tutorialRunner : null;
  if (!runner || !runner.active) return;
  const triggerMap = {
    // 効果完了後
    'play':        'after_play',
    'evolve':      'after_evolve',
    'hatch':       'after_hatch',
    'use_effect':  'after_use_effect',
    // コスト支払い後（効果前）
    'play_cost':   'after_play_cost',
    'evolve_cost': 'after_evolve_cost',
  };
  const triggerKey = triggerMap[evType];
  if (!triggerKey) return;
  try { await runner.checkInterrupt(triggerKey); } catch (e) { console.error('[tutorial interrupt]', e); }
  // 割り込み完了後にキュー中の成功演出を flush（次の処理が走る前に必ず GREAT! を見せる）
  if (window._tutorialFlushSuccess) {
    try { await window._tutorialFlushSuccess(); } catch (_) {}
  }
}

// window からも呼べるようにする（battle-combat 等から利用）
if (typeof window !== 'undefined') {
  window._tutorialInterruptAfter = _tutorialInterruptAfter;
}

// ===== checkAndTriggerEffect =====
export function checkAndTriggerEffect(card, triggerType, callback, side, alreadyConfirmed) {
  if (!card) { callback && callback(); return; }
  if (!side) {
    const inPlayer = bs.player.battleArea.includes(card) || bs.player.tamerArea.includes(card) || bs.player.hand.includes(card);
    side = inPlayer ? 'player' : 'ai';
  }
  const triggerCode = TRIGGER_CODE_MAP[triggerType] || triggerType;
  // when_target_changed（アタックの対象が変更されたとき）用: 現在アタック中のカードの
  // 所属側を記録しておく。redirect_attackアクション実行時（subject:opp/both の反応中で
  // ctx.sideが反応元カードの所有者になっている場合も含む）に、本当の攻撃側を参照するため
  if (triggerCode === 'on_attack') {
    bs._currentAttackerSide = side; bs._attackingCard = card;
    // アタック宣言のレストで誘発した自分側の「レストしたとき」を、【アタック時】と同じ同時誘発の列に入れる
    const ex = bs._attackRestExtras;
    if (ex && Array.isArray(ex.entries) && (ex.card === card || (Array.isArray(card.stack) && card.stack.includes(ex.card)))) {
      bs._attackRestExtras = null;
      window._nextTriggerExtras = (Array.isArray(window._nextTriggerExtras) ? window._nextTriggerExtras : []).concat(ex.entries);
    }
  }
  // 登場/進化コストの支払い（「このデジモンをレストさせることで、支払う登場/進化コスト-2」エアドラモン LM-009）で
  // レストしたカードの「レストしたとき」は、登場/進化の手順の後に【登場時】【進化時】と同時に誘発したものとして同じ列に入れる
  // レストしたカードの反対側の「相手の／お互いの〜がレストしたとき」は、登場/進化した側の効果が全て終わってから発揮する
  let _costRests = [];
  if (triggerCode === 'on_play' || triggerCode === 'on_evolve') {
    _costRests = Array.isArray(bs._costRestPending) ? bs._costRestPending.slice() : [];
    const entries = _takeCostRestExtrasEE(bs, { bs, addLog, renderAll, updateMemGauge });
    if (entries.length > 0) window._nextTriggerExtras = (Array.isArray(window._nextTriggerExtras) ? window._nextTriggerExtras : []).concat(entries);
  }
  // チュートリアル通知（既存の動作には影響なし、active=falseなら何もしない）
  _notifyTutorial(triggerCode, card, side);
  const context = makeEffectContext(card, side);
  if (alreadyConfirmed) context.alreadyConfirmed = true;
  const _end = () => {
    if (isOnlineMode()) sendStateSync();
    callback && callback();
  };
  const _nextCostRest = () => {
    const r = _costRests.shift();
    if (!r) { _end(); return; }
    try { _fireWhenOppRestEE(r.side, bs, { bs, addLog, renderAll, updateMemGauge }, _nextCostRest, [r.card], { oppositeOnly: true }); }
    catch (e) { console.error('[costRestOpposite]', e); _nextCostRest(); }
  };
  _triggerEffectEE(triggerCode, card, side, context, _nextCostRest);
}

// ===== checkTurnStartEffects =====
export function checkTurnStartEffects(side, cb) {
  // チュートリアル通知（両サイド）。tutorial-runner 側で side を見て処理する
  if (typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active) {
    try { window._tutorialRunner.notifyEvent('turn_start', { side }); } catch (e) { console.error('[tutorial turn_start]', e); }
  }
  bs._usedLimits = {};
  const p = side === 'player' ? bs.player : bs.ai;
  // ターンの始まりで、相手のターンにバトルエリアに置かれたオプションの「置かれたターン」の印を外す（≪ディレイ≫は置かれた
  // ターンだけ使えない。公式 16-17-3）。以前はアクティブフェイズ（execUnsuspend）で外していたため、それより前の
  // 【自分のターン開始時】【ディレイ】（ブルー・スクランブル LM-028 等）が、相手のターンにセキュリティから置いたカードで使えなかった
  [...(p.tamerArea || []), ...(p.battleArea || [])].forEach(c => { if (c && c._placedTurnKey) delete c._placedTurnKey; });
  const area = [...p.battleArea, ...(p.tamerArea || [])];
  // ターンを始めた側のカードは【自分のターン開始時】。以前は CPU のターン開始で CPU のカードの【相手のターン開始時】を
  // 発揮していた（逆）。もう一方の側の【相手のターン開始時】は、自分の効果の後に fireOppTurnStart で発揮する
  // （クオンタモン LM-020「【相手のターン開始時】カードカテゴリー1つを宣言する」がプレイヤー側では発動しなかった）
  const trigger = '【自分のターン開始時】';
  const triggerCode = 'on_own_turn_start';
  const other = side === 'player' ? 'ai' : 'player';
  // オンラインでは相手のカードの効果は相手の端末が発揮する（相手側の【相手のターン開始時】は、相手が自分のターンを
  // 終えたときに相手の端末で発揮する。battle-phase.js のターン終了処理）
  const _cbOrig = cb;
  cb = () => (isOnlineMode() ? _cbOrig() : fireOppTurnStart(other, _cbOrig));
  // _hasRecipeTriggerEE はカード自身の recipe だけでなく、passive配列のキーワード
  // （辞書のレシピテンプレート）から解決されるトリガーも拾う（例: 急襲のon_own_turn_end）。
  // 文字列プロパティの有無だけを見る素朴なチェックだと、キーワード由来のトリガーを
  // 持つカードが対象カード一覧から漏れてしまう
  // 重なっている進化元の効果（進化元効果の【自分のターン開始時】等）を持つカードも拾う
  const cardsWithEffect = area.filter(c => c && (_hasRecipeTriggerEE(c, triggerCode) || _hasEvoStackTriggerEE(c, triggerCode)));
  if (cardsWithEffect.length === 0) { cb(); return; }
  let idx = 0;
  function next() {
    if (idx >= cardsWithEffect.length) { cb(); return; }
    checkAndTriggerEffect(cardsWithEffect[idx++], trigger, next);
  }
  next();
}

// ===== fireOppTurnStart =====
// side のカード（ターンプレイヤーではない側）の【相手のターン開始時】を発揮する。盤面全体（本体・進化元・付与された効果）を
// 走査するので、その側の任意のカード1枚（無ければ null）を起点に1回だけ呼ぶ（【相手のターン終了時】と同じ呼び方）
export function fireOppTurnStart(side, cb) {
  try {
    const te = window._triggerEffectFn;
    const p = side === 'player' ? bs.player : bs.ai;
    const any = (p.battleArea || []).find(c => c) || (p.tamerArea || []).find(c => c) || null;
    if (te) { te('on_opp_turn_start', any, side, null, () => cb && cb()); return; }
  } catch (e) { console.error('[fireOppTurnStart]', e); }
  cb && cb();
}

// ===== checkTurnEndEffects =====
export function checkTurnEndEffects(cb) {
  // チュートリアル通知（プレイヤーターン終了のみ、checkTurnEndEffectsは自分ターンのみ呼ばれる想定）
  if (typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active) {
    try { window._tutorialRunner.notifyEvent('turn_end', { side: 'player' }); } catch (e) { console.error('[tutorial turn_end]', e); }
  }
  const allCards = [...bs.player.battleArea, ...(bs.player.tamerArea || [])];
  // _hasRecipeTriggerEE はキーワード（passive配列のレシピテンプレート）由来のトリガーも
  // 拾う（急襲＝attack_at_end_phaseのon_own_turn_end等。checkTurnStartEffectsと同じ理由）
  // 重なっている進化元の【自分のターン終了時】（ニャロモン EX12-001「特徴VBを持つこのデジモンと他の自分のデジモンで
  // ジョグレス進化できる」）を持つカードも拾う（以前はカード自身のレシピだけを見ていて発動しなかった）
  const cardsWithEffect = allCards.filter(c => c && (_hasRecipeTriggerEE(c, 'on_own_turn_end') || _hasEvoStackTriggerEE(c, 'on_own_turn_end')));
  if (cardsWithEffect.length === 0) {
    // 場に無くても、［トラッシュ］【自分のターン終了時】（パラダイスロスト EX10-071）等のゾーン効果があれば始める
    if (typeof window !== 'undefined' && window._hasZoneTrigger && window._hasZoneTrigger(bs, 'player', 'on_own_turn_end')) {
      triggerEffectWrap('on_own_turn_end', null, 'player', makeEffectContext(null, 'player'), () => {
        if (isOnlineMode()) sendStateSync();
        _waitTurnEndIdle(cb);
      });
      return;
    }
    cb(); return;
  }
  // 【自分のターン終了時】は盤面全体（自分側）をまとめてスキャンして同時誘発として処理する（scanTriggers）ので、
  // 1回だけ呼ぶ（カードごとに呼ぶと、2枚目以降の呼び出しで同じ効果が二重に積まれる）
  // 効果の中で始めたアタック（「その後、〜でアタックできる」）・その【アタック時】等が全て終わってからターンを渡す
  // （ニャロモン EX12-001 → プロキシマモン → カノーヴァイスモンの【登場時】でメタルガルルモンがアタック中に、残りの
  // 効果を「使わない」にすると、アタックの途中で相手のターンに移っていた）
  checkAndTriggerEffect(cardsWithEffect[0], '【自分のターン終了時】', () => _waitTurnEndIdle(cb));
}
// こちらの効果・アタック（効果で宣言して止めているアタックも）・相手の端末の返事待ちが全て終わるまで待ってから cb()
function _waitTurnEndIdle(cb) {
  const t0 = Date.now();
  const busy = () => {
    try {
      if (window._isEffectProcessing && window._isEffectProcessing()) return true;
      if (window._isAttackInProgress && window._isAttackInProgress()) return true;
      if (window._hasOwnPendingEffectsShown && window._hasOwnPendingEffectsShown()) return true;
      if (bs._attackDeclHold || (Array.isArray(bs._heldAttackResumes) && bs._heldAttackResumes.length > 0)) return true;
      if (window._isOnlineWaiting && window._isOnlineWaiting()) return true;
    } catch (_) {}
    return false;
  };
  const tick = () => {
    if (busy()) { setTimeout(tick, 300); return; }
    cb && cb();
  };
  // 効果の処理の終わり（コールバックの直後）に始まるアタックの続きがあるので、少し待ってから判定する
  setTimeout(tick, 300);
}

// ===== applyPermanentEffects (wrapper) =====
export function applyPermanentEffectsWrap(side) {
  try { _applyPermanentEE(bs, side, makeEffectContext(null, side)); } catch (e) { console.error('[applyPermanentEffects]', e); }
}

// ===== expireBuffs (wrapper) =====
// (timing, ownerSide, endingSide) — endingSideは明示推奨
export function expireBuffsWrap(timing, ownerSide, endingSide) {
  try { _expireBuffsEE(bs, timing, ownerSide, endingSide); } catch (e) { console.error('[expireBuffs]', e); }
}

// ===== triggerEffect (wrapper) =====
export function triggerEffectWrap(code, card, side, ctx, cb) {
  try { _triggerEffectEE(code, card, side, ctx, cb); } catch (e) { console.error('[triggerEffect]', e); cb && cb(); }
}

// ===== fireOnAttackBothSubjectTriggers (wrapper) =====
// subject:"both" の on_attack（進化元含む）を、アタック宣言側の反対陣営に対して発火させる
export function fireOnAttackBothSubjectTriggersWrap(attackerSide, cb) {
  try { _fireOnAttackBothSubjectEE(attackerSide, bs, makeEffectContext(null, attackerSide === 'player' ? 'ai' : 'player'), cb); }
  catch (e) { console.error('[fireOnAttackBothSubjectTriggers]', e); cb && cb(); }
}

// ===== fireOnAttackOppSubjectTriggers (wrapper) =====
// subject:"opp" の on_attack（進化元含む）を、アタック宣言側の反対陣営（防御側）に対して発火させる
export function fireOnAttackOppSubjectTriggersWrap(attackerSide, cb) {
  try { _fireOnAttackOppSubjectEE(attackerSide, bs, makeEffectContext(null, attackerSide === 'player' ? 'ai' : 'player'), cb); }
  catch (e) { console.error('[fireOnAttackOppSubjectTriggers]', e); cb && cb(); }
}

// ===== fireOnMainPhaseStartTriggers (wrapper) =====
// 【自分のメインフェイズ開始時】(on_main_phase_start) を turnSide 自身の盤面で発火させる
export function fireOnMainPhaseStartTriggersWrap(turnSide, cb) {
  try { _fireOnMainPhaseStartEE(turnSide, bs, makeEffectContext(null, turnSide), cb); }
  catch (e) { console.error('[fireOnMainPhaseStartTriggers]', e); cb && cb(); }
}

// ===== fireOnOppMainPhaseStartTriggers (wrapper) =====
// 【相手のメインフェイズ開始時】(on_opp_main_phase_start) を turnSide の反対側の盤面で
// 発火させる。on_main_phase_start とは別のトリガーコード（辞書側も別コードで登録）
export function fireOnOppMainPhaseStartTriggersWrap(turnSide, cb) {
  try { _fireOnOppMainPhaseStartEE(turnSide, bs, makeEffectContext(null, turnSide === 'player' ? 'ai' : 'player'), cb); }
  catch (e) { console.error('[fireOnOppMainPhaseStartTriggers]', e); cb && cb(); }
}

// ===== Combat Hooks を構築 =====
export function buildCombatHooks() {
  return {
    checkAndTriggerEffect,
    makeEffectContext,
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
      // 【進化時】は、進化したデジモン自身が持っていなくても、進化元の効果や他のカードの「デジモンが進化したとき」
      // （ゾンビプルートモン BT26-079 等）が誘発するので、常に誘発の処理（scanTriggers）を通す（【登場時】と同じ扱い）
      if (trig === 'on_evolve') return true;
      return trig ? _hasRecipeTriggerEE(card, trig) : false;
    },
    hasEvoKeyword: (card, kw) => {
      if (!card) return false;
      const map = {
        '【登場時】': 'on_play', '【進化時】': 'on_evolve',
        '【アタック時】': 'on_attack', '【アタック終了時】': 'on_attack_end',
        '【消滅時】': 'on_destroy', '【セキュリティ】': 'security',
      };
      const trig = map[kw];
      return trig ? _hasEvoStackTriggerEE(card, trig) : false;
    },
    applyPermanentEffects: applyPermanentEffectsWrap,
    expireBuffs: expireBuffsWrap,
    triggerEffect: triggerEffectWrap,
    fireOnAttackBothSubjectTriggers: fireOnAttackBothSubjectTriggersWrap,
    fireOnAttackOppSubjectTriggers: fireOnAttackOppSubjectTriggersWrap,
  };
}

// ===== Online Modules 用の効果系コールバック =====
export function buildOnlineEffectHooks() {
  return {
    checkTurnStartEffects,
    applyPermanentEffects: (side) => { try { _applyPermanentEE(bs, side, { bs, side }); } catch (_) {} },
    expireBuffs: (timing, ownerSide, endingSide) => { try { _expireBuffsEE(bs, timing, ownerSide, endingSide); } catch (_) {} },
  };
}

// ===== IkuCallbacks を構築 =====
export function buildIkuCallbacks() {
  return {
    onHatch: (card) => {
      if (isOnlineMode()) sendCommand({ type: 'hatch', cardName: card.name, cardImg: card.imgSrc || '' });
      // チュートリアル通知 + 指差し/吹き出しの即時消去
      if (typeof window !== 'undefined' && window._tutorialRunner && window._tutorialRunner.active) {
        if (window._tutorialHideInstruction) {
          try { window._tutorialHideInstruction(); } catch (e) {}
        }
        try { window._tutorialRunner.notifyEvent('hatch', { cardNo: card.cardNo, cardName: card.name }); }
        catch (e) { console.error('[tutorial hatch]', e); }
      }
      renderAll();
      fxHatchEffect(card, async () => {
        // バトル演出（孵化アニメ）終了 → 成功演出を表示してから次へ
        if (window._tutorialFlushSuccess) await window._tutorialFlushSuccess();
        if (window._tutorialInterruptAfter) await window._tutorialInterruptAfter('hatch');
        // 全工程完了 → 次ステップ表示を解放
        if (window._tutorialBattleDone) window._tutorialBattleDone();
        breedActionDone();
      });
    },
    onBreedMove: (card) => {
      if (isOnlineMode()) {
        sendCommand({ type: 'breed_move', cardName: card.name, cardImg: card.imgSrc || '' });
        sendStateSync();
      }
      try { _applyPermanentEE(bs, 'player', makeEffectContext(null, 'player')); } catch (_) {}
      renderAll();
      // 「バトルエリアへ移動！」を出してから【移動時】へ（CPU が移動したとき aiPhaseBreed と同じ演出）
      showPhaseAnnounce('🚀 バトルエリアへ移動！', '#00fbff', () => {
        // 【移動時】: 育成エリア→バトルエリア移動で誘発（【登場時】とは別トリガー）
        checkAndTriggerEffect(card, '【移動時】', () => {
          renderAll();
          breedActionDone();
        }, 'player');
      });
    },
  };
}

// ===== 共通window公開 =====
export function setupCommonWindowExports() {
  // UI系
  window.showBCD = showBCD;
  window.closeBCD = closeBCD;
  window.showTrash = showTrash;
  window.renderAll = renderAll;
  window._addLog = addLog; // 効果エンジン側からバトルログに書く（バースト進化の終了等）

  // Phase 3: フェーズ進行
  window.onEndTurn = onEndTurn;
  window.skipBreedPhase = skipBreedPhase;
  window.doIkuMove = () => { doIkuMove(); }; // 育成フェイズの終了は onBreedMove（演出・【移動時】の後）で行う
  window.showYourTurn = showYourTurn;
  window.showPhaseAnnounce = showPhaseAnnounce;
  window._fxHatchEffect = fxHatchEffect; // 効果で孵化したときも育成フェイズの孵化と同じ演出（effect-engine.js hatch）
  window.showSkipAnnounce = showSkipAnnounce;

  // Phase 4: 戦闘
  window.doPlay = doPlay;
  window.offerAssemblyThenPlay = offerAssemblyThenPlay;
  window.doEvolve = doEvolve;
  window.offerHandJogressOnEmpty = offerHandJogressOnEmpty;
  window.doEvolveIku = doEvolveIku;
  window.doEvolveTamer = doEvolveTamer;
  window.doEvolveFromTamer = doEvolveFromTamer;
  window.canEvolveOntoTamer = canEvolveOntoTamer;
  window.doEvolveFromEffect = doEvolveFromEffect;
  window.doJogressFromEffect = doJogressFromEffect;
  window._fxJogressFusion = fxJogressFusion;
  window.doLink = doLink;
  window._meetsLinkCondition = (card, base) => { try { return meetsLinkCondition(card, base); } catch (_) { return true; } };
  window.canEvolveOnto = canEvolveOnto;
  window._doTrainingEffect = (card, side) => { doTrainingEffect(card, side); renderAll(); };
  window._getAppGattaiCandidates = getAppGattaiCandidates;
  window._doAppGattaiEvolve = doAppGattaiEvolve;
  window._doAppGattaiFromEffect = doAppGattaiFromEffect;
  window.startAttack = startAttack;
  window.cancelAttack = cancelAttack;
  window.resolveAttackTarget = resolveAttackTarget;

  // チュートリアル相手AIスクリプト用 helper
  window._aiScriptPlayCard      = aiScriptPlayCard;
  window._aiScriptEvolveBattle  = aiScriptEvolveBattle;
  window._aiScriptEvolveBreed   = aiScriptEvolveBreed;
  window._aiScriptMoveToBattle  = aiScriptMoveToBattle;
  window._aiScriptAttack        = aiScriptAttack;
  window.battleVictory = battleVictory;
  window.battleDefeat = battleDefeat;

  // 効果エンジン連携
  window._triggerMainEffect = function(card, callback) {
    const inPlayer = bs.player.battleArea.includes(card) || bs.player.tamerArea.includes(card);
    const side = inPlayer ? 'player' : 'ai';
    try { _triggerEffectEE('main', card, side, makeEffectContext(card, side), callback); }
    catch (_) { callback && callback(); }
  };

  // ［トラッシュ］【メイン】等、ゾーンにあるカードの起動効果（ゾンビプルートモン BT26-079）。
  // トラッシュ一覧の「効果を使う」ボタン（battle-render.js showTrash）と CPU のメインフェイズから呼ぶ
  window._activateZoneMainEffect = function(card, side, zone, callback) {
    try { _activateZoneMainEE(card, side, zone, makeEffectContext(card, side), callback); }
    catch (e) { console.error('[activateZoneMainEffect]', e); callback && callback(); }
  };
  window._getUsableZoneMainEffects = function(side, zone) {
    try { return _getUsableZoneMainEE(bs, side, zone); } catch (_) { return []; }
  };

  // カード移動の演出が再生中か数える（window._fxAnimActive）。演出の途中で次の効果のポップアップを出さないよう、
  // battle-online.js の _waitFxIdle がこれも見て待つ（相手の効果で自分のトラッシュのカードがデッキに戻る演出等、
  // 演出キューを通らない演出があるため）
  // 2枚以上がまとめて動くときは、先に一覧の演出（_showMoveBatch）を1回出し、続く1枚ずつの移動演出は
  // その枚数ぶん省略する（window._fxMoveBatchSkip。effect-engine.js の _moveBatchIntro が立てる）
  window._fxMoveBatchSkip = 0;
  window._showMoveBatch = (cards, fromLabel, toLabel, callback, faceDown, spots) => {
    // 「OK」待ちの間は演出中として数えない（相手の画面の演出待ち _waitFxIdle がこちらのOKを待って止まらないように）
    let ended = false;
    const end = () => { if (ended) return; ended = true; callback && callback(); };
    // 一覧で見せてから、1枚ずつ次々に盤面の実際の場所へ入る。spots: 場所の指定（battle-fx.js _moveSpots）
    try { fxCardMoveMulti(cards, fromLabel, toLabel, end, faceDown, spots); } catch (_) { end(); }
  };
  window._fxCardMove = (card, fromLabel, toLabel, callback, faceDown, spots) => {
    // 効果を受ける演出（手札に戻す・デッキに戻す等）を出した直後の同じカードは、移動演出を重ねない
    if (card && Array.isArray(window._fxHitRecent) && window._fxHitRecent.some(e => e && Date.now() - e.at < 8000 && (e.card === card || (card._remoteFx && e.name && e.name === card.name)))) {
      setTimeout(() => { callback && callback(); }, 0); return;
    }
    // VS画面の決着・効果での消滅回避（稲妻）の演出で「代わりにトラッシュへ送るカード」を見せている間は、
    // 同じカードのトラッシュへの移動演出を重ねない（window._fxMoveHold。battle-combat.js / effect-engine.js が立てる）
    if (window._fxMoveHold > 0 && /トラッシュ/.test(String(toLabel || ''))) { setTimeout(() => { callback && callback(); }, 0); return; }
    const _skSet = window._fxMoveBatchSkipCards instanceof Set ? window._fxMoveBatchSkipCards : null;
    if (window._fxMoveBatchSkip > 0 && !(window._fxMoveBatchSkipAt && Date.now() - window._fxMoveBatchSkipAt > 20000)
        && (!_skSet || _skSet.has(card))) {
      window._fxMoveBatchSkip--;
      if (_skSet) _skSet.delete(card);
      setTimeout(() => { callback && callback(); }, 0);
      return;
    }
    // 一覧に出していないカードの移動は省略しない（一覧の分の省略はそのまま残す）
    if (!(_skSet && _skSet.size > 0 && window._fxMoveBatchSkip > 0)) { window._fxMoveBatchSkip = 0; window._fxMoveBatchSkipCards = null; }
    window._fxAnimActive = (window._fxAnimActive || 0) + 1;
    let ended = false;
    const end = () => { if (ended) return; ended = true; window._fxAnimActive = Math.max(0, (window._fxAnimActive || 0) - 1); callback && callback(); };
    try { fxCardMove(card, fromLabel, toLabel, end, faceDown, spots); } catch (_) { end(); }
  };
  // 反応系の効果（デッキが増えたとき等）は呼び出し元が演出関数を持っていないことがあるので、共通の演出関数を公開する
  window._fxAnimFns = { doDraw, showPlayEffect, showEvolveEffect, showDestroyEffect, showSecurityCheck, showBattleResult, showDrawEffect, showOptionEffect };
  // 効果で登場/使用するとき、処理に演出の関数が渡されていない経路（【デコード】等の「離れるとき」・反応の効果）でも
  // 登場/使用の演出を出す（effect-engine.js は ctx.showPlayEffect が無ければ window.showPlayEffect を使う。以前は未登録で、
  // ユノモン：ヒステリックモードの【デコード】で登場したパンプモンの演出が自分の画面に出なかった）
  window.showPlayEffect = showPlayEffect;
  window.showOptionEffect = showOptionEffect;
  window._showDestroyBatch = showDestroyBatch;
  window._fxLinkEffect = fxLinkEffect;
  window._fxEffectBattle = fxEffectBattle;
  window._fxMultiLinkEffect = fxMultiLinkEffect; // 3枚以上をまとめてリンクする特別演出（ダンテモン等） // 効果によるバトルの演出（effect-engine.js _resolveCombatAction / battle-online.js） // 効果でのリンク・相手のリンクの演出（effect-engine.js / battle-online.js）
  window._fxBuffStatus = fxBuffStatus;
  window._fxShuffle = fxShuffle;

  // 《オーバーフロー》: 描画前に場と下のカードから居なくなったオーバーフロー持ちのカードを処理する（effect-engine.js checkOverflow）
  window._checkOverflow = function() {
    try { _checkOverflowEE(bs, makeEffectContext(null, 'player')); } catch(e) { console.error('[overflow]', e.message); }
  };
  // 手札に今使える［手札］【カウンター】【ブラスト進化】等があるか（state_sync の handBlast。effect-engine.js handHasBlastCounter）
  window._handHasBlastCounter = function(p) {
    try { return _handHasBlastCounterEE(p); } catch(e) { return false; }
  };
  window._applyPermanentEffects = function() {
    try { _applyPermanentEE(bs, 'player', makeEffectContext(null, 'player')); } catch(e) { console.error('[applyPerm player]', e.message); }
    try { _applyPermanentEE(bs, 'ai', makeEffectContext(null, 'ai')); } catch(e) { console.error('[applyPerm ai]', e.message); }
  };

  // battle-phase.js（オンラインのターン終了）から自分のカードの【相手のターン開始時】を発揮するための入口
  window._fireOppTurnStart = fireOppTurnStart;

  window._triggerEffectFn = function(triggerCode, card, side, ctx, callback) {
    const fullCtx = makeEffectContext(card, side);
    try { _triggerEffectEE(triggerCode, card, side, fullCtx, callback); }
    catch (_) { callback && callback(); }
  };

  // 「自分のブロッカーがブロックしたとき」誘発（八神太一(黒) 等）を window から呼べるように
  window._fireWhenOwnBlock = function(blockOwnerSide, _bs, ctxBase, done) {
    try { _fireWhenOwnBlockEE(blockOwnerSide, _bs || bs, ctxBase || { bs, addLog, renderAll, updateMemGauge }, done); }
    catch (_) { done && done(); }
  };

  // 「相手のデジモンがプレイヤーにアタックしたとき」誘発（ロゼモン BT1-082 等）
  // attackerSide = アタックしたデジモンがいる側。反対側のカードが反応する。
  window._fireWhenOppAttack = function(attackerSide, _bs, ctxBase, done) {
    try { _fireWhenOppAttackEE(attackerSide, _bs || bs, ctxBase || { bs, addLog, renderAll, updateMemGauge }, done); }
    catch (_) { done && done(); }
  };

  // オンライン対戦: 相手機から委譲された反応系トリガー(when_opp_rest等)を、
  // こちら（カードの本当の持ち主）側で side='player' として実際に発揮する
  // （battle-online.js の fx_reactionDelegate 受信ハンドラから呼ばれる）
  window._fireDelegatedReactionTriggers = function(recipeKey, _bs, ctxBase, done, cmd) {
    try { _fireDelegatedReactionEE(recipeKey, _bs || bs, ctxBase || { bs, addLog, renderAll, updateMemGauge }, done, cmd); }
    catch (e) { console.error('[_fireDelegatedReactionTriggers]', recipeKey, e); done && done(); }
  };

  // オンライン対戦: 相手の効果で「自分の手札をN枚（N枚になるまで）破棄する」よう依頼されたとき、
  // こちら（手札の持ち主）が自分の画面で選んで破棄する
  // （battle-online.js の fx_handDiscardRequest 受信ハンドラから呼ばれる）
  window._runDelegatedHandDiscard = function(req, _bs, ctxBase, done) {
    try { _runDelegatedHandDiscardEE(req, _bs || bs, ctxBase || { bs, addLog, renderAll, updateMemGauge }, done); }
    catch (e) { console.error('[_runDelegatedHandDiscard]', e); done && done({ count: 0, names: [] }); }
  };

  // 相手の効果で自分の置いてあるオプションが破棄されたとき、そのカード自身の「破棄されたとき」を自分の端末で発揮する
  // （battle-online.js の card_removed 受信から。ルーク・デヴァイス P-159）
  window._fireOnlineFieldDiscard = function(card, done) {
    const ctxBase = {
      bs, addLog, renderAll, updateMemGauge, doDraw, showDrawEffect,
      showPlayEffect, showEvolveEffect, showDestroyEffect, showSecurityCheck, showBattleResult,
      showOptionEffect,
    };
    if (typeof window._fireOwnFieldDiscard !== 'function') { done && done(); return; }
    try { window._fireOwnFieldDiscard(card, bs, ctxBase, done); }
    catch (e) { console.error('[_fireOnlineFieldDiscard]', e); done && done(); }
  };

  // 消滅時/バトル消滅時/自分のデジモンが消滅したとき の誘発をまとめて発火する
  // （battle-online.js のオンラインブロック解決で呼ぶ）
  // sides: ['ai','player'] のような配列、destroyedCardsBySide: { ai: card, player: card }
  window._fireOnlineDestroyChain = function(sides, destroyedCardsBySide, done) {
    // 演出コールバックも渡す（makeEffectContextと同じ構成）。
    // これが無いと on_destroy レシピの summon_from_trash / summon_token 等で
    // 登場演出（showPlayEffect）が発火しない。
    const ctxBase = {
      bs, addLog, renderAll, updateMemGauge, doDraw, showDrawEffect,
      showPlayEffect, showEvolveEffect, showDestroyEffect, showSecurityCheck, showBattleResult,
      showOptionEffect,
    };
    let i = 0;
    const next = () => {
      if (i >= sides.length) { done && done(); return; }
      const s = sides[i++];
      const dc = destroyedCardsBySide && destroyedCardsBySide[s];
      // 「消滅した時」（when_own_destroyed=同sideの他カードの反応）を先に解決し、
      // 「消滅時」（on_destroy/on_battle_destroy=消滅したカード自体の効果）を最後に解決する
      // （effect-engine.js の fireDestroyChain / battle-combat.js の _fireDestroyChain と
      // 同じ順序。ここだけ従来のon_destroy優先の順序が残っていたため統一した）
      try {
        _fireWhenOwnDestroyedEE(s, bs, ctxBase, () => {
          try {
            _fireOnDestroyEE(s, bs, ctxBase, () => {
              try { _fireOnBattleDestroyEE(s, bs, ctxBase, next, dc); } catch(_) { next(); }
            }, dc);
          } catch(_) { next(); }
        });
      } catch(_) { next(); }
    };
    next();
  };

  // スクロールボタン
  window.scrollHand = function(direction) {
    const el = document.getElementById('hand-wrap');
    if (el) el.scrollBy({ left: direction * 80, behavior: 'smooth' });
  };
  window.scrollBattleRow = function(side, direction) {
    const el = document.getElementById(side + '-battle-row');
    if (el) el.scrollBy({ left: direction * 80, behavior: 'smooth' });
  };

  // HTML onclick から呼ばれる補助関数
  window.hideCardActionMenu = function() {
    const menu = document.getElementById('card-action-menu');
    const backdrop = document.getElementById('card-action-backdrop');
    if (menu) menu.style.display = 'none';
    if (backdrop) backdrop.style.display = 'none';
  };
  window.closePhaseOverlay = function() {
    const el = document.getElementById('phase-desc-overlay');
    if (el) el.style.display = 'none';
  };
}

// ===== 共通セットアップ（フック接続 + 演出エンジン + window公開）=====
export function setupCommonHooks() {
  // Combat Hooks
  setCombatHooks(buildCombatHooks());

  // Phase Hooks（ターン開始/終了時効果）
  // ※ checkAndTriggerEffect: battle-phase.js側の既定はno-op（(_c,_t,cb)=>cb()）のため、
  //   ここで実装（本ファイルのcheckAndTriggerEffect）を渡さないと育成エリア移動時の
  //   【移動時】発火（doIkuMove等）が常に空振りする
  setPhaseHooks({
    checkTurnStartEffects,
    checkTurnEndEffects,
    checkAndTriggerEffect,
    fireOnMainPhaseStartTriggers: fireOnMainPhaseStartTriggersWrap,
    fireOnOppMainPhaseStartTriggers: fireOnOppMainPhaseStartTriggersWrap,
  });

  // 演出エンジン接続
  registerFxRunners(getFxRunners());

  // 育成エリア操作コールバック
  setIkuCallbacks(buildIkuCallbacks());

  // window公開
  setupCommonWindowExports();
}
