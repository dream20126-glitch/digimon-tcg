// 効果の「🎯 アクションの対象」欄の見出しを、選んだアクションに合わせて言い換える（ユーザー要望 2026-12-12）。
// 例: 破棄する → 「破棄する対象」、消滅させる → 「消滅させる対象」
// 見出しを変えるだけで、保存する JSON（target）の意味は変わらない。
// 進化は 🎯対象＝進化させる（下になる）デジモン、進化先のカードは 📥（手札・トラッシュ等）で選ぶので「進化させるデジモン」とする
// ここに無いアクションは従来どおり「アクションの対象」

export type ActionTargetLabel = { label: string; hint?: string };

const L = (label: string, hint?: string): ActionTargetLabel => ({ label, hint });

const MAP: Record<string, ActionTargetLabel> = {
  // 進化・退化
  evolve: L('進化させるデジモン', '（下になる側。進化先のカードは📥で選ぶ）'),
  jogress_evolve: L('ジョグレスの素材', '（ジョグレス進化させる自分のデジモン）'),
  App_Fusion: L('アプ合体させるデジモン', '（合体先のカードは📥で選ぶ）'),
  dedigivolve: L('退化させるデジモン'),
  // 破棄
  discard: L('破棄する対象'),
  cost_discard: L('破棄する対象'),
  evo_discard: L('進化元を破棄するデジモン'),
  evo_discard_top: L('進化元を破棄するデジモン'),
  evo_discard_bottom: L('進化元を破棄するデジモン'),
  evo_discard_select: L('進化元を破棄するデジモン'),
  evo_discard_all: L('進化元を破棄するデジモン'),
  evo_discard_tamer_bottom: L('下のカードを破棄するテイマー'),
  security_trash_select: L('破棄するセキュリティ'),
  security_trash_top: L('セキュリティを破棄するプレイヤー'),
  // 「〜はデジモン（DP〇〇）としても扱う」
  treat_as_digimon: L('デジモンとしても扱うカード', '（「大門大」などのテイマー）'),
  // 除去・移動
  destroy: L('消滅させる対象'),
  cost_destroy_other: L('消滅させる対象'),
  return_deck: L('デッキに戻す対象'),
  return_hand: L('手札に戻す対象'),
  bounce: L('手札に戻す対象'),
  add_to_hand: L('手札に加えるカード'),
  move_to_breed: L('育成エリアに移すデジモン'),
  // 登場・使用
  summon: L('登場させるカード'),
  summon_appear: L('登場させるカード'),
  summon_from_trash: L('登場させるカード'),
  summon_from_evo_source: L('登場させるカード'),
  summon_use: L('使用するカード'),
  // 状態
  rest: L('レストさせる対象'),
  active: L('アクティブにする対象'),
  not_active: L('アクティブにならなくする対象'),
  dp_plus: L('DP+する対象'),
  dp_minus: L('DP-する対象'),
  dp: L('DPを変える対象'),
  security_attack_plus: L('Sアタック+する対象'),
  security_attack_minus: L('Sアタック-する対象'),
  grant_keyword: L('効果を得る対象'),
  grant_effect: L('効果を得る対象'),
  immune_effects: L('効果を受けなくなる対象'),
  negate: L('効果を無効にする対象'),
  // アタック・バトル
  attack: L('アタックするデジモン'),
  combat: L('バトルするデジモン'),
  redirect_attack: L('新しいアタック先'),
  // 「できない」
  cant_attack: L('アタックできなくする対象'),
  cant_block: L('ブロックできなくする対象'),
  cant_attack_block: L('アタック・ブロックできなくする対象'),
  cant_rest: L('レストできなくする対象'),
  cant_evolve: L('進化できなくする対象'),
  cant_destroy: L('消滅しなくする対象'),
  cant_be_attacked: L('アタックされなくする対象'),
  cant_dp_minus: L('DP-されなくする対象'),
  cant_return_hand: L('手札に戻らなくする対象'),
  cant_return_deck: L('デッキに戻らなくする対象'),
  cant_discard: L('破棄されなくする対象'),
  cant_redirect_attack: L('アタック先を変えられなくする対象'),
  // 選ぶ
  select: L('選ぶ対象'),
  select_multi: L('選ぶ対象'),
};

export function actionTargetLabel(action: string | undefined | null): ActionTargetLabel | null {
  if (!action) return null;
  return MAP[action] || null;
}
