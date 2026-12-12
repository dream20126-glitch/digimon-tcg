// 内蔵辞書（プロトタイプ用ハードコード版）
// 将来的にはスプシ「効果辞書」 or アプリ内 JSON ファイルから動的取得
import type { DictEntry } from './types';

export const SECTIONS = [
  { code: 'main', label: 'メイン' },
  { code: 'evo_source', label: '進化元' },
  { code: 'security', label: 'セキュリティ' },
  { code: 'link', label: 'リンク' },
];

export const ZONES = [
  { code: '', label: '（バトルエリア）' },
  { code: 'security', label: 'セキュリティ' },
  { code: 'trash', label: 'トラッシュ' },
  { code: 'hand', label: '手札' },
  { code: 'breed', label: '育成エリア' },
];

// アクションの取得元エリア（「📥 取得元エリア」フィールド用）
// 主に summon 系・add_to_hand 系で使われる。エディタで複数選択 + OR/AND 切替で組合せ可能
export const FROM_ZONES = [
  { code: 'hand',       label: '手札' },
  { code: 'trash',      label: 'トラッシュ' },
  { code: 'deck',       label: 'デッキ' },
  { code: 'security',   label: 'セキュリティ' },
  { code: 'battle_area', label: 'バトルエリア' },
  { code: 'evo_source', label: '進化元' },
  // 重ねられているカード = 本体（一番上のカード）含む進化元全て。「位置=上」「値=N」で
  // 退化と同じロジック（本体から順にN枚を切り離す。切り離した後は残りの進化元が昇格）を
  // 表す。evo_sourceと同じ evoSourceOwner/evoSourcePosition フィールドを共用する
  { code: 'stacked_cards', label: '重ねられているカード' },
  { code: 'linked',     label: 'リンクカード' },
];

// 「～ごとに（倍率設定）」のカウント対象 (subject) と 状態 (state)
// エディタでは2つのプルダウンに分離。エンジン側 getRefSourceCountDirect が解釈する組合せ ref を生成
export const REF_SUBJECTS = [
  { code: '',                label: '（選択）' },
  { code: 'evo_source',      label: 'このカードの進化元' },
  // 自分側
  { code: 'own_digimon',     label: '自分のデジモン' },
  { code: 'own_tamer',       label: '自分のテイマー' },
  { code: 'own_card',        label: '自分のカード（デジモン+テイマー+オプション）' },
  { code: 'own_hand',        label: '自分の手札' },
  { code: 'own_trash',       label: '自分のトラッシュ' },
  { code: 'own_security',    label: '自分のセキュリティ' },
  { code: 'own_battle_area', label: '自分のバトルエリア（全カード）' },
  // 自分側のメモリー（bs.memory。カードの枚数ではなくメモリーゲージの数値を数える）
  { code: 'own_memory',      label: '自分側のメモリー' },
  // 相手側
  { code: 'opp_digimon',         label: '相手のデジモン' },
  { code: 'opp_no_evo_digimon', label: '相手の進化元なしデジモン' },
  { code: 'opp_tamer',          label: '相手のテイマー' },
  { code: 'opp_card',           label: '相手のカード（デジモン+テイマー+オプション）' },
  // 特殊カウンタ
  { code: 'last_rest_count',    label: 'この効果でレストさせた枚数' },
  // 直前のアクション（同じ効果ブロック内・代替アクションのその後等）が処理した枚数を参照する。
  // 例:「自分のセキュリティを全て破棄する。この効果で破棄した1枚ごとに、相手のデジモン1体を消滅させる」
  { code: 'last_action_count',  label: '直前の効果で処理した枚数' },
  // 直前の効果で処理したカードそのもの（枚数ではなくカードを参照する）。ref_count:'colors' と組み合わせて
  // EX12-047 アマテラスモン「戻したカードの色1色ごとに」を表す。⚠ エンジン未実装
  { code: 'last_action_cards',  label: '直前の効果で処理したカード' },
  { code: 'opp_hand',        label: '相手の手札' },
  { code: 'opp_trash',       label: '相手のトラッシュ' },
  { code: 'opp_security',    label: '相手のセキュリティ' },
  { code: 'opp_battle_area', label: '相手のバトルエリア（全カード）' },
  // 相手側のメモリー（bs.memory。own_memoryと同じ仕組みで符号違いを読む）
  { code: 'opp_memory',      label: '相手側のメモリー' },
  // 両方（自分+相手を合算してカウント。例:「レスト状態のデジモン/テイマー1体ごとに」）
  { code: 'both_digimon',        label: '両方のデジモン' },
  { code: 'both_tamer',          label: '両方のテイマー' },
  { code: 'both_card',           label: '両方のカード（デジモン+テイマー+オプション）' },
];

// 状態 pulldown の旧データ。新仕様では dict.conditions を直接利用するためエディタ側で参照していない。
// 既存レシピ（own_rest_digimon 等）読み込み時の互換変換のみで使う想定。残置。
export const REF_STATES = [
  { code: '',       label: '状態問わず' },
  { code: 'rest',   label: 'レスト状態' },
  { code: 'active', label: 'アクティブ状態' },
];

// 限定タイプ。回数は別フィールド（限定値）で指定。
// JSON 出力時: per_turn + 1 → 'once_per_turn' (互換) / per_turn + N>=2 → 'per_turn:N'
export const LIMITS = [
  { code: '', label: '' },
  { code: 'per_turn', label: 'ターンにN回' },
];

export const DURATIONS = [
  { code: '', label: '' },
  { code: 'dur_this_turn', label: 'このターン中' },
  { code: 'dur_next_opp_turn', label: '次の相手ターン終了まで' },
  { code: 'dur_next_own_turn', label: '次の自分ターン終了まで' },
  { code: 'dur_next_opp_unsuspend', label: '次の相手のアクティブフェイズまで' },
  { code: 'dur_next_own_unsuspend', label: '次の自分のアクティブフェイズまで' },
  { code: 'dur_until_battle_end', label: 'バトル終了まで' },
  { code: 'dur_while', label: '〜の間（汎用）' },
];

export const TARGETS = [
  { code: '', label: '' },
  { code: 'self', label: 'このデジモン' },
  { code: 'self_card', label: 'このカード' },
  { code: 'own', label: '自分のデジモン' },
  { code: 'own_card', label: '自分のカード' },
  { code: 'own_any', label: '自分の' },
  { code: 'target_other_own', label: '他の自分のデジモン' },
  { code: 'opponent', label: '相手のデジモン' },
  { code: 'opponent_card', label: '相手のカード' },
  { code: 'opp_any', label: '相手の' },
  { code: 'opponent_active', label: 'アクティブ状態の相手のデジモン' },
  { code: 'opponent_suspended', label: 'レスト状態の相手のデジモン' },
  { code: 'target_highest_dp', label: '最もDPの高い相手のデジモン' },
  { code: 'target_battle_opponent', label: 'バトルした相手のデジモン' },
  { code: 'own_tamer', label: '自分のテイマー' },
  { code: 'own_security', label: '自分のセキュリティデジモン' },
  { code: 'player', label: 'プレイヤー' },
  { code: 'own_player', label: '自分のプレイヤー' },
  { code: 'opp_player', label: '相手のプレイヤー' },
  // 「そのデジモン」=直前にメインアクションで選択／対象になったデジモンを再利用
  { code: 'same_target', label: 'そのデジモン（直前選択）' },
  // 最も多いプレイヤー = 自分/相手のうち指定ゾーンの枚数が多い方のプレイヤー1人
  { code: 'most_security_player', label: '最もセキュリティ枚数が多いプレイヤー' },
  { code: 'most_trash_player', label: '最もトラッシュ枚数が多いプレイヤー' },
  { code: 'most_hand_player', label: '最も手札枚数が多いプレイヤー' },
  { code: 'most_evo_source_player', label: '最も進化元枚数が多いプレイヤー' },
];

// トリガー発動主体（誰がイベントの主役か）
// 'self' = このデジモン（デフォルト）。トリガー = 純粋にイベント、誰のかは独立指定。
export const TRIGGER_SUBJECTS = [
  { code: 'self', label: 'このデジモン' },
  { code: 'own', label: '自分のデジモン' },
  { code: 'other_own', label: '他の自分のデジモン' },
  { code: 'opp', label: '相手のデジモン' },
  { code: 'own_tamer', label: '自分のテイマー' },
  { code: 'opp_tamer', label: '相手のテイマー' },
  { code: 'own_player', label: '自分のプレイヤー' },
  { code: 'opp_player', label: '相手のプレイヤー' },
];

// 条件対象（条件を「誰に対して」判定するか）
// 既定の空 = アクション対象 / コンテキスト依存
export const CONDITION_SUBJECTS = [
  { code: '', label: '（既定 / アクション対象）' },
  { code: 'self', label: 'このデジモン' },
  { code: 'self_card', label: 'このカード' },
  { code: 'own', label: '自分のデジモン' },
  { code: 'own_card', label: '自分のカード' },
  { code: 'own_any', label: '自分の' },
  { code: 'other_own', label: '他の自分のデジモン' },
  { code: 'opp', label: '相手のデジモン' },
  { code: 'opp_card', label: '相手のカード' },
  { code: 'opp_any', label: '相手の' },
  { code: 'opp_blocker', label: 'ブロックする相手のデジモン' },
  { code: 'own_tamer', label: '自分のテイマー' },
  { code: 'opp_tamer', label: '相手のテイマー' },
  { code: 'own_player', label: '自分のプレイヤー' },
  { code: 'opp_player', label: '相手のプレイヤー' },
];

export const TARGET_COUNTS = [
  { code: '', label: '' },
  { code: ':1', label: '1' },
  { code: ':2', label: '2' },
  { code: ':3', label: '3' },
  { code: ':all', label: '全て' },
  { code: ':up_to_1', label: '1体まで' },
  { code: ':up_to_2', label: '2体まで' },
  { code: ':up_to_3', label: '3体まで' },
];

// トリガー（種類: trigger / continuous）
export const TRIGGERS: DictEntry[] = [
  // 即時系
  { code: 'on_play', kind: 'trigger', label: '登場時' },
  { code: 'when_play', kind: 'trigger', label: '登場するとき（登場前・置換効果用。エンジンは「このテイマーをレストさせることで支払うコスト-N」のみ対応）' },
  { code: 'on_evolve', kind: 'trigger', label: '進化時' },
  { code: 'before_evolve', kind: 'trigger', label: '進化するとき（進化前・コスト軽減等。エンジンのキーは before_evolve）' },
  { code: 'on_move', kind: 'trigger', label: '移動時' },
  { code: 'on_attack', kind: 'trigger', label: 'アタック時' },
  { code: 'when_attack', kind: 'trigger', label: 'アタックするとき（アタック前・置換効果用・エンジン未実装）' },
  { code: 'on_attack_end', kind: 'trigger', label: 'アタック終了時' },
  { code: 'on_destroy', kind: 'trigger', label: '消滅時' },
  { code: 'on_battle_destroy', kind: 'trigger', label: 'バトルで消滅したとき（消滅後）' },
  { code: 'when_battle_destroy', kind: 'trigger', label: 'バトルで消滅するとき（消滅前・置換効果用）' },
  { code: 'on_battle_win', kind: 'trigger', label: 'バトル勝利時' },
  { code: 'when_destroy', kind: 'trigger', label: '消滅するとき（消滅前・置換効果用）' },
  { code: 'when_blocked', kind: 'trigger', label: 'ブロックされたとき' },
  { code: 'when_attacked', kind: 'trigger', label: 'アタックされたとき' },
  { code: 'when_rest', kind: 'trigger', label: 'レストしたとき' },
  { code: 'when_leave_battle', kind: 'trigger', label: 'バトルエリアを離れるとき' },
  { code: 'on_security_reduced', kind: 'trigger', label: 'セキュリティが減ったとき' },
  { code: 'when_return_to_hand', kind: 'trigger', label: '手札に戻ったとき' },
  { code: 'when_target_changed', kind: 'trigger', label: 'アタック対象が変更されたとき' },
  { code: 'when_own_destroyed', kind: 'trigger', label: '自分のデジモンが消滅したとき' },
  { code: 'when_other_destroyed', kind: 'trigger', label: '他のデジモンが消滅したとき' },
  { code: 'when_opp_destroyed', kind: 'trigger', label: '相手のデジモンが消滅したとき' },
  { code: 'when_own_block', kind: 'trigger', label: '自分のブロッカーがレストしたとき' },
  { code: 'when_opp_rest', kind: 'trigger', label: '相手のデジモンがレストしたとき' },
  { code: 'when_evo_discard', kind: 'trigger', label: '進化元を破棄したとき（発動主体で誰の進化元か指定）' },
  { code: 'when_hand_discard', kind: 'trigger', label: '手札が破棄されたとき（発動主体で自分/相手を指定）' },
  // 選択後、BlockEditor側で「増えた先」ボタン（デッキ/手札/セキュリティ/トラッシュ/進化元）
  // から実際のトリガーキー(when_deck_increase/when_hand_increase/...)を選び直せる
  { code: 'when_deck_increase', kind: 'trigger', label: '〇〇が増えたとき' },
  // ターン境界
  { code: 'on_own_turn_start', kind: 'trigger', label: '自分のターン開始時' },
  { code: 'on_own_turn_end', kind: 'trigger', label: '自分のターン終了時' },
  { code: 'on_opp_turn_start', kind: 'trigger', label: '相手のターン開始時' },
  { code: 'on_opp_turn_end', kind: 'trigger', label: '相手のターン終了時' },
  { code: 'on_main_phase_start', kind: 'trigger', label: 'メインフェイズ開始時' },
  { code: 'on_opp_main_phase_start', kind: 'trigger', label: '相手のメインフェイズ開始時' },
  // 持続
  { code: 'during_own_turn', kind: 'continuous', label: '自分のターン' },
  { code: 'during_opp_turn', kind: 'continuous', label: '相手のターン' },
  { code: 'during_any_turn', kind: 'continuous', label: 'お互いのターン' },
  // 特殊
  { code: 'main', kind: 'trigger', label: 'メインフェイズ中' },
  { code: 'passive', kind: 'trigger', label: 'パッシブ' },
  // 常時メカニクス（アクション不要・条件と値だけ設定する）
  { code: 'summon_cost', kind: 'trigger', label: '［常時］登場・使用コスト軽減（条件＝発動条件／値＝軽減量）' },
  { code: 'evo_cost', kind: 'trigger', label: '［常時・エンジン未実装］進化コスト軽減（条件＝発動条件／値＝軽減量）' },
  { code: 'alt_evolve', kind: 'trigger', label: '［常時］代替進化・進化条件無視（条件1＝発動条件／条件2＝進化元の絞り込み／値＝進化コスト）' },
  { code: 'app_gattai_evolve', kind: 'trigger', label: '［常時・エンジン未実装］アプ合体（複数体の素材を同時使用して進化）' },
  { code: 'jogress_evolve', kind: 'trigger', label: '［常時］ジョグレス進化の条件（2体を同時に使って進化）' },
];

// 条件（種類: condition）
export const CONDITIONS: DictEntry[] = [
  { code: 'cond_dp', kind: 'condition', label: 'DP（完全一致）' },
  { code: 'cond_dp_le', kind: 'condition', label: 'DP以下' },
  { code: 'cond_dp_ge', kind: 'condition', label: 'DP以上' },
  { code: 'cond_opp_dp_ge', kind: 'condition', label: '相手にDP N以上のデジモンがいる' },
  { code: 'cond_lv', kind: 'condition', label: 'Lv.（完全一致）' },
  { code: 'cond_lv_le', kind: 'condition', label: 'Lv.以下' },
  { code: 'cond_lv_ge', kind: 'condition', label: 'Lv.以上' },
  // 「自分のデジモンが〜を持つ同じLv.のデジモンに進化したとき」: 進化したデジモンのLvと、進化前（進化元のいちばん上）のLvが同じ。
  // トリガー条件（発火元カードへのフィルタ）の「Lv」の「進化前と同じ」。値なし（12/8。エンジン対応済み）
  { code: 'cond_lv_same_as_prev', kind: 'condition', label: 'Lv.が進化前と同じ' },
  { code: 'cond_cost', kind: 'condition', label: 'コスト（完全一致）' },
  { code: 'cond_cost_le', kind: 'condition', label: 'コスト以下' },
  { code: 'cond_cost_ge', kind: 'condition', label: 'コスト以上' },
  { code: 'cond_no_evo', kind: 'condition', label: '進化元を持たない' },
  { code: 'cond_has_evo', kind: 'condition', label: '進化元をN枚以上持つ' },
  { code: 'cond_has_evo_le', kind: 'condition', label: '進化元をN枚以下持つ' },
  { code: 'cond_linked_ge', kind: 'condition', label: 'リンクカードをN枚以上持つ' },
  { code: 'cond_linked_le', kind: 'condition', label: 'リンクカードをN枚以下持つ' },
  { code: 'cond_linked_eq', kind: 'condition', label: 'リンクカードがちょうどN枚' },
  { code: 'cond_linked_gt', kind: 'condition', label: 'リンクカードがN枚より多い' },
  { code: 'cond_linked_lt', kind: 'condition', label: 'リンクカードがN枚より少ない' },
  // 表向きのセキュリティ枚数（エンジンは card._faceUp でセキュリティの表向き状態を保持する）
  { code: 'cond_security_faceup_ge', kind: 'condition', label: '表向きのセキュリティがN枚以上' },
  { code: 'cond_security_faceup_le', kind: 'condition', label: '表向きのセキュリティがN枚以下' },
  { code: 'cond_security_faceup_eq', kind: 'condition', label: '表向きのセキュリティがちょうどN枚' },
  { code: 'cond_security_faceup_gt', kind: 'condition', label: '表向きのセキュリティがN枚より多い' },
  { code: 'cond_security_faceup_lt', kind: 'condition', label: '表向きのセキュリティがN枚より少ない' },
  { code: 'cond_security_facedown_ge', kind: 'condition', label: '裏向きのセキュリティがN枚以上' },
  { code: 'cond_security_facedown_le', kind: 'condition', label: '裏向きのセキュリティがN枚以下' },
  { code: 'cond_security_facedown_eq', kind: 'condition', label: '裏向きのセキュリティがちょうどN枚' },
  { code: 'cond_security_facedown_gt', kind: 'condition', label: '裏向きのセキュリティがN枚より多い' },
  { code: 'cond_security_facedown_lt', kind: 'condition', label: '裏向きのセキュリティがN枚より少ない' },
  // 「〇〇が減った」: 効果2以降の発動条件専用。「Aするか、Xが減っているなら代わりにB」の
  // ように使う汎用条件。値に原因（バトルで/効果で/指定なし）を保存する。
  // ⚠エンジン未対応（減少検知トリガー自体が未実装のため要実装）
  { code: 'cond_security_decreased', kind: 'condition', label: 'セキュリティが減った' },
  { code: 'cond_trigger_cause', kind: 'condition', label: 'トリガーの原因（バトルで/効果で/〜以外で）' },
  { code: 'cond_hand_decreased', kind: 'condition', label: '手札が減った' },
  { code: 'cond_deck_decreased', kind: 'condition', label: 'デッキが減った' },
  { code: 'cond_exists', kind: 'condition', label: 'いるとき' },
  { code: 'cond_opp_exists', kind: 'condition', label: '相手のデジモンがいるとき' },
  { code: 'cond_own_exists', kind: 'condition', label: '自分のデジモンがいるとき' },
  { code: 'cond_exists_count_ge', kind: 'condition', label: 'がN体以上いる間' },
  { code: 'cond_jogress', kind: 'condition', label: 'ジョグレス進化していたなら' },
  { code: 'cond_in_battle', kind: 'condition', label: 'バトルしている間' },
  // on_battle_win（バトル勝利時）と組み合わせて使う専用条件。バトルに勝っただけでは
  // 「セキュリティデジモンとのバトルに勝った」場合も含んでしまう（公式ルール14-2-3により
  // セキュリティデジモンはバトルに負けても消滅しないため、それでは「相手のデジモンを
  // 消滅させたとき」の条件として不十分）。この条件は「実際に相手のデジモンをバトルで
  // 消滅させた（＝バトルエリアの相手デジモンとのバトルに勝った）」場合のみ true になる
  { code: 'cond_battle_opp_destroyed', kind: 'condition', label: 'バトルで相手のデジモンを消滅させた（セキュリティデジモンは含まない）' },
  { code: 'cond_color', kind: 'condition', label: '指定色' },
  { code: 'cond_color_not', kind: 'condition', label: '指定色以外' },
  { code: 'cond_type', kind: 'condition', label: '指定タイプ' },
  { code: 'cond_feature', kind: 'condition', label: '指定特徴' },
  { code: 'cond_memory_opponent', kind: 'condition', label: 'メモリーが相手側' },
  { code: 'cond_memory_ge', kind: 'condition', label: 'メモリーがN以上の間' },
  { code: 'cond_memory_le', kind: 'condition', label: 'メモリーがN以下の間' },
  { code: 'cond_no_tamer_evo', kind: 'condition', label: '進化元にテイマーカードが無い' },
  { code: 'cond_not_own_effect', kind: 'condition', label: '自分の効果以外' },
  { code: 'cond_own_effect', kind: 'condition', label: '自分の効果で' },
  // 実際の辞書（スプシ）には cond_effect のみ登録済み。エディタでは専用の「効果で」
  // カテゴリボタン（「以外」チェック+自分/相手/互いボタン）で編集する。
  // 「以外」はvalue:'not'、自分/相手/互いはsubjectで表現し、別コードは増やさない。
  // 例:「相手のデジモンが消滅したとき」(when_opp_destroyed) と組み合わせて subject=自分 に
  // すれば「相手のデジモンが自分の効果で消滅したとき」を表現できる（バトルでの消滅を
  // 表す cond_battle_opp_destroyed の"効果版"に相当）。
  // エンジンは bs._lastDestroyCause（原因と誰の効果か）で判定する
  { code: 'cond_effect', kind: 'condition', label: '効果で' },
  { code: 'cond_name', kind: 'condition', label: '名前（完全一致）' },
  { code: 'cond_name_not', kind: 'condition', label: '名前（完全一致・除外）' },
  { code: 'cond_name_not_contains', kind: 'condition', label: '名前を含まない（除外）' },
  { code: 'cond_name_contains', kind: 'condition', label: '名称に含む' },
  { code: 'cond_feature_contains', kind: 'condition', label: '特徴に含む' },
  { code: 'cond_link_state', kind: 'condition', label: 'リンク状態' },
  { code: 'cond_link_eligible', kind: 'condition', label: 'リンク条件を満たす' },
  { code: 'cond_assembly_eligible', kind: 'condition', label: 'アセンブリ条件を満たす' },
  { code: 'cond_digicross', kind: 'condition', label: 'デジクロスしていたなら' },
  { code: 'cond_own_security_le', kind: 'condition', label: '自分のセキュリティN以下' },
  { code: 'cond_own_security_ge', kind: 'condition', label: '自分のセキュリティN以上' },
  { code: 'cond_attack_target_digimon', kind: 'condition', label: '相手のデジモンにアタックしたとき' },
  { code: 'cond_attack_target_player', kind: 'condition', label: 'プレイヤーにアタックしたとき' },
  { code: 'cond_same_as_picked', kind: 'condition', label: '選んだカードと同じ（属性指定）' },
  { code: 'cond_during_own_turn', kind: 'condition', label: '自分のターン中' },
  { code: 'cond_during_opp_turn', kind: 'condition', label: '相手のターン中' },
  { code: 'cond_during_any_turn', kind: 'condition', label: 'お互いのターン中' },
  { code: 'cond_self_active', kind: 'condition', label: 'このデジモンがアクティブの間' },
  { code: 'cond_self_rest', kind: 'condition', label: 'このデジモンがレスト状態' },
  { code: 'cond_self_attacking', kind: 'condition', label: 'このデジモンがアタック中' },
  { code: 'cond_self_security_checking', kind: 'condition', label: 'このデジモンがセキュリティチェックの間' },
  // コスト対象（進化元/テイマーの下のカード）の裏表判定。エンジン未実装（カードの
  // 表裏状態自体が現状どこにも保持されていないため、将来の状態管理追加とセットで対応要）
  { code: 'cond_face_down', kind: 'condition', label: '裏向きである' },
  { code: 'cond_face_up', kind: 'condition', label: '表向きである' },
  { code: 'cond_opp_no_attack_this_turn', kind: 'condition', label: '相手がアタックしていない' },
  { code: 'cond_own_trash_ge', kind: 'condition', label: '自分のトラッシュN枚以上' },
  { code: 'cond_self_keyword', kind: 'condition', label: '指定キーワードを持つ間' },
  { code: 'cond_evolved_this_turn', kind: 'condition', label: 'このターンに進化させているなら' },
  { code: 'cond_rest_count_ge', kind: 'condition', label: 'レスト状態のデジモンがN体以上' },
  { code: 'cond_has_evo_digimon', kind: 'condition', label: '進化元にデジモンカードを持つ' },
  // ゾーン枚数（subject 駆動: 主体に '自分の' / '相手の' を指定）
  { code: 'cond_hand_le', kind: 'condition', label: '手札がN枚以下' },
  { code: 'cond_hand_ge', kind: 'condition', label: '手札がN枚以上' },
  { code: 'cond_security_le', kind: 'condition', label: 'セキュリティがN枚以下' },
  { code: 'cond_security_ge', kind: 'condition', label: 'セキュリティがN枚以上' },
  { code: 'cond_trash_le', kind: 'condition', label: 'トラッシュがN枚以下' },
  { code: 'cond_trash_ge', kind: 'condition', label: 'トラッシュがN枚以上' },
  { code: 'cond_deck_le', kind: 'condition', label: 'デッキがN枚以下' },
  { code: 'cond_deck_ge', kind: 'condition', label: 'デッキがN枚以上' },
  { code: 'cond_battle_area_le', kind: 'condition', label: 'バトルエリアがN枚以下' },
  { code: 'cond_battle_area_ge', kind: 'condition', label: 'バトルエリアがN枚以上' },
  // 完全一致（ちょうどN枚）
  { code: 'cond_hand_eq', kind: 'condition', label: '手札がちょうどN枚' },
  { code: 'cond_trash_eq', kind: 'condition', label: 'トラッシュがちょうどN枚' },
  { code: 'cond_security_eq', kind: 'condition', label: 'セキュリティがちょうどN枚' },
  { code: 'cond_has_evo_eq', kind: 'condition', label: '進化元がちょうどN枚' },
  { code: 'cond_battle_area_eq', kind: 'condition', label: 'バトルエリアがちょうどN枚' },
  // より多い/より少ない（N枚を含まない厳密な大小比較）
  { code: 'cond_hand_gt', kind: 'condition', label: '手札がN枚より多い' },
  { code: 'cond_hand_lt', kind: 'condition', label: '手札がN枚より少ない' },
  { code: 'cond_trash_gt', kind: 'condition', label: 'トラッシュがN枚より多い' },
  { code: 'cond_trash_lt', kind: 'condition', label: 'トラッシュがN枚より少ない' },
  { code: 'cond_security_gt', kind: 'condition', label: 'セキュリティがN枚より多い' },
  { code: 'cond_security_lt', kind: 'condition', label: 'セキュリティがN枚より少ない' },
  { code: 'cond_has_evo_gt', kind: 'condition', label: '進化元がN枚より多い' },
  { code: 'cond_has_evo_lt', kind: 'condition', label: '進化元がN枚より少ない' },
  { code: 'cond_keyword_mode', kind: 'condition', label: 'キーワードの種類が〇〇なら（ブラスト〇〇の evolve/jogress 等。キーワードレシピ用）' },
  { code: 'cond_has_evo_same_lv', kind: 'condition', label: '進化元にLvが同じカードがN枚以上' },
  { code: 'cond_has_evo_same_lv_le', kind: 'condition', label: '進化元にLvが同じカードがN枚以下' },
  { code: 'cond_has_evo_same_lv_eq', kind: 'condition', label: '進化元にLvが同じカードがちょうどN枚' },
  { code: 'cond_has_evo_same_lv_gt', kind: 'condition', label: '進化元にLvが同じカードがN枚より多い' },
  { code: 'cond_has_evo_same_lv_lt', kind: 'condition', label: '進化元にLvが同じカードがN枚より少ない' },
  // 参照＞数え方「色の種類」: そのゾーンのカードの色の種類の数（⚠エンジン未実装）
  { code: 'cond_evo_colors_ge', kind: 'condition', label: '進化元のカードの色がN色以上' },
  { code: 'cond_evo_colors_le', kind: 'condition', label: '進化元のカードの色がN色以下' },
  { code: 'cond_evo_colors_eq', kind: 'condition', label: '進化元のカードの色がちょうどN色' },
  { code: 'cond_evo_colors_gt', kind: 'condition', label: '進化元のカードの色がN色より多い' },
  { code: 'cond_evo_colors_lt', kind: 'condition', label: '進化元のカードの色がN色より少ない' },
  { code: 'cond_hand_colors_ge', kind: 'condition', label: '手札のカードの色がN色以上' },
  { code: 'cond_hand_colors_le', kind: 'condition', label: '手札のカードの色がN色以下' },
  { code: 'cond_hand_colors_eq', kind: 'condition', label: '手札のカードの色がちょうどN色' },
  { code: 'cond_hand_colors_gt', kind: 'condition', label: '手札のカードの色がN色より多い' },
  { code: 'cond_hand_colors_lt', kind: 'condition', label: '手札のカードの色がN色より少ない' },
  { code: 'cond_trash_colors_ge', kind: 'condition', label: 'トラッシュのカードの色がN色以上' },
  { code: 'cond_trash_colors_le', kind: 'condition', label: 'トラッシュのカードの色がN色以下' },
  { code: 'cond_trash_colors_eq', kind: 'condition', label: 'トラッシュのカードの色がちょうどN色' },
  { code: 'cond_trash_colors_gt', kind: 'condition', label: 'トラッシュのカードの色がN色より多い' },
  { code: 'cond_trash_colors_lt', kind: 'condition', label: 'トラッシュのカードの色がN色より少ない' },
  { code: 'cond_battle_area_colors_ge', kind: 'condition', label: 'バトルエリアのカードの色がN色以上' },
  { code: 'cond_battle_area_colors_le', kind: 'condition', label: 'バトルエリアのカードの色がN色以下' },
  { code: 'cond_battle_area_colors_eq', kind: 'condition', label: 'バトルエリアのカードの色がちょうどN色' },
  { code: 'cond_battle_area_colors_gt', kind: 'condition', label: 'バトルエリアのカードの色がN色より多い' },
  { code: 'cond_battle_area_colors_lt', kind: 'condition', label: 'バトルエリアのカードの色がN色より少ない' },
  { code: 'cond_battle_area_gt', kind: 'condition', label: 'バトルエリアがN枚より多い' },
  { code: 'cond_battle_area_lt', kind: 'condition', label: 'バトルエリアがN枚より少ない' },
  // 状態（レスト/アクティブ状態のデジモンの体数）。対象(subject)で自分/相手/両方を指定でき、
  // 「両方」は自分+相手の合計体数で判定する（レスト状態のデジモンが2体以上いるなら、等）
  { code: 'cond_state_rest_ge', kind: 'condition', label: 'レスト状態のデジモンがN体以上' },
  { code: 'cond_state_rest_le', kind: 'condition', label: 'レスト状態のデジモンがN体以下' },
  { code: 'cond_state_rest_eq', kind: 'condition', label: 'レスト状態のデジモンがちょうどN体' },
  { code: 'cond_state_rest_gt', kind: 'condition', label: 'レスト状態のデジモンがN体より多い' },
  { code: 'cond_state_rest_lt', kind: 'condition', label: 'レスト状態のデジモンがN体より少ない' },
  { code: 'cond_state_active_ge', kind: 'condition', label: 'アクティブ状態のデジモンがN体以上' },
  { code: 'cond_state_active_le', kind: 'condition', label: 'アクティブ状態のデジモンがN体以下' },
  { code: 'cond_state_active_eq', kind: 'condition', label: 'アクティブ状態のデジモンがちょうどN体' },
  { code: 'cond_state_active_gt', kind: 'condition', label: 'アクティブ状態のデジモンがN体より多い' },
  { code: 'cond_state_active_lt', kind: 'condition', label: 'アクティブ状態のデジモンがN体より少ない' },
];

// アクション（種類: action）
export const ACTIONS: DictEntry[] = [
  { code: 'draw', kind: 'action', label: 'ドロー' },
  { code: 'dp_plus', kind: 'action', label: 'DPを+' },
  { code: 'dp_minus', kind: 'action', label: 'DPを-' },
  { code: 'memory_plus', kind: 'action', label: 'メモリーを+' },
  { code: 'memory_minus', kind: 'action', label: 'メモリーを-' },
  { code: 'memory', kind: 'action', label: 'メモリーを指定値にする（完全一致）' },
  { code: 'delay', kind: 'action', label: 'ディレイ（このカードを破棄して効果2以降を発動）' },
  { code: 'save', kind: 'action', label: 'セーブ（このカードを自分のテイマー1体の下に置ける）' },
  { code: 'treat_as_digimon', kind: 'action', label: 'デジモン（DP〇〇）としても扱う' },
  { code: 'destroy', kind: 'action', label: '消滅させる' },
  { code: 'bounce', kind: 'action', label: '手札に戻す' },
  { code: 'active', kind: 'action', label: 'アクティブにする' },
  { code: 'rest', kind: 'action', label: 'レストさせる' },
  { code: 'recover', kind: 'action', label: 'リカバリー' },
  { code: 'security_trash_top', kind: 'action', label: 'セキュリティの上から破棄' },
  { code: 'security_trash_bottom', kind: 'action', label: 'セキュリティの下から破棄' },
  { code: 'security_trash_select', kind: 'action', label: 'セキュリティを選んで破棄' },
  { code: 'evo_discard', kind: 'action', label: '進化元を破棄' },
  { code: 'evo_discard_bottom', kind: 'action', label: '進化元の下から破棄' },
  { code: 'summon', kind: 'action', label: '登場させる' },
  { code: 'summon_from_trash', kind: 'action', label: 'トラッシュから登場/使用' },
  { code: 'summon_token', kind: 'action', label: 'トークンを登場させる（値=トークンのカードNo）' },
  { code: 'deck_open', kind: 'action', label: 'デッキの上からオープン' },
  { code: 'deck_trash_top', kind: 'action', label: 'デッキの上から破棄' },
  { code: 'add_to_hand', kind: 'action', label: '手札に加える' },
  { code: 'return_deck', kind: 'action', label: 'デッキに戻す' },
  { code: 'cant_attack', kind: 'action', label: 'アタックできない' },
  { code: 'cant_block', kind: 'action', label: 'ブロックできない' },
  { code: 'cant_attack_block', kind: 'action', label: 'アタックとブロックができない' },
  { code: 'cant_evolve', kind: 'action', label: '進化できない' },
  { code: 'security_attack_plus', kind: 'action', label: 'Sアタックを+' },
  { code: 'security_attack_minus', kind: 'action', label: 'Sアタックを-' },
  { code: 'cost_discard', kind: 'action', label: '手札を捨てる（コスト）' },
  { code: 'cost_destroy_other', kind: 'action', label: '他の自分のデジモンを消滅させる（コスト）' },
  { code: 'evo_cost_minus', kind: 'action', label: '進化コストを-' },
  { code: 'use_main_effect', kind: 'action', label: 'メイン効果を発揮' },
  { code: 'select', kind: 'action', label: '1体選ぶ' },
  { code: 'select_multi', kind: 'action', label: 'N体まで選ぶ' },
  { code: 'select_evo_source', kind: 'action', label: '進化元のカードを選ぶ' },
  { code: 'grant_keyword', kind: 'action', label: 'キーワードを得る' },
  { code: 'grant_keyword_to', kind: 'action', label: 'キーワードを与える' },
  { code: 'prevent_any_destroy', kind: 'action', label: 'バトルでも効果でも消滅しない' },
  { code: 'place_under_tamer', kind: 'action', label: 'テイマーの下に置く' },
  { code: 'place_under_digimon', kind: 'action', label: '進化元の下に置く' },
  { code: 'jogress_evolve', kind: 'action', label: 'ジョグレス進化' },
  { code: 'force_block', kind: 'action', label: 'ブロックさせる' },
  { code: 'immune_effects', kind: 'action', label: '効果を受けない' },
  { code: 'do_security_check', kind: 'action', label: 'セキュリティチェックをする' },
  // 効果からアタックを宣言する（急襲/BT26-015等で使用の本物の実装）。
  // options:['digimon_only'] で相手のレスト中デジモンのみを対象にし、いなければ何もしない
  // （「相手のデジモンにアタックできる」）。options:['player_only'] で必ずセキュリティを
  // 対象にし、無ければ何もしない（「相手プレイヤーにアタックできる」）。指定なしは従来通り
  // レスト中の相手デジモンがいればそちら優先・いなければセキュリティにフォールバック
  { code: 'attack', kind: 'action', label: 'アタックする（レスト中の相手デジモンかセキュリティへ）' },
  // attack_player/attack_digimonは呼び出し先(window._battleStartAttack)が未定義で常にno-opの
  // 死んだコードだったため削除済み（カード使用実績0件・上の'attack'が正式な代替）
  { code: 'change_attack_target', kind: 'action', label: 'アタック対象を変更' },
  { code: 'redirect_attack', kind: 'action', label: 'アタック対象を差し替える（反応）' },
  { code: 'dedigivolve', kind: 'action', label: '退化' },
  { code: 'cost_digiburst', kind: 'action', label: 'デジバースト' },
  { code: 'trash_to_hand', kind: 'action', label: 'トラッシュから手札に戻す' },
  { code: 'summon_from_evo_source', kind: 'action', label: '進化元から登場/使用' },
];

// 修飾子（種類: option）— アクションの実行方法を変える
// 「コストを支払わず」「効果を発揮せず」「裏向きで」等、汎用的に重ねる
export const OPTIONS: DictEntry[] = [
  { code: 'ignore_cost',         kind: 'option', label: 'コストを支払わず' },
  { code: 'without_effect',      kind: 'option', label: '効果を発揮せず' },
  { code: 'face_down',           kind: 'option', label: '裏向きで' },
  { code: 'reveal',              kind: 'option', label: '相手に見せて' },
  { code: 'show_to_opponent',    kind: 'option', label: '相手に見せて（公開）' },
  { code: 'as_original',         kind: 'option', label: '元の名称・色・特徴・Lv.として' },
  { code: 'without_digicross',   kind: 'option', label: 'デジクロスせず' },
  { code: 'optional',            kind: 'option', label: '任意（してもよい）' },
  // 「次の1回限定」: バフ系効果を1回だけ消費するためのフラグ
  // 例: 「次に〜進化するときコスト-4」→ once_only で次の進化時に消費して失効
  { code: 'once_only',           kind: 'option', label: '次の1回限定（消費型）' },
  // 「その後」: 前ステップが失敗（対象なし等）でも後続を実行
  { code: 'continue_on_fail',    kind: 'option', label: 'その後（前失敗でも実行）' },
  // 'attack'アクション専用: 即時アタックを実行せず、対象に「レストせずにアタックできる」
  // 永続フラグだけを付与する（旧attack_without_restアクションの後継。スプシ未登録のため削除し、
  // 既存の'attack'アクション+この修飾子で表現する形に統一）
  { code: 'without_rest',        kind: 'option', label: 'レストせずに' },
];

// キーワード（passive flag / grant_keyword 用）
export const KEYWORDS: DictEntry[] = [
  { code: 'blocker', kind: 'keyword', label: 'ブロッカー' },
  { code: 'penetrate', kind: 'keyword', label: '貫通' },
  { code: 'piercing', kind: 'keyword', label: '突進' },
  { code: 'rush', kind: 'keyword', label: '速攻' },
  { code: 'jamming', kind: 'keyword', label: 'ジャミング' },
  { code: 'reboot', kind: 'keyword', label: '再起動' },
  { code: 'michizure', kind: 'keyword', label: '道連れ' },
  { code: 'armor_break', kind: 'keyword', label: 'アーマー解除' },
  { code: 'evade', kind: 'keyword', label: '回避' },
  { code: 'barrier', kind: 'keyword', label: '防壁' },
  { code: 'indomitable', kind: 'keyword', label: '不屈' },
  { code: 'combo', kind: 'keyword', label: '連携' },
  { code: 'collision', kind: 'keyword', label: '衝突' },
  { code: 'security_attack_plus', kind: 'keyword', label: 'Sアタック+' },
  { code: 'security_attack_minus', kind: 'keyword', label: 'Sアタック-' },
  // ⚠ エンジン未実装: 進化先の進化条件のうち「色クローズ」のみを無視できる
  // （特徴/名称クローズは通常通り要求される）。「〇〇の間」等の条件付き付与にしたい場合は
  // パッシブ編集パネルの「条件（〜の間）」にcond_security_faceup_eq等を組み合わせて使う
  { code: 'ignore_evolve_color', kind: 'keyword', label: '色条件を無視できる（オプションの使用色・進化先の色クローズを無視）' },
];

// ラベル⇄コード変換ヘルパー
export function labelToCode(label: string, list: { code: string; label: string }[]): string {
  if (!label) return '';
  const e = list.find((x) => x.label === label);
  return e ? e.code : label;
}

export function codeToLabel(code: string, list: { code: string; label: string }[]): string {
  if (!code) return '';
  const e = list.find((x) => x.code === code);
  return e ? e.label : code;
}
