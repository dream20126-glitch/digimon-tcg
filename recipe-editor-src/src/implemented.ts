// エンジン (js/effect-engine.js) で実装済のアクションコード一覧
// 新規追加するアクションが既存ロジック流用なら ロジックコード を既存コードに設定すればOK
// 完全新規ロジックは Claude に実装依頼が必要
//
// 更新方法: js/effect-engine.js の switch case を grep して反映:
// grep -E "^\s*case '[a-z_]+'" effect-engine.js | grep -v "cond_"
export const IMPLEMENTED_ACTIONS = new Set<string>([
  // 2026-11-09: 効果でアプ合体（P-240）
  'App_Fusion', 'app_fusion',
  // 2026-11-02: アタックされない（P-051）・手札のオープン
  'cant_be_attacked', 'hand_open',
  // 2026-10-31 LM弾の対応
  'appear_or_evolve', 'effect_cap_modify', 'declare_category', 'security_open',
  'active', 'add_to_hand',
  'bounce', 'cant_attack', 'cant_attack_block', 'cant_block', 'cant_destroy', 'cant_evolve',
  'change_attack_target', 'cost_digiburst', 'cost_discard',
  'deck_open', 'deck_trash_top', 'dedigivolve', 'destroy',
  'do_security_check', 'dp_minus', 'dp_plus', 'draw',
  'evo_cost_minus', 'evo_discard', 'evo_discard_all', 'evo_discard_bottom', 'evo_discard_top', 'evo_discard_select',
  'force_block', 'goal_reached', 'grant_keyword', 'grant_keyword_to',
  'immune_effects',
  'link', 'link_capacity',
  'memory', 'memory_minus', 'memory_plus', 'mod_attack_first_turn',
  'place_on_security_top',
  'place_under_digimon', 'place_under_tamer',
  'prevent_any_destroy',
  'recover', 'rest', 'rest_self', 'return_deck',
  'security_attack_minus', 'security_attack_plus',
  // security_trash_top/bottomはper_count/ref倍率（旧security_discard相当）にも対応済み
  'security_trash_bottom', 'security_trash_select', 'security_trash_top',
  'select', 'select_evo_source', 'select_multi',
  'summon', 'summon_cost_minus', 'summon_from_trash',
  'trash_to_hand', 'unlink', 'use_main_effect',
  // Stage 2 追加
  'deck_trash_top', 'cant_be_blocked', 'cost_destroy_other',
  // Stage 3 追加
  'battle_by_evo_count', 'suppress_opt_security_effect',
  // 旧コード alias (cant_be_blocked / suppress_opt_security_effect と同等)
  'custom', 'security_effect',
  // Stage 4 追加（進化元からの召喚）
  'summon_from_evo_source',
  // Stage 5 追加（セキュリティ全公開＋ルール選択+自動シャッフル）
  'security_open',
  // Stage 6 追加（汎用アクション・状態操作）
  'memory', 'dp', 'hatch', 'battle_area_make',
  // 2026-11-06: 育成エリアへ移動（P-143）
  'move_to_breed',
  'not_active', 'prevent_unsuspend',
  'grant_effect',
  // Stage 7 追加（トークン生成）
  'summon_token',
  // Stage 8 追加（アタック宣言・効果起点の進化・手札に戻す振り分け）
  // 急襲(attack_at_end_phase)/BT26-015のalt_actions用にstartAttack→resolveAttackTargetを
  // 効果から直接呼び出すaction:'attack'を実装（即時アタック実行自体はプレイヤー側のみ対応。
  // options:['without_rest']指定時は即時アタックを行わず永続フラグ付与のみなので両側対応）
  'attack',
  // ピョコモン(BT26-001)用。進化条件を無視し、from_filterに一致する手札のカードへ
  // 効果から直接進化する（doEvolveFromEffect経由）
  'evolve',
  // 辞書登録コード。from:'trash'指定時は自分のトラッシュ→手札、それ以外は
  // 相手のバトルエリア→手札としてbounceに委譲する
  'return_hand',
  // Stage 9 追加（BT26-018~023: 移動時トリガー/できない系/汎用手札加算）
  // 「レストできない」（相手のデジモン/テイマー対象・type_inフィルタ対応）
  'cant_rest',
  // 「アタックの対象は変更されない」（自分のデジモン対象・filter付き）
  'cant_redirect_attack',
  // BT26-001~023 全体レビューで実装済と判明（呼び出し漏れ/ホワイトリスト漏れのみ）
  // 【分離】等キーワードレシピの when_leave_battle で「離れずに残る」成功マーカー
  'battle_area',
  // 突進等キーワードレシピのon_attack型「アタック対象を変更する」
  'redirect_attack',
  // Stage 11 追加（コスト「破棄」→場所「テイマー」を実際に動くようにした。
  // evo_discard系と全く同じロジックで、対象コンテナだけ自分のテイマーに強制する）
  'evo_discard_tamer', 'evo_discard_tamer_bottom', 'evo_discard_tamer_top', 'evo_discard_tamer_select',
  // Stage 12 追加（ディレイ: バトルエリアのこのカードを破棄して効果2以降を発動）
  'delay',
  // BT26 エンジン対応（2026-10）: 手札/セキュリティの破棄（own_hand/opponent_hand/both_hand:until_N/
  // own_security）、このカードの下に置く、オプションをバトルエリアに置く
  'discard', 'place_under_self', 'place_in_battle_area',
  // ≪セーブ≫（このカードを自分のテイマー1体の下に置ける。2026-11-02）
  'save',
]);

// エンジンで実装済の passive flag (キーワード)
// 新キーワードを passive として追加 → 既存と同じ動作なら flag 名を一致させる
// 完全新規キーワード = Claude に実装依頼
export const IMPLEMENTED_KEYWORDS = new Set<string>([
  // 2026-11-09: パーティション（P-221）
  'partition',
  'alt_use_color', 'ice_armor',
  'blocker', 'penetrate', 'piercing', 'rush', 'jamming', 'reboot',
  'michizure', 'armor_break', 'evade', 'barrier', 'indomitable',
  'combo', 'collision', 'charge', 'security_attack_plus',
  // Stage 1 で追加（passive flag のみ・状態保持型）
  'attack_immunity', 'link_plus', 'ice_armor', 'advance', 'security_attack_minus',
  // Stage 2 追加
  'cant_be_blocked',
  // Stage 4 追加（destroy chain 統合済）
  'fragment', 'decoy', 'scapegoat',
  // 旧コード alias
  'custom', 'security_effect',
  // Stage 9 追加: メインフェイズ中このデジモンをレストさせることでデッキの上1枚を
  // 進化元の下に裏向きで置く（育成エリアでも発揮可能）。レシピ非依存のハードコード実装
  'training',
  // BT26 エンジン対応（2026-10）: 色条件を無視（オプションの使用色・進化先の色クローズ）
  'ignore_evolve_color',
]);

// エンジンで実装済の条件コード
// 更新方法: grep -E "case 'cond_[a-z_]+'" effect-engine.js
export const IMPLEMENTED_CONDITIONS = new Set<string>([
  // 2026-11-09: 育成エリア含む（P-205/P-225）・この効果で〜を破棄したなら（P-212）
  'cond_include_breed',
  'cond_last_action_match_ge', 'cond_last_action_match_le', 'cond_last_action_match_eq', 'cond_last_action_match_gt', 'cond_last_action_match_lt',
  'cond_picked_type', 'cond_not_exists', 'cond_has_keyword', 'cond_color_count', 'cond_dp_sum_le', 'cond_lv_sum_le', 'cond_cost_sum_le',
  'cond_assembly_eligible', 'cond_attack_target_digimon', 'cond_battle_win',
  'cond_color', 'cond_color_not', 'cond_cost_ge', 'cond_cost_le',
  'cond_digicross', 'cond_dp_ge', 'cond_dp_le',
  'cond_during_opp_turn', 'cond_during_own_turn', 'cond_exists',
  // 参照〔DP〕〔Lv〕（保存は cond_exists ＋ cond_dp_ge 等）
  'cond_ref_dp_ge', 'cond_ref_dp_le', 'cond_ref_lv_ge', 'cond_ref_lv_le',
  'cond_feature', 'cond_feature_contains', 'cond_has_evo', 'cond_evo_count_ge', 'cond_evo_count_le', 'cond_evo_count_eq', 'cond_evo_count_gt', 'cond_evo_count_lt', 'cond_evo_lowest', 'cond_evo_highest',
  'cond_in_battle', 'cond_jogress', 'cond_link_eligible', 'cond_link_state',
  'cond_lv_ge', 'cond_lv_le', 'cond_memory_opponent',
  'cond_name_contains', 'cond_name_not_contains', 'cond_no_evo', 'cond_no_tamer_evo',
  'cond_opp_no_attack_this_turn',
  'cond_own_security_ge', 'cond_own_security_le', 'cond_own_trash_ge',
  'cond_self_active', 'cond_self_keyword', 'cond_when_opp_rest',
  // Stage 1 追加
  'cond_evolved_this_turn', 'cond_rest_count_ge', 'cond_memory_ge', 'cond_exists_count_ge',
  // 旧名 / 別名条件 alias 実装
  'cond_opp_digimon', 'cond_own', 'cond_digimon', 'cond_keyword', 'cond_custom',
  'deck_trash_top', // 条件タブに誤登録された action コードを「デッキに1枚以上ある」マーカーとして実装
  // ゾーン枚数（subject 駆動）
  'cond_hand_le', 'cond_hand_ge', 'cond_hand_gt', 'cond_hand_lt',
  'cond_security_le', 'cond_security_ge', 'cond_security_gt', 'cond_security_lt',
  'cond_trash_le', 'cond_trash_ge', 'cond_trash_gt', 'cond_trash_lt',
  'cond_deck_le', 'cond_deck_ge',
  // 直前の効果が処理した枚数（bs._lastActionCount。security_trash_top/bottom/select・
  // deck_trash_top・destroyのみ実際に値を記録する）
  'cond_last_action_ge', 'cond_last_action_le', 'cond_last_action_eq', 'cond_last_action_gt', 'cond_last_action_lt',
  // リンクカード枚数（card.linkedCards.lengthを比較）
  'cond_linked_ge', 'cond_linked_le', 'cond_linked_eq', 'cond_linked_gt', 'cond_linked_lt',
  // 状態（レスト/アクティブ状態のデジモンの体数。subject駆動、bothは自分+相手の合計）
  'cond_state_rest_ge', 'cond_state_rest_le', 'cond_state_rest_eq', 'cond_state_rest_gt', 'cond_state_rest_lt',
  'cond_state_active_ge', 'cond_state_active_le', 'cond_state_active_eq', 'cond_state_active_gt', 'cond_state_active_lt',
  // 2026-11-01: 進化元に〜がN枚以上（P-008）・AとBが両方いる（P-022）・手札/トラッシュの条件に合う枚数（P-034）
  'cond_evo_exists', 'cond_name_each',
  // 2026-11-02: 色の数（「2色のカード」P-076）・Lvの同じカード（コスト P-072/P-073）
  'cond_color_count', 'cond_lv_same', 'cond_lv_same_as_prev',
  // 2026-11-06: 色の数の以上/以下（P-121/P-149）・進化元に〜がない等（P-144）
  'cond_color_count_ge', 'cond_color_count_le',
  'cond_evo_match_le', 'cond_evo_match_eq', 'cond_evo_match_gt', 'cond_evo_match_lt',
  'cond_hand_match_ge', 'cond_hand_match_le', 'cond_hand_match_eq', 'cond_hand_match_gt', 'cond_hand_match_lt',
  'cond_trash_match_ge', 'cond_trash_match_le', 'cond_trash_match_eq', 'cond_trash_match_gt', 'cond_trash_match_lt',
  // 進化元メタ条件（cond_exists の進化元版）
  'cond_has_evo_digimon',
  // 完全一致系
  'cond_lv', 'cond_dp', 'cond_cost',
  // お互いのターン中（常時true・ゲートとして実質no-op）
  'cond_during_any_turn',
  // タイプ完全一致 / 自身レスト判定
  'cond_type', 'cond_self_rest', 'cond_self_suspended', 'cond_self_attacking',
  // メモリー以下
  'cond_memory_le',
  // 名前（完全一致）
  'cond_name',
  // アタック先（プレイヤー）判定
  'cond_attack_target_player',
  // アタック先が最もDPの高い/低い相手のデジモンか判定
  'cond_attack_target_highest_dp', 'cond_attack_target_lowest_dp',
  // 選んだデジモンと同じ
  'cond_same_as_picked',
  // 直前に選択したカード (bs._lastPickedCard) の属性参照（post_actions 用）
  'cond_picked_color', 'cond_picked_type', 'cond_picked_lv', 'cond_picked_dp', 'cond_picked_cost',
  'cond_picked_name', 'cond_picked_feature_contains',
  // Stage 6 追加（汎用カード状態 / 進化文脈）
  'cond_rest', 'cond_blocker', 'cond_tamer', 'cond_security', 'cond_evolve_to_lv',
  // Stage 8 追加（代替進化 / 条件付き登場コスト軽減）
  'cond_opp_dp_ge',
  // Stage 9 追加（カード自身の記述テキストに文字列が含まれるか）
  'cond_description', 'cond_description_contains',
  // Stage 10 追加（裏向き/表向きで置かれたカードか。place_under_*/deck_to_evo_bottomの
  // options:['face_down']指定でcard._faceDownが立つのを見る）
  'cond_face_down', 'cond_face_up',
  // エンジンには実装済だがこのSetへの登録が漏れていたもの（2026-09監査で発見）
  'cond_battle_area_le', 'cond_battle_area_ge',
  'cond_active', 'cond_same_name_digimon', 'cond_self_attacked',
  'cond_not_own_effect', 'cond_linked_names', 'cond_linked_any_name',
  // BT26 エンジン対応（2026-10）: 効果で（自分/相手/誰の効果でも/効果以外）、
  // バトルエリアの体数（完全一致/より多い/より少ない）、表向きのセキュリティ枚数
  'cond_effect', 'cond_battle_area_eq', 'cond_battle_area_gt', 'cond_battle_area_lt',
  'cond_security_faceup_le', 'cond_security_faceup_ge', 'cond_security_faceup_eq',
  'cond_security_faceup_gt', 'cond_security_faceup_lt',
]);

// エンジンで実装済の修飾子コード（アクションの実行方法を変える）
// 'ignore_cost' / 'face_down' 等。実装したコードだけ追加していく
export const IMPLEMENTED_OPTIONS = new Set<string>([
  // summon_from_evo_source の case 内で step.options.includes('ignore_cost') を見て分岐済
  'ignore_cost',
  // 「相手に見せて」: deck_open / security_open の selections[].options で参照され、
  // 選択完了したカードを公開（fx_remoteDeckOpenAct で相手画面にも見せる）
  'show_to_opponent',
  // 「その後」: 前ステップが success=false でも次ステップを実行（runRecipe.nextStep で実装）
  'continue_on_fail',
  // 「相手に見せて」（汎用）: deck_open / security_open 系の broadcast 経路で実質公開済
  'reveal',
  // 「任意（してもよい）」: 効果実行前に確認ダイアログを出す（recipe 解釈側で対応）
  'optional',
  // 「レストせずに」: action:'attack'専用。即時アタックを実行せず、対象に
  // _attackWithoutRestフラグを付与するだけにする（旧attack_without_restアクションの後継）
  'without_rest',
]);

// エンジン側に実装が必要かを判定（ロジック alias 考慮）
// dictEntry: 辞書エントリ。logicCode 列があればそれを優先
export function isActionImplemented(code: string, logicCode?: string): boolean {
  const target = (logicCode && logicCode.trim()) || code;
  return IMPLEMENTED_ACTIONS.has(target);
}

// hasRecipeTemplate: true を渡すと、辞書にレシピテンプレートが登録済みのキーワード
// （grant_keyword(_to) 時に自動で grant_effect+granted_recipe へ変換されて実発動する）
// も実装済み扱いにする。エンジンのハードコード実装(IMPLEMENTED_KEYWORDS)を持たない
// 新規キーワードでも、レシピさえ組んであれば ✅実装済 と表示するため
export function isKeywordImplemented(code: string, hasRecipeTemplate?: boolean): boolean {
  return IMPLEMENTED_KEYWORDS.has(code) || !!hasRecipeTemplate;
}

export function isOptionImplemented(code: string, logicCode?: string): boolean {
  const target = (logicCode && logicCode.trim()) || code;
  return IMPLEMENTED_OPTIONS.has(target);
}

// 条件コードが実装済か判定（base コードのみ抽出して判定）
export function isConditionImplemented(code: string): boolean {
  if (!code) return true; // 空は問題なし
  const base = code.split(':')[0];
  return IMPLEMENTED_CONDITIONS.has(base);
}
