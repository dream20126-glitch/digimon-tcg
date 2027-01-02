/**
 * battle-online.js — Firebase Realtime DB オンライン同期
 *
 * コマンド送受信・状態同期・ブロック応答・演出同期
 * オフライン（AI対戦）時は全関数がno-opで安全
 */

import { bs } from './battle-state.js';
import { addLog, showScreen } from './battle-ui.js';
import { renderAll, updateMemGauge, updatePhaseBadge, cardImg } from './battle-render.js';
import { rtdb, ref, set, onValue, remove, onChildAdded } from './firebase-config.js';
import { applyBattleBuffs, removeBattleBuffs } from './battle-combat.js';
import { hasRecipeTrigger as _hasRecipeTrigger } from './effect-engine.js';

// デッキの上/下に置く（デジタマカードはデジタマデッキへ。effect-engine.js の _putToDeck）
function _putDeck(owner, card, top) {
  if (window._putCardToDeck) { window._putCardToDeck(owner, card, top); return; }
  if (top) owner.deck.unshift(card); else owner.deck.push(card);
}
// 何枚以上なら「並べて見せて、まとめて移動」にするか（effect-engine.js の MOVE_BATCH_MIN とそろえる）
const MOVE_BATCH_MIN = 2;

// ===== オンライン状態 =====
let _onlineMode = false;
let _onlineRoomId = null;
let _onlineMyKey = null;       // 'player1' | 'player2'
let _onlineCmdListener = null; // Firebaseリスナー解除関数
let _onlineCmdSeq = 0;         // 自分の送信専用連番（受信側のしきい値とは完全に分離する）
// 送信者ごとの受信済み連番しきい値（重複排除用）。かつては_onlineCmdSeq 1変数を送信/受信
// 両方に使い回していたため、双方が相手の最新連番を受信する前に連続送信すると同じ
// Firebaseパス（rooms/{roomId}/commands/{seq}）に書き込んで片方が消えることがあった。
// 送信者ごとにパス(commands/{fromKey}/{seq})と連番空間を完全に分離して解消する。
let _lastSeqBySender = {};

// commands ノード（送信者ごとにネストされた {fromKey: {seq: cmd}} 構造）を
// フラットなコマンド配列に変換する
let _pendingBlockCallback = null;
let _pendingBlockResponse = null;
let _pendingSecEffectCallback = null;
let _pendingSecEffectResponse = null;
// 反応の委譲の完了待ち。2つ以上重なることがあるので順番待ちの列で持つ（以前は1つしか覚えておらず、
// 2つ目の待ちで1つ目の完了待ちが上書きされ、「相手が効果を確認中」の表示が消えずに残っていた）
let _reactionDelegateWaiters = [];
let _pendingReactionDelegateResponse = null;
let _pendingLeaveBattleDelegateCallback = null; // fx_leaveBattleDelegate の返事待ち（callback(canceled)）
let _pendingFlushDeferredEvoCallback = null;    // fx_flushDeferredEvo の返事待ち
let _pendingBlockBattleDoneCallback = null;     // block_battle_done（防御側のブロックのバトル解決の完了）待ち
let _pendingBlockBattleDoneResponse = null;     // 待ち始める前に届いた block_battle_done
let _pendingBarrierCallback = null; // fx_barrierRequest 送信側の応答待ち（cb(used)）
let _pendingOppDeckPeekCallback = null; // fx_oppDeckPeekRequest 送信側の応答待ち（cb(cards)）
let _pendingHandDiscardCallback = null; // fx_handDiscardRequest 送信側の応答待ち（cb(result)）
let _pendingHandDiscardResponse = null; // 待ち開始前に届いた fx_handDiscardDone の結果
let _pendingOwnDestroyFire = null; // card_removed受信済みだがon_destroy発火待ちのカード（1件分）
let _pendingOwnDestroyDoneCallback = null;
let _ownDestroyStarting = 0; // 合図を受けて、消滅時チェーンを始めるまで（演出の終わり待ち）の間
let _ownDestroyWaitCards = []; // 相手の合図待ちの、消滅した自分のカード（発揮待ちの表示用）
let _pendingOwnDestroyList = []; // 相手の合図待ちの、消滅した自分のカードごとの消滅時チェーン { card, fire }
// 合図（fx_ownDestroyReady）で、たまっている消滅時チェーンを持ち主（自分）が選んだ順に発揮する
// 演出の列（enqueueFx）が空になり、続けて届く演出も無くなってから（少し待って空のまま）go()
function _afterRemoteFxIdle(go) {
  let idleSince = null;
  const t0 = Date.now();
  const tick = () => {
    const busy = _fxRunning || _fxQueue.length > 0 || (window._fxAnimActive > 0);
    if (busy && Date.now() - t0 < 20000) { idleSince = null; setTimeout(tick, 150); return; }
    if (idleSince === null) idleSince = Date.now();
    if (Date.now() - idleSince < 400 && Date.now() - t0 < 20000) { setTimeout(tick, 100); return; }
    go();
  };
  tick();
}
// 相手の返事を待つ全面の待ち画面は、こちらの端末で効果を処理している間（委譲された反応・自分の消滅時効果等で
// カードや対象を選んでいる間）は隠す。待ち画面の方が手前にあり、選ぶ画面を覆って操作できずに止まっていた
// （ブロックの両者消滅で、相手の消滅時効果を待っている間に久遠寺マコト BT26-095 の「下に置くカード」を選べなかった）
// 相手の端末で消滅が起きた（card_removed / own_card_removed）: この後に誘発する自分の「デジモンが消滅したとき」を発揮待ちに表示
let _blkSubjSides = [];
function _previewSubjDestroySide(side, card) {
  // card: 消滅したデジモン（「進化元を持つLv.5以上の自分のデジモンが消滅したとき」等の発動の条件の判定用。EX1-066）
  if (typeof window._hudPreviewSubjectDestroy === 'function') window._hudPreviewSubjectDestroy([side], true, card ? [card] : undefined);
}
// 相手の効果でこちらの演出（ドロー・デッキ破棄等）を出す間、相手の発動ポップアップ（前面に出ている）を隠し、終わったら戻す
function _hideRemoteAnnounceWhile() {
  const el = document.getElementById('_remote-effect-announce');
  if (!el) return () => {};
  const prev = el.style.display;
  el.style.display = 'none';
  return () => { if (el.parentNode) el.style.display = prev || 'flex'; };
}
function _autoHideWhileLocalEffect(ov) {
  const tick = () => {
    if (!ov.parentNode) return;
    const busy = !!(window._isEffectRunning && window._isEffectRunning());
    ov.style.display = busy ? 'none' : 'flex';
    setTimeout(tick, 200);
  };
  tick();
}
function _queueOwnDestroyFire(card, fire) {
  _pendingOwnDestroyList.push({ card, fire });
  _pendingOwnDestroyFire = (afterDone) => {
    const list = _pendingOwnDestroyList; _pendingOwnDestroyList = [];
    // 同じ相手の効果の中で誘発して保留になっている自分の効果があれば、まとめて発揮する順番を選ぶ（effect-engine.js）
    if (typeof window._mergeOwnDestroyWithPending === 'function'
        && window._mergeOwnDestroyWithPending(list.map(x => ({ card: x.card, fire: x.fire })), () => { renderAll(); sendStateSync(); afterDone && afterDone(); })) return;
    const runOne = (c, nx) => { const it = list.find(x => x.card === c); if (it) it.fire(nx); else nx(); };
    if (window._runDestroyChainsInChosenOrder) window._runDestroyChainsInChosenOrder(list.map(x => x.card), runOne, afterDone);
    else { let i = 0; const step = () => { if (i >= list.length) { afterDone && afterDone(); return; } list[i++].fire(step); }; step(); }
  };
}
let _pendingOwnDestroyDoneResponse = null;
let _nonTurnPlayerReactionDraining = false; // bs._pendingNonTurnPlayerReactionsを順に発揮中かどうか
let _deferStuckWatchdog = null; // active:false未受信のまま保留し続けるのを防ぐフェイルセーフタイマー

// 非ターンプレイヤー側の発揮待ち効果（セキュリティで登場したカードの登場時、消滅時等）を
// 1件ずつ順番に発揮する（公式ルール15-4-4「発揮待ち」）。テイマーの登場時効果ポップアップの
// 上に消滅時効果ポップアップが重なって表示されるのを防ぐため、fx_ownDestroyReady側も
// この同じ待ち行列を経由させ、既に発揮中の効果が終わるまで割り込ませない。
function _drainNonTurnPlayerReactionQueue() {
  const queueLenAtCall = (bs._pendingNonTurnPlayerReactions || []).length;
  if (_nonTurnPlayerReactionDraining) {
    if (queueLenAtCall > 0) console.warn('[_drainNonTurnPlayerReactionQueue] 既に排出中のためスキップ (queue=' + queueLenAtCall + ')');
    return;
  }
  // まだターンプレイヤー側の同時誘発が解決中（active:trueの間）は、ここでは発揮を開始しない。
  // active:false受信時に改めてこの関数が呼ばれて排出される
  if (bs._deferNonTurnPlayerTriggers) {
    if (queueLenAtCall > 0) console.warn('[_drainNonTurnPlayerReactionQueue] active:false待ちのためスキップ (queue=' + queueLenAtCall + ')');
    // フェイルセーフ: active:false受信の見逃し等でここが永久にブロックされないよう、
    // 一定時間後に強制的に保留を解除して排出する（本来は fx_deferOppNonTurnPlayerTriggers
    // の active:false 受信で解除されるのが正常系）
    // 時間切れでの強制解除はしない（相手がバトルに勝ったとき等の効果を選んでいる途中で解除されてしまうため。2026-10-25）
    if (false && !_deferStuckWatchdog) {
      _deferStuckWatchdog = setTimeout(() => {
        _deferStuckWatchdog = null;
        if (bs._deferNonTurnPlayerTriggers) {
          console.warn('[_drainNonTurnPlayerReactionQueue] active:false未受信のまま10秒経過 → 強制解除');
          bs._deferNonTurnPlayerTriggers = false;
          _drainNonTurnPlayerReactionQueue();
        }
      }, 10000);
    }
    return;
  }
  _nonTurnPlayerReactionDraining = true;
  const step = () => {
    const queue = bs._pendingNonTurnPlayerReactions;
    if (!queue || queue.length === 0) {
      _nonTurnPlayerReactionDraining = false;
      // 相手機に委譲された消滅時効果等（memory_plus等でbs._pendingTurnEndが立つ場合が
      // ある）が、通常のcheckPendingTurnEnd呼び出し地点より後にここで解決することがある。
      // キューが完全に空になったこのタイミングで改めて判定し、ターン終了の持ち越しを防ぐ
      if (bs._pendingTurnEnd && window._checkPendingTurnEndOnly) {
        try { window._checkPendingTurnEndOnly(); } catch (_) {}
      }
      return;
    }
    const fn = queue.shift();
    try { fn(step); } catch (e) { console.error('[_drainNonTurnPlayerReactionQueue] 反応実行中に例外', e); step(); }
  };
  step();
}

// 最近消滅したスロットの追跡（state_syncによるカード復活を防止）
// { side: 'ai'|'player', slotIdx: number, time: number }
let _recentlyDestroyed = [];
const DESTROY_COOLDOWN = 5000; // 5秒間はstate_syncでの復活を無視

function markDestroyed(side, slotIdx) {
  _recentlyDestroyed.push({ side, slotIdx, time: Date.now() });
  // 古いエントリを削除
  _recentlyDestroyed = _recentlyDestroyed.filter(d => Date.now() - d.time < DESTROY_COOLDOWN);
}

function isRecentlyDestroyed(side, slotIdx) {
  return _recentlyDestroyed.some(d => d.side === side && d.slotIdx === slotIdx && Date.now() - d.time < DESTROY_COOLDOWN);
}

// 最近進化元が変更されたスロットの追跡（state_syncによる復元を防止）
let _recentlyEvoModified = [];
const EVO_MOD_COOLDOWN = 5000;

function markEvoModified(side, slotIdx) {
  _recentlyEvoModified.push({ side, slotIdx, time: Date.now() });
  _recentlyEvoModified = _recentlyEvoModified.filter(d => Date.now() - d.time < EVO_MOD_COOLDOWN);
}

function isRecentlyEvoModified(side, slotIdx) {
  return _recentlyEvoModified.some(d => d.side === side && d.slotIdx === slotIdx && Date.now() - d.time < EVO_MOD_COOLDOWN);
}

// 最近suspended状態を変更したスロットの追跡（state_syncによる上書きを防止）
// { side, slotIdx, suspended, time }
let _recentlySuspendChanged = [];
const SUSPEND_COOLDOWN = 5000;

function markSuspendChanged(side, slotIdx, suspended) {
  _recentlySuspendChanged.push({ side, slotIdx, suspended, time: Date.now() });
  _recentlySuspendChanged = _recentlySuspendChanged.filter(d => Date.now() - d.time < SUSPEND_COOLDOWN);
}

function recentSuspendOverride(side, slotIdx) {
  const e = _recentlySuspendChanged.find(d => d.side === side && d.slotIdx === slotIdx && Date.now() - d.time < SUSPEND_COOLDOWN);
  return e ? e.suspended : null;
}

// 最近期限切れで削除されたバフの追跡（state_syncによる復元を防止）
let _recentlyExpiredBuffs = []; // {cardName, type, duration, time}
const BUFF_EXPIRE_COOLDOWN = 8000;

export function markBuffExpired(cardName, type, duration) {
  console.log('[buff-mark]', cardName, type, duration);
  _recentlyExpiredBuffs.push({ cardName, type, duration, time: Date.now() });
  _recentlyExpiredBuffs = _recentlyExpiredBuffs.filter(e => Date.now() - e.time < BUFF_EXPIRE_COOLDOWN);
}

function isBuffRecentlyExpired(cardName, type, duration) {
  const found = _recentlyExpiredBuffs.some(e => e.cardName === cardName && e.type === type && e.duration === duration && Date.now() - e.time < BUFF_EXPIRE_COOLDOWN);
  if (found) console.log('[buff-skip]', cardName, type, duration);
  return found;
}

// ===== 外部モジュール参照（battle.jsから注入） =====
let _modules = {
  showYourTurn: null,
  showPhaseAnnounce: null,
  startPhase: null,
  showPlayEffect: null,
  showEvolveEffect: null,
  showSecurityCheck: null,
  showBattleResult: null,
  showDestroyEffect: null,
  showDirectAttack: null,
  showOptionEffect: null,
  showBlockConfirm: null,
  showBlockerSelection: null,
  showGameEndOverlay: null,
  fxSAttackPlus: null,
  fxRemoteEffect: null,
  fxRemoteEffectClose: null,
  checkTurnStartEffects: null,
  applyPermanentEffects: null,
  expireBuffs: null,
};

/**
 * 外部モジュールの関数参照を注入
 */
export function setOnlineModules(modules) {
  Object.assign(_modules, modules);
}

// ===== 演出キュー（受信側で演出が並列起動してバチバチするのを防止） =====
let _fxQueue = [];
let _fxRunning = false;

function enqueueFx(fn) {
  _fxQueue.push(fn);
  if (!_fxRunning) drainFxQueue();
}

function drainFxQueue() {
  if (_fxQueue.length === 0) { _fxRunning = false; return; }
  _fxRunning = true;
  const fn = _fxQueue.shift();
  // 受信側の演出実行中はfxコマンド送信を抑制（ping-pong防止）
  window._suppressFxSend = true;
  // 演出と演出の間に小休止を入れ、立て続けに表示されないようにする。
  // 安全弁: fn が done を呼ばなくても一定時間で次へ進む（キュー停止防止）。
  let _advanced = false;
  const _advance = () => {
    if (_advanced) return;
    _advanced = true;
    clearTimeout(_safety);
    window._suppressFxSend = false;
    setTimeout(drainFxQueue, 280);
  };
  const _safety = setTimeout(_advance, 7000);
  fn(_advance);
}

// ===== 状態アクセサ =====
export function isOnlineMode() { return _onlineMode; }
export function getMyKey() { return _onlineMyKey; }
export function getRoomId() { return _onlineRoomId; }

// ===== コマンド送信用カードシリアライザ =====
// card_removed 等で消滅カードのフル情報 (stack の recipe 含む) を相手機に送るためのヘルパー
function serializeCardForCmd(c) {
  if (!c) return null;
  const ser = (cc) => {
    if (!cc) return null;
    return {
      name: cc.name || '', cardNo: cc.cardNo || '',
      effect: cc.effect || '', evoSourceEffect: cc.evoSourceEffect || '',
      securityEffect: cc.securityEffect || '',
      recipe: cc.recipe || null,
      imgSrc: cc.imgSrc || cc.imageUrl || '',
      dp: cc.dp || 0, level: cc.level || '',
      color: cc.color || '', feature: cc.feature || '',
      type: cc.type || '',
      stack: (cc.stack || []).map(ser),
      _faceDown: !!cc._faceDown,
      buffs: cc.buffs || [],
      _permEffects: cc._permEffects || {},
    };
  };
  return ser(c);
}

// ===== コマンド送信 =====

let _sentCmdCount = 0; // 相手に送ったコマンドの数（ブロックのバトルの前に、こちらの効果が何かしたかを見る）
export function sendCommand(cmd) {
  if (!_onlineMode || !_onlineRoomId) return;
  if (cmd && cmd.type !== 'state_sync') _sentCmdCount++;
  // 相手のカードに付けるバフには、与えた効果の種別（デジモン/オプション/テイマー）を付ける（受け取った側の「効果を受けない」判定用）
  if (cmd && cmd.type === 'fx_remoteBuff' && !cmd.sourceType && typeof window._curEffectSourceType === 'function') {
    try { const _st = window._curEffectSourceType(); if (_st) cmd = Object.assign({}, cmd, { sourceType: _st }); } catch (_) {}
  }
  // 代わりにトラッシュへ送るカードを決着・稲妻の演出で見せている間は、表示だけの移動演出を送らない（相手の画面も同じ演出が出る）
  if (cmd && window._fxMoveHold > 0 && (cmd.type === 'fx_remoteSelfEvoDiscard' || (cmd.type === 'fx_remoteCardMove' && /トラッシュ/.test(String(cmd.toLabel || ''))))) return;
  // 2枚以上のまとめての移動は一覧の演出（fx_moveBatch）を送り済みなので、1枚ずつの移動演出は送らない
  if (cmd && (cmd.type === 'fx_remoteCardMove' || cmd.type === 'fx_remoteSelfEvoDiscard') && window._fxMoveBatchSkip > 0
      && !(window._fxMoveBatchSkipAt && Date.now() - window._fxMoveBatchSkipAt > 20000)) return;
  // 相手画面に効果発動ポップアップを出すコマンドの世代番号。遅延送信する fx_effectClose
  // （showTrashCardPicker 等）が、その間に出た次の効果のポップアップまで消さないよう照合に使う
  if (cmd && (cmd.type === 'fx_effectAnnounce' || cmd.type === 'fx_confirmShow' || cmd.type === 'effect_start')) {
    window._remotePopupGen = (window._remotePopupGen || 0) + 1;
  }
  _onlineCmdSeq++;
  // 送信者ごとに独立したパス・連番空間に書き込むため、相手と同時に送信しても衝突しない
  const path = `rooms/${_onlineRoomId}/commands/${_onlineMyKey}/${_onlineCmdSeq}`;
  // Firebase は undefined を含む値を書き込めず例外になる（呼び出し側の try/catch で握りつぶされ、
  // コマンドが相手に届かないまま気づけない）。送る前に JSON 化して undefined のフィールドを落とす
  let payload;
  try { payload = JSON.parse(JSON.stringify({ ...cmd, from: _onlineMyKey, seq: _onlineCmdSeq, time: Date.now() })); }
  catch (_) { payload = { ...cmd, from: _onlineMyKey, seq: _onlineCmdSeq, time: Date.now() }; }
  set(ref(rtdb, path), payload).catch((e) => console.error('[sendCommand] 送信失敗', cmd && cmd.type, e));
}

// ===== 振り返り用の手札の記録 =====
// 相手の手札の中身は対戦中は送らない（枚数だけ）。自分の手札の移り変わりを端末に残しておき、盤面の同期には「何番目の手札か」
// だけを付け、決着した後に中身をまとめて相手へ送る（js/replay.js が振り返りの相手の手札に使う）
const HAND_HIST_KEY = 'replayHandHist';
let _handHist = null; // { room, ep, list: ['カードNo,カードNo', ...] }
function _resetHandHist(roomId, keep) {
  _handHist = null;
  if (keep) { // 読み込み直して戻ったとき: 前の分の続きから
    try { const h = JSON.parse(localStorage.getItem(HAND_HIST_KEY) || 'null'); if (h && h.room === roomId && Array.isArray(h.list)) _handHist = h; } catch (_) {}
  }
  if (!_handHist) _handHist = { room: roomId, ep: Date.now().toString(36), list: [] };
}
function _noteHand() {
  if (!_handHist || !bs.player) return null;
  const s = (bs.player.hand || []).map(c => (c && c.cardNo) || '?').join(',');
  const l = _handHist.list;
  if (l.length === 0 || l[l.length - 1] !== s) {
    if (l.length >= 3000) return null;
    l.push(s);
    try { localStorage.setItem(HAND_HIST_KEY, JSON.stringify(_handHist)); } catch (_) {}
  }
  return _handHist.ep + ':' + (l.length - 1);
}
if (typeof window !== 'undefined') {
  window._onlineNoteHand = () => { if (_onlineMode) _noteHand(); };
  // 決着した: 手札の記録を相手へ送る（1回だけ）
  window._onlineSendHandHist = () => {
    if (!_onlineMode || !_onlineRoomId || !_handHist) return;
    _noteHand();
    const h = _handHist;
    _handHist = null;
    sendCommand({ type: 'replay_hand', ep: h.ep, list: h.list });
    try { localStorage.removeItem(HAND_HIST_KEY); } catch (_) {}
  };
}

export function sendStateSync() {
  if (!_onlineMode) return;
  // 読み込み直しても対戦に戻れるよう、盤面をこの端末にも保存する（online-resume.js。少し待ってまとめて保存）
  try { if (window._onlineResume) window._onlineResume.saveSnapshotSoon(); } catch (_) {}
  const safeNum = (v) => (v === undefined || v === null || isNaN(v)) ? 0 : v;
  const serializeCard = (c) => {
    if (!c) return null;
    return {
      cardNo: c.cardNo || '', name: c.name || '', type: c.type || '', level: c.level || '',
      dp: safeNum(c.dp), baseDp: safeNum(c.baseDp), dpModifier: safeNum(c.dpModifier),
      cost: safeNum(c.cost), playCost: c.playCost !== null ? safeNum(c.playCost) : null,
      evolveCost: c.evolveCost !== null ? safeNum(c.evolveCost) : null,
      effect: c.effect || '', evoSourceEffect: c.evoSourceEffect || '', securityEffect: c.securityEffect || '',
      suspended: !!c.suspended, summonedThisTurn: !!c.summonedThisTurn,
      cantAttack: !!c.cantAttack, cantBlock: !!c.cantBlock, cantEvolve: !!c.cantEvolve,
      imgSrc: c.imgSrc || '', imageUrl: c.imageUrl || '', color: c.color || '', feature: c.feature || '', isLink: !!c.isLink,
      evolveCond: c.evolveCond || '', buffs: c.buffs || [],
      // 進化条件ごとの進化コスト列（相手のカード詳細でも「特徴「TS」Lv.4から3コスト」等を出すため）
      evolveCostRaw: c.evolveCostRaw || null, evolveCostFeatureRaw: c.evolveCostFeatureRaw || null, evolveCostNameRaw: c.evolveCostNameRaw || null,
      stack: (c.stack || []).map(serializeCard),
      // リンク（相手のカード詳細でもリンクコスト・リンクしているカードを見られるように）
      linkCost: c.linkCost != null ? safeNum(c.linkCost) : null, linkCond: c.linkCond || '', linkDp: safeNum(c.linkDp),
      linkedCards: (c.linkedCards || []).map(serializeCard),
      recipe: c.recipe || null,
      _permEffects: c._permEffects || {}, _usedEffects: c._usedEffects || [],
      _isToken: !!c._isToken,
      _faceDown: !!c._faceDown, // 裏向きで重ねられているカード（相手の画面では中身を伏せる）
      // 効果で付与されたレシピ型キーワード（【エグゼキュート】等）。相手の画面のバッジ表示用
      _grantedKw: (Array.isArray(c._grantedRecipes) ? c._grantedRecipes : []).map(g => g && g.kwFlag).filter(Boolean),
      // キーワード以外の付与効果（相手の画面の「付与効果」ラベル・カード詳細用。ベアキャットモン＆ペネトレイトブロウ BT26-057 等）
      _grantedOther: (Array.isArray(c._grantedRecipes) ? c._grantedRecipes : []).filter(g => g && !g.kwFlag).map(g => ({ granterName: g.granterName || '', granterText: g.granterText || '' })),
    };
  };
  sendCommand({
    type: 'state_sync',
    state: {
      battleArea: bs.player.battleArea.map(serializeCard),
      tamerArea: bs.player.tamerArea.map(serializeCard),
      // 空の配列は Firebase に保存されず tamerArea ごと消えるので、枚数も送る（0枚になったことを相手に伝える）
      tamerCount: (bs.player.tamerArea || []).filter(Boolean).length,
      ikusei: serializeCard(bs.player.ikusei),
      handCount: bs.player.hand.length,
      handVer: _noteHand(),
      // 手札に今使える［手札］【カウンター】（ブラスト進化等）があるか。相手のアタック時にこちらへ反応を委譲するかの判断用
      handBlast: !!(window._handHasBlastCounter && window._handHasBlastCounter(bs.player)),
      tamaCount: bs.player.tamaDeck.length,
      deckCount: bs.player.deck.length,
      trashCount: bs.player.trash.length,
      trashCards: bs.player.trash.map(serializeCard),
      securityCount: bs.player.security.length,
      oppSecurityCount: bs.ai.security.length,
      oppDeckCount: bs.ai.deck.length,
      oppTrashCount: bs.ai.trash.length,
      oppBattleArea: bs.ai.battleArea.map(serializeCard),
      oppTamerArea: bs.ai.tamerArea.map(serializeCard),
      memory: bs.memory,
      securityBuffs: (bs._securityBuffs || []).filter(b => b.owner === 'player'),
    },
  });
}

export function sendMemoryUpdate() {
  if (!_onlineMode) return;
  sendCommand({ type: 'memory_update', memory: bs.memory });
}

// ===== Firebaseリスナー =====

// 再接続（resumeOnline）で読み取った相手のコマンドの最後の番号。そこまでは処理済みとして読み飛ばす
let _resumeLastSeq = null;
export function startOnlineListener() {
  if (_onlineCmdListener) _onlineCmdListener();
  const startTime = Date.now();
  _lastSeqBySender = Object.assign({}, _resumeLastSeq || {});
  _resumeLastSeq = null;
  // 相手が書き込む場所だけを、増えた1件ずつ受け取る。以前はルームの全コマンド（自分の送った分も）を1件届くたびに全部読み直していて、
  // ターンが進むほど重くなり、メモリーも増え続けていた（長い対戦でカクカクする・iPhone がメモリ不足で読み込み直す）
  const oppKey = _onlineMyKey === 'player1' ? 'player2' : 'player1';
  const basePath = `rooms/${_onlineRoomId}/commands/${oppKey}`;
  let prevKey = null;
  _onlineCmdListener = onChildAdded(ref(rtdb, basePath), (snap) => {
    const key = snap.key;
    const cmd = snap.val();
    // 処理済みの1つ前のコマンドは消す（最後の1件は残す: 読み込み直して戻るときに、相手・自分の最後の番号を読むため）
    if (prevKey !== null && prevKey !== key) { remove(ref(rtdb, `${basePath}/${prevKey}`)).catch(() => {}); }
    prevKey = key;
    if (!cmd || cmd.from === _onlineMyKey) return;
    const lastSeq = _lastSeqBySender[cmd.from] || 0;
    if (cmd.seq <= lastSeq) return;
    if (cmd.time && cmd.time < startTime) return;
    _lastSeqBySender[cmd.from] = cmd.seq;
    _lastRemoteCmdAt = Date.now();
    if (cmd.type === 'blocked_effect_done') _onBlockedEffectDone(cmd);
    onRemoteCommand(cmd);
  });
}

// ===== オンラインバトル開始 =====

// マリガン中に届いた相手のターン終了を、最初のターンの準備ができたときに処理する
if (typeof window !== 'undefined') window._onlineFlushHeldEndTurn = () => {
  const c = bs._heldRemoteEndTurn;
  if (!c) return;
  delete bs._heldRemoteEndTurn;
  onRemoteCommand(c);
};

// 前の対戦の返事待ち・消滅時の合図待ち等を消す（2戦目に1戦目の待ちが動かないように）
function _resetOnlineLeftovers() {
  _pendingFlushDeferredEvoCallback = null;
  _pendingBlockBattleDoneCallback = null; _pendingBlockBattleDoneResponse = null;
  _pendingBarrierCallback = null;
  _pendingOwnDestroyFire = null; _pendingOwnDestroyDoneCallback = null; _pendingOwnDestroyDoneResponse = null;
  _ownDestroyStarting = 0; _ownDestroyWaitCards = []; _pendingOwnDestroyList = []; _ownDestroyDoneArmed = false;
  _nonTurnPlayerReactionDraining = false;
  if (_deferStuckWatchdog) { clearTimeout(_deferStuckWatchdog); _deferStuckWatchdog = null; }
  _recentlyEvoModified = []; _recentlySuspendChanged = []; _recentlyExpiredBuffs = [];
  _blkSubjSides = []; _blkBattleCards = null; _pendingIdleChecks.clear(); _blockedDoneWaiter = null; _blockedDoneEarly = null;
  if (_oppTurnEndCleanup) _oppTurnEndCleanup();
}

export async function initOnline(roomId, myKey) {
  _onlineMode = true;
  _onlineRoomId = roomId;
  _onlineMyKey = myKey;
  _onlineCmdSeq = 0;
  _lastSeqBySender = {};
  _pendingBlockCallback = null;
  _pendingBlockResponse = null;
  _pendingSecEffectCallback = null;
  _pendingSecEffectResponse = null;
  _reactionDelegateWaiters = [];
  _pendingReactionDelegateResponse = null;
  _pendingLeaveBattleDelegateCallback = null;
  _pendingHandDiscardCallback = null;
  _pendingHandDiscardResponse = null;
  _pendingOppDeckPeekCallback = null;
  _recentlyDestroyed = [];
  _fxQueue = [];
  _fxRunning = false;
  _resetOnlineLeftovers();
  _resetHandHist(roomId, false);
  await set(ref(rtdb, `rooms/${_onlineRoomId}/commands`), null);
  // 自分の「マリガンを終えた」印を消す（前の対戦の分が残らないように）
  try { await set(ref(rtdb, `rooms/${_onlineRoomId}/mulliganDone/${_onlineMyKey}`), null); } catch (_) {}
}

// ===== マリガン: 二人とも終えてから最初のターンを始める =====
// 印はコマンドではなくルームに残す（コマンドは受信を始める前に届いたものを読み飛ばすため、待ち続けてしまうことがある）
export function markMulliganDone() {
  if (!_onlineMode || !_onlineRoomId || !_onlineMyKey) return;
  try { set(ref(rtdb, `rooms/${_onlineRoomId}/mulliganDone/${_onlineMyKey}`), true); } catch (e) { console.error('[mulliganDone]', e); }
}
// 相手がマリガンを終えたら cb。まだなら onWait() を呼んでから待つ
export function waitOppMulliganDone(cb, onWait) {
  if (!_onlineMode || !_onlineRoomId || !_onlineMyKey) { cb(); return; }
  const oppKey = _onlineMyKey === 'player1' ? 'player2' : 'player1';
  let done = false, waiting = false, unsub = null;
  unsub = onValue(ref(rtdb, `rooms/${_onlineRoomId}/mulliganDone/${oppKey}`), (snap) => {
    if (done) return;
    if (snap.val() === true) {
      done = true;
      if (unsub) { unsub(); unsub = null; }
      cb();
      return;
    }
    if (!waiting) { waiting = true; try { onWait && onWait(); } catch (_) {} }
  });
  if (done && unsub) { unsub(); unsub = null; }
}

// 読み込み直した後に対戦へ戻る（online-resume.js → battle.js resumeOnlineBattle）。initOnline と同じく状態を初期化するが、
// ルームのコマンドは消さない。自分の送信番号は Firebase に残っている自分の最後の番号の続きから、相手のコマンドは今ある分まで
// 処理済みとして扱う（盤面は相手に送り直してもらう: resync_request）
export async function resumeOnline(roomId, myKey) {
  _onlineMode = true;
  _onlineRoomId = roomId;
  _onlineMyKey = myKey;
  _lastSeqBySender = {};
  _pendingBlockCallback = null;
  _pendingBlockResponse = null;
  _pendingSecEffectCallback = null;
  _pendingSecEffectResponse = null;
  _reactionDelegateWaiters = [];
  _pendingReactionDelegateResponse = null;
  _pendingLeaveBattleDelegateCallback = null;
  _pendingHandDiscardCallback = null;
  _pendingHandDiscardResponse = null;
  _pendingOppDeckPeekCallback = null;
  _recentlyDestroyed = [];
  _fxQueue = [];
  _fxRunning = false;
  const all = await new Promise((resolve) => onValue(ref(rtdb, `rooms/${roomId}/commands`), (s) => resolve(s.val()), { onlyOnce: true }));
  const maxSeqOf = (v) => {
    if (!v || typeof v !== 'object') return 0;
    return Object.keys(v).map(Number).filter(n => Number.isFinite(n)).reduce((a, b) => Math.max(a, b), 0);
  };
  let myMax = 0;
  const others = {};
  if (all && typeof all === 'object') {
    Object.keys(all).forEach((sender) => {
      const mx = maxSeqOf(all[sender]);
      if (sender === myKey) myMax = mx; else others[sender] = mx;
    });
  }
  _onlineCmdSeq = myMax;
  _resumeLastSeq = others;
  _resetHandHist(roomId, true);
}

// ===== コマンド受信 =====

function onRemoteCommand(cmd) {
  if (!cmd || cmd.from === _onlineMyKey) return;
  const m = _modules;

  switch (cmd.type) {
    case 'mulligan': break;
    case 'acceptHand': break;
    // 決着した後に届く、相手の手札の移り変わり（振り返り用）
    case 'replay_hand': { try { if (window._replay) window._replay.onOppHand(cmd); } catch (e) { console.error('[replay_hand]', e); } break; }
    case 'security_init': {
      // 相手のセキュリティ実データを受信 → bs.ai.securityを正しいデータで上書き
      // セキュリティが0枚になったときは、空の配列が Firebase で消えて cards 無しで届く → 0枚として扱う
      // （以前は無視していて、相手が最後の1枚を自分で破棄しても、こちらの画面では残ったままになっていた）
      if (cmd.cards === undefined || cmd.cards === null) cmd.cards = [];
      if (Array.isArray(cmd.cards)) {
        bs.ai.security = cmd.cards.map(c => ({ ...c, buffs: c.buffs || [], stack: c.stack || [] }));
        bs._aiSecuritySynced = true;
        // 受信回数（セキュリティ配布演出の途中で届いたかの判定に使う。battle.js animateSecuritySet）
        bs._aiSecurityInitSeq = (bs._aiSecurityInitSeq || 0) + 1;
        console.log('[security_init] 相手セキュリティ同期:', bs.ai.security.length + '枚', bs.ai.security.map(c => c.name + '(' + c.type + ')'));
      }
      break;
    }

    // --- カード除去 ---
    case 'own_card_removed': {
      if (cmd.reason === 'destroy') _previewSubjDestroySide('ai', cmd.slotIdx !== undefined ? bs.ai.battleArea[cmd.slotIdx] : null);
      if (cmd.slotIdx !== undefined) {
        const card = bs.ai.battleArea[cmd.slotIdx];
        if (card) {
          bs.ai.battleArea[cmd.slotIdx] = null;
          bs.ai.trash.push(card);
          if (card.stack) card.stack.forEach(s => bs.ai.trash.push(s));
          if (card.linkedCards) card.linkedCards.forEach(s => bs.ai.trash.push(s));
          markDestroyed('ai', cmd.slotIdx);
          renderAll();
        }
      }
      break;
    }
    case 'card_removed': {
      // テイマーの消滅（相手の効果「相手のデジモン/テイマー1体を消滅させる」等。effect-engine.js の
      // _doDestroyTamer から送られる）: 自分のテイマーエリアから除去してトラッシュへ（下のカードも）。
      // 消滅時チェーンはバトルエリアと同じく fx_ownDestroyReady を待ってから発火する
      if (cmd.zone === 'tamer' && cmd.tamerIdx !== undefined) {
        const _ta = bs.player.tamerArea || [];
        let _tIdx = cmd.tamerIdx;
        if (!_ta[_tIdx] || (cmd.cardName && _ta[_tIdx].name !== cmd.cardName)) {
          const _byName = _ta.findIndex(c => c && c.name === cmd.cardName);
          if (_byName !== -1) _tIdx = _byName;
        }
        const tamer = _ta[_tIdx];
        // 相手の効果でテイマーを手札に戻された（「相手のデジモン/テイマー1体を手札に戻す」）: テイマーは手札へ、下のカードはトラッシュへ
        if (tamer && cmd.reason === 'bounce') {
          _ta.splice(_tIdx, 1);
          tamer.buffs = []; tamer._permEffects = {}; tamer.suspended = false;
          bs.player.hand.push(tamer);
          if (tamer.stack) tamer.stack.forEach(s => bs.player.trash.push(s));
          if (tamer.linkedCards) tamer.linkedCards.forEach(s => bs.player.trash.push(s));
          tamer.stack = []; tamer.linkedCards = [];
          addLog('↩ 「' + tamer.name + '」（テイマー）が手札に戻された');
          renderAll();
          sendStateSync();
          break;
        }
        // 相手の効果でテイマーをデッキに戻された（「相手のテイマー1体をデッキの下に戻す」ヘクセブラウモン EX7-023）:
        // テイマーは持ち主のデッキの上/下へ、下のカード・リンクカードはトラッシュへ
        if (tamer && cmd.reason === 'return_deck') {
          _ta.splice(_tIdx, 1);
          if (tamer.stack) tamer.stack.forEach(s => { delete s._faceDown; bs.player.trash.push(s); });
          if (tamer.linkedCards) tamer.linkedCards.forEach(s => bs.player.trash.push(s));
          tamer.stack = []; tamer.linkedCards = []; tamer.buffs = []; tamer._permEffects = {}; tamer.suspended = false;
          _putDeck(bs.player, tamer, cmd.top);
          addLog('🔄 「' + tamer.name + '」（テイマー）がデッキの' + (cmd.top ? '上' : '下') + 'に戻された');
          renderAll();
          sendStateSync();
          break;
        }
        // 相手の効果で、置いてあるオプションを破棄された（「バトルエリアの相手のオプションカード1枚を破棄する」BT18-100）:
        // トラッシュへ。react（このカード自身の「破棄されたとき」がある。P-159）なら、相手の合図を待って発揮し、終わったら知らせる
        if (cmd.reason === 'discard') {
          if (tamer) {
            _ta.splice(_tIdx, 1);
            delete tamer._placedInBattleArea; delete tamer._placedTurnKey;
            bs.player.trash.push(tamer);
            if (tamer.stack) tamer.stack.forEach(s => { delete s._faceDown; bs.player.trash.push(s); });
            if (tamer.linkedCards) tamer.linkedCards.forEach(s => bs.player.trash.push(s));
            tamer.stack = []; tamer.linkedCards = [];
            addLog('🗑 相手の効果で「' + tamer.name + '」が破棄された');
            renderAll();
          }
          sendStateSync();
          if (cmd.react) {
            const _discarded = tamer || { name: cmd.cardName || '' };
            _queueOwnDestroyFire(_discarded, (afterDone) => {
              const _fin = () => {
                sendMemoryUpdate();
                sendStateSync();
                sendCommand({ type: 'fx_ownDestroyDone' });
                afterDone && afterDone();
              };
              if (!tamer || typeof window._fireOnlineFieldDiscard !== 'function') { _fin(); return; }
              window._fireOnlineFieldDiscard(tamer, _fin);
            });
          }
          break;
        }
        if (tamer) {
          _ta.splice(_tIdx, 1);
          bs.player.trash.push(tamer);
          if (tamer.stack) tamer.stack.forEach(s => bs.player.trash.push(s));
          tamer.stack = [];
          addLog('💀 「' + tamer.name + '」（テイマー）が消滅');
          renderAll();
          if (cmd.reason === 'destroy' && window._fireOnlineDestroyChain) {
            const _thisOwnFire = (afterDone) => {
              const _finishOwnDestroy = () => {
                sendMemoryUpdate();
                sendStateSync();
                sendCommand({ type: 'fx_ownDestroyDone' });
                afterDone && afterDone();
              };
              try {
                window._fireOnlineDestroyChain(['player'], { player: tamer }, _finishOwnDestroy);
              } catch (_) { _finishOwnDestroy(); }
            };
            _queueOwnDestroyFire(tamer, _thisOwnFire);
          } else {
            sendStateSync();
          }
        }
        break;
      }
      if (cmd.zone === 'battle' && cmd.slotIdx !== undefined) {
        let card = bs.player.battleArea[cmd.slotIdx];
        if (card) {
          bs.player.battleArea[cmd.slotIdx] = null;
          if (cmd.reason === 'bounce') {
            bs.player.hand.push(card);
          } else if (cmd.reason === 'to_security') {
            // 相手の効果でセキュリティに置かれた（スサノオモン EX12-076「相手のデジモン1体をセキュリティの上に置く」）:
            // 持ち主のセキュリティの上/下へ。重ねられているカードは下でトラッシュへ（return_deck と同じ）
            // 場で受けていた効果・DPの増減は全て外す（新しいカードとして扱う。セイテンゴクウモン EX12-048）
            if (window._resetLeftFieldCard) window._resetLeftFieldCard(card); else { card.suspended = false; card.buffs = []; }
            if (cmd.faceUp) { card._faceUp = true; delete card._faceDown; } else delete card._faceUp;
            if (cmd.top) bs.player.security.unshift(card); else bs.player.security.push(card);
            addLog('🛡 「' + card.name + '」がセキュリティの' + (cmd.top ? '上' : '下') + 'に置かれた');
          } else if (cmd.reason === 'return_deck') {
            // デッキに戻す（モジャモン BT26-023 / テラーズクラスター等）: 持ち主のデッキの上/下へ。
            // 以前はトラッシュに置かれていた（持ち主側の state_sync で相手の画面もトラッシュに戻っていた）
            if (cmd.faceDown) card._faceDown = true;
            _putDeck(bs.player, card, cmd.top);
            addLog('🔄 「' + card.name + '」がデッキの' + (cmd.top ? '上' : '下') + 'に戻された');
          } else {
            bs.player.trash.push(card);
          }
          if (card.stack) card.stack.forEach(s => bs.player.trash.push(s));
          if (card.linkedCards) card.linkedCards.forEach(s => bs.player.trash.push(s));
          if (cmd.reason === 'return_deck' || cmd.reason === 'to_security') { card.stack = []; card.linkedCards = []; card.suspended = false; card.buffs = []; }
          markDestroyed('player', cmd.slotIdx);
          renderAll();
          // デッキ・トラッシュの枚数を相手の画面にも反映
          if (cmd.reason === 'return_deck') { try { sendStateSync(); } catch (_) {} }
          // セキュリティが変わったので相手の画面のセキュリティも同期する
          if (cmd.reason === 'to_security') {
            try { sendCommand({ type: 'security_init', cards: bs.player.security.map((c) => (window._serializeSecurityCard ? window._serializeSecurityCard(c) : { name: c.name, cardNo: c.cardNo, type: c.type })) }); } catch (_) {}
            try { sendStateSync(); } catch (_) {}
          }
        }
        // 消滅 (destroy) の場合は on_destroy / on_battle_destroy / when_own_destroyed を
        // 自分側 (player) で発火する。受信側のローカルでカードが見つからないケース (同期ずれ等)
        // でも cmd.cardData にフルカード情報があれば、そちらを使って destroy chain を発火する。
        // タイマーによる推測発火はやめ、相手機からの fx_ownDestroyReady（on_battle_win等の
        // 解決完了後に送られる）を受け取ってから発火する。全ての card_removed(destroy) 送信元は
        // 対になる fx_ownDestroyReady も送るように統一済み。
        // 自分のデジモンが消滅した: この後に誘発する自分の「デジモンが消滅したとき」を発揮待ちに表示
        if (cmd.reason === 'destroy') _previewSubjDestroySide('player', card || cmd.cardData);
        if (cmd.reason === 'destroy' && window._fireOnlineDestroyChain) {
          const cardForChain = card || cmd.cardData;
          if (cardForChain) {
            const _thisOwnFire = (afterDone) => {
              const _finishOwnDestroy = () => {
                sendMemoryUpdate();
                sendStateSync();
                // こちら（本当の持ち主）側の消滅時チェーンが完全に解決したことを相手
                // （消滅させた側）機に伝える。相手はこれを待ってから次（ターン終了判定等）へ
                // 進むため、これが無いとfx_ownDestroyReady送信直後に相手が先に進んでしまい、
                // こちら側の消滅時効果（メモリー+1等）が終わる前にターンが持ち越されてしまう
                sendCommand({ type: 'fx_ownDestroyDone' });
                afterDone && afterDone();
              };
              try {
                // on_destroy 完了時に盤面を同期（summon_from_trash 等で盤面が変化するケースがあるため）
                window._fireOnlineDestroyChain(['player'], { player: cardForChain }, _finishOwnDestroy);
              } catch (_) { _finishOwnDestroy(); }
            };
            _queueOwnDestroyFire(cardForChain, _thisOwnFire);
            // 相手の合図（fx_ownDestroyReady）を待っている間も、発揮待ちとして表示する
            _ownDestroyWaitCards.push(cardForChain);
            if (window._hudSetDestroyWait) window._hudSetDestroyWait(_ownDestroyWaitCards);
          }
        }
      }
      break;
    }
    case 'waiting_close': {
      ['_block-wait-overlay', '_remote-effect-announce', '_remote-confirm-overlay'].forEach(id => {
        const el = document.getElementById(id);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      });
      break;
    }

    // --- メモリー ---
    // 相手の効果でメモリーが増減した演出（ゲージの移動先が光り「相手のメモリー±N」）。直前の memory_update でゲージは更新済み
    case 'fx_memoryChange': {
      // 変わった後のメモリーがあれば先にゲージへ反映する。相手の効果のポップアップ（暗い背景）がゲージを隠すので、演出の間は隠す
      if (cmd.memory !== undefined && cmd.memory !== null) { bs.memory = -cmd.memory; try { updateMemGauge(); } catch (_) {} }
      {
        const _restoreAnn = _hideRemoteAnnounceWhile();
        setTimeout(() => { try { if (typeof window._fxMemoryChange === 'function') window._fxMemoryChange(cmd.delta, true); } catch (_) {} }, 30);
        setTimeout(_restoreAnn, 1900);
      }
      break;
    }
    case 'memory_update': {
      if (cmd.memory !== undefined) {
        bs.memory = -cmd.memory;
        updateMemGauge();
        // 相手機での効果（ヴェノムヴァンデモンの進化元効果等）によりこちらのメモリーが
        // 相手側へ渡った場合、こちらが自分のターン中ならターン終了フラグを立てる。
        // ここは_memoryOverflow経由のprocessQueue完了処理を通らない別経路（ネットワーク
        // 経由でbs.memoryが変化する唯一の場所）なので、ここで直接判定する必要がある
        if (bs.isPlayerTurn && bs.memory < 0 && !bs._preGame) bs._pendingTurnEnd = true;
      }
      break;
    }

    // --- カード操作 ---
    case 'play': {
      const cardName = cmd.cardName || '???';
      // 相手がデジモン/テイマーを新しく登場させた → 消滅したスロットの復活防止（5秒）を解除する。
      // 消滅直後に同じスロットへ登場したカード（ギロモンで消滅したロープレモンが、セブンコードPADのセキュリティ効果で
      // 同じ位置に再登場）まで「古い同期での復活」とみなして消していた
      if (cmd.cardType !== 'オプション') _recentlyDestroyed = _recentlyDestroyed.filter(d => d.side !== 'ai');
      const dummy = { name: cardName, imgSrc: cmd.cardImg || '', type: cmd.cardType || '', playCost: cmd.playCost || 0 };
      // デジクロスで登場: 素材が交差する演出（showPlayEffect が _digixrossMats を見る）
      if (Array.isArray(cmd.digixrossMats) && cmd.digixrossMats.length > 0) dummy._digixrossMats = cmd.digixrossMats;
      addLog('🎮 相手が「' + cardName + '」を' + (cmd.cardType === 'オプション' ? '使用！' : '登場！'));
      if (cmd.cardType === 'オプション' && m.showOptionEffect) m.showOptionEffect(dummy, () => {});
      else if (m.showPlayEffect) m.showPlayEffect(dummy, () => {});
      break;
    }
    case 'evolve': {
      const dummyEvolved = { name: cmd.cardName || '???', imgSrc: cmd.cardImg || '', level: '', dp: 0 };
      const dummyBase = { name: cmd.baseName || '???', imgSrc: '' };
      if (cmd.appGattai) {
        const dummyPartners = (cmd.partnerNames || []).map(n => ({ name: n, imgSrc: '' }));
        addLog('🎮 相手が「' + cmd.baseName + '」＋' + dummyPartners.map(p => '「' + p.name + '」').join('＋') + ' →「' + cmd.cardName + '」アプ合体！');
        if (m.showAppGattaiEffect) m.showAppGattaiEffect(cmd.evolveCost || 0, dummyBase, dummyPartners, dummyEvolved, () => {});
      } else {
        addLog('🎮 相手が「' + cmd.baseName + '」→「' + cmd.cardName + '」に進化！');
        if (m.showEvolveEffect) m.showEvolveEffect(cmd.evolveCost || 0, cmd.baseName || '', dummyBase, dummyEvolved, () => {});
      }
      break;
    }
    case 'jogress': {
      // 相手のジョグレス進化: 融合演出だけ出す（盤面は state_sync で同期）
      const dl = { name: cmd.leftName || '???', imgSrc: cmd.leftImg || '' };
      const dr = { name: cmd.rightName || '???', imgSrc: cmd.rightImg || '' };
      const dv = { name: cmd.cardName || '???', imgSrc: cmd.cardImg || '' };
      addLog('🎮 相手が「' + dl.name + '」＋「' + dr.name + '」→「' + dv.name + '」にジョグレス進化！');
      if (typeof window !== 'undefined' && typeof window._fxJogressFusion === 'function') window._fxJogressFusion(dl, dr, dv, cmd.evolveCost != null ? cmd.evolveCost : null, () => {});
      break;
    }
    case 'hatch': {
      if (bs.ai.tamaDeck && bs.ai.tamaDeck.length > 0) {
        bs.ai.ikusei = bs.ai.tamaDeck.splice(0, 1)[0];
      }
      renderAll();
      addLog('🎮 相手が「' + (cmd.cardName || '???') + '」を孵化！');
      break;
    }
    case 'breed_evolve': {
      const evoCard = bs.ai.hand[cmd.handIdx];
      if (evoCard && bs.ai.ikusei) {
        bs.ai.hand.splice(cmd.handIdx, 1);
        const old = bs.ai.ikusei;
        // stack[0] = 直前の進化形（top）, stack[N-1] = デジタマ（bottom）の規約に統一
        evoCard.stack = [old, ...(old.stack || [])];
        evoCard.suspended = old.suspended;
        evoCard.baseDp = parseInt(evoCard.dp) || 0;
        evoCard.dpModifier = 0; evoCard.buffs = [];
        bs.ai.ikusei = evoCard;
      }
      renderAll();
      addLog('🎮 相手が育成で「' + (cmd.baseName || '') + '」→「' + (cmd.cardName || '') + '」に進化！');
      if (m.showEvolveEffect) m.showEvolveEffect(cmd.evolveCost || 0, cmd.baseName || '', { name: cmd.baseName || '', imgSrc: '' }, { name: cmd.cardName || '', imgSrc: cmd.cardImg || '', level: '', dp: 0 }, () => {});
      break;
    }
    case 'breed_move': {
      if (bs.ai.ikusei) {
        let slot = bs.ai.battleArea.findIndex(s => s === null);
        if (slot === -1) { slot = bs.ai.battleArea.length; bs.ai.battleArea.push(null); }
        bs.ai.battleArea[slot] = bs.ai.ikusei;
        bs.ai.ikusei = null;
      }
      renderAll();
      addLog('🎮 相手が「' + (cmd.cardName || '???') + '」をバトルエリアへ移動！');
      if (m.showYourTurn) m.showYourTurn('🐾 バトルエリアへ移動', cmd.cardName || '', '#00fbff', () => {});
      break;
    }

    // --- アタック ---
    case 'attack_security': {
      const atkName = cmd.atkName || '???';
      // 相手がアタックしたことを記録（cond_opp_no_attack_this_turn 判定用）
      bs._currentTurnAttackCount = (bs._currentTurnAttackCount || 0) + 1;
      addLog('🎮 相手の「' + atkName + '」でセキュリティアタック！');
      try { if (typeof window !== 'undefined' && window._replayEvent) window._replayEvent({ k: 'atk', w: 'A', i: cmd.atkIdx, t: 'sec' }); } catch (_) {}
      // ロゼモン(BT1-082) 等「相手のデジモンがプレイヤーにアタックしたとき」誘発 →
      // 完了後にブロック確認へ進む
      const _afterOppAtkTrig = () => { checkOnlineBlock(cmd); };
      const _runOppAtkTrig = () => {
        if (window._fireWhenOppAttack) {
          window._fireWhenOppAttack('ai', bs, null, _afterOppAtkTrig);
        } else { _afterOppAtkTrig(); }
      };
      if (m.showYourTurn) m.showYourTurn('⚔ 相手アタック！', '「' + atkName + '」→ セキュリティ', '#ff4444', _runOppAtkTrig);
      break;
    }
    case 'attack_digimon': {
      const atkName2 = cmd.atkName || '???';
      const defName2 = cmd.defName || '???';
      // 相手がアタックしたことを記録（cond_opp_no_attack_this_turn 判定用）
      bs._currentTurnAttackCount = (bs._currentTurnAttackCount || 0) + 1;
      addLog('🎮 相手の「' + atkName2 + '」が「' + defName2 + '」にアタック！');
      try { if (typeof window !== 'undefined' && window._replayEvent) window._replayEvent({ k: 'atk', w: 'A', i: cmd.atkIdx, t: cmd.defIdx }); } catch (_) {}
      if (m.showYourTurn) m.showYourTurn('⚔ 相手アタック！', '「' + atkName2 + '」→「' + defName2 + '」', '#ff4444', () => { checkOnlineBlock(cmd); });
      break;
    }
    // 相手の効果でこちらのセキュリティのカードが離れた（effect-engine.js _withOppSecuritySync）。
    // moves: [{ idx（効果の前の上からの位置）, cardNo, name, to: 'trash'|'deck_top'|'deck_bottom'|'hand' }]
    case 'fx_oppSecurityMoved': {
      const sec = bs.player.security;
      const before = sec.slice();
      const taken = [];
      (cmd.moves || []).forEach((mv) => {
        const same = (c) => c && (c.cardNo || '') === (mv.cardNo || '') && (c.name || '') === (mv.name || '');
        let c = before[mv.idx];
        if (!same(c) || taken.includes(c)) c = before.find((x) => same(x) && !taken.includes(x)) || null;
        // カードNo・名前で見つからない（表示用の情報がずれている）ときは、効果の前の位置のカードを使う
        // （セキュリティの枚数が相手の画面とずれていた）
        if (!c && before[mv.idx] && !taken.includes(before[mv.idx])) c = before[mv.idx];
        if (!c) { console.warn('[fx_oppSecurityMoved] 該当カードなし', mv, before.map(x => x && x.name)); return; }
        taken.push(c);
        const i = sec.indexOf(c);
        if (i !== -1) sec.splice(i, 1);
        delete c._faceUp;
        if (mv.to === 'trash') bs.player.trash.push(c);
        else if (mv.to === 'deck_top' || mv.to === 'deck_bottom') _putDeck(bs.player, c, mv.to === 'deck_top');
        else if (mv.to === 'hand') bs.player.hand.push(c);
        const toLabel = { trash: 'トラッシュ', deck_top: 'デッキの上', deck_bottom: 'デッキの下', hand: '手札' }[mv.to] || mv.to;
        addLog('🛡 相手の効果でセキュリティの「' + (c.name || '?') + '」が' + toLabel + 'へ（残り' + sec.length + '枚）');
      });
      if (taken.length > 0) {
        // 持ち主の正しい中身を相手にも送り直す
        try { sendCommand({ type: 'security_init', cards: sec.map((c) => (window._serializeSecurityCard ? window._serializeSecurityCard(c) : { name: c.name, cardNo: c.cardNo, type: c.type })) }); } catch (_) {}
        renderAll();
      }
      break;
    }
    // 相手の効果でこちらのセキュリティを並べ直した（オープンして戻した後のシャッフル等。effect-engine.js _securityOpenPick、
    // クオンタモン LM-020）。cards: 上からの並び（cardNo・名前）。同じカードを順に探して並べ、見つからないものは下に残す。
    // 中身はこちらが正なので、並べ直した結果を security_init で送り返す
    case 'fx_oppSecurityOrder': {
      const sec = bs.player.security;
      const left = sec.slice();
      const ordered = [];
      (cmd.cards || []).forEach((ref) => {
        const i = left.findIndex((c) => c && (c.cardNo || '') === (ref.cardNo || '') && (c.name || '') === (ref.name || ''));
        if (i === -1) return;
        ordered.push(left.splice(i, 1)[0]);
      });
      bs.player.security = ordered.concat(left);
      addLog('🔀 相手の効果でセキュリティが並べ直された（' + bs.player.security.length + '枚）');
      try { sendCommand({ type: 'security_init', cards: bs.player.security.map((c) => (window._serializeSecurityCard ? window._serializeSecurityCard(c) : { name: c.name, cardNo: c.cardNo, type: c.type })) }); } catch (_) {}
      renderAll();
      break;
    }
    // 相手の効果でこちらのデッキの上からオープンする（クオンタモン LM-020「相手のデッキの上から1枚オープンし」）。
    // デッキの中身はこちらにしか無いので、上から count 枚の中身を返す（まだ動かさない。戻す位置は fx_oppDeckReturn で届く）
    case 'fx_oppDeckPeekRequest': {
      const n = Math.max(0, parseInt(cmd.count, 10) || 0);
      const cards = bs.player.deck.slice(0, n).map((c) => (window._serializeSecurityCard ? window._serializeSecurityCard(c) : { name: c.name, cardNo: c.cardNo, type: c.type }));
      sendCommand({ type: 'fx_oppDeckPeekReply', cards });
      break;
    }
    case 'fx_oppDeckPeekReply': {
      if (_pendingOppDeckPeekCallback) { const cb = _pendingOppDeckPeekCallback; _pendingOppDeckPeekCallback = null; cb(cmd.cards || []); }
      break;
    }
    // 相手がオープンしたこちらのデッキの上 count 枚の戻し先。moves: [{ idx（オープンした中の順番）, to: 'deck_top'|'deck_bottom'|'trash' }]
    // を置いた順に行う。指示の無いカードは元の順のまま上に戻す
    case 'fx_oppZoneToDeck': {
      // 相手の効果で、こちらのトラッシュ/手札/セキュリティのカードがこちらのデッキへ戻った（アマテラスモン EX12-047 等）。
      // こちらのゾーン・デッキはこちらが正なので、ここで動かして state_sync で返す
      const zone = ['trash', 'hand', 'security'].includes(cmd.zone) ? cmd.zone : 'trash';
      const arr = bs.player[zone] || [];
      let i = arr.findIndex((c) => c && c.cardNo === cmd.cardNo && c.name === cmd.cardName);
      if (i === -1) i = arr.findIndex((c) => c && c.name === cmd.cardName);
      if (i !== -1) {
        const c = arr.splice(i, 1)[0];
        _putDeck(bs.player, c, cmd.top);
        addLog('📥 相手の効果で「' + (c.name || '?') + '」が' + ({ trash: 'トラッシュ', hand: '手札', security: 'セキュリティ' }[zone]) + 'からデッキの' + (cmd.top ? '上' : '下') + 'へ');
        renderAll();
        sendStateSync();
      }
      break;
    }
    case 'fx_oppDeckReturn': {
      const n = Math.max(0, parseInt(cmd.count, 10) || 0);
      const taken = bs.player.deck.splice(0, n);
      const done = new Set();
      (cmd.moves || []).forEach((mv) => {
        const c = taken[mv.idx];
        if (!c || done.has(c)) return;
        done.add(c);
        if (mv.to === 'trash') bs.player.trash.push(c);
        else _putDeck(bs.player, c, mv.to === 'deck_top');
        addLog('📥 相手の効果で「' + (c.name || '?') + '」が' + ({ trash: 'トラッシュ', deck_top: 'デッキの上', deck_bottom: 'デッキの下' }[mv.to] || 'デッキの下') + 'へ');
      });
      const restBack = taken.filter((c) => !done.has(c));
      if (restBack.length > 0) bs.player.deck = restBack.concat(bs.player.deck);
      renderAll();
      sendStateSync();
      break;
    }
    case 'security_remove': {
      if (bs.player.security.length > 0) {
        const removed = bs.player.security.splice(0, 1)[0];
        bs.player.trash.push(removed);
        addLog('🛡 セキュリティが減少（残り' + bs.player.security.length + '枚）');
        renderAll();
      }
      break;
    }
    case 'security_tamer_play': {
      // 相手がセキュリティからテイマーをめくった → セキュリティから除去してテイマーエリアに登場
      // セキュリティから該当テイマーを探して除去（見つからなければ先頭を除去）
      let tamerFromSec = null;
      const tIdx = bs.player.security.findIndex(c => c.name === cmd.cardName || c.cardNo === cmd.cardNo);
      if (tIdx !== -1) {
        tamerFromSec = bs.player.security.splice(tIdx, 1)[0];
      } else if (bs.player.security.length > 0) {
        tamerFromSec = bs.player.security.splice(0, 1)[0];
      }
      // テイマーカード（セキュリティの実データ or コマンドから復元）
      const tamer = tamerFromSec || {
        name: cmd.cardName || '???', cardNo: cmd.cardNo || '', type: 'テイマー',
        effect: cmd.effect || '', securityEffect: cmd.securityEffect || '',
        dp: cmd.dp || 0, level: cmd.level || '', color: cmd.color || '',
        feature: cmd.feature || '', isLink: !!cmd.isLink, imgSrc: cmd.cardImg || cmd.imgSrc || '',
        cost: cmd.cost || 0, playCost: cmd.playCost || 0,
        suspended: false, buffs: [], stack: [],
      };
      if (window._freshOnFieldEnter) window._freshOnFieldEnter(tamer);
      bs.player.tamerArea.push(tamer);
      addLog('👤 テイマー「' + tamer.name + '」がセキュリティから登場！');
      renderAll();
      // セキュリティから登場したテイマーの【登場時】効果を「所有者(自分)」の機械で発動。
      // （攻撃側ではなくカード所有者側で処理する。高石タケルの security_open 等は
      //   所有者だけがセキュリティ中身を見る非公開効果のため必須）
      // 【登場時】があるかは攻撃側（battle-combat.js の _secTamerHasOnPlay）と同じ判定で見る。以前は recipe.on_play だけを
      // 見ていて、「【自分のメインフェイズ開始時】【登場時】」のようにまとめたレシピ（on_play,on_main_phase_start。
      // 天馬トモロウ＆沢城キョウ ST23-13 等）では発動せず、攻撃側は次のチェックの前で返事を待ち続けていた
      const _stHasOnPlay = _hasRecipeTrigger(tamer, 'on_play');
      if (_stHasOnPlay && window._triggerEffectFn) {
        const _stCtx = { card: tamer, side: 'player', bs, addLog, renderAll: () => renderAll(), updateMemGauge: () => {} };
        const _ackSecTamerDone = () => {
          sendMemoryUpdate();
          sendStateSync();
          sendCommand({ type: 'security_effect_done', memory: bs.memory });
        };
        const _fireStOnPlay = (doneCb) => {
          try { window._triggerEffectFn('on_play', tamer, 'player', _stCtx, () => { renderAll(); _ackSecTamerDone(); doneCb && doneCb(); }); }
          catch (_) { _ackSecTamerDone(); doneCb && doneCb(); }
        };
        // 必ず非ターンプレイヤー側の待ち行列を経由させる（直接発火する分岐を持たない）。
        // ≪貫通≫等でまだターンプレイヤー側の同時誘発効果が解決していない場合は
        // _drainNonTurnPlayerReactionQueue側でactive:false受信まで排出を待つ（公式ルール
        // 15-4-3-3）。そうでない通常時は即座に排出される。これを経由しない「即時発火」の
        // 分岐が残っていると、後から届くfx_ownDestroyReady等が「発揮中の効果」を認識できず、
        // ポップアップが重ねて表示されてしまう。
        // 効果解決後にsecurity_effect_doneで攻撃側へackし、攻撃側の2枚目以降のセキュリティ
        // チェック（_waitForSecurityEffect待機）を進める。
        if (!bs._pendingNonTurnPlayerReactions) bs._pendingNonTurnPlayerReactions = [];
        bs._pendingNonTurnPlayerReactions.push((next) => _fireStOnPlay(next));
        _drainNonTurnPlayerReactionQueue();
      }
      break;
    }

    // --- ターン ---
    case 'endTurn': {
      // こちらがまだマリガン・セキュリティの配布中（最初のターンの前。bs._preGame）なら、受け取って取っておき、
      // 最初のターンの準備ができたとき（battle.js _aiAfterSecuritySet → _onlineFlushHeldEndTurn）に処理する
      // （先攻が先に始めてターンを終えると、後攻のマリガン画面の裏で後攻のターンが始まり、マリガン後にもう一度始まって2回ドローしていた）
      if (bs._preGame) { bs._heldRemoteEndTurn = cmd; console.warn('[endTurn] マリガン中なので、最初のターンの準備ができてから受け取る'); break; }
      // 相手のターン終了を2回受け取っても、自分のターンの始まりは1回だけ（既に自分のターン・受け取り処理中なら無視）
      if (!cmd._idleWaited && (bs.isPlayerTurn || bs._receivingTurn)) { console.warn('[endTurn] 重複したターン終了を無視', { isPlayerTurn: bs.isPlayerTurn, receiving: !!bs._receivingTurn }); break; }
      bs._receivingTurn = true;
      bs._turnPassed = false; // 自分のターンが始まる（前の自分のターンで付けた「ターンを渡した」印を外す）
      bs._remoteTpBusy = false; // 相手のターンが終わったので、相手の発揮待ちの知らせも終わり
      bs._oppAttack = null; // 保険（attack_end を受け取れなかった場合）
      if (bs._oppAttackInProgress) { bs._oppAttackInProgress = false; if (window._runRuleDestroyCheckNow) window._runRuleDestroyCheckNow(() => {}); } // 保険（attack_end を受け取れなかった場合）
      // 保険: 相手の効果で DP0 になったまま、ルールチェックの知らせが来ていないデジモンがいれば、相手のターンが終わるので消滅させる
      else if ((bs.player.battleArea || []).some(c => c && c._remoteDp0Hold) && window._runRuleDestroyCheckNow) window._runRuleDestroyCheckNow(() => { renderAll(); sendStateSync(); });
      // 保険: 消滅時効果が相手の合図（fx_ownDestroyReady）を待ったまま相手のターンが終わったら、ここで発揮する
      if (_pendingOwnDestroyFire && !cmd._idleWaited) onRemoteCommand({ type: 'fx_ownDestroyReady' });
      // 保険: こちらの効果処理（相手に消滅させられたデジモンの消滅時効果等）の途中なら、終わってからターンを受け取る
      if ((_localBusyForRemote() || _pendingOwnDestroyFire) && !cmd._idleWaited) {
        const _c = Object.assign({}, cmd, { _idleWaited: true });
        const _t0 = Date.now();
        const _gen = window._battleGen;
        // 待っている間にバトルが終わって次のバトルになったら受け取らない
        const _retry = () => { if (window._battleGen !== _gen) return; if (_localBusyForRemote() || _pendingOwnDestroyFire) { setTimeout(_retry, 150); return; } onRemoteCommand(_c); };
        setTimeout(_retry, 150);
        break;
      }
      bs.memory = cmd.memory !== undefined ? -cmd.memory : 3;
      bs.isFirstTurn = false;
      updateMemGauge();
      // 相手(ai)のターンが終わった → endingSide='ai'を明示。期間を切るのは「相手のターン終了時」の効果を
      // 解決した後（公式ルール6-6-3。「次の相手のターン終了まで」与えた『【相手のターン終了時】このデジモンを
      // 手札に戻す』が先に消えて発揮しなかった。ディルビットモンACE LM-013）
      const expireAiTurn = () => {
        if (m.expireBuffs) {
          m.expireBuffs('dur_this_turn', null, 'ai');
          m.expireBuffs('dur_next_opp_turn', null, 'ai');
          m.expireBuffs('dur_next_own_turn', null, 'ai');
        }
      };
      renderAll();
      // 自分のカードの「相手のターン終了時」効果 → 効果処理完了 → 「相手のターン終了」演出 → 自分のターン開始
      // oppEndDone: 相手のメモリーが0以上に戻って、ターンを終えるか決める前に頼まれて発揮済み（fx_oppTurnEndRequest）なら、重ねて発揮しない
      const _etGen = window._battleGen;
      const fireOppTurnEnd = cmd.oppEndDone ? ((done) => done()) : _fireOwnOnOppTurnEnd;
      fireOppTurnEnd(() => _runOppTurnEndDelayed(true, () => {
        if (window._battleGen !== _etGen) return; // その間に次のバトルになった
        expireAiTurn();
        renderAll();
        if (m.showYourTurn) {
          // 「相手のターン終了」と「自分のターン開始」は1回の表示にまとめる（12/26 テンポ改善）
          m.showYourTurn('自分のターン開始', '相手のターン終了', '#00fbff', () => {
            if (window._battleGen !== _etGen) return;
            bs.isPlayerTurn = true; if (window._clearTurnLimitedDigixrossZones) window._clearTurnLimitedDigixrossZones(bs); if (window._countTurn) window._countTurn(bs.isPlayerTurn); if (window._matchTurnStart) window._matchTurnStart(bs.isPlayerTurn);
            // 相手の端末のターンも切り替える（【自分のターン開始時】の効果等より先に届く）
            sendCommand({ type: 'turnStarted' });
            const afterStart = () => {
              bs._receivingTurn = false;
              if (m.applyPermanentEffects) { m.applyPermanentEffects('player'); m.applyPermanentEffects('ai'); }
              renderAll();
              if (m.startPhase) setTimeout(() => m.startPhase('unsuspend'), 100);
            };
            if (m.checkTurnStartEffects) m.checkTurnStartEffects('player', afterStart);
            else afterStart();
          });
        }
      }));
      break;
    }
    // 相手のターン終了時の処理で、相手のメモリーが0以上に戻った。相手はターンを続けるかを決める前に、既に誘発しているこちらの
    // 【相手のターン終了時】【お互いのターン終了時】（ルーチェモン：サタンモード EX14-062 等）の発揮を待っている（battle-phase.js _endOrContinueOnline）
    case 'fx_oppTurnEndRequest': {
      sendCommand({ type: 'fx_oppTurnEndStarted' });
      bs._remoteTpBusy = false; // 相手の効果は全て終わっている
      const _gen = window._battleGen;
      const go = () => {
        if (window._battleGen !== _gen) return;
        if (_localBusyForRemote() || _pendingOwnDestroyFire) { setTimeout(go, 150); return; }
        _fireOwnOnOppTurnEnd(() => _runOppTurnEndDelayed(false, () => _waitFxIdle(() => {
          if (window._battleGen !== _gen) return;
          renderAll(); sendMemoryUpdate(); sendStateSync();
          sendCommand({ type: 'fx_oppTurnEndDone' });
        })));
      };
      go();
      break;
    }
    case 'fx_oppTurnEndStarted': {
      _oppTurnEndStarted = true;
      break;
    }
    case 'fx_oppTurnEndDone': {
      const cb = _pendingOppTurnEndCallback;
      _pendingOppTurnEndCallback = null;
      if (cb) cb();
      break;
    }
    // 相手のターンは終わらず続く（ターン終了時の処理の後、相手のメモリーが0以上に戻った。公式ルール 6-6-4）
    case 'turn_continue': {
      if (cmd.memory !== undefined) { bs.memory = -cmd.memory; updateMemGauge(); }
      addLog('💾 相手のメモリーが' + (cmd.memory || 0) + 'に戻ったので、相手のターンは終わらず続く');
      if (m.showYourTurn) enqueueFx((done) => m.showYourTurn('相手のターン続行', '相手のメモリーが' + (cmd.memory || 0) + 'に戻ったので、ターンは終わりません', '#ff00fb', done));
      break;
    }
    // 相手の端末で、相手のターンが始まった（こちらのターンの切り替え。battle-phase.js _armTurnPass）
    case 'turnStarted': {
      if (typeof window._oppTurnStartedNow === 'function') window._oppTurnStartedNow();
      break;
    }
    case 'phase': {
      if (typeof window._oppTurnStartedNow === 'function') window._oppTurnStartedNow(); // 保険（turnStarted を受け取れなかった場合）
      const PHASE_NAMES = { unsuspend: { icon: '🔄', name: 'アクティブフェイズ' }, draw: { icon: '🃏', name: 'ドローフェイズ' }, breed: { icon: '🥚', name: '育成フェイズ' }, main: { icon: '⚡', name: 'メインフェイズ' } };
      const PHASE_COLORS = { unsuspend: '#00fbff', draw: '#00ff88', breed: '#ff9900', main: '#ff00fb' };
      const info = PHASE_NAMES[cmd.phase];
      // 相手の現在フェーズを記録してフェーズ表示に反映（自分の bs.phase は変えない）
      bs._oppPhase = cmd.phase;
      updatePhaseBadge();
      if (info && m.showPhaseAnnounce) m.showPhaseAnnounce(`${info.icon} 相手: ${info.name}`, PHASE_COLORS[cmd.phase], () => {}, { phase: cmd.phase });
      break;
    }

    // --- ブロック ---
    case 'block_response': {
      // ブロックされたアタッカーがバトルで負ける見込み（cmd.atkResult）でも、ここでは盤面から外さない。
      // 実際の消滅は防御側がバトルを解決したあとに送ってくる card_removed で行う（その前に防御側から
      // 「バトルエリアを離れるとき」の確認（fx_leaveBattleDelegate）が来るので、ここで先に外していると
      // 巨神兵器 BT26-085 等の離れない効果が使えなかった）
      if (_pendingBlockCallback) {
        const cb = _pendingBlockCallback; _pendingBlockCallback = null; cb(cmd);
      } else {
        _pendingBlockResponse = cmd;
      }
      break;
    }

    // --- 貫通: 防御側でブロッカーが貫通持ちアタッカーに撃破された → 攻撃側が追加セキュリティチェック ---
    case 'penetrate_security_check': {
      const atk = bs.player.battleArea[cmd.atkIdx];
      if (atk && typeof window._resolveSecurityCheck === 'function') {
        addLog('🗡 「' + atk.name + '」の【貫通】効果でセキュリティチェック！');
        window._resolveSecurityCheck(atk, cmd.atkIdx);
      }
      break;
    }

    // --- 効果 ---
    case 'effect_start': {
      addLog('🎮 相手が「' + cmd.cardName + '」の効果を発動！');
      if (m.fxRemoteEffect) m.fxRemoteEffect(cmd.cardName, cmd.effectText);
      break;
    }
    case 'fx_confirmShow': {
      if (m.fxRemoteEffect) m.fxRemoteEffect(cmd.cardName, cmd.effectText || '');
      break;
    }
    case 'fx_confirmClose': {
      // ポップアップを消さずにテキストを更新（fx_effectAnnounceで上書きされるので消す必要なし）
      const remoteOv = document.getElementById('_remote-effect-announce');
      if (remoteOv) {
        const statusEl = remoteOv.querySelector('div[style*="color:#888"]');
        if (statusEl) statusEl.innerText = cmd.accepted ? '⚡ 相手が効果を発動中...' : '💨 効果を発動しませんでした';
        // 「いいえ」の場合は3秒後に消す（この間に次の効果のポップアップへ差し替わっていたら、
        // そちらは消さない。fxRemoteEffect は毎回要素を作り直すので要素の同一性で判定する）
        if (!cmd.accepted) setTimeout(() => { if (remoteOv.parentNode) remoteOv.parentNode.removeChild(remoteOv); }, 3000);
      }
      break;
    }
    case 'fx_overflowNotice': {
      // 相手のカードの《オーバーフロー》で相手のメモリーが減った＝こちらから見るとメモリー+N
      try { window._showOverflowNotice && window._showOverflowNotice(cmd.cardName || '', cmd.n || 0, cmd.n || 0); } catch (_) {}
      break;
    }
    case 'fx_effectDeclined': {
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;top:40%;left:50%;transform:translate(-50%,-50%);z-index:56000;background:rgba(30,30,40,0.9);border:1px solid #888;border-radius:10px;padding:12px 24px;color:#aaa;font-size:13px;font-weight:bold;text-align:center;pointer-events:none;animation:fadeIn 0.2s ease;';
      el.innerText = '💨 相手は「' + (cmd.cardName || '') + '」の効果を発動しませんでした';
      document.body.appendChild(el);
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 2500);
      break;
    }
    case 'activate_effect': {
      const card = bs.ai.battleArea[cmd.slotIdx];
      if (card) addLog('🎮 相手が「' + card.name + '」の効果を発動！');
      break;
    }
    case 'activate_tamer_effect': {
      const tamer = bs.ai.tamerArea[cmd.tamerIdx];
      if (tamer) addLog('🎮 相手がテイマー「' + tamer.name + '」の効果を発動！');
      break;
    }

    // --- セキュリティ効果委譲（防御側が処理する） ---
    case 'security_effect_request': {
      // 相手がアタック→自分のセキュリティからカードがめくれた→自分が効果を処理
      addLog('✦ セキュリティ効果：「' + cmd.cardName + '」');
      // 相手の効果（≪急襲≫等）でのアタックだと、相手の「効果を発動中…」の全面表示が残っていることがある。
      // これからこちらが選ぶので閉じる（残っていると対象選択が表示の下に隠れて押せなかった）
      if (m.fxRemoteEffectClose) { try { m.fxRemoteEffectClose(); } catch (_) {} }
      const secCard = {
        name: cmd.cardName, cardNo: cmd.cardNo || '', type: cmd.cardType || 'オプション',
        effect: cmd.effect || '', securityEffect: cmd.securityEffect || '',
        recipe: cmd.recipe || null, imgSrc: cmd.cardImg || '',
        dp: cmd.dp || 0, level: cmd.level || '', color: cmd.color || '', feature: cmd.feature || '', isLink: !!cmd.isLink,
        cost: cmd.cost || 0, playCost: cmd.playCost || 0,
        stack: [], buffs: [], suspended: false,
      };
      // セキュリティ効果はレシピ側 (recipe.security) で扱うため、
      // テキストマージは廃止。表示用に originalEffect は残す。
      const hasSecField = secCard.securityEffect && secCard.securityEffect.trim() && secCard.securityEffect !== 'なし';
      const originalEffect = secCard.effect || '';
      // めくったカードは security_remove で先にトラッシュへ置かれているが、ルールでは効果・バトルを解決してから
      // トラッシュに置く（総合ルール 13-1-8-4）。効果の処理中はトラッシュから外しておく（インプモン P-071
      // 「トラッシュから紫のLv.3を登場」でインプモン自身が候補に出ていた）
      let _secHeld = null;
      for (let i = bs.player.trash.length - 1; i >= 0; i--) {
        const c = bs.player.trash[i];
        if (c && (c.cardNo || '') === (cmd.cardNo || '') && c.name === cmd.cardName) { _secHeld = bs.player.trash.splice(i, 1)[0]; break; }
      }
      const afterEffect = () => {
        // セキュリティ効果欄の「なし」は空欄扱い（効果欄の文章を見る）
        const mentionsMain = /このカードの\s*【メイン】\s*効果/.test((secCard.securityEffect && secCard.securityEffect !== 'なし') ? secCard.securityEffect : secCard.effect);
        const doFinish = () => {
          secCard.effect = originalEffect;
          // 効果の処理中に外していたカードをトラッシュへ戻す（手札に加えるなら下でトラッシュから手札へ移る）
          const _secReal = _secHeld;
          // 効果で「このカードをバトルエリアに置く」（オプションのセキュリティ効果・【メイン】の「その後、このカードを
          // バトルエリアに置く」）なら、置いたのは表示用に作った secCard なので、本物のカードに差し替えてトラッシュには戻さない
          // （以前は本物をトラッシュに戻していて、バトルエリアとトラッシュの両方に同じカードがあった。雪片の絆 ED01-10）
          const _secPlacedIdx = (bs.player.tamerArea || []).indexOf(secCard);
          const _secPlacedBa = _secPlacedIdx === -1 ? (bs.player.battleArea || []).indexOf(secCard) : -1;
          if (_secHeld && (_secPlacedIdx !== -1 || _secPlacedBa !== -1)) {
            ['_placedInBattleArea', '_placedTurnKey', 'summonedThisTurn', 'suspended', 'buffs', 'stack', 'linkedCards'].forEach((k) => {
              if (Object.prototype.hasOwnProperty.call(secCard, k)) _secHeld[k] = secCard[k]; else delete _secHeld[k];
            });
            if (_secPlacedIdx !== -1) bs.player.tamerArea[_secPlacedIdx] = _secHeld;
            else bs.player.battleArea[_secPlacedBa] = _secHeld;
            _secHeld = null;
            renderAll();
          }
          if (_secHeld) { bs.player.trash.push(_secHeld); _secHeld = null; }
          // ヘブンズゲート/ヘブンズチャーム等: secCard._returnToHand が立っていれば
          // P2 のローカル状態でも、すでに security_remove でトラッシュに送られた実カードを
          // 探して手札へ戻す
          if (secCard._returnToHand) {
            // めくったカード本体（同じカードの別の1枚がトラッシュにあっても、そちらは動かさない）
            let tIdx = _secReal ? bs.player.trash.lastIndexOf(_secReal) : -1;
            if (tIdx === -1) tIdx = bs.player.trash.findIndex(c =>
              c && (c.cardNo === (cmd.cardNo || secCard.cardNo) || c.name === (cmd.cardName || secCard.name))
            );
            if (tIdx !== -1) {
              const realCard = bs.player.trash.splice(tIdx, 1)[0];
              bs.player.hand.push(realCard);
              addLog('🃏 「' + realCard.name + '」を手札に加えた');
              renderAll();
            }
          }
          // メモリー変動を相手に通知 + 状態同期 + 処理完了通知
          sendMemoryUpdate();
          sendStateSync();
          // 最初に送った「効果発動！」の表示を閉じてもらう（効果が何もしなかった＝登場できるカードが無い等のときも。
          // ウィルスバスターズ EX12-069 で相手の画面に「相手が効果を確認中…」が残ったままになっていた）
          sendCommand({ type: 'fx_effectClose' });
          sendCommand({ type: 'security_effect_done', memory: bs.memory, returnToHand: !!secCard._returnToHand });
        };
        // レシピのセキュリティ効果が use_main_effect（【メイン】を発揮）なら、上の 'security' で既に【メイン】を発揮済み。
        // レシピは文字列のことも、読み込み済みのオブジェクトのこともある（オブジェクトのとき判定できず、トレーマニュアル
        // BT26-099 の【メイン】がセキュリティから2回発揮されデッキオープンが2回になっていた）
        const hasUseMain = !!secCard.recipe && (typeof secCard.recipe === 'string'
          ? secCard.recipe.includes('use_main_effect')
          : (() => { try { return JSON.stringify(secCard.recipe).includes('use_main_effect'); } catch (_) { return false; } })());
        if (mentionsMain && originalEffect.includes('【メイン】') && !hasUseMain) {
          secCard.effect = originalEffect;
          if (_modules.checkTurnStartEffects) {
            // checkAndTriggerEffectフック経由で処理
          }
          // メイン効果をトリガー
          const ctx = { card: secCard, side: 'player', bs, addLog, renderAll: () => renderAll(), updateMemGauge: () => {}, doDraw: () => {} };
          try {
            const te = window._triggerEffectFn;
            if (te) te('main', secCard, 'player', ctx, doFinish);
            else doFinish();
          } catch(_) { doFinish(); }
        } else { doFinish(); }
      };
      // セキュリティ効果を自分側(player)として処理
      const ctx = { card: secCard, side: 'player', bs, addLog, renderAll: () => renderAll(), updateMemGauge: () => {} };
      // 攻撃側に効果発動を通知
      sendCommand({ type: 'fx_effectAnnounce', cardName: secCard.name, effectText: '✦ ' + secCard.name + ' の効果発動！' });
      try {
        const te = window._triggerEffectFn;
        if (te) te('security', secCard, 'player', ctx, afterEffect);
        else afterEffect();
      } catch(_) { afterEffect(); }
      break;
    }
    case 'security_effect_done': {
      // アタック側：防御側のセキュリティ効果処理が完了した
      // 相手の「効果発動！（相手が効果を確認中…）」の表示が残っていれば閉じる
      if (m.fxRemoteEffectClose) { try { m.fxRemoteEffectClose(); } catch (_) {} }
      // メモリー反映（セキュリティ効果でメモリーが変動した場合）
      if (cmd.memory !== undefined) {
        bs.memory = -cmd.memory; // 相手のメモリーを反転して自分の値に
        updateMemGauge();
        // メモリーが相手側に渡った場合、アタック終了後にターン終了
        if (bs.memory < 0) {
          bs._pendingTurnEnd = true;
          addLog('💾 メモリーが相手側へ（アタック終了後にターン終了）');
        }
      }
      // ヘブンズゲート/ヘブンズチャーム等の「手札に戻る」セキュリティ効果用フラグ
      // doFinishSec がこのグローバルを参照して ai.hand vs ai.trash を判断する
      window._lastSecEffectReturnToHand = !!cmd.returnToHand;
      if (_pendingSecEffectCallback) {
        const cb = _pendingSecEffectCallback; _pendingSecEffectCallback = null; cb();
      } else {
        // 誰も待っていない状態で届いたack（例: セキュリティ最終チェックで登場したテイマーの
        // 【登場時】効果は、こちらは待たずに次へ進んでいるため）。waitForSecurityEffect呼び出し
        // 前にackが届く短い競合状態のためだけの一時フラグなので、無関係な将来のwaitForSecurityEffect
        // 呼び出しを誤って即完了させてしまわないよう、短時間で自動的に消す
        _pendingSecEffectResponse = true;
        setTimeout(() => { _pendingSecEffectResponse = null; }, 3000);
      }
      break;
    }

    // --- 相手の効果でこちらのトラッシュのカードがデッキに戻された（クロノモン：ホーリーモード BT26-016
    //     「トラッシュ3枚をデッキの下に戻す」で相手がこちらのトラッシュから選んだ分） ---
    case 'opp_trash_to_deck': {
      (cmd.cards || []).forEach((ref) => {
        const i = bs.player.trash.findIndex(c => c && (c.cardNo || '') === (ref.cardNo || '') && (c.name || '') === (ref.name || ''));
        if (i === -1) return;
        const c = bs.player.trash.splice(i, 1)[0];
        _putDeck(bs.player, c, cmd.top);
        addLog('🔄 相手の効果で「' + c.name + '」がトラッシュからデッキの' + (cmd.top ? '上' : '下') + 'に戻った');
      });
      renderAll();
      sendStateSync();
      break;
    }

    // --- 反応系トリガー委譲（when_opp_rest等、相手が本当の持ち主のカードの効果） ---
    case 'fx_reactionDelegate': {
      // こちら（本当の持ち主）側で side='player' として本物のUIを操作し、
      // 完了したらメモリー等の変動を相手に返してあげる
      const ctx = { bs, addLog, renderAll, updateMemGauge };
      // 委譲された反応の中でアタック対象が変更されたら（黒井翔太 BT26-092 等の redirect_attack）、
      // 相手（アタックしている側）の視点に反転して返す。こちらの bs には残さない
      bs._redirectedAttack = null;
      bs._attackEndRequested = false;
      // 相手のアタックへの反応なら、アタック中のデジモン（こちら視点では ai 側）を記録する（対象の変更ができるかの判定用）
      if (cmd.kind === 'on_attack_opp') {
        bs._currentAttackerSide = 'ai';
        bs._attackingCard = (cmd.atkIdx != null && cmd.atkIdx >= 0) ? (bs.ai.battleArea[cmd.atkIdx] || null) : null;
        // アタック中のデジモンの場所（確認の間に同期で盤面のカードが作り直されても、場所で探せるように）
        bs._attackingIdx = (cmd.atkIdx != null && cmd.atkIdx >= 0) ? cmd.atkIdx : null;
      }
      const done = () => {
        sendMemoryUpdate();
        sendStateSync();
        const ra = bs._redirectedAttack;
        bs._redirectedAttack = null;
        const redirect = ra ? { side: ra.side === 'player' ? 'ai' : 'player', idx: ra.idx, cardNo: ra.cardNo || '', byDefender: !!ra.byDefender } : null;
        // 「そのアタックを終了させる」（アンフィモン P-089）もアタックしている側に返す
        const endAttack = !!bs._attackEndRequested;
        bs._attackEndRequested = false;
        const _ack = { type: 'fx_reactionDelegateDone' };
        if (redirect) _ack.redirect = redirect;
        if (endAttack) _ack.endAttack = true;
        sendCommand(_ack);
      };
      const _fireDelegated = () => {
        try {
          if (window._fireDelegatedReactionTriggers) window._fireDelegatedReactionTriggers(cmd.recipeKey, bs, ctx, done, cmd);
          else done();
        } catch (_) { done(); }
      };
      // 相手のアタック宣言の効果が全て終わった後（カウンタータイミング等）: 先にルールチェックで DP0 のデジモンを消滅させる
      // （公式ルール 11-1-4 / 17-1-2。アンフィモンの【アタック時】で DP0 にしたメタルガルルモンが、ウォーグレイモンの
      // 【カウンター】のジョグレス進化の素材になっていた）
      if (cmd.kind === 'on_attack_opp' && typeof window._runRuleDestroyCheckNow === 'function') {
        // 相手の【アタック時】等（【衝突】のブロッカー付与等）の演出を見せ終わってから、こちらの「アタックしたとき」に進む
        // （アンフィモン P-089 の「アタック終了」の演出の後に、相手の【衝突】の演出が出ていた）
        _waitFxIdle(() => window._runRuleDestroyCheckNow(() => {
          renderAll(); sendStateSync();
          // ルールチェックで消滅したデジモンの【消滅時】等（後回しにしていたこちらの効果）も、カウンタータイミングより先に発揮する
          // （相手の効果は全て終わっている。15-4-3-3）
          bs._remoteTpBusy = false;
          if (typeof window._hasNonTurnDeferred === 'function' && window._hasNonTurnDeferred() && typeof window._flushNonTurnDeferred === 'function') {
            try { window._flushNonTurnDeferred(() => { renderAll(); sendStateSync(); _fireDelegated(); }); } catch (_) { _fireDelegated(); }
          } else _fireDelegated();
        }));
      } else if (cmd.kind === 'destroy_subject' || cmd.kind === 'opp_rested' || cmd.byRequest) {
        // opp_rested: 相手のデジモンのレスト（アタック・【アタック時】等）の演出を見せ終わってから
        // byRequest: こちらのデッキから落ちたカードの演出を見せ終わってから、そのカードの効果を発揮する
        // 「デジモンが消滅したとき」の反応: 相手から届いた消滅の演出を見せ終わってから発揮する
        // （ラストティラノモン P-173「相手のデジモンがバトルで消滅したとき」の確認が、相手のデジモンの消滅演出より先に出ていた）
        _waitFxIdle(_fireDelegated);
      } else _fireDelegated();
      break;
    }
    // --- 「バトルエリアを離れるとき」の置換効果の委譲（相手が、こちらのデジモンを消滅等させようとしている） ---
    // こちら（持ち主）の端末で確認ダイアログ・コスト支払いを行い、離れなかったかどうかを返す
    // 相手がこちらのターン終了を受け取ってから行った「相手のターン終了時」の予約で付いた「ターン終了まで」の効果を、終わった
    // こちらのターンの期間切れとして外す（P-165 のトークンの【消滅時】DP-3000 が、相手のターンの間も残っていた）
    case 'fx_expireEndedTurn': {
      if (m.expireBuffs) { try { m.expireBuffs('dur_this_turn', null, 'player'); } catch (e) { console.error('[fx_expireEndedTurn]', e); } }
      renderAll();
      sendStateSync();
      break;
    }
    case 'fx_leaveBattleDelegate': {
      const card = bs.player.battleArea[cmd.slotIdx];
      const reply = (canceled) => {
        renderAll();
        sendMemoryUpdate();
        sendStateSync();
        sendCommand({ type: 'fx_leaveBattleDelegateDone', canceled: !!canceled });
      };
      if (!card || typeof window._tryCancelLeaveLocal !== 'function') { reply(false); break; }
      const ctx = { bs, addLog, renderAll, updateMemGauge };
      // 相手（ターンプレイヤー）の効果がまだ解決中: その間にこちらで誘発した効果は発揮待ちにし、fx_tpIdle で発揮する
      if (cmd.tpBusy && !bs.isPlayerTurn) bs._remoteTpBusy = true;
      // バトルで負けて離れるのか（≪デコード≫等「バトル以外で」の判定用）
      bs._leaveByBattle = !!cmd.byBattle;
      // 離れる原因（相手の効果で離れるのか。メタルエンパイア EX12-072 で得た【守護】「相手の効果で他の自分のデジモンが
      // 離れるとき」が、オンラインで相手の効果で消滅させられたときに発動しなかった）。こちら視点の側に直して入れる
      const _prevLC = bs._leaveCause;
      if (cmd.cause && !cmd.byBattle) bs._leaveCause = { type: cmd.cause.type || 'effect', causerSide: cmd.cause.causerSide || 'ai', causerCard: null };
      const _restore = () => { bs._leaveByBattle = false; bs._leaveCause = _prevLC; };
      // withWBD: 離れなければ、続けて「バトルで消滅するとき〜することで消滅しない」も持ち主のこの端末で確認する
      // （オンラインのブロックで負けた相手側の充填プラグインQ P-146 の進化元効果が確認されなかった）
      const _afterLeave = (c) => {
        _restore();
        if (c || !cmd.withWBD || typeof window._runWhenBattleDestroyLocal !== 'function' || !bs.player.battleArea.includes(card)) { reply(c); return; }
        window._runWhenBattleDestroyLocal(card, (c2) => reply(c2));
      };
      try {
        // 手札/デッキに戻されるとき（returnTo）: 「手札/デッキに戻るとき〜戻らない」（P-072 の進化元）から確認する
        if ((cmd.returnTo === 'hand' || cmd.returnTo === 'deck') && typeof window._tryCancelViaLeaveBattle === 'function') window._tryCancelViaLeaveBattle(card, 'player', bs, ctx, cmd.returnTo, _afterLeave);
        else window._tryCancelLeaveLocal(card, 'player', bs, ctx, _afterLeave);
      }
      catch (_) { _restore(); reply(false); }
      break;
    }
    // --- 相手の効果でこちらのデジモンが消滅するときの「消滅するとき」の委譲（持ち主＝こちらで確認・発揮する） ---
    case 'fx_whenDestroyDelegate': {
      const card = bs.player.battleArea[cmd.slotIdx];
      const reply = (canceled) => {
        renderAll();
        sendMemoryUpdate();
        sendStateSync();
        sendCommand({ type: 'fx_leaveBattleDelegateDone', canceled: !!canceled });
      };
      if (!card || typeof window._runWhenDestroyLocal !== 'function') { reply(false); break; }
      if (cmd.tpBusy && !bs.isPlayerTurn) bs._remoteTpBusy = true;
      try { window._runWhenDestroyLocal(card, cmd.cause || null, reply); } catch (e) { console.error('[fx_whenDestroyDelegate]', e); reply(false); }
      break;
    }
    case 'fx_leaveBattleDelegateDone': {
      const cb = _pendingLeaveBattleDelegateCallback;
      _pendingLeaveBattleDelegateCallback = null;
      if (cb) cb(!!cmd.canceled);
      break;
    }
    case 'fx_reactionDelegateDone': {
      // 委譲先でアタック対象が変更されていれば、こちらのアタック解決で差し替える（_consumeRedirectedAttack）
      if (cmd.redirect) bs._redirectedAttack = cmd.redirect;
      if (cmd.endAttack) bs._attackEndRequested = true;
      // メモリー等の変動は直前に送られる memory_update/state_sync で既に反映されている
      if (_reactionDelegateWaiters.length > 0) {
        const cb = _reactionDelegateWaiters.shift(); cb();
      } else {
        // 誰も待っていない状態で届いたack。短い競合状態のためだけの一時フラグなので、
        // 無関係な将来のwaitForReactionDelegate呼び出しを誤って即完了させないよう自動で消す
        _pendingReactionDelegateResponse = true;
        setTimeout(() => { _pendingReactionDelegateResponse = null; }, 3000);
      }
      break;
    }

    // --- 手札破棄の依頼（相手の効果「相手は自身の手札1枚を破棄する」等） ---
    // 手札の中身は同期されていないため、手札の持ち主（こちら）が自分の画面で選んで破棄する。
    // 破棄後のこちら側の「手札が破棄されたとき」もこちらで発火し、全て終わってから
    // 状態を同期して fx_handDiscardDone（破棄枚数）を返す
    case 'fx_handDiscardRequest': {
      const ctx = { bs, addLog, renderAll, updateMemGauge };
      let replied = false;
      const done = (res) => {
        if (replied) return; replied = true;
        sendMemoryUpdate();
        sendStateSync();
        sendCommand({ type: 'fx_handDiscardDone', count: (res && res.count) || 0, names: (res && res.names) || [], zone: (res && res.zone) || null,
          handN: (res && res.handN) || 0, yes: !!(res && res.yes), picks: (res && res.picks) || [] });
      };
      try {
        if (window._runDelegatedHandDiscard) window._runDelegatedHandDiscard(cmd, bs, ctx, done);
        else done({ count: 0, names: [] });
      } catch (_) { done({ count: 0, names: [] }); }
      break;
    }
    // --- ドローの依頼（相手の効果「お互いは【2ドロー】」等の、こちら側のドロー） ---
    // デッキ/手札の中身は同期されていないため、デッキの持ち主（こちら）が自分のデッキから引き、
    // state_sync で枚数を返す（effect-engine.js の _drawForOpponent から送られる）
    case 'fx_drawRequest': {
      const n = Math.max(0, parseInt(cmd.count, 10) || 0);
      const drawnR = [];
      for (let i = 0; i < n && bs.player.deck.length > 0; i++) {
        const c = bs.player.deck.shift();
        bs.player.hand.push(c);
        drawnR.push(c);
        addLog('🃏 「' + c.name + '」をドロー（' + (cmd.cardName ? '「' + cmd.cardName + '」の効果' : '相手の効果') + '）');
      }
      if (drawnR.length === 0) addLog('⚠ デッキが無いためドローできません');
      console.log('[fx_drawRequest] ' + drawnR.length + '/' + n + '枚ドロー（' + (cmd.cardName || '') + '） 手札' + bs.player.hand.length + '枚');
      renderAll();
      sendStateSync();
      // 自分のドローと同じ演出を出す（以前はログだけで、引いたことが分からなかった。デビモン BT26-068「お互いは【2ドロー】」）
      if (drawnR.length > 0 && typeof window._showDrawEffect === 'function') {
        let di = 0;
        const _restorePopup = _hideRemoteAnnounceWhile();
        const showOne = () => {
          if (di >= drawnR.length) { _restorePopup(); renderAll(); return; }
          const c = drawnR[di++];
          try { window._showDrawEffect(c, parseInt(c.level) >= 6, showOne); } catch (_) { showOne(); }
        };
        showOne();
      }
      break;
    }
    // --- デッキの上から破棄の依頼（相手の効果「お互いのデッキの上からN枚破棄する」等の、こちら側の破棄） ---
    // 落ちたカードを相手に返し（fx_deckTrashed）、両方の画面で同じカードの移動を見せる
    // ブロックのバトルの前に、アタックしているデジモンのいまのDPを聞かれた → 返す
    case 'fx_blockAtkNowRequest': {
      const r = typeof window._blockAtkNow === 'function' ? window._blockAtkNow() : null;
      sendCommand(Object.assign({ type: 'fx_blockAtkNow' }, r || {}));
      break;
    }
    case 'fx_blockAtkNow': {
      if (_blockAtkNowWaiter) _blockAtkNowWaiter(cmd.atkDp != null || cmd.atkGone ? { atkDp: cmd.atkDp, atkGone: !!cmd.atkGone } : null);
      break;
    }
    case 'fx_deckTrashRequest': {
      const n = Math.max(0, parseInt(cmd.count, 10) || 0);
      const moved = [];
      for (let i = 0; i < n && bs.player.deck.length > 0; i++) {
        const c = bs.player.deck.shift();
        bs.player.trash.push(c);
        moved.push(c);
      }
      // 落ちたカード自身の「デッキから破棄されたとき」は、続けて届く fx_reactionDelegate（deck_discard・byRequest）で発揮する
      bs._requestedDeckTrash = (bs._requestedDeckTrash || []).concat(moved);
      if (cmd.reqId) sendCommand({ type: 'fx_deckTrashed', reqId: cmd.reqId, cards: moved.map((c) => ({ name: c.name || '', cardNo: c.cardNo || '', imgSrc: cardImg(c) || '' })) });
      if (moved.length > 0) addLog('🗑 デッキ上から「' + moved.map(c => c.name).join('」「') + '」をトラッシュへ（' + (cmd.cardName ? '「' + cmd.cardName + '」の効果' : '相手の効果') + '）');
      else addLog('⚠ デッキが無いため破棄できません');
      renderAll();
      sendStateSync();
      // 相手から届いた演出（相手のデッキの分）が終わってから出す（重ならないように演出キューに入れる）
      if (moved.length > 0 && window._fxCardMove) {
        enqueueFx((done) => {
          const _restorePopup = _hideRemoteAnnounceWhile();
          const fin = () => { _restorePopup(); renderAll(); done(); };
          if (moved.length >= MOVE_BATCH_MIN && typeof window._showMoveBatch === 'function') { window._showMoveBatch(moved, 'デッキ', 'トラッシュ', fin); return; }
          let q = 0;
          const nx = () => {
            if (q >= moved.length) { fin(); return; }
            const c = moved[q++];
            try { window._fxCardMove(c, 'デッキ', 'トラッシュ', nx); } catch (_) { nx(); }
          };
          nx();
        });
      }
      break;
    }
    case 'fx_deckTrashed': {
      const w = _deckTrashedWaiters[cmd.reqId];
      if (w) w(Array.isArray(cmd.cards) ? cmd.cards : []);
      break;
    }
    // --- 相手のアタックのバトルで、こちらのデジモンが消滅するとき: ≪防壁≫を使うか（持ち主のこちらが決めて破棄する） ---
    case 'fx_barrierRequest': {
      const card = (bs.player.battleArea || [])[cmd.slotIdx];
      let _trashedImg = '';
      const reply = (used) => {
        try { sendStateSync(); } catch (_) {}
        // 【防壁】を使ったら、確認のときに相手の画面に出した「相手が効果を発動中…」を閉じる（残ったままになっていた）
        if (used) { try { sendCommand({ type: 'fx_effectClose' }); } catch (_) {} }
        sendCommand({ type: 'fx_barrierDone', used: !!used, remaining: bs.player.security.length, trashedImg: _trashedImg });
      };
      if (!card || !bs.player.security || bs.player.security.length === 0) { reply(false); break; }
      const rule = (window._keywordRuleText && window._keywordRuleText('barrier')) || '【防壁】このデジモンがバトルで消滅するとき、自分のセキュリティを上から1枚破棄することで、消滅しない';
      const ask = window._showEffectConfirm || ((c, t, cb) => cb(true));
      ask(card, rule + '\n\nセキュリティを上から1枚破棄して【防壁】を使いますか？', (yes) => {
        if (!yes) { addLog('☓ 【防壁】を使わない'); reply(false); return; }
        const t = bs.player.security.shift();
        if (t) bs.player.trash.push(t);
        // 破棄したセキュリティの画像（VS画面の「庇うカード」に表向きで出す。こちらの画面と相手の画面の両方）
        _trashedImg = t ? (cardImg(t) || ('name:' + (t.name || ''))) : '';
        try { if (typeof window._clashNote === 'function') window._clashNote(card, 'barrier', _trashedImg ? [_trashedImg] : []); } catch (_) {}
        addLog('🛡 【防壁】「' + card.name + '」がセキュリティ1枚破棄で消滅回避！（残り' + bs.player.security.length + '枚）');
        renderAll();
        // 防壁でセキュリティが減った →「セキュリティが減ったとき」（効果による減少）
        if (typeof window._fireSecurityDecreaseByEffect === 'function') window._fireSecurityDecreaseByEffect('player', card, () => reply(true), t);
        else reply(true);
      });
      break;
    }
    case 'fx_indomitable': {
      // 相手のデジモンが【不屈】でトラッシュから戻ってくる演出
      if (typeof window._fxIndomitableRevive === 'function') {
        enqueueFx((done) => window._fxIndomitableRevive({ name: cmd.cardName || '', imgSrc: cmd.cardImg || '' }, true, done));
      }
      break;
    }
    case 'fx_clashFinish': {
      // 相手の端末で決着の演出が始まった → こちらのVS画面も同時に決着の演出を始める（終わるまで次の演出を待たせる）
      enqueueFx((done) => {
        if (typeof window._clashFinish === 'function') { try { window._clashFinish(cmd.hint || '', done, { recoilName: cmd.recoilName || '', sub: cmd.sub || '' }); return; } catch (_) {} }
        done();
      });
      break;
    }
    // 相手の効果を受ける演出（手札に戻す・デッキに戻す・セキュリティに置く・退化・進化元を破棄）
    // 相手の【パーティション】（融合が解けて2体に分かれる）
    // 相手の効果でこちらのアタックが終了した（アンフィモン P-089「そのアタックを終了させる」）
    case 'fx_attackEnded': {
      if (typeof window._fxAttackEnded === 'function') {
        const c = cmd.cardName ? { name: cmd.cardName, imgSrc: cmd.cardImg || '', _remoteFx: true } : null;
        enqueueFx((done) => window._fxAttackEnded({ card: c, by: cmd.byName || '', slot: cmd.slot || null, bySlot: cmd.bySlot || null }, done));
      }
      break;
    }
    case 'fx_partition': {
      if (typeof window._fxPartitionSplit === 'function' && cmd.host) {
        const mk = (o) => ({ name: (o && o.name) || '', imgSrc: (o && o.imgSrc) || '', _remoteFx: true });
        enqueueFx((done) => window._fxPartitionSplit(mk(cmd.host), (cmd.parts || []).map(mk), { remote: true }, done));
      }
      break;
    }
    case 'fx_effectHit': {
      if (typeof window._fxEffectHit === 'function' && cmd.card) {
        const mk = (o) => o ? { name: o.name || '', imgSrc: o.imgSrc || '', _remoteFx: true } : null;
        // slot: 盤面上の演出（手札/デッキに戻す）用の、カードがいた場所（送る側で側を入れ替え済み）
        const p = { card: mk(cmd.card), after: mk(cmd.after), holder: mk(cmd.holder), removed: (cmd.removed || []).map(mk).filter(Boolean),
          top: !!cmd.top, bottom: !!cmd.bottom, faceUp: !!cmd.faceUp, remote: !!cmd.remote, slot: cmd.slot || null, fromSpot: cmd.fromSpot || null,
          cards: Array.isArray(cmd.cards) ? cmd.cards.map(it => ({ card: mk(it.c), remote: !!it.remote, slot: it.slot || null })).filter(it => it.card) : null,
          // 退化（複数体まとめて）: [{ c, a, r:[...], remote }]
          items: Array.isArray(cmd.items) ? cmd.items.map(it => ({ card: mk(it.c), after: mk(it.a), removed: (it.r || []).map(mk).filter(Boolean), remote: !!it.remote })).filter(it => it.card) : null };
        enqueueFx((done) => window._fxEffectHit(cmd.kind, p, done));
      }
      break;
    }
    // 相手の端末で効果を処理中に変わった盤面のカード（レスト/アクティブ・DP・アタック/ブロック不可）
    case 'fx_boardHit': {
      if (typeof window._fxRemoteBoardHit === 'function') window._fxRemoteBoardHit(cmd.kind, cmd.side, cmd.idx, cmd.value);
      break;
    }
    case 'fx_boltDestroy': {
      // 相手の効果での消滅（青い稲妻 → トラッシュ）
      if (typeof window._fxBoltDestroy === 'function' && Array.isArray(cmd.items)) {
        const items = cmd.items.map(it => ({ card: { name: it.name || '', imgSrc: it.imgSrc || '', _remoteFx: true }, remote: !!it.remote, slot: it.slot || null }));
        enqueueFx((done) => window._fxBoltDestroy(items, done));
      }
      break;
    }
    case 'fx_effectDodge': {
      // 相手の端末で、効果による消滅を回避した演出（青い稲妻）
      if (typeof window._fxEffectDodge === 'function') {
        const c = { name: cmd.cardName || '', imgSrc: cmd.cardImg || '' };
        const subs = Array.isArray(cmd.subs) ? cmd.subs : [];
        if (cmd.absorb && typeof window._fxMagicAbsorb === 'function') enqueueFx((done) => window._fxMagicAbsorb(c, { label: cmd.label || '', sub: cmd.sub || '', remote: !!cmd.ownerIsSender, cost: cmd.cost || null }, done));
        else if (cmd.shield && typeof window._fxBoltShield === 'function') enqueueFx((done) => window._fxBoltShield(c, { label: cmd.label || '', sub: cmd.sub || '', remote: !!cmd.ownerIsSender }, done));
        else enqueueFx((done) => window._fxEffectDodge(c, { label: cmd.label || '', sub: cmd.sub || '', substitute: subs.length ? subs : null, subColor: cmd.subColor || '', peel: !!cmd.peel, remote: !!cmd.ownerIsSender }, done));
      }
      break;
    }
    case 'fx_clashNote': {
      // 相手の端末で決まった消滅回避の仕方（分離・フラグメント・消滅しない等）と代わりのカードの画像を、こちらのVS画面の決着の演出に使う。
      // VS画面（fx_securityCheck）の後に処理されるよう、演出の順番待ちに入れる
      enqueueFx((done) => { try { if (typeof window._clashNote === 'function') window._clashNote({ name: cmd.cardName || '' }, cmd.kind || 'shield', Array.isArray(cmd.subImgs) ? cmd.subImgs : [], cmd.swapImg || '', cmd.swapName ? { name: cmd.swapName, dp: cmd.swapDp || '' } : null); } catch (_) {} done(); });
      break;
    }
    case 'fx_barrierDone': {
      // 相手が【防壁】の確認を終えた →「相手が効果を発動中…」を閉じる
      if (m.fxRemoteEffectClose) m.fxRemoteEffectClose();
      if (_pendingBarrierCallback) { const cb = _pendingBarrierCallback; _pendingBarrierCallback = null; cb(cmd.used ? { remaining: cmd.remaining, trashedImg: cmd.trashedImg || '' } : false); }
      break;
    }
    case 'fx_handDiscardDone': {
      // 手札枚数・トラッシュは直前に送られる state_sync で既に反映されている
      const res = { count: cmd.count || 0, names: cmd.names || [], zone: cmd.zone || null, handN: cmd.handN || 0, yes: !!cmd.yes, picks: Array.isArray(cmd.picks) ? cmd.picks : [] };
      if (_pendingHandDiscardCallback) {
        const cb = _pendingHandDiscardCallback; _pendingHandDiscardCallback = null; cb(res);
      } else {
        // 待ち開始前に届いた応答（短い競合状態用。無関係な将来の待ちを誤って完了させないよう自動で消す）
        _pendingHandDiscardResponse = res;
        setTimeout(() => { _pendingHandDiscardResponse = null; }, 3000);
      }
      break;
    }
    case 'fx_ownDestroyDone': {
      // 相手（カードの本当の持ち主）機の消滅時チェーンが完全に解決した
      // （メモリー等は直前のmemory_update/state_syncで既に反映されている）
      if (_pendingOwnDestroyDoneCallback) {
        const cb = _pendingOwnDestroyDoneCallback; _pendingOwnDestroyDoneCallback = null; cb();
      } else {
        _pendingOwnDestroyDoneResponse = true;
        // こちらが自分側の消滅時効果を処理してから待つ予定（armOwnDestroyDone 済み）なら、待ち始めるまで保持する
        // （両者消滅のブロックで、自分のユノモンの消滅時効果に3秒以上かかると取りこぼして30秒待っていた）
        if (!_ownDestroyDoneArmed) setTimeout(() => { if (!_ownDestroyDoneArmed) _pendingOwnDestroyDoneResponse = null; }, 3000);
      }
      break;
    }
    case 'fx_idleCheck': {
      // 相手がターンを終える前の問い合わせ: こちらの効果処理（消滅時効果・演出等）が全て終わってから返事する
      const _id = cmd.id;
      // 何も処理していない（演出・効果の処理・相手の合図待ちが無い）のに発揮待ちだけが残っているなら、それを処理してから返事する
      // （残ったままだと返事ができず、相手のターン終了が止まっていた）
      let _leftoverSince = 0, _leftoverTried = false, _lastLog = 0;
      const _poll = () => {
        if (!_localBusyForRemote()) { sendCommand({ type: 'fx_idleAck', id: _id }); return; }
        const running = !!(window._isEffectRunning && window._isEffectRunning());
        const other = !!(_nonTurnPlayerReactionDraining
          || (bs._pendingNonTurnPlayerReactions && bs._pendingNonTurnPlayerReactions.length > 0)
          || _fxRunning || _fxQueue.length > 0 || (window._fxAnimActive > 0));
        if (Date.now() - _lastLog > 3000) {
          _lastLog = Date.now();
          try { console.log('[fx_idleCheck] busy', { running, other, pending: window._diagPending && window._diagPending() }); } catch (_) {}
        }
        // 自分のデジモンの【消滅時】がこれから始まる（相手の合図待ち・演出待ち）ときは、残りを流さない（【消滅時】の処理が
        // 保留の効果とまとめて流す。先に流すと2か所で同時に流れていた）
        const _ownDestroySoon = _ownDestroyStarting > 0 || !!_pendingOwnDestroyFire;
        if (!running && !other && !_ownDestroySoon) {
          if (!_leftoverSince) _leftoverSince = Date.now();
          if (!_leftoverTried && Date.now() - _leftoverSince > 1000 && typeof window._resolveLeftoverPending === 'function') {
            _leftoverTried = true;
            addLog('⚙ 残っていた発揮待ちの効果を処理します');
            window._resolveLeftoverPending(() => { renderAll(); sendStateSync(); });
          }
        } else { _leftoverSince = 0; }
        setTimeout(_poll, 150);
      };
      setTimeout(_poll, 100);
      break;
    }
    case 'fx_idleAck': {
      { const _fin = _pendingIdleChecks.get(cmd.id); if (_fin) _fin(); }
      break;
    }
    case 'fx_ownDestroyReady': {
      _ownDestroyWaitCards = [];
      if (window._hudSetDestroyWait) window._hudSetDestroyWait([]);
      // 相手（攻撃側）機がon_battle_win等の解決を終え、こちら（本当の持ち主）の
      // on_destroy発火に進んでよいと明示的に伝えてきた。
      // ただし、テイマーの登場時等（bs._pendingNonTurnPlayerReactions）がまだ発揮待ちの
      // 場合は、それを飛び越えて重ねて表示せず、同じ非ターンプレイヤー側の待ち行列に
      // 積んで順番を守る（公式ルール15-4-4「発揮待ち」は1つずつ発揮させる）
      if (_pendingOwnDestroyFire) {
        const fn = _pendingOwnDestroyFire; _pendingOwnDestroyFire = null;
        _ownDestroyStarting++;
        // バトルの結果・消滅の演出（相手から続けて届く fx_battleResult / fx_destroy）を見せ終えてから消滅時効果を始める
        // （ブロックの両者消滅で、消滅時効果の確認の後ろで両者消滅の演出が流れていた）
        _afterRemoteFxIdle(() => {
          _ownDestroyStarting = Math.max(0, _ownDestroyStarting - 1);
          if (!bs._pendingNonTurnPlayerReactions) bs._pendingNonTurnPlayerReactions = [];
          bs._pendingNonTurnPlayerReactions.push((next) => fn(next));
          _drainNonTurnPlayerReactionQueue();
        });
      }
      break;
    }
    case 'fx_deferOppNonTurnPlayerTriggers': {
      // 相手（攻撃側）がon_battle_win等のターンプレイヤー側同時誘発を解決中/解決完了。
      // active:true の間、こちら側でローカルに誘発する非ターンプレイヤー側トリガー
      // （セキュリティ効果で登場したカードの登場時等）は即座に発動せず保留する
      // （公式ルール15-4-3-5: ターンプレイヤー側を全て解決してから非ターンプレイヤー側へ）。
      bs._deferNonTurnPlayerTriggers = !!cmd.active;
      if (!cmd.active) {
        if (_deferStuckWatchdog) { clearTimeout(_deferStuckWatchdog); _deferStuckWatchdog = null; }
        _drainNonTurnPlayerReactionQueue();
      }
      break;
    }

    // --- ゲーム終了 ---
    case 'game_end': {
      if (m.showGameEndOverlay) {
        // fxキューをクリアして演出を即停止
        _fxQueue = [];
        _fxRunning = false;
        window._suppressFxSend = false;
        // ダイレクトアタック等の残留オーバーレイを消す
        document.querySelectorAll('body > div[style*="position:fixed"]').forEach(el => {
          if (!el.classList.contains('screen')) el.remove();
        });
        const isWin = cmd.result === 'victory';
        try { if (window._matchRecord) window._matchRecord.end(isWin ? '勝ち' : '負け', cmd.reason || 'その他'); } catch (_) {}
        m.showGameEndOverlay(isWin ? '🎉 勝利！' : '😢 敗北...', isWin ? 'victory' : 'defeat', () => {
          cleanupOnline();
          if (window._onGameEnd) { window._onGameEnd(); return; }
          showScreen('room-entrance-screen');
        });
      }
      break;
    }
    // 相手が読み込み直してから対戦に戻ってきた: こちらの盤面を送り直し、ターン・フェイズ・メモリーも知らせる
    case 'resync_request': {
      addLog('🔌 相手が対戦に戻りました');
      try { sendStateSync(); } catch (_) {}
      sendCommand({ type: 'resync_info', turn: bs.turn, turnNo: bs._turnNo, isPlayerTurn: !!bs.isPlayerTurn, phase: bs.phase, memory: bs.memory });
      break;
    }
    // （戻った側）相手から今のターン・フェイズ・メモリーを受け取って合わせる。相手の視点なので反転する
    case 'resync_info': {
      if (typeof cmd.turn === 'number') bs.turn = cmd.turn;
      bs.isPlayerTurn = !cmd.isPlayerTurn;
      if (typeof cmd.turnNo === 'number') bs._turnNo = cmd.turnNo;
      bs._turnSide = bs.isPlayerTurn;
      if (!bs.isPlayerTurn && cmd.phase) bs._oppPhase = cmd.phase;
      if (typeof cmd.memory === 'number') bs.memory = -cmd.memory;
      updateMemGauge();
      updatePhaseBadge();
      renderAll();
      addLog('🔌 対戦に戻りました（' + (bs.isPlayerTurn ? '自分' : '相手') + 'のターン）');
      break;
    }
    case 'player_exit': {
      try { if (window._onlineResume) window._onlineResume.onBattleEnded(); } catch (_) {}
      // 相手が途中で退室した: 戦績は「中断」
      try { if (window._matchRecord) window._matchRecord.abort(); } catch (_) {}
      const exitOv = document.createElement('div');
      exitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:60000;display:flex;align-items:center;justify-content:center;';
      const exitBox = document.createElement('div');
      exitBox.style.cssText = 'background:#0a0a1a;border:2px solid #ff4444;border-radius:12px;padding:24px;text-align:center;max-width:300px;width:90%;';
      exitBox.innerHTML = '<div style="color:#ff4444;font-size:16px;font-weight:bold;margin-bottom:12px;">⚠ 途中退室</div>'
        + '<div style="color:#ccc;font-size:13px;margin-bottom:20px;">「' + (cmd.playerName || '相手') + '」が途中退室しました。</div>'
        + '<button id="_exit-return-btn" style="background:#ff4444;color:#fff;border:none;padding:10px 24px;border-radius:8px;font-size:14px;font-weight:bold;cursor:pointer;">ゲートを出る</button>';
      exitOv.appendChild(exitBox);
      document.body.appendChild(exitOv);
      document.getElementById('_exit-return-btn').onclick = () => {
        if (exitOv.parentNode) exitOv.parentNode.removeChild(exitOv);
        cleanupOnline(); showScreen('room-entrance-screen');
      };
      break;
    }

    // --- 状態同期 ---
    case 'state_sync': {
      const st = cmd.state;
      if (!st) break;
      const restoreCard = (data) => {
        if (!data) return null;
        // 最近削除されたバフはフィルタリング（state_syncで復活しないように）
        // 【衝突】で付いたブロッカー（source:'collision'）は、こちらの【衝突】のアタック中だけのもの。アタックが終わった後に
        // 届いた古い同期で付き直し、ブロッカーのバッジが残り続けていた（ラストティラノモン P-173）
        const _inMyAttack = !!(window._isAttackInProgress && window._isAttackInProgress());
        const filteredBuffs = (data.buffs || []).filter(b => {
          if (b && b.source === 'collision' && !_inMyAttack) return false;
          if (isBuffRecentlyExpired(data.name, b.type, b.duration)) return false;
          return true;
        });
        // _appliedSideを送信側視点から受信側視点に反転
        const flippedBuffs = filteredBuffs.map(b => {
          if (!b._appliedSide) return b;
          const flipped = b._appliedSide === 'player' ? 'ai' : (b._appliedSide === 'ai' ? 'player' : b._appliedSide);
          return { ...b, _appliedSide: flipped };
        });
        // 「レストできない」は cant_rest バフから（フラグは送られないため。持ち主の端末の状態で表示する）
        const _cantRest = !!(data.cantRest || flippedBuffs.some(b => b && b.type === 'cant_rest'));
        return { ...data, buffs: flippedBuffs, cantRest: _cantRest, stack: (data.stack || []).map(restoreCard), linkedCards: (data.linkedCards || []).map(restoreCard) };
      };
      const adjustArr = (arr, count) => { while (arr.length > count) arr.pop(); while (arr.length < count) arr.push({ name: '?', type: '不明', dp: 0 }); };
      // Firebaseはnull要素を含む配列をObjectとして保存するため安全に変換
      // 例: [null, {card}, null] → Firebase → {"1": {card}} → 復元時にインデックスを維持
      const toArray = (v) => {
        if (Array.isArray(v)) return v;
        if (v && typeof v === 'object') {
          const keys = Object.keys(v).map(Number).filter(k => !isNaN(k));
          if (keys.length === 0) return [];
          const maxIdx = Math.max(...keys);
          const arr = new Array(maxIdx + 1).fill(null);
          keys.forEach(k => { arr[k] = v[k]; });
          return arr;
        }
        return [];
      };

      // 場が空（最後の1体が離れた）のときは、Firebase に保存されず battleArea ごと届かないので、無ければ空として扱う
      // （以前は前の状態のまま残し、自分の効果で最後のデジモンをデッキの下に戻しても、相手の画面に残り続けていた）
      {
        const newArea = toArray(st.battleArea).map(restoreCard);
        for (let i = 0; i < newArea.length; i++) {
          // 最近消滅したスロットにカードが復活するのを防止
          if (newArea[i] && isRecentlyDestroyed('ai', i)) {
            newArea[i] = null;
          }
          // 最近進化元が変更されたスロットはカード本体ごと保護（退化等で新キャリアに昇格した
          // ローカル状態を、まだ反映前の古い相手 state_sync に上書きされないようにする）
          if (isRecentlyEvoModified('ai', i)) {
            newArea[i] = bs.ai.battleArea[i] || null;
          }
          // 最近自分がレスト/アクティブにしたカードの suspended を保護（古いsyncで戻されないように）
          if (newArea[i]) {
            const ov = recentSuspendOverride('ai', i);
            if (ov !== null) newArea[i].suspended = ov;
          }
        }
        bs.ai.battleArea = newArea;
      }
      if (st.tamerArea) bs.ai.tamerArea = toArray(st.tamerArea).map(restoreCard);
      // テイマーエリアが空になった（最後のテイマー/置かれたオプションが破棄された。トレーマニュアル BT26-099 の【ディレイ】等）
      else if (st.tamerCount === 0) bs.ai.tamerArea = [];
      // 育成エリアも、空（null）は届かないので、無ければ空にする（以前は前のカードを残していて、ルーチェモン：ラルバ EX14-065 を効果で
      // バトルエリアに移動しても、相手の画面では育成エリアにも残っていた。育成フェイズの移動は breed_move で消していた）
      bs.ai.ikusei = restoreCard(st.ikusei);
      if (st.deckCount !== undefined) adjustArr(bs.ai.deck, st.deckCount);
      if (st.handCount !== undefined) adjustArr(bs.ai.hand, st.handCount);
      bs.ai._handBlast = !!st.handBlast;
      bs.ai._handVer = st.handVer || null; // 相手の何番目の手札か（振り返り用）
      if (st.tamaCount !== undefined) adjustArr(bs.ai.tamaDeck, st.tamaCount);
      if (st.trashCards) bs.ai.trash = toArray(st.trashCards).map(restoreCard);
      else if (st.trashCount !== undefined) adjustArr(bs.ai.trash, st.trashCount);
      if (st.securityCount !== undefined && st.securityCount > 0 && st.securityCount < bs.ai.security.length && bs._aiSecuritySynced) {
        while (bs.ai.security.length > st.securityCount) bs.ai.security.shift();
      }
      // 注意: oppBattleArea/oppTamerArea による自分の状態の強制上書きは削除
      // 理由: タイムラグで古い情報に基づき自分のカードが誤削除されるため
      // カード除去は own_card_removed / card_removed コマンドで個別に同期する
      if (st.securityBuffs) {
        const myBuffs = (bs._securityBuffs || []).filter(b => b.owner === 'player');
        // secSide（どちらのセキュリティに効くか。相手のセキュリティへのバフ ヴァイクモン LM-040）も視点を反転する
        const oppBuffs = st.securityBuffs.map(b => (b.secSide
          ? { ...b, owner: 'ai', secSide: b.secSide === 'player' ? 'ai' : 'player' }
          : { ...b, owner: 'ai' }));
        bs._securityBuffs = [...myBuffs, ...oppBuffs];
      }
      // メモリーはmemory_update/endTurnで個別同期する（state_syncは古い値で上書きするリスクがあるため除外）
      renderAll();
      break;
    }

    // --- 演出コマンド（キュー経由で順次再生、並列起動によるバチバチを防止） ---
    case 'fx_tpIdle': {
      // 相手（ターンプレイヤー）の発揮待ちが全て終わった → 後回しにしていたこちらの効果（消滅時等）を発揮する
      bs._remoteTpBusy = false;
      // こちらが処理中なら、終わるのを待ってから発揮する（以前は処理中だとそのまま残り、相手のアタックが終わるまで
      // 久遠寺マコト BT26-095 の「デジモンが消滅したとき」がまとめて3回出ていた）
      // 相手の効果の途中でこちらが処理した効果（委譲された「離れるとき」で登場させた等）で誘発し、発揮待ち（保留中の「〜したとき」・
      // 効果のキュー）に残っているこちらの効果も、ここで発揮する（イーランモン EX12-034 で登場したサンゾモンの【登場時】と
      // 「自分のデジモンが登場したとき」が、相手の次の効果の後のターン終了前の確認まで残っていた）
      const _leftover = (tries) => {
        tries = tries || 0;
        // 自分のデジモンの【消滅時】がこれから始まる・発揮中なら、そちらが保留の効果とまとめて順番を選ばせるので、終わるまで待つ
        // （先に保留の効果だけを発揮すると、【消滅時】と順番を選べず、画面が重なっていた。カラクルモン EX12-063 / リュウグウモン EX12-036）
        if ((_ownDestroyStarting > 0 || _pendingOwnDestroyFire || _nonTurnPlayerReactionDraining
            || (bs._pendingNonTurnPlayerReactions && bs._pendingNonTurnPlayerReactions.length > 0)
            || (window._isEffectRunning && window._isEffectRunning())) && tries < 400) { setTimeout(() => _leftover(tries + 1), 300); return; }
        const d = window._diagPending ? window._diagPending() : null;
        if (!d || (d.reactions === 0 && d.queue.length === 0) || typeof window._resolveLeftoverPending !== 'function') return;
        try { window._resolveLeftoverPending(() => { renderAll(); sendStateSync(); }); } catch (e) { console.error('[fx_tpIdle leftover]', e); }
      };
      const _flushWhenIdle = (tries) => {
        if (bs._remoteTpBusy) return; // また相手の発揮待ちが始まった（次の fx_tpIdle で続ける）
        const _hasNtp = typeof window._flushNonTurnDeferred === 'function' && !!(window._hasNonTurnDeferred && window._hasNonTurnDeferred());
        if ((window._isEffectRunning && window._isEffectRunning()) && tries < 200) { setTimeout(() => _flushWhenIdle(tries + 1), 300); return; }
        if (!_hasNtp) { _leftover(); return; }
        try { window._flushNonTurnDeferred(() => { renderAll(); sendStateSync(); _leftover(); }); } catch (e) { console.error('[fx_tpIdle]', e); }
      };
      _flushWhenIdle(0);
      break;
    }
    case 'fx_ruleDestroyRequest': {
      // 相手の発揮待ちの効果が残っている間は、こちらの消滅時の効果等を後回しにする（fx_tpIdle まで）
      if (cmd.tpBusy) bs._remoteTpBusy = true;
      // 相手の効果で DP0 になったこちらのデジモンを、相手のルールチェックの時点で消滅させる（持ち主として1回だけ）
      // wantAck: 相手は消滅し終えるのを待っているので、終わったら fx_ruleDestroyDone で知らせる。相手がルールチェックの時点だと
      // 決めているので、こちらの効果の処理中の保留は無視して今すぐ消滅させる（force）
      // 受け取ったことをすぐ知らせる（相手は、これが届けば消滅し終えるまで待つ。届かなければ5秒で待つのをやめる）
      if (cmd.wantAck) sendCommand({ type: 'fx_ruleDestroyStarted' });
      if (window._runRuleDestroyCheckNow) window._runRuleDestroyCheckNow(() => {
        renderAll(); sendStateSync();
        if (cmd.wantAck) sendCommand({ type: 'fx_ruleDestroyDone' });
      }, { force: !!cmd.wantAck });
      else if (cmd.wantAck) sendCommand({ type: 'fx_ruleDestroyDone' });
      break;
    }
    case 'fx_ruleDestroyStarted': {
      if (typeof window._onRuleDestroyStarted === 'function') window._onRuleDestroyStarted();
      break;
    }
    case 'fx_ruleDestroyDone': {
      // 頼んだ DP0 の消滅が相手の端末で終わった → 待っていた効果の続きへ（effect-engine.js _waitRemoteRuleDestroy）
      if (typeof window._onRuleDestroyDone === 'function') window._onRuleDestroyDone();
      break;
    }
    case 'attack_start': {
      // 相手がアタックを開始した。DP0 の消滅（ルールチェック）はアタック中も効果と効果の間で行う（公式ルール 17-1-2）。
      // 保留するのは相手のセキュリティチェック・バトルの解決中だけ（rule_proc_start 〜 attack_end）
      // アタックしている相手のデジモンの場所を覚える（attack_end まで）。こちらの画面で処理する効果（相手のアタックでめくれた
      // こちらのセキュリティ効果等）で、相手のデジモンの「アタック中なら」（cond_self_attacking）を判定するため
      // （アルファモン：王竜剣＆究極戦刃王竜剣 BT27-103「アタック中、相手の効果を受けない」が、セキュリティのガイアフォースで消滅していた）
      bs._oppAttack = (cmd.atkIdx != null && cmd.atkIdx >= 0) ? { idx: cmd.atkIdx, name: cmd.atkName || '' } : null;
      break;
    }
    case 'rule_proc_start': {
      // 相手のアタックがセキュリティチェック・バトルの解決（ルールの処理）に入った: アタックの終了まで DP0 の消滅を保留する
      bs._oppAttackInProgress = true;
      break;
    }
    case 'attack_end': {
      if (typeof window._hudClearSubjectDestroy === 'function') window._hudClearSubjectDestroy();
      // 相手のアタックが全て終わった → 保留していた DP0 の消滅を行う
      bs._oppAttackInProgress = false;
      bs._oppAttack = null;
      bs._collisionBlockPending = false;
      // 相手の【衝突】のアタック中だけ付けたブロッカーを外す（ブロックの解決を通らずに終わった場合も残さない）
      if (window._clearCollisionBlockers) window._clearCollisionBlockers(bs);
      // 相手のアタックが終わった: 「アタック終了まで」「バトル終了まで」の効果をこちらでも外す
      // （【衝突】で相手のデジモン全てに与えた【ブロッカー】（バトル終了まで）が、こちらの画面で付きっぱなしだった。アルクトゥルスモン P-239）
      if (m.expireBuffs) {
        try { m.expireBuffs('dur_until_attack_end', null, 'ai'); m.expireBuffs('dur_until_battle_end', null, 'ai'); } catch (_) {}
      }
      renderAll();
      if (window._runRuleDestroyCheckNow) window._runRuleDestroyCheckNow(() => { renderAll(); sendStateSync(); });
      break;
    }
    case 'fx_cancelFlash': {
      // 相手のデジモンがキーワード（≪防壁≫等）で消滅を回避した
      if (typeof window._showCancelFlash === 'function') window._showCancelFlash({ name: cmd.cardName || '', imgSrc: cmd.cardImg || '', _clashSubImgs: Array.isArray(cmd.subImgs) ? cmd.subImgs : [] }, cmd.reason || '', null, true);
      break;
    }
    case 'fx_kwRule': {
      // 相手のデジモンの常在型キーワード（≪プログレス≫等）が効いた説明
      if (window._showKeywordRuleFlash) window._showKeywordRuleFlash({ name: cmd.cardName || '' }, cmd.code || '', true);
      break;
    }
    case 'fx_globalEffect': {
      // 相手の効果の継続する全体処理（「相手のターン終了まで、相手のデジモン全てをDP-」等）を、こちらのデジモンへの
      // 全体処理として記録する。今いるデジモンにも、あとから条件を満たしたデジモンにも付く（effect-engine.js）
      if (window._addRemoteGlobalEffect) window._addRemoteGlobalEffect(cmd.effect);
      renderAll();
      sendStateSync();
      break;
    }
    // 相手の効果でこちらのカードに効果が付与された（effect-engine.js grant_effect）。付けた側＝相手（side:'ai'）として記録する
    case 'fx_remoteGrantEffect': {
      const _gArea = cmd.zone === 'tamer' ? (bs.player.tamerArea || []) : bs.player.battleArea;
      const _gc = _gArea[cmd.targetIdx];
      if (_gc && cmd.recipe) {
        const _gRec = { recipe: cmd.recipe, duration: cmd.duration || 'dur_this_turn', side: 'ai', kwFlag: cmd.kwFlag || null, granterName: cmd.granterName || '', granterText: cmd.granterText || '' };
        // 効果を受けない間に与えられた効果は、今は付けず、受けるようになったときに（まだ期間内なら）付ける（公式ルール 15-15-5-2）
        if (typeof window._isImmuneFrom === 'function' && window._isImmuneFrom(_gc, 'ai', cmd.sourceType)) {
          if (!Array.isArray(_gc._dormantGrants)) _gc._dormantGrants = [];
          _gc._dormantGrants.push(Object.assign(_gRec, { _immSide: 'ai', _immType: cmd.sourceType }));
          addLog('🛡 「' + _gc.name + '」は相手の効果を受けない（効果を受けるようになったときに、まだ期間内なら付く）');
          renderAll();
          break;
        }
        if (!Array.isArray(_gc._grantedRecipes)) _gc._grantedRecipes = [];
        _gc._grantedRecipes.push(_gRec);
        addLog('🎁 相手の効果で「' + (cmd.targetName || _gc.name) + '」に効果が付与された');
        renderAll();
        sendStateSync();
      }
      break;
    }
    case 'fx_remoteBuff': {
      // 相手から汎用バフ付与コマンドを受信 → 対象カードに buff を直接 push
      // state_sync は oppBattleArea を上書きしないため、この個別コマンドで同期する
      // senderOwn=true : 送信者が自分のカードに付与 → 受信側では相手(ai)のカード
      // senderOwn なし : 送信者が相手のカードに付与 → 受信側では自分(player)のカード
      const _buffZone = cmd.senderOwn ? 'ai' : 'player';
      // zone:'tamer' ならテイマーエリアのカード（「アクティブにならない」等、テイマーにも付く効果）
      const myCard = (cmd.zone === 'tamer' ? (bs[_buffZone].tamerArea || []) : bs[_buffZone].battleArea)[cmd.targetIdx];
      // 相手の効果を受けない間に与えられた効果は、今は付けず、効果を受けるようになったときに（まだ期間内なら）付ける
      // （公式ルール 15-15-5-2。相手のカードに付ける効果＝senderOwn なしのときだけ）
      if (myCard && !cmd.senderOwn && typeof window._isImmuneFrom === 'function' && window._isImmuneFrom(myCard, 'ai', cmd.sourceType)) {
        const senderSide0 = cmd.appliedFromSender || 'player';
        window._addDormantBuff(myCard, {
          type: cmd.buffType, value: cmd.value || 0, duration: cmd.duration || 'dur_this_turn', source: 'remote',
          _appliedSide: senderSide0 === 'player' ? 'ai' : 'player',
          _appliedDuringOwnTurn: cmd.appliedDuringOwnTurn !== undefined ? cmd.appliedDuringOwnTurn : true, _ticks: 0,
        }, 'ai', cmd.sourceType);
        addLog('🛡 「' + myCard.name + '」は相手の効果を受けない（効果を受けるようになったときに、まだ期間内なら付く）');
        renderAll();
        break;
      }
      if (myCard) {
        if (!myCard.buffs) myCard.buffs = [];
        // 送信側 _appliedSide を受信側目線に反転
        const senderSide = cmd.appliedFromSender || 'player';
        const myAppliedSide = senderSide === 'player' ? 'ai' : 'player';
        myCard.buffs.push({
          type: cmd.buffType,
          value: cmd.value || 0,
          duration: cmd.duration || 'dur_this_turn',
          source: 'remote',
          _srcType: cmd.sourceType || undefined,
          _appliedSide: myAppliedSide,
          _appliedDuringOwnTurn: cmd.appliedDuringOwnTurn !== undefined ? cmd.appliedDuringOwnTurn : true,
          _ticks: 0,
        });
        // dp_plus/dp_minus は recalcDp で実DP値を更新する（インライン実装）
        if (cmd.buffType === 'dp_plus' || cmd.buffType === 'dp_minus') {
          if (myCard.baseDp == null) myCard.baseDp = parseInt(myCard.dp) || 0;
          let mod = 0;
          myCard.buffs.forEach(b => {
            if (b.type === 'dp_plus') mod += (parseInt(b.value) || 0);
            if (b.type === 'dp_minus') mod -= (parseInt(b.value) || 0);
          });
          myCard.dpModifier = mod;
          myCard.dp = myCard.baseDp + mod;
          // DP0以下なら消滅マーク
          // DP0 の消滅は持ち主（こちら）が行う。タイミングは相手（効果を処理している側）が fx_ruleDestroyRequest で知らせる
          // 相手の効果がまだ処理中のことがあるので、相手からルールチェックの知らせ（fx_ruleDestroyRequest / attack_end）が
          // 来るまでは、こちらの他の処理の判定では消滅させない（_remoteDp0Hold）
          if (myCard.dp <= 0) { myCard._pendingDestroy = true; myCard._remoteDp0Hold = true; }
        }
        renderAll();
      }
      if (cmd.buffType === 'prevent_unsuspend') { addLog('🔒 相手の効果で「' + (cmd.targetName || '???') + '」はアクティブにならない'); break; }
      if (cmd.buffType === 'cant_rest') {
        if (myCard) { myCard.cantRest = true; renderAll(); }
        addLog('🔒 相手の効果で「' + (cmd.targetName || '???') + '」はレストできない');
        break;
      }
      const sign = cmd.buffType === 'dp_minus' ? '-' : '+';
      addLog('⚔ 「' + (cmd.targetName || '???') + '」に' + (cmd.buffType || 'バフ') + sign + (cmd.value || 0) + ' 付与');
      break;
    }
    case 'fx_remoteDeckOpenStart': {
      // 相手が「デッキオープン」効果を発動 → 観戦用オーバーレイを表示（操作不可・表向き）
      showRemoteDeckOpenOverlay(cmd);
      addLog('📖 相手が「' + (cmd.sourceCardName || 'カード') + '」の効果でデッキ ' + ((cmd.cards && cmd.cards.length) || 0) + '枚をオープン');
      break;
    }
    case 'fx_remoteDeckOpenAct': {
      // 観戦オーバーレイから対象カードを抜き、移動演出を再生
      handleRemoteDeckOpenAct(cmd);
      break;
    }
    case 'fx_remoteDeckOpenEnd': {
      // 観戦オーバーレイを閉じる
      hideRemoteDeckOpenOverlay();
      break;
    }
    case 'fx_shuffle': {
      // 相手のシャッフル演出を自分側でも再生（fxキューで順次再生）
      if (window._fxShuffle) {
        enqueueFx((done) => { try { window._fxShuffle(cmd.label || 'シャッフル', done); } catch (_) { done(); } });
      }
      break;
    }
    case 'fx_preventUnsuspendAll': {
      // 「次のアクティブフェイズで全デジモンがアクティブにならない」フラグの同期。
      // 送信側 side を受信側目線に反転（player↔ai）。clear:true なら解除。
      const _puSide = cmd.side === 'ai' ? 'player' : 'ai';
      if (!bs._skipUnsuspend) bs._skipUnsuspend = {};
      // 相手の効果（srcType つき）なら、誰の・どの種別の効果かも残す（アクティブフェイズで、その効果を受けないデジモンはアクティブになる）
      bs._skipUnsuspend[_puSide] = cmd.clear ? false : (cmd.srcType ? { src: _puSide === 'player' ? 'ai' : 'player', type: cmd.srcType } : true);
      renderAll();
      break;
    }
    case 'fx_securityPeek': {
      // 相手がセキュリティを非公開で確認中 → 「確認中」ポップアップを表示/消去
      if (cmd.state === 'start') {
        let ov = document.getElementById('_security-peek-popup');
        if (!ov) {
          ov = document.createElement('div');
          ov.id = '_security-peek-popup';
          ov.style.cssText = 'position:fixed;top:15%;left:50%;transform:translateX(-50%);z-index:55000;background:rgba(0,0,0,0.9);border:1px solid #00fbff;border-radius:10px;padding:10px 20px;color:#00fbff;font-size:13px;font-weight:bold;text-align:center;box-shadow:0 0 20px #00fbff44;pointer-events:none;animation:fadeIn 0.2s ease;';
          document.body.appendChild(ov);
        }
        ov.innerText = '🛡 相手がセキュリティを確認中...' + (cmd.sourceName ? '（' + cmd.sourceName + '）' : '');
      } else {
        const ov = document.getElementById('_security-peek-popup');
        if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
      }
      break;
    }
    case 'fx_securityReveal': {
      // 相手がセキュリティ確認で選んだカードを公開 → 一定時間カードを表示（fxキューで順次）
      enqueueFx((done) => {
        const ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:56000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;animation:fadeIn 0.2s ease;';
        const label = document.createElement('div');
        label.style.cssText = 'color:#00fbff;font-size:13px;font-weight:bold;text-shadow:0 0 8px #00fbff;';
        label.innerText = '🛡 相手がセキュリティから公開 → 手札へ';
        ov.appendChild(label);
        if (cmd.cardImg) {
          const img = document.createElement('img');
          img.src = cmd.cardImg;
          img.style.cssText = 'width:150px;border-radius:8px;border:2px solid #00fbff;box-shadow:0 0 20px #00fbff88;';
          ov.appendChild(img);
        }
        const nm = document.createElement('div');
        nm.style.cssText = 'color:#fff;font-size:13px;font-weight:bold;';
        nm.innerText = cmd.cardName || '';
        ov.appendChild(nm);
        document.body.appendChild(ov);
        setTimeout(() => { if (ov.parentNode) ov.parentNode.removeChild(ov); done(); }, 2000);
      });
      break;
    }
    case 'fx_recover': {
      // リカバリー同期 → セキュリティに実カードを追加し、
      // デッキ→セキュリティの移動演出（裏向き）を再生する。
      // recoverSide = 送信側でリカバリーした side。受信側ではその逆サイドに適用。
      // （送信側 player → 受信側 ai / 送信側 ai → 受信側 player）
      const recCards = Array.isArray(cmd.cards) ? cmd.cards : [];
      const recTargetSide = (cmd.recoverSide === 'ai') ? 'player' : 'ai';
      const recArea = bs[recTargetSide];
      const recLabel = recTargetSide === 'player' ? '自分の' : '相手の';
      enqueueFx((done) => {
        // 2枚以上は、裏向きのまま並べてまとめて置く
        if (recCards.length >= MOVE_BATCH_MIN && typeof window._showMoveBatch === 'function') {
          const cs = recCards.map((c) => ({ ...c, buffs: [], stack: [], suspended: false }));
          if (!cmd.animOnly) recArea.security.push(...cs);
          renderAll();
          window._showMoveBatch(cs, recLabel + 'デッキ', recLabel + 'セキュリティ', () => { renderAll(); done(); }, true);
          return;
        }
        let ri = 0;
        const playNextRecover = () => {
          if (ri >= recCards.length) { renderAll(); done(); return; }
          const c = { ...recCards[ri++], buffs: [], stack: [], suspended: false };
          // animOnly: 演出のみ（枚数は別途 security_init 等で同期済み）
          if (!cmd.animOnly) recArea.security.push(c);
          renderAll();
          if (window._fxCardMove) {
            try { window._fxCardMove(c, recLabel + 'デッキ', recLabel + 'セキュリティ', () => { renderAll(); playNextRecover(); }); }
            catch (_) { renderAll(); playNextRecover(); }
          } else { renderAll(); playNextRecover(); }
        };
        playNextRecover();
      });
      break;
    }
    case 'fx_secMove': {
      // 相手の画面の「セキュリティに置く／セキュリティからトラッシュへ」の専用演出（opp は受信側から見た持ち主が相手か）
      if (typeof window._fxSecurityMove === 'function') {
        const dummy = { name: cmd.cardName || '???', imgSrc: cmd.cardImg || '', cardNo: cmd.cardNo || '' };
        enqueueFx((done) => window._fxSecurityMove(dummy, cmd.mode, { opp: !!cmd.opp, bottom: !!cmd.bottom, faceUp: !!cmd.faceUp, fromZone: cmd.fromZone || '', secCount: cmd.secCount || 0 }, done));
      }
      break;
    }
    case 'fx_remoteCardMove': {
      // 相手側でのカード移動演出を自分側でも再生（受信側視点で from/to ラベルは反転表示しない）。
      // rawLabels: 送信側が受信側視点のラベルを指定済み（相手の効果でこちらのカードが動いた等）。
      // faceDown: 非公開情報（相手の手札から戻したカード等）は裏向きで表示。
      // 連続して届いても重ならないよう、演出キューで1枚ずつ再生する
      if (window._fxCardMove) {
        const dummy = { name: cmd.cardName || '???', imgSrc: cmd.cardImg || '', cardNo: cmd.cardNo || '', _remoteFx: true };
        const from = cmd.rawLabels ? (cmd.fromLabel || '') : '相手の' + (cmd.fromLabel || '');
        const to = cmd.rawLabels ? (cmd.toLabel || '') : '相手の' + (cmd.toLabel || '');
        enqueueFx((done) => {
          try { window._fxCardMove(dummy, from, to, done, cmd.faceUp ? false : (cmd.faceDown ? true : undefined), cmd.spots || undefined); } catch (_) { done(); }
        });
      }
      break;
    }
    case 'fx_targetSelectStart': {
      // 相手が対象選択を開始 → 「相手が対象選択中...」専用ポップアップを表示
      let ov = document.getElementById('_remote-target-select');
      if (!ov) {
        ov = document.createElement('div');
        ov.id = '_remote-target-select';
        ov.style.cssText = 'position:fixed;top:15%;left:50%;transform:translateX(-50%);z-index:55000;background:rgba(0,0,0,0.9);border:1px solid #ff00fb;border-radius:10px;padding:10px 20px;color:#ff00fb;font-size:13px;font-weight:bold;text-align:center;box-shadow:0 0 20px #ff00fb44;pointer-events:none;animation:fadeIn 0.2s ease;';
        document.body.appendChild(ov);
      }
      ov.innerText = '🎯 相手が対象を選択中...' + (cmd.label || '');
      break;
    }
    case 'fx_targetSelectEnd': {
      const ov = document.getElementById('_remote-target-select');
      if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
      break;
    }
    case 'michi_q': {
      // 相手の端末から: こちらの【道連れ】のデジモンがバトルで負けた。順番を選ぶか（_michiVsHookRemote）
      if (typeof window._onMichiQ === 'function') window._onMichiQ(cmd);
      break;
    }
    case 'michi_a': {
      // 相手の端末から: 相手の【道連れ】のデジモンの順番（'michizure' | 'destroy'）
      if (typeof window._onMichiA === 'function') window._onMichiA(cmd);
      break;
    }
    case 'fx_michiVs': {
      // 相手の端末で、バトルの決着のあと【道連れ】から発揮すると決まった: こちらもVS画面で道連れの演出（_michiVsHook）
      if (typeof window._fxVsMichizure === 'function') {
        const lc = cmd.loser || {}, vc = cmd.victim || {};
        const vr = cmd.victimRole === 'atk' ? 'atk' : 'def';
        window._fxVsMichizure({ name: lc.name || '', cardNo: lc.cardNo || '', imgSrc: lc.img || '' }, { name: vc.name || '', cardNo: vc.cardNo || '', imgSrc: vc.img || '' }, vr, () => {});
      }
      break;
    }
    case 'fx_michizure': {
      // VS画面の決着で【道連れ】を見せたなら重ねない（1回分）
      if (window._clashRecoilPending > 0 && window._clashRecoilAt && Date.now() - window._clashRecoilAt < 60000) { window._clashRecoilPending = 0; break; }
      // 他の効果の後に発揮した【道連れ】は、送り手と同じく盤面で演出する（VS画面で見せる道連れは fx_michiVs で届く）。
      // 以前はここでVS画面を出し直していて、道連れを持つ側だけVS画面が開き直していた（ピエモン BT2-080 台帳）
      // 盤面の場所が分かれば、盤面で巻き込まれるカードを引きずり込む演出（送り手から見た側を、こちらから見た側に読み替え済み）
      if (cmd.board && typeof window._fxBoardMichizure === 'function') {
        const vSide = cmd.board.victimSide === 'self' ? 'player' : 'ai';
        const vCard = { name: cmd.board.name || '', cardNo: cmd.board.cardNo || '', imgSrc: cmd.board.img || '' };
        if (window._fxBoardMichizure({ card: vCard, slot: { side: vSide, idx: cmd.board.idx } }, vSide === 'player' ? 'ai' : 'player', () => {})) break;
      }
      // 相手の道連れ発動 → 自分側でも演出を再生
      const movly = document.createElement('div');
      movly.style.cssText = 'position:fixed;inset:0;z-index:48000;display:flex;align-items:center;justify-content:center;pointer-events:none;background:rgba(0,0,0,0.55);';
      const mtxt = document.createElement('div');
      mtxt.style.cssText = 'font-size:clamp(1.6rem,7vw,3.2rem);font-weight:900;color:#ff5577;letter-spacing:6px;text-shadow:0 0 20px #ff5577,0 0 40px #aa0033,0 0 60px #aa0033;animation:phaseSlideIn 1.4s ease forwards;';
      mtxt.innerText = '💀 道連れ！';
      movly.appendChild(mtxt);
      const _kwRule = !!(window._appendKeywordRuleLine && window._appendKeywordRuleLine(movly, 'michizure'));
      document.body.appendChild(movly);
      setTimeout(() => { if (movly.parentNode) movly.parentNode.removeChild(movly); }, _kwRule ? 2600 : 1200);
      break;
    }
    case 'fx_penetrate': {
      // 相手の貫通発動 → 自分側でも演出を再生
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:48000;display:flex;align-items:center;justify-content:center;pointer-events:none;background:rgba(0,0,0,0.55);';
      const text = document.createElement('div');
      text.style.cssText = 'font-size:clamp(1.6rem,7vw,3.2rem);font-weight:900;color:#ff9900;letter-spacing:6px;text-shadow:0 0 20px #ff9900,0 0 40px #ff5500,0 0 60px #ff5500;animation:phaseSlideIn 1.4s ease forwards;';
      text.innerText = '🗡 貫通！';
      overlay.appendChild(text);
      const _kwRule = !!(window._appendKeywordRuleLine && window._appendKeywordRuleLine(overlay, 'penetrate'));
      document.body.appendChild(overlay);
      setTimeout(() => { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, _kwRule ? 2800 : 1400);
      addLog('🗡 相手の【貫通】効果でセキュリティチェック！');
      break;
    }
    case 'fx_remoteSelfEvoDiscard': {
      // 相手が自分の進化元を破棄したことを通知（state は state_sync で同期される）
      // 受信側目線では「相手のカード」なので bs.ai.battleArea を参照
      const targetName = cmd.targetName || '???';
      const discardedNames = Array.isArray(cmd.discardedNames) ? cmd.discardedNames : (cmd.discardedNames ? [cmd.discardedNames] : []);
      addLog('📤 相手「' + targetName + '」の進化元から「' + discardedNames.join(', ') + '」破棄');
      // カード移動演出のみ再生（演出のために必要なら image src を補う）
      let i = 0;
      function next() {
        if (i >= discardedNames.length) return;
        const name = discardedNames[i++];
        // 名前から DB を探して image を補強（無くても演出はOK）
        const card = { name };
        if (window.allCards) {
          const found = window.allCards.find(c => c['名前'] === name);
          if (found) {
            card.imgSrc = (typeof getCardImageUrl === 'function' ? getCardImageUrl(found) : '') || found['ImageURL'] || '';
            card.cardNo = found['カードNo'] || '';
          }
        }
        if (window._fxCardMove) {
          window._fxCardMove(card, '相手の「' + targetName + '」の進化元', '相手のトラッシュ', next, undefined, cmd.spots || undefined);
        } else { setTimeout(next, 500); }
      }
      if (discardedNames.length > 0 && !cmd.hitFx) next(); // hitFx: 演出は fx_effectHit で届く
      break;
    }
    case 'fx_remoteSuspend': {
      // 相手から rest/active コマンドを受信 → 対象カードの suspended を直接書き換え
      // state_sync は oppBattleArea を上書きしないため、この個別コマンドで同期する
      // senderOwn=true : 送信者が自分のカードを操作 → 受信側では相手(ai)側のカード
      // senderOwn なし : 送信者が相手のカードを操作 → 受信側では自分(player)側のカード
      const _suspZone = cmd.senderOwn ? 'ai' : 'player';
      // zone:'tamer' はテイマーエリアのカード（「デジモン/テイマー1体をレストできる」等）
      const _suspIsTamer = cmd.zone === 'tamer';
      const myCard = _suspIsTamer ? (bs[_suspZone].tamerArea || [])[cmd.targetIdx] : bs[_suspZone].battleArea[cmd.targetIdx];
      if (myCard) {
        myCard.suspended = !!cmd.suspended;
        // 保護フラグを立てて、相手からの古い state_sync で戻されないようにする
        if (!_suspIsTamer) markSuspendChanged(_suspZone, cmd.targetIdx, !!cmd.suspended);
        // テイマーは保護フラグが無いので、自分の状態を相手に送り直して反映を確定させる
        else if (_suspZone === 'player') sendStateSync();
        renderAll();
      }
      addLog((cmd.suspended ? '💤 ' : '🔄 ') + '「' + (cmd.targetName || '???') + '」が' + (cmd.suspended ? 'レスト' : 'アクティブ'));
      break;
    }
    case 'fx_cantAttackBlock': {
      // 相手から状態付与コマンドを受信 → 自分のカードに状態を付与
      let myCard = bs.player.battleArea[cmd.targetIdx];
      // 位置の名前が違う（両方の画面で場の並びがずれている）なら、同じ名前のカードを探す（1枚だけのとき）
      if (cmd.targetName && (!myCard || myCard.name !== cmd.targetName)) {
        const _same = (bs.player.battleArea || []).filter(c => c && c.name === cmd.targetName);
        if (_same.length === 1) myCard = _same[0];
      }
      // 調査用（P-203: 相手から付けられた「進化不可」等が、こちらのターンになると消えていた）
      console.log('[fx_cantAttackBlock recv]', cmd.action, cmd.duration, 'idx=' + cmd.targetIdx, 'want=' + cmd.targetName, 'have=' + (myCard && myCard.name));
      if (myCard) {
        if (cmd.action === 'cant_evolve') myCard.cantEvolve = true;
        if (cmd.action === 'cant_attack_block' || cmd.action === 'cant_attack') myCard.cantAttack = true;
        if (cmd.action === 'cant_attack_block' || cmd.action === 'cant_block') myCard.cantBlock = true;
        if (!myCard.buffs) myCard.buffs = [];
        // 送信者から見たappliedSideを受信側目線に反転（player→ai）
        const senderSide = cmd.appliedFromSender || 'player';
        const myAppliedSide = senderSide === 'player' ? 'ai' : 'player';
        myCard.buffs.push({
          type: cmd.action || 'cant_attack_block',
          value: 0,
          duration: cmd.duration || 'dur_this_turn',
          source: 'remote',
          _appliedSide: myAppliedSide,
          _appliedDuringOwnTurn: cmd.appliedDuringOwnTurn !== undefined ? cmd.appliedDuringOwnTurn : true,
          _ticks: 0,
        });
        renderAll();
      }
      // 状態付与演出
      const iconMap = { 'cant_attack_block': '⚔🛡✖', 'cant_attack': '⚔✖', 'cant_block': '🛡✖', 'cant_attack_digimon': '⚔✖', 'cant_attack_player': '⚔✖' };
      const labelMap = { 'cant_attack_block': 'アタック・ブロック不可', 'cant_attack': 'アタック不可', 'cant_block': 'ブロック不可', 'cant_attack_digimon': 'デジモンにアタック不可', 'cant_attack_player': 'プレイヤーにアタック不可' };
      const icon = iconMap[cmd.action] || '🔒';
      const label = (labelMap[cmd.action] || '行動制限') + '付与！';
      if (false && window._fxBuffStatus && myCard) { // 盤面の封印の演出（fx_boardHit）で見せるので、大きな表示は出さない
        window._fxBuffStatus(myCard, icon, label, '#9933ff', () => {});
      }
      addLog('🔒 「' + (cmd.targetName || '???') + '」' + (labelMap[cmd.action] || '行動制限') + '付与');
      break;
    }
    case 'fx_dedigivolve': {
      // 退化: 受信側でキャリアを破棄 + stack 先頭から N-1 枚破棄 + 残り stack 先頭を新キャリアに昇格
      // onSide: 'self' = 自分側 (bs.player) / 'opp' = 相手側 (bs.ai)。送信側の対象側と反転する。
      const tgtPlayer = cmd.onSide === 'opp' ? bs.ai : bs.player;
      const tgt = tgtPlayer.battleArea[cmd.targetIdx];
      const removeCount = cmd.removeCount || 1;
      if (!tgt) break;
      const removed = [];
      removed.push(tgt);
      for (let k = 1; k < removeCount; k++) {
        if (tgt.stack && tgt.stack.length > 0) removed.push(tgt.stack.shift());
      }
      let newCarrier = null;
      if (tgt.stack && tgt.stack.length > 0) {
        newCarrier = tgt.stack.shift();
        newCarrier.stack = (tgt.stack || []).slice();
        newCarrier.suspended = !!tgt.suspended;
        newCarrier.buffs = [];
        newCarrier._permEffects = {};
        newCarrier.summonedThisTurn = !!tgt.summonedThisTurn; // 同じ1体なので「登場したターン」は引き継ぐ
        newCarrier._usedEffects = [];
        newCarrier.baseDp = parseInt(newCarrier.dp) || 0;
        newCarrier.dp = newCarrier.baseDp;
        newCarrier.dpModifier = 0;
        // 効果で受けていた状態（DP+・付与効果等）は引き継ぐ（同じデジモンのまま）
        if (typeof window._carryDedigiState === 'function') window._carryDedigiState(tgt, newCarrier);
      }
      tgtPlayer.battleArea[cmd.targetIdx] = newCarrier;
      removed.forEach(r => tgtPlayer.trash.push(r));
      addLog('🔻 「' + tgt.name + '」を退化' + removeCount + (newCarrier ? ' (新形態: ' + newCarrier.name + ')' : ' (完全消滅)'));
      // 退化後の永続効果を再評価
      try {
        if (window._applyPermanentEffects) window._applyPermanentEffects();
      } catch(_) {}
      renderAll();
      // 受信側の bs.* を更新したので、相手画面にも新状態を伝えるため state_sync を送る。
      // また、5秒の cooldown 中にこちらの古い state_sync で相手の正しい状態が
      // 上書きされないよう markEvoModified で保護。
      // - cmd.onSide==='self' (退化対象は自分側=bs.player) → 相手側の view では 'ai'
      // - cmd.onSide==='opp'  (退化対象は相手側=bs.ai)    → こちら側の view では 'ai'
      try {
        if (cmd.onSide === 'self') {
          // bs.player を変更した → 相手の bs.ai 上書き防止用フラグ送信
          // ただし markEvoModified はローカル状態を守る fn なので、自身の bs.player を守るために
          // 'player' を引数に。ここでは player 側の上書きは state_sync の対象外なので
          // 自分側 bs.player は安全。
        } else if (cmd.onSide === 'opp') {
          // bs.ai を変更した → 自分のローカル bs.ai が古い state_sync で戻されないように保護
          if (window._markEvoModified) window._markEvoModified('ai', cmd.targetIdx);
        }
        // 反映後の state を相手機にも送信
        if (window._onlineSendStateSync) window._onlineSendStateSync();
      } catch(_) {}
      if (cmd.hitFx) break; // 退化の演出は fx_effectHit で届く
      // 1枚ずつ移動演出（2枚以上なら一覧の演出を1回出して、1枚ずつは省略する）
      if (cmd.batch != null ? cmd.batch : removed.length >= MOVE_BATCH_MIN) break; // 一覧の演出（fx_moveBatch）で表示する
      let dedi = 0;
      function dediShowAnim() {
        if (dedi >= removed.length) return;
        const card = removed[dedi++];
        if (window._fxCardMove) {
          window._fxCardMove(card, tgt.name + (card === tgt ? '' : 'の進化元'), 'トラッシュ', dediShowAnim);
        } else { setTimeout(dediShowAnim, 300); }
      }
      dediShowAnim();
      break;
    }
    // 相手（消滅処理をした側）から: こちらで保留した【進化時】を発揮して、終わったら知らせる
    case 'fx_flushDeferredEvo': {
      // こちらの画面の演出（相手から届いた演出を含む）を再生し終えてから完了を返す
      const doneFlush = () => _waitFxIdle(() => { sendMemoryUpdate(); sendStateSync(); sendCommand({ type: 'fx_flushDeferredEvoDone' }); });
      if (typeof window._flushDeferredEvoTriggers === 'function') window._flushDeferredEvoTriggers(doneFlush);
      else doneFlush();
      break;
    }
    case 'fx_flushDeferredEvoDone': {
      const cb = _pendingFlushDeferredEvoCallback;
      _pendingFlushDeferredEvoCallback = null;
      if (cb) cb();
      break;
    }
    case 'fx_pendingHud': {
      // 相手の発揮待ちの効果（次に発揮するカード・一覧）→ 画面右上に表示（effect-engine.js の発揮待ち表示）
      if (typeof window._setRemotePendingHud === 'function') window._setRemotePendingHud(cmd.items || []);
      break;
    }
    case 'fx_stackToDeck': {
      // 相手の効果で、こちらのデジモンに重ねられているカードを上から指定枚数ずつデッキへ戻された
      // （クロノモン：デストロイモード BT26-060）。相手が選んだ枚数・置く順番をそのまま再現する
      if (typeof window._applyStackToDeck === 'function' && Array.isArray(cmd.entries)) {
        const placed = window._applyStackToDeck(bs.player, cmd.entries, Array.isArray(cmd.order) ? cmd.order : [], !!cmd.top);
        addLog('🔄 相手の効果で、重ねられているカード' + placed.length + '枚がデッキの' + (cmd.top ? '上' : '下') + 'に戻った');
        try { if (window._applyPermanentEffects) window._applyPermanentEffects(); } catch (_) {}
        renderAll();
        sendStateSync();
      }
      break;
    }
    case 'fx_detach_stack': {
      // 重ねられているカードの一部だけを任意ゾーンへ移動（fx_dedigivolveの汎用版。
      // 破棄先固定でなくdestZone/destPositionで任意先に対応。例: BT26-033「離れない」コスト）
      const tgtPlayer = cmd.onSide === 'opp' ? bs.ai : bs.player;
      const tgt = tgtPlayer.battleArea[cmd.targetIdx];
      if (!tgt) break;
      const removeCount = cmd.removeCount || 1;
      const seq = [tgt].concat(tgt.stack || []);
      const take = Math.min(removeCount, seq.length);
      const removed = cmd.fromBottom ? seq.slice(seq.length - take) : seq.slice(0, take);
      const remainder = cmd.fromBottom ? seq.slice(0, seq.length - take) : seq.slice(take);
      const newCarrier = remainder.length > 0 ? remainder[0] : null;
      if (newCarrier) {
        const promoted = newCarrier !== tgt;
        newCarrier.stack = remainder.slice(1);
        if (promoted) {
          newCarrier.suspended = !!tgt.suspended;
          newCarrier.buffs = [];
          newCarrier._permEffects = {};
          newCarrier.summonedThisTurn = !!tgt.summonedThisTurn; // 同じ1体なので「登場したターン」は引き継ぐ
          newCarrier._usedEffects = [];
          newCarrier.baseDp = parseInt(newCarrier.dp) || 0;
          newCarrier.dp = newCarrier.baseDp;
          newCarrier.dpModifier = 0;
          if (typeof window._carryDedigiState === 'function') window._carryDedigiState(tgt, newCarrier);
        }
      }
      tgtPlayer.battleArea[cmd.targetIdx] = newCarrier;
      // destZone: 'security' / 'deck'（クロノモン：デストロイモード BT26-060「重ねられているカードをデッキの上に戻す」）/ それ以外はトラッシュ
      const destArr = cmd.destZone === 'security' ? tgtPlayer.security : cmd.destZone === 'deck' ? tgtPlayer.deck : tgtPlayer.trash;
      removed.forEach((c) => { if (cmd.destPosition === 'bottom') destArr.push(c); else destArr.unshift(c); });
      addLog('🛡 「' + tgt.name + '」に重ねられているカードを' + removed.length + '枚移動' + (newCarrier ? ' (新形態: ' + newCarrier.name + ')' : ' (完全に離れる)'));
      try { if (window._applyPermanentEffects) window._applyPermanentEffects(); } catch(_) {}
      renderAll();
      break;
    }
    case 'fx_evoDiscard': {
      // 進化元破棄：自分のカードのstackを実際に操作
      const discardedCards = [];
      if (cmd.targetIdx !== undefined && cmd.count) {
        // 位置のカードが名前と合わなければ、同じ名前のカード（1枚だけ）を探す（位置がずれていて破棄されず、こちらに進化元が残っていた）
        let myCard = bs.player.battleArea[cmd.targetIdx];
        if (cmd.targetName && (!myCard || myCard.name !== cmd.targetName)) {
          const hits = bs.player.battleArea.filter(c => c && c.name === cmd.targetName);
          if (hits.length === 1) myCard = hits[0];
        }
        console.log('[fx_evoDiscard] 相手の効果でこちらの進化元を破棄: 位置=' + cmd.targetIdx + ' 対象=' + (myCard ? myCard.name + '(進化元' + (myCard.stack || []).length + '枚)' : 'なし') + ' 名前=' + cmd.targetName + ' 枚数=' + cmd.count + ' 位置=' + JSON.stringify(cmd.stackIdxs) + ' No=' + JSON.stringify(cmd.cardNos));
        if (myCard && myCard.stack && myCard.stack.length > 0) {
          // 相手が選んだカード（破棄する前の位置 stackIdxs）を破棄する。位置のカードが違う（カードNoが合わない）ときは
          // 同じカードNoのカードを探す。位置の情報が無い（古い版の相手）ときだけ上か下から順に破棄する
          const idxs = Array.isArray(cmd.stackIdxs) ? cmd.stackIdxs : null;
          if (idxs) {
            const before = myCard.stack.slice();
            const nos = Array.isArray(cmd.cardNos) ? cmd.cardNos : [];
            const picked = [];
            idxs.forEach((si, k) => {
              const no = nos[k] || '';
              let c = before[si];
              if (!c || picked.includes(c) || (no && (c.cardNo || '') !== no)) c = before.find(x => x && !picked.includes(x) && (!no || (x.cardNo || '') === no)) || null;
              if (c) picked.push(c);
            });
            picked.forEach((c) => {
              const i = myCard.stack.indexOf(c);
              if (i !== -1) myCard.stack.splice(i, 1);
              bs.player.trash.push(c);
              discardedCards.push(c);
            });
          } else {
            for (let i = 0; i < cmd.count && myCard.stack.length > 0; i++) {
              const removed = cmd.fromTop ? myCard.stack.shift() : myCard.stack.pop();
              bs.player.trash.push(removed);
              discardedCards.push(removed);
            }
          }
          renderAll();
          // 進化元の枚数を相手の画面にも正しく伝える（≪氷装≫の進化元枚数の比較等で、相手の端末と枚数が食い違わないように）
          try { sendStateSync(); } catch (_) {}
        }
      }
      addLog('📤 「' + (cmd.targetName || '???') + '」の進化元から「' + (cmd.discardedNames || '???') + '」破棄！');
      if (cmd.hitFx) break; // 進化元を破棄する演出は fx_effectHit で届く
      // カード移動演出。2枚以上で、相手が一覧の演出（fx_moveBatch）を別に送ってくるとき（cmd.batch）は、ここでは出さない
      if (cmd.batch != null ? cmd.batch : Math.max(cmd.count || 0, discardedCards.length) >= MOVE_BATCH_MIN) break;
      if (discardedCards.length >= MOVE_BATCH_MIN && typeof window._showMoveBatch === 'function') {
        enqueueFx((done) => window._showMoveBatch(discardedCards, (cmd.targetName || '???') + 'の進化元', 'トラッシュ', done, false));
        break;
      }
      let di = 0;
      function showNextFx() {
        if (di >= discardedCards.length) return;
        const card = discardedCards[di++];
        if (window._fxCardMove) {
          window._fxCardMove(card, (cmd.targetName || '???') + 'の進化元', 'トラッシュ', showNextFx);
        } else { setTimeout(showNextFx, 500); }
      }
      if (discardedCards.length > 0) showNextFx();
      break;
    }
    case 'fx_battleResult': {
      if (m.showBattleResult) enqueueFx((done) => m.showBattleResult(cmd.text, cmd.color, cmd.sub, done));
      break;
    }
    case 'fx_destroy': {
      if (m.showDestroyEffect) enqueueFx((done) => m.showDestroyEffect({ name: cmd.cardName, imgSrc: cmd.cardImg, _remoteFx: true }, done));
      break;
    }
    // 相手のアタックでセキュリティデジモンのバトルが終わった →「LOSE」とトラッシュ/手札への移動演出（消滅ではない）
    case 'fx_secDigimonLeave': {
      if (typeof window._showSecurityDigimonLeave === 'function') {
        enqueueFx((done) => window._showSecurityDigimonLeave({ name: cmd.cardName, cardNo: cmd.cardNo, imgSrc: cmd.cardImg, _remoteFx: true }, cmd.lost, cmd.toHand, cmd.ownerSide, done, { remote: true }));
      }
      break;
    }
    // 相手がリンクした（手動 link / 効果 fx_linkEffect）→ リンク演出（盤面は state_sync で同期）
    case 'link':
    case 'fx_linkEffect': {
      if (typeof window._fxLinkEffect === 'function') {
        const _base = { name: cmd.baseName || '?', imgSrc: cmd.baseImg || '' };
        const _lnk = { name: cmd.linkName || cmd.cardName || '?', imgSrc: cmd.linkImg || cmd.cardImg || '' };
        addLog('🔗 相手が「' + _base.name + '」に「' + _lnk.name + '」をリンク');
        const _lcst = parseInt(cmd.linkCost, 10);
        const _rep = cmd.replacedName ? { name: cmd.replacedName, imgSrc: cmd.replacedImg || '' } : undefined;
        enqueueFx((done) => { try { window._fxLinkEffect(_base, _lnk, done, isNaN(_lcst) ? undefined : _lcst, _rep); } catch (_) { done(); } });
      }
      break;
    }
    // 相手の効果によるバトル（相手視点なので左右と勝敗を入れ替えて表示）
    case 'fx_effectBattle': {
      if (typeof window._fxEffectBattle === 'function') {
        const _a = { name: cmd.atkName || '?', imgSrc: cmd.atkImg || '' };
        const _d = { name: cmd.defName || '?', imgSrc: cmd.defImg || '' };
        const _res = cmd.result === 'win' ? 'lose' : cmd.result === 'lose' ? 'win' : 'draw';
        addLog('⚔ 相手の効果で「' + _a.name + '」(DP ' + cmd.atkDp + ') と「' + _d.name + '」(DP ' + cmd.defDp + ') がバトル');
        enqueueFx((done) => { try { window._fxEffectBattle(_d, _a, cmd.defDp, cmd.atkDp, _res, done); } catch (_) { done(); } });
      }
      break;
    }
    // 相手が3枚以上をまとめてリンク（ダンテモン等）→ 特別演出
    case 'fx_multiLink': {
      if (typeof window._fxMultiLinkEffect === 'function') {
        const _b = { name: cmd.baseName || '?', imgSrc: cmd.baseImg || '' };
        const _cs = (cmd.cards || []).map((c) => ({ name: c.name || '?', imgSrc: c.imgSrc || '' }));
        addLog('🔗 相手が「' + _b.name + '」に' + _cs.length + '枚をリンク');
        enqueueFx((done) => { try { window._fxMultiLinkEffect(_b, _cs, done); } catch (_) { done(); } });
      }
      break;
    }
    case 'fx_destroyBatch': {
      // 相手の効果で2体以上がまとめて消滅 → 一覧で1回だけ演出
      if (typeof window._showDestroyBatch === 'function') enqueueFx((done) => window._showDestroyBatch(cmd.cards || [], done, { remote: true }));
      break;
    }
    case 'fx_vsAtkUpdate': {
      // 相手のアタック中のデジモンがチェックの効果で進化した: VS画面のカードを進化後に差し替える（battle-combat.js _refreshVsAttacker）
      const _vc = { name: cmd.atkName, imgSrc: cmd.atkImg, cardNo: cmd.atkCardNo || '', dp: cmd.atkDp, baseDp: cmd.atkBaseDp != null ? cmd.atkBaseDp : cmd.atkDp };
      enqueueFx((done) => { try { window._refreshVsAttacker && window._refreshVsAttacker(_vc); } catch (_) {} done(); });
      break;
    }
    case 'fx_securityCheck': {
      // ブロック待ちオーバーレイがあれば先に消す（BLOCK!演出が見えるように）
      const blockWait = document.getElementById('_block-wait-overlay');
      if (blockWait && blockWait.parentNode) blockWait.parentNode.removeChild(blockWait);
      // baseDp を含めて再構築（受信側でも formatDpDisplay が「元値+バフ」を表示できるように）
      const secCard = { name: cmd.secName, imgSrc: cmd.secImg, cardNo: cmd.secCardNo || '', dp: cmd.secDp, baseDp: cmd.secBaseDp != null ? cmd.secBaseDp : cmd.secDp, type: cmd.secType };
      const atkCard = { name: cmd.atkName, imgSrc: cmd.atkImg, cardNo: cmd.atkCardNo || '', dp: cmd.atkDp, baseDp: cmd.atkBaseDp != null ? cmd.atkBaseDp : cmd.atkDp };
      // 進化元の枚数（≪氷装≫のVS画面用。同じカードが2枚あっても、送ってきた側の正しい枚数を出す）
      if (typeof cmd.secStack === 'number') secCard._stackCount = cmd.secStack;
      if (typeof cmd.atkStack === 'number') atkCard._stackCount = cmd.atkStack;
      if (m.showSecurityCheck) enqueueFx((done) => { window._vsRemoteOpen = true; m.showSecurityCheck(secCard, atkCard, () => { renderAll(); done(); }, cmd.customLabel || null, null, { revealOnly: !!cmd.revealOnly, clashOnly: !!cmd.clashOnly }); });
      break;
    }
    case 'fx_directAttack': {
      if (m.showDirectAttack) enqueueFx((done) => m.showDirectAttack({ name: cmd.atkName, imgSrc: cmd.atkImg }, cmd.side, done));
      break;
    }
    case 'fx_kwGrant': {
      // 相手の効果でキーワードが付与された演出（battle-render.js _showKeywordGrantBanner）
      if (typeof window._showKeywordGrantBanner === 'function') window._showKeywordGrantBanner({ name: cmd.cardName || '' }, cmd.keyword || '', true);
      break;
    }
    case 'fx_moveBatch': {
      // 相手の効果で2枚以上のカードがまとめて動いた（effect-engine.js の _moveBatchIntro）→ 一覧の演出を1回出す
      // こちらで「OK」を押したら相手に知らせる（相手は両者が押すまで待つ）
      const _ack = () => {
        if (cmd.batchId) sendCommand({ type: 'fx_moveBatchAck', batchId: cmd.batchId });
        // AI対戦: CPU の処理（_cpuLoopback で届いた一覧）は、こちらが「OK」を押すのを待っている
        if (cmd.batchId && _cpuBatchAckWaiters[cmd.batchId]) { const w = _cpuBatchAckWaiters[cmd.batchId]; delete _cpuBatchAckWaiters[cmd.batchId]; w(); }
      };
      if (typeof window._showMoveBatch === 'function') {
        enqueueFx((done) => window._showMoveBatch(cmd.cards || [], cmd.fromLabel || '', cmd.toLabel || '', () => { _ack(); done(); }, cmd.faceDown ? true : (cmd.faceAuto ? undefined : false), cmd.spots || undefined));
      } else _ack();
      break;
    }
    case 'fx_moveBatchAck': {
      const w = _moveBatchAckWaiters[cmd.batchId];
      if (w) { delete _moveBatchAckWaiters[cmd.batchId]; w(); } else _moveBatchAckEarly[cmd.batchId] = true;
      break;
    }
    case 'block_battle_done': {
      _blkSubjSides = [];
      if (typeof window._hudClearSubjectDestroy === 'function') window._hudClearSubjectDestroy();
      if (window._noteRemoteNtp) window._noteRemoteNtp(); // ブロックのバトルは相手の端末で解決した（そこで誘発した効果が発揮待ちになりうる）
      const cb = _pendingBlockBattleDoneCallback;
      _pendingBlockBattleDoneCallback = null;
      if (cb) cb(cmd); else _pendingBlockBattleDoneResponse = cmd;
      break;
    }
    case 'fx_artsEvolve': {
      // 相手のアーツ進化の演出（battle-combat.js showEvolveEffect の arts 版）
      if (m.showEvolveEffect) enqueueFx((done) => m.showEvolveEffect(0, cmd.baseName || '', { name: cmd.baseName || '', imgSrc: cmd.baseImg || '' }, { name: cmd.cardName || '', imgSrc: cmd.cardImg || '', level: '', dp: 0 }, done, { arts: true }));
      break;
    }
    case 'fx_option': {
      if (m.showOptionEffect) enqueueFx((done) => m.showOptionEffect({ name: cmd.cardName, imgSrc: cmd.cardImg, playCost: cmd.cost }, done));
      break;
    }
    case 'fx_sAttackPlus': {
      if (m.fxSAttackPlus) m.fxSAttackPlus(cmd.n, () => {});
      break;
    }
    case 'fx_secCheckLabel': {
      const old = document.getElementById('_sec-check-count-label');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      const el = document.createElement('div');
      el.id = '_sec-check-count-label';
      el.style.cssText = 'position:fixed;top:10%;left:50%;transform:translateX(-50%);z-index:60001;pointer-events:none;font-size:clamp(0.9rem,4vw,1.3rem);font-weight:700;color:#fff;background:rgba(0,0,0,0.7);padding:6px 18px;border-radius:8px;border:1px solid #aaa;text-align:center;animation:secCheckLabel 2.5s ease forwards;';
      el.innerText = cmd.text || '';
      document.body.appendChild(el);
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 2800);
      break;
    }
    case 'fx_effectAnnounce': {
      // 対戦の振り返り: 相手の効果の発動（名前からカードNoを探す）
      try {
        if (typeof window !== 'undefined' && window._replayEvent) {
          const _c = (window.allCards || []).find((x) => x['名前'] === cmd.cardName);
          window._replayEvent({ k: 'eff', w: 'A', n: _c ? _c['カードNo'] : '', nm: cmd.cardName || '', x: String(cmd.effectText || '').split('\n').map((t) => t.trim()).filter(Boolean)[0] || '' });
        }
      } catch (_) {}
      if (m.fxRemoteEffect) m.fxRemoteEffect(cmd.cardName, cmd.effectText || '', cmd.status);
      break;
    }
    case 'fx_effectClose': {
      if (m.fxRemoteEffectClose) m.fxRemoteEffectClose();
      // 相手が手札に加えたカードの表示（デッキオープン）は、相手の効果の処理が終わったら消す
      if (typeof window._remoteRevealCleanup === 'function') { try { window._remoteRevealCleanup(); } catch (_) {} }
      break;
    }
    case 'fx_effectResult': {
      const erOv = document.createElement('div');
      erOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:55500;display:flex;align-items:center;justify-content:center;cursor:pointer;animation:fadeIn 0.2s ease;';
      const erBx = document.createElement('div');
      erBx.style.cssText = 'text-align:center;max-width:85%;';
      if (cmd.cardImg) erBx.innerHTML += '<div style="margin-bottom:12px;"><img src="' + cmd.cardImg + '" style="width:100px;height:140px;object-fit:cover;border-radius:8px;border:2px solid #ff00fb;box-shadow:0 0 20px #ff00fb44;"></div>';
      const actionColors = { '登場！': '#ffaa00', '消滅！': '#ff4444', '手札に戻す！': '#00fbff', 'レスト！': '#ff9900', 'アクティブ！': '#00ff88', '進化！': '#aa66ff', 'リカバリー！': '#00ff88', 'DP強化！': '#00ff88', 'DP弱体化！': '#ff4444' };
      const labelColor = actionColors[cmd.actionLabel] || '#ff00fb';
      erBx.innerHTML += '<div style="color:#fff;font-size:14px;font-weight:bold;margin-bottom:8px;">「' + (cmd.cardName || '') + '」</div>';
      erBx.innerHTML += '<div style="color:' + labelColor + ';font-size:18px;font-weight:bold;text-shadow:0 0 15px ' + labelColor + ';letter-spacing:3px;">' + (cmd.actionLabel || '') + '</div>';
      erOv.appendChild(erBx);
      document.body.appendChild(erOv);
      let erDone = false;
      function erFinish() { if (erDone) return; erDone = true; if (erOv.parentNode) erOv.parentNode.removeChild(erOv); }
      setTimeout(() => { erOv.style.animation = 'fadeOut 0.3s ease forwards'; setTimeout(erFinish, 300); }, 2500);
      erOv.onclick = erFinish;
      break;
    }
    case 'fx_deckOpen': {
      if (!cmd.cards || cmd.cards.length === 0) break;
      const openOv = document.createElement('div');
      openOv.id = '_remote-deck-open';
      openOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:55000;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;pointer-events:none;';
      openOv.innerHTML = '<div style="font-size:1rem;font-weight:bold;color:#ffaa00;letter-spacing:2px;text-shadow:0 0 10px #ffaa00;">📖 相手: DECK OPEN</div>';
      const openRow = document.createElement('div');
      openRow.style.cssText = 'display:flex;gap:10px;justify-content:center;padding:12px 20px;background:rgba(0,15,25,0.9);border:1px solid #ffaa0044;border-radius:12px;';
      cmd.cards.forEach(c => {
        const wrap = document.createElement('div');
        wrap.dataset.cardname = c.name;
        wrap.style.cssText = 'text-align:center;transition:opacity 0.5s;';
        wrap.innerHTML = (c.imgSrc ? '<img src="' + c.imgSrc + '" style="width:55px;height:77px;object-fit:cover;border-radius:4px;border:1px solid #ffaa00;">' : '') + '<div style="color:#fff;font-size:9px;margin-top:2px;">' + c.name + '</div>';
        openRow.appendChild(wrap);
      });
      openOv.appendChild(openRow);
      document.body.appendChild(openOv);
      window._remoteDeckOpenOverlay = openOv;
      setTimeout(() => { if (openOv.parentNode) openOv.parentNode.removeChild(openOv); }, 30000);
      break;
    }
    case 'fx_cardPlace': {
      const toast = document.createElement('div');
      toast.innerText = '🎮 ' + (cmd.msg || (cmd.cardName + ' → ' + cmd.zone));
      toast.style.cssText = 'position:fixed;bottom:25%;left:50%;transform:translateX(-50%);z-index:95000;background:rgba(255,170,0,0.2);border:1px solid #ffaa00;color:#fff;font-size:14px;font-weight:bold;padding:12px 24px;border-radius:10px;text-align:center;pointer-events:none;';
      document.body.appendChild(toast);
      setTimeout(() => { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 2500);
      if (window._remoteDeckOpenOverlay) {
        const cards = window._remoteDeckOpenOverlay.querySelectorAll('[data-cardname]');
        for (const el of cards) {
          if (el.dataset.cardname === cmd.cardName && el.style.opacity !== '0.2') { el.style.opacity = '0.2'; break; }
        }
      }
      break;
    }
    case 'fx_deckOpenClose': {
      if (window._remoteDeckOpenOverlay && window._remoteDeckOpenOverlay.parentNode) {
        window._remoteDeckOpenOverlay.parentNode.removeChild(window._remoteDeckOpenOverlay);
        window._remoteDeckOpenOverlay = null;
      }
      break;
    }

    case 'effect_confirm': window._effectConfirmShownAt = 0; window.confirmEffect(cmd.yes); break;

    case 'fx_effectFailed': {
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;top:45%;left:0;z-index:60000;font-size:clamp(0.85rem,3.5vw,1.1rem);font-weight:700;color:#aaa;background:rgba(30,30,40,0.85);padding:10px 28px;border-radius:20px;border:1px solid #555;box-shadow:0 2px 12px rgba(0,0,0,0.4);white-space:nowrap;pointer-events:none;animation:effectFizzleSlide 3.5s cubic-bezier(0.25,1,0.5,1) forwards;';
      el.innerText = cmd.text || '💨 効果発動できませんでした';
      document.body.appendChild(el);
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 3500);
      break;
    }
  }
}

// ===== ブロック応答 =====

export function waitForBlockResponse(callback) {
  const waitOv = document.createElement('div');
  waitOv.id = '_block-wait-overlay';
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ff00fb;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ff00fb;">⏳ 相手のブロック確認中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);

  function onResponse(resp) {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    callback(resp);
  }
  if (_pendingBlockResponse !== null) {
    const resp = _pendingBlockResponse; _pendingBlockResponse = null; onResponse(resp);
  } else {
    _pendingBlockCallback = onResponse;
  }
  // 時間切れは設けない（相手が選んでいる途中で先へ進んでしまうため。ユーザー決定事項 2026-10-25）
}

// ===== セキュリティ効果待機（アタック側が防御側の処理完了を待つ） =====

export function waitForSecurityEffect(callback) {
  const waitOv = document.createElement('div');
  waitOv.id = '_sec-effect-wait-overlay';
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手がセキュリティ効果を処理中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);

  function onDone() {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    callback();
  }
  if (_pendingSecEffectResponse !== null) {
    _pendingSecEffectResponse = null; onDone();
  } else {
    _pendingSecEffectCallback = onDone;
  }
  // 時間切れは設けない（相手が選んでいる途中で先へ進んでしまうため。ユーザー決定事項 2026-10-25）
}

// ===== 反応系トリガー委譲待機（相手のカードの効果を相手機に委譲した側が完了を待つ） =====
// when_opp_rest等、相手が本当の持ち主のカードの効果は、相手機に委譲して相手自身に
// 本物のUI（OKボタン等）を操作してもらう。ブロック確認/セキュリティ効果と同じ設計。
export function waitForReactionDelegate(callback) {
  const waitOv = document.createElement('div');
  waitOv.id = '_reaction-delegate-wait-overlay';
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手が効果を確認中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);

  function onDone() {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    callback();
  }
  if (_pendingReactionDelegateResponse !== null) {
    _pendingReactionDelegateResponse = null; onDone();
  } else {
    _reactionDelegateWaiters.push(onDone);
  }
  // 時間切れは設けない（相手が選んでいる途中で先へ進んでしまうため。ユーザー決定事項 2026-10-25）
}

// ===== 手札破棄の依頼の完了待ち（fx_handDiscardRequest 送信側） =====
// 相手に手札を選んで破棄してもらう間、こちらの効果処理を止めて待つ。callback(result)
// result = { count: 破棄枚数, names: 破棄したカード名[] }。反応系トリガー委譲と同じ設計
export function waitForHandDiscardDelegate(callback, label) {
  const waitOv = document.createElement('div');
  waitOv.id = '_hand-discard-wait-overlay';
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ ' + (label || '相手が破棄する手札を選択中...') + '</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);

  function onDone(res) {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    callback(res || { count: 0, names: [] });
  }
  if (_pendingHandDiscardResponse !== null) {
    const res = _pendingHandDiscardResponse; _pendingHandDiscardResponse = null; onDone(res);
  } else {
    _pendingHandDiscardCallback = onDone;
  }
  // 時間切れは設けない（相手が選んでいる途中で先へ進んでしまうため。ユーザー決定事項 2026-10-25）
}

// ===== 相手（カードの本当の持ち主）機の消滅時チェーン完了待ち =====
// fx_ownDestroyReady送信後、相手側のon_destroy/when_own_destroyed等（メモリー+1等を
// 含む）が完全に解決するまで、こちら（消滅させた側）はアタック終了・ターン終了判定に
// 進まず待機する。これが無いと、相手側の消滅時効果が終わる前にこちらが先に進んでしまい、
// メモリーが相手側へ渡ったことによるターン終了判定を取りこぼしていた
// （バトル終了直後に本来ではないアクティブフェイズへ入ってしまう不具合）
// 「相手の消滅時チェーン完了（fx_ownDestroyDone）を後で待つ」と予告する。予告中に届いた完了通知は
// 待ち始めるまで失効させない（自分側の消滅時効果を先に処理してから待つ場合用）
let _ownDestroyDoneArmed = false;
function armOwnDestroyDone() { _ownDestroyDoneArmed = true; _pendingOwnDestroyDoneResponse = null; }
export function waitForOwnDestroyDone(callback) {
  _ownDestroyDoneArmed = false;
  if (_pendingOwnDestroyDoneResponse !== null) {
    _pendingOwnDestroyDoneResponse = null; callback();
    return;
  }
  const waitOv = document.createElement('div');
  waitOv.id = '_own-destroy-wait-overlay';
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ff4444;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ff4444;">⏳ 相手が消滅時効果を処理中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);

  function onDone() {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    callback();
  }
  _pendingOwnDestroyDoneCallback = onDone;
  // 30秒たっても返事が無ければ、相手の端末の処理が全て終わっているか（fx_idleCheck）を確かめてから進む。
  // 以前は30秒で打ち切っていたため、相手が消滅時効果（ピナモン BT26-005 → 登場したベックモンの【登場時】）で
  // 選んでいる途中にバトルの終了を送ってしまい、相手の画面でアタック終了の処理が割り込んでいた
  setTimeout(() => {
    if (_pendingOwnDestroyDoneCallback !== onDone) return;
    const _goOn = () => { if (_pendingOwnDestroyDoneCallback === onDone) { _pendingOwnDestroyDoneCallback = null; onDone(); } };
    if (typeof window._waitRemoteIdle === 'function') window._waitRemoteIdle(_goOn); else _goOn();
  }, 30000);
}

function checkOnlineBlock(cmd) {
  // アタック中のデジモンがもういなければ、ブロックの確認は出さない（アタックは成立しない。公式ルール 11-5-1-4）
  if (cmd.atkIdx != null && !bs.ai.battleArea[cmd.atkIdx]) {
    sendCommand({ type: 'block_response', blocked: false });
    return;
  }
  // ブロッカー判定: テキスト一致は「【ブロッカー】を得る」「【ブロッカー】を持つ間」等の
  // 言及にも誤マッチするため、構造的な情報（_permEffects / buffs / recipe.passive /
  // stack[].recipe.evo_source.passive）のみで判定する
  const passiveHasBlocker = (arr) =>
    // gate（「〜の間」条件）付きのpassiveは条件判定済みの _permEffects 側に任せ、ここでは数えない
    Array.isArray(arr) && arr.some(p => p && !p.gate && !p.gate_chain && (p.flag === 'blocker' || p === 'blocker'));
  const parseR = (rec) => {
    if (!rec) return null;
    try {
      if (typeof rec === 'string') return JSON.parse(rec.replace(/[\x00-\x1F\x7F]\s*/g, ''));
      return rec;
    } catch (_) { return null; }
  };
  const isBlocker = (c) => {
    if (!c) return false;
    if (c._permEffects && c._permEffects.blocker) return true;
    // 【衝突】で付けたブロッカー（source:'collision'）は数えない（強制ブロックは forced 側で全デジモンを候補にする）
    if (Array.isArray(c.buffs) && c.buffs.some(b => b && b.type === 'keyword_blocker' && b.source !== 'collision')) return true;
    const r = parseR(c.recipe);
    if (r && passiveHasBlocker(r.passive)) return true;
    if (Array.isArray(c.stack)) {
      for (const evo of c.stack) {
        const er = parseR(evo && evo.recipe);
        if (!er || !er.evo_source) continue;
        if (passiveHasBlocker(er.evo_source.passive)) return true;
      }
    }
    return false;
  };
  // 【衝突】: 相手のアタック中、こちらのデジモン全ては【ブロッカー】を得て、可能ならブロックしなければならない
  const forced = !!cmd.atkCollision;
  const blockerIndices = [];
  bs.player.battleArea.forEach((c, i) => {
    if (c && _canBlockNow(c) && (forced ? (!c.type || c.type === 'デジモン') : isBlocker(c))) {
      if (cmd.atkCantBeBlocked) return; // アタッカーがブロックされない
      if (cmd.atkCantBeBlockedByNoEvo && (!c.stack || c.stack.length === 0)) return; // 進化元なしブロッカーは不可
      blockerIndices.push(i);
    }
  });
  if (blockerIndices.length === 0) {
    sendCommand({ type: 'block_response', blocked: false });
    return;
  }
  // baseDp を含めて再構築（showBlockConfirm 内の formatDpDisplay が「元値+バフ」を表示できるように）
  const attacker = { name: cmd.atkName || '???', dp: cmd.atkDp || 0, baseDp: cmd.atkBaseDp != null ? cmd.atkBaseDp : (cmd.atkDp || 0), imgSrc: cmd.atkImg || '' };
  // アタック対象情報（受信側の表示用）
  let targetInfo = null;
  if (cmd.type === 'attack_security') targetInfo = { type: 'security' };
  else if (cmd.type === 'attack_digimon') targetInfo = { type: 'digimon', name: cmd.defName || '' };
  if (forced) {
    // 【衝突】のブロックは強制: 「ブロックしますか？」は出さず、ブロックするデジモンを選ぶだけ（1体なら自動）。
    // 選択をキャンセルしても必ずどれかでブロックする（選び直し）
    addLog('💥 相手の「' + (cmd.atkName || '???') + '」の【衝突】: ブロックしなければならない');
    bs._collisionBlockPending = true; // 描画時の「アタック中でなければ【衝突】のブロッカーを外す」で消さない
    // このアタック中はこちらのデジモン全てが【ブロッカー】を得るので、盤面にもブロッカーのバッジを出す
    // （ブロック解決の開始時に _clearCollisionBlockerBadges で外す）
    bs.player.battleArea.forEach((c) => {
      if (!c || (c.type && c.type !== 'デジモン')) return;
      if (!Array.isArray(c.buffs)) c.buffs = [];
      if (!c.buffs.some(b => b && b.source === 'collision')) c.buffs.push({ type: 'keyword_blocker', value: 0, duration: 'dur_until_battle_end', source: 'collision' });
    });
    renderAll();
    if (blockerIndices.length === 1 || !_modules.showBlockerSelection) { resolveOnlineBlock(blockerIndices[0], cmd); return; }
    const pick = () => _modules.showBlockerSelection(blockerIndices, attacker, (selectedIdx) => {
      if (selectedIdx !== null && blockerIndices.includes(selectedIdx)) resolveOnlineBlock(selectedIdx, cmd);
      else pick();
    });
    pick();
    return;
  }
  if (_modules.showBlockConfirm) {
    window._blockConfirmCands = blockerIndices;
    _modules.showBlockConfirm(bs.player.battleArea[blockerIndices[0]], attacker, (doBlock) => {
      if (!doBlock) { sendCommand({ type: 'block_response', blocked: false }); return; }
      if (blockerIndices.length === 1) {
        resolveOnlineBlock(blockerIndices[0], cmd);
      } else if (_modules.showBlockerSelection) {
        _modules.showBlockerSelection(blockerIndices, attacker, (selectedIdx) => {
          if (selectedIdx !== null) resolveOnlineBlock(selectedIdx, cmd);
          else sendCommand({ type: 'block_response', blocked: false });
        });
      } else {
        // ブロッカー選択UIがない場合、最初のブロッカーで自動ブロック
        resolveOnlineBlock(blockerIndices[0], cmd);
      }
    }, targetInfo);
  } else {
    // ブロック確認UIがない場合、ブロックなしとして応答
    sendCommand({ type: 'block_response', blocked: false });
  }
}

// 【衝突】の間だけ付けたブロッカーのバッジを外す
function _clearCollisionBlockerBadges() {
  bs.player.battleArea.forEach((c) => {
    if (c && Array.isArray(c.buffs)) c.buffs = c.buffs.filter(b => !(b && b.source === 'collision'));
  });
}

// バトルの消滅処理が終わった後、相手（攻撃側＝ターンプレイヤー）の端末に「離れるとき」で保留された【進化時】が
// あれば先に発揮してもらってから、こちら（非ターンプレイヤー）の消滅時効果に進む（公式ルール 15-4-3-5）
// 相手の端末の処理が終わった後も、こちらの画面ではまだ相手から届いた演出（カード移動等）を順番に再生中のことがある。
// 演出の途中で次の効果のポップアップが出ないよう、演出キューが空になるまで待つ（最大15秒）
// （ホーリーモードの「トラッシュ3枚をデッキの下に戻す」の移動演出中に、ユノモン：ヒステリックモードの【消滅時】が出ていた）
function _waitFxIdle(cb, maxMs) {
  const limit = Date.now() + (maxMs || 15000);
  const tick = () => {
    if ((!_fxRunning && _fxQueue.length === 0 && !(window._fxAnimActive > 0) && !(Date.now() < (window._fxBoardBusyUntil || 0))) || Date.now() > limit) { setTimeout(cb, 200); return; }
    setTimeout(tick, 100);
  };
  tick();
}
function _withOppDeferred(fn) {
  const go = () => _waitFxIdle(fn);
  if (typeof window._flushOppDeferredEvo === 'function') window._flushOppDeferredEvo(go);
  else go();
}

// 防御側: ブロックのバトル解決（消滅・離れるとき・消滅時効果まで）が全て終わったことを攻撃側に知らせる。
// 攻撃側はこれを受けてからアタック終了（ターン終了の判定）に進む
// 送る前に、こちら（防御側）で「離れるとき」により進化して保留していた【進化時】（巨神兵器 BT26-085 → デストロイモード
// BT26-060 等）を発揮する。消滅の処理が終わったここが発揮のタイミングで、攻撃側の【自分のターン終了時】（エグゼキュート等）
// より先に解決する
// オンラインのブロックのバトル（防御側＝こちらが解決）で消滅したデジモンへの「デジモンが消滅したとき」等
// （発動主体が自分/相手/お互いの消滅時。久遠寺マコト BT26-095）。以前はどちらの端末も発揮していなかった。
// こちらのカードはこちらで、相手のカードは相手の端末に委譲して発揮する（effect-engine.js _fireDestroyTriggersImpl）。
// 同時に消滅したなら1回だけ誘発する（公式ルール 4-26-5）
let _blkBattleCards = null;
function _fireBlockBattleSubjectReactions(cb) {
  const bc = _blkBattleCards; _blkBattleCards = null;
  if (!bc || typeof window._fireOnDestroySubjectReactions !== 'function') { cb(); return; }
  // 場にもういない（相手のカードは状態の同期で作り直されるので、同じカード番号・名前でも探す。進化して残った場合は進化元に入っている）
  const onField = (c, p) => (p.battleArea || []).some(x => x && (x === c || (x.cardNo === c.cardNo && x.name === c.name) || (Array.isArray(x.stack) && x.stack.includes(c))));
  const gone = (c, p) => !!c && !onField(c, p);
  // ターンプレイヤー（攻撃側＝ai）の側から
  const sides = [];
  if (gone(bc.atk, bs.ai)) sides.push('ai');
  if (gone(bc.blocker, bs.player)) sides.push('player');
  if (sides.length === 0) { cb(); return; }
  const grp = sides.length >= 2 && window._newDestroyGroup ? window._newDestroyGroup('battle') : null;
  const ctxBase = { bs, addLog, renderAll, updateMemGauge: _modules.updateMemGauge };
  let i = 0;
  const next = () => {
    if (i >= sides.length) { bs._lastDestroyCause = null; bs._lastDestroyedCard = null; sendMemoryUpdate(); sendStateSync(); cb(); return; }
    const s = sides[i++];
    // 消滅させた側のデジモン（バトルの相手）。「〇〇な自分のデジモンがバトルで消滅させたとき」の条件で使う（LM-012）
    const _causer = s === 'player' ? bc.atk : bc.blocker;
    bs._lastDestroyCause = { type: 'battle', causerSide: s === 'player' ? 'ai' : 'player', causerCard: _causer || null, grp };
    bs._lastDestroyedCard = (s === 'player' ? bc.blocker : bc.atk) || null; // 消滅したデジモン（発動の条件の判定用）
    // ターンプレイヤー（攻撃側＝ai）の側の反応を先に（消滅したのが攻撃側なら攻撃側→ブロック側、ブロック側なら攻撃側→ブロック側。12/6）
    if (typeof window._fireOnDestroySubjectReactionsSide === 'function') {
      const _other = s === 'player' ? 'ai' : 'player';
      const _order = s === 'ai' ? [s, _other] : [_other, s];
      try { window._fireOnDestroySubjectReactionsSide(s, _order[0], bs, ctxBase, () => { try { window._fireOnDestroySubjectReactionsSide(s, _order[1], bs, ctxBase, next); } catch (e) { console.error('[_fireBlockBattleSubjectReactions]', e); next(); } }); }
      catch (e) { console.error('[_fireBlockBattleSubjectReactions]', e); next(); }
      return;
    }
    try { window._fireOnDestroySubjectReactions(s, bs, ctxBase, next); } catch (e) { console.error('[_fireBlockBattleSubjectReactions]', e); next(); }
  };
  next();
}
function _sendBlockBattleDone(extra) {
  if (_blkBattleCards) { _fireBlockBattleSubjectReactions(() => _sendBlockBattleDone(extra)); return; }
  // バトルで【回避】してレストしたデジモンの「レストしたとき」
  if (Array.isArray(bs._battleRests) && bs._battleRests.length > 0 && typeof window._fireBattleRests === 'function') {
    window._suppressFxSend = false;
    window._fireBattleRests(() => _sendBlockBattleDone(extra));
    return;
  }
  const send = () => sendCommand(Object.assign({ type: 'block_battle_done' }, extra || {}));
  const hasDeferred = Array.isArray(bs._deferredEvoTriggers) && bs._deferredEvoTriggers.length > 0;
  if (!hasDeferred || typeof window._flushDeferredEvoTriggers !== 'function') { send(); return; }
  window._suppressFxSend = false;
  window._flushDeferredEvoTriggers(() => _waitFxIdle(() => { sendMemoryUpdate(); sendStateSync(); send(); }));
}
// ブロックできる状態か（ブロックはデジモンをレストさせて行うので、「レストできない」デジモンはブロックできない。
// 「ブロックできない」も含む。【衝突】で強制されてもブロックできない）
function _canBlockNow(c) {
  if (!c || c.suspended || c.cantBlock || c.cantRest) return false;
  if (Array.isArray(c.buffs) && c.buffs.some(b => b && (b.type === 'cant_rest' || b.type === 'cant_block' || b.type === 'cant_attack_block'))) return false;
  return true;
}
// 攻撃側の端末に、アタックしているデジモンのいまのDPを聞く。cb({ atkDp, atkGone } か null)
// 相手が何かを選ぶ処理ではなく端末が自動で返すので、届かないときは先へ進む（_waitDeckTrashed と同じ）
let _blockAtkNowWaiter = null;
function _askBlockAtkNow(cb) {
  let done = false;
  const fin = (r) => { if (done) return; done = true; clearTimeout(t); if (_blockAtkNowWaiter === fin) _blockAtkNowWaiter = null; cb(r); };
  const t = setTimeout(() => fin(null), 8000);
  _blockAtkNowWaiter = fin;
  sendCommand({ type: 'fx_blockAtkNowRequest' });
}
// 攻撃側の「ブロックされたとき」の効果が終わった合図（blocked_effect_done）。待ち始める前に届いたら取っておく
let _blockedDoneWaiter = null, _blockedDoneEarly = null;
function _onBlockedEffectDone(c) { if (_blockedDoneWaiter) _blockedDoneWaiter(c); else _blockedDoneEarly = c; }
function resolveOnlineBlock(blockerIdx, cmd) {
  _blockedDoneWaiter = null; _blockedDoneEarly = null;
  // ブロックのバトルの解決（ルールの処理）の間は、DP0 の消滅を保留する（相手のアタックの終了 attack_end で解除）
  bs._oppAttackInProgress = true;
  bs._collisionBlockPending = false;
  _clearCollisionBlockerBadges();
  let blocker = bs.player.battleArea[blockerIdx];
  let atk = bs.ai.battleArea[cmd.atkIdx];
  if (!blocker || !atk) { sendCommand({ type: 'block_response', blocked: false }); return; }
  // 攻撃側のDPは、攻撃側の端末が（アタック時効果の解決後に）送ってきた値を正とする。こちらの端末は相手のカードの
  // 永続効果を自分の見えている情報で計算し直すため、DP+（永続効果）が外れていることがある
  // （プルートモン DP13000+3000 が巨神兵器 DP14000 にブロックされて負けていた）
  if (cmd.atkDp != null && !isNaN(parseInt(cmd.atkDp, 10))) atk.dp = parseInt(cmd.atkDp, 10);

  // ≪貫通≫: 攻撃側カードが【貫通】を持つか（_permEffects / buffs / recipe.passive / 進化元passive）
  const atkHasPenetrate = (() => {
    if (atk._permEffects && atk._permEffects.penetrate) return true;
    if (Array.isArray(atk.buffs) && atk.buffs.some(b => b && b.type === 'keyword_penetrate')) return true;
    const pHas = (arr) => Array.isArray(arr) && arr.some(p => p && !p.gate && !p.gate_chain && (p.flag === 'penetrate' || p === 'penetrate'));
    const parseRec = (rec) => {
      if (!rec) return null;
      try { return typeof rec === 'string' ? JSON.parse(rec.replace(/[\x00-\x1F\x7F]\s*/g, '')) : rec; }
      catch (_) { return null; }
    };
    const r = parseRec(atk.recipe);
    if (r && pHas(r.passive)) return true;
    if (Array.isArray(atk.stack)) {
      for (const evo of atk.stack) {
        const er = parseRec(evo && evo.recipe);
        if (er && er.evo_source && pHas(er.evo_source.passive)) return true;
      }
    }
    return false;
  })();

  blocker.suspended = true;
  addLog('🛡 「' + blocker.name + '」でブロック！');
  renderAll();
  sendCommand({ type: 'waiting_close' });

  // ★ バトル中効果を適用してから勝敗判定（DP+1000等の進化元効果を反映）
  // 画面更新等で相手のカードのDPが計算し直されていても、攻撃側から届いたDPに戻してからバトル中の効果を適用する
  if (cmd.atkDp != null && !isNaN(parseInt(cmd.atkDp, 10))) atk.dp = parseInt(cmd.atkDp, 10);
  let battleBuffs = applyBattleBuffs(atk, blocker);

  // ★ ブロック決定を通知（攻撃側で「ブロックされた時」効果を先に処理してもらう）
  // バフ適用後のDPで勝敗判定
  // 勝敗に使う攻撃側DP（攻撃側の送った値＋バトル中の効果）を、ここで確定させておく（演出の間に永続効果の再計算が
  // 走っても、相手のカードのDPがこちらの見えている情報で計算し直されて変わらないように）
  let _atkDpFixed = atk.dp;
  addLog('⚔ ブロックのバトル: 「' + atk.name + '」DP' + _atkDpFixed + ' vs 「' + blocker.name + '」DP' + blocker.dp);
  const _blkDpAtBlock = blocker.dp;
  // ≪氷装≫: どちらかが持っていれば、DPではなく進化元の枚数で比べる（ヴァイクモン LM-040 が、オンラインでブロックされたとき
  // DP で比べられて負けていた。ブロックのバトルはブロックした側＝こちらの端末で判定する）
  const _iceCmp = () => {
    const ice = typeof window._hasIceArmor === 'function' && (window._hasIceArmor(atk) || window._hasIceArmor(blocker));
    if (!ice) return null;
    const a = (atk.stack || []).length, b = (blocker.stack || []).length;
    addLog('🧊 ≪氷装≫: 進化元枚数比較 「' + atk.name + '」' + a + '枚 / 「' + blocker.name + '」' + b + '枚');
    return { a, b };
  };
  const _ice0 = _iceCmp();
  const _cA = _ice0 ? _ice0.a : atk.dp, _cB = _ice0 ? _ice0.b : blocker.dp;
  let atkResult = 'survived';
  if (_cA <= _cB) atkResult = _cA === _cB ? 'both_destroyed' : 'destroyed';
  sendCommand({ type: 'block_response', blocked: true, blockerIdx, atkIdx: cmd.atkIdx, atkResult, blockerName: blocker.name, blockerImg: cardImg(blocker), blockerDp: blocker.dp });

  // 攻撃側の「ブロックされた時」効果完了を待ってからバトル解決
  // now: 攻撃側の端末から届いた、いまの状態 { atkGone, atkDp }（古い画面の相手なら null）
  function startBattleResolution(now) {
    // ブロックしてからバトルまでの間（「アタックの対象が変更されたとき」等の効果）にブロッカーが進化・退化していれば、
    // そのカードがそのままバトルする（同じデジモン）。以前は進化前のカードのDP・名前でバトルしていた
    // （ウルヴァモン → ベアキャットモン＆ペネトレイトブロウ BT26-057 にアーツ進化したのに、ウルヴァモンでバトルしていた。
    //  アルティオモン＆ドゥームバスター BT27-067 の【退化2】で退化したのに、退化前のDPで相打ちになった）
    const _curBlk = bs.player.battleArea[blockerIdx];
    const _curAtk = bs.ai.battleArea[cmd.atkIdx];
    const _sameDigi = (cur, old) => !!cur && (cur === old || typeof window._isSameDigimon !== 'function' || window._isSameDigimon(cur, old));
    removeBattleBuffs(battleBuffs);
    // どちらかがバトルエリアを離れていればバトルは起きない（公式ルール 11-5-1-4）
    if (!_sameDigi(_curBlk, blocker) || !_curAtk || (now && now.atkGone)) {
      addLog('⚔ 「' + (_sameDigi(_curBlk, blocker) ? atk.name : blocker.name) + '」がバトルエリアにいないので、バトルは発生しない');
      renderAll();
      sendStateSync();
      _sendBlockBattleDone();
      return;
    }
    if (_curBlk !== blocker) {
      const _down = !(Array.isArray(_curBlk.stack) && _curBlk.stack.indexOf(blocker) >= 0);
      addLog((_down ? '🔻' : '⬆') + ' ブロックした「' + blocker.name + '」が「' + _curBlk.name + '」に' + (_down ? '退化' : '進化') + '（そのままバトル）');
    }
    blocker = _curBlk;
    atk = _curAtk;
    // 比べるDP: こちらのカードは付いている効果から計算し直す。攻撃側は持ち主の端末のいまの値
    try { if (window._recalcDp) window._recalcDp(blocker); } catch (_) {}
    const _nowDp = now && now.atkDp != null ? parseInt(now.atkDp, 10) : parseInt(cmd.atkDp, 10);
    if (!isNaN(_nowDp)) atk.dp = _nowDp;
    battleBuffs = applyBattleBuffs(atk, blocker);
    if (atk.dp !== _atkDpFixed || _curBlk.dp !== _blkDpAtBlock) {
      addLog('⚔ 効果の後のDP: 「' + atk.name + '」DP' + atk.dp + ' vs 「' + blocker.name + '」DP' + blocker.dp);
    }
    _atkDpFixed = atk.dp;
    _blkBattleCards = { atk, blocker };
    const showSC = _modules.showSecurityCheck || ((a, b, cb) => cb());
    const showBR = _modules.showBattleResult || ((a, b, c, cb) => cb());
    const showDE = _modules.showDestroyEffect || ((a, cb) => cb());

    // 表示関数からの自動送信を抑制（手動送信のみP1に届ける）
    window._suppressFxSend = true;
    // 注: battleBuffsは既に resolveOnlineBlock 冒頭で applyBattleBuffs 済み

    // VS演出を相手にも送信（バフ適用後のDPで送る）
    // baseDpも送って受信側の formatDpDisplay で「元値+バフ」表示できるようにする
    const blockerBase = parseInt(blocker._origDp != null ? blocker._origDp : (blocker.baseDp != null ? blocker.baseDp : blocker.dp)) || 0;
    const atkBase = parseInt(atk._origDp != null ? atk._origDp : (atk.baseDp != null ? atk.baseDp : atk.dp)) || 0;
    sendCommand({ type: 'fx_securityCheck', secStack: (blocker.stack || []).length, atkStack: (atk.stack || []).length, secName: blocker.name, secImg: cardImg(blocker), secDp: blocker.dp, secBaseDp: blockerBase, secType: 'デジモン', atkName: atk.name, atkImg: cardImg(atk), atkDp: _atkDpFixed, atkBaseDp: atkBase, customLabel: 'BLOCK!' });

    // VS演出・勝敗とも確定させた攻撃側DPを使う（演出の間に状態同期等で相手のカードのDPが変わっても表示がずれないように）
    atk.dp = _atkDpFixed;
    showSC(blocker, atk, () => {
      // バトル中効果適用済みのDPで勝敗判定 → その後バフ除去
      const _iceN = _iceCmp();
      const _atkDp = _iceN ? _iceN.a : _atkDpFixed, _blkDp = _iceN ? _iceN.b : blocker.dp;
      removeBattleBuffs(battleBuffs);
      // 消滅する側の消滅回避（防壁/回避/【分離】/「バトルエリアを離れるとき」の置換効果）を確認してから
      // 結果を決める。相手のカード（atk）の確認は持ち主の端末に委譲される（巨神兵器 BT26-085 が【衝突】で
      // ブロックされて相打ちになったとき、「離れるとき」が発動しなかった）
      const _atkWouldDie = _atkDp <= _blkDp;
      const _blkWouldDie = _atkDp >= _blkDp;
      const tryAvoid = (would, card, side, cb) => {
        if (!would || typeof window._tryCancelBattleDestroy !== 'function') { cb(false); return; }
        window._suppressFxSend = false;
        try { window._tryCancelBattleDestroy(card, side, (c) => { window._suppressFxSend = true; cb(!!c); }); }
        catch (_) { window._suppressFxSend = true; cb(false); }
      };
      // ブロックしたこちらのデジモンの消滅が決まったら、相手の「離れるとき」等の確認を待っている間も、
      // その消滅時効果を発揮待ちとして表示しておく（ユノモン：ヒステリックモード BT26-083 の【消滅時】等）
      if (_blkWouldDie && typeof window._hudPreviewDestroy === 'function') window._hudPreviewDestroy(blocker, 'player');
      tryAvoid(_atkWouldDie, atk, 'ai', (atkAvoided) => {
      tryAvoid(_blkWouldDie, blocker, 'player', (blkAvoided) => {
      if (blkAvoided && typeof window._hudClearDestroyPreview === 'function') window._hudClearDestroyPreview(blocker);
      const atkDies = _atkWouldDie && !atkAvoided;
      const blkDies = _blkWouldDie && !blkAvoided;
      // この後に誘発する、こちらの「デジモンが消滅したとき」（久遠寺マコト BT26-095 等）を発揮待ちとして表示しておく
      if ((atkDies || blkDies) && typeof window._hudPreviewSubjectDestroy === 'function') {
        window._hudPreviewSubjectDestroy([atkDies ? 'ai' : null, blkDies ? 'player' : null]);
      }
      if (!atkDies && !blkDies) {
        renderAll();
        sendCommand({ type: 'fx_battleResult', text: '回避！', color: '#00fbff', sub: '消滅を回避' });
        showBR('回避！', '#00fbff', '消滅を回避', () => _withOppDeferred(() => { window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone(); }));
        return;
      }
      if (atkDies && blkDies) {
        bs.ai.battleArea[cmd.atkIdx] = null; bs.ai.trash.push(atk); if (atk.stack) atk.stack.forEach(s => bs.ai.trash.push(s)); if (atk.linkedCards) atk.linkedCards.forEach(s => bs.ai.trash.push(s));
        bs.player.battleArea[blockerIdx] = null; bs.player.trash.push(blocker); if (blocker.stack) blocker.stack.forEach(s => bs.player.trash.push(s)); if (blocker.linkedCards) blocker.linkedCards.forEach(s => bs.player.trash.push(s));
        sendCommand({ type: 'own_card_removed', slotIdx: blockerIdx, reason: 'destroy' });
        // 攻撃側 atk の消滅を相手(攻撃側オーナー)に通知 → 受信側で on_destroy 等を発火
        // 送信側 (防御側) で観測している atk のフルカード情報を含める。
        // 受信側 (オーナー機) のローカル状態が同期遅延でずれていても、
        // この cardData から on_destroy 用の stack/recipe を取得できる
        sendCommand({
          type: 'card_removed', zone: 'battle', slotIdx: cmd.atkIdx, reason: 'destroy',
          cardData: serializeCardForCmd(atk),
        });
        armOwnDestroyDone();
        renderAll();
        sendCommand({ type: 'fx_battleResult', text: '両者消滅', color: '#ff4444', sub: '両者消滅！' });
        // 両者の消滅演出を相手機にも明示送信
        sendCommand({ type: 'fx_destroy', cardName: blocker.name, cardImg: cardImg(blocker) });
        sendCommand({ type: 'fx_destroy', cardName: atk.name, cardImg: cardImg(atk) });
        // 消滅時効果を始めてよい合図は、演出のコマンドの後に送る（相手の画面で演出を見せてから効果に進む）
        sendCommand({ type: 'fx_ownDestroyReady' });
        showBR('両者消滅', '#ff4444', '両者消滅！', () => {
          showDE(blocker, () => { showDE(atk, () => {
            addLog('💥 両者消滅！');
            // 自分側 (blocker = bs.player) のみここで発火。
            // 相手側 (atk) の on_destroy はカード所有者 (相手機) で card_removed 受信時に発火される
            // ので、ここで 'ai' を発火すると「相手の効果」が自機側にもポップアップ表示されて
            // 「P1 と P2 で popup が逆」状態になるため発火しない。
            const fire = window._fireOnlineDestroyChain;
            const finishPlain = () => { window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone(); };
            // 両者消滅で同時に誘発した効果は、ターンプレイヤー（攻撃側）から発揮する（公式ルール 15-4-3-5）:
            // 攻撃側の【消滅時】（攻撃側の端末で発揮。fx_ownDestroyReady 済み）が解決するのを待ってから、
            // 「デジモンが消滅したとき」系 → ブロッカーの【消滅時】。以前は両方の端末で同時に始まり、ブロッカー側が先に進むことがあった
            const waitOwn = (cb) => (typeof window._waitForOwnDestroyDone === 'function' ? window._waitForOwnDestroyDone(cb) : cb());
            waitOwn(() => _fireBlockBattleSubjectReactions(() => {
              if (fire) _withOppDeferred(() => fire(['player'], { player: blocker }, finishPlain));
              else finishPlain();
            }));
          }); });
        });
      } else if (blkDies) {
        bs.player.battleArea[blockerIdx] = null; bs.player.trash.push(blocker); if (blocker.stack) blocker.stack.forEach(s => bs.player.trash.push(s)); if (blocker.linkedCards) blocker.linkedCards.forEach(s => bs.player.trash.push(s));
        sendCommand({ type: 'own_card_removed', slotIdx: blockerIdx, reason: 'destroy' });
        renderAll();
        // ≪道連れ≫: ブロッカーが「自分だけバトルで消滅」したとき相手(atk)も消滅
        // レシピの【道連れ】（デスモンACE LM-044 等）も見る。以前は計算済みの永続効果と付与だけを見ていたので、
        // レシピに【道連れ】を持つブロッカーが負けても【道連れ】が発揮されなかった
        const blockerHasMichizure = !!(
          (typeof window._hasMichizure === 'function' && window._hasMichizure(blocker))
          || (blocker._permEffects && blocker._permEffects.michizure)
          || (Array.isArray(blocker.buffs) && blocker.buffs.some(b => b && b.type === 'keyword_michizure'))
        );
        // 相手（攻撃側）のカードは状態の同期で作り直されることがあるので、同じカード番号・名前でも同じアタッカーとみなす
        const _atkSlotNow = bs.ai.battleArea[cmd.atkIdx];
        const _atkStillThere = !!_atkSlotNow && (_atkSlotNow === atk || (_atkSlotNow.cardNo === atk.cardNo && _atkSlotNow.name === atk.name));
        console.log('[resolveOnlineBlock] blocker lost', 'blocker=' + (blocker && blocker.name), 'michizure=' + blockerHasMichizure, 'atk=' + (atk && atk.name), 'atkStillThere=' + _atkStillThere);
        if (blockerHasMichizure && _atkStillThere) {
          // 【道連れ】はこちら（ブロッカー側＝非ターンプレイヤー）の効果。ターンプレイヤー（攻撃側）の同時誘発
          // （「バトルで相手のデジモンだけを消滅させたとき」ディルビットモン P-090 等。攻撃側の端末に委譲）を先に全て解決し、
          // 次にブロッカーの【消滅時】、最後に【道連れ】（公式ルール 15-4-3-5。【消滅時】→【道連れ】は非ターンプレイヤーが
          // 選べる順番の1つ）。以前は【道連れ】で先にアタッカーを消滅させていたので、P-090 の効果が発揮できなかった
          sendCommand({ type: 'fx_battleResult', text: 'Win!!', color: '#00ff88', sub: '「' + blocker.name + '」を撃破！' });
          sendCommand({ type: 'fx_destroy', cardName: blocker.name, cardImg: cardImg(blocker) });
          showBR('Lost...', '#ff4444', '「' + blocker.name + '」が撃破された', () => {
            showDE(blocker, () => {
              addLog('💥 「' + blocker.name + '」が撃破された');
              const fire = window._fireOnlineDestroyChain;
              const finishPlain = () => { window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone(); };
              // 3) 【道連れ】: アタッカーがまだ場にいれば消滅させる（状態の同期で作り直されていることがあるので同じカードでも探す）
              const doMichizure = (after) => {
                const cur = bs.ai.battleArea[cmd.atkIdx];
                const same = !!cur && (cur === atk || (cur.cardNo === atk.cardNo && cur.name === atk.name));
                if (!same) { after(); return; }
                addLog('💀 【道連れ】「' + blocker.name + '」が「' + cur.name + '」を巻き込んで消滅！');
                bs.ai.battleArea[cmd.atkIdx] = null;
                bs.ai.trash.push(cur);
                if (cur.stack) cur.stack.forEach(s => bs.ai.trash.push(s));
                if (cur.linkedCards) cur.linkedCards.forEach(s => bs.ai.trash.push(s));
                // 相手機（atk の持ち主）に消滅を通知 → 持ち主の端末で【消滅時】等を発火
                sendCommand({ type: 'card_removed', zone: 'battle', slotIdx: cmd.atkIdx, reason: 'destroy', cardData: serializeCardForCmd(cur) });
                armOwnDestroyDone();
                renderAll();
                // 巻き込まれた atk を盤面で引きずり込む「道連れ」演出（自他両画面。_playMichizureFx が相手の画面にも送る）
                const _afterFx = () => {
                  sendCommand({ type: 'fx_ownDestroyReady' });
                  addLog('💥 「' + cur.name + '」が【道連れ】で消滅');
                  // アタッカーの消滅への「デジモンが消滅したとき」等は block_battle_done を送る前に発揮する
                  _blkBattleCards = { atk: cur, blocker: null };
                  if (typeof window._waitForOwnDestroyDone === 'function') window._waitForOwnDestroyDone(after);
                  else after();
                };
                if (typeof window._playMichizureFx === 'function') window._playMichizureFx(cur, { side: 'ai', idx: cmd.atkIdx }, 'player', _afterFx, blocker, 'atk');
                else {
                  sendCommand({ type: 'fx_michizure' });
                  sendCommand({ type: 'fx_destroy', cardName: cur.name, cardImg: cardImg(cur) });
                  const showMichi = window._showMichizureAnnounce || ((cb) => cb && cb());
                  showMichi(() => showDE(cur, _afterFx));
                }
              };
              const fireBlockerOwn = (after) => {
                if (fire) _withOppDeferred(() => fire(['player'], { player: blocker }, after));
                else after();
              };
              // 1) ターンプレイヤー（攻撃側）の「消滅したとき」系 → 2) ブロッカーの【消滅時】と【道連れ】
              // （両方あるときは、どちらから発揮するかをブロッカーの持ち主＝こちらが選ぶ。公式ルール 15-4-3-4）
              _fireBlockBattleSubjectReactions(() => {
                const ask = window._askMichizureOrder || ((c, cb) => cb('destroy'));
                ask(blocker, (order) => {
                  if (order === 'michizure') doMichizure(() => fireBlockerOwn(finishPlain));
                  else fireBlockerOwn(() => doMichizure(finishPlain));
                });
              });
            });
          });
          return;
        }
        sendCommand({ type: 'fx_battleResult', text: 'Win!!', color: '#00ff88', sub: '「' + blocker.name + '」を撃破！' });
        sendCommand({ type: 'fx_destroy', cardName: blocker.name, cardImg: cardImg(blocker) });
        showBR('Lost...', '#ff4444', '「' + blocker.name + '」が撃破された', () => {
          showDE(blocker, () => {
            addLog('💥 「' + blocker.name + '」が撃破された');
            const fire = window._fireOnlineDestroyChain;
            const finish = () => {
              window._suppressFxSend = false;
              sendStateSync();
              // ≪貫通≫: ブロッカーを撃破し atk が貫通を持つなら攻撃側に追加セキュリティチェックを要求
              // （その場合のアタック終了は、攻撃側のセキュリティチェックの終わりで行う）
              // こちらのセキュリティが0枚なら、チェックするカードが無いので何もせずアタック終了へ（≪貫通≫はプレイヤーへのアタックではないので、
              // 勝利にはならない。公式ルール 1-2-3-1・16-7-1。以前はここで頼んでしまい、ダイレクトアタックで勝ちになっていた）
              const penCheck = atkHasPenetrate && (bs.player.security || []).length > 0;
              if (atkHasPenetrate && !penCheck) addLog('🗡 【貫通】: セキュリティが0枚なので、チェックするカードが無い');
              _sendBlockBattleDone(penCheck ? { penetrate: true } : null);
              if (penCheck) sendCommand({ type: 'penetrate_security_check', atkIdx: cmd.atkIdx });
            };
            // ターンプレイヤー（攻撃側）の「バトルで相手のデジモンを消滅させたとき」等（攻撃側の端末に委譲）を先に、
            // そのあとブロッカーの【消滅時】（公式ルール 15-4-3-5。以前はブロッカーの【消滅時】が先だった）
            _fireBlockBattleSubjectReactions(() => {
              if (fire) _withOppDeferred(() => fire(['player'], { player: blocker }, finish));
              else finish();
            });
          });
        });
      } else {
        bs.ai.battleArea[cmd.atkIdx] = null; bs.ai.trash.push(atk); if (atk.stack) atk.stack.forEach(s => bs.ai.trash.push(s)); if (atk.linkedCards) atk.linkedCards.forEach(s => bs.ai.trash.push(s));
        // 攻撃側 atk の消滅を相手(攻撃側オーナー)に通知
        // 送信側 (防御側) で観測している atk のフルカード情報を含める。
        // 受信側 (オーナー機) のローカル状態が同期遅延でずれていても、
        // この cardData から on_destroy 用の stack/recipe を取得できる
        sendCommand({
          type: 'card_removed', zone: 'battle', slotIdx: cmd.atkIdx, reason: 'destroy',
          cardData: serializeCardForCmd(atk),
        });
        armOwnDestroyDone();
        sendCommand({ type: 'fx_ownDestroyReady' });
        renderAll();
        // ≪道連れ≫: 攻撃側 atk が「自分だけバトルで消滅」したとき blocker も消滅
        const atkHasMichizure = !!(
          (typeof window._hasMichizure === 'function' && window._hasMichizure(atk))
          || (atk._permEffects && atk._permEffects.michizure)
          || (Array.isArray(atk.buffs) && atk.buffs.some(b => b && b.type === 'keyword_michizure'))
        );
        if (atkHasMichizure && bs.player.battleArea[blockerIdx] === blocker) {
          addLog('💀 【道連れ】「' + atk.name + '」が「' + blocker.name + '」を巻き込んで消滅！');
          bs.player.battleArea[blockerIdx] = null;
          bs.player.trash.push(blocker);
          if (blocker.stack) blocker.stack.forEach(s => bs.player.trash.push(s));
          if (blocker.linkedCards) blocker.linkedCards.forEach(s => bs.player.trash.push(s));
          sendCommand({ type: 'own_card_removed', slotIdx: blockerIdx, reason: 'destroy' });
          renderAll();
          sendCommand({ type: 'fx_battleResult', text: '両者消滅', color: '#ff4444', sub: '道連れで両者消滅！' });
          showBR('両者消滅', '#ff4444', '道連れで両者消滅！', () => {
            showDE(atk, () => {
              // 巻き込まれた blocker を盤面で引きずり込む「道連れ」演出（自他両画面）
              const _mzFx = (cb) => {
                if (typeof window._playMichizureFx === 'function') { window._playMichizureFx(blocker, { side: 'player', idx: blockerIdx }, 'ai', cb, atk, 'def'); return; }
                sendCommand({ type: 'fx_michizure' });
                const showMichi = window._showMichizureAnnounce || ((c) => c && c());
                showMichi(() => showDE(blocker, cb));
              };
              _mzFx(() => {
                {
                  addLog('💥 両者消滅（道連れ）！');
                  // blocker (player) のみ発火。atk の on_destroy はオーナー機側で発火される。
                  const fire = window._fireOnlineDestroyChain;
                  const finishAfterOwn = () => {
                    if (typeof window._waitForOwnDestroyDone === 'function') {
                      window._waitForOwnDestroyDone(() => { window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone(); });
                    } else {
                      window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone();
                    }
                  };
                  if (fire) _withOppDeferred(() => fire(['player'], { player: blocker }, finishAfterOwn));
                  else finishAfterOwn();
                }
              });
            });
          });
          return;
        }
        sendCommand({ type: 'fx_battleResult', text: 'Lost...', color: '#ff4444', sub: '「' + atk.name + '」が撃破された' });
        // _suppressFxSend のせいで showDE(atk) 内の自動 fx_destroy 送信が抑止されるため、
        // 攻撃側カードの消滅演出を相手機にも明示的に送る
        sendCommand({ type: 'fx_destroy', cardName: atk.name, cardImg: cardImg(atk) });
        showBR('Win!!', '#00ff88', '「' + atk.name + '」を撃破！', () => {
          showDE(atk, () => {
            addLog('💥 「' + atk.name + '」を撃破！');
            // atk の on_destroy はカード所有者 (相手機) で card_removed 受信時に発火される。
            // fx_ownDestroyReady送信済みなので、相手側の消滅時チェーンが完全に解決する
            // (fx_ownDestroyDone受信)まで待ってから次へ進む
            const finishAfterOwn = () => { window._suppressFxSend = false; sendStateSync(); _sendBlockBattleDone(); };
            if (typeof window._waitForOwnDestroyDone === 'function') window._waitForOwnDestroyDone(finishAfterOwn);
            else finishAfterOwn();
          });
        });
      }
      }); });
    }, 'BLOCK!');
  }

  // 攻撃側の「ブロックされた時」効果完了シグナルを待つ（最大10秒）
  let battleStarted = false;
  let _atkNow = null;
  let unsubBlockedDone = null;
  // when_own_block (八神太一(黒)等) を VS 画面前に発火するためのラッパ
  const goResolution = () => {
    if (battleStarted) return;
    battleStarted = true;
    if (unsubBlockedDone) unsubBlockedDone();
    // VS 画面表示前に「自分のブロッカーがブロックしたとき」効果を完了まで処理
    let fired = false;
    // こちらの効果（ブロックしたとき・対象が変更されたとき）が何かしたなら、攻撃側のいまのDPを聞き直す（相手のカードのDPは持ち主の
    // 端末が正）。何もしていなければ、届いた値をそのまま使う
    const _sentBefore = _sentCmdCount;
    const startFn = () => {
      if (fired) return;
      fired = true;
      if (!_atkNow || _sentCmdCount === _sentBefore) { startBattleResolution(_atkNow); return; }
      _askBlockAtkNow((r) => startBattleResolution(r || _atkNow));
    };
    try {
      if (window._fireWhenOwnBlock) {
        const ctxBase = { bs, addLog, renderAll, updateMemGauge: _modules.updateMemGauge };
        // ブロックはアタックの対象をブロッカーに変更するルール（公式ルール 12-1-1）なので、続けてこちらの
        // 「アタックの対象が変更されたとき」も発揮する（ウルヴァモン BT26-053 がブロックしても発揮しなかった）
        window._fireWhenOwnBlock('player', bs, ctxBase, () => {
          if (typeof window._fireWhenTargetChangedLocal === 'function') window._fireWhenTargetChangedLocal('ai', startFn);
          else startFn();
        });
        return;
      }
    } catch(_) {}
    startFn();
  };
  // このブロックの分の合図だけを待つ（以前はルームの全コマンドから探していて、2回目以降のブロックでは前のブロックの合図を拾い、
  // 攻撃側の「ブロックされたとき」の効果が終わる前にバトルが始まることがあった）
  const onDone = (found) => {
    if (battleStarted) return;
    // 攻撃側の「ブロックされたとき」等の効果が終わった時点のDP（この値が無い古い画面の相手なら null）
    _atkNow = found.atkDp != null || found.atkGone ? { atkDp: found.atkDp, atkGone: !!found.atkGone } : null;
    goResolution();
  };
  unsubBlockedDone = () => { if (_blockedDoneWaiter === onDone) _blockedDoneWaiter = null; };
  _blockedDoneWaiter = onDone;
  if (_blockedDoneEarly) { const _e = _blockedDoneEarly; _blockedDoneEarly = null; onDone(_e); }
  // 時間切れは設けない（相手が「ブロックされたとき」の効果を選んでいる途中でバトルが始まってしまうため。2026-10-25）
}

// ===== クリーンアップ =====

export function cleanupOnline() {
  // 同じルームIDで別の対戦が始まっていたら、そのルームは消さない
  const _roomReused = !!(window._onlineResume && window._onlineResume.roomReused && window._onlineResume.roomReused());
  // 対戦を終える（勝敗・退出）: 再接続の見張りと端末の保存をやめる
  try { if (window._onlineResume) window._onlineResume.onBattleEnded(); } catch (_) {}
  bs._battleAborted = true;
  // オーバーレイ全消し
  ['your-turn-overlay', 'phase-announce-overlay', 'skip-announce-overlay', 'security-check-overlay', 'battle-result-overlay', 'draw-overlay', 'effect-confirm-overlay', 'b-card-detail', 'card-action-menu', 'evolve-overlay', 'hatch-overlay', 'option-overlay', 'destroy-overlay', 'trash-modal'].forEach(id => {
    const el = document.getElementById(id); if (el) el.style.display = 'none';
  });
  // 動的オーバーレイ削除
  document.querySelectorAll('body > div[style*="position:fixed"]').forEach(el => {
    if (!el.classList.contains('screen')) {
      if (el.parentNode) el.parentNode.removeChild(el);
    }
  });
  // Firebaseリスナー解除
  if (_onlineCmdListener) { _onlineCmdListener(); _onlineCmdListener = null; }
  // ルームデータ削除
  if (_onlineMode && _onlineRoomId) {
    if (!_roomReused) { try { remove(ref(rtdb, `rooms/${_onlineRoomId}`)); } catch (e) {} }
    _onlineRoomId = null;
  }
  _onlineMode = false;
}

// ===== window公開（effect-engine等から参照用） =====

window._isOnlineMode = () => _onlineMode;
// AI対戦: CPU のオープン表示（セキュリティ・手札のオープン。effect-engine.js _cpuOpenView）
window._cpuDeckOpenView = { start: (cmd) => showRemoteDeckOpenOverlay(cmd), act: (cmd) => handleRemoteDeckOpenAct(cmd), end: () => hideRemoteDeckOpenOverlay() };
// AI対戦: CPU の効果を、オンラインの相手と同じ処理（プレイヤーの処理を CPU が選んで進める）で動かし、その処理が相手に送る
// 表示の知らせを、オンラインで相手から受け取ったときと同じ受け取り処理（onRemoteCommand）に渡す。
// 盤面を書き換える知らせは CPU の処理がすでに盤面を変えているので渡さない（表示だけの知らせに限る）
const _CPU_LOOPBACK_TYPES = new Set(['fx_remoteDeckOpenStart', 'fx_remoteDeckOpenAct', 'fx_remoteDeckOpenEnd', 'fx_moveBatch',
  // 効果の発動の表示（「⚡ 相手: 〇〇」）・確認中/発動中・発動しなかった・閉じる、対象を選択中の表示
  'fx_effectAnnounce', 'fx_confirmShow', 'fx_confirmClose', 'fx_effectDeclined', 'fx_effectClose', 'fx_targetSelectStart', 'fx_targetSelectEnd',
  // 効果の結果の表示（カードの絵と「消滅！」「DP弱体化！」等。2.5秒で消える）
  'fx_effectResult']);
const _cpuBatchAckWaiters = {};
window._cpuLoopback = (cmd) => {
  if (!cmd || !_CPU_LOOPBACK_TYPES.has(cmd.type) || _onlineMode) return false;
  try { onRemoteCommand(Object.assign({ from: 'cpu', seq: 0, time: Date.now() }, cmd)); } catch (e) { console.error('[cpuLoopback]', cmd.type, e); }
  return true;
};
// AI対戦: 画面の演出が全て終わるまで待ってから cb（CPU の次の行動・次の効果が演出に重ならないように）。
// 待つもの: 演出の列（カードの移動等）・デッキオープンの観戦表示・「相手が手札に加えたカード」の大きな表示・盤面の動き。
// 演出が終わってから少し（400ms）空けて進む。念のため最大20秒
window._cpuFxIdle = (cb) => {
  const t0 = Date.now();
  let idleSince = null;
  const busy = () => _fxRunning || _fxQueue.length > 0 || (window._fxAnimActive > 0) || (Date.now() < (window._fxBoardBusyUntil || 0))
    || !!_remoteDeckOpenState || !!window._cpuRevealOpen;
  const tick = () => {
    if (Date.now() - t0 > 20000) { cb && cb(); return; }
    if (busy()) { idleSince = null; setTimeout(tick, 150); return; }
    if (idleSince === null) idleSince = Date.now();
    if (Date.now() - idleSince < 400) { setTimeout(tick, 100); return; }
    cb && cb();
  };
  tick();
};
// CPU の「まとめて移動」の一覧: こちらが「OK」を押したら cb（オンラインで相手の OK を待つのと同じ）
window._cpuWaitBatchAck = (batchId, cb) => { _cpuBatchAckWaiters[batchId] = cb; };
window._onlineSendCommand = (cmd) => sendCommand(cmd);
window._onlineSendStateSync = () => sendStateSync();
window._sendMemoryUpdate = () => sendMemoryUpdate();
window._waitForBlockResponse = (cb) => waitForBlockResponse(cb);
window._waitForSecurityEffect = (cb) => waitForSecurityEffect(cb);
window._waitForReactionDelegate = (cb) => waitForReactionDelegate(cb);
// まとめて動くカードの一覧（fx_moveBatch）で、相手が「OK」を押すのを待つ。待っている間は待機表示を出す
const _moveBatchAckWaiters = {};
const _moveBatchAckEarly = {};
window._waitMoveBatchAck = (batchId, cb) => {
  if (_moveBatchAckEarly[batchId]) { delete _moveBatchAckEarly[batchId]; cb(); return; }
  const waitOv = document.createElement('div');
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:66500;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手の確認待ち...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);
  _moveBatchAckWaiters[batchId] = () => { if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv); cb(); };
};
// 相手の端末に破棄してもらったカード（fx_deckTrashRequest の返事）を待つ。cb(cards)
// 相手が何かを選ぶ処理ではなく端末が自動で返すので、届かないとき（相手の画面が古い版のまま等）は、見せるのを省いて先へ進む
const _deckTrashedWaiters = {};
window._waitDeckTrashed = (reqId, cb) => {
  const t = setTimeout(() => fin([]), 8000);
  const fin = (cards) => { if (!_deckTrashedWaiters[reqId]) return; delete _deckTrashedWaiters[reqId]; clearTimeout(t); cb(cards); };
  _deckTrashedWaiters[reqId] = fin;
};
// 攻撃側: 防御側のブロックのバトル解決の完了（block_battle_done）を待つ
window._waitForBlockBattleDone = (cb) => {
  if (_pendingBlockBattleDoneResponse) { const r = _pendingBlockBattleDoneResponse; _pendingBlockBattleDoneResponse = null; cb(r); return; }
  let settled = false;
  const fin = (r) => { if (settled) return; settled = true; if (_pendingBlockBattleDoneCallback === fin) _pendingBlockBattleDoneCallback = null; cb(r); };
  _pendingBlockBattleDoneCallback = fin;
  // 時間切れは設けない（防御側の【進化時】等で対象選択に時間がかかっても先に進まない。他の委譲の待ちと同じ）
};
// 相手の端末からの返事（ブロック・セキュリティ効果・委譲した反応・離れるとき・保留した【進化時】・手札の破棄・相手の消滅時効果）を
// 待っている間か。待っている間はメモリーが相手側でもターン終了に進まない（battle-phase.js _isTurnEndBlocked）
// ===== ターン終了前の待ち合わせ（fx_idleCheck / fx_idleAck） =====
// こちらのターンを終える前に、相手の端末で処理中の効果（こちらが消滅させた相手のデジモンの消滅時効果等）が
// 全て終わるのを待つ。以前は待たずに「自分のターン終了」→ 相手のアクティブフェイズへ進み、相手の画面で
// 消滅時効果の途中にアクティブフェイズ等の演出が流れていた。コマンドは届いた順に処理されるので、
// fx_idleCheck は直前に送った card_removed 等の後で評価される
// 消滅した自分のデジモンの消滅時効果が、相手の合図（fx_ownDestroyReady）待ちで止まっているだけ（_pendingOwnDestroyFire）なら、
// 処理中には数えない。問い合わせてきた相手こそが合図を送る側なので、待つとお互いに待ち合って止まっていた
// （メタルガルルモンがテスラジェリーモンをバトルで消滅させた後、相手の画面が「相手の効果処理を待っています」のまま止まった）。
// 合図が届いて消滅時効果を処理している間（_nonTurnPlayerReactionDraining 等）は処理中として待つ
function _localBusyForRemote() {
  try {
    return !!(_ownDestroyStarting > 0 || _nonTurnPlayerReactionDraining
      || (bs._pendingNonTurnPlayerReactions && bs._pendingNonTurnPlayerReactions.length > 0)
      || (window._isEffectProcessing && window._isEffectProcessing())
      || _fxRunning || _fxQueue.length > 0 || (window._fxAnimActive > 0));
  } catch (_) { return false; }
}
// 返事待ちの fx_idleCheck（id → 続き）。待ちは同時に2つ以上重なることがある（効果の終わりの待ちと、アタック・ターン終了の待ち等）ので
// 全て覚える（以前は1つだけで、後の待ちが前の待ちを上書きし、前の処理が二度と再開せずに止まっていた。DP0 のレナモン ST26-02 が
// 消滅せずゲームが進まなくなった件）
const _pendingIdleChecks = new Map();
// 相手の端末の効果処理が全て終わってから cb()。待っている間は「相手の効果処理を待っています」を出す
window._waitRemoteIdle = (cb) => {
  if (!_onlineMode || !_onlineRoomId) { cb && cb(); return; }
  const id = 'idle' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  let ov = null;
  const showTimer = setTimeout(() => {
    ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;top:15%;left:50%;transform:translateX(-50%);z-index:55000;background:rgba(0,0,0,0.9);border:1px solid #ffaa00;border-radius:10px;padding:10px 20px;color:#ffaa00;font-size:13px;font-weight:bold;text-align:center;pointer-events:none;';
    ov.innerText = '⏳ 相手の効果処理を待っています...';
    document.body.appendChild(ov);
  }, 600);
  let done = false;
  const finish = () => {
    if (done) return; done = true;
    clearTimeout(showTimer); clearTimeout(safety);
    if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
    _pendingIdleChecks.delete(id);
    cb && cb();
  };
  // 時間切れは設けない（相手が効果を選んでいる途中で先へ進んでしまうため。ユーザー決定事項 2026-10-25）
  const safety = null;
  _pendingIdleChecks.set(id, finish);
  sendCommand({ type: 'fx_idleCheck', id });
};
// 相手のデジモンの≪防壁≫を持ち主に確認してもらう（cb(false) 使わない / cb({remaining}) 使った）。待つ間は待機表示
window._requestRemoteBarrier = (card, slotIdx, cb) => {
  let ov = null;
  const t = setTimeout(() => {
    ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;top:15%;left:50%;transform:translateX(-50%);z-index:55000;background:rgba(0,0,0,0.9);border:1px solid #ffaa00;border-radius:10px;padding:10px 20px;color:#ffaa00;font-size:13px;font-weight:bold;text-align:center;pointer-events:none;';
    ov.innerText = '⏳ 相手が【防壁】を使うか選んでいます...';
    document.body.appendChild(ov);
  }, 300);
  _pendingBarrierCallback = (r) => { clearTimeout(t); if (ov && ov.parentNode) ov.parentNode.removeChild(ov); cb(r); };
  sendCommand({ type: 'fx_barrierRequest', slotIdx, cardName: (card && card.name) || '' });
};
// ===== 相手のターン終了時の、こちらの効果 =====
// 自分のカードの「相手のターン終了時」効果を発揮する。scanTriggers が盤面全体（本体 + 進化元レシピ）をスキャンするので、
// 任意の自分カードを source として triggerEffect を 1 度だけ呼ぶ
function _fireOwnOnOppTurnEnd(done) {
  try {
    const te = window._triggerEffectFn;
    // 場にカードが無くても、表向きのセキュリティ/トラッシュのゾーン効果（レイヴモン BT26-082）を走査する
    const anyOwn = (bs.player.battleArea || []).find(c => c)
      || (bs.player.tamerArea || []).find(c => c) || null;
    if (te) {
      te('on_opp_turn_end', anyOwn, 'player', null, () => done());
      return;
    }
  } catch(_) {}
  done();
}
// 相手のターン終了時に行うと予約した、こちらの効果（P-165 のトークンの消滅等）も、期間を切る前に行う。ended: 相手のターンは終わっている
function _runOppTurnEndDelayed(ended, done) {
  if (typeof window._runTurnEndDelayedEffects !== 'function') { done(); return; }
  const _had = Array.isArray(bs._turnEndDelayed) && bs._turnEndDelayed.some((e) => e && e.side === 'ai');
  try {
    window._runTurnEndDelayedEffects(bs, 'ai', () => {
      // 予約の中で相手のデジモンに付けた「ターン終了まで」の効果（P-165 のトークンの【消滅時】DP-3000 等）は、相手の端末では
      // 相手のターン終了の処理が済んだ後に届くので残ってしまう。相手の端末にも、終わったターンの期間切れをもう一度してもらう
      if (_had && ended) { try { sendCommand({ type: 'fx_expireEndedTurn' }); } catch (_) {} }
      renderAll(); sendStateSync(); done();
    });
  } catch (e) { console.error('[oppTurnEndDelayed]', e); done(); }
}
// 相手の端末に、相手の【相手のターン終了時】【お互いのターン終了時】を発揮してもらい、終わるまで待つ（battle-phase.js _endOrContinueOnline）。
// 相手が選んでいる間の時間切れは無い。受け取った知らせ（fx_oppTurnEndStarted）が5秒たっても来ないとき（相手が古い版等）だけ進む
let _pendingOppTurnEndCallback = null;
let _oppTurnEndStarted = false;
let _oppTurnEndCleanup = null; // 待ちをやめて表示を消す（対戦の終わり・次の対戦）
window._requestOppTurnEndEffects = (cb) => {
  if (!_onlineMode || !_onlineRoomId) { cb && cb(); return; }
  const gen = window._battleGen;
  let ov = null, done = false;
  const showTimer = setTimeout(() => {
    ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;top:15%;left:50%;transform:translateX(-50%);z-index:55000;background:rgba(0,0,0,0.9);border:1px solid #ffaa00;border-radius:10px;padding:10px 20px;color:#ffaa00;font-size:13px;font-weight:bold;text-align:center;pointer-events:none;';
    ov.innerText = '⏳ 相手の効果処理を待っています...';
    document.body.appendChild(ov);
  }, 600);
  const cleanup = () => {
    done = true;
    clearTimeout(showTimer); clearTimeout(noReply);
    if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
    if (_pendingOppTurnEndCallback === finish) _pendingOppTurnEndCallback = null;
    if (_oppTurnEndCleanup === cleanup) _oppTurnEndCleanup = null;
  };
  const finish = () => {
    if (done) return;
    cleanup();
    if (window._battleGen !== gen) return; // 次のバトルになった
    try { cb && cb(); } catch (e) { console.error('[oppTurnEnd]', e); }
  };
  _oppTurnEndStarted = false;
  _pendingOppTurnEndCallback = finish;
  _oppTurnEndCleanup = cleanup;
  const noReply = setTimeout(() => { if (!_oppTurnEndStarted) finish(); }, 5000);
  sendCommand({ type: 'fx_oppTurnEndRequest' });
};
// ===== 「相手が戦略を練っています」の表示 =====
// 相手の番（相手のターン、または自分のターンで相手の返事待ち）で、相手から何も届かない状態が少し続いたら、中央のバー（ターン表示の行）に出す。
// 相手が操作して演出が届いている間・自分が効果を処理している間・大きな演出の間は出さない
let _lastRemoteCmdAt = 0;
const OPP_THINK_IDLE_MS = 1500;
function _oppThinkingShouldShow() {
  if (!_onlineMode || !bs || bs._battleAborted || bs._preGame || window._replayViewing) return false;
  const scr = document.getElementById('battle-screen');
  if (!scr || !scr.classList.contains('active')) return false;
  const oppTurn = !bs.isPlayerTurn || bs._turnPassed;
  const waiting = !!(window._isOnlineWaiting && window._isOnlineWaiting());
  if (!oppTurn && !waiting) return false;
  if (_fxRunning) return false;
  if (Date.now() - _lastRemoteCmdAt < OPP_THINK_IDLE_MS) return false;
  // 自分が選んでいる途中（相手のターン中の自分の効果の対象・ブロックの確認等）は、相手ではなく自分が考えている
  if (window._isLocalChoosing && window._isLocalChoosing()) return false;
  if (['your-turn-overlay', 'phase-announce-overlay', 'security-check-overlay', 'battle-result-overlay', 'effect-confirm-overlay'].some((id) => {
    const el = document.getElementById(id); return el && el.style.display && el.style.display !== 'none';
  })) return false;
  return true;
}
function _updateOppThinking() {
  let el = document.getElementById('_opp-thinking');
  const show = _oppThinkingShouldShow();
  if (!show) { if (el) el.classList.remove('show'); return; }
  if (!el) {
    const bar = document.querySelector('#battle-screen .memory-info');
    if (!bar) return;
    el = document.createElement('div');
    el.id = '_opp-thinking';
    el.innerHTML = '<span class="ot-icon">🧠</span>相手が戦略を練っています<span class="ot-dots"><i>.</i><i>.</i><i>.</i></span>';
    bar.appendChild(el);
  }
  el.classList.add('show');
}
if (typeof window !== 'undefined' && !window._oppThinkingTimer) window._oppThinkingTimer = setInterval(() => { try { _updateOppThinking(); } catch (_) {} }, 400);

window._isOnlineWaiting = () => !!(_pendingBlockCallback || _pendingSecEffectCallback || _reactionDelegateWaiters.length > 0 || _pendingBarrierCallback
  || _pendingLeaveBattleDelegateCallback || _pendingFlushDeferredEvoCallback || _pendingHandDiscardCallback || _pendingOwnDestroyDoneCallback
  || _pendingBlockBattleDoneCallback || _pendingOppDeckPeekCallback || _pendingOppTurnEndCallback);
// 相手のデッキの上から count 枚の中身を見せてもらう（effect-engine.js deck_open deck_owner:'opp'。クオンタモン LM-020）。
// 中身は持ち主の端末にしか無いので依頼して待つ。時間切れは設けない（ユーザー決定事項 2026-10-25）。cb(cards)
window._requestOppDeckPeek = (count, cardName, cb) => {
  const waitOv = document.createElement('div');
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手のデッキをオープン中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);
  _pendingOppDeckPeekCallback = (cards) => {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    try { cb(cards || []); } catch (e) { console.error('[oppDeckPeek]', e); }
  };
  sendCommand({ type: 'fx_oppDeckPeekRequest', count, cardName: cardName || '' });
};
// 相手のデジモンが「バトルエリアを離れるとき」: 持ち主（相手）の端末に置換効果の判定を委譲し、
// 離れなかったかどうか（canceled）を待つ。待っている間は待機オーバーレイを出す
// 相手の端末で「離れるとき」により進化して保留された【進化時】を、こちらの消滅処理が終わった時点で発揮してもらう
// （bs._oppDeferredEvoPending が立っているときだけ）。終わるまで待機表示を出す。cb()
window._flushOppDeferredEvo = (cb) => {
  if (!bs._oppDeferredEvoPending) { cb && cb(); return; }
  bs._oppDeferredEvoPending = false;
  const waitOv = document.createElement('div');
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手の効果を処理中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);
  let settled = false;
  const finish = () => { if (settled) return; settled = true; if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv); cb && cb(); };
  // 時間切れで先へ進めない（相手の【進化時】は対象選択・順番選択等で2分以上かかることがあり、以前の120秒の
  // 時間切れで、相手がデストロイモードの効果の対象を選んでいる途中にこちらのユノモン：ヒステリックモードの
  // 【消滅時】が始まっていた）。他の委譲（fx_leaveBattleDelegate 等）と同じく、相手の完了通知だけを待つ
  _pendingFlushDeferredEvoCallback = finish;
  sendCommand({ type: 'fx_flushDeferredEvo' });
};
// 相手のデジモンを効果で消滅させるとき、その「消滅するとき」（【アーマー解除】【フラグメント】等）を持ち主の端末で確認してもらう。
// 返事は fx_leaveBattleDelegateDone（離れるときの依頼と同じ待ち方）。cb(canceled)
window._requestWhenDestroyDelegate = (slotIdx, cause, cb) => {
  const waitOv = document.createElement('div');
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手が効果を確認中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);
  _pendingLeaveBattleDelegateCallback = (canceled) => {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    try { cb(canceled); } catch (e) { console.error('[whenDestroyDelegate]', e); }
  };
  const c = cause ? { type: cause.type || 'effect', causerSide: cause.causerSide === 'player' ? 'ai' : cause.causerSide === 'ai' ? 'player' : null } : null;
  // tpBusy: こちら（ターンプレイヤー）の効果がまだ解決中か（持ち主の端末はその間に誘発した効果を発揮待ちにする。fx_leaveBattleDelegate と同じ）
  const tpBusy = !!(bs.isPlayerTurn && typeof window._tpResolutionActiveNow === 'function' && window._tpResolutionActiveNow());
  sendCommand({ type: 'fx_whenDestroyDelegate', slotIdx, cause: c, tpBusy });
};
window._requestLeaveBattleDelegate = (slotIdx, cb, returnTo) => {
  const waitOv = document.createElement('div');
  waitOv.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:55000;display:flex;align-items:center;justify-content:center;';
  waitOv.innerHTML = '<div style="color:#ffaa00;font-size:14px;font-weight:bold;text-align:center;text-shadow:0 0 10px #ffaa00;">⏳ 相手が効果を確認中...</div>';
  document.body.appendChild(waitOv); _autoHideWhileLocalEffect(waitOv);
  _pendingLeaveBattleDelegateCallback = (canceled) => {
    if (waitOv.parentNode) waitOv.parentNode.removeChild(waitOv);
    try { cb(canceled); } catch (e) { console.error('[leaveBattleDelegate]', e); }
  };
  // 離れる原因（効果かバトルか・誰の効果か）も送る。持ち主の端末の「相手の効果で離れるとき」（【守護】等）の判定に使う
  const _lc = bs._leaveCause || bs._lastDestroyCause || null;
  const cause = _lc ? { type: _lc.type || 'effect', causerSide: _lc.causerSide === 'player' ? 'ai' : _lc.causerSide === 'ai' ? 'player' : null } : null;
  // tpBusy: こちら（ターンプレイヤー）の効果がまだ解決中か。持ち主の端末は、その間に誘発した自分の効果（「離れるとき」で登場した
  // デジモンの【登場時】等）を発揮待ちにして、こちらが全て終わってから（fx_tpIdle）発揮する（公式ルール 15-4-3-5）
  const tpBusy = !!(bs.isPlayerTurn && typeof window._tpResolutionActiveNow === 'function' && window._tpResolutionActiveNow());
  sendCommand({ type: 'fx_leaveBattleDelegate', slotIdx, byBattle: !!bs._leaveByBattle, cause, withWBD: !!(bs._leaveByBattle && bs._wbdDelegate), returnTo: returnTo || null, tpBusy });
};
window._waitForHandDiscardDelegate = (cb, label) => waitForHandDiscardDelegate(cb, label);
window._waitForOwnDestroyDone = (cb) => waitForOwnDestroyDone(cb);
window._drainNonTurnPlayerReactionQueue = () => _drainNonTurnPlayerReactionQueue();
window._clearPendingBlock = () => { _pendingBlockCallback = null; _pendingBlockResponse = null; };
window._markDestroyed = (side, slotIdx) => markDestroyed(side, slotIdx);
window._markEvoModified = (side, slotIdx) => markEvoModified(side, slotIdx);
window._markSuspendChanged = (side, slotIdx, suspended) => markSuspendChanged(side, slotIdx, suspended);
window._markBuffExpired = (cardName, type, duration) => markBuffExpired(cardName, type, duration);
window._cleanupOnline = () => cleanupOnline();

// battle-combat.jsの戦闘演出中フラグをwindow経由で公開
import { isCombatAnimating } from './battle-combat.js';
window._isCombatAnimating = isCombatAnimating;

// ===== 相手の「デッキオープン」観戦オーバーレイ =====
// 公式ルール上「オープン」効果は両プレイヤーに公開されるため、発動側と同じデザインで
// 1枚ずつめくれる演出を再生し、移動内容も逐次表示する。
let _remoteDeckOpenState = null;

function showRemoteDeckOpenOverlay(cmd) {
  console.log('[fx_remoteDeckOpenStart] received', cmd);
  // 二重表示防止
  hideRemoteDeckOpenOverlay();
  const cards = Array.isArray(cmd.cards) ? cmd.cards : [];
  // 対戦の振り返り: 相手のデッキオープン
  try {
    if (typeof window !== 'undefined' && window._replayEvent) window._replayEvent({ k: 'open', w: 'A', ns: cards.map((c) => (c && c.cardNo) || (((window.allCards || []).find((x) => c && x['名前'] === c.name) || {})['カードNo']) || '?') });
  } catch (_) {}

  // めくれ用 keyframe（既に効果テスト発動側で挿入済の可能性ありなのでガード）
  if (!document.getElementById('deck-open-flip-style')) {
    const styleEl = document.createElement('style');
    styleEl.id = 'deck-open-flip-style';
    styleEl.textContent = `
      @keyframes deckOpenFlip {
        0% { transform: rotateY(0deg); }
        50% { transform: rotateY(90deg); }
        50.01% { transform: rotateY(-90deg); }
        100% { transform: rotateY(0deg); }
      }
      .deck-open-card-flipping { animation: deckOpenFlip 360ms ease-in-out forwards; transform-style: preserve-3d; }
    `;
    document.head.appendChild(styleEl);
  }

  const overlay = document.createElement('div');
  // z-index は selection UI(60000) より上、fxCardMove(66000) より下
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:65000;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px;pointer-events:none;animation:fadeIn 0.2s ease;';

  const title = document.createElement('div');
  title.style.cssText = 'color:#ff00fb;font-size:14px;font-weight:bold;margin-bottom:4px;text-shadow:0 0 8px #ff00fb;';
  // receiverZone: こちら（受信側）のデッキ/セキュリティを相手の効果でオープンしている（クオンタモン LM-020）
  title.innerText = cmd.receiverZone
    ? '👁 相手の効果で自分の' + (cmd.zoneName || 'デッキ') + 'をオープン (' + cards.length + '枚)'
    : '👁 相手の' + (cmd.zoneName || 'デッキ') + 'オープン (' + cards.length + '枚)';
  overlay.appendChild(title);

  const subtitle = document.createElement('div');
  subtitle.style.cssText = 'color:#ffaa00;font-size:11px;margin-bottom:10px;';
  subtitle.innerText = cmd.sourceCardName ? '「' + cmd.sourceCardName + '」の効果' : 'カード効果による';
  overlay.appendChild(subtitle);

  const cardArea = document.createElement('div');
  cardArea.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;justify-content:center;background:rgba(20,5,30,0.85);border:1px solid #ff00fb44;border-radius:12px;padding:14px 20px;margin-bottom:10px;';
  overlay.appendChild(cardArea);

  const footer = document.createElement('div');
  footer.style.cssText = 'color:#fff;font-size:11px;opacity:0.85;min-height:14px;';
  footer.innerText = '相手がオープン中...';
  overlay.appendChild(footer);

  // 最初は裏向きで設置
  const entries = cards.map(c => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'width:90px;height:126px;border:2px solid #444;border-radius:6px;overflow:hidden;background:linear-gradient(135deg,#2a0a30 0%,#3a1448 50%,#2a0a30 100%);position:relative;transition:border 0.2s, box-shadow 0.2s;';
    const back = document.createElement('div');
    back.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#ff00fb66;font-size:36px;font-weight:bold;text-shadow:0 0 6px #ff00fb44;';
    back.innerText = '◆';
    wrap.appendChild(back);
    cardArea.appendChild(wrap);
    return { wrap, cardNo: c.cardNo, name: c.name, imgSrc: c.imgSrc, _flipped: false, _removed: false };
  });

  document.body.appendChild(overlay);
  _remoteDeckOpenState = { overlay, cardArea, footer, entries };

  // 1枚ずつめくる（発動側と同じタイミング・速度）
  let idx = 0;
  const FLIP_INTERVAL = 220;
  const FLIP_HALFWAY = 180;
  function flipNext() {
    if (!_remoteDeckOpenState || idx >= entries.length) return;
    const entry = entries[idx++];
    entry.wrap.classList.add('deck-open-card-flipping');
    setTimeout(() => {
      if (entry._flipped) return;
      entry._flipped = true;
      while (entry.wrap.firstChild) entry.wrap.removeChild(entry.wrap.firstChild);
      entry.wrap.style.background = '#111';
      if (entry.imgSrc) {
        const img = document.createElement('img');
        img.src = entry.imgSrc;
        img.style.cssText = 'width:100%;height:100%;object-fit:cover;';
        entry.wrap.appendChild(img);
      } else {
        const fb = document.createElement('div');
        fb.style.cssText = 'padding:6px;font-size:9px;color:#aaa;';
        fb.innerText = entry.name || '?';
        entry.wrap.appendChild(fb);
      }
    }, FLIP_HALFWAY);
    setTimeout(() => {
      entry.wrap.classList.remove('deck-open-card-flipping');
      flipNext();
    }, FLIP_INTERVAL);
  }
  flipNext();
}

function handleRemoteDeckOpenAct(cmd) {
  console.log('[fx_remoteDeckOpenAct] received', cmd);
  try { if (!window._aiBattleActive && window._replayOpenDest) window._replayOpenDest(cmd.cardNo, cmd.to); } catch (_) {}
  if (!_remoteDeckOpenState) return;
  const ent = _remoteDeckOpenState.entries.find(e => !e._removed && e.cardNo === cmd.cardNo);
  if (!ent) return;
  ent._removed = true;
  const labelMap = {
    'hand': '手札へ', 'trash': 'トラッシュへ',
    'deck_top': 'デッキの上へ', 'deck_bottom': 'デッキの下へ',
    // デッキオープンから登場/使用（コピペモン BT26-084）・進化
    'play': 'バトルエリアへ', 'evolve': '進化元の上へ',
    // テイマーの下（ゲッコーモン ST23-06）・進化元の下
    'tamer': 'テイマーの下へ', 'evo_source': '進化元の下へ',
  };
  const toLabel = labelMap[cmd.to] || '???';
  if (_remoteDeckOpenState.footer) {
    _remoteDeckOpenState.footer.innerText = '📥 「' + (cmd.name || '?') + '」を ' + toLabel;
  }
  // noFx: 2枚以上をまとめて動かすときは一覧の演出（fx_moveBatch）を別に送っているので、1枚ずつの移動演出は出さない
  if (cmd.noFx) {
    if (cmd.to === 'hand' && !cmd.receiverZone) { try { if (window._replayEvent) window._replayEvent({ k: 'rev', w: 'A', ns: [cmd.cardNo || '?'] }); } catch (_) {} } if (ent.wrap.parentNode) ent.wrap.parentNode.removeChild(ent.wrap); return; }
  // 移動演出（自分の画面と同じ fxCardMove）。演出の列（enqueueFx）で1枚ずつ順に出す（以前はすぐ再生していたため、
  // 2枚をデッキに戻すと2つの演出が重なっていた）。移動元は「相手のオープンしたカード」
  // receiverZone: こちらのデッキ/セキュリティのカードなので、行き先もこちらの領域（「相手の」を付けない）
  const _fxPre = cmd.receiverZone ? '' : '相手の';
  const _fxDest = _fxPre + (({ hand: '手札', trash: 'トラッシュ', deck_top: 'デッキ(上)', deck_bottom: 'デッキ(下)', play: 'バトルエリア', evolve: '進化元', evo_source: '進化元', tamer: 'テイマーの下' })[cmd.to] || '???');
  const _fxCardObj = () => { const im = ent.wrap.querySelector('img'); return { name: cmd.name, cardNo: cmd.cardNo, imgSrc: im ? im.src : (ent.imgSrc || '') }; };
  const _playMove = (after) => enqueueFx((done) => {
    // オープンした画面の、そのカードの場所から飛ばす
    const _fxFrom = ent.wrap.isConnected ? ent.wrap.getBoundingClientRect() : null;
    ent.wrap.style.transition = 'opacity 0.15s, transform 0.15s';
    ent.wrap.style.opacity = '0.25';
    ent.wrap.style.transform = 'scale(0.92)';
    const fin = () => { done(); after && after(); };
    if (!window._fxCardMove) { fin(); return; }
    try { window._fxCardMove(_fxCardObj(), '相手のオープンしたカード', _fxDest, fin, false, _fxFrom ? { from: { rect: _fxFrom } } : undefined); } catch (_) { fin(); }
  });
  // 手札に加えたカードは、移動演出のあとで大きく見せる（何を手札に加えたか分かるように。トレーマニュアル BT26-099 の要望）
  if (cmd.to === 'hand' && !cmd.receiverZone) {
    try { if (typeof window !== 'undefined' && window._replayEvent) window._replayEvent({ k: 'rev', w: 'A', ns: [cmd.cardNo || '?'] }); } catch (_) {}
    _playMove(() => _showHandReveal());
    return;
  }
  function _showHandReveal() {
    const imgEl0 = ent.wrap.querySelector('img');
    const src0 = imgEl0 ? imgEl0.src : (ent.imgSrc || '');
    ent.wrap.style.transition = 'opacity 0.15s, transform 0.15s';
    ent.wrap.style.opacity = '0.25';
    const big = document.createElement('div');
    big.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:66000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;cursor:pointer;animation:fadeIn 0.2s ease;';
    big.innerHTML = '<div style="color:#ff00fb;font-size:14px;font-weight:bold;text-shadow:0 0 8px #ff00fb;">📥 相手が手札に加えたカード</div>'
      + (src0 ? '<img src="' + src0 + '" style="width:200px;max-width:60vw;border-radius:8px;border:2px solid #ff00fb;box-shadow:0 0 20px #ff00fb88;">' : '')
      + '<div style="color:#fff;font-size:14px;font-weight:bold;">' + String(cmd.name || '?').replace(/[&<>]/g, '') + '</div>'
      + '<div style="display:flex;gap:10px;"><button type="button" class="_rdo-detail" style="background:#ff00fb;color:#fff;border:none;padding:8px 18px;border-radius:6px;font-size:12px;font-weight:bold;cursor:pointer;">🔍 詳細を見る</button>'
      + '<button type="button" class="_rdo-close" style="background:#333;color:#fff;border:1px solid #666;padding:8px 18px;border-radius:6px;font-size:12px;cursor:pointer;">閉じる</button></div>';
    let closed = false;
    // 大きな表示が閉じたら、画面の左下に小さく残して、あとからでもタップで詳細を開けるようにする
    // （大きな表示が閉じるのが早くて「詳細を見る」を押せなかった）
    const showChip = () => {
      const old = document.getElementById('_remote-reveal-chip'); if (old && old.parentNode) old.parentNode.removeChild(old);
      const chip = document.createElement('div');
      chip.id = '_remote-reveal-chip';
      chip.style.cssText = 'position:fixed;left:10px;bottom:90px;z-index:66500;display:flex;align-items:center;gap:6px;background:rgba(20,0,20,0.92);border:1px solid #ff00fb;border-radius:8px;padding:4px 6px;box-shadow:0 0 10px #ff00fb66;cursor:pointer;max-width:70vw;';
      chip.innerHTML = (src0 ? '<img src="' + src0 + '" style="width:30px;height:42px;object-fit:cover;border-radius:3px;">' : '')
        + '<div style="min-width:0;"><div style="color:#ff88ff;font-size:9px;">相手が手札に加えた（タップで詳細）</div><div style="color:#fff;font-size:11px;font-weight:bold;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + String(cmd.name || '?').replace(/[&<>]/g, '') + '</div></div>'
        + '<button type="button" class="_rrc-x" style="background:none;border:none;color:#aaa;font-size:14px;cursor:pointer;padding:0 2px;">✕</button>';
      chip.onclick = (e) => { e.stopPropagation(); openDetail(); };
      const x = chip.querySelector('._rrc-x'); if (x) x.onclick = (e) => { e.stopPropagation(); if (chip.parentNode) chip.parentNode.removeChild(chip); };
      document.body.appendChild(chip);
    };
    const close = (keepChip) => { if (closed) return; closed = true; window._cpuRevealOpen = false; if (big.parentNode) big.parentNode.removeChild(big); if (ent.wrap.parentNode) ent.wrap.parentNode.removeChild(ent.wrap); if (keepChip !== false) showChip(); };
    // 「🔍 詳細を見る」: カード詳細（効果テキスト）を開く。相手の操作は止めない（こちらの画面だけの表示）
    const openDetail = () => {
      const raw = (window.allCards || []).find(c => c && c['カードNo'] === cmd.cardNo);
      const card = raw ? {
        name: raw['名前'] || cmd.name, cardNo: cmd.cardNo, imgSrc: src0 || (typeof getCardImageUrl === 'function' ? getCardImageUrl(raw) : ''),
        type: raw['タイプ'] || '', color: raw['色'] || '', level: String(raw['Lv'] ?? raw['レベル'] ?? ''), dp: parseInt(raw['DP'] || 0) || 0, baseDp: parseInt(raw['DP'] || 0) || 0,
        feature: raw['特徴'] || '', effect: raw['効果テキスト'] || raw['効果'] || '', evoSourceEffect: raw['進化元テキスト'] || raw['進化元効果'] || '',
        securityEffect: raw['セキュリティテキスト'] || raw['セキュリティ効果'] || '', evolveCond: raw['進化条件'] || '', stack: [], buffs: [],
        linkCost: isNaN(parseInt(raw['リンク\nコスト'] ?? raw['リンクコスト'], 10)) ? null : parseInt(raw['リンク\nコスト'] ?? raw['リンクコスト'], 10),
        linkCond: (raw['リンク条件'] && raw['リンク条件'] !== 'なし') ? raw['リンク条件'] : '', linkDp: parseInt(raw['リンク\nDP'] ?? raw['リンクDP'], 10) || 0,
      } : { name: cmd.name || '?', cardNo: cmd.cardNo || '', imgSrc: src0, stack: [], buffs: [] };
      // 詳細を開いても左下の表示は残す（閉じたあともう一度開けるように。効果の処理が終わったら消える）
      close();
      if (window.showBCD) { try { window.showBCD(card, 'remoteReveal'); } catch (e) { console.error('[remote reveal detail]', e); } }
    };
    const _db = big.querySelector('._rdo-detail'); if (_db) _db.onclick = (e) => { e.stopPropagation(); openDetail(); };
    const _cb = big.querySelector('._rdo-close'); if (_cb) _cb.onclick = (e) => { e.stopPropagation(); close(); };
    const _im = big.querySelector('img'); if (_im) { _im.style.cursor = 'pointer'; _im.onclick = (e) => { e.stopPropagation(); openDetail(); }; }
    big.onclick = close;
    document.body.appendChild(big);
    // AI対戦: この表示が閉じるまで CPU は次の行動をしない（window._cpuFxIdle）
    if (cmd.from === 'cpu') window._cpuRevealOpen = true;
    // 何もしなければ少し長めに表示して閉じる（詳細はその前にボタンから開ける）
    setTimeout(close, cmd.from === 'cpu' ? 3000 : 6000);
    // 相手の効果の処理が全て終わったら（fx_effectClose）、大きな表示も左下の表示も消す（いつまでも残さない）
    window._remoteRevealCleanup = () => {
      close(false);
      const chip = document.getElementById('_remote-reveal-chip'); if (chip && chip.parentNode) chip.parentNode.removeChild(chip);
      window._remoteRevealCleanup = null;
    };
  }
  // 手札以外（デッキの上/下・トラッシュ・登場等）も同じ移動演出を列で順に（手前で表示されるよう z-index は 66000）
  if (true) {
    _playMove(() => { if (ent.wrap.parentNode) ent.wrap.parentNode.removeChild(ent.wrap); });
  } else {
    setTimeout(() => { if (ent.wrap.parentNode) ent.wrap.parentNode.removeChild(ent.wrap); }, 350);
  }
}

function hideRemoteDeckOpenOverlay() {
  console.log('[fx_remoteDeckOpenEnd] received');
  if (!_remoteDeckOpenState) return;
  const ov = _remoteDeckOpenState.overlay;
  if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
  _remoteDeckOpenState = null;
}
