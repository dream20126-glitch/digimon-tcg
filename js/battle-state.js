/**
 * battle-state.js — ゲーム状態管理
 *
 * bs（BattleState）オブジェクトの定義・初期化・メモリー管理
 * 全モジュールがimportして共有する
 */

// ===== ゲーム状態 =====
// デバッグ用に window.bs として公開（コンソールから状態を確認できるように）
export const bs = {
  // ターン管理
  turn: 1,
  phase: 'standby',   // standby | unsuspend | draw | breed | main
  isPlayerTurn: true,
  isFirstTurn: true,
  memory: 0,           // +: 自分側、-: 相手側。0=自分のターン

  // プレイヤー
  player: createEmptySide(),
  ai: createEmptySide(),

  // 選択状態
  selHand: null,
  selSlot: null,
  attackingSlot: null,

  // 効果処理用
  _battleAborted: false,
  _pendingTurnEnd: false,
  _usedLimits: {},
  _securityBuffs: [],
  _turnEndMemoryShift: 0,
  _turnEndDelayed: [], // 「このターン終了時、〜する」（at_turn_end）の予約
};

// メモリーは -10〜10（自分側10・相手側10）より外には行かない。コストの支払い（《オーバーフロー》等）で
// 10を超えて相手側へ行っても、相手側の10で止まる。どこから書き込んでもここで収める（書き込む箇所が多いため）
{
  let _mem = bs.memory;
  Object.defineProperty(bs, 'memory', {
    enumerable: true,
    configurable: true,
    get() { return _mem; },
    set(v) {
      const n = Number(v);
      _mem = Number.isFinite(n) ? Math.max(-10, Math.min(10, n)) : v;
    },
  });
}

// デバッグ用 window 公開（コンソールから bs を直接インスペクト可能に）
if (typeof window !== 'undefined') window.bs = bs;

// 片側のフィールド初期状態を生成
function createEmptySide() {
  return {
    deck: [],
    tamaDeck: [],
    hand: [],
    battleArea: [],      // 無制限（横スクロール）
    tamerArea: [],
    linkedCards: [],      // リンクカード用（将来）
    ikusei: null,         // 育成エリア（1枚）
    security: [],
    trash: [],
  };
}

// ===== メモリー定数 =====
export const MEM_MIN = -10;
export const MEM_MAX = 10;

// ===== ゲーム状態リセット =====
// バトルの基本の項目（これ以外の項目＝バトル中に付けた印は、次のバトルに持ち越さないよう全部消す）
const _BS_BASE_KEYS = new Set(['turn', 'phase', 'isPlayerTurn', 'isFirstTurn', 'memory', 'player', 'ai', 'selHand', 'selSlot', 'attackingSlot',
  '_battleAborted', '_pendingTurnEnd', '_usedLimits', '_securityBuffs', '_turnEndMemoryShift', '_turnEndDelayed']);
// ターンの持ち主が替わったら「TURN」を1つ進める（bs.isPlayerTurn を切り替える所が呼ぶ window._matchTurnStart から）。同じ側が続けて呼んでも数えない。
// オンラインでは bs.turn（「このターンにアタックした」等の判定に使う番号）も進める（以前は AI のターンでしか増えず、ずっと1のままだった）
export function countTurn(isPlayerTurn) {
  const side = !!isPlayerTurn;
  if (bs._turnSide === side) return;
  bs._turnSide = side;
  bs._turnNo = (bs._turnNo || 1) + 1;
  if (typeof window !== 'undefined' && window._isOnlineMode && window._isOnlineMode()) bs.turn = bs._turnNo;
}
if (typeof window !== 'undefined') window._countTurn = countTurn;
export function resetBattleState(playerFirst) {
  // 前のバトルで付いた印（全体にかかる効果 _globalEffects・アタック中の印・直前に選んだカード・保留中の反応等）を消す。
  // 以前は決まった項目だけ戻していて、前のバトルの状態が次のバトルに残っていた
  Object.keys(bs).forEach((k) => { if (!_BS_BASE_KEYS.has(k)) delete bs[k]; });
  // バトルの通し番号。前のバトルで待っていた処理（ターン受け取りの待ち・ターン終了の待ち等の setTimeout）は、
  // 番号が変わっていたら何もしない（2戦目のマリガン中に、1戦目の「相手のターン終了」の受け取りが動いて自分のターンが始まっていた）
  if (typeof window !== 'undefined') window._battleGen = (window._battleGen || 0) + 1;
  try { if (typeof window !== 'undefined' && window._resetCombatLocks) window._resetCombatLocks(); } catch (_) {}
  bs.turn = 1;
  bs._turnNo = 1;              // 画面の「TURN」: お互いのターンを通して数えた数（_countTurn）
  bs._turnSide = !!playerFirst;
  bs.phase = 'standby';
  bs.isPlayerTurn = playerFirst;
  bs.isFirstTurn = true;
  bs.memory = 0;
  bs.selHand = null;
  bs.selSlot = null;
  bs.attackingSlot = null;
  bs._battleAborted = false;
  bs._pendingTurnEnd = false;
  bs._usedLimits = {};
  bs._securityBuffs = [];
  bs._turnEndMemoryShift = 0;
  bs._turnEndDelayed = [];
  // 効果処理中の数を戻す（前のバトルで解除されずに残っていても持ち越さない）
  try { if (typeof window !== 'undefined' && window._resetEffectProcessing) window._resetEffectProcessing(true); } catch (_) {}
  bs._oppPhase = null;

  bs.player = createEmptySide();
  bs.ai = createEmptySide();
}

// ===== メモリー操作 =====

/**
 * メモリーを消費（登場/進化コスト）
 * @returns {boolean} ターンが終了するか（memory < 0）
 */
export function spendMemory(cost) {
  if (cost === 0) return false;
  bs.memory -= cost;
  return bs.memory < 0;  // 0はまだ自ターン、負でターン終了
}

/**
 * コストを支払えるか（公式ルール 1-4-2-2: メモリーゲージは左右とも10が最大で、それを超えることはない。
 * 支払うとメモリーが相手側の10を超えるコストは支払えない（7-1-2-3: コストを支払えなければ登場・進化等はできない）。
 * 例: 自分側の1なら、支払えるのは11まで）
 */
export function canPayMemory(side, cost) {
  const c = parseInt(cost, 10) || 0;
  if (c <= 0) return true;
  return side === 'ai' ? (bs.memory + c <= MEM_MAX) : (bs.memory - c >= MEM_MIN);
}
if (typeof window !== 'undefined') window._canPayMemory = canPayMemory;
// 支払えないときのログ用の文言
export function memoryShortText(side, cost) {
  const now = side === 'ai' ? -bs.memory : bs.memory;
  const max = now + 10;
  return 'コスト' + cost + 'は支払えません（メモリーが' + (now >= 0 ? '自分側の' + now : '相手側の' + (-now)) + 'なので、支払えるのは' + max + 'まで）';
}
if (typeof window !== 'undefined') window._memoryShortText = memoryShortText;

/**
 * メモリーを増加（効果によるメモリー+N）
 */
export function addMemory(value) {
  bs.memory += value;
  // 上限/下限クランプ
  bs.memory = Math.max(MEM_MIN, Math.min(MEM_MAX, bs.memory));
}

/**
 * 手動ターン終了時のメモリー設定
 * 相手のメモリーは必ず3でスタート
 */
export function endTurnManual() {
  bs.memory = -3;  // 相手側3
}

/**
 * メモリーが相手側に入っているか
 * @returns {boolean}
 */
export function isMemoryOverflow() {
  return bs.memory < 0;
}

// ===== デッキ操作ヘルパー =====

/**
 * デッキからN枚ドロー
 * @returns {Array} ドローしたカード
 */
export function drawCards(side, count) {
  const s = bs[side];
  const drawn = [];
  for (let i = 0; i < count; i++) {
    if (s.deck.length > 0) {
      drawn.push(s.deck.splice(0, 1)[0]);
    }
  }
  s.hand.push(...drawn);
  return drawn;
}

/**
 * デッキが空か
 */
export function isDeckEmpty(side) {
  return bs[side].deck.length === 0;
}

// ===== カード操作ヘルパー =====

/**
 * バトルエリアにカードを配置
 * @returns {number} 配置されたスロットインデックス
 */
export function placeOnBattleArea(side, card) {
  const area = bs[side].battleArea;
  let slot = area.indexOf(null);
  if (slot === -1) {
    slot = area.length;
    area.push(null);
  }
  area[slot] = card;
  return slot;
}

/**
 * バトルエリアからカードを除去 → トラッシュへ
 */
export function removeFromBattleArea(side, slotIdx) {
  const card = bs[side].battleArea[slotIdx];
  if (!card) return null;
  bs[side].battleArea[slotIdx] = null;
  bs[side].trash.push(card);
  if (card.stack) card.stack.forEach(s => bs[side].trash.push(s));
  if (card.linkedCards) card.linkedCards.forEach(s => bs[side].trash.push(s));
  return card;
}

/**
 * 消滅処理
 */
export function destroyCard(side, slotIdx) {
  return removeFromBattleArea(side, slotIdx);
}

/**
 * バウンス（手札に戻す）
 */
export function bounceCard(side, slotIdx) {
  const card = bs[side].battleArea[slotIdx];
  if (!card) return null;
  bs[side].battleArea[slotIdx] = null;
  bs[side].hand.push(card);
  if (card.stack) card.stack.forEach(s => bs[side].trash.push(s));
  if (card.linkedCards) card.linkedCards.forEach(s => bs[side].trash.push(s));
  return card;
}
