// 原因: バトルで / 効果で / バトル以外で / 効果以外で
export type CauseCode = 'battle' | 'effect' | 'not_battle' | 'not_effect' | 'battle_effect' | 'not_battle_effect';
// 効果ブロックで使う条件1個のペア
export interface ConditionPair {
  base: string; // condition code (cond_xxx)
  value?: string; // 数値 or サブ条件コード
  subject?: string; // 条件対象: '' = アクション対象 / 'self' / 'own' / 'other_own' / 'opp' / 'opp_blocker' 等
  // 対象の条件を AND/OR で組み合わせるときのグループ番号（同じ番号同士は AND、番号が違えば OR）。
  // エディタ内部用で、JSONでは filter.or の何番目の選択肢かとして出力する。
  // -1 = 全ての選択肢に共通（AND）。JSONでは filter のトップレベル（or の外）に出す
  orGroup?: number;
  // コストの条件（cond_cost / _le / _ge / _highest / _lowest / _sum_le）だけ: 'play'＝登場コスト（デジモン/テイマー）、
  // 'use'＝使用コスト（オプション）。未指定＝両方。filter では cost_kind、条件の文字列では cond_play_cost_le / cond_use_cost_le 等
  costKind?: 'play' | 'use';
}

// 「対象」の絞り込み条件＋枚数を1組にしたもの。アセンブリのように「TBかつLv3を1枚、
// TBかつLv4を1枚、TBかつLv5を1枚」のように条件が異なる複数組を要求するキーワードに
// 対応するため、KeywordEntry.designatedGroups は複数保持できる
export interface DesignatedGroup {
  // 「名前/Lv/記述/色」カテゴリで「異なる」バリアントを選ぶと、通常の値付き条件の代わりに
  // cond_name_distinct 等のプレースホルダーがここに混ざる（値は不要）。ビルド時に
  // これらだけ抜き出して distinct_by（下記の説明）に変換し、通常のcondition/when/
  // extra_conditionsには含めない
  conditions: ConditionPair[];
  conditionsOp?: 'and' | 'or';
  // conditionsのAND内包OR版条件チェーン。⚠ エンジン未対応（_expandDesignatedGroupsJS等の
  // 3つの展開関数を拡張する必要がある。保存はできるが複数セグメント使用時は動作しない）
  conditionChain?: ConditionChainEntry[];
  count?: number | string;
  // 直前のグループとの関係。未指定/'and' = 従来通り「両方満たす（別々の候補から複数枚選ぶ）」。
  // 'or' = 「いずれか一方を満たす1枚を選ぶ」（例:「Lv4以下のクロノモン、または特徴TS」）。
  // 1件でも'or'があれば、このentry全体を単一のdesignated（condition_chainのセグメント配列）
  // として出力する（designated_groups＝複数カード要求とは異なるJSON形状になる）。
  // エンジン対応済み（filterAssemblyCandidatesのcondition_chain評価を流用）
  // 'any' = 「好きな枚数（1枚以上）」: 各グループから枚数まで、合計1枚以上を自由に選ぶ（デジクロス）。
  // 1件でも'any'があれば designated_groups ＋ designated_mode:'any' で出力する（⚠エンジン未対応）
  op?: 'and' | 'or' | 'any';
}

// アプ合体/ジョグレス進化（app_gattai_evolve/jogress_evolve）専用: 素材候補スロット1つ分。
// 1スロット=1つの「必要な個体」を表す。名称候補(OR)か、色候補(OR)+Lvのどちらかを使う
// （両方指定した場合は名称優先。namesを空にしてcolors+lvだけ使うのがジョグレスの
// 典型パターン、names単体のスロットを複数並べるのがアプ合体の典型パターン）
export interface FusionMaterialSlot {
  names?: string[]; // 名称候補（いずれか1つの名称に一致すればOK）
  colors?: string[]; // 色候補（いずれか1つの色を含めばOK）
  lv?: number | string; // レベル指定（colors指定時のみ意味を持つことが多い）
}

// パッシブ/キーワード付与で複数キーワードを1ブロックにまとめる際の1件分
export interface KeywordEntry {
  keyword: string;
  value?: number | string;
  // キーワードのモード（「ブラスト〇〇」の 'evolve'＝ブラスト進化 / 'jogress'＝ブラストジョグレス 等）。JSON では p.keyword_mode
  mode?: string;
  // 色の指定（「このカードは黒でも色条件を満たせる」alt_use_color の色。複数可）。JSON では p.colors
  colors?: string[];
  // 「対象」の絞り込み条件＋枚数の組。複数指定可（例: アセンブリでLv違いの条件を
  // 複数並べる場合）。1組だけの場合は後方互換のため keywordParamConditions/count
  // （下記）と同じJSON出力になる
  designatedGroups?: DesignatedGroup[];
  // 全グループに共通する絞り込み条件（例:「特徴TB」を各グループで繰り返し書かなくて済むように）。
  // 保存時に各グループの条件へAND結合で合成してから出力する（JSON上は各グループの
  // condition/when/extra_conditionsに展開済みの形で出るだけで、共通条件という概念自体は
  // JSONには残らない＝エディタ入力の利便性のためだけの機能）
  commonConditions?: ConditionPair[];
  commonConditionsOp?: 'and' | 'or';
  // commonConditionsのAND内包OR版条件チェーン。⚠ エンジン未対応（DesignatedGroup.conditionChainと
  // 同じ制約。保存はできるが複数セグメント使用時は動作しない）
  commonConditionsChain?: ConditionChainEntry[];
  // 後方互換用（designatedGroupsが無い/1組のときの単純ケース）
  keywordParamConditions?: ConditionPair[];
  keywordParamConditionsOp?: 'and' | 'or';
  // アセンブリ等、絞り込んだカードを何枚使うか（省略時は1枚として扱う想定）。
  // JSONへは p.count / step.count として出力する
  count?: number | string;
}

// 対象1に加えて自由に追加できる2体目以降の当事者（例:「バトルする」でこのカード自身を
// 暗黙にせず2体とも外部指定したい場合等）。target/targetFilterと同じ意味・同じ変換ルール
export interface ExtraTarget {
  target: string;
  targetFilter?: ConditionPair[];
  // targetFilterのAND内包OR版条件チェーン（EffectBlock.targetFilterChainと同じ意味・変換）
  targetFilterChain?: ConditionChainEntry[];
}

// 効果ブロック1ステップの構造（コードブロックシートと同等）
export interface EffectBlock {
  section: 'main' | 'evo_source' | 'security' | 'link';
  // 区分の複数選択（例:「メイン」と「セキュリティ」の両方で全く同じ内容を発動する）。
  // 2件以上のときのみ意味を持ち、1件以下ならsectionのみを見る（triggers/triggerと同じ規約）。
  // 「メイン」等（トリガーコードで出力される区分）と「セキュリティ」を同時に選んだ場合、
  // レシピを二重に書かず済むよう、JSON上はrecipe.securityへstepを複製せず、
  // 参照先トリガーコードの文字列だけを書く（例: "security":"on_destroy"）。
  // エンジン側（_lookupTriggerStepsBase）がこの文字列値を検出し、参照先のstepを
  // そのまま解決する（1段のみ）。「セキュリティ」単独選択時は従来通りstep配列を出力する
  sections?: ('main' | 'evo_source' | 'security' | 'link')[];
  // この効果ステップが「デジモンとしての効果」か「オプションとしての効果」かのメモ書き。
  // デュアルカードのように1枚のカードにオプション使用時の効果とデジモン側の効果が
  // 混在する場合、trigger='main'だけでは（オプション使用時のmainとデジモンの起動効果の
  // main、両方に使われるコードのため）どちらの意味かが分かりにくいので、
  // 編集時の目印として記録する。エンジンは参照しない（保存はするが動作に影響しない）
  asType?: 'digimon' | 'tamer' | 'option';
  zone?: string; // '' | 'security' | 'trash' | 'hand' | 'breed'
  trigger: string; // code (e.g., 'on_play', 'during_own_turn', 'passive', 'main')。複数選択時はtriggers[0]と一致させる
  // 【カウンター】効果の印。
  // true …【カウンター】のみ（trigger=on_attack・発動主体=相手 と組み合わせる）→ step.counter:true（EX12-017 等）
  // 'also' …【アタック時】【カウンター】の両方を1つの効果で持つ（発動主体=自分のまま）→ step.also_counter:true
  counter?: boolean | 'also';
  // コスト軽減（summon_cost等）で「コストで置いた（処理した）カード1枚ごとに軽減」する印（デジクロス）。
  // true のとき JSON へ step.per_cost_card:true を出力する。⚠ エンジン未実装
  perCostCard?: boolean;
  // アクションの値の数え方（対象数と同じ）: 'all'=全て / 'exact'=完全一致 / 'up_to'=〜まで / 'until'=〜になるまで。
  // 未指定=指定なし。JSONでは step.value_mode（旧 value_up_to:true は 'up_to' として読む）。⚠ エンジン未実装
  valueMode?: 'all' | 'exact' | 'up_to' | 'until';
  // 見ないで選ぶ（「相手の手札を見ないで〜」）: 対象のカードを選ぶのは効果を発動した側で、中身を見ずに選ぶ。
  // JSON: step.blind_pick:true。⚠ エンジン未実装
  blindPick?: boolean;
  // 対象に「このデジモン」も加える（「このデジモン/テイマー」＝このデジモンか自分のテイマー。P-153）。
  // target は残りの候補（own_tamer:1 等）。JSONでは step.or_self:true。⚠ エンジン未実装
  orSelf?: boolean;
  // トークンを登場させる体数（summon_token 用。JSONでは token_count。1体なら省略）
  tokenCount?: number;
  // 進化/ジョグレス進化の「進化先」を手札のこのカードにする（ブラスト〇〇等。JSONでは evolve_into:'self_card'）
  evolveInto?: 'self_card';
  // 「〜できない／〜されない」の原因（例:「相手の効果で破棄されない」= effect + opp）。トリガーの原因（destroyCause）とは別。
  // JSON では by_cause（battle/effect/not_battle/not_effect）・by_cause_subject（own/opp/both）
  byCause?: string;
  byCauseSubject?: string;
  // トリガーの複数選択（例: 登場時/進化時どちらでも同じ効果）。2件以上のときのみ意味を持つ。
  // blocksToRecipeで各コードごとに同じstepを複製して出力する。1件以下ならtriggerのみを見る
  triggers?: string[];
  // '' = このデジモン / 'own' / 'other_own' / 'opp' / 'own_tamer' / 'both'（自分/相手どちらでも。
  // 「デッキが増えたとき」のようにデジモン/カード/テイマー等に分解できないゾーン系トリガー用）
  triggerSubject?: string;
  // 発動主体のOR（例:「自分のテイマーの下 か 相手の手札」）。2件以上のときのみ意味を持ち、
  // 1件以下ならtriggerSubjectのみを見る（triggers/triggerと同じ規約）。JSON では
  // step.subject_or（文字列配列）に serialize。エンジン対応済み（_resolveStepSubjectList・
  // fireWhenHandDiscardTriggers/fireWhenEvoDiscardTriggers等の反応スキャン関数が、それぞれ
  // 自分のゾーンに関係する値だけをリストから拾って判定する）。現状「破棄されたとき」
  // （手札/進化元・テイマー下）でのみ動作確認済み。triggerSubjectByCodeと併用する場合、
  // by-code側が優先され、このリストは無視される
  triggerSubjects?: string[];
  // 「リンク時」(on_link) 専用: このカードが「リンクする側」か「リンクされる側」かの区別。
  // 未指定/'linker' = リンクする側（従来の【リンク時】）。'target' = リンクされる側
  // （他のデジモンが"このデジモン"にリンクしたとき）。triggerSubjectと組み合わせて
  // 「他の自分のデジモンがリンクされたとき」等も表現できる。JSONへはstep.link_roleとして出力
  linkRole?: 'linker' | 'target';
  // 「ブロック」(block) 専用: 'blocker'＝ブロックしたとき（する）/ 'blocked'＝ブロックされたとき（される）。
  // 発動主体と組み合わせて「自分のデジモンがブロックしたとき」等を表す。JSONへは step.block_role（エンジン未対応）
  blockRole?: 'blocker' | 'blocked';
  // 「カードが戻ったとき」(deck_bounce) 専用: どこに戻ったか（hand＝手札 / deck＝デッキ。両方なら両方）。
  // どこから戻ったかは発動主体の場所（自分のトラッシュ等）。JSONへは step.returned_to（配列・エンジン未対応）
  returnedTo?: ('hand' | 'deck')[];
  limit?: string; // '' | 'once_per_turn'
  // トリガー条件: トリガー発火元のカード（登場/消滅したカード等）に対するフィルタ
  // 「黄のLv.3デジモンが登場したとき」等の "このトリガーが発火する条件" を表現。
  // 複数トリガー選択時は原則この1つを全トリガーで共有する（従来通り）
  triggerConditions?: ConditionPair[];
  // トリガー条件を2件以上指定した場合の結合方法。未指定/'and'なら従来通り全部満たす必要がある。
  // 'or'なら発火元カードがいずれか1件でも満たせばOK
  // （例:「名称に『ロゼモン』を含むか特徴『セイバーズ』を持つこのデジモンが～とき」）
  triggerConditionsOp?: 'and' | 'or';
  // 「(Lv4以下 AND 名前クロノモン) OR 特徴TS」のようなAND内包のOR（複合条件）用の条件チェーン。
  // 設定されていれば triggerConditions/triggerConditionsOp より優先される。
  // JSON では step.trigger_conditions_chain に serialize。エンジン対応済み（_evalTriggerConditionsArray）
  triggerConditionsChain?: ConditionChainEntry[];
  // 「破棄されたとき」(discard/when_evo_discard) 専用: どのゾーンからの破棄に反応するか
  // （手札/トラッシュ/セキュリティ/進化元/デッキ/リンクカード。複数選択でOR/AND切替可）。
  // JSONへは step.trigger_from / step.trigger_from_op として出力する
  // （action側のfrom/from_opとは別枠。命名衝突を避けるためtrigger_接頭辞を付ける）。
  // ⚠ 現状エンジンは進化元/テイマーの下からの破棄にしか対応していないため、
  // 手札/トラッシュ/セキュリティ/デッキ/リンクカードを選んでも保存はできるが動作しない
  triggerFromZones?: string[];
  triggerFromZonesOp?: 'or' | 'and';
  // 「原因」: どのトリガーでも使える汎用フィールド。「誰が（消滅/破棄等）したか」は
  // 発動主体(triggerSubject。トリガーごとに分けたい場合はtriggerSubjectByCode)で表現する
  // （self=このデジモン/own=自分のデジモン/opp=相手のデジモン/both=両方＝他のデジモン）。
  // これとは別に「何が原因で（誰によって）発生したか」をここで表す。未指定なら原因を問わない。
  // 例:「このデジモンがバトルで相手のデジモンを消滅させたとき」(trigger=on_destroy)
  //  → triggerSubject='opp'（相手が消滅した）+ destroyCause='battle' + destroyCauseSubject='self'（原因はこのデジモン）
  // 例:「自分のテイマーの下のカードが効果で破棄されたとき」(trigger=when_evo_discard)
  //  → triggerSubject(またはtriggerSubjectByCode)='own_tamer_stack' + destroyCause='effect' + destroyCauseSubject='own'
  // JSONでは step.cause / step.cause_subject として出力する。
  // エンジン実装済み（effect-engine.js: bs._lastDestroyCause）。on_destroy（消滅）と
  // when_evo_discard（進化元/テイマーの下の破棄）の両方で原因追跡・判定に対応済み。
  // バトル起因の消滅は、通常の勝敗（相打ち/道連れ含む）では実際に勝ったカードまで正確に
  // 追跡しており、destroyCauseSubject='self'（このカードが直接の原因）も正しく判定できる。
  // ただし一部の特殊keyword（衝突の自滅・セキュリティデジモンとのバトル）は原因カードを
  // 追跡しておらず、'self' が 'own'（自分側が原因）へフォールバックする。
  // when_opp_rest等その他の反応系トリガーも、_fireSidedReactionTriggers経由のものは
  // 同じ仕組みで判定されるが、原因情報（bs._lastDestroyCause）は現状destroy/discard系の
  // アクション実行時にしかセットされないため、それ以外のイベントでは常に「原因なし」扱いになる
  destroyCause?: CauseCode;
  destroyCauseSubject?: string;
  // 「破棄」トリガーの［する］［される］を画面で選んだ値（保存はしない。保存の形は原因で表す）。
  // 未設定なら原因（効果で＋原因の対象「自分」）から推し量る（12/8: 原因選択で「効果で」を選ぶと［する］に変わっていた）
  discardMode?: 'do' | 'done';
  // 原因の「どの効果で」（destroyCause が効果で のときだけ意味を持つ）。キーワード（≪デジバースト≫等）や
  // タイミング（【メイン】【進化時】等）で、原因になった効果を絞り込む。両方指定したら両方満たすとき。
  // 例: P-032「このデジモンが発揮した【デジバースト】で」→ destroyCause='effect' + destroyCauseSubject='self'
  //   + destroyCauseEffect={ keyword: 'digiburst' }。JSON では step.cause_effect（エンジン未対応）
  destroyCauseEffect?: { keyword?: string; trigger?: string };
  // 原因〔バトルで〕のとき「相打ちは除く」（バトルの相手＝原因のデジモンが残ったときだけ。P-090「自分のデジモンが
  // バトルで相手のデジモンだけを消滅させたとき」）。JSON では step.cause_survived:true
  destroyCauseSurvived?: boolean;
  // トリガーごとに発動ターン（自分/相手/お互い）を個別設定したい場合に使う
  // （例:「登場時」は無条件、「相手のメインフェイズ開始時」だけ相手ターン限定、
  // のように同じブロック内で異なる発動ターンを混在させたいケース）。
  // キーはtriggers[]内のイベント系トリガーコード（on_play等。timing系ファミリーの
  // バリアントコードは対象外＝発動ターンは元々コード自体に自分/相手/お互いが
  // エンコードされているため不要）。値: 'self'=自分のターンのみ / 'opp'=相手のターンのみ /
  // 'any'=どちらでも（無条件）。エントリが無いトリガーは triggerConditions（共有）に従う
  triggerTimingByCode?: Record<string, 'self' | 'opp' | 'any'>;
  // トリガーごとに発動主体（自分/相手/このデジモン等）を個別設定したい場合に使う
  // （例:「相手のデジモンがレストしたとき」(発動主体=相手) か「自分のテイマーの下のカードが
  // 破棄されたとき」(発動主体=自分のテイマー+位置=下) を1ブロックでORしたい場合、両トリガーで
  // 必要な発動主体が異なるため、共有の triggerSubject 1つでは表現できない）。
  // キーはtriggers[]内のトリガーコード、値はtriggerSubjectと同じコード体系の文字列
  // （splitStackSuffix/joinStackSuffixで位置サフィックスも付与可）。
  // エントリが無いトリガーは triggerSubject（共有）に従う。
  // JSONでは、発動タイミング（triggerTimingByCode）が同じであれば、発動主体が異なる
  // トリガー同士も1つのstepへ統合され、差分は step.subject_by_code として出力される
  // （trigger_conditionsが同じ他のトリガーとまとめて"a,b"のような結合キーになる）。
  // エンジン側は「今どのトリガーコードをスキャンしているか」を知っているため、
  // 該当コードのsubject_by_codeを優先して解決する（groupTriggersByTiming参照）。
  // ⚠ 再読み込み時: subject_by_codeを持つstepは1ブロックへ正しく復元されるが、UI上の
  // 「トリガーごとに発動主体を個別設定」チェック状態の完全な往復はtriggerSubjectByCode
  // フィールド経由で行われる
  triggerSubjectByCode?: Record<string, string>;
  // トリガーごとに「原因」（バトルで/効果で）を個別設定したい場合に使う（triggerSubjectByCodeの
  // 原因版）。例:「相手がレストしたとき」か「自分のテイマーの下のカードが効果で破棄された
  // とき」を1ブロックでORする場合、前者には原因の概念が無く、後者だけ「効果で」を明示したい
  // ケース。キーはtriggers[]内のトリガーコード、値はdestroyCauseと同じ'battle'|'effect'。
  // エントリが無いトリガーは原因チェックなし（destroyCause共有フィールドは使わず、
  // このフィールドを使うブロックではdestroyCauseは無視される）。
  // JSONでは step.cause_by_code として出力する
  triggerCauseByCode?: Record<string, CauseCode>;
  triggerCauseSubjectByCode?: Record<string, string>;
  conditions?: ConditionPair[]; // 0〜N個の条件（self や全体状況に対するゲート）
  // 複数条件の結合方法。既定'and'=全部満たす／'or'=いずれか1つ満たす。
  // JSON では conditions.length>=2 のときだけ step.condition_op:'or' として出力する
  conditionsOp?: 'and' | 'or';
  // 「(Lv4以下 AND 名前クロノモン) OR 特徴TS」のようなAND内包のOR（複合条件）用の条件チェーン。
  // 設定されていれば conditions/conditionsOp より優先される。
  // JSON では単一セグメントならcondition/when/extra_conditionsへ畳み込み、複数セグメント
  // （真の複合OR）ならstep.condition_chainとして出力する。
  // ⚠ エンジン未対応（block.conditions＝「発動条件」はrunOneAction内の個別アクション
  // ケースごとに分散してcondition/when/extra_conditionsを読んでおり、単一の共通評価経路が
  // 無いため。保存はできるが複数セグメント使用時は動作しない）
  conditionsChain?: ConditionChainEntry[];
  costs?: CostStep[]; // 0〜N個のコスト（〜することで）
  // ≪デジバーストN≫（このデジモンの進化元をN枚破棄することで、以下の効果を発揮する）。
  // 「以下の効果」はこのブロックのアクション欄で設定する。JSON では step.cost の先頭に
  // {action:'cost_digiburst', value:N} として保存する（エンジンは既存の cost_digiburst で処理）
  digiburst?: number | string;
  // コストを払ったあとで判定する条件（「〜することで、〜なら、〜する」の「〜なら」）。
  // 発動条件（conditions）はコストより前に判定されるのに対し、こちらはコストを支払い終えた時点で判定し、
  // 満たさなければ効果本体だけ行わない（コストは支払ったまま）。複数指定はAND。
  // JSON では step.post_cost_condition（1件なら文字列、2件以上なら配列）。エンジン対応済み
  postCostConditions?: ConditionPair[];
  duration?: string;
  action?: string;
  value?: number | string;
  target?: string; // 'self' | 'own:1' | 'opponent:all' 等
  // 追加対象（対象1に加えて2体目以降の当事者を自由に追加できる。例:「バトルする」で
  // 「自分の他のデジモン1体と相手のデジモン1体を戦わせる」→ target='other_own:1',
  // extraTargets=[{target:'opponent:1'}]）。各要素は対象1と同じコード体系のtargetと、
  // 任意の対象の条件（targetFilterと同じ意味・同じ変換）を持てる。
  // JSON では step.targets（{target, filter?}[]）に serialize。
  // ⚠ エンジン未実装（要実装）
  extraTargets?: ExtraTarget[];
  // 登場/使用/進化/リンク（BUILTIN_FROM_ZONE_ACTIONS）専用: 対象が「このカード」自身の
  // ときは通常の「アクションの対象数」欄が非表示になるため、代わりに取得元エリア
  // （手札/進化元等）から何枚選ぶかをここで指定する。例:「進化元から特徴セイバーズを
  // 持つデジモンカード1枚を、このカードにリンクできる」の"1枚"部分。
  // JSONでは step.count として出力（アセンブリ等のkeywordCountと同じ出力先）。
  // ⚠ エンジン側は現状 link 等のfrom-zone選択を1枚固定でハードコードしており、
  // この値を未参照（要実装）
  fromCount?: number | string;
  // fromCountの意味（省略時は'eq'＝ちょうどN枚）。'le'＝N枚まで（0〜N枚の範囲で好きな枚数）。
  // JSONでは step.count_quant として出力。⚠ エンジン未対応（fromCount同様、要実装）
  fromCountQuant?: 'eq' | 'le';
  keyword?: string;
  // 選んだキーワードの辞書側hasNamedParam=trueのときのみ出現する「対象」の絞り込み条件。
  // 発動条件と同じボタン配列(特徴/名称/記述/Lv等)+AND/ORで組み立てる。JSON自体には
  // 出力せず、保存時にrecipeTemplate内のcond_designated_nameが現れるstepの
  // condition/when/extra_conditions/condition_opを、これで丸ごと置き換えるためだけに使う
  // （エディタ内限定の値）
  keywordParamConditions?: ConditionPair[];
  keywordParamConditionsOp?: 'and' | 'or';
  // keywordParamConditionsのAND内包OR版条件チェーン（KeywordEntry側と同じ⚠エンジン未対応）
  keywordParamConditionsChain?: ConditionChainEntry[];
  // アセンブリ等、絞り込んだカードを何枚使うか（keywordEntries[0].count のミラー。
  // 省略時は1枚として扱う想定）。JSONへは p.count / step.count として出力する
  keywordCount?: number | string;
  // 「対象」の絞り込み条件＋枚数を複数組指定する場合（keywordEntries[0].designatedGroups
  // のミラー）。2組以上あればこちらを優先し、上の keywordParamConditions*/keywordCount は
  // 無視される
  keywordDesignatedGroups?: DesignatedGroup[];
  // 全グループ共通の絞り込み条件（keywordEntries[0].commonConditions のミラー）
  keywordCommonConditions?: ConditionPair[];
  keywordCommonConditionsOp?: 'and' | 'or';
  // keywordCommonConditionsのAND内包OR版条件チェーン（KeywordEntry側と同じ⚠エンジン未対応）
  keywordCommonConditionsChain?: ConditionChainEntry[];
  // 複数キーワード選択（パッシブ/キーワード付与 共通）。1件のブロックで複数のキーワードを
  // 同時に持たせたい場合（例: 進化元効果で【貫通】【分離】を両方常に持つ）に使う。
  // これが1件以上あればこちらを優先し、上の keyword/value/keywordParamConditions*は
  // 無視される（後方互換のためkeyword単体のブロックも引き続き動作する）。
  // 保存時、passiveは配列の各要素をそのまま1件ずつ container.passive に積む。
  // grant_keyword(_to)は1件目を通常のstepに、2件目以降は「同じ対象に付与」するため
  // target:'same_target'（single-target選択時のみ）の独立stepとして同じtrigger配列に積む
  keywordEntries?: KeywordEntry[];
  // 単一キーワード時のモード（KeywordEntry.mode と同じ。JSON では p.keyword_mode）
  keywordMode?: string;
  // 単一キーワード時の色（KeywordEntry.colors と同じ。JSON では p.colors）
  keywordColors?: string[];
  // trigger==='passive' 専用:「〇〇の間、[キーワード]を得る」のような条件付きパッシブ用。
  // ブロック内の全keywordEntriesに共通で適用され、JSONへは各passiveエントリの
  // p.gate（条件文字列配列・AND）/p.gate_op/p.gate_chainとして出力する。
  // ⚠ エンジン未実装（保存はできるが、まだどのpassiveフラグ処理もgateを参照・評価しない）
  passiveGate?: ConditionPair[];
  passiveGateOp?: 'and' | 'or';
  passiveGateChain?: ConditionChainEntry[];
  // memory_plus 専用:「メモリー+Nする。このターン終了時、メモリーを-Nする。」
  // true のとき JSON へ step.revert_at_turn_end:true を出力する
  revertAtTurnEnd?: boolean;
  // immune_effects 専用（action==='immune_effects'の時のみ意味を持つ）:「相手の効果を
  // 受けない」の対象範囲。省略/'' = 相手の効果全て（デジモン/テイマー/オプション問わず）。
  // 'digimon' = 相手の「デジモン」の効果のみ / 'option' = 相手の「オプション」の効果のみ。
  // JSONへは指定時のみ step.source_type:'digimon'|'option' として出力する。
  // ⚠ 現状どちらもエンジン未対応（hasActiveImmuneEffectsの呼び出し元がeffectSourceTypeを
  // 渡していないため、保存はできるが絞り込みは機能せず常に相手の効果全てをブロックする）
  // 'tamer'＝テイマーの効果のみ / 'declared'＝declare_category で宣言したカテゴリーの効果（LM-020）
  // 'dedigivolve' ＝「【退化】の効果を受けない」（P-162）
  immuneCardType?: 'digimon' | 'tamer' | 'option' | 'declared' | 'dedigivolve' | '';
  // summon 専用:「このカードをコストを支払わずに登場させる」（テイマーのセキュリティ効果等）
  // true のとき JSON へ step.cost_free:true を出力する。対象は 'self' / 'self_card' のとき有効
  costFree?: boolean;
  // 登場/進化等の「進化コストNで進化できる」（増減ではなくコストそのものを指定）。JSON では fixed_cost:N。
  // 指定中は value（増減）は出力しない。'' は「指定」を選んで数値が未入力の状態（エディタ内のみ）
  fixedCost?: number | string;
  // 「このターン終了時、〜する」（例: P-029「そうしたとき、このターン終了時このデジモンを消滅させる」）。
  // この効果をすぐには実行せず、このターンの終了時に実行する。JSON では at_turn_end:true（エンジン未対応）
  // true＝お互い（次に来るターン終了時）/ 'own'＝自分のターン終了時 / 'opp'＝相手のターン終了時（JSON も "own"/"opp"）
  atTurnEnd?: boolean | 'own' | 'opp';
  // 「その後」の効果を、効果1のコストを支払ったときだけ行う（例: P-087「このテイマーをレストさせることで、
  // Aなら〜。Bなら〜」の「Bなら〜」）。JSON では requires_prev_cost:true
  requiresPrevCost?: boolean;
  // evolve 専用:「進化条件を無視して進化させる」（公式8-1-2-2）。JSON では step.ignore_evolve_condition:true
  // （例: 雷霆の覚醒 BT26-097「そのデジモンを…『ユピテルモン』に進化条件を無視して進化できる」）
  ignoreEvolveCondition?: boolean;
  // summon_from_trash 専用:「この効果で登場したデジモンの【登場時】効果は発揮しない」
  // true のとき JSON へ step.skip_on_play:true を出力する
  skipOnPlay?: boolean;
  // 登場系アクション:「レスト状態で登場させる」。JSON では step.enter_suspended:true
  enterSuspended?: boolean;
  // 「〜をオープンしてデッキの上に戻す」等の「オープンして」（相手に見せてから行う）。JSON では step.reveal:true
  // （手札/デッキ等の見えないカードを公開する演出。⚠ エンジン未対応＝戻す等の処理自体は動く）
  reveal?: boolean;
  // 「〜できる」= 任意効果。true のとき JSON へ step.optional:true を出力する。
  // エンジンは発動前に「発動しますか？」の確認ダイアログを挟む（未指定/falseは強制効果）
  optional?: boolean;
  // 任意（相手が選ぶ）:「相手は自身のセキュリティを上から1枚破棄できる」（ルーチェモン BT18-034）＝するかどうか（と、どのカードにするか）を
  // 相手が選ぶ。JSON では step.optional_by:'opponent'。optional:true は「自分が選ぶ」の意味で使うので付けない（エンジンは12/31に対応）
  optionalBy?: 'opponent';
  // 効果発動ポップアップ（確認ダイアログ/アナウンス演出）に表示するテキストの明示指定。
  // 空欄なら効果テキストから自動抽出（該当トリガー部分を推測）にフォールバックする。
  // JSON では step.display_text を出力する
  displayText?: string;
  // true のとき、このステップの効果発動ポップアップ自体を表示しない
  // （任意効果の確認ダイアログには影響しない。強制効果のアナウンス演出のみ省略）
  // JSON では step.no_announce:true を出力する
  noAnnounce?: boolean;
  // 演出の枠色・演出タイプの明示指定。空欄ならアクションコードの命名パターンから
  // 自動推測される（例: dp_plus→緑、destroy→赤 等）。特定のカードだけ演出を変えたい
  // 場合の上書き用オプション。JSON では step.frame_color / step.visual_type を出力する
  frameColor?: string;
  visualType?: string;
  fromZones?: string[]; // アクションの取得元エリア（'hand' / 'trash' / 'deck' 等）。複数指定可。JSON では step.from
  fromZonesOp?: 'or' | 'and'; // 複数取得元の結合演算子（既定は 'or'）
  // 取得元エリア（fromZones）がどちらのプレイヤーのものか（未指定=自分/相手どちらでも）。
  // JSON では step.from_owner ('self'/'opponent') に serialize
  fromZoneOwner?: 'self' | 'opponent';
  // 置くカード（📥）が「〇〇（場所）のこのカード」＝'self_card'（ST23-15 バトルエリアのこのカード）／「自分の他の」＝'other'。JSON は from_card
  fromCard?: 'self_card' | 'other';
  // 【〇〇が増えたとき】(trigger:'when_deck_increase') 専用: どのゾーンが増えたときに
  // 発火するか。fromZones/fromZonesOpと全く同じ形・同じUIを使い回す（複数選択可）。
  // JSON では step.zone_increase（1件→string / 2件以上→array + zone_increase_op）
  zoneIncrease?: string[];
  zoneIncreaseOp?: 'or' | 'and';
  // 取得元エリアに「進化元」(evo_source) を含む場合のみ有効: どのデジモンの進化元から探すか。
  // 'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし（絞り込まない）
  // JSON では step.evo_source_owner に serialize
  evoSourceOwner?: 'self' | 'other';
  // 進化元の対象が自分/相手/他のとき、デジモンかテイマー（テイマーの下）か。JSON: evo_source_card_type（未指定=区別しない）
  evoSourceCardType?: 'digimon' | 'tamer';
  // 進化元の対象が「このデジモン」以外のとき: どのカードの進化元か（「自分の『ラグナモン』の進化元」等）。JSON: evo_holder_filter
  evoHolderFilter?: ConditionPair[];
  evoHolderFilterChain?: ConditionChainEntry[];
  // 取得元エリアに「リンクカード」を含む場合のみ有効: どのデジモンのリンクカードから探すか。
  // 'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし。
  // JSON では step.linked_owner に serialize
  linkedOwner?: 'self' | 'other';
  // 取得元エリアに「セキュリティ」/「進化元」を含む場合のみ有効: それぞれ積み重ね順の
  // 上/下どちらから見るか（未指定=絞り込まない）。JSON では
  // step.security_position / step.evo_source_position に serialize
  securityPosition?: 'top' | 'bottom';
  evoSourcePosition?: 'top' | 'bottom' | 'select';
  // 取得元エリアに「デッキ」を含む場合のみ有効: デッキの上/下どちらから取得するか
  // （未指定=絞り込まない）。JSON では step.deck_source_position に serialize。
  // deckPosition（「〇〇に置く」の置き先位置。別概念）とは名前を分けて区別する
  deckSourcePosition?: 'top' | 'bottom';
  // 「～ごとに」倍率設定。perRef を数えて value × floor(count / perCount) を計算
  perCount?: number;  // N体ごとの N（'1体ごと' なら 1）
  perRef?: string;    // カウント対象 subject ('own_digimon' / 'opp_digimon' / 'own_hand' 等)
  perRefStateCond?: ConditionPair; // 状態を表す単一条件（cond_self_rest / cond_no_evo 等）
  perRefFilter?: ConditionPair[]; // カウント時の追加フィルタ（色/タイプ/特徴/Lv 等）
  // perRefFilterのAND内包OR版条件チェーン。設定されていればperRefFilterより優先。
  // JSON では単一セグメントならstep.ref_filterのフラット形式、複数セグメントなら
  // {or:[...]}形式で出力する（cardMatchesFilterが再帰的にOR評価・エンジン対応済み）
  perRefFilterChain?: ConditionChainEntry[];
  // 'repeat' = N回発動（1枚ごとに1回効果）, undefined = 値×N（既存動作）,
  // 'step' = 基準値(value)はそのままに、1つごとに valueStep を加算する
  //   （EX12-048 セイテンゴクウモン「DP-8000。進化元のLv.5のカード1枚ごとに、このDPマイナス効果の数値-3000」
  //    → value:8000, per_count_mode:'step', value_step:-3000）
  perCountMode?: 'repeat' | 'step';
  // perCountMode==='step' のときの1つあたりの増減値（符号付き）。JSON では step.value_step
  valueStep?: number;
  // perCountMode==='step' で増減するのが「効果の数値」ではなく「対象の上限」のとき、その基準（DP/コスト/Lv）。
  // JSON では step.value_step_cap。対象の条件の「DP合計N以下」「DP N以下」等の N に足す
  // （ST25-05「DP合計7000まで消滅。このデジモンのDP8000ごとに、このDP消滅効果の上限+4000」）
  // 'count' = 対象の数（target の :N）を増減する。「相手のデジモン2体を消滅させる。〜1枚ごとに、消滅させる対数-1」（EX14-062。エンジンは12/31に対応）
  valueStepCap?: 'dp' | 'cost' | 'lv' | 'count';
  // perRef が「直前の効果」（last_action_count / last_action_cards）のとき、どこにあったカードだけを数えるか（複数＝どれか。未指定＝全部）。
  // JSON では step.ref_zone（1つ→文字列、2つ以上→配列）。「この効果で破棄したセキュリティ1枚ごとに」= ref:last_action_count + ref_zone:security（エンジンは12/31に手札・セキュリティ・デッキ・バトルエリアに対応）
  perRefZones?: string[];
  // 数え方。未指定=枚数（既存動作）、'colors'=数えたカードの色の種類の数。
  // JSON では step.ref_count:'colors'（EX12-076 スサノオモン「進化元の色1色ごとに」）。⚠ エンジン未実装
  refCount?: 'colors';
  options?: string[]; // 修飾子コード配列（'ignore_cost' / 'face_down' 等、複数可）
  rules?: MiniStep[]; // ルール = ミニ effect step の配列。serialize 時に main action 毎に翻訳されて step に展開
  // 代替アクション: 「〇〇するか〇〇する」のように複数アクションを OR / AND で結ぶ
  // OR: プレイヤーがメインと alt から1つ選んで実行
  // AND: メイン → alt[0] → alt[1] と順次実行
  altActions?: AltAction[];
  altActionsOp?: 'or' | 'and' | 'then';
  // 付与効果: grant_effect 等で「対象に一時的にトリガー効果を付与する」ためのネスト効果
  // 例: 「自分のデジモン全ては『【アタック時】相手DP-2000』を得る」
  grantedStep?: GrantedStep;
  // 「独自の効果を付与」の中身（カードの効果と同じ編集画面で組む効果ブロック）。JSON では granted_recipe
  // （カードのレシピと同じ形 { トリガー: [step...] }）。あれば grantedStep より優先する
  grantedBlocks?: EffectBlock[];
  extras?: string; // フリー入力 JSON 文字列
  // 新しいアクション専用の項目（ACTION_PARAM_KEYS。cost_kinds / cap_kind 等）。JSON では step のトップレベルにそのまま出す
  actionParams?: Record<string, any>;
  targetFilter?: ConditionPair[]; // アクション対象自身の絞り込み（例:レスト状態のこのデジモン）→ step.filter に serialize
  // アタック（attack）のアタック先の条件（「進化元枚数がそのデジモンより少ない相手のデジモン1体にアタック」ED01-10）→ step.attack_target_filter
  attackTargetFilter?: ConditionPair[];
  // targetFilterのAND内包OR版条件チェーン（「Lv4以下のクロノモン、または特徴TS」等）。
  // 設定されていればtargetFilterより優先。JSON では単一セグメントならstep.filterの
  // フラット形式、複数セグメントなら{or:[...]}形式で出力する（cardMatchesFilterが
  // 再帰的にOR評価・エンジン対応済み）
  targetFilterChain?: ConditionChainEntry[];
  // 効果1の対象の条件を2つ以上選んだときの結合（AND/OR）。'or' なら各条件を { or: [...] } で出力する
  // （レスト状態/アクティブ状態のクイック条件は常にAND＝共通条件として扱う）
  targetFilterOp?: 'and' | 'or';
  // 進化/登場アクション専用。対象＝このカード自身であっても、取得元エリア（手札等）から
  // 選ぶカードの絞り込みは別物（例:「手札の『クロノモン』の記述があるデジモンカード」）
  // なので targetFilter とは別データとして持つ → step.from_filter に serialize
  fromFilter?: ConditionPair[];
  // fromFilterの複数条件の結合方法。'or'時は各条件を単独のfilterに分解しstep.from_filter.or
  // （配列）として出力する（例:「名前がタイタモン」か「特徴がタイタン族」のどちらか）
  fromFilterOp?: 'and' | 'or';
  // fromFilterのAND内包OR版条件チェーン。設定されていればfromFilter/fromFilterOpより優先
  fromFilterChain?: ConditionChainEntry[];
  // 取得元カードの絞り込み専用: 既に指定ゾーンにいる同名カードを除外する
  // （例:「自分のテイマーと同じ名称のカードは登場できない」）。
  // own_tamer=自分のテイマーエリア/own_digimon=自分のバトルエリア/own_any=両方。
  // JSONでは fromFilter と同じstep.from_filterオブジェクトのexclude_same_name_zoneに同居する
  fromExcludeSameNameZone?: 'own_tamer' | 'own_digimon' | 'own_any';
  // アクション辞書の hasDeckPosition=true のアクション専用（例: return_deck）。
  // JSON では step.position ('top'/'bottom') に serialize。'both' はエンジン未対応
  // （'top' 以外は全て下扱いになるため、選ぶと実際は「下」と同じ動作になる）
  deckPosition?: 'top' | 'bottom' | 'both';
  // negate（「効果を発揮」）専用: 対象のどのトリガー効果を発揮できる/できないにするかの指定。
  // 'on_attack'=アタック時 / 'main'=メイン も選べる（「このデジモンの【進化時】効果1つを発揮できる」等）
  // JSON では step.target_trigger に serialize（例: 'on_play'=登場時 / 'on_evolve'=進化時）
  negateTargetTrigger?: NegateTrigger;
  // negate 専用:「発揮する」/「発揮しない（＝無効化）」のどちらか。
  // true のとき JSON へ step.deny:true を出力する（未指定/falseは「発揮する」の意味）
  negateDeny?: boolean;
  // negate で タイミング「メイン」のとき、デュアルカードのどちら側の【メイン】か（JSON: target_as_type）
  negateTargetAsType?: 'digimon' | 'option';
  // app_gattai_evolve / jogress_evolve 専用（trigger がそのどちらかの時のみ意味を持つ）:
  // アプ合体/ジョグレス進化の素材候補スロット一覧。1スロット=1つの必要な個体（名称OR、または色OR+Lv）。
  // 演出が異なるためトリガーコード自体は2つに分けているが、素材の指定形式・UIは共通
  // 例:「エイドモン/サブリモン/スバモンのいずれか2体でアプ合体」
  //   → names単体スロットを3つ並べて fusionPickCount=2（3枚中2枚を満たせばOK）
  // 例:「紫/青Lv5 + 赤/黄Lv5でジョグレス進化」
  //   → colors+lvスロットを2つ並べて fusionPickCount=2（=スロット数なので全スロット必須）
  fusionMaterials?: FusionMaterialSlot[];
  // 同時に使う素材の体数（既定2）。fusionMaterials.length と同じなら全スロット必須(AND)、
  // それより少なければ「いずれかN体」の組合せ判定になる
  fusionPickCount?: number;
  // burst_evolve 専用（trigger==='burst_evolve' の時のみ意味を持つ）:
  // 進化元（進化させたいデジモン）の絞り込み条件。JSON では step.base_conditions[] へ
  // シリアライズされる（trigger_conditions と同じ「文字列配列+op」形式）
  burstBaseFilter?: ConditionPair[];
  burstBaseFilterOp?: 'and' | 'or';
  // burstBaseFilterのAND内包OR版条件チェーン。設定されていればburstBaseFilterより優先。
  // JSON では step.base_conditions_chain へ serialize（エンジン対応済み・_evalTriggerConditionsArray）
  burstBaseFilterChain?: ConditionChainEntry[];
  // burst_evolve 専用: バトルエリアから手札に戻すテイマーの絞り込み条件（＝進化の代替コスト）。
  // JSON では step.tamer_conditions[] へシリアライズされる
  burstTamerFilter?: ConditionPair[];
  burstTamerFilterOp?: 'and' | 'or';
  // burstTamerFilterのAND内包OR版条件チェーン。JSON では step.tamer_conditions_chain へ
  // serialize（エンジン対応済み・_evalTriggerConditionsArray）
  burstTamerFilterChain?: ConditionChainEntry[];
}

// 付与される効果（grant_effect 用のネスト 1ステップ）
// 単純な単一トリガー＋単一アクションの組合せ。複雑な多段付与は extras で対応
export interface GrantedStep {
  trigger: string;                  // 'on_attack' / 'on_play' / 'main' 等
  action: string;
  value?: number | string;
  target?: string;
  duration?: string;
  conditions?: ConditionPair[];
  // conditionsのAND内包OR版条件チェーン。⚠ エンジン未対応（EffectBlock.conditionsChainと同じ
  // 制約。保存はできるが複数セグメント使用時は動作しない）
  conditionsChain?: ConditionChainEntry[];
  options?: string[];
}

// 代替アクション（メインアクションと OR / AND で結合される簡易 step）
export interface AltAction {
  action: string;
  // 新しいアクション専用の項目（ACTION_PARAM_KEYS。cost_kinds / cap_kind 等）。JSON では step のトップレベルにそのまま出す
  actionParams?: Record<string, any>;
  // デッキオープン等のルール（EffectBlock.rules と同じ。効果2以降でも使える。LM-020）
  rules?: MiniStep[];
  // 効果2以降の効果発動ポップアップの表示テキスト（その効果に進むときに出す）。JSONでは step.display_text
  displayText?: string;
  // アクションの値の数え方（EffectBlock.valueMode と同じ）。JSONでは value_mode。⚠ エンジン未実装
  valueMode?: 'all' | 'exact' | 'up_to' | 'until';
  // 見ないで選ぶ（EffectBlock.blindPick と同じ）。JSONでは blind_pick
  blindPick?: boolean;
  // 対象に「このデジモン」も加える（EffectBlock.orSelf と同じ）。JSONでは or_self
  orSelf?: boolean;
  // トークンを登場させる体数（EffectBlock.tokenCount と同じ）。JSONでは token_count
  tokenCount?: number;
  // 進化先＝このカード（EffectBlock.evolveInto と同じ）。JSONでは evolve_into
  evolveInto?: 'self_card';
  // 「〜できない／〜されない」の原因（例:「相手の効果で破棄されない」= effect + opp）。トリガーの原因（destroyCause）とは別。
  // JSON では by_cause（battle/effect/not_battle/not_effect）・by_cause_subject（own/opp/both）
  byCause?: string;
  byCauseSubject?: string;
  // 「効果1と同じ」: 効果1のポップアップで一緒に表示済みとして、この効果では出さない（テキストも書かない）。JSONでは display_same: true
  displaySame?: boolean;
  value?: number | string;
  target?: string;
  // EffectBlock.extraTargetsと同じ（対象1に加えて自由に追加できる2体目以降の当事者）
  extraTargets?: ExtraTarget[];
  // EffectBlock.fromCountと同じ（BUILTIN_FROM_ZONE_ACTIONS+対象「このカード」専用の
  // 取得元エリアからの枚数指定）。JSONではstep.countとして出力
  fromCount?: number | string;
  // EffectBlock.fromCountQuantと同じ。JSONではstep.count_quantとして出力
  fromCountQuant?: 'eq' | 'le';
  // grant_keyword(_to)/grant_effect 専用（効果1のEffectBlockと同じフィールド・同じ変換ルール）。
  // 効果2以降でもキーワード付与/独自効果付与を設定できるようにするため、効果1と同じ形で持つ
  keyword?: string;
  keywordParamConditions?: ConditionPair[];
  keywordParamConditionsOp?: 'and' | 'or';
  keywordCount?: number | string;
  keywordDesignatedGroups?: DesignatedGroup[];
  keywordCommonConditions?: ConditionPair[];
  keywordCommonConditionsOp?: 'and' | 'or';
  // 共通の絞り込み条件のOR設定（EffectBlock.keywordCommonConditionsChain と同じ）
  keywordCommonConditionsChain?: ConditionChainEntry[];
  keywordEntries?: KeywordEntry[];
  grantedStep?: GrantedStep;
  // 「独自の効果を付与」の中身（カードの効果と同じ編集画面で組む効果ブロック）。JSON では granted_recipe
  // （カードのレシピと同じ形 { トリガー: [step...] }）。あれば grantedStep より優先する
  grantedBlocks?: EffectBlock[];
  // 発動可否のみを判定する条件（対象選択のフィルタには使わない・複数指定でAND）。
  // 「〜のとき、代わりに〜する」のように、この代替アクションが自動選択される
  // 条件を表す。メイン側にgateが無く、alt側にgateがあって条件成立していれば、
  // メインの代わりにこちらが自動実行される（ネガモン等）
  gateConditions?: ConditionPair[];
  conditions?: ConditionPair[];
  conditionsOp?: 'and' | 'or';
  // conditionsのAND内包OR版条件チェーン（EffectBlock.conditionsChainと同じ制約・⚠エンジン未対応）
  conditionsChain?: ConditionChainEntry[];
  options?: string[];
  fromZones?: string[];
  fromZonesOp?: 'or' | 'and';
  // 取得元エリア（fromZones）がどちらのプレイヤーのものか（未指定=自分/相手どちらでも）。
  // JSON では from_owner ('self'/'opponent') に serialize
  fromZoneOwner?: 'self' | 'opponent';
  // 置くカード（📥）が「〇〇（場所）のこのカード」＝'self_card'（ST23-15 バトルエリアのこのカード）／「自分の他の」＝'other'。JSON は from_card
  fromCard?: 'self_card' | 'other';
  // 辞書の hasDeckPosition=true のアクション専用（例: return_deck）。JSON では
  // 対応するstep（alt_actions[]の要素、または'then'モード時は独立した後続step）の
  // position ('top'/'bottom') に serialize
  deckPosition?: 'top' | 'bottom' | 'both';
  // 取得元エリアに「進化元」を含む場合のみ有効: どのデジモンの進化元から探すか。
  // 'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし。
  // JSON では evo_source_owner に serialize
  evoSourceOwner?: 'self' | 'other';
  // 進化元の対象が自分/相手/他のとき、デジモンかテイマー（テイマーの下）か。JSON: evo_source_card_type（未指定=区別しない）
  evoSourceCardType?: 'digimon' | 'tamer';
  // 進化元の対象が「このデジモン」以外のとき: どのカードの進化元か（「自分の『ラグナモン』の進化元」等）。JSON: evo_holder_filter
  evoHolderFilter?: ConditionPair[];
  evoHolderFilterChain?: ConditionChainEntry[];
  // 取得元エリアに「リンクカード」を含む場合のみ有効: どのデジモンのリンクカードから探すか。
  // 'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし。
  // JSON では linked_owner に serialize
  linkedOwner?: 'self' | 'other';
  // 取得元エリアに「セキュリティ」/「進化元」を含む場合のみ有効: それぞれ積み重ね順の
  // 上/下どちらから見るか（未指定=絞り込まない）。JSON では
  // security_position / evo_source_position に serialize
  securityPosition?: 'top' | 'bottom';
  evoSourcePosition?: 'top' | 'bottom' | 'select';
  // EffectBlock.deckSourcePositionと同じ。JSONではstep.deck_source_positionとして出力
  deckSourcePosition?: 'top' | 'bottom';
  // 期間・倍率（AND実行時の追加設定）
  duration?: string;
  perCount?: number;
  perRef?: string;
  perRefStateCond?: ConditionPair; // 効果1と同じ意味。JSONではstep.ref_stateに出力
  perCountMode?: 'repeat' | 'step';
  // 効果1と同じ意味（value_step / value_step_cap / ref_count）
  valueStep?: number;
  valueStepCap?: 'dp' | 'cost' | 'lv' | 'count';
  perRefZones?: string[]; // 効果1と同じ意味（ref_zone）
  refCount?: 'colors';
  perRefFilter?: ConditionPair[];
  // perRefFilterのAND内包OR版条件チェーン（EffectBlock.perRefFilterChainと同じ意味・変換）
  perRefFilterChain?: ConditionChainEntry[];
  // 「コスト上限+/-」専用: このAltAction自体は独立したalt_actionsのエントリとして出力せず、
  // 直前の効果（効果1ならblock自身のfilter、効果2以降ならその直前のAltActionのfilter）の
  // filter.cost_le（登場/使用コスト◯以下）へ、value/perCount/perRef/perRefStateCondから
  // 計算したしきい値の増減(cost_le_mod)として埋め込む
  applyCostModToPrev?: boolean;
  // summon/summon_from_trash/evolve/summon_from_evo_source/link 専用（効果1と同じ）。
  // true のとき JSON へ cost_free:true / skip_on_play:true を出力する
  costFree?: boolean;
  skipOnPlay?: boolean;
  enterSuspended?: boolean;
  // 「〜をオープンしてデッキの上に戻す」等の「オープンして」（相手に見せてから行う）。JSON では step.reveal:true
  // （手札/デッキ等の見えないカードを公開する演出。⚠ エンジン未対応＝戻す等の処理自体は動く）
  reveal?: boolean;
  // evolve 専用（効果1と同じ）: 進化条件を無視して進化させる → ignore_evolve_condition:true
  ignoreEvolveCondition?: boolean;
  // 「このターン終了時、〜する」（例: P-029「そうしたとき、このターン終了時このデジモンを消滅させる」）。
  // この効果をすぐには実行せず、このターンの終了時に実行する。JSON では at_turn_end:true（エンジン未対応）
  // true＝お互い（次に来るターン終了時）/ 'own'＝自分のターン終了時 / 'opp'＝相手のターン終了時（JSON も "own"/"opp"）
  atTurnEnd?: boolean | 'own' | 'opp';
  // 「その後」の効果を、効果1のコストを支払ったときだけ行う（例: P-087「このテイマーをレストさせることで、
  // Aなら〜。Bなら〜」の「Bなら〜」）。JSON では requires_prev_cost:true
  requiresPrevCost?: boolean;
  // 登場/進化等の「進化コストNで進化できる」（増減ではなくコストそのものを指定）。JSON では fixed_cost:N。
  // 指定中は value（増減）は出力しない。'' は「指定」を選んで数値が未入力の状態（エディタ内のみ）
  fixedCost?: number | string;
  // negate 専用（効果1と同じ意味）
  negateTargetTrigger?: NegateTrigger;
  negateDeny?: boolean;
  // negate で タイミング「メイン」のとき、デュアルカードのどちら側の【メイン】か（JSON: target_as_type）
  negateTargetAsType?: 'digimon' | 'option';
  // 原因（バトルで/効果で）: cant_destroy等で使う。効果1のdestroyCause/destroyCauseSubjectと
  // 同じ意味。JSONでは対応するstepのcause/cause_subjectとして出力する
  destroyCause?: CauseCode;
  destroyCauseSubject?: string;
  // 対象自身の絞り込み（→ step.filter）・取得元エリアから選ぶカードの絞り込み
  // （→ step.from_filter）。効果1のtargetFilter/fromFilterと同じ意味・同じ変換ルール
  targetFilter?: ConditionPair[];
  // 効果1と同じ意味（step.attack_target_filter）
  attackTargetFilter?: ConditionPair[];
  // 直前の効果の期間・発動条件を引き継ぐ（セッカモン BT27-029「…【ブロッカー】を得て、バトル以外で消滅しない」の後半）。
  // 保存時に直前の効果の duration / condition / when / extra_conditions / condition_op / condition_chain を写し、step.inherit_prev:true を付ける
  inheritPrev?: boolean;
  // inheritPrev のうち、対象だけは引き継がずこのアクションで選ぶ（「【リカバリー+1】し、相手のセキュリティを上から1枚破棄する」）。
  // 保存時は step.inherit_prev:'own_target'（期間・発動条件だけ写す）
  inheritOwnTarget?: boolean;
  // targetFilterのAND内包OR版条件チェーン（EffectBlock.targetFilterChainと同じ意味・変換）
  targetFilterChain?: ConditionChainEntry[];
  fromFilter?: ConditionPair[];
  fromFilterOp?: 'and' | 'or';
  // fromFilterのAND内包OR版条件チェーン（EffectBlock.fromFilterChainと同じ意味・変換）
  fromFilterChain?: ConditionChainEntry[];
  fromExcludeSameNameZone?: 'own_tamer' | 'own_digimon' | 'own_any';
  // コスト（「〇〇することで」発動）。効果1のcostsと同じ意味・同じ変換ルール
  costs?: CostStep[];
  // 「その後」で繋いだこの効果だけを独立して任意にする（例:「DP+3000し、その後
  // そのデジモンでアタックできる」で、DP+3000は強制・アタックだけ任意にしたい場合）。
  // 効果1のoptionalと同じ意味でJSONへstep.optional:trueを出力するが、確認ダイアログを
  // 「ブロック全体でまとめて1回」ではなくこの効果だけ独立させて出すには、エンジン側の
  // 対応（このAltAction由来のstepを実行する箇所を、ブロック全体のisOptional判定から
  // 切り離して個別に確認する）が別途必要（未実装）。JSON上は正しく区別して保存できる
  optional?: boolean;
  // 任意（相手が選ぶ）。EffectBlock.optionalBy と同じ（JSON では optional_by:'opponent'）
  optionalBy?: 'opponent';
  // この効果から「その後」区切りを開始する（例:「AとBをANDで行い、その後CかDのどちらかを
  // 発揮する」でCにだけこれを立てる）。thenBreak:true の効果はそれ以前の効果群から切り離され、
  // 同じトリガー配列内の独立した後続step（continue_on_fail付き＝前段が不発でも必ず発動する）
  // として出力される
  thenBreak?: boolean;
  // 「その後」区切り以降（このthenBreak項目を含むグループ）の組合せ方をAND/ORで個別指定する。
  // 省略時はblock.altActionsOpを引き継ぐ（後方互換）。これにより「効果1・2はAND、
  // その後の効果3・4はOR」のように、区切り前後で異なる結合方法を設定できる
  thenBreakOp?: 'and' | 'or';
  // 直前の効果（OR の選択肢）の続きとして「その後」実行する（例:「・セキュリティを1枚破棄する。
  // その後【リカバリー+1】」の【リカバリー+1】）。JSON では直前の選択肢の中に
  // alt_actions（alt_actions_op:'and'）として入れ子で保存する。⚠ エンジン未実装
  chainPrev?: boolean;
  // 効果1の「＋ 一緒に行う」で選んだ効果（「1ドローし、メモリー+1」のメモリー+1）。動作は AND の効果2と同じで、
  // エディタでは効果2のタブに出さず効果1の中の行として表示する。JSON では alt_actions[].bundle:true（エンジンは読まない）
  bundle?: boolean;
  // 読込時の一時データ（入れ子の続きの効果。stepToBlock の最後で chainPrev の効果として展開する）
  _chainNext?: AltAction[];
}

// グループ内条件の1エントリ。1エントリの中に複数条件を入れるとその中はAND。
// opは「直前のエントリとどう繋ぐか」（先頭エントリは無視）。
// and=直前の式にこのエントリをAND合成（同じ区間に留まる）/ or=ここで新しい区間を開始し、
// 以降のand条件はこの新区間に積まれる（標準的な「ANDがORより優先」の積和評価）。
// 例: [色紫][先頭] → [名前レイヴモン][and] → [特徴鳥][or]
//   = (色紫 AND 名前レイヴモン) OR 特徴鳥
export interface ConditionChainEntry {
  conditions: ConditionPair[];
  op?: 'and' | 'or';
}

// MiniStep.designatedGroups 専用: 通常のDesignatedGroup（条件+枚数）に加えて、
// グループごとに異なる置き先（action）を持たせられる。例:「1枚を手札に加え、
// 1枚をセキュリティの上に置く」を1ルール行の中の2グループとして表現する。
// action/deckPosition/optionsを省略した場合はルール本体（MiniStep側）の値を使う
export interface RuleGroup extends DesignatedGroup {
  action?: string;
  deckPosition?: 'top' | 'bottom' | 'both';
  // 「進化元の下に置く」のどのデジモンの下か（MiniStep.placeTarget と同じ）
  placeTarget?: string;
  placeTargetConditions?: ConditionPair[];
  placeTargetFilterRaw?: Record<string, any>;
  options?: string[];
  // 1条件ずつAND/ORを選びながら追加する統一UI用（設定されていればconditionsより優先）。
  // 「ANDがORより優先」の標準的な積和評価で filter.or を組み立てる
  conditionChain?: ConditionChainEntry[];
}

// MiniStep.actionKinds で使う「登場/使用/進化」の種別コード
export type RuleActionKind = 'summon' | 'use' | 'evolve';

// ルール = メインアクションに紐づく「ミニ effect step」
// 構造はメインの effect step と同じだが、編集 UI ではコンパクト表示
// recipe.ts で メインアクション毎の翻訳ルール (B方式) に従って既存 JSON 形式へ変換される
export interface MiniStep {
  action: string;                   // アクション (dict.actions から)
  target?: string;                  // 対象 (TARGETS から、任意)
  type?: string;                    // タイプ（デジモン / テイマー / オプション / 全カード = ''）
  value?: number | string;          // 値（枚数 / variant コード / 'all' / 任意の文字列）
  conditions?: ConditionPair[];     // フィルタ条件（複数 AND）
  // 条件どうしを AND/OR でつなぐとき（「「X抗体」か特徴「クロニクル」を持つカード1枚」）: 2つ以上あれば conditions の代わりに使う。
  // 先頭の op は無視。AND がつなぐ区間をまとめ、OR で区切る（積和）。JSON では selections[].filter.or ＋ or_chain:true（読込で戻すための印）
  conditionChain?: ConditionChainEntry[];
  options?: string[];               // 修飾子コード配列（'face_down' 等）
  // 「残ったカード全てに対して」フラグ。例: deck_open 時は return_to の指定として解釈される
  isRemaining?: boolean;
  // 「〇〇に置く」(PLACE_ZONE_MAP。action が place_on_security_top/place_under_tamer/
  // place_under_digimon 等のとき) 専用: 上/下/下か上。ruleTranslator が
  // selections[].position（無指定時は従来通りアクションコード自体で決定）に反映する
  deckPosition?: 'top' | 'bottom' | 'both';
  // 「進化元の下に置く」(place_under_digimon) 専用: どのデジモンの下に置くか。
  // 'self'＝このデジモン / 'own'＝自分のデジモン / 'own_tamer'＝自分のテイマー / 'own_card'＝自分のデジモンかテイマー。
  // JSON では selections[].place_target（未指定＝従来通り）
  placeTarget?: string;
  // 置き先（自分のデジモン／テイマー）の条件（他の条件と同じ形）。JSON では selections[].place_target_filter（対象の条件と同じ filter）。
  // 「特徴『グローイングドーン』を持つ自分のテイマーの下に裏向きで置く」。12/8 エディタのみ・エンジン未対応
  placeTargetConditions?: ConditionPair[];
  // 読込で条件に戻せなかった place_target_filter（そのまま保存し直す）
  placeTargetFilterRaw?: Record<string, any>;
  // 1つのルールの中に「条件＋枚数」の組を複数持たせたい場合（例:「特徴TBを持つカード1枚と、
  // 緑のカード1枚」、さらにグループごとに置き先を変えて「1枚を手札に加え、1枚を
  // セキュリティの上に置く」）に使う。指定時は conditions/value の代わりにこちらを使い、
  // グループの数だけ selections[] を積む（grant_keyword等のdesignatedGroupsと同じ仕組み）。
  // 空/未指定時は従来通り conditions + value の単一条件として扱う
  designatedGroups?: RuleGroup[];
  // 全グループ共通の絞り込み条件（designatedGroupsが2件以上のときのみ意味を持つ）
  commonConditions?: ConditionPair[];
  commonConditionsOp?: 'and' | 'or';
  // designatedGroups同士の結合方法。'and'（既定・従来通り）= 各グループが別々に
  // その枚数分の選択肢を積む（「Aを1枚とBを1枚」の加算）。
  // 'or' = 全グループの条件をORで束ね、1つの選択肢として扱う（「AかBのどちらかを満たす
  // カード合計N枚」）。'or'時は枚数(count)・アクション・置き先は先頭グループ
  // （無指定ならルール本体）の値を共有し、2つ目以降のグループは条件のみが意味を持つ
  groupsOp?: 'and' | 'or';
  // 各グループのアクション/置き先が「共通（ルール本体のアクションを使う）」か
  // 「グループごとに異なる」かの表示切り替え用フラグ（UIの見た目の切り替えが主目的）。
  // true = 共通（各グループのaction/deckPosition/optionsは無視しルール本体を使う。
  //        グループ側の個別アクションUIは非表示）
  // false = グループごとに異なる（ルール本体のアクションUIを非表示にし、各グループの
  //        アクションUIのみ表示。ただし各グループのaction未指定時はルール本体に
  //        フォールバックする既存挙動はそのまま）
  // undefined = 未選択（両方のUIを表示。従来通りの後方互換表示）
  groupsShareAction?: boolean;
  // 「登場/使用/進化」を複数自由に組み合わせる特殊枠。指定時（1件以上）は action フィールドの
  // 代わりにこちらを使う。⚠ エンジン未対応（保存はできるが動作しない）
  actionKinds?: RuleActionKind[];
  // actionKinds指定時のみ: 支払うコストの増減（例: -3 =「支払うコスト-3で登場/使用できる」）・
  // コストを支払わない・任意（「できる」）。JSONでは selections[] の
  // {destination:'play', play_kinds, cost_delta, cost_free, optional} として出力する
  costDelta?: number | string;
  costFree?: boolean;
  optional?: boolean;
}

export interface CardData {
  cardNo: string;
  name: string;
  type?: string;
  color?: string;
  lv?: string;
  effectText?: string;
  evoText?: string;
  securityText?: string;
  recipe?: string; // 既存レシピ JSON 文字列
}

export interface DictEntry {
  code: string;
  kind: string; // 'trigger' | 'condition' | 'action' | 'keyword' | 'option' | 'duration' | 'target' | 'section' | 'limit'
  label: string;
  // アクション/キーワード のときのみ使う仕様欄
  visualType?: string;      // 演出タイプ（'数値ポップアップ' 等）
  visualCode?: string;      // 演出コード（'popup_plus' 等）
  autoManual?: string;      // '自動' | '手動' | '自動（対象選択は手動）' 等
  manualDesc?: string;      // 手動操作の説明
  frameColor?: string;      // 枠色
  valueLabel?: string;      // 数値の意味
  description?: string;     // ルール説明（キーワード公式テキスト等）
  isPassive?: boolean;      // キーワードが passive flag として動作するか
  logicCode?: string;       // ロジック alias: 既存実装済アクションのコード
  // アクション辞書専用: このアクションが選ばれたとき、レシピエディタで「+ ルール」ボタンを表示する
  // ルール = アクションに紐づく追加 effect step（selections/return_to 等を組み立てる）
  allowsRules?: boolean;
  // アクション辞書専用: 「位置」(上から/下から/選んで) のサブプルダウンを表示する
  // 例: code='security_trash' + hasPositionVariant=true → 位置pulldownで _top/_bottom/_select を選ぶ
  // 保存時のJSON action コード = base + '_top' / '_bottom' / '_select' に自動結合
  hasPositionVariant?: boolean;
  // アクション辞書専用: このアクションを選んだとき、レシピエディタで「場所」(取得元エリア =
  // 手札/トラッシュ/デッキ/セキュリティ/進化元) ボタンを表示する。例: summon / bounce
  hasFromZones?: boolean;
  // アクション辞書専用: このアクションを選んだとき、レシピエディタで「上/下」ボタン
  // (デッキに戻す位置等) を表示する。hasPositionVariant とは別物:
  // アクションコード自体は変えず、block.deckPosition ('top'/'bottom'/'both') → step.position
  // というフィールドで表現する（例: return_deck）。'both'（両方選択=どちらか選んで）は
  // エンジンが step.position の値を 'top' 以外は全て「下」として扱うため未対応
  hasDeckPosition?: boolean;
  // アクション辞書専用（コストのみ）: このアクションを選んだとき、コストエディタで
  // 「裏向き/表向き」ボタンを表示する。既存の options コード 'face_down' を
  // CostStep.options に書き込む（例: place_under_tamer「テイマーの下に置く」）
  hasFaceOption?: boolean;
  // アクション辞書専用: このアクションを選んだとき、レシピエディタで「する/できない」トグルを
  // 表示する。「できない」を選んだ場合、実際に保存されるアクションコードはこのコードに切り替わる
  // （例: code='rest' + cantActionCode='cant_rest'）。空欄なら「する/できない」表示なし
  cantActionCode?: string;
  // キーワード辞書専用: このキーワードの実体となるレシピ（EffectBlock[]をJSON文字列化したもの）。
  // カード側はこのレシピをベタ展開せず、常にキーワードの「コード」参照のみを保存する
  // （passive:[{flag}] / grant_keyword+keyword）。実際の展開はゲームエンジン側が、
  // 対戦中にキーワード辞書（このrecipeTemplate。data/cards.json同梱のkeywords経由で取得）を
  // 見に行って行う。エンジンが未対応の出来事（アクティブフェイズ開始時等）しか表現できない
  // キーワードは、これを空欄のままにする
  recipeTemplate?: string;
  // キーワード辞書専用: このキーワードを選ぶと、カード側に「対象」の絞り込み条件欄が出現する。
  // 組み立てた条件一式はカード側のstepに designated として保存され（recipeTemplateの中身は
  // 置き換えない）、recipeTemplate内のcond_designated_name（プレースホルダー条件）を持つstepの
  // 条件一式への置き換えは、ゲームエンジンが実行時に行う（例:「分離」の「指定のリンクカード」等、
  // キーワードごとにカードで対象が異なる場合に使う）
  hasNamedParam?: boolean;
  // トリガー辞書専用: このトリガーの発動主体（自分/相手/両方）に、デジモン/テイマー/カード等の
  // 種別区別が存在しない（例:「デッキが増えたとき」「セキュリティが減ったとき」のようなゾーン系
  // イベント）。スプシ「種別なし」列に "1"/"true" 等が入っていれば true。
  // trueのとき、レシピエディタの発動主体エディタで「デジモン/テイマー」種別ボタンを表示しない
  noSubjectType?: boolean;
}

// コスト1ステップ（〇〇することで...の "〇〇する" 部分）
export interface CostStep {
  action: string;
  // 条件ごとに枚数を分ける（「自分の手札の『エクスブイモン』と『スティングモン』1枚ずつをデッキの下に戻すことで」）。
  // ルールの designatedGroups と同じ形。JSON では step.cost[].designated_groups（⚠ エンジン未対応）
  designatedGroups?: DesignatedGroup[];
  value?: number | string;
  target?: string;
  // コスト対象の絞り込み条件（例: 進化元のLv.6のデジモンを手札に戻す → cond_lv:6）
  conditions?: ConditionPair[];
  conditionsOp?: 'and' | 'or';
  // 「(Lv4以下 AND 名前クロノモン) OR 特徴TS」のようなAND内包のOR（複合条件）を組みたい場合の
  // 条件チェーン。設定されていれば conditions/conditionsOp より優先される
  // （デッキ内カード検索のグループ条件チェーンと同じ「OR区切りでAND区間をまとめる積和評価」）。
  // JSON では step.cost[].condition_chain（segments配列）に serialize
  conditionChain?: ConditionChainEntry[];
  // コスト対象の取得元エリア（'evo_source' / 'hand' / 'trash' 等）。複数指定可
  fromZones?: string[];
  fromZonesOp?: 'or' | 'and';
  // 取得元エリア（fromZones）がどちらのプレイヤーのものか（未指定=自分/相手どちらでも）。
  // 「進化元」/「重ねられているカード」/「リンクカード」のときはevoSourceOwner/linkedOwnerで
  // 「他のデジモン」を選んだ場合にのみ意味を持つ（それ以外はそちらの欄で「誰の場所か」が
  // 自明なため使わない）。JSON では step.cost[].from_owner ('self'/'opponent') に serialize
  fromZoneOwner?: 'self' | 'opponent';
  // 置くカード（📥）が「〇〇（場所）のこのカード」＝'self_card'（ST23-15 バトルエリアのこのカード）／「自分の他の」＝'other'。JSON は from_card
  fromCard?: 'self_card' | 'other';
  // 上/下（デッキに戻す/セキュリティに置く 用）。JSON では step.cost[].position に serialize。
  // 'both' はエンジン未対応（'top' 以外は全て「下」/常に「上」扱いになる）
  deckPosition?: 'top' | 'bottom' | 'both';
  // 取得元エリアに「進化元」/「重ねられているカード」を含む場合のみ有効: どのデジモンの
  // 進化元から探すか。'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし。
  // JSON では step.cost[].evo_source_owner に serialize
  evoSourceOwner?: 'self' | 'other';
  // 進化元の対象が自分/相手/他のとき、デジモンかテイマー（テイマーの下）か。JSON: evo_source_card_type（未指定=区別しない）
  // 値の数え方（EffectBlock.valueMode と同じ。「2枚までを〜することで」＝'up_to'）。JSON: cost[].value_mode
  valueMode?: 'all' | 'exact' | 'up_to' | 'until';
  // 見ないで選ぶ（「相手の手札が7枚になるように見ないでデッキの下に戻すことで」BT27-035）。
  // 選ぶのは効果を発動した側。JSON: cost[].blind_pick:true（⚠ エンジン未実装）
  blindPick?: boolean;
  evoSourceCardType?: 'digimon' | 'tamer';
  // 進化元の対象が「このデジモン」以外のとき: どのカードの進化元か（「自分の『ラグナモン』の進化元」等）。JSON: evo_holder_filter
  evoHolderFilter?: ConditionPair[];
  evoHolderFilterChain?: ConditionChainEntry[];
  // 取得元エリアに「リンクカード」を含む場合のみ有効: どのデジモンのリンクカードから探すか。
  // 'self'=このデジモン / 'other'=他のデジモン / 未指定=指定なし。
  // JSON では step.cost[].linked_owner に serialize
  linkedOwner?: 'self' | 'other';
  // 取得元エリア（fromZones）に「セキュリティ」/「進化元」を含む場合のみ有効: それぞれ
  // 積み重ね順の上/下どちらから見るか（未指定=絞り込まない）。JSON では
  // step.cost[].security_position / evo_source_position に serialize
  securityPosition?: 'top' | 'bottom';
  evoSourcePosition?: 'top' | 'bottom' | 'select';
  // EffectBlock.deckSourcePositionと同じ。JSONではstep.cost[].deck_source_positionとして出力
  deckSourcePosition?: 'top' | 'bottom';
  // 「〇〇に置く」(PLACE_ACTION_CODES)専用: 置かれるカード自体の絞り込み条件
  // （例:「名称に『結城ダン』『結城カナン』を含む自分のテイマー1体を、自分の『アイギオモン』の
  // 進化元の下に置くことで」の"結城ダン/結城カナン"部分）。target+conditions（コスト対象の
  // 絞り込み条件）は「どのデジモンの下に置くか」という置き先（コンテナ）側を絞り込むのに対し、
  // fromFilterは「どのカードを置くか」という取得元側を絞り込む、という役割分担。
  // EffectBlock.fromFilterと同じ変換ルール。JSON では step.cost[].from_filter に serialize
  fromFilter?: ConditionPair[];
  fromFilterOp?: 'and' | 'or';
  fromFilterChain?: ConditionChainEntry[];
  // 「破棄→進化元/テイマーの下」(evo_discard系)専用: どのデジモン/テイマーの進化元（下のカード）
  // から破棄するか、というコンテナ側の絞り込み（例: モニモン「特徴『バグラ軍』を持つ自分の
  // デジモンの進化元を選んで2枚破棄することで」の"バグラ軍"部分）。conditions は破棄される
  // カード自体の条件（裏向き等）として評価されるため、コンテナの条件はこちらに分けて持つ。
  // JSON では step.cost[].filter に serialize（⚠ エンジン側のevo_discard系コストは現状未参照）
  containerFilter?: ConditionPair[];
  containerFilterChain?: ConditionChainEntry[];
  // 修飾子コード配列（'face_down' 等）。辞書側 hasFaceOption=true のアクション選択時のみ
  // 「裏向き/表向き」ボタンとして編集可能になる（例:「テイマーの下に裏向きで置く」コスト）
  options?: string[];
  // 代替コスト:「〇〇するか、〇〇することで」のように、このコストの代わりに使える
  // 別のコストを複数登録できる。JSON では step.cost[].alt_actions として出力する
  // （効果の代替アクション(altActions)と全く同じ機構・同じエンジン処理を流用しており、
  // 対戦中はプレイヤーがどちらのコストを払うか選択UIで選ぶ。現状は「いずれか1つ」の
  // 意味しかないため、効果側と異なりop（and/or/then）は持たない）
  altCosts?: CostStep[];
  // action:'evolve' 専用:「コストを支払わずに進化させる」。JSON では step.cost[].cost_free に serialize
  costFree?: boolean;
  // action:'evolve' 専用: 進化先＝このカード（「そのデジモンをこのカードに進化させることで」BT24-078）。JSON では step.cost[].evolve_into
  // 進化させるデジモン（①）の条件は containerFilter（cost[].filter）、進化先のカード（②）の条件は fromFilter（cost[].from_filter）
  evolveInto?: 'self_card';
  // action:'evolve' 専用:「進化条件を無視して進化させる」。JSON では step.cost[].ignore_evolve_condition
  ignoreEvolveCondition?: boolean;
  // 登場/進化等の「進化コストNで進化できる」（増減ではなくコストそのものを指定）。JSON では fixed_cost:N。
  // 指定中は value（増減）は出力しない。'' は「指定」を選んで数値が未入力の状態（エディタ内のみ）
  fixedCost?: number | string;
}

// 演出タイプ自体の定義（小辞書）
export interface VisualTypeEntry {
  code: string;             // 'popup_plus' / 'card_destroy' 等
  label: string;            // '数値ポップアップ' / '消滅演出' 等
  description?: string;     // どういう動きか（実装ガイド）
  defaultColor?: string;    // デフォルト枠色
}

// カード全体のルール（効果ステップではなくカード自体の性質）。recipe のトップレベルに出力する。
// 効果ブロック(EffectBlock)には属さないため、RecipeEditor が blocks とは別に保持する
export interface CardLevelSettings {
  // ＜ルール：名称「マメモン」としても扱う＞（EX12-041 サンダーボールモン）の追加名称。
  // JSON では recipe.alias_names（文字列配列）
  aliasNames?: string[];
  // 追加名称の扱い方。'include'＝名称「〇〇」を含むものとして扱う（＜ルール：名称「マメモン」「ティラノモン」を
  // 含むものとして扱う＞ マメティラモン P-141。名称が「〇〇」のカードとしては扱わない。公式ルール 2-3-4-4-1）。
  // 未指定＝完全一致（名称「〇〇」としても扱う）。JSON では recipe.alias_match:"include"
  aliasMatch?: 'include';
}

// 「効果を発揮」(negate) で対象にできるタイミング
export type NegateTrigger = 'on_play' | 'on_evolve' | 'on_attack' | 'main' | 'security';
