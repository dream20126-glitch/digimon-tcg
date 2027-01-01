// EffectBlock[] ⇄ recipe JSON 変換
import type { AltAction, CardLevelSettings, ConditionPair, ConditionChainEntry, CostStep, DictEntry, EffectBlock, ExtraTarget, KeywordEntry, DesignatedGroup } from './types';
import { applyRulesToStep, hasRuleTranslator, rulesFromStep, RULE_OUTPUT_KEYS } from './ruleTranslator';

// 「効果を発揮」(negate) の対象タイミング（target_trigger）として読み込むもの
// 'security'＝【セキュリティ】効果（「チェックしたオプションカードの【セキュリティ】効果は発揮しない」。エンジン未対応）
const NEGATE_TRIGGERS: unknown[] = ['on_play', 'on_evolve', 'on_attack', 'main', 'security'];

// 原因コード（バトルで/効果で/バトル以外で/効果以外で）
// アクションの値の数え方（value_mode。旧 value_up_to:true は「〜まで」）
const parseValueMode = (s: any): 'all' | 'exact' | 'up_to' | 'until' | undefined =>
  (s?.value_mode === 'all' || s?.value_mode === 'exact' || s?.value_mode === 'up_to' || s?.value_mode === 'until') ? s.value_mode
    : s?.value_up_to === true ? 'up_to' : undefined;
const isCauseCode = (v: unknown): v is 'battle' | 'effect' | 'not_battle' | 'not_effect' | 'battle_effect' | 'not_battle_effect' =>
  v === 'battle' || v === 'effect' || v === 'not_battle' || v === 'not_effect' || v === 'battle_effect' || v === 'not_battle_effect';

// 「コスト上限+/-」(効果辞書側で登録するアクションコード)。「直前の効果に適用する」
// チェックがONのとき、独立したstepにはせず直前の効果のfilter.cost_le_modへ埋め込む
// （appendStep内・blocksToRecipe参照）
export const COST_LIMIT_MOD_ACTIONS = new Set(['cost_limit_plus', 'cost_limit_minus']);
// 「効果の上限/数値を修正」(effect_cap_modify) も、基準が DP/コスト/Lv（cap_attr）のときは「直前の効果に適用」できる。
// 埋め込み先は直前の効果の filter.<基準>_le_mod（例: LM-001「進化元の色1色ごとに、このDP消滅効果の上限+1000」→ dp_le_mod）
const CAP_MOD_ATTRS = new Set(['dp', 'cost', 'lv']);
// 「1つごとに数値を増減する」で増減するのが対象の上限のときの基準（value_step_cap。ST25-05）
// 'count' は対象の数（EX14-062「消滅させる対数-1」）
const STEP_CAP_ATTRS = new Set<any>(['dp', 'cost', 'lv', 'count']);
// 「直前の効果」で処理したカードのうち、どこにあったものだけを数えるか（ref_zone。1つ→文字列、2つ以上→配列）
function refZoneOut(ref: string | undefined, zones: string[] | undefined): string | string[] | undefined {
  const l = (zones || []).filter(Boolean);
  if (l.length === 0 || !String(ref || '').startsWith('last_action')) return undefined;
  return l.length === 1 ? l[0] : l.slice();
}
function refZoneIn(v: any): string[] | undefined {
  if (!v) return undefined;
  const l = (Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
  return l.length > 0 ? l : undefined;
}
// 直前の効果へ埋め込める修正か。埋め込み先キー（cost_le_mod / dp_le_mod / lv_le_mod）を返す
function prevModKeyOf(a: AltAction): string | null {
  if (!a.applyCostModToPrev) return null;
  if (COST_LIMIT_MOD_ACTIONS.has(a.action || '')) return 'cost_le_mod';
  const attr = a.action === 'effect_cap_modify' ? a.actionParams?.cap_attr : undefined;
  return attr && CAP_MOD_ATTRS.has(attr) ? attr + '_le_mod' : null;
}
const PREV_MOD_KEYS = ['cost_le_mod', 'dp_le_mod', 'lv_le_mod'];

// 条件pairを「base:value@subject」形式の文字列に変換
// subjectが空なら省略（互換性維持）
function pairToString(p: ConditionPair): string {
  if (!p.base) return '';
  // 登場コスト/使用コストの指定は条件コード自体で表す（cond_cost_le → cond_play_cost_le / cond_use_cost_le）
  const base = (p.costKind && /^cond_cost(_le|_ge)?$/.test(p.base)) ? p.base.replace(/^cond_cost/, p.costKind === 'play' ? 'cond_play_cost' : 'cond_use_cost') : p.base;
  let s = p.value ? base + ':' + p.value : base;
  if (p.subject) s += '@' + p.subject;
  return s;
}

// legacyPairs（従来のフラット条件配列）とchain（条件チェーンUIの入力）から、実際に
// JSON出力すべき内容を1本化して決定する。chainが指定されていれば常にそちらを正とし
// （legacyPairsは無視。呼び出し側UIがchain編集時にlegacyPairsを空にしてもJSON出力が
// 欠落しないようにするため）、1セグメントに収束するならflatPairsとして返し（従来通りの
// シンプルな出力になる）、2セグメント以上ならchainOutも返す（呼び出し側はflatPairsを
// 先頭条件のフォールバックとして書きつつ、chainOutがあればそちらを追加出力する）
function resolveChainField(legacyPairs: ConditionPair[] | undefined, chain: ConditionChainEntry[] | undefined): { flatPairs: ConditionPair[]; chainOut: { conditions: string[] }[] | null } {
  if (!Array.isArray(chain) || chain.length === 0) return { flatPairs: legacyPairs || [], chainOut: null };
  const segments = buildConditionChainSegments(chain).map((seg) => seg.filter((p) => p.base)).filter((seg) => seg.length > 0);
  if (segments.length > 1) {
    return { flatPairs: segments[0], chainOut: segments.map((seg) => ({ conditions: seg.map(pairToString) })) };
  }
  return { flatPairs: segments[0] || [], chainOut: null };
}

// commonPairs（「共通条件」欄・chain有無に関わらず常にAND適用）とchain（AND内包OR）から、
// condition/when/extra_conditions（+複数セグメントに収束する場合はcondition_chain）を
// 組み立てる。resolveChainFieldと異なり、commonPairsはchainの有無に関わらず常に出力に
// 含まれる（chain側が上書き・無視することはない）
function resolveCommonPlusChainTriple(commonPairs: ConditionPair[] | undefined, chain: ConditionChainEntry[] | undefined): {
  condition?: string; when?: string; extra_conditions?: string[]; condition_op?: 'or'; condition_chain?: { conditions: string[] }[];
} {
  const common = (commonPairs || []).filter((p) => p.base);
  // チェーン側の条件にも参照行の「属性で絞り込む」（REF_EXISTS_FILTER_MARKER）やDP参照の目印が付くので、
  // 共通条件と同じく保存用の形（cond_exists＋兄弟条件 等）に直してから出力する（目印のまま保存される事故。P-008 等）
  const chainSegs = Array.isArray(chain) && chain.length > 0
    ? buildConditionChainSegments(chain).map((seg) => expandRefExistsAttributeFilters(stripDpRefFilterMarker(seg.filter((p) => p.base)))).filter((seg) => seg.length > 0)
    : [];
  const out: { condition?: string; when?: string; extra_conditions?: string[]; condition_op?: 'or'; condition_chain?: { conditions: string[] }[] } = {};
  if (chainSegs.length > 1) {
    if (common.length >= 1) out.condition = pairToString(common[0]);
    if (common.length >= 2) out.when = pairToString(common[1]);
    if (common.length >= 3) out.extra_conditions = common.slice(2).map(pairToString);
    out.condition_chain = chainSegs.map((seg) => ({ conditions: seg.map(pairToString) }));
  } else {
    const merged = expandRefExistsAttributeFilters([...common, ...(chainSegs[0] || [])]);
    if (merged.length >= 1) out.condition = pairToString(merged[0]);
    if (merged.length >= 2) out.when = pairToString(merged[1]);
    if (merged.length >= 3) out.extra_conditions = merged.slice(2).map(pairToString);
  }
  return out;
}

// ConditionChainEntry[] → {conditions:string[]}[]（AND内包OR用のセグメント配列。
// trigger_conditions_chain/base_conditions_chain/tamer_conditions_chainで共用）。
// 単一セグメントに収束する場合はnullを返し、呼び出し側は従来のcondition_op方式にフォールバックする
function buildConditionChainStrings(chain: ConditionChainEntry[] | undefined): { conditions: string[] }[] | null {
  if (!Array.isArray(chain) || chain.length === 0) return null;
  const segments = buildConditionChainSegments(chain)
    .map((seg) => seg.filter((p) => p.base).map(pairToString))
    .filter((seg) => seg.length > 0);
  return segments.length > 1 ? segments.map((conditions) => ({ conditions })) : null;
}
// buildConditionChainStringsの逆変換
function parseConditionChainStrings(raw: any): ConditionChainEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  return raw.map((seg: any, idx: number) => ({
    conditions: Array.isArray(seg?.conditions) ? seg.conditions.map((s: string) => stringToPair(String(s))) : [],
    op: idx === 0 ? undefined : 'or' as const,
  }));
}

// ConditionChainEntry[]（1条件ずつAND/ORを選ぶ統一UI）を「ANDがORより優先」＝OR区切りで
// AND区間をまとめる積和評価のセグメント配列に変換する（ruleTranslator.tsのbuildGroupFilter内
// ロジックと同じ規則。例:[色紫]→[名前レイヴモン](and)→[特徴鳥](or) = (色紫 AND 名前レイヴモン) OR 特徴鳥）
function buildConditionChainSegments(chain: ConditionChainEntry[]): ConditionPair[][] {
  const segments: ConditionPair[][] = [[]];
  chain.forEach((entry) => {
    const entryConds = entry.conditions || [];
    if (entry.op === 'or' && segments[segments.length - 1].length > 0) {
      segments.push(entryConds.slice());
    } else {
      segments[segments.length - 1] = [...segments[segments.length - 1], ...entryConds];
    }
  });
  return segments;
}

// 参照(バトルエリア/以上/1)の行に「属性で絞り込む」（色/Lv/コスト/特徴）で添付した
// フィルタのマーカー。エンジンのcond_existsは同じ発動条件配列内の兄弟条件を丸ごと
// 自分のフィルタとして消費してしまう（他の無関係な条件と併用不可）という制約があるため、
// 「参照+属性フィルタ」は単独使用前提の特殊なグループとして識別・展開する
export const REF_EXISTS_FILTER_MARKER = '__ref_exists_filter__';
// cond_lv / cond_cost: 一致（「Lv4かLv5」= cond_lv:4,5）。cond_attr_or: 値なしの印。属性どうしを「どれか1つに合えばよい」（OR）にする
export const REF_EXISTS_FILTER_CODES = new Set(['cond_color', 'cond_color_not', 'cond_lv_le', 'cond_lv_ge', 'cond_lv', 'cond_feature', 'cond_cost_le', 'cond_cost_ge', 'cond_cost', 'cond_has_evo', 'cond_name', 'cond_name_contains', 'cond_name_each', 'cond_attr_or', 'cond_description_contains',
  // cond_include_breed: 値なしの印。「エリアの〜」＝バトルエリアに加えて育成エリアも含める
  'cond_include_breed']);
// 参照「手札/トラッシュ」の枚数＋属性＝「自分のトラッシュに名称に『デビモン』を含むデジモンカードが7枚以上あるとき」。
// 保存は cond_{zone}_match_{quant}:N@subject ＋兄弟の属性条件（cond_exists と同じ形・⚠ エンジン未実装）。タイプ（cond_type）も使える
// セキュリティも同じ形（「自分の表向きのセキュリティに特徴『ディープセイバーズ』があるなら」= cond_security_match_ge:1 ＋ cond_face_up ＋ cond_feature）
// 直前の効果も同じ形（「この効果で特徴に『三銃士』を持つカードを破棄したなら」= cond_last_action_match_ge:1 ＋ cond_feature）
const REF_ZONE_COUNT_RE = /^cond_(hand|trash|security|security_faceup|security_facedown|last_action)_(ge|le|eq|gt|lt)$/;
const REF_ZONE_MATCH_RE = /^cond_(hand|trash|security|security_faceup|security_facedown|last_action)_match_(ge|le|eq|gt|lt)$/;
// 参照「進化元」以下/完全一致/より多い/より少ない N ＋属性＝「進化元に『ゴツモン』『X抗体』がない」（完全一致0）。
// 保存は cond_evo_match_{quant}:N@subject ＋兄弟の属性条件（以上N は従来どおり cond_evo_exists:N）
const REF_EVO_COUNT_RE = /^cond_has_evo_(le|eq|gt|lt)$/;
const REF_EVO_MATCH_RE = /^cond_evo_match_(le|eq|gt|lt)$/;
const isRefEvoRow = (p: ConditionPair) => !!p && (p.base === 'cond_has_evo' || REF_EVO_COUNT_RE.test(p.base));
export const REF_ZONE_FILTER_CODES = new Set([...REF_EXISTS_FILTER_CODES, 'cond_type']);
// 参照「バトルエリア 0体（完全一致/以下）」＋属性＝「〜な相手のデジモンがいないなら」→ cond_not_exists
const isRefNoneRow = (p: ConditionPair) => !!p && (p.base === 'cond_battle_area_eq' || p.base === 'cond_battle_area_le') && String(p.value) === '0';

// 参照(cond_battle_area_ge, 以上/1)の行に属性フィルタ(REF_EXISTS_FILTER_MARKER付き)が
// 添付されていれば、その行を cond_exists に差し替え、属性フィルタはsubjectを外した
// 兄弟条件として展開する（cond_existsのotherConds消費ロジックがそのまま使えるように
// なる）。添付が無ければ何も変えずそのまま返す
function expandRefExistsAttributeFilters(pairs: ConditionPair[]): ConditionPair[] {
  if (!Array.isArray(pairs) || pairs.length === 0) return pairs;
  pairs = expandDpExistsRows(pairs);
  const hasAttrs = pairs.some((p) => p && p.subject === REF_EXISTS_FILTER_MARKER && REF_ZONE_FILTER_CODES.has(p.base));
  if (!hasAttrs) return pairs;
  // 手札/トラッシュの枚数の参照行に付いた属性（バトルエリア・進化元の参照行が無いときだけ）
  const hasBattleOrEvo = pairs.some((p) => p && p.subject !== REF_EXISTS_FILTER_MARKER && (p.base === 'cond_battle_area_ge' || isRefNoneRow(p) || isRefEvoRow(p)));
  const zoneIdx = hasBattleOrEvo ? -1 : pairs.findIndex((p) => p && p.subject !== REF_EXISTS_FILTER_MARKER && REF_ZONE_COUNT_RE.test(p.base));
  if (zoneIdx !== -1) {
    const m = REF_ZONE_COUNT_RE.exec(pairs[zoneIdx].base)!;
    return pairs.map((p, i) => {
      if (i === zoneIdx) return { base: 'cond_' + m[1] + '_match_' + m[2], value: p.value, subject: p.subject };
      if (p.subject === REF_EXISTS_FILTER_MARKER && REF_ZONE_FILTER_CODES.has(p.base)) return { base: p.base, value: p.value };
      return p;
    });
  }
  let refIdx = pairs.findIndex((p) => p && (p.base === 'cond_battle_area_ge' || isRefNoneRow(p)) && p.subject !== REF_EXISTS_FILTER_MARKER);
  // バトルエリアの参照行が無ければ、進化元の参照行（cond_has_evo 以上N）に付いた属性とみなす
  // →「このデジモンの進化元に『ガルルモン』があるとき」= cond_evo_exists:1@self ＋ cond_name:ガルルモン（⚠ エンジン未実装）
  const evoIdx = refIdx === -1 ? pairs.findIndex((p) => p && isRefEvoRow(p) && p.subject !== REF_EXISTS_FILTER_MARKER) : -1;
  if (refIdx === -1 && evoIdx === -1) return pairs;
  if (refIdx === -1) refIdx = evoIdx;
  const refPair = pairs[refIdx];
  return pairs.map((p, i) => {
    if (i === refIdx && evoIdx !== -1) {
      const em = REF_EVO_COUNT_RE.exec(refPair.base);
      if (em) return { base: 'cond_evo_match_' + em[1], value: String(refPair.value ?? '0'), subject: refPair.subject };
      return { base: 'cond_evo_exists', value: refPair.value || '1', subject: refPair.subject };
    }
    if (i === refIdx) return { base: isRefNoneRow(refPair) ? 'cond_not_exists' : 'cond_exists', subject: refPair.subject };
    if (p.subject === REF_EXISTS_FILTER_MARKER && REF_EXISTS_FILTER_CODES.has(p.base)) {
      return { base: p.base, value: p.value };
    }
    return p;
  });
}

// 参照〔DP〕〔Lv〕（「DP13000以上のデジモンがいるなら」「Lv5以上かつDP13000以上のデジモンがいるなら」）。
// エディタでは参照の行 cond_ref_dp_{ge|le|eq}:N@own/opp/both（Lv は cond_ref_lv_*）で持つ。
// 保存は cond_exists@own/opp/both ＋兄弟の cond_dp_ge:N 等（エンジンの cond_exists がそのまま読める形）。
// 参照の行が2つ（DPとLv）あっても cond_exists は1つにまとめる。行に付けた「属性で絞り込む」も兄弟の条件になる
const REF_ATTR_ROW_RE = /^cond_ref_(dp|lv)_(ge|le|eq)$/;
const REF_ATTR_BASE: Record<string, string> = { ge: '_ge', le: '_le', eq: '' };
function expandDpExistsRows(pairs: ConditionPair[]): ConditionPair[] {
  if (!pairs.some((p) => p && REF_ATTR_ROW_RE.test(p.base))) return pairs;
  const out: ConditionPair[] = [];
  let done = false;
  pairs.forEach((p) => {
    const m = p ? REF_ATTR_ROW_RE.exec(p.base) : null;
    if (m) {
      if (!done) { out.push({ base: 'cond_exists', value: '', subject: p.subject || 'both' }); done = true; }
      out.push({ base: 'cond_' + m[1] + REF_ATTR_BASE[m[2]], value: p.value });
    } else if (p && p.subject === REF_EXISTS_FILTER_MARKER) out.push({ base: p.base, value: p.value });
    else out.push(p);
  });
  return out;
}
// 読込: cond_exists（入れ子の値なし）＋兄弟に DP/Lv の条件 → 参照〔DP〕〔Lv〕の行に戻す（他の属性は「属性で絞り込む」に）
const DP_LV_ROW: Record<string, string> = {
  cond_dp_ge: 'cond_ref_dp_ge', cond_dp_le: 'cond_ref_dp_le', cond_dp: 'cond_ref_dp_eq',
  cond_lv_ge: 'cond_ref_lv_ge', cond_lv_le: 'cond_ref_lv_le', cond_lv: 'cond_ref_lv_eq',
};
function collapseDpExistsRows(pairs: ConditionPair[]): ConditionPair[] {
  const exIdx = pairs.findIndex((p) => p && p.base === 'cond_exists' && !p.value);
  if (exIdx === -1) return pairs;
  const isRow = (p: ConditionPair) => !!p && !p.subject && !!DP_LV_ROW[p.base] && /^\d+$/.test(String(p.value ?? ''));
  if (!pairs.some((p) => isRow(p))) return pairs;
  const side = pairs[exIdx].subject || 'opp';
  const out: ConditionPair[] = [];
  pairs.forEach((p, i) => {
    if (i === exIdx) return;
    if (isRow(p)) out.push({ base: DP_LV_ROW[p.base], value: p.value, subject: side });
    else if (p && !p.subject && REF_EXISTS_FILTER_CODES.has(p.base)) out.push({ ...p, subject: REF_EXISTS_FILTER_MARKER });
    else out.push(p);
  });
  return out;
}

// expandRefExistsAttributeFiltersの逆変換（レシピ読込時）。cond_existsエントリを
// cond_battle_area_ge(以上/1)の参照行に戻し、直後に続く属性フィルタ条件群には
// REF_EXISTS_FILTER_MARKERを付け直して「参照行に添付」の表示に復元する
function collapseRefExistsAttributeFilters(pairs: ConditionPair[]): ConditionPair[] {
  if (!Array.isArray(pairs) || pairs.length === 0) return pairs;
  const dpEx = collapseDpExistsRows(pairs);
  if (dpEx !== pairs) return dpEx;
  // 手札/トラッシュに〜がN枚以上あるとき（cond_trash_match_ge:N 等）→ 参照「トラッシュ」以上N の行＋属性の行に戻す
  const zoneMatchIdx = pairs.findIndex((p) => p && REF_ZONE_MATCH_RE.test(p.base));
  if (zoneMatchIdx !== -1) {
    const m = REF_ZONE_MATCH_RE.exec(pairs[zoneMatchIdx].base)!;
    return pairs.map((p, i) => {
      if (i === zoneMatchIdx) return { base: 'cond_' + m[1] + '_' + m[2], value: p.value, subject: p.subject };
      if (!p.subject && REF_ZONE_FILTER_CODES.has(p.base)) return { ...p, subject: REF_EXISTS_FILTER_MARKER };
      return p;
    });
  }
  // 進化元に〜があるとき（cond_evo_exists:N）→ 参照「進化元」以上N の行＋属性の行に戻す
  // （cond_evo_match_eq:0 等＝「進化元に〜がない」は 参照「進化元」完全一致0 等の行に戻す）
  const evoExIdx = pairs.findIndex((p) => p && (p.base === 'cond_evo_exists' || REF_EVO_MATCH_RE.test(p.base)));
  if (evoExIdx !== -1) {
    return pairs.map((p, i) => {
      if (i === evoExIdx) {
        const em = REF_EVO_MATCH_RE.exec(p.base);
        if (em) return { base: 'cond_has_evo_' + em[1], value: p.value ?? '0', subject: p.subject };
        return { base: 'cond_has_evo', value: p.value || '1', subject: p.subject };
      }
      if (REF_EXISTS_FILTER_CODES.has(p.base) && p.base !== 'cond_has_evo') return { ...p, subject: REF_EXISTS_FILTER_MARKER };
      return p;
    });
  }
  const notIdx = pairs.findIndex((p) => p && p.base === 'cond_not_exists');
  if (notIdx !== -1) {
    return pairs.map((p, i) => {
      if (i === notIdx) return { base: 'cond_battle_area_eq', value: '0', subject: p.subject };
      if (REF_EXISTS_FILTER_CODES.has(p.base)) return { ...p, subject: REF_EXISTS_FILTER_MARKER };
      return p;
    });
  }
  const existsIdx = pairs.findIndex((p) => p && p.base === 'cond_exists');
  if (existsIdx === -1) return pairs;
  // 入れ子形式「cond_exists:cond_color:赤,紫@own」（＝赤/紫の自分のデジモンがいる）:
  // 中身が属性フィルタで表せるなら参照行＋属性行に展開する。表せない中身はそのまま残す
  // （値を無視して「1体以上」に縮めると条件が消えてしまう。ソーサリモン BT26-022 / コンロン BT26-104）
  const existsPair = pairs[existsIdx];
  if (existsPair.value) {
    const inner = stringToPair(String(existsPair.value));
    if (!REF_EXISTS_FILTER_CODES.has(inner.base) || inner.subject) return pairs;
    const out: ConditionPair[] = [];
    pairs.forEach((p, i) => {
      if (i === existsIdx) {
        out.push({ base: 'cond_battle_area_ge', value: '1', subject: p.subject });
        out.push({ base: inner.base, value: inner.value, subject: REF_EXISTS_FILTER_MARKER });
      } else out.push(p);
    });
    return out;
  }
  return pairs.map((p, i) => {
    if (i === existsIdx) return { base: 'cond_battle_area_ge', value: '1', subject: p.subject };
    if (REF_EXISTS_FILTER_CODES.has(p.base)) return { ...p, subject: REF_EXISTS_FILTER_MARKER };
    return p;
  });
}

// 発動条件（condition/when/extra_conditions、文字列配列形式）にはDP参照の「属性で絞り込む」
// フィルタ（dp_ref_filter相当の入れ子オブジェクト）を表現する手段が無いため、この経路では
// DP_REF_FILTER_MARKER付きの条件を除外する（⚠ targetFilterと異なりこちらは未保存。
// 対象の条件＝targetFilterで設定すればbuildFilterObjectWithDpRefFilter側で正しく保存される）
function stripDpRefFilterMarker(pairs: ConditionPair[]): ConditionPair[] {
  return pairs.filter((p) => !(p && (p.subject === DP_REF_FILTER_MARKER || p.subject === LV_REF_FILTER_MARKER)));
}

// 原因の「どの効果で」（cause_effect: { keyword?, trigger? }）
function parseCauseEffect(v: any): { keyword?: string; trigger?: string } | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: { keyword?: string; trigger?: string } = {};
  if (v.keyword) out.keyword = String(v.keyword);
  if (v.trigger) out.trigger = String(v.trigger);
  return out.keyword || out.trigger ? out : undefined;
}

// 「進化コストNで」（fixed_cost）。'' は「指定」を選んで数値が未入力の状態なので出力しない
function fixedCostOut(v: number | string | undefined): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return isNaN(n) ? undefined : n;
}
// at_turn_end: true/"both"＝お互い、"own"/"opp"＝自分/相手のターン終了時
function atTurnEndIn(v: any): boolean | 'own' | 'opp' | undefined {
  if (v === 'own' || v === 'opp') return v;
  return v ? true : undefined;
}

function fixedCostIn(v: any): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return isNaN(n) ? undefined : n;
}

// CostStep[] → step.cost[] 形式。効果1(EffectBlock.costs)・代替アクション(AltAction.costs)
// の両方で共用する（同じUI=CostListEditorを使い回すため、変換ルールも1本化する）
function buildCostArray(costs: CostStep[] | undefined): any[] | undefined {
  const validCosts = (costs || []).filter((c) => c.action);
  if (validCosts.length === 0) return undefined;
  return validCosts.map((c) => {
    const cs: any = { action: c.action };
    if (c.value !== undefined && c.value !== '' && c.value !== null) {
      const n = Number(c.value);
      cs.value = isNaN(n) ? c.value : n;
    }
    if (c.target) cs.target = c.target;
    // 上/下（デッキに戻す/セキュリティに置く用）。'both'（どちらか選んで）はエンジン未対応の
    // ため 'select' として出力する（return_deck は 'top' 以外を全て「下」、
    // place_on_security_top は現状常に「上」として扱うので注意）
    if (c.deckPosition === 'top') cs.position = 'top';
    else if (c.deckPosition === 'bottom') cs.position = 'bottom';
    else if (c.deckPosition === 'both') cs.position = 'select';
    // 修飾子（'face_down' 等）
    if (Array.isArray(c.options) && c.options.length > 0) cs.options = c.options.slice();
    // action:'evolve' 専用: コストを支払わずに進化させる
    if (c.costFree) cs.cost_free = true;
    const cFixed = fixedCostOut(c.fixedCost);
    if (cFixed !== undefined) { cs.fixed_cost = cFixed; delete cs.value; }
    // 条件ごとに枚数を分ける（エクスブイモン1枚・スティングモン1枚）。条件の入っていないグループは出力しない
    const dg = (c.designatedGroups || []).filter((g) => (g.conditions || []).some((p) => p.base) || (g.conditionChain || []).length > 0);
    if (dg.length > 0) cs.designated_groups = buildDesignatedGroupsFields(dg);
    if (c.ignoreEvolveCondition) cs.ignore_evolve_condition = true;
    if (c.action === 'evolve' && c.evolveInto === 'self_card') cs.evolve_into = 'self_card';
    // 値の数え方（「2枚までを〜することで」＝up_to）
    if (c.valueMode) cs.value_mode = c.valueMode;
    if (c.blindPick) cs.blind_pick = true;
    // コスト対象の取得元エリア (1件→string / 2件以上→array + from_op)
    if (Array.isArray(c.fromZones) && c.fromZones.length > 0) {
      const cz = c.fromZones.filter((z) => !!z);
      if (cz.length === 1) {
        cs.from = cz[0];
      } else if (cz.length > 1) {
        cs.from = cz;
        if (c.fromZonesOp && c.fromZonesOp !== 'or') cs.from_op = c.fromZonesOp;
      }
      // セキュリティ/進化元を取得元に含む場合のみ: 積み重ね順の上/下
      if (cz.includes('security') && c.securityPosition) cs.security_position = c.securityPosition;
      if (cz.includes('evo_source') && c.evoSourcePosition) cs.evo_source_position = c.evoSourcePosition;
      if (cz.includes('deck') && c.deckSourcePosition) cs.deck_source_position = c.deckSourcePosition;
      // 進化元/重ねられているカード/リンクカードを取得元に含む場合のみ: どのデジモンのものか
      if ((cz.includes('evo_source') || cz.includes('stacked_cards')) && (c.evoSourceOwner === 'self' || c.evoSourceOwner === 'other')) cs.evo_source_owner = c.evoSourceOwner;
      if ((cz.includes('evo_source') || cz.includes('stacked_cards')) && c.evoSourceOwner !== 'self' && c.evoSourceCardType) cs.evo_source_card_type = c.evoSourceCardType;
      if ((cz.includes('evo_source') || cz.includes('stacked_cards')) && c.evoSourceOwner !== 'self') {
        const hf = buildConditionChainFilter(c.evoHolderFilterChain, c.evoHolderFilter);
        if (hf) cs.evo_holder_filter = hf;
      }
      if (cz.includes('linked') && (c.linkedOwner === 'self' || c.linkedOwner === 'other')) cs.linked_owner = c.linkedOwner;
      // 取得元エリアがどちらのプレイヤーのものか（未指定=自分/相手どちらでも）
      if (c.fromZoneOwner === 'self' || c.fromZoneOwner === 'opponent') cs.from_owner = c.fromZoneOwner;
      if (c.fromCard && cz.some((z) => ['hand','trash','deck','security','battle_area'].includes(z))) cs.from_card = c.fromCard;
    }
    // コスト対象への絞り込み条件: condition / when / extra_conditions として直列化
    // c.conditions にはレスト状態等の「常時条件」（＋古い形式の絞り込み条件）を保持し、
    // c.conditionChain（「Lv4以下のクロノモン、または特徴TS」のようなAND内包のOR）が
    // あればそちらを優先する。単一セグメントならcondition/when/extra_conditionsへ畳み込み、
    // 複数セグメント（真の複合OR）ならcondition_chainとして別出力する
    const commonCondPairs = (c.conditions || []).filter((p) => p.base);
    if (Array.isArray(c.conditionChain) && c.conditionChain.length > 0) {
      const segments = buildConditionChainSegments(c.conditionChain)
        .map((seg) => seg.filter((p) => p.base))
        .filter((seg) => seg.length > 0);
      if (segments.length > 1) {
        if (commonCondPairs.length >= 1) cs.condition = pairToString(commonCondPairs[0]);
        if (commonCondPairs.length >= 2) cs.when = pairToString(commonCondPairs[1]);
        if (commonCondPairs.length >= 3) cs.extra_conditions = commonCondPairs.slice(2).map(pairToString);
        cs.condition_chain = segments.map((seg) => ({ conditions: seg.map(pairToString) }));
      } else {
        const merged = [...commonCondPairs, ...(segments[0] || [])];
        if (merged.length >= 1) cs.condition = pairToString(merged[0]);
        if (merged.length >= 2) cs.when = pairToString(merged[1]);
        if (merged.length >= 3) cs.extra_conditions = merged.slice(2).map(pairToString);
      }
    } else {
      if (commonCondPairs.length >= 1) cs.condition = pairToString(commonCondPairs[0]);
      if (commonCondPairs.length >= 2) cs.when = pairToString(commonCondPairs[1]);
      if (commonCondPairs.length >= 3) cs.extra_conditions = commonCondPairs.slice(2).map(pairToString);
      if (commonCondPairs.length >= 2 && c.conditionsOp === 'or') cs.condition_op = 'or';
    }
    // 「〇〇に置く」専用: 置かれるカード自体の絞り込み（取得元カードの条件）。
    // conditions（上）は置き先＝コンテナ側を絞り込むのに対し、fromFilterは取得元＝置かれる
    // カード側を絞り込む（EffectBlock.fromFilterと同じ変換ルール）
    const fromFilterObj = (c.fromFilterChain && c.fromFilterChain.length > 0)
      ? buildConditionChainFilter(c.fromFilterChain, c.fromFilter)
      : buildFilterObjectMaybeOr(c.fromFilter, c.fromFilterOp);
    if (fromFilterObj) cs.from_filter = fromFilterObj;
    // evo_discard系専用: 進化元を持つデジモン/テイマー（コンテナ）側の絞り込み → cost[].filter
    const containerFilterObj = buildConditionChainFilter(c.containerFilterChain, c.containerFilter);
    if (containerFilterObj) cs.filter = containerFilterObj;
    // 代替コスト:「〇〇するか〇〇することで」。エンジン側の alt_actions/alt_actions_op
    // 機構（executeRecipeStep→runWithAltActionsの選択UI）をコストにもそのまま流用する
    const validAltCosts = (c.altCosts || []).filter((a) => a.action);
    if (validAltCosts.length > 0) {
      const altStepObjs = buildCostArray(validAltCosts);
      if (altStepObjs && altStepObjs.length > 0) {
        cs.alt_actions = altStepObjs;
        cs.alt_actions_op = 'or';
      }
    }
    return cs;
  });
}

// 読込: コストの「進化させる」の condition 等は進化先のカードの条件（エンジンも同じ読み方）。画面では「② 進化先のカードの条件」
// （from_filter）で編集するので移す（BT18-100・BT26-085）。from_filter が既にあるもの・「または」を含むものはそのまま
function evolveCostCondsToFromFilter(c: any): any {
  if (!c || c.action !== 'evolve' || !c.condition || c.from_filter || c.condition_chain || c.condition_op === 'or') return c;
  const { condition, when, extra_conditions, ...rest } = c;
  const pairs = [condition, when, ...(Array.isArray(extra_conditions) ? extra_conditions : [])].filter(Boolean).map((s: any) => stringToPair(String(s)));
  const ff = buildFilterObject(pairs);
  return ff ? { ...rest, from_filter: ff } : c;
}
// buildCostArray の逆変換。step.cost[] / alt_actionの.cost[] のどちらでも使う共通ロジック
function parseCostArray(rawCost: any): CostStep[] {
  if (!Array.isArray(rawCost)) return [];
  return rawCost.map((c0: any) => {
    const c = evolveCostCondsToFromFilter(c0);
    const condArr: ConditionPair[] = [];
    if (c?.condition) condArr.push(stringToPair(String(c.condition)));
    if (c?.when) condArr.push(stringToPair(String(c.when)));
    if (Array.isArray(c?.extra_conditions)) {
      c.extra_conditions.forEach((s: string) => condArr.push(stringToPair(String(s))));
    }
    // 「Lv4以下のクロノモン、または特徴TS」のようなAND内包のOR（複合条件）
    const conditionChain: ConditionChainEntry[] | undefined = parseConditionChainStrings(c?.condition_chain);
    // 取得元エリアの deserialize: string / array / 旧 'hand_or_trash' 互換
    const fromZones: string[] = (() => {
      const f = c?.from;
      if (!f) return [];
      if (Array.isArray(f)) return f.slice();
      const s = String(f);
      if (s.includes('_or_')) return s.split('_or_');
      return [s];
    })();
    const fromZonesOp: 'or' | 'and' = c?.from_op === 'and' ? 'and' : 'or';
    const deckPosition: 'top' | 'bottom' | 'both' | undefined = c?.position === 'top' ? 'top'
      : c?.position === 'bottom' ? 'bottom'
      : c?.position === 'select' ? 'both'
      : undefined;
    return {
      action: c?.action || '',
      value: c?.value,
      target: c?.target || '',
      conditions: condArr,
      conditionsOp: c?.condition_op === 'or' ? 'or' as const : 'and' as const,
      conditionChain,
      fromZones,
      fromZonesOp,
      fromZoneOwner: c?.from_owner === 'self' || c?.from_owner === 'opponent' ? c.from_owner : undefined,

      fromCard: c?.from_card === 'self_card' || c?.from_card === 'other' ? c.from_card : undefined,
      deckPosition,
      securityPosition: c?.security_position === 'top' || c?.security_position === 'bottom' ? c.security_position : undefined,
      evoSourcePosition: c?.evo_source_position === 'top' || c?.evo_source_position === 'bottom' || c?.evo_source_position === 'select' ? c.evo_source_position : undefined,
      deckSourcePosition: c?.deck_source_position === 'top' || c?.deck_source_position === 'bottom' ? c.deck_source_position : undefined,
      fromFilter: parseConditionChainFilter(c?.from_filter).pairs,
      fromFilterOp: parseFilterObjectWithOp(c?.from_filter).op,
      fromFilterChain: parseConditionChainFilter(c?.from_filter).chain,
      containerFilter: parseConditionChainFilter(c?.filter).pairs,
      containerFilterChain: parseConditionChainFilter(c?.filter).chain,
      evoSourceOwner: c?.evo_source_owner === 'self' || c?.evo_source_owner === 'other' ? c.evo_source_owner : undefined,
      evoSourceCardType: c?.evo_source_card_type === 'digimon' || c?.evo_source_card_type === 'tamer' ? c.evo_source_card_type : undefined,
      valueMode: parseValueMode(c),
      blindPick: c?.blind_pick === true ? true : undefined,
      ...evoHolderFieldsOf(c),
      linkedOwner: c?.linked_owner === 'self' || c?.linked_owner === 'other' ? c.linked_owner : undefined,
      options: Array.isArray(c?.options) ? c.options.slice() : undefined,
      altCosts: Array.isArray(c?.alt_actions) && c.alt_actions.length > 0 ? parseCostArray(c.alt_actions) : undefined,
      costFree: !!c?.cost_free,
      fixedCost: fixedCostIn(c?.fixed_cost),
      designatedGroups: Array.isArray(c?.designated_groups) && c.designated_groups.length > 0
        ? parseDesignatedGroupsField({ designated_groups: c.designated_groups }) : undefined,
      ignoreEvolveCondition: !!c?.ignore_evolve_condition || undefined,
      evolveInto: c?.evolve_into === 'self_card' ? 'self_card' as const : undefined,
    };
  });
}

// AltAction 1件を JSON のステップオブジェクトに変換する（alt_actions[] の各要素、
// および 'then'（その後）モードで独立した後続stepとして出力する場合の両方で共用）
// 「以下の効果から1つを発揮する」= action:'choose_effect'。この効果の後ろ（次の「その後」まで）の
// 効果が選択肢になり、JSON では step.choices[]（各選択肢の「その後」の続きは入れ子の alt_actions AND）に
// 保存する。value＝選ぶ数（省略時1）。⚠ エンジン未実装
export const CHOOSE_EFFECT_ACTION = 'choose_effect';
// 読込用: choices[] を alt_actions（OR）として扱える形に直す（以降は通常の効果2以降と同じ復元処理）
function normalizeChoiceStep(step: any): any {
  if (!step || step.action !== CHOOSE_EFFECT_ACTION || !Array.isArray(step.choices)) return step;
  const { choices, ...rest } = step;
  return { ...rest, alt_actions: choices, alt_actions_op: 'or' };
}
// 保存用: choose_effect の step の alt_actions を choices[] へ移す
function moveAltsToChoices(step: any): void {
  if (!step || step.action !== CHOOSE_EFFECT_ACTION) return;
  if (step.value === undefined) step.value = 1;
  if (Array.isArray(step.alt_actions) && step.alt_actions.length > 0) step.choices = step.alt_actions;
  delete step.alt_actions;
  delete step.alt_actions_op;
}
// chainPrev（直前の選択肢の続き）の効果を、直前の要素の alt_actions（AND＝続けて実行）へ入れ子にする
function nestChainedAltObjs(arr: any[]): any[] {
  const out: any[] = [];
  arr.forEach((o) => {
    if (o && o.__chain_prev) {
      delete o.__chain_prev;
      const prev = out[out.length - 1];
      if (prev) {
        prev.alt_actions = [...(Array.isArray(prev.alt_actions) ? prev.alt_actions : []), o];
        prev.alt_actions_op = 'and';
        return;
      }
    }
    out.push(o);
  });
  return out;
}
// 読込: 入れ子の続きの効果（_chainNext）を chainPrev 付きの効果として後ろに展開する
function flattenChainedAlts(alts: AltAction[] | undefined): AltAction[] | undefined {
  if (!Array.isArray(alts) || !alts.some((a) => a && a._chainNext)) return alts;
  const out: AltAction[] = [];
  alts.forEach((a) => {
    const next = a._chainNext;
    const { _chainNext, ...rest } = a;
    void _chainNext;
    out.push(rest as AltAction);
    (next || []).forEach((n) => out.push({ ...n, chainPrev: true }));
  });
  return out;
}
function chainNextOf(a: any): AltAction[] | undefined {
  return (Array.isArray(a?.alt_actions) && a.alt_actions.length > 0 && a.alt_actions_op === 'and')
    ? a.alt_actions.map((c: any) => stepObjectToAltAction(c)) : undefined;
}
// 効果2以降の発動条件（〜なら）を保存用の形（condition / when / extra_conditions / condition_op / condition_chain）にする
function altConditionFields(a: AltAction): Record<string, any> {
  const out: Record<string, any> = {};
  const validC = expandRefExistsAttributeFilters(stripDpRefFilterMarker((a.conditions || []).filter((p) => p.base)));
  if (a.conditionsChain && a.conditionsChain.length > 0) {
    Object.assign(out, resolveCommonPlusChainTriple(validC, a.conditionsChain));
  } else {
    if (validC.length >= 1) out.condition = pairToString(validC[0]);
    if (validC.length >= 2) out.when = pairToString(validC[1]);
    if (validC.length >= 3) out.extra_conditions = validC.slice(2).map(pairToString);
    if (validC.length >= 2 && a.conditionsOp === 'or') out.condition_op = 'or';
  }
  return out;
}
function altActionToStepObject(a: AltAction, keywordDict?: DictEntry[]): any {
  const out: any = { action: a.action };
  if (a.value !== undefined && a.value !== '' && a.value !== null) {
    const n = Number(a.value);
    out.value = isNaN(n) ? a.value : n;
  }
  if (a.fromCount !== undefined && a.fromCount !== '' && a.fromCount !== null) {
    const n = Number(a.fromCount);
    out.count = isNaN(n) ? a.fromCount : n;
  }
  if (a.fromCountQuant === 'le') out.count_quant = 'le';
  if (a.target) out.target = a.target;
  const aExtraTargets = buildExtraTargetsArray(a.extraTargets);
  if (aExtraTargets) out.targets = aExtraTargets;
  if (a.destroyCause) {
    out.cause = a.destroyCause;
    if (a.destroyCauseSubject) out.cause_subject = a.destroyCauseSubject;
  }
  const validGate = (a.gateConditions || []).filter((p) => p.base);
  if (validGate.length >= 1) out.gate = pairToString(validGate[0]);
  if (validGate.length >= 2) out.gate_when = pairToString(validGate[1]);
  if (validGate.length >= 3) out.gate_extra_conditions = validGate.slice(2).map(pairToString);
  // 発動条件（〜なら）: 効果1と同じく「共通条件」(conditions)＋エディタの条件欄(conditionsChain)の両方を出す。
  // 以前は conditionsChain を出力しておらず、効果2以降の条件欄に入れた条件が保存で消えていた
  Object.assign(out, altConditionFields(a));
  if (Array.isArray(a.fromZones) && a.fromZones.length > 0) {
    const az = a.fromZones.filter((z) => !!z);
    if (az.length === 1) out.from = az[0];
    else if (az.length > 1) {
      out.from = az;
      if (a.fromZonesOp && a.fromZonesOp !== 'or') out.from_op = a.fromZonesOp;
    }
    // セキュリティ/進化元を取得元に含む場合のみ: 積み重ね順の上/下
    if (az.includes('security') && a.securityPosition) out.security_position = a.securityPosition;
    if (az.includes('evo_source') && a.evoSourcePosition) out.evo_source_position = a.evoSourcePosition;
    if (az.includes('deck') && a.deckSourcePosition) out.deck_source_position = a.deckSourcePosition;
    // 進化元/重ねられているカード/リンクカードを取得元に含む場合のみ: どのデジモンのものか
    if ((az.includes('evo_source') || az.includes('stacked_cards')) && (a.evoSourceOwner === 'self' || a.evoSourceOwner === 'other')) out.evo_source_owner = a.evoSourceOwner;
    if ((az.includes('evo_source') || az.includes('stacked_cards')) && a.evoSourceOwner !== 'self' && a.evoSourceCardType) out.evo_source_card_type = a.evoSourceCardType;
    if ((az.includes('evo_source') || az.includes('stacked_cards')) && a.evoSourceOwner !== 'self') {
      const hf = buildConditionChainFilter(a.evoHolderFilterChain, a.evoHolderFilter);
      if (hf) out.evo_holder_filter = hf;
    }
    if (az.includes('linked') && (a.linkedOwner === 'self' || a.linkedOwner === 'other')) out.linked_owner = a.linkedOwner;
    // 取得元エリアがどちらのプレイヤーのものか（未指定=自分/相手どちらでも）
    if (a.fromZoneOwner === 'self' || a.fromZoneOwner === 'opponent') out.from_owner = a.fromZoneOwner;
    if (a.fromCard && az.some((z) => ['hand','trash','deck','security','battle_area'].includes(z))) out.from_card = a.fromCard;
  }
  if (Array.isArray(a.options) && a.options.length > 0) out.options = a.options.slice();
  // 効果2以降の効果発動ポップアップの表示テキスト（効果1とは別に、その効果に進むときに出す）
  if (a.valueMode) out.value_mode = a.valueMode;
  if (a.blindPick) out.blind_pick = true;
  if (a.orSelf) out.or_self = true;
  if (a.tokenCount && a.tokenCount > 1) out.token_count = a.tokenCount;
  if (a.evolveInto === 'self_card') out.evolve_into = 'self_card';
  if (a.byCause) { out.by_cause = a.byCause; if (a.byCauseSubject) out.by_cause_subject = a.byCauseSubject; }
  if (a.displaySame) out.display_same = true;
  else if (a.displayText && a.displayText.trim()) out.display_text = a.displayText.trim();
  // 上/下（デッキに戻す位置等・hasDeckPosition用）。'both'（どちらか選んで）はエンジン未対応の
  // ため 'select' として出力する（メイン側の serialize と同じ変換規則）
  if (a.deckPosition === 'top') out.position = 'top';
  else if (a.deckPosition === 'bottom') out.position = 'bottom';
  else if (a.deckPosition === 'both') out.position = 'select';
  // per_count / duration / ref / ref_filter
  if (a.perCount && a.perCount > 0 && a.perRef) {
    out.per_count = a.perCount;
    out.ref = a.perRef;
    if (a.perCountMode === 'repeat') out.per_count_mode = 'repeat';
    // 'step' = 基準値はそのままで1つごとに value_step を加算（メイン側の serialize と同じ規則）
    if (a.perCountMode === 'step') {
      out.per_count_mode = 'step';
      if (a.valueStep !== undefined && a.valueStep !== null && !isNaN(Number(a.valueStep))) out.value_step = Number(a.valueStep);
      if (a.valueStepCap) out.value_step_cap = a.valueStepCap;
    }
    if (a.refCount === 'colors') out.ref_count = 'colors';
    const aRefZone = refZoneOut(a.perRef, a.perRefZones);
    if (aRefZone) out.ref_zone = aRefZone;
    if (a.perRefStateCond && a.perRefStateCond.base) {
      out.ref_state = a.perRefStateCond.value
        ? a.perRefStateCond.base + ':' + a.perRefStateCond.value
        : a.perRefStateCond.base;
    }
    const aRefFilter = buildConditionChainFilter(a.perRefFilterChain, a.perRefFilter);
    if (aRefFilter) out.ref_filter = aRefFilter;
  }
  if (a.duration) out.duration = a.duration;
  if (a.costFree) out.cost_free = true;
  if (a.ignoreEvolveCondition) out.ignore_evolve_condition = true;
  if (a.atTurnEnd) out.at_turn_end = a.atTurnEnd === true ? true : a.atTurnEnd;
  if (a.requiresPrevCost) out.requires_prev_cost = true;
  const aFixed = fixedCostOut(a.fixedCost);
  if (aFixed !== undefined) { out.fixed_cost = aFixed; delete out.value; }
  if (a.skipOnPlay) out.skip_on_play = true;
  if (a.enterSuspended) out.enter_suspended = true;
  if (a.reveal) out.reveal = true;
  if (a.action === 'negate') {
    if (a.negateTargetTrigger) out.target_trigger = a.negateTargetTrigger;
    if (a.negateDeny) out.deny = true;
    if (a.negateTargetTrigger === 'main' && a.negateTargetAsType) out.target_as_type = a.negateTargetAsType;
  }
  const targetFilterObj = buildConditionChainFilter(a.targetFilterChain, a.targetFilter);
  if (targetFilterObj) out.filter = targetFilterObj;
  // アタックのアタック先の条件（ED01-10）
  const atfObj = buildFilterObject((a.attackTargetFilter || []).filter((p) => p.base));
  if (atfObj) out.attack_target_filter = atfObj;
  const fromFilterObj = (a.fromFilterChain && a.fromFilterChain.length > 0)
    ? buildConditionChainFilter(a.fromFilterChain, a.fromFilter)
    : buildFilterObjectMaybeOr(a.fromFilter, a.fromFilterOp);
  if (fromFilterObj) out.from_filter = fromFilterObj;
  if (a.fromExcludeSameNameZone) {
    if (!out.from_filter) out.from_filter = {};
    out.from_filter.exclude_same_name_zone = a.fromExcludeSameNameZone;
  }
  const costArr = buildCostArray(a.costs);
  if (costArr) out.cost = costArr;
  // 「その後」等でこの効果だけ独立して任意にする（確認ダイアログをブロック全体から
  // 切り離して個別に出す対応はエンジン側で別途必要。JSON上は正しく区別して保存する）
  if (a.optional) out.optional = true;
  if (a.optionalBy === 'opponent') out.optional_by = 'opponent';
  // 直前の選択肢の続き（nestChainedAltObjs が直前の要素の中へ移す）
  if (a.chainPrev) out.__chain_prev = true;
  // 効果1の「＋ 一緒に行う」（エディタで効果1の行として表示するための印）
  if (a.bundle) out.bundle = true;
  // grant_keyword(_to)/grant_effect: 効果1(appendStep)と同じ意味のフィールドを持つ。
  // 対象の絞り込み(designated)の組み立ても同じロジックを使う。ただし複数キーワードを
  // 「対象を絞り込んだ別ステップ」として追加する分割（appendStep側の複雑なケース）は
  // alt_actions（1エントリ=1ステップ）の構造と噛み合わないため、ここでは単純な
  // カンマ区切りへの集約のみサポートする（対象の絞り込みが必要な複数キーワードは
  // 先頭の1件のみが反映される既知の制約）
  if (out.action === 'grant_keyword' || out.action === 'grant_keyword_to') {
    const entries = getKeywordEntries(a).filter((entry) => entry.keyword);
    if (entries.length > 0) {
      const kwEntry = keywordDict && entries[0].keyword ? keywordDict.find((k) => k.code === entries[0].keyword) : undefined;
      applyDesignatedGroupsTo(out, entries[0], kwEntry);
      out.keyword = entries.map((entry) => entry.keyword).join(',');
      // 2つ目以降のキーワードに入れた数値（「【貫通】と【Sアタック+1】を得る」の 1）も保存する。
      // 以前は1つ目の数値しか見ておらず、2つ目以降の数値は保存で消えていた（P-203）
      if (out.value === undefined) {
        const valued = entries.find((entry) => entry.value !== undefined && entry.value !== '' && entry.value !== null);
        if (valued) { const n = Number(valued.value); out.value = isNaN(n) ? valued.value : n; }
      }
    }
  } else if (out.action === 'grant_effect' && Array.isArray(a.grantedBlocks) && a.grantedBlocks.length > 0) {
    // 独自の効果を付与（カードの効果と同じ画面で組んだ効果ブロック）
    const gr = blocksToRecipe(a.grantedBlocks, keywordDict);
    if (Object.keys(gr).length > 0) out.granted_recipe = gr;
  } else if (out.action === 'grant_effect' && a.grantedStep && a.grantedStep.trigger && a.grantedStep.action) {
    const gs = a.grantedStep;
    const inner: any = { action: gs.action };
    if (gs.value !== undefined && gs.value !== '' && gs.value !== null) {
      const n = Number(gs.value);
      inner.value = isNaN(n) ? gs.value : n;
    }
    if (gs.target) inner.target = gs.target;
    if (gs.duration) inner.duration = gs.duration;
    if (Array.isArray(gs.options) && gs.options.length > 0) inner.options = gs.options.slice();
    Object.assign(inner, resolveCommonPlusChainTriple(gs.conditions, gs.conditionsChain));
    out.granted_recipe = { [gs.trigger]: [inner] };
  }
  // 効果2以降のデッキオープン等のルール（selections / return_to 等に翻訳）
  if (a.action && Array.isArray(a.rules) && a.rules.length > 0) applyRulesToStep(a.action, a.rules, out);
  if (a.actionParams) Object.assign(out, a.actionParams);
  return out;
}

// ConditionPair[] → カード絞り込み用フィルタオブジェクト（step.filter / step.from_filter 共通）。
// targetFilter（アクション対象自身の絞り込み）・fromFilter（進化/登場アクションの取得元
// エリアから選ぶカードの絞り込み）の両方で同じ形を使うため共通化している
// 値を持たない（チェックのみの）条件コード。buildFilterObject の value 必須ガードを迂回する
const NO_VALUE_FILTER_CONDS = new Set(['cond_name_same_self', 'cond_dp_highest', 'cond_dp_lowest', 'cond_cost_highest', 'cond_cost_lowest', 'cond_lv_highest', 'cond_lv_lowest', 'cond_evo_highest', 'cond_evo_lowest', 'cond_target_stack', 'cond_target_evo_source', 'cond_face_down', 'cond_face_up', 'cond_self_rest', 'cond_self_active']);
// DP参照マーカー（cond_dp_le/ge の値が固定数値ではなく「このデジモン/自分/相手/他」のDPを
// 動的参照する指定であることを示す）。数値パースをバイパスしてそのまま文字列で保持する。
// own_pick/opp_pick = 複数該当する場合にプレイヤーが任意で1体選ぶ版（BlockEditor.tsx の
// dpRefBaseOf/dpRefIsPickと対応）
// last_action＝直前の効果で処理したカード / cost_card＝コストで処理したカード（「戻したカードのDP以下の〜」等）
const DP_REF_MARKERS = new Set<string | undefined>(['self', 'own', 'opp', 'other', 'own_pick', 'opp_pick', 'last_action', 'cost_card']);
// DP参照（自分/相手）に「属性で絞り込む」（色/Lv/コスト/特徴）を添付する際のマーカー。
// REF_EXISTS_FILTER_MARKERと同様にconditions配列内でsubjectに付けて目印にするが、
// cond_existsへの変換は行わず、buildFilterObjectWithDpRefFilterで dp_ref_filter という
// 入れ子オブジェクトに分離する（対象自身の条件filterへ誤って混ざらないようにするため）。
// ⚠ エンジン未実装（保存はできるが、dp_ref_filterを読んでDP参照先を絞り込む処理がまだ無い）
export const DP_REF_FILTER_MARKER = '__dp_ref_filter__';
const DP_REF_FILTER_CODES = new Set(['cond_color', 'cond_color_not', 'cond_lv_le', 'cond_lv_ge', 'cond_feature', 'cond_cost_le', 'cond_cost_ge']);
// Lv参照（自分/相手のデジモン。own_lv / own_pick_lv 等）に付ける「属性で絞り込む」の目印。保存は filter.lv_ref_filter
// （「『シードラモン』の記述がある自分のデジモン1体のLv.以下の相手のデジモン」= lv_le:'own_pick_lv' ＋ lv_ref_filter:{description_contains:'シードラモン'}）。⚠ エンジン未対応
export const LV_REF_FILTER_MARKER = '__lv_ref_filter__';
const LV_REF_FILTER_CODES = new Set([...DP_REF_FILTER_CODES, 'cond_lv', 'cond_cost', 'cond_name', 'cond_name_contains', 'cond_description_contains']);

// 参照ゾーン（手札/トラッシュ/セキュリティ/バトルエリア/レスト・アクティブ体数）の量的条件
// （以上/以下/完全一致/より多い/より少ない）。cardMatchesFilterは候補カード単体しか見ないため
// まだ評価されない（エンジン未対応・保存のみ可）。参照先が相手のときのみ<zone>_subject:'opp'
// を保持する（未指定時は自分＝デフォルト）。進化元(cond_has_evo系)は語形が不規則なため別処理
const REF_ZONES = ['hand', 'trash', 'security', 'battle_area', 'state_rest', 'state_active', 'last_action'];
const REF_QUANTS = ['ge', 'le', 'eq', 'gt', 'lt'];
const REF_ZONE_COND_RE = /^cond_(hand|trash|security|battle_area|state_rest|state_active|last_action)_(ge|le|eq|gt|lt)$/;
function applyRefZoneCond(f: Record<string, any>, c: ConditionPair): boolean {
  let zone: string | undefined; let quant: string | undefined;
  const m = REF_ZONE_COND_RE.exec(c.base);
  if (m) { zone = m[1]; quant = m[2]; }
  else if (c.base === 'cond_has_evo') { zone = 'evo_source'; quant = 'ge'; }
  else if (/^cond_has_evo_(le|eq|gt|lt)$/.test(c.base)) { zone = 'evo_source'; quant = c.base.replace('cond_has_evo_', ''); }
  // 対象の条件「進化元の枚数 → 以上/以下/完全一致」（参照「進化元」と同じ filter.evo_source_ge/le/eq に保存）
  else if (/^cond_evo_count_(ge|le|eq|gt|lt)$/.test(c.base)) { zone = 'evo_source'; quant = c.base.replace('cond_evo_count_', ''); }
  else return false;
  const n = parseInt(String(c.value), 10);
  if (!isNaN(n)) f[`${zone}_${quant}`] = n;
  // 数値の代わりに比べる先（'self_card'=このカード / 'opp'=相手の同じ場所 / own_*=自分のデジモン等の同じ場所の枚数）
  else if (['self_card', 'opp', 'own_digimon', 'own_tamer', 'own_card', 'attacker'].includes(String(c.value))) f[`${zone}_${quant}`] = c.value;
  if (c.subject === 'opp') f[`${zone}_subject`] = 'opp';
  return true;
}

// buildFilterObjectのOR対応版。op==='or'かつ条件が2つ以上あれば、各条件を単独filterに
// 分解し {or:[...]} として返す（filter.orはcardMatchesFilterが再帰的にOR評価する。
// エンジン対応済み。例:「名前がタイタモン」か「特徴がタイタン族」のどちらか）
function buildFilterObjectMaybeOr(pairs: ConditionPair[] | undefined, op: 'and' | 'or' | undefined): Record<string, any> | null {
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  if (op === 'or' && pairs.length >= 2) {
    const orFilters = pairs.map((p) => buildFilterObject([p])).filter((f): f is Record<string, any> => !!f);
    return orFilters.length > 0 ? { or: orFilters } : null;
  }
  return buildFilterObject(pairs);
}
// parseFilterObjectのOR対応版。f.orが配列なら各要素を1条件ずつ復元しop='or'を返す
function parseFilterObjectWithOp(f: any): { conds: ConditionPair[]; op: 'and' | 'or' } {
  if (f && Array.isArray(f.or) && f.or.length > 0) {
    const conds = f.or.map((sub: any) => parseFilterObject(sub)[0]).filter((c: ConditionPair | undefined): c is ConditionPair => !!c);
    return { conds, op: 'or' };
  }
  return { conds: parseFilterObject(f), op: 'and' };
}
// ConditionChainEntry[]（AND内包OR）→ カード絞り込み用フィルタオブジェクト。単一セグメントなら
// 通常のbuildFilterObjectと同じ形、複数セグメントなら{...common, or:[segFilter1,segFilter2,...]}
// として返す（cardMatchesFilterはfilter.orを再帰的にOR評価しつつ、他のトップレベルキーとは
// AND評価するため、common条件をトップレベルに乗せるだけでエンジン変更無しに「共通条件」を
// 実現できる）。legacyPairs（「共通条件」欄・chain有無に関わらず常にAND適用）は空でもよい
function buildConditionChainFilter(chain: ConditionChainEntry[] | undefined, legacyPairs: ConditionPair[] | undefined): Record<string, any> | null {
  const commonFilter = buildFilterObjectWithDpRefFilter(legacyPairs) || {};
  if (Array.isArray(chain) && chain.length > 0) {
    const segments = buildConditionChainSegments(chain)
      .map((seg) => seg.filter((p) => p.base))
      .filter((seg) => seg.length > 0);
    if (segments.length > 1) {
      const segFilters = segments.map((seg) => buildFilterObjectWithDpRefFilter(seg)).filter((f): f is Record<string, any> => !!f);
      if (segFilters.length === 0) return Object.keys(commonFilter).length > 0 ? commonFilter : null;
      return { ...commonFilter, or: segFilters };
    }
    if (segments.length === 1) return buildFilterObjectWithDpRefFilter([...(legacyPairs || []).filter((p) => p.base), ...segments[0]]);
  }
  return Object.keys(commonFilter).length > 0 ? commonFilter : null;
}
// buildConditionChainFilterの逆変換。f.orが2件以上ならchainを復元し（f.or以外のトップレベル
// キーは「共通条件」としてpairsに入れる）、1件以下ならchainなし
// evo_holder_filter（どのカードの進化元か）→ 画面の項目
function evoHolderFieldsOf(o: any): { evoHolderFilter?: ConditionPair[]; evoHolderFilterChain?: ConditionChainEntry[] } {
  if (!o || !o.evo_holder_filter || typeof o.evo_holder_filter !== 'object') return {};
  const r = parseConditionChainFilter(o.evo_holder_filter);
  return { evoHolderFilter: r.pairs, ...(r.chain ? { evoHolderFilterChain: r.chain } : {}) };
}
function parseConditionChainFilter(f: any): { pairs: ConditionPair[]; chain?: ConditionChainEntry[] } {
  if (f && Array.isArray(f.or) && f.or.length > 0) {
    const { or, ...common } = f;
    const commonPairs = parseFilterObject(common);
    const segPairsList: ConditionPair[][] = or.map((sub: any) => parseFilterObject(sub)).filter((arr: ConditionPair[]) => arr.length > 0);
    if (segPairsList.length > 1) {
      return {
        pairs: commonPairs,
        chain: segPairsList.map((pairs, idx) => ({ conditions: pairs, op: idx === 0 ? undefined : 'or' as const })),
      };
    }
    if (segPairsList.length === 1) return { pairs: [...commonPairs, ...segPairsList[0]] };
    return { pairs: commonPairs };
  }
  return { pairs: parseFilterObject(f) };
}
// コストの条件の値に使える参照（数値の代わり）。'self_evo_count'＝このカード（効果を持つカード）の進化元の枚数
export const COST_REF_MARKERS: Record<string, string> = {
  self_evo_count: 'このカードの進化元の枚数',
  // 「戻したカードのコスト以下の〜」等: 直前の効果／コストで処理したカードのコスト
  last_action_cost: '直前の効果で処理したカードのコスト',
  cost_card_cost: 'コストで処理したカードのコスト',
};
// Lvの条件の値に使える参照（数値の代わり）。
// 'trigger_source_lv'＝そのデジモン（トリガーの発生元。「アタックしたそのデジモン」等）のLv / 'self_lv'＝このカード（効果を持つカード）のLv
export const LV_REF_MARKERS: Record<string, string> = {
  trigger_source_lv: 'そのデジモンのLv', self_lv: 'このカードのLv',
  // 「自分の手札の枚数以上のLv.の〜」等: 枚数を比べる値にする
  own_hand_count: '自分の手札の枚数', opp_hand_count: '相手の手札の枚数',
  own_security_count: '自分のセキュリティの枚数', opp_security_count: '相手のセキュリティの枚数',
  last_action_lv: '直前の効果で処理したカードのLv', cost_card_lv: 'コストで処理したカードのLv',
  // 自分/相手のデジモン（どれか1体。_pick＝プレイヤーが1体選ぶ）のLv。絞り込みは filter.lv_ref_filter（LV_REF_FILTER_MARKER）
  own_lv: '自分のデジモンのLv', own_pick_lv: '自分のデジモン1体（選ぶ）のLv',
  opp_lv: '相手のデジモンのLv', opp_pick_lv: '相手のデジモン1体（選ぶ）のLv',
};
function lvVal(v: any): number | string | undefined {
  if (typeof v === 'string' && LV_REF_MARKERS[v]) return v;
  const n = parseInt(String(v ?? ''), 10);
  return isNaN(n) ? undefined : n;
}
function costVal(v: any): number | string | undefined {
  if (typeof v === 'string' && COST_REF_MARKERS[v]) return v;
  const n = parseInt(String(v ?? ''), 10);
  return isNaN(n) ? undefined : n;
}
function buildFilterObject(pairs: ConditionPair[] | undefined): Record<string, any> | null {
  if (!Array.isArray(pairs) || pairs.length === 0) return null;
  const f: Record<string, any> = {};
  pairs.forEach((c) => {
    if (!c || !c.base) return;
    // 「異なる」（名前/Lv/記述/色）: 複数枚選ぶ際に同じ属性のカードを重複して選べない制約。
    // 対象/取得元の絞り込みでは filter.distinct_by（属性名の配列）として出力する
    // （例: ダンテモン「進化元から、特徴『アプモン』を持つ名称の異なるカード7枚までをリンク」）
    if (DISTINCT_MARKER_TO_ATTR[c.base]) {
      const attr = DISTINCT_MARKER_TO_ATTR[c.base];
      f.distinct_by = Array.from(new Set([...(f.distinct_by || []), attr]));
      return;
    }
    if (!c.value && !NO_VALUE_FILTER_CONDS.has(c.base)) return;
    if (applyRefZoneCond(f, c)) return;
    const num = (v: any) => { const n = parseInt(String(v), 10); return isNaN(n) ? undefined : n; };
    switch (c.base) {
      case 'cond_color':            f.color = c.value; break;
      case 'cond_color_not':        f.color_not = c.value; break;
      // 「1色の〜」: カードの色の数（LM-023）
      case 'cond_color_count':      { const n = num(c.value); if (n !== undefined) f.color_count = n; break; }
      // 「2色以上の〜」「1色以下の〜」: 色の数の以上/以下
      case 'cond_color_count_ge':   { const n = num(c.value); if (n !== undefined) f.color_count_ge = n; break; }
      case 'cond_color_count_le':   { const n = num(c.value); if (n !== undefined) f.color_count_le = n; break; }
      // 【ブロッカー】等のキーワードを持つ（複数はOR。LM-014）。値はキーワードコード
      case 'cond_has_keyword': {
        const kws = String(c.value || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (kws.length === 1) f.keyword = kws[0]; else if (kws.length > 1) f.keyword = kws;
        break;
      }
      // 「DP合計〜まで」: 選ぶ複数対象のDPの合計がN以下。値は数値か DP 参照（'self'＝このデジモンのDP）。LM-021
      case 'cond_dp_sum_le': { if (DP_REF_MARKERS.has(c.value)) { f.dp_sum_le = c.value; } else { const n = num(c.value); if (n !== undefined) f.dp_sum_le = n; } break; }
      case 'cond_dp':       { if (DP_REF_MARKERS.has(c.value)) { f.dp_le = c.value; f.dp_ge = c.value; } else { const n = num(c.value); if (n !== undefined) { f.dp_le = n; f.dp_ge = n; } } break; }
      case 'cond_dp_le':    { if (DP_REF_MARKERS.has(c.value)) { f.dp_le = c.value; } else { const n = num(c.value); if (n !== undefined) f.dp_le = n; } break; }
      case 'cond_dp_ge':    { if (DP_REF_MARKERS.has(c.value)) { f.dp_ge = c.value; } else { const n = num(c.value); if (n !== undefined) f.dp_ge = n; } break; }
      // 対象候補プール全体との比較が必要なため cardMatchesFilter（カード単体評価）では
      // 判定できず、対象選択処理側で別途「候補一覧の中から絞り込む」実装が必要
      // （エンジン未対応・保存のみ可。現状のところ値は不要なので c.value は見ない）
      case 'cond_dp_highest': f.dp_extreme = 'highest'; break;
      case 'cond_dp_lowest':  f.dp_extreme = 'lowest'; break;
      // 進化元の枚数が最も多い／少ない（「最も進化元枚数が少ない相手のデジモン1体」AD1-013）
      case 'cond_evo_highest': f.evo_extreme = 'highest'; break;
      case 'cond_evo_lowest':  f.evo_extreme = 'lowest'; break;
      // カンマ区切り(複数チェック)なら type_in 配列(OR)、単一値ならこれまで通り type
      case 'cond_type': {
        const types = String(c.value).split(',').map((s) => s.trim()).filter(Boolean);
        if (types.length > 1) f.type_in = types; else f.type = types[0];
        break;
      }
      case 'cond_lv':       { const n = lvVal(c.value); if (n !== undefined) { f.lv_le = n; f.lv_ge = n; } break; }
      case 'cond_cost_in':  { const arr = String(c.value || '').split(',').map((x) => Number(x.trim())).filter((x) => !isNaN(x)); if (arr.length > 0) f.cost_in = arr; break; }
      case 'cond_lv_le':    { const n = lvVal(c.value); if (n !== undefined) f.lv_le = n; break; }
      case 'cond_lv_ge':    { const n = lvVal(c.value); if (n !== undefined) f.lv_ge = n; break; }
      // cond_dp_highest/lowestと同じく候補プール全体との比較が必要（cardMatchesFilterでは
      // 判定できず、対象選択処理側で別途絞り込む実装が必要）
      case 'cond_lv_highest': f.lv_extreme = 'highest'; break;
      case 'cond_lv_lowest':  f.lv_extreme = 'lowest'; break;
      // 「Lv合計〜まで」: 選ぶ複数対象のLvの合計がN以下（例:「Lv合計12まで」→3+5+4体等を選べる）。
      // highest/lowestと同じく候補プール全体（選んだ組合せ）との比較が必要（cardMatchesFilterでは
      // 判定できず、対象選択処理側で別途「合計が閾値以下になる組合せ」を絞り込む実装が必要）
      case 'cond_lv_sum_le': { const n = num(c.value); if (n !== undefined) f.lv_sum_le = n; break; }
      // 登場/使用コスト（cardMatchesFilterがfilter.cost/cost_le/cost_geを読む）
      // 値は数値か参照マーカー（COST_REF_MARKERS。'self_evo_count'＝このカード（効果を持つカード）の進化元の枚数）
      case 'cond_cost':     { const n = costVal(c.value); if (n !== undefined) { f.cost_le = n; f.cost_ge = n; } break; }
      case 'cond_cost_le':  { const n = costVal(c.value); if (n !== undefined) f.cost_le = n; break; }
      case 'cond_cost_ge':  { const n = costVal(c.value); if (n !== undefined) f.cost_ge = n; break; }
      // 「選んだカードと同じ」（直前に選んだカードと指定の属性が同じ。値は 'color' / 'name,color' 等）。
      // 例:「選んだテイマーと同じ色のデジモンカード」→ from_filter.same_as_picked:"color"。⚠ エンジン未実装（filter側）
      case 'cond_same_as_picked': { const v = String(c.value || '').trim(); if (v) f.same_as_picked = v; break; }
      // 「〜と同じ色」（'self' / 'own_digimon' / 'own_digimon,own_tamer' / 'opp' 等）→ filter.color_same_as。⚠ エンジン未対応
      case 'cond_color_same': { const v = String(c.value || '').trim(); if (v) f.color_same_as = v; break; }
      // cond_dp_highest/lowestと同じく候補プール全体との比較が必要（cardMatchesFilterでは
      // 判定できず、対象選択処理側で別途絞り込む実装が必要）
      case 'cond_cost_highest': f.cost_extreme = 'highest'; break;
      case 'cond_cost_lowest':  f.cost_extreme = 'lowest'; break;
      // 「コスト合計〜まで」: 選ぶ複数対象のコストの合計がN以下。lv_sum_leと同様に候補プール
      // 全体（選んだ組合せ）との比較が必要（エンジン未対応・保存のみ可）
      case 'cond_cost_sum_le': { const n = num(c.value); if (n !== undefined) f.cost_sum_le = n; break; }
      // カンマ区切り(複数チェック)なら feature_includes 配列(OR・特徴を "/" で分割して部分一致)、
      // 単一値でも feature_includes を使う（cardMatchesFilter は feature_contains を見ないため）
      case 'cond_feature_contains': {
        const feats = String(c.value).split(',').map((s) => s.trim()).filter(Boolean);
        if (feats.length > 0) f.feature_includes = feats;
        break;
      }
      // 特徴の完全一致（カンマ区切りで複数指定可・OR）。cardMatchesFilterのfilter.featureは
      // Array/単一文字列どちらも受け付ける
      case 'cond_feature': {
        const feats = String(c.value).split(',').map((s) => s.trim()).filter(Boolean);
        if (feats.length === 1) f.feature = feats[0];
        else if (feats.length > 1) f.feature = feats;
        break;
      }
      case 'cond_name':             f.name = c.value; break;
      case 'cond_name_not':         f.name_not = c.value; break;
      case 'cond_name_not_contains': f.name_not_contains = c.value; break;
      case 'cond_name_contains':    f.name_contains = c.value; break;
      // 「このカードと同じ名称の〜」（対象の条件 → 名前/記述 → このカードと同じ）
      case 'cond_name_same_self':   f.same_name_as_self = true; break;
      // 重ねられているカード（対象デジモンの進化元スタック）を対象に含める。
      // target_stack_position未指定=スタック全体/'top'/'bottom'=その一端の1枚/'select'=都度選択
      // （エンジン未対応・保存のみ可）
      case 'cond_target_stack': {
        f.target_stack = true;
        if (c.value) f.target_stack_position = c.value;
        break;
      }
      // 進化元（対象デジモンの進化元スタックのみ・本体カードは含まない）を対象に含める。
      // cond_target_stack（スタック＋本体）とは別概念。position/エンジン対応状況は同様
      case 'cond_target_evo_source': {
        f.target_evo_source = true;
        if (c.value) f.target_evo_source_position = c.value;
        break;
      }
      case 'cond_description':          f.description = c.value; break;
      case 'cond_description_contains': f.description_contains = c.value; break;
      case 'cond_zone':                  f.zone = c.value; break;
      // 裏向き/表向き（perRefFilter等で使用。face_zoneは「どのゾーンについての裏表判定か」の表示専用情報）
      case 'cond_face_down': f.face_down = true; if (c.value) f.face_zone = c.value; break;
      case 'cond_face_up':   f.face_up = true; if (c.value) f.face_zone = c.value; break;
      // 表示形式（レスト/アクティブ）が参照対象と一致するか。値は'self'/'own'/'opp'/'other'の
      // マーカー文字列（DP参照のcond_dp_le/ge:self等と同じ考え方）。エンジン未対応・保存のみ可
      case 'cond_same_state': f.same_state_ref = c.value; break;
      // レスト状態/アクティブ状態の対象だけに絞る（cardMatchesFilterがfilter.suspendedの
      // true/falseで判定する。例:「レスト状態の相手のデジモン全て」「アクティブ状態の相手のデジモン」）
      case 'cond_self_rest':   f.suspended = true; break;
      case 'cond_self_active': f.suspended = false; break;
      case 'cond_self_attacking': f.attacking = true; break;
      case 'cond_self_security_checking': f.security_checking = true; break;
    }
  });
  // 「特徴（完全一致）」と「特徴に〜を含む」が両方ある場合は OR（「特徴に『水棲』を含むか特徴『TB』を持つ」）。
  // カードの特徴について両方を同時に要求する書き方は無いため、自動で or にまとめる
  if (f.feature !== undefined && f.feature_includes !== undefined && f.or === undefined) {
    f.or = [{ feature: f.feature }, { feature_includes: f.feature_includes }];
    delete f.feature;
    delete f.feature_includes;
  }
  // 登場コスト/使用コストの指定（コストの条件のどれかに付いていれば filter.cost_kind）
  const _ck = pairs.find((c) => c && c.costKind && /^cond_cost/.test(c.base));
  if (_ck) f.cost_kind = _ck.costKind;
  return Object.keys(f).length > 0 ? f : null;
}

// buildFilterObjectのDP参照対応版。DP_REF_FILTER_MARKER付きの条件（DP参照先=自分/相手の
// デジモンを絞り込む色/Lv/コスト/特徴）は、対象自身の条件（f.color/f.feature等）に混ぜると
// 「対象自身がその属性を持つこと」という別の意味になってしまうため、f.dp_ref_filterという
// 入れ子オブジェクトに分離して出力する（対象自身の条件とは独立に保持される）
function buildFilterObjectWithDpRefFilter(pairs: ConditionPair[] | undefined): Record<string, any> | null {
  if (!Array.isArray(pairs) || pairs.length === 0) return buildFilterObject(pairs);
  const dpRefPairs = pairs.filter((p) => p && p.subject === DP_REF_FILTER_MARKER && DP_REF_FILTER_CODES.has(p.base));
  const lvRefPairs = pairs.filter((p) => p && p.subject === LV_REF_FILTER_MARKER && LV_REF_FILTER_CODES.has(p.base));
  if (dpRefPairs.length === 0 && lvRefPairs.length === 0) return buildFilterObject(pairs);
  const normalPairs = pairs.filter((p) => !(p && (p.subject === DP_REF_FILTER_MARKER || p.subject === LV_REF_FILTER_MARKER)));
  const base = buildFilterObject(normalPairs) || {};
  const nested = dpRefPairs.length > 0 ? buildFilterObject(dpRefPairs.map((p) => ({ base: p.base, value: p.value }))) : null;
  if (nested) base.dp_ref_filter = nested;
  const lvNested = lvRefPairs.length > 0 ? buildFilterObject(lvRefPairs.map((p) => ({ base: p.base, value: p.value }))) : null;
  if (lvNested) base.lv_ref_filter = lvNested;
  return Object.keys(base).length > 0 ? base : null;
}

// フィルタオブジェクト（step.filter / step.from_filter）→ ConditionPair[]（buildFilterObject の逆変換）
function parseFilterObject(f: any): ConditionPair[] {
  if (!f || typeof f !== 'object') return [];
  const out: ConditionPair[] = [];
  if (f.color)            out.push({ base: 'cond_color',            value: String(f.color) });
  if (f.color_not)        out.push({ base: 'cond_color_not',        value: String(f.color_not) });
  if (f.color_count !== undefined) out.push({ base: 'cond_color_count', value: String(f.color_count) });
  if (f.color_count_ge !== undefined) out.push({ base: 'cond_color_count_ge', value: String(f.color_count_ge) });
  if (f.color_count_le !== undefined) out.push({ base: 'cond_color_count_le', value: String(f.color_count_le) });
  if (f.keyword) out.push({ base: 'cond_has_keyword', value: Array.isArray(f.keyword) ? f.keyword.join(',') : String(f.keyword) });
  if (f.dp_sum_le !== undefined) out.push({ base: 'cond_dp_sum_le', value: String(f.dp_sum_le) });
  if (Array.isArray(f.type_in) && f.type_in.length > 0) {
    out.push({ base: 'cond_type', value: f.type_in.join(',') });
  } else if (f.type) {
    out.push({ base: 'cond_type', value: String(f.type) });
  }
  if (Array.isArray(f.feature_includes) && f.feature_includes.length > 0) {
    out.push({ base: 'cond_feature_contains', value: f.feature_includes.join(',') });
  } else if (f.feature_contains) {
    out.push({ base: 'cond_feature_contains', value: String(f.feature_contains) });
  }
  if (Array.isArray(f.feature) && f.feature.length > 0) {
    out.push({ base: 'cond_feature', value: f.feature.join(',') });
  } else if (f.feature) {
    out.push({ base: 'cond_feature', value: String(f.feature) });
  }
  if (f.name)             out.push({ base: 'cond_name',             value: String(f.name) });
  if (f.name_not)         out.push({ base: 'cond_name_not',         value: String(f.name_not) });
  if (f.name_not_contains) out.push({ base: 'cond_name_not_contains', value: String(f.name_not_contains) });
  if (f.name_contains)    out.push({ base: 'cond_name_contains',    value: String(f.name_contains) });
  if (f.same_name_as_self) out.push({ base: 'cond_name_same_self' });
  if (f.description)          out.push({ base: 'cond_description',          value: String(f.description) });
  if (f.description_contains) out.push({ base: 'cond_description_contains', value: String(f.description_contains) });
  if (f.zone)                 out.push({ base: 'cond_zone',                 value: String(f.zone) });
  if (f.target_stack)         out.push({ base: 'cond_target_stack',         value: f.target_stack_position ? String(f.target_stack_position) : undefined });
  if (f.target_evo_source)    out.push({ base: 'cond_target_evo_source',    value: f.target_evo_source_position ? String(f.target_evo_source_position) : undefined });
  if (f.same_state_ref)       out.push({ base: 'cond_same_state',           value: String(f.same_state_ref) });
  if (f.suspended === true)   out.push({ base: 'cond_self_rest' });
  else if (f.suspended === false) out.push({ base: 'cond_self_active' });
  if (f.attacking === true)   out.push({ base: 'cond_self_attacking' });
  if (f.security_checking === true) out.push({ base: 'cond_self_security_checking' });
  if (Array.isArray(f.distinct_by)) {
    f.distinct_by.forEach((attr: string) => { if (DISTINCT_ATTR_TO_MARKER[attr]) out.push({ base: DISTINCT_ATTR_TO_MARKER[attr] }); });
  }
  REF_ZONES.forEach((zone) => {
    REF_QUANTS.forEach((quant) => {
      const v = f[`${zone}_${quant}`];
      if (v !== undefined) out.push({ base: `cond_${zone}_${quant}`, value: String(v), subject: f[`${zone}_subject`] === 'opp' ? 'opp' : undefined });
    });
  });
  REF_QUANTS.forEach((quant) => {
    const v = f[`evo_source_${quant}`];
    if (v !== undefined) {
      // 数値で比べる以上/以下/完全一致は、対象の条件「進化元の枚数」として読む（比べる先の参照つき・より多い/少ないは従来の参照「進化元」）
      // 比べる先が このデジモン(self_card)／相手(opp)／自分のデジモン(own_digimon) のときも「進化元の枚数」で読む
      if (['ge', 'le', 'eq', 'gt', 'lt'].includes(quant) && (/^\d+$/.test(String(v)) || ['self_card', 'opp', 'own_digimon', 'attacker'].includes(String(v))) && f.evo_source_subject !== 'opp') out.push({ base: 'cond_evo_count_' + quant, value: String(v) });
      else out.push({ base: quant === 'ge' ? 'cond_has_evo' : `cond_has_evo_${quant}`, value: String(v), subject: f.evo_source_subject === 'opp' ? 'opp' : undefined });
    }
  });
  // filter.lv（Lv完全一致の旧形式。手書きレシピ）は Lv「完全一致」として読む（以前は読み込みで消えていた）
  if (f.lv !== undefined && f.lv !== null && f.lv_le === undefined && f.lv_ge === undefined) {
    out.push({ base: 'cond_lv', value: String(f.lv) });
  } else if (f.lv_le !== undefined && f.lv_ge !== undefined && f.lv_le === f.lv_ge) {
    out.push({ base: 'cond_lv', value: String(f.lv_le) });
  } else {
    if (f.lv_le !== undefined) out.push({ base: 'cond_lv_le', value: String(f.lv_le) });
    if (f.lv_ge !== undefined) out.push({ base: 'cond_lv_ge', value: String(f.lv_ge) });
  }
  if (Array.isArray(f.cost_in) && f.cost_in.length > 0) out.push({ base: 'cond_cost_in', value: f.cost_in.join(',') });
  if (f.lv_extreme === 'highest') out.push({ base: 'cond_lv_highest' });
  else if (f.lv_extreme === 'lowest') out.push({ base: 'cond_lv_lowest' });
  if (f.lv_sum_le !== undefined) out.push({ base: 'cond_lv_sum_le', value: String(f.lv_sum_le) });
  if (f.cost_le !== undefined && f.cost_ge !== undefined && f.cost_le === f.cost_ge) {
    out.push({ base: 'cond_cost', value: String(f.cost_le) });
  } else {
    if (f.cost_le !== undefined) out.push({ base: 'cond_cost_le', value: String(f.cost_le) });
    if (f.cost_ge !== undefined) out.push({ base: 'cond_cost_ge', value: String(f.cost_ge) });
  }
  if (f.dp_le !== undefined && f.dp_ge !== undefined && f.dp_le === f.dp_ge) {
    out.push({ base: 'cond_dp', value: String(f.dp_le) });
  } else {
    if (f.dp_le !== undefined) out.push({ base: 'cond_dp_le', value: String(f.dp_le) });
    if (f.dp_ge !== undefined) out.push({ base: 'cond_dp_ge', value: String(f.dp_ge) });
  }
  if (f.dp_extreme === 'highest') out.push({ base: 'cond_dp_highest' });
  else if (f.dp_extreme === 'lowest') out.push({ base: 'cond_dp_lowest' });
  if (f.evo_extreme === 'highest') out.push({ base: 'cond_evo_highest' });
  else if (f.evo_extreme === 'lowest') out.push({ base: 'cond_evo_lowest' });
  if (f.cost_extreme === 'highest') out.push({ base: 'cond_cost_highest' });
  else if (f.cost_extreme === 'lowest') out.push({ base: 'cond_cost_lowest' });
  if (f.cost_sum_le !== undefined) out.push({ base: 'cond_cost_sum_le', value: String(f.cost_sum_le) });
  if (f.face_down) out.push({ base: 'cond_face_down', value: f.face_zone ? String(f.face_zone) : undefined });
  if (f.face_up)   out.push({ base: 'cond_face_up',   value: f.face_zone ? String(f.face_zone) : undefined });
  if (f.same_as_picked) out.push({ base: 'cond_same_as_picked', value: String(f.same_as_picked) });
  if (f.color_same_as) out.push({ base: 'cond_color_same', value: String(f.color_same_as) });
  // DP参照先（自分/相手）を絞り込む属性フィルタ（buildFilterObjectWithDpRefFilterの逆変換）。
  // 入れ子のdp_ref_filterを、DP_REF_FILTER_MARKER付きのConditionPairへ戻して
  // 「属性で絞り込む」パネルの表示を復元する
  if (f.lv_ref_filter && typeof f.lv_ref_filter === 'object') {
    parseFilterObject(f.lv_ref_filter).forEach((p) => out.push({ ...p, subject: LV_REF_FILTER_MARKER }));
  }
  if (f.dp_ref_filter && typeof f.dp_ref_filter === 'object') {
    parseFilterObject(f.dp_ref_filter).forEach((p) => out.push({ ...p, subject: DP_REF_FILTER_MARKER }));
  }
  // filter.cost_kind（登場コスト/使用コスト）はコストの条件の行に付ける
  if (f.cost_kind === 'play' || f.cost_kind === 'use') {
    out.forEach((p) => { if (/^cond_cost/.test(p.base) && p.subject !== DP_REF_FILTER_MARKER) p.costKind = f.cost_kind; });
  }
  return out;
}

// ExtraTarget[]（対象1に加えて自由に追加できる2体目以降の当事者）→ step.targets（JSON）
function buildExtraTargetsArray(extraTargets: ExtraTarget[] | undefined): any[] | undefined {
  if (!Array.isArray(extraTargets) || extraTargets.length === 0) return undefined;
  const out = extraTargets
    .filter((et) => et && et.target)
    .map((et) => {
      const entry: Record<string, any> = { target: et.target };
      const filter = buildConditionChainFilter(et.targetFilterChain, et.targetFilter);
      if (filter) entry.filter = filter;
      return entry;
    });
  return out.length > 0 ? out : undefined;
}

// step.targets（JSON）→ ExtraTarget[]（buildExtraTargetsArray の逆変換）
function parseExtraTargetsArray(raw: any): ExtraTarget[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ExtraTarget[] = raw
    .filter((et) => et && et.target)
    .map((et) => {
      const entry: ExtraTarget = { target: String(et.target) };
      const { pairs, chain } = parseConditionChainFilter(et.filter);
      if (pairs.length > 0) entry.targetFilter = pairs;
      if (chain) entry.targetFilterChain = chain;
      return entry;
    });
  return out.length > 0 ? out : undefined;
}

// keywordDict は「対象」(hasNamedParam) 付きキーワードの絞り込み条件(designated)を
// 組み立てるために使う（passive:[{flag,value,designated}] / grant_keyword等のstep.designated）。
// レシピテンプレートの中身自体はカードのJSONにはベタ展開しない＝常にコード参照のみを
// 保存する。実際の展開はゲームエンジン側がキーワード辞書を実行時に見に行って行う
// 値が無いと意味を持たない条件（特徴/名称/記述/色/タイプ）。カテゴリ選択直後の値なし行が
// 画面に出ないまま残ると "cond_feature_contains" のような値なし条件がJSONへ出てしまうため、
// 出力前にブロック内の全ConditionPairから取り除く
const VALUE_REQUIRED_CONDS = new Set(['cond_feature_contains', 'cond_feature', 'cond_name', 'cond_name_contains', 'cond_description_contains', 'cond_color', 'cond_type']);
function isEmptyValuePair(v: any): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.base === 'string'
    && VALUE_REQUIRED_CONDS.has(v.base) && (v.value == null || String(v.value).trim() === '')
    && Object.keys(v).every((k) => k === 'base' || k === 'value' || k === 'subject');
}
function stripEmptyValuePairs<T>(v: T): T {
  if (Array.isArray(v)) return v.filter((x) => !isEmptyValuePair(x)).map(stripEmptyValuePairs) as unknown as T;
  if (v && typeof v === 'object') {
    const out: any = {};
    Object.entries(v as any).forEach(([k, x]) => { out[k] = stripEmptyValuePairs(x); });
    return out;
  }
  return v;
}

// 「【メイン】効果を発揮」(use_main_effect) は、エディタでは「効果を発揮」＞メイン＞できる と同じ画面で編集する。
// レシピ（エンジン）側は従来どおり use_main_effect のまま（セキュリティ効果の二重発動防止等が action 名を見ているため）。
// 読込: use_main_effect → negate + target_trigger:'main' / 保存: このカード自身の「メイン効果を発揮できる」→ use_main_effect
const _isSelfOrNone = (t: any) => t === undefined || t === '' || t === 'self' || t === 'self_card';
function mapActionsDeep(v: any, fn: (o: any) => any): any {
  if (Array.isArray(v)) return v.map((x) => mapActionsDeep(x, fn));
  if (!v || typeof v !== 'object') return v;
  const out: any = {};
  Object.keys(v).forEach((k) => { out[k] = mapActionsDeep(v[k], fn); });
  return typeof out.action === 'string' ? fn(out) : out;
}
function useMainEffectToNegate(o: any): any {
  if (o.action !== 'use_main_effect') return o;
  return { ...o, action: 'negate', target_trigger: 'main' };
}
function negateMainToUseMainEffect(o: any): any {
  if (o.action !== 'negate' || o.target_trigger !== 'main' || o.deny || !_isSelfOrNone(o.target)) return o;
  const { target_trigger: _tt, ...rest } = o;
  void _tt;
  return { ...rest, action: 'use_main_effect' };
}

// 「デッキに戻す」で🎯対象を「自分のトラッシュ」等にしたもの（エディタ）⇔ own_card + from:'trash' + from_owner（エンジン）。
// エンジンの return_deck は step.from から取るので、保存時に変換する。読込時は逆にして対象欄に「トラッシュ」を出す
const RETURN_DECK_ZONE_TARGET = /^(own|opponent)_(hand|trash)$/;
function returnDeckZoneTargetToFrom(o: any): any {
  if (o.action !== 'return_deck' || typeof o.target !== 'string') return o;
  const base = o.target.split(':')[0];
  const m = base.match(RETURN_DECK_ZONE_TARGET);
  if (!m) return o;
  return { ...o, target: (m[1] === 'own' ? 'own_card' : 'opponent_card') + o.target.substring(base.length), from: m[2], from_owner: m[1] === 'own' ? 'self' : 'opponent' };
}
function returnDeckFromToZoneTarget(o: any): any {
  if (o.action !== 'return_deck' || typeof o.target !== 'string' || (o.from !== 'hand' && o.from !== 'trash')) return o;
  const base = o.target.split(':')[0];
  const owner = base === 'own_card' ? 'self' : base === 'opponent_card' ? 'opponent' : '';
  if (!owner || (o.from_owner && o.from_owner !== owner)) return o;
  const { from: _f, from_owner: _fo, ...rest } = o;
  void _f; void _fo;
  return { ...rest, target: (owner === 'self' ? 'own_' : 'opponent_') + o.from + o.target.substring(base.length) };
}

// 新しいアクション専用の項目（エディタでは EffectBlock/AltAction.actionParams、JSON では step のトップレベル）
//   value_from: 値を参照で決める { ref:'last_action'|'cost_card', attr:'cost'|'dp'|'lv', sign?:'minus' }（旧 'cost_card_play_cost' は読込時に変換）
//   cap_action / cap_attr / cap_scope: 効果の上限を修正（effect_cap_modify）。cap_action＝どのアクションか（destroy/dp_minus 等）、
//     cap_attr＝対象を絞る上限の基準（dp/cost/lv。消滅等のときだけ）。旧 cap_kind（dp_destroy_max 等）は読込時に変換
//   categories: カードカテゴリーを宣言（declare_category）の選択肢
//   deck_owner / security_owner: 相手のデッキ・セキュリティを扱う（deck_open / security_open）
//   pick_to / rest_to: security_open で選んだカードの置き先・残りの戻し先
export const ACTION_PARAM_KEYS = ['value_from', 'cap_action', 'cap_attr', 'cap_scope', 'categories', 'deck_owner', 'security_owner', 'pick_to', 'rest_to', 'open_position'];
// 効果2以降（alt_actions）には効果1の専用欄（immuneCardType 等）が無いので、その分も actionParams で持つ
const ALT_ONLY_PARAM_KEYS = ['source_type'];
function pickActionParams(step: any, extraKeys: string[] = []): Record<string, any> | undefined {
  if (!step || typeof step !== 'object') return undefined;
  const out: Record<string, any> = {};
  [...ACTION_PARAM_KEYS, ...extraKeys].forEach((k) => { if (step[k] !== undefined) out[k] = step[k]; });
  if (out.value_from === 'cost_card_play_cost') out.value_from = { ref: 'cost_card', attr: 'cost', sign: 'minus' };
  // 旧 cap_kind（2026-10-27 の初版）→ cap_action + cap_attr
  const OLD_CAP: Record<string, [string, string?]> = { dp_destroy_max: ['destroy', 'dp'], cost_destroy_max: ['destroy', 'cost'], lv_max: ['destroy', 'lv'], dp_minus_amount: ['dp_minus'], dp_plus_amount: ['dp_plus'] };
  if (step.cap_kind && OLD_CAP[step.cap_kind] && !out.cap_action) {
    out.cap_action = OLD_CAP[step.cap_kind][0];
    if (OLD_CAP[step.cap_kind][1]) out.cap_attr = OLD_CAP[step.cap_kind][1];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// 対象が手札/トラッシュ/デッキ（own_hand 等）なのに「進化元」「重ねられているカード」の指定が残っていたら外す。
// 対象をデジモン→手札に切り替えると進化元ボタンが表示されなくなり、画面から消せないまま保存されていた（LM-005）
const ZONE_TARGET_RE = /^(own|opponent|opp|both)_(hand|trash|deck)(_or_|$)/;
function dropStaleStackFilter(o: any): any {
  if (typeof o.target !== 'string' || !ZONE_TARGET_RE.test(o.target.split(':')[0]) || !o.filter || typeof o.filter !== 'object') return o;
  const keys = ['target_evo_source', 'target_evo_source_position', 'target_stack', 'target_stack_position'];
  if (!keys.some((k) => k in o.filter)) return o;
  const f = { ...o.filter };
  keys.forEach((k) => delete f[k]);
  const out = { ...o };
  if (Object.keys(f).length > 0) out.filter = f; else delete out.filter;
  return out;
}

// 「このカードの下に置く」(place_under_self) は置き先を見ず常にこのカードの下に置く。置き先に「このカード」以外
// （そのデジモン・自分のデジモン等）が入っていたら「進化元の下に置く」(place_under_digimon) で保存する。
// 置き先を「そのデジモン」に変えてもアクションが切り替わらず、このデジモン自身の下に置くレシピになっていた（LM-026）
const PLACE_DEST_TARGETS = new Set(['same_target', 'target_trigger_source', 'own', 'target_other_own', 'opponent', 'own_tamer', 'target_other_own_tamer', 'opponent_tamer']);
function placeUnderSelfToDigimon(o: any): any {
  if (o.action !== 'place_under_self') return o;
  // own_card 等（カード）は旧来の「置くカード」の指定（BT26-089 等のテイマーのコスト）なので変えない。置き先としか読めないものだけ
  const base = String(o.target || '').split(':')[0];
  if (!PLACE_DEST_TARGETS.has(base)) return o;
  return { ...o, action: /tamer/.test(base) ? 'place_under_tamer' : 'place_under_digimon' };
}

// トリガー自体が自分（相手）のターンに限られる（継続効果【自分のターン】・自分のターン開始/終了時・【メイン】等）のに、
// トリガー条件に同じ「発動ターン：自分（相手）」が重ねて入っていたら外す（古いエディタで作ったレシピの名残。LM-011 等）
const OWN_TURN_TRIGGERS = new Set(['during_own_turn', 'on_own_turn_start', 'on_own_turn_end', 'on_main_phase_start', 'main']);
const OPP_TURN_TRIGGERS = new Set(['during_opp_turn', 'on_opp_turn_start', 'on_opp_turn_end', 'on_opp_main_phase_start']);
function stripRedundantTurnConds(container: Record<string, any>): void {
  Object.keys(container).forEach((key) => {
    const v = container[key];
    if (v && !Array.isArray(v) && typeof v === 'object' && (key === 'evo_source' || key === 'link')) { stripRedundantTurnConds(v); return; }
    if (!Array.isArray(v)) return;
    const codes = key.split(',');
    const drop = codes.every((c) => OWN_TURN_TRIGGERS.has(c)) ? 'cond_during_own_turn'
      : codes.every((c) => OPP_TURN_TRIGGERS.has(c)) ? 'cond_during_opp_turn' : '';
    if (!drop) return;
    v.forEach((st: any) => {
      if (!st || !Array.isArray(st.trigger_conditions) || !st.trigger_conditions.includes(drop)) return;
      st.trigger_conditions = st.trigger_conditions.filter((c: string) => c !== drop);
      if (st.trigger_conditions.length === 0) delete st.trigger_conditions;
    });
  });
}

// ディレイ本体は「このカードを破棄する」だけで、対象・取得元（📥）・取得元カードの条件を持たない（それらはディレイ効果側の設定）。
// アクションをディレイに変える前の設定が残ると、ディレイの画面には欄が出ないので消せなかった（LM-058 / LM-065）
// セーブ（このカードを自分のテイマー1体の下に置く）も同じく、置くカード・置き先が決まっているので持たない
function dropDelayLeftovers(o: any): any {
  if (o.action !== 'delay' && o.action !== 'save') return o;
  const keys = ['target', 'from', 'from_owner', 'from_filter'];
  if (!keys.some((k) => k in o)) return o;
  const out = { ...o };
  keys.forEach((k) => delete out[k]);
  return out;
}

export function blocksToRecipe(rawBlocks: EffectBlock[], keywordDict?: DictEntry[]): Record<string, any> {
  const r = [negateMainToUseMainEffect, returnDeckZoneTargetToFrom, dropStaleStackFilter, placeUnderSelfToDigimon, dropDelayLeftovers]
    .reduce((acc, fn) => mapActionsDeep(acc, fn), _blocksToRecipeRaw(rawBlocks, keywordDict));
  stripRedundantTurnConds(r);
  return r;
}
function _blocksToRecipeRaw(rawBlocks: EffectBlock[], keywordDict?: DictEntry[]): Record<string, any> {
  const blocks = stripEmptyValuePairs(rawBlocks);
  const recipe: Record<string, any> = {};
  blocks.forEach((b) => {
    // 区分の複数選択（例:「メイン」+「セキュリティ」で全く同じ内容を発動する）。
    // 2件以上のときのみ意味を持ち、1件以下ならsectionのみを見る（triggers/triggerと同じ規約）
    const sectionList = (b.sections && b.sections.length > 0) ? b.sections : (b.section ? [b.section] : ['main' as const]);
    const hasSecurity = sectionList.includes('security');
    const otherSections = sectionList.filter((s) => s !== 'security');
    if (hasSecurity) {
      if (otherSections.length > 0) {
        // 他の区分と併用: レシピを二重に書き出さずに済むよう、recipe.securityには
        // step配列を複製せず、参照先トリガーコードの文字列だけを書く（例: security:"on_destroy"）。
        // エンジン側は_lookupTriggerStepsBaseでこの文字列値を検出し、参照先のstepをそのまま
        // 解決する（1段のみ）。'passive'（キーワード宣言）はcontainer.passive（カード全体で
        // 共有する配列）に出力され、他トリガー同様のtrigger-keyed配列を持たないため参照できない
        // （ミラー対象から除外。UI側でも選べないようガード済み）
        if (b.trigger && b.trigger !== 'passive') recipe.security = b.trigger;
      } else {
        // セキュリティ単独選択: 従来通りトリガー入力不要でstep配列をそのまま出力する
        appendStep(recipe, { ...b, trigger: 'security' }, keywordDict);
      }
    }
    // トリガー複数選択: 「登場時/進化時どちらでも同じ効果」のように、複数トリガーで
    // 同一内容のstepを発動する場合。冗長な重複出力を避けるため、"on_move,on_play"の
    // ようにカンマ区切りの1キーへまとめて出力する（エンジン側は_lookupTriggerStepsで
    // カンマ区切りキーも解決できる。1件のみなら従来通り単一トリガーコードのまま）。
    // 'passive'（キーワードのパッシブ宣言）は常に単一選択のため、まとめ対象にはならない。
    // triggerTimingByCode で個別の発動ターンが指定されているトリガーがあれば、
    // 発動ターン（＝実際のtrigger_conditions内容）が同じもの同士でグループ化し、
    // グループごとに別々のstepとして出力する（グループが1つだけなら従来通り1step）
    const triggerList = (b.triggers && b.triggers.length > 0) ? b.triggers : (b.trigger ? [b.trigger] : []);
    if (triggerList.length === 0) return;
    otherSections.forEach((section) => {
      const groups = groupTriggersByTiming(triggerList, b);
      groups.forEach(({ codes, conditions, subject, subjectByCode }) => {
        const combinedTrig = codes.join(',');
        const bForGroup = { ...b, triggerConditions: conditions, triggerSubject: subject, triggerSubjectByCode: subjectByCode };
        if (section === 'evo_source') {
          recipe.evo_source = recipe.evo_source || {};
          appendStep(recipe.evo_source, { ...bForGroup, trigger: combinedTrig }, keywordDict);
        } else if (section === 'link') {
          // リンク効果は進化元効果と同じ構造（during_own_turn等のトリガーでネスト）。
          // 「リンクしている間」という状態はcard.linkedCardsで表現されるため、
          // トリガー自体は進化元と同様に発動タイミングの指定として使う
          recipe.link = recipe.link || {};
          appendStep(recipe.link, { ...bForGroup, trigger: combinedTrig }, keywordDict);
        } else {
          appendStep(recipe, { ...bForGroup, trigger: combinedTrig }, keywordDict);
        }
      });
    });
  });
  return recipe;
}

// triggerTimingByCode/triggerSubjectByCode に基づき、triggerList を「実際に出力される
// trigger_conditions（発動タイミング）が同じもの同士」にグループ化する。
// 個別指定が無いトリガーは block共有の triggerConditions/triggerSubject をそのまま使う
// （＝従来通りの挙動、後方互換）。発動主体(subject)がコードごとに異なっていても
// 別stepには分割せず、1つのstepへまとめてsubject_by_codeとして出力する
// （例:「相手がレストしたとき」か「自分のテイマーの下が破棄されたとき」の
// どちらでも同じ効果、のようなケースで、display_text/action/filter等を
// コードの数だけ重複出力しないため）。エンジン側は各トリガーの発火関数が
// 「今どのトリガーコードをスキャンしているか」を知っているので、
// step.subject_by_code[そのコード] を優先して解決できる
function groupTriggersByTiming(triggerList: string[], b: EffectBlock): { codes: string[]; conditions: ConditionPair[]; subject?: string; subjectByCode?: Record<string, string> }[] {
  const overrides = b.triggerTimingByCode || {};
  const subjectOverrides = b.triggerSubjectByCode || {};
  const resolve = (code: string): ConditionPair[] => {
    const t = overrides[code];
    if (t === 'self') return [{ base: 'cond_during_own_turn' }];
    if (t === 'opp') return [{ base: 'cond_during_opp_turn' }];
    if (t === 'any') return [];
    return b.triggerConditions || []; // 個別指定なし → 共有条件（従来通り）
  };
  const resolveSubject = (code: string): string | undefined =>
    subjectOverrides[code] !== undefined ? subjectOverrides[code] : b.triggerSubject;
  const groups: { key: string; codes: string[]; conditions: ConditionPair[]; subjects: Record<string, string | undefined> }[] = [];
  triggerList.forEach((code) => {
    const conditions = resolve(code);
    const subject = resolveSubject(code);
    const key = conditions.filter((p) => p.base).map(pairToString).join('|');
    const existing = groups.find((g) => g.key === key);
    if (existing) { existing.codes.push(code); existing.subjects[code] = subject; }
    else groups.push({ key, codes: [code], conditions, subjects: { [code]: subject } });
  });
  return groups.map(({ codes, conditions, subjects }) => {
    const distinctSubjects = Array.from(new Set(Object.values(subjects).filter((s): s is string => s !== undefined)));
    if (codes.length <= 1 || distinctSubjects.length <= 1) {
      return { codes, conditions, subject: distinctSubjects[0] };
    }
    const subjectByCode: Record<string, string> = {};
    codes.forEach((c) => { const s = subjects[c]; if (s !== undefined) subjectByCode[c] = s; });
    return { codes, conditions, subjectByCode };
  });
}

// ConditionPair[]（+AND/OR）から、条件一式のJSONフィールド（condition/when/
// extra_conditions/condition_op）を組み立てる（appendStepの発動条件serializeと同じ規則）
const FEATURE_OR_CODES = new Set(['cond_feature', 'cond_feature_contains']);
function buildDesignatedConditionFields(conds: ConditionPair[], op: 'and' | 'or'): {
  condition?: string; when?: string; extra_conditions?: string[]; condition_op?: 'or'; condition_chain?: { conditions: string[] }[];
} {
  const valid0 = (conds || []).filter((p) => p.base);
  // 「特徴（完全一致）」と「特徴に〜を含む」が両方ある場合は OR（condition_chain の別々の選択肢）にする。
  // それ以外の条件（Lv等）は共通条件として condition/when に残す
  if (op === 'and' && valid0.some((p) => p.base === 'cond_feature') && valid0.some((p) => p.base === 'cond_feature_contains')) {
    const feats = valid0.filter((p) => FEATURE_OR_CODES.has(p.base));
    const rest = valid0.filter((p) => !FEATURE_OR_CODES.has(p.base));
    return { ...buildDesignatedConditionFields(rest, 'and'), condition_chain: feats.map((p) => ({ conditions: [pairToString(p)] })) };
  }
  const valid = valid0;
  const out: { condition?: string; when?: string; extra_conditions?: string[]; condition_op?: 'or' } = {};
  if (valid.length >= 1) out.condition = pairToString(valid[0]);
  if (valid.length >= 2) out.when = pairToString(valid[1]);
  if (valid.length >= 3) out.extra_conditions = valid.slice(2).map(pairToString);
  if (valid.length >= 2 && op === 'or') out.condition_op = 'or';
  return out;
}

// designated（{condition, when, extra_conditions, condition_op, condition_chain}）→
// ConditionPair[]+AND/OR+チェーン。buildDesignatedConditionFields/resolveCommonPlusChainTripleの
// 逆変換（パッシブキーワードの「対象」欄をカード編集画面で再度開いた時に、保存済みの
// 絞り込み条件をUIへ復元するために使う）
function parseDesignatedFields(d: any): { conds: ConditionPair[]; op: 'and' | 'or'; conditionChain?: ConditionChainEntry[] } {
  const conds: ConditionPair[] = [];
  if (d?.condition) conds.push(stringToPair(String(d.condition)));
  if (d?.when) conds.push(stringToPair(String(d.when)));
  if (Array.isArray(d?.extra_conditions)) {
    d.extra_conditions.forEach((s: string) => conds.push(stringToPair(String(s))));
  }
  return { conds, op: d?.condition_op === 'or' ? 'or' : 'and', conditionChain: parseConditionChainStrings(d?.condition_chain) };
}

// ブロックが持つキーワードの一覧を返す（パッシブ/キーワード付与 共通）。
// keywordEntries（複数選択UI）があればそちらを優先し、無ければ従来の単一
// keyword/value/keywordParamConditions* から1件だけのリストを合成する（後方互換）
// モードを持つキーワード。withTarget のモードだけ「対象」（designated）を入力・保存する
// （「ブラスト〇〇」: 進化＝ブラスト進化 / ジョグレス＝ブラストジョグレス《「A」+「B」》）
// 色を選ぶキーワード（「このカードは黒でも色条件を満たせる」→ alt_use_color + colors:['黒']）
export const KEYWORD_COLOR_PARAM = new Set(['alt_use_color']);
export const KEYWORD_MODES: Record<string, { code: string; label: string; withTarget?: boolean }[]> = {
  blast: [{ code: 'evolve', label: '進化' }, { code: 'jogress', label: 'ジョグレス', withTarget: true }],
};
export function keywordModeAllowsTarget(keyword: string | undefined, mode: string | undefined): boolean {
  const modes = keyword ? KEYWORD_MODES[keyword] : undefined;
  if (!modes) return true;
  return !!modes.find((m) => m.code === mode && m.withTarget);
}
export function getKeywordEntries(b: {
  keyword?: string;
  keywordMode?: string;
  keywordColors?: string[];
  value?: number | string;
  keywordParamConditions?: ConditionPair[];
  keywordParamConditionsOp?: 'and' | 'or';
  keywordCount?: number | string;
  keywordDesignatedGroups?: DesignatedGroup[];
  keywordCommonConditions?: ConditionPair[];
  keywordCommonConditionsOp?: 'and' | 'or';
  keywordCommonConditionsChain?: ConditionChainEntry[];
  keywordEntries?: KeywordEntry[];
}): KeywordEntry[] {
  if (Array.isArray(b.keywordEntries) && b.keywordEntries.length > 0) return b.keywordEntries;
  if (b.keyword) {
    return [{
      keyword: b.keyword,
      mode: b.keywordMode,
      colors: b.keywordColors,
      value: b.value,
      keywordParamConditions: b.keywordParamConditions,
      keywordParamConditionsOp: b.keywordParamConditionsOp,
      count: b.keywordCount,
      designatedGroups: b.keywordDesignatedGroups,
      commonConditions: b.keywordCommonConditions,
      commonConditionsOp: b.keywordCommonConditionsOp,
      commonConditionsChain: b.keywordCommonConditionsChain,
    }];
  }
  return [];
}

// entry の「対象」絞り込み条件＋枚数を、常に1組以上のグループ配列として返す。
// designatedGroups があればそのまま、無ければ従来の単一 keywordParamConditions/count
// から1組だけのグループを合成する（後方互換）
export function getDesignatedGroups(entry: KeywordEntry): DesignatedGroup[] {
  if (Array.isArray(entry.designatedGroups) && entry.designatedGroups.length > 0) return entry.designatedGroups;
  if (Array.isArray(entry.keywordParamConditions) && entry.keywordParamConditions.length > 0) {
    return [{
      conditions: entry.keywordParamConditions,
      conditionsOp: entry.keywordParamConditionsOp || 'and',
      count: entry.count,
    }];
  }
  return [];
}

// 「名前/Lv/記述/色」カテゴリの「異なる」バリアント（値不要のプレースホルダー条件）→
// distinct_by に書き出す属性名。エディタのCATEGORY_VARIANTSに追加したコードと対応する
export const DISTINCT_MARKER_TO_ATTR: Record<string, string> = {
  cond_name_distinct: 'name',
  cond_lv_distinct: 'lv',
  cond_description_distinct: 'description',
  cond_color_distinct: 'color',
};
export const DISTINCT_ATTR_TO_MARKER: Record<string, string> = Object.fromEntries(
  Object.entries(DISTINCT_MARKER_TO_ATTR).map(([k, v]) => [v, k])
);

// DesignatedGroup[] → JSON出力用の配列（各要素が {condition?,when?,extra_conditions?,
// condition_op?,condition_chain?,count?,distinct_by?}）。1組だけなら呼び出し側で従来の
// designated/count として単純出力し、2組以上のときだけこの配列(p.designated_groups)を使う。
// conditions に「異なる」プレースホルダー（cond_name_distinct等）が混ざっていれば、
// 通常のcondition/when/extra_conditionsには含めず distinct_by（属性名の配列）へ抜き出す。
// 各グループにはそのグループ固有の条件だけを積む（共通条件は混ぜ込まない）。
// 共通条件は呼び出し側(applyDesignatedGroupsTo)が designated_common として別枠出力する。
// g.conditionChain（グループ内の「特徴A AND Lv5 OR 名前B」等・AND内包OR）は
// resolveCommonPlusChainTripleでg.conditionsと合成し、2セグメント以上ならcondition_chainを出力する
function buildDesignatedGroupsFields(groups: DesignatedGroup[]): Array<{
  condition?: string; when?: string; extra_conditions?: string[]; condition_op?: 'or'; condition_chain?: { conditions: string[] }[]; count?: number | string; distinct_by?: string[];
}> {
  return groups.map((g) => {
    const conds = g.conditions || [];
    const realConds = conds.filter((c) => !DISTINCT_MARKER_TO_ATTR[c.base]);
    // 「異なる」は、条件欄のどこ（共通の欄・OR の選択肢の欄）に入れても拾う（以前は OR の欄＝conditionChain に入れると保存で消えていた）
    const chainConds = Array.isArray(g.conditionChain) ? g.conditionChain.flatMap((e) => e.conditions || []) : [];
    const distinctAttrs = Array.from(new Set([...conds, ...chainConds]
      .filter((c) => c && DISTINCT_MARKER_TO_ATTR[c.base])
      .map((c) => DISTINCT_MARKER_TO_ATTR[c.base])));
    // 実際に2セグメント以上のOR連結を組んだ場合だけチェーン経路を使う。チェーン未使用の
    // 既存データ（conditionsOpによる単純AND/OR）は従来通りの出力のまま維持する
    // 条件欄（conditionChain）に入れた条件は、ORが無い（1つだけ）でも共通条件と合わせて出力する。
    // 以前は2つ以上のときだけ見ていたため、各グループに「Lv完全一致5」等を1つだけ入れると保存で消えていた
    const chainSegCount = Array.isArray(g.conditionChain)
      ? buildConditionChainSegments(g.conditionChain).map((seg) => seg.filter((p) => p.base && !DISTINCT_MARKER_TO_ATTR[p.base])).filter((seg) => seg.length > 0).length
      : 0;
    const fields = chainSegCount > 0
      ? resolveCommonPlusChainTriple(realConds, (g.conditionChain || []).map((e) => ({ ...e, conditions: (e.conditions || []).filter((p) => !DISTINCT_MARKER_TO_ATTR[p.base]) })))
      : buildDesignatedConditionFields(realConds, g.conditionsOp || 'and');
    const out: any = { ...fields };
    if (g.count !== undefined && g.count !== '' && g.count !== null) {
      const n = Number(g.count);
      out.count = isNaN(n) ? g.count : n;
    }
    if (distinctAttrs.length > 0) out.distinct_by = distinctAttrs;
    return out;
  });
}

// entry の「対象」絞り込み条件＋枚数を target（passiveのp、またはgrant_keywordのstep）へ
// 書き込む。1組なら designated/count、2組以上なら designated_groups として出力する。
// 2組以上のとき、共通条件（entry.commonConditions）があれば designated_common として
// 別枠で出力する（各グループの条件には混ぜ込まない＝JSON上も「共通」のまま保持される。
// エンジン側が実行時に、この共通条件を各コストアイテムの判定にAND合成する）
function applyDesignatedGroupsTo(target: any, entry: KeywordEntry, kwEntry?: DictEntry): void {
  if (!kwEntry?.hasNamedParam) return;
  const groups = getDesignatedGroups(entry);
  const isOrGroups = groups.length > 1 && groups.some((g) => g.op === 'or');
  // 「好きな枚数（1枚以上）」（デジクロス）: designated_groups はAND時と同じ形で、designated_mode:'any' を付ける
  const isAnyGroups = !isOrGroups && groups.length > 1 && groups.some((g) => g.op === 'any');
  if (isOrGroups) {
    // グループ間に「OR」（例:「Lv4以下のクロノモン、または特徴TS」）が1つでも指定されていれば、
    // 複数カード要求(designated_groups=AND/別々の候補)ではなく、1枚を選ぶ単一designatedとして
    // condition_chain（各グループ=1セグメント、group.opでAND合成/OR新セグメントを決定）を出力する。
    // 「異なる」バリアント（cond_lv_distinct等）は各グループの条件からは抜き出し、
    // designated.distinct_by として出力する（例: 巨神兵器「『クロノモン』の記述があるか
    // 特徴『神人型』を持つ、Lvの異なるカード5枚」。単一designatedと同じく
    // _substituteDesignatedNameJS が cost item へ丸ごとコピーするのでエンジン側は対応済み）
    const distinctAttrs = Array.from(new Set(groups.flatMap((g) => (g.conditions || [])
      .filter((c) => DISTINCT_MARKER_TO_ATTR[c.base]).map((c) => DISTINCT_MARKER_TO_ATTR[c.base]))));
    const chain: ConditionChainEntry[] = groups.map((g) => ({
      conditions: (g.conditions || []).filter((c) => !DISTINCT_MARKER_TO_ATTR[c.base]), op: g.op === 'any' ? 'and' : g.op,
    }));
    const { flatPairs, chainOut } = resolveChainField([], chain);
    const commonPairs = (entry.commonConditions || []).filter((c) => c.base);
    // 空のグループを除いた結果1セグメントに収束した場合は、そのセグメントを共通条件と
    // AND合成して通常のcondition/whenとして出す（これをしないと条件ごと消えてしまう）
    const common: any = buildDesignatedConditionFields(chainOut ? commonPairs : [...commonPairs, ...flatPairs], 'and');
    // condition_chainはdesignatedオブジェクトの中に入れる（_substituteDesignatedNameJSが
    // Object.assign(out, target.designated)でcost itemへ丸ごとコピーするため、こうしないと
    // condition_chainがcost item側へ渡らない）
    if (chainOut) common.condition_chain = chainOut;
    if (distinctAttrs.length > 0) common.distinct_by = distinctAttrs;
    if (Object.keys(common).length > 0) target.designated = common;
    const firstCount = groups[0]?.count;
    if (firstCount !== undefined && firstCount !== '' && firstCount !== null) {
      const n = Number(firstCount);
      target.count = isNaN(n) ? firstCount : n;
    }
    return;
  }
  if (groups.length === 1) {
    const fields = buildDesignatedGroupsFields(groups)[0];
    const { count: gCount, ...designated } = fields;
    if (Object.keys(designated).length > 0) target.designated = designated;
    if (gCount !== undefined) target.count = gCount;
  } else if (groups.length > 1) {
    target.designated_groups = buildDesignatedGroupsFields(groups);
    if (isAnyGroups) target.designated_mode = 'any';
    // commonConditionsChainが複数セグメントに収束する場合のみdesignated_common_chainとして
    // 別出力（⚠エンジン未対応・保存のみ）。1セグメントに収束する場合は従来通り
    // designated_common（condition/when/extra_conditions）へ畳み込む
    const { flatPairs: validCommon, chainOut: commonChain } = resolveChainField(entry.commonConditions, entry.commonConditionsChain);
    // OR（複数セグメント）のときは designated_common に1つ目の選択肢を書かない
    // （書くと「1つ目の選択肢 AND …」として全グループに掛かり、2つ目以降の選択肢が選べなくなる）
    const common = commonChain ? {} : buildDesignatedConditionFields(validCommon, entry.commonConditionsOp || 'and');
    if (Object.keys(common).length > 0) target.designated_common = common;
    if (commonChain) target.designated_common_chain = commonChain;
  }
}

// 「直前の効果に適用」の修正（コスト上限+/- ・効果の上限/数値を修正）を、同じ区間の直前の効果（無ければ区間の先頭 headObj）の
// filter.<cost|dp|lv>_le_mod に埋め込み、その修正自体は alt_actions から外す。「その後」の各区間にも使う
function embedPrevMods(headObj: any, seg: AltAction[], altObjs: any[]): any[] {
  const removeIdx: number[] = [];
  seg.forEach((a, i) => {
    const modKey = prevModKeyOf(a);
    if (!modKey) return;
    const amountRaw = a.value !== undefined && a.value !== '' && a.value !== null ? Number(a.value) : 1;
    const amountNum = isNaN(amountRaw) ? 1 : amountRaw;
    const mod: any = {
      sign: a.action === 'cost_limit_minus' || amountNum < 0 ? '-' : '+',
      amount: Math.abs(amountNum),
    };
    if (a.perCount && Number(a.perCount) > 0 && a.perRef) {
      mod.per_count = Number(a.perCount);
      mod.per_ref = a.perRef;
      if (a.perCountMode === 'repeat') mod.per_count_mode = 'repeat';
      if (a.perCountMode === 'step') {
        mod.per_count_mode = 'step';
        if (a.valueStep !== undefined && a.valueStep !== null && !isNaN(Number(a.valueStep))) mod.value_step = Number(a.valueStep);
        if (a.valueStepCap) mod.value_step_cap = a.valueStepCap;
      }
      if (a.refCount === 'colors') mod.ref_count = 'colors';
      const modRefZone = refZoneOut(a.perRef, a.perRefZones);
      if (modRefZone) mod.ref_zone = modRefZone;
      if (a.perRefStateCond && a.perRefStateCond.base) {
        mod.per_ref_state = a.perRefStateCond.value
          ? a.perRefStateCond.base + ':' + a.perRefStateCond.value
          : a.perRefStateCond.base;
      }
      // 数える条件（「進化元の『ベムモン』1枚ごとに」の名称等）
      const refFilter = buildConditionChainFilter(a.perRefFilterChain, a.perRefFilter);
      if (refFilter) mod.ref_filter = refFilter;
    }
    // 発動条件（「相手のトラッシュが10枚以上なら、この効果のLv.上限+2」EX10-049）。条件を満たすときだけ増減する。
    // 以前は「直前の効果に適用」にすると条件が保存で消えていた。⚠ エンジン未対応（今は条件を見ずに常に増減する）
    Object.assign(mod, altConditionFields(a));
    // 直前の（まだ除去されていない）効果を探す
    let prevIdx = -1;
    for (let k = i - 1; k >= 0; k--) { if (!removeIdx.includes(k)) { prevIdx = k; break; } }
    // 埋め込み先: 取得元エリアから選ぶ効果（登場/使用/手札に加える等）は、エンジンが
    // from_filter を優先して候補判定する（step.from_filter || step.filter）ため、
    // cost_le を持つ側（無ければ from_filter があればそちら）へ入れる。filterへ入れると
    // from_filter側のcost_leに加算されず「◯枚ごとにコスト上限+1」が効かない
    const leKey = modKey.replace(/_mod$/, '');
    const embed = (obj: any) => {
      const useFrom = obj.from_filter && (obj.from_filter[leKey] !== undefined || !(obj.filter && obj.filter[leKey] !== undefined));
      if (useFrom) obj.from_filter[modKey] = mod;
      else { obj.filter = obj.filter || {}; obj.filter[modKey] = mod; }
    };
    if (prevIdx === -1) embed(headObj);
    else if (altObjs[prevIdx]) embed(altObjs[prevIdx]);
    removeIdx.push(i);
  });
  return altObjs.filter((_: any, i: number) => !removeIdx.includes(i));
}

function appendStep(container: Record<string, any>, b: EffectBlock, keywordDict?: DictEntry[]) {
  if (b.trigger === 'passive') {
    // キーワードのレシピテンプレートはカードのJSONにはベタ展開しない（コード参照のみ保存）。
    // 実際の展開（value/対象の差し込み含む）はゲームエンジン側が、キーワード辞書
    // （スプシ「効果辞書」→cards.json同梱のkeywords）を実行時に見に行って行う。
    // こうすることでキーワードのレシピを後から直しても、そのキーワードを使う全カードに
    // 再保存なしで反映される（カード側は常に flag 参照のみを持つ）
    // 複数キーワード選択時（進化元効果で【貫通】【分離】を両方常に持つ等）は、
    // 1ブロックから複数のpassiveエントリを出力する（エンジン側は元々配列を
    // 独立にスキャンするので、1ブロック由来かN個のブロック由来かは区別しない）
    container.passive = container.passive || [];
    // 条件（〜の間）: 省略時は常時有効（従来通り、gate自体を出力しない）。指定時のみ
    // 各passiveエントリにp.gate（AND配列）/p.gate_op/p.gate_chainを付与する。
    // ⚠ エンジン未実装（保存のみ。gateを評価するコードはまだ無い）
    const { flatPairs: gateFlatRaw, chainOut: gateChainOutRaw } = resolveChainField(b.passiveGate, b.passiveGateChain);
    // 参照行の「属性で絞り込む」（「自分の『〇〇』がない間」等）は cond_exists / cond_not_exists＋兄弟条件に展開する（発動条件と同じ）
    const gateFlat = expandRefExistsAttributeFilters(gateFlatRaw);
    const gateChainOut = gateChainOutRaw && Array.isArray(b.passiveGateChain)
      ? buildConditionChainSegments(b.passiveGateChain).map((seg) => seg.filter((p) => p.base)).filter((seg) => seg.length > 0)
        .map((seg) => ({ conditions: expandRefExistsAttributeFilters(seg).map(pairToString) }))
      : gateChainOutRaw;
    const gateFields: any = {};
    if (gateChainOut) {
      if (gateFlat.length > 0) gateFields.gate = gateFlat.map(pairToString);
      gateFields.gate_chain = gateChainOut;
    } else if (gateFlat.length > 0) {
      gateFields.gate = gateFlat.map(pairToString);
      if (gateFlat.length >= 2 && b.passiveGateOp === 'or') gateFields.gate_op = 'or';
    }
    getKeywordEntries(b).filter((entry) => entry.keyword).forEach((entry) => {
      const kwEntry = keywordDict && entry.keyword ? keywordDict.find((k) => k.code === entry.keyword) : undefined;
      const p: any = { flag: entry.keyword };
      if (entry.mode) p.keyword_mode = entry.mode;
      if (entry.colors && entry.colors.length > 0) p.colors = entry.colors;
      Object.assign(p, gateFields);
      // 値 (例: 【Sアタック+2】 の "2"): 数値化できれば number、そうでなければそのまま
      if (entry.value !== undefined && entry.value !== '' && entry.value !== null) {
        const n = Number(entry.value);
        p.value = isNaN(n) ? entry.value : n;
      }
      // 「対象」絞り込み条件（＋枚数）: テンプレート内の cond_designated_name
      // プレースホルダーをエンジン側が実行時に置き換えるための材料。ここでは組み立てた
      // 条件一式を designated（1組）/designated_groups（2組以上）として保存するだけで、
      // 置き換え自体は行わない
      if (keywordModeAllowsTarget(entry.keyword, entry.mode)) applyDesignatedGroupsTo(p, entry, kwEntry);
      // 対象を持たないキーワードの「枚数」（count）も保存する（以前は対象ありのキーワードしか count を出さず、消えていた）
      if (!kwEntry?.hasNamedParam && entry.count !== undefined && entry.count !== '' && entry.count !== null) {
        const cn = Number(entry.count);
        p.count = isNaN(cn) ? entry.count : cn;
      }
      if (b.zone) p.in_zone = b.zone;
      if (b.extras) {
        try {
          const ex = JSON.parse(b.extras);
          Object.keys(ex).forEach((k) => (p[k] = ex[k]));
        } catch (_) {}
      }
      container.passive.push(p);
    });
    return;
  }
  const step: any = {};

  // 「デジモン/テイマー/オプションどちらの効果か」（エンジンは参照しないメモ書き）。
  // 読込時に as_type から復元するため、保存でも出力する（以前は保存し直すと消えていた）
  if (b.asType) step.as_type = b.asType;

  // 条件: 1つ目→condition, 2つ目→when, 3つ目以降→extra_conditions[]
  // b.conditions は「共通条件」（chain有無に関わらず常にAND適用）として扱う
  // （triggerConditionsと同じ規約）。conditionsChain（AND内包OR）が複数セグメントに
  // 収束する場合はcondition_chainとして別出力する
  // （⚠ chain部分はエンジン未対応。保存はできるが複数セグメント使用時は動作しない。
  // 共通条件（chain無し/単一セグメント）は従来通りcondition/when/extra_conditionsとして
  // 動作する）
  {
    const fields = resolveCommonPlusChainTriple(expandRefExistsAttributeFilters(stripDpRefFilterMarker((b.conditions || []).filter((p) => p.base))), b.conditionsChain);
    Object.assign(step, fields);
    if (!fields.condition_chain) {
      const commonLen = (b.conditions || []).filter((p) => p.base).length;
      if (!b.conditionsChain?.length && commonLen >= 2 && b.conditionsOp === 'or') step.condition_op = 'or';
    }
  }

  // トリガー条件: 配列で出力 (step.trigger_conditions[])
  // エンジンは「トリガー発火元のカード」に対してこれらの条件を評価する
  // （trigger_conditions_op:'or' が無ければ従来通り AND、'or' があればいずれか1件でOK）。
  // b.triggerConditions には「常に必須」の条件（発動ターン=cond_during_own_turn等・
  // setTimingが書き込む／共通条件=ユーザーが「共通条件」欄で追加するもの、両方）を保持し、
  // OR設定はb.triggerConditionsChain側で独立して管理する。
  // 複数セグメントに収束する場合、常時必須条件は trigger_conditions へ、chainは
  // trigger_conditions_chain へそれぞれ独立出力する（エンジンは両方をAND評価する）。
  // 収束しない場合（chain無し・単一セグメント）は全て1つのtrigger_conditionsへ
  // まとめる（従来互換）
  {
    // 「参照→進化元＋属性で絞り込む」（「進化元に『ガンマモン』を持つ自分のデジモンがアタックしたとき」P-062）の目印も直す
    const timingConds = expandRefExistsAttributeFilters((b.triggerConditions || []).filter((p) => p.base));
    const chainSegs = Array.isArray(b.triggerConditionsChain) && b.triggerConditionsChain.length > 0
      ? buildConditionChainSegments(b.triggerConditionsChain).map((seg) => expandRefExistsAttributeFilters(seg.filter((p) => p.base))).filter((seg) => seg.length > 0)
      : [];
    if (chainSegs.length > 1) {
      if (timingConds.length > 0) step.trigger_conditions = timingConds.map(pairToString);
      step.trigger_conditions_chain = chainSegs.map((seg) => ({ conditions: seg.map(pairToString) }));
    } else {
      const merged = [...timingConds, ...(chainSegs[0] || [])];
      if (merged.length > 0) step.trigger_conditions = merged.map(pairToString);
      if (!chainSegs.length && merged.length >= 2 && b.triggerConditionsOp === 'or') step.trigger_conditions_op = 'or';
    }
  }

  // burst_evolve専用: 進化元の絞り込み / 手札に戻すテイマーの絞り込み（trigger_conditionsと同じ
  // 「文字列配列+op」形式で別々に出力する）。b.burstBaseFilter/burstTamerFilterは「共通条件」
  // （chain有無に関わらず常にAND適用）として扱う（triggerConditionsと同じ規約）
  // 条件の欄（chain）に1組だけ入れた条件は、共通条件と合わせて base_conditions / tamer_conditions に書く
  // （以前は2組以上＝「または」のときしか書かず、1組だけ入れた条件が保存で消えていた。12/15 BT25-104）
  {
    const putBurstConds = (common: ConditionPair[] | undefined, commonOp: 'and' | 'or' | undefined, chain: ConditionChainEntry[] | undefined, key: 'base' | 'tamer') => {
      const validCommon = (common || []).filter((p) => p.base);
      const chainOut = buildConditionChainStrings(chain);
      const single = !chainOut && Array.isArray(chain) && chain.length > 0
        ? (buildConditionChainSegments(chain).map((seg) => seg.filter((p) => p.base)).find((seg) => seg.length > 0) || [])
        : [];
      const flat = [...validCommon, ...single];
      if (flat.length > 0) step[key + '_conditions'] = flat.map(pairToString);
      if (chainOut) step[key + '_conditions_chain'] = chainOut;
      else if (single.length === 0 && validCommon.length >= 2 && commonOp === 'or') step[key + '_conditions_op'] = 'or';
    };
    putBurstConds(b.burstBaseFilter, b.burstBaseFilterOp, b.burstBaseFilterChain, 'base');
    putBurstConds(b.burstTamerFilter, b.burstTamerFilterOp, b.burstTamerFilterChain, 'tamer');
  }

  // 「破棄されたとき」専用: どのゾーンからの破棄に反応するか（1件ならtrigger_from:文字列、
  // 2件以上ならtrigger_from:配列+trigger_from_op。action側のfrom/from_opとは別枠）
  const validTriggerFromZones = (b.triggerFromZones || []).filter((z) => !!z);
  if (validTriggerFromZones.length === 1) step.trigger_from = validTriggerFromZones[0];
  else if (validTriggerFromZones.length > 1) {
    step.trigger_from = validTriggerFromZones;
    if (b.triggerFromZonesOp && b.triggerFromZonesOp !== 'or') step.trigger_from_op = b.triggerFromZonesOp;
  }

  // コスト
  const stepCost = buildCostArray(b.costs);
  if (stepCost) step.cost = stepCost;
  // ≪デジバーストN≫: コストの先頭に「進化元N枚を破棄」を置く（キーワード効果欄で設定したもの）
  if (b.digiburst !== undefined && b.digiburst !== '' && b.digiburst !== null) {
    const n = Number(b.digiburst);
    step.cost = [{ action: 'cost_digiburst', value: isNaN(n) ? b.digiburst : n }, ...(step.cost || [])];
  }
  // コストを払ったあとで判定する条件（1件なら文字列、2件以上なら配列＝AND）
  const pccPairs = (b.postCostConditions || []).filter((p) => p.base);
  if (pccPairs.length === 1) step.post_cost_condition = pairToString(pccPairs[0]);
  else if (pccPairs.length > 1) step.post_cost_condition = pccPairs.map(pairToString);

  if (b.duration) step.duration = b.duration;
  if (b.action) step.action = b.action;
  // '-'/'+' は💰コスト増減UIの「符号だけ決めて数値は空欄」プレースホルダー
  // （キーワードのレシピテンプレート登録時用）。実際の数値ではないため出力しない
  if (b.value !== undefined && b.value !== '' && b.value !== null && b.value !== '-' && b.value !== '+') {
    const v = Number(b.value);
    step.value = isNaN(v) ? b.value : v;
  }
  if (b.fromCount !== undefined && b.fromCount !== '' && b.fromCount !== null) {
    const n = Number(b.fromCount);
    step.count = isNaN(n) ? b.fromCount : n;
  }
  if (b.fromCountQuant === 'le') step.count_quant = 'le';
  if (b.target) step.target = b.target;
  const bExtraTargets = buildExtraTargetsArray(b.extraTargets);
  if (bExtraTargets) step.targets = bExtraTargets;
  if (b.keyword) step.keyword = b.keyword;
  // app_gattai_evolve / jogress_evolve 専用: 素材候補スロット一覧（名称OR / 色OR+Lv）+ 同時使用数
  // （演出が異なるためトリガーコード自体は2つに分けているが、データ構造は共通）
  if ((b.trigger === 'app_gattai_evolve' || b.trigger === 'jogress_evolve') && Array.isArray(b.fusionMaterials) && b.fusionMaterials.length > 0) {
    const materials = b.fusionMaterials
      .map((s) => {
        const m: any = {};
        if (s.names && s.names.length > 0) m.name = s.names.join(',');
        if (s.colors && s.colors.length > 0) m.color = s.colors.join(',');
        if (s.lv !== undefined && s.lv !== '' && s.lv !== null) {
          const n = Number(s.lv);
          m.lv = isNaN(n) ? s.lv : n;
        }
        return m;
      })
      .filter((m) => Object.keys(m).length > 0);
    if (materials.length > 0) {
      step.materials = materials;
      step.pick_count = b.fusionPickCount && Number(b.fusionPickCount) > 0 ? Number(b.fusionPickCount) : 2;
    }
    // app_gattai_evolve専用: 進化可能判定(getAppGattaiEvolve)は素材候補スロット(materials)
    // ではなく、フラットな名称配列(names)を見る別スキーマのため、名称モードのスロットから
    // 名称だけを取り出してnamesとしても書き出す（色+LvスロットはgetAppGattaiEvolveが
    // 対応していないため対象外。色+Lv指定のアプ合体カードは進化可能判定が引き続き不発火のまま）
    if (b.trigger === 'app_gattai_evolve') {
      const names = b.fusionMaterials
        .flatMap((s) => s.names || [])
        .map((n) => String(n).trim())
        .filter(Boolean);
      if (names.length >= 2) step.names = names;
    }
  }
  // memory_plus の「このターン終了時メモリー-N」フラグ
  if (b.revertAtTurnEnd) step.revert_at_turn_end = true;
  // immune_effects 専用:「相手の効果を受けない」の対象範囲。
  // 省略(既定) = 相手の効果全て（デジモン/テイマー/オプション問わず）
  // 'digimon' = 相手の「デジモン」の効果のみ / 'option' = 相手の「オプション」の効果のみ
  if (b.action === 'immune_effects' && b.immuneCardType) {
    step.source_type = b.immuneCardType;
  }
  // negate（「効果を発揮」）専用: 対象トリガー種別 + する/しない
  if (b.action === 'negate') {
    if (b.negateTargetTrigger) step.target_trigger = b.negateTargetTrigger;
    if (b.negateDeny) step.deny = true;
    if (b.negateTargetTrigger === 'main' && b.negateTargetAsType) step.target_as_type = b.negateTargetAsType;
  }
  // summon の「コストを支払わずに登場」フラグ
  if (b.costFree) step.cost_free = true;
  // evolve の「進化条件を無視して」
  if (b.ignoreEvolveCondition) step.ignore_evolve_condition = true;
  // 「このターン終了時、〜する」
  if (b.atTurnEnd) step.at_turn_end = b.atTurnEnd === true ? true : b.atTurnEnd;
  // 「効果1のコストを支払ったときだけ」
  if (b.requiresPrevCost) step.requires_prev_cost = true;
  // 「進化コストNで」（コストそのものを指定）。指定中は増減の value は出さない
  const bFixed = fixedCostOut(b.fixedCost);
  if (bFixed !== undefined) { step.fixed_cost = bFixed; delete step.value; }
  // summon_from_trash の「登場したデジモンの【登場時】効果は発揮しない」フラグ
  if (b.skipOnPlay) step.skip_on_play = true;
  // 「レスト状態で登場させる」
  if (b.enterSuspended) step.enter_suspended = true;
  // 「オープンして」
  if (b.reveal) step.reveal = true;
  // 上/下（デッキに戻す位置等・hasDeckPosition用）。'both'（どちらか選んで）はエンジン未対応の
  // ため 'select' として出力する（エンジンは 'top' 以外を全て「下」として扱うので注意）
  if (b.deckPosition === 'top') step.position = 'top';
  else if (b.deckPosition === 'bottom') step.position = 'bottom';
  else if (b.deckPosition === 'both') step.position = 'select';
  // 「〜できる」任意効果フラグ
  if (b.optional) step.optional = true;
  // 任意（相手が選ぶ）「相手は〜できる」
  if (b.optionalBy === 'opponent') step.optional_by = 'opponent';
  // 効果発動ポップアップの表示テキスト明示指定 / 非表示フラグ
  if (b.displayText && b.displayText.trim()) step.display_text = b.displayText.trim();
  if (b.noAnnounce) step.no_announce = true;
  // 演出の枠色・演出タイプの明示指定（空欄ならエンジン側の自動推測にフォールバック）
  if (b.frameColor && b.frameColor.trim()) step.frame_color = b.frameColor.trim();
  if (b.visualType && b.visualType.trim()) step.visual_type = b.visualType.trim();
  // 取得元エリア (fromZones[]) の serialize:
  //   1件のみ → 'hand' のような文字列
  //   2件以上 → 配列 + (op が 'and' の時のみ) step.from_op
  if (Array.isArray(b.fromZones) && b.fromZones.length > 0) {
    const zones = b.fromZones.filter((z) => !!z);
    if (zones.length === 1) {
      step.from = zones[0];
    } else if (zones.length > 1) {
      step.from = zones;
      if (b.fromZonesOp && b.fromZonesOp !== 'or') step.from_op = b.fromZonesOp;
    }
    // 場所に「進化元」/「重ねられているカード」を含む場合のみ: どのデジモンのものから探すか
    // ('self'=このデジモン / 'other'=他のデジモン。未指定='指定なし'=絞り込まない)
    if ((zones.includes('evo_source') || zones.includes('stacked_cards')) && (b.evoSourceOwner === 'self' || b.evoSourceOwner === 'other')) {
      step.evo_source_owner = b.evoSourceOwner;
    }
    // 進化元の対象が自分/相手/他のとき: デジモンかテイマー（テイマーの下）か
    if ((zones.includes('evo_source') || zones.includes('stacked_cards')) && b.evoSourceOwner !== 'self' && b.evoSourceCardType) {
      step.evo_source_card_type = b.evoSourceCardType;
    }
    // 進化元の対象が「このデジモン」以外のとき: どのカードの進化元か（「自分の『ラグナモン』の進化元」等）
    if ((zones.includes('evo_source') || zones.includes('stacked_cards')) && b.evoSourceOwner !== 'self') {
      const hf = buildConditionChainFilter(b.evoHolderFilterChain, b.evoHolderFilter);
      if (hf) step.evo_holder_filter = hf;
    }
    // 場所に「リンクカード」を含む場合のみ: どのデジモンのリンクカードから探すか
    if (zones.includes('linked') && (b.linkedOwner === 'self' || b.linkedOwner === 'other')) {
      step.linked_owner = b.linkedOwner;
    }
    // 場所に「セキュリティ」/「進化元」を含む場合のみ: 積み重ね順の上/下どちらから見るか
    if (zones.includes('security') && b.securityPosition) step.security_position = b.securityPosition;
    if (zones.includes('evo_source') && b.evoSourcePosition) step.evo_source_position = b.evoSourcePosition;
    if (zones.includes('deck') && b.deckSourcePosition) step.deck_source_position = b.deckSourcePosition;
    // 取得元エリアがどちらのプレイヤーのものか（未指定=自分/相手どちらでも）
    if (b.fromZoneOwner === 'self' || b.fromZoneOwner === 'opponent') step.from_owner = b.fromZoneOwner;
    if (b.fromCard && zones.some((z) => ['hand','trash','deck','security','battle_area'].includes(z))) step.from_card = b.fromCard;
  }
  // 【〇〇が増えたとき】専用: どのゾーンが増えたときか (zoneIncrease[]) の serialize。
  // fromZones と全く同じ規則（1件のみ→文字列 / 2件以上→配列+op）
  if (Array.isArray(b.zoneIncrease) && b.zoneIncrease.length > 0) {
    const ziZones = b.zoneIncrease.filter((z) => !!z);
    if (ziZones.length === 1) {
      step.zone_increase = ziZones[0];
    } else if (ziZones.length > 1) {
      step.zone_increase = ziZones;
      if (b.zoneIncreaseOp && b.zoneIncreaseOp !== 'or') step.zone_increase_op = b.zoneIncreaseOp;
    }
  }
  if (b.options && b.options.length > 0) step.options = b.options.slice();
  // 「～ごとに」倍率設定の serialize
  if (b.perCount !== undefined && b.perCount !== null && Number(b.perCount) > 0 && b.perRef) {
    step.per_count = Number(b.perCount);
    if (b.perCountMode === 'repeat') step.per_count_mode = 'repeat';
    // 'step' = 基準値(value)はそのままに、1つごとに value_step（符号付き）を加算する
    // （EX12-048 セイテンゴクウモン: value:8000 + per_count_mode:'step' + value_step:-3000）
    if (b.perCountMode === 'step') {
      step.per_count_mode = 'step';
      if (b.valueStep !== undefined && b.valueStep !== null && !isNaN(Number(b.valueStep))) step.value_step = Number(b.valueStep);
      // 増減するのが対象の上限（「DP合計7000まで」の 7000 等）のとき、その基準（ST25-05）
      if (b.valueStepCap) step.value_step_cap = b.valueStepCap;
    }
    step.ref = b.perRef;
    // 数え方: 'colors' = 数えたカードの色の種類の数（未指定=枚数。既存出力は変えない）
    if (b.refCount === 'colors') step.ref_count = 'colors';
    // 「この効果で破棄したセキュリティ1枚ごとに」（EX14-062）
    const bRefZone = refZoneOut(b.perRef, b.perRefZones);
    if (bRefZone) step.ref_zone = bRefZone;
    // 状態 cond を ref_state に変換
    if (b.perRefStateCond && b.perRefStateCond.base) {
      step.ref_state = b.perRefStateCond.value
        ? b.perRefStateCond.base + ':' + b.perRefStateCond.value
        : b.perRefStateCond.base;
    }
    // perRefFilter (ConditionPair[]) を filter オブジェクトに変換（AND内包OR対応: perRefFilterChain優先）
    const bRefFilter = buildConditionChainFilter(b.perRefFilterChain, b.perRefFilter);
    if (bRefFilter) step.ref_filter = bRefFilter;
  }
  // === 代替アクション (alt_actions[] / 独立後続step) ===
  // 'or'/'and' = 「〇〇するか〇〇する」「〇〇する＆〇〇する」を表現する同ステップ内代替アクション群。
  // 「その後」連結（block.altActionsOp==='then' による一括指定、または各AltActionの
  // thenBreak:true による個別指定）= 同じstep内には入れず、同じトリガー配列内の独立した
  // 後続stepとして出力する（公式ルールの「その後」はcontinue_on_fail修飾子を持つ次stepとして
  // 実装されているため）。thenBreak:true の効果でセグメントを区切ることで、「AとBをANDで
  // 行い、その後C」のように、AND/OR区間の後ろにだけ「その後」を続けることができる
  const rawAltActions = Array.isArray(b.altActions) ? b.altActions.filter((a) => a && a.action) : [];
  // 「直前の効果の設定を引き継ぐ」（inheritPrev）: 出力した各効果を覚えておき、この関数の最後（効果1の対象の条件等が
  // そろった後）に、前から順に直前の効果（効果1は step）の対象・期間・発動条件を写す
  const _altEmitted = new Map<AltAction, any>();
  const altObjOf = (a: AltAction) => { const o = altActionToStepObject(a, keywordDict); _altEmitted.set(a, o); return o; };
  // 写す元は「まとめた先」（先頭のアクション）。途中に対象を別に選んだアクションがあっても、その対象は引き継がない
  const applyInheritPass = () => {
    if (!rawAltActions.some((a) => a.inheritPrev)) return;
    let _headObj: any = step;
    rawAltActions.forEach((a) => {
      const o = _altEmitted.get(a);
      if (!o) return;
      if (a.inheritPrev) applyInheritPrev(o, _headObj, !!a.inheritOwnTarget);
      else if (!a.bundle) _headObj = o;
    });
  };
  const altSegments: AltAction[][] = [[]];
  if (rawAltActions.length > 0) {
    const legacyAllThen = b.altActionsOp === 'then';
    rawAltActions.forEach((a) => {
      if (legacyAllThen || a.thenBreak) altSegments.push([a]);
      else altSegments[altSegments.length - 1].push(a);
    });
  }
  if (altSegments[0].length > 0) {
    step.alt_actions = altSegments[0].map((a) => altObjOf(a));
    step.alt_actions_op = b.altActionsOp === 'and' ? 'and' : 'or';
  }
  // === targetFilter → step.filter（対象自身の絞り込み。例:レスト状態のこのデジモン） ===
  // 対象の条件を AND/OR で組み合わせる（各条件の orGroup: 同じ番号同士はAND、番号が違えばOR）。
  // レスト/アクティブのクイック条件は常に共通AND。orGroup未設定の条件は最後のグループに入る
  const _tfQuick = (base: string) => base === 'cond_self_rest' || base === 'cond_self_active';
  const _tfOrChain = (() => {
    if (b.targetFilterChain && b.targetFilterChain.length > 1) return null;
    const nq = (b.targetFilter || []).filter((p) => p.base && !_tfQuick(p.base) && p.orGroup !== -1);
    if (!nq.some((p) => p.orGroup && p.orGroup > 0)) return null;
    const maxG = Math.max(0, ...nq.map((p) => p.orGroup || 0));
    const groups = new Map<number, ConditionPair[]>();
    nq.forEach((p) => { const g = p.orGroup ?? maxG; if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(p); });
    return [...groups.keys()].sort((x, y) => x - y).map((g, i) => ({ conditions: groups.get(g)!, op: i === 0 ? undefined : 'or' as const }));
  })();
  const targetFilterObj = (_tfOrChain && _tfOrChain.length > 1)
    ? buildConditionChainFilter(_tfOrChain, (b.targetFilter || []).filter((p) => _tfQuick(p.base) || p.orGroup === -1))
    : buildConditionChainFilter(b.targetFilterChain, b.targetFilter);
  if (targetFilterObj) step.filter = targetFilterObj;
  // アタックのアタック先の条件（「進化元枚数がそのデジモンより少ない相手のデジモン1体にアタック」ED01-10）
  const atfObj = buildFilterObject((b.attackTargetFilter || []).filter((p) => p.base));
  if (atfObj) step.attack_target_filter = atfObj;
  // === 「コスト上限+/-」を「直前の効果」へ自動適用する ===
  // action:'cost_limit_plus'/'cost_limit_minus' かつ applyCostModToPrev:true のAltActionは、
  // 独立したalt_actionsのエントリとしては出力せず、直前の効果（自分がaltSegments[0]の
  // 先頭なら効果1=step自身のfilter、それ以外なら直前のalt_actionsエントリのfilter）の
  // filter.cost_le_mod として埋め込む（エンジン側がcost_le判定時にこれを見て動的に加減算する）
  if (Array.isArray(altSegments[0]) && altSegments[0].length > 0 && Array.isArray(step.alt_actions)) {
    step.alt_actions = embedPrevMods(step, altSegments[0], step.alt_actions);
    if (step.alt_actions.length === 0) { delete step.alt_actions; delete step.alt_actions_op; }
  }
  if (Array.isArray(step.alt_actions)) {
    step.alt_actions = nestChainedAltObjs(step.alt_actions);
    if (step.alt_actions.length === 0) { delete step.alt_actions; delete step.alt_actions_op; }
  }
  moveAltsToChoices(step);
  // === fromFilter → step.from_filter（進化/登場アクション専用。取得元エリアから選ぶ
  // カードの絞り込み。対象＝このカード自身の条件(filter)とは別データ） ===
  const fromFilterObj = (b.fromFilterChain && b.fromFilterChain.length > 0)
    ? buildConditionChainFilter(b.fromFilterChain, b.fromFilter)
    : buildFilterObjectMaybeOr(b.fromFilter, b.fromFilterOp);
  if (fromFilterObj) step.from_filter = fromFilterObj;
  // 「既に場にある同名カードは除外」（例:「自分のテイマーと同じ名称のカードは登場できない」）。
  // from_filterに他の条件が無くてもこのフラグだけで絞り込めるよう、無ければオブジェクトを新設する
  if (b.fromExcludeSameNameZone) {
    if (!step.from_filter) step.from_filter = {};
    step.from_filter.exclude_same_name_zone = b.fromExcludeSameNameZone;
  }
  // === 付与効果 (granted_recipe) ===
  // 対象に一時的にトリガー効果を付与（grant_effect 等で使用）
  if (Array.isArray(b.grantedBlocks) && b.grantedBlocks.length > 0) {
    // 独自の効果を付与（カードの効果と同じ画面で組んだ効果ブロック）
    const gr = blocksToRecipe(b.grantedBlocks, keywordDict);
    if (Object.keys(gr).length > 0) step.granted_recipe = gr;
  } else if (b.grantedStep && b.grantedStep.trigger && b.grantedStep.action) {
    const gs = b.grantedStep;
    const inner: any = { action: gs.action };
    if (gs.value !== undefined && gs.value !== '' && gs.value !== null) {
      const n = Number(gs.value);
      inner.value = isNaN(n) ? gs.value : n;
    }
    if (gs.target) inner.target = gs.target;
    if (gs.duration) inner.duration = gs.duration;
    Object.assign(inner, resolveCommonPlusChainTriple(gs.conditions, gs.conditionsChain));
    if (Array.isArray(gs.options) && gs.options.length > 0) inner.options = gs.options.slice();
    step.granted_recipe = { [gs.trigger]: [inner] };
  }
  // === ルール (MiniStep[]) を翻訳して step に展開 ===
  // メインアクション毎の翻訳器が selections[] / return_to / options[] 等の既存フィールドへ展開
  if (b.action) applyRulesToStep(b.action, b.rules, step);
  if (b.zone) step.in_zone = b.zone;
  if (b.limit) step.limit = b.limit;
  // 【カウンター】の印（未チェックなら出力しない＝既存レシピの出力は不変）
  if (b.counter === 'also') step.also_counter = true;
  else if (b.counter) step.counter = true;
  if (b.perCostCard) step.per_cost_card = true;
  if (b.valueMode) step.value_mode = b.valueMode;
  if (b.blindPick) step.blind_pick = true;
  if (b.orSelf) step.or_self = true;
  if (b.tokenCount && b.tokenCount > 1) step.token_count = b.tokenCount;
  if (b.evolveInto === 'self_card') step.evolve_into = 'self_card';
  if (b.byCause) { step.by_cause = b.byCause; if (b.byCauseSubject) step.by_cause_subject = b.byCauseSubject; }
  // subject='self' はデフォルトなのでJSONに含めない（既存レシピと互換）。
  // トリガーごとに発動主体が異なる場合（groupTriggersByTimingが1stepへ統合した場合）は
  // subject_by_code（{トリガーコード: subject}）を出力する。エンジン側は各トリガーの
  // 発火関数が「今どのトリガーコードをスキャンしているか」を知っているため、
  // step.subject_by_code[そのコード] || step.subject の順で解決する
  if (b.triggerSubjectByCode && Object.keys(b.triggerSubjectByCode).length > 1) {
    step.subject_by_code = b.triggerSubjectByCode;
  } else if (b.triggerSubjects && b.triggerSubjects.length > 1) {
    step.subject_or = b.triggerSubjects;
  } else if (b.triggerSubject && b.triggerSubject !== 'self') {
    step.subject = b.triggerSubject;
  }
  // 「リンク時」(on_link) 専用: リンクする側/される側の区別。'linker'（デフォルト）はJSONへ
  // 出力しない（既存レシピ互換。従来の【リンク時】＝リンクする側のまま）
  if (b.linkRole === 'target') {
    step.link_role = 'target';
  }
  // 「ブロック」(block) 専用: する（blocker・既定）/ される（blocked）。どちらも JSON に出す
  const _bTrigs = (b.triggers && b.triggers.length > 0) ? b.triggers : [b.trigger];
  if (_bTrigs.includes('block')) step.block_role = b.blockRole === 'blocked' ? 'blocked' : 'blocker';
  // 「カードが戻ったとき」(deck_bounce) 専用: 戻った先（手札/デッキ。両方なら両方）
  if ((_bTrigs.includes('deck_bounce') || _bTrigs.includes('when_deck_bounce')) && Array.isArray(b.returnedTo) && b.returnedTo.length > 0) step.returned_to = b.returnedTo.slice();
  // 「原因」（バトルで/効果で・原因の対象）: どのトリガーでも設定可能な汎用フィールド
  // （詳細は types.ts 参照）。トリガーごとに原因を個別設定したい場合は
  // triggerCauseByCode（cause_by_code）を優先し、共有のdestroyCauseは無視する
  if (b.triggerCauseByCode && Object.keys(b.triggerCauseByCode).length > 0) {
    step.cause_by_code = b.triggerCauseByCode;
    if (b.triggerCauseSubjectByCode && Object.keys(b.triggerCauseSubjectByCode).length > 0) {
      step.cause_subject_by_code = b.triggerCauseSubjectByCode;
    }
  } else if (b.destroyCause) {
    step.cause = b.destroyCause;
    if (b.destroyCauseSubject) step.cause_subject = b.destroyCauseSubject;
    // 相打ちは除く（原因〔バトルで〕のときだけ）
    if (b.destroyCauseSurvived && b.destroyCause === 'battle') step.cause_survived = true;
    // 原因の「どの効果で」（キーワード／タイミング）
    const ce = b.destroyCauseEffect;
    if (ce && (ce.keyword || ce.trigger)) {
      step.cause_effect = { ...(ce.keyword ? { keyword: ce.keyword } : {}), ...(ce.trigger ? { trigger: ce.trigger } : {}) };
    }
  }
  if (b.actionParams) Object.assign(step, b.actionParams);
  if (b.extras) {
    try {
      const ex = JSON.parse(b.extras);
      // ルールを1件以上編集している場合、ルール翻訳の出力先（selections/return_to等）は
      // ルール側を正とする（古い素通し値で上書きすると、ルールを直しても反映されない）
      const hasRules = Array.isArray(b.rules) && b.rules.length > 0 && hasRuleTranslator(b.action);
      Object.keys(ex).forEach((k) => {
        if (hasRules && RULE_OUTPUT_KEYS.includes(k)) return;
        step[k] = ex[k];
      });
    } catch (_) {}
  }
  // extras由来のfrom_filter（コスト上限を持つ取得元の絞り込み）は上の「コスト上限+/-」
  // 埋め込みより後に合成されるため、filterへ入ってしまったcost_le_modをここでfrom_filterへ移す
  [step, ...(Array.isArray(step.alt_actions) ? step.alt_actions : [])].forEach((o: any) => {
    if (!o || !o.filter || !o.filter.cost_le_mod || !o.from_filter || o.filter.cost_le !== undefined) return;
    o.from_filter = { ...o.from_filter, cost_le_mod: o.filter.cost_le_mod };
    delete o.filter.cost_le_mod;
    if (Object.keys(o.filter).length === 0) delete o.filter;
  });
  // === grant_keyword(_to) で「対象」絞り込み条件を持つキーワードを選んでいれば、
  // その条件一式を designated として添える（置き換え自体はエンジン側が実行時に、
  // キーワード辞書のレシピテンプレートを見に行った時点で行う。カードのJSONには
  // キーワードのコード参照のみを保存し、レシピ本体はベタ展開しない） ===
  const isGrantKeyword = step.action === 'grant_keyword' || step.action === 'grant_keyword_to';
  if (isGrantKeyword && b.keyword) {
    const kwEntry = keywordDict && keywordDict.find((k) => k.code === b.keyword);
    applyDesignatedGroupsTo(step, {
      keyword: b.keyword,
      keywordParamConditions: b.keywordParamConditions,
      keywordParamConditionsOp: b.keywordParamConditionsOp,
      count: b.keywordCount,
      designatedGroups: b.keywordDesignatedGroups,
      commonConditions: b.keywordCommonConditions,
      commonConditionsOp: b.keywordCommonConditionsOp,
    }, kwEntry);
  }
  container[b.trigger] = container[b.trigger] || [];
  container[b.trigger].push(step);

  // 複数キーワード選択時（1ブロックで複数キーワードを同時付与）:
  // 各キーワードが対象絞り込み(designated)や個別の値を持たない「単純」なもので、かつ
  // 対象が「own:all」等の一括対象（自分/相手の1体選択のような対象選択UIを伴わないもの）
  // だけなら、レシピを肥大化させないよう1つのstepにまとめ、step.keywordをカンマ区切りに
  // する（例: "keyword":"combo,penetrate,Vortex"。エンジン側はキーワードごとに
  // 逐次このstepを再実行する）。
  // own:N/opponent:N（Nは数値、all以外）のような1体〜N体選択の対象だと、まとめた場合
  // キーワードの数だけ対象選択UIが繰り返し出てしまうため対象外とし、従来通り2件目以降を
  // 独立したstepとして同じtrigger配列に追加する（1件目の対象をsame_targetで引き継ぐ）
  if (isGrantKeyword) {
    const entries = getKeywordEntries(b).filter((entry) => entry.keyword);
    if (entries.length > 1) {
      const isSimpleEntry = (entry: KeywordEntry) =>
        getDesignatedGroups(entry).length === 0
        && (entry.value === undefined || entry.value === '' || entry.value === null);
      const isInteractivePickTarget = /^(own|opponent):(?!all\b)/.test(String(b.target || ''));
      // ちょうど1体選択（own:1/opponent:1）もまとめる: エンジンは1つ目のキーワードで選んだデジモンに2つ目以降も付与する
      // （__kwPicked）。分けて保存すると一緒に選んだ効果（DP+2000 等）が分けた数だけコピーされ、開き直すと別の効果になっていた（P-159）
      const isSinglePick = /^(own|opponent):1$/.test(String(b.target || ''));
      // 数値を持つキーワード（Sアタック+1 等）が1つだけなら、それも1つの step にまとめる（"rush,security_attack_plus" ＋ value:1）。
      // 以前は分けて保存し、開き直すと別の効果になっていた（BT25-057「【速攻】と【Sアタック+1】を得て」）。
      // 読込は splitKeywordEntries が数値をそのキーワードの欄に戻す。エンジンはキーワードごとに step.value で付与する
      const hasValue = (entry: KeywordEntry) => !(entry.value === undefined || entry.value === '' || entry.value === null);
      const valued = entries.filter(hasValue);
      const mergeable = entries.every((entry) => getDesignatedGroups(entry).length === 0)
        && (valued.length === 0 || (valued.length === 1 && VALUE_KEYWORD_RE.test(String(valued[0].keyword))));
      if (mergeable && (!isInteractivePickTarget || isSinglePick)) {
        step.keyword = entries.map((entry) => entry.keyword).join(',');
        if (valued.length === 1) { const n = Number(valued[0].value); step.value = isNaN(n) ? valued[0].value : n; }
      } else {
        // 「N体まで/2体等」の複数対象選択は _lastPickedCard が最後の1体しか
        // 覚えていないため same_target 化の対象外（安全側に倒し、2件目以降も独立して
        // 対象選択させる）。ちょうど1体選択（own:1/opponent:1）の時だけ同一対象化する
        const isSinglePickTarget = /^(own|opponent):1$/.test(String(b.target || ''));
        entries.slice(1).forEach((entry) => {
          const extraStep: any = { ...step, keyword: entry.keyword };
          // 一緒に行う効果（alt_actions）は1つ目の step だけが持つ（コピーすると DP+ 等がキーワードの数だけ重なる）
          delete extraStep.alt_actions;
          delete extraStep.alt_actions_op;
          delete extraStep.designated;
          delete extraStep.designated_groups;
          delete extraStep.designated_common;
          delete extraStep.count;
          if (entry.value !== undefined && entry.value !== '' && entry.value !== null) {
            const n = Number(entry.value);
            extraStep.value = isNaN(n) ? entry.value : n;
          } else {
            delete extraStep.value;
          }
          const kwEntry2 = keywordDict && keywordDict.find((k) => k.code === entry.keyword);
          applyDesignatedGroupsTo(extraStep, entry, kwEntry2);
          if (isSinglePickTarget) extraStep.target = 'same_target';
          container[b.trigger].push(extraStep);
        });
      }
    }
  }

  // 「その後」区切り以降の各セグメントは、同じトリガー配列内の独立した後続stepとして
  // 続けて出力する。各セグメント先頭にcontinue_on_fail修飾子を自動付与し（前段が不発でも
  // 継続する＝「その後」の公式ルール表現）、limitを個別指定していなければ本体stepのlimitを
  // 引き継ぐ（「ターンに1回」等がこの一連の効果全体に掛かるようにするため）。
  // セグメントに2件目以降があれば、そのstep自身のalt_actionsとしてAND/OR結合する
  altSegments.slice(1).forEach((seg) => {
    if (seg.length === 0) return;
    const [head, ...rest] = seg;
    const thenStep = altObjOf(head);
    delete thenStep.__chain_prev;
    const opts: string[] = Array.isArray(thenStep.options) ? thenStep.options.slice() : [];
    if (!opts.includes('continue_on_fail')) opts.push('continue_on_fail');
    thenStep.options = opts;
    if (thenStep.limit === undefined && b.limit) thenStep.limit = b.limit;
    const restObjs = rest.length > 0 ? embedPrevMods(thenStep, rest, rest.map((a) => altObjOf(a))) : [];
    if (restObjs.length > 0) {
      thenStep.alt_actions = nestChainedAltObjs(restObjs);
      // thenBreakOpが明示されていればそちらを優先（「その後」区間だけ独自のAND/ORにできる）。
      // 省略時は従来通りblock.altActionsOpを引き継ぐ（後方互換）
      thenStep.alt_actions_op = head.thenBreakOp ? head.thenBreakOp : (b.altActionsOp === 'and' ? 'and' : 'or');
    }
    moveAltsToChoices(thenStep);
    container[b.trigger].push(thenStep);
  });
  applyInheritPass();
}

// 「base:value@subject」形式を ConditionPair に分解
function stringToPair(s: string): ConditionPair {
  // @subject 部分を分離
  const atIdx = s.lastIndexOf('@');
  let main = s;
  let subject: string | undefined;
  if (atIdx >= 0) {
    subject = s.substring(atIdx + 1);
    main = s.substring(0, atIdx);
  }
  const i = main.indexOf(':');
  const pair: ConditionPair = i < 0
    ? { base: main }
    : { base: main.substring(0, i), value: main.substring(i + 1) };
  if (subject) pair.subject = subject;
  // cond_play_cost_le / cond_use_cost_le 等 → コストの条件＋登場/使用の指定
  const ck = /^cond_(play|use)_cost(_le|_ge)?$/.exec(pair.base);
  if (ck) { pair.base = 'cond_cost' + (ck[2] || ''); pair.costKind = ck[1] as 'play' | 'use'; }
  return pair;
}

// キーワードの旧コード → 辞書の現在のコード（エンジン js/cards.js の KEYWORD_CODE_ALIASES と同じ）。
// 辞書のコードを変更した後も旧コードで保存されたレシピを開けるよう、読み込み時に置き換える
// （置き換えないと辞書の「対象」設定(hasNamedParam)が引けず、保存時にデコード等の対象が消える）
const KEYWORD_CODE_ALIASES: Record<string, string> = {
  attack_plus: 'security_attack_plus',
  attack_minus: 'security_attack_minus',
  Link_plus: 'link_plus',
  Execute: 'execute',
  Decode: 'decode',
  Ascension: 'ascension',
  Vortex: 'vortex',
};
function normalizeKeywordAliasesDeep(v: any): any {
  if (Array.isArray(v)) return v.map(normalizeKeywordAliasesDeep);
  if (!v || typeof v !== 'object') return v;
  const out: any = {};
  Object.entries(v).forEach(([k, x]) => {
    if (k === 'flag' && typeof x === 'string' && KEYWORD_CODE_ALIASES[x]) out[k] = KEYWORD_CODE_ALIASES[x];
    else if (k === 'keyword' && typeof x === 'string' && x) out[k] = x.split(',').map((s) => KEYWORD_CODE_ALIASES[s.trim()] || s.trim()).join(',');
    else out[k] = normalizeKeywordAliasesDeep(x);
  });
  return out;
}

// 既存レシピ JSON から EffectBlock[] へ復元
// カード全体のルール（CardLevelSettings）として recipe のトップレベルに置くキー。
// 値が配列のため、recipeToBlocks がトリガーキーと誤認して効果ブロックを作らないよう除外する
export const CARD_LEVEL_KEYS = new Set(['alias_names', 'alias_match']);

// recipe トップレベルから CardLevelSettings を取り出す（recipeToBlocks と対で使う）
export function parseCardLevelSettings(rawRecipe: any): CardLevelSettings {
  const out: CardLevelSettings = {};
  if (!rawRecipe || typeof rawRecipe !== 'object') return out;
  const an = rawRecipe.alias_names;
  if (Array.isArray(an)) {
    const names = an.map((n: any) => String(n).trim()).filter(Boolean);
    if (names.length > 0) out.aliasNames = names;
  } else if (typeof an === 'string' && an.trim()) {
    out.aliasNames = [an.trim()];
  }
  if (out.aliasNames && rawRecipe.alias_match === 'include') out.aliasMatch = 'include';
  return out;
}

// blocksToRecipe の結果に CardLevelSettings を書き足す（blocksToRecipe と対で使う）。
// 未入力なら何も足さない（既存レシピの出力を一切変えないため）
export function applyCardLevelSettings(recipe: Record<string, any>, settings: CardLevelSettings | undefined): Record<string, any> {
  if (!settings) return recipe;
  const names = (settings.aliasNames || []).map((n) => String(n).trim()).filter(Boolean);
  if (names.length > 0) {
    recipe.alias_names = names;
    if (settings.aliasMatch === 'include') recipe.alias_match = 'include';
  }
  return recipe;
}

// 「手札に戻す」「デッキに戻す」「破棄する」で、手札・トラッシュ・デッキのカードを選ぶ効果かどうか。
// これらは選ぶカードの条件を「取得元カードの条件」(fromFilter → step.from_filter)に入れる（エディタの欄を1つに統一。
// 以前は「対象の条件」(targetFilter → step.filter)に入れていたため、読み込み時に移す。エンジンはどちらも読む）
// セキュリティ/デッキに置く（🎯置くカード＝手札・トラッシュのカード。LM-023「手札の〜をセキュリティの上に置ける」）も同じ扱い
export const ZONE_SOURCE_ACTIONS = new Set(['return_hand', 'return_deck', 'discard', 'place_on_security_top', 'place_on_deck']);
const ZONE_SOURCE_ZONES = new Set(['hand', 'trash', 'deck']);
const ZONE_SOURCE_TARGET_BASES = new Set(['own_hand', 'opp_hand', 'opponent_hand', 'both_hand', 'own_trash', 'opp_trash', 'own_deck', 'opp_deck', 'opponent_deck']);
// 選ぶカードの条件ではなく、位置・状態の指定なので「対象の条件」側に残すもの
const ZONE_SOURCE_KEEP_IN_TARGET = new Set(['cond_target_stack', 'cond_target_evo_source', 'cond_self_rest', 'cond_self_active', 'cond_face_down', 'cond_face_up']);
export function isZoneSourceEffect(action: string | undefined, target: string | undefined, fromZones: string[] | undefined, targetFilter?: ConditionPair[]): boolean {
  if (!action || !ZONE_SOURCE_ACTIONS.has(action)) return false;
  if ((targetFilter || []).some((p) => p && (p.base === 'cond_target_evo_source' || p.base === 'cond_target_stack'))) return false;
  if ((fromZones || []).some((z) => ZONE_SOURCE_ZONES.has(z))) return true;
  return ZONE_SOURCE_TARGET_BASES.has(String(target || '').split(':')[0]);
}
// 対象の条件に、まだ移していない「カードの条件」が残っているか（残っていれば対象の条件の欄も出して隠さない）
export function zoneSourceHasTargetCardConds(targetFilter?: ConditionPair[]): boolean {
  return (targetFilter || []).some((p) => p && p.base && !ZONE_SOURCE_KEEP_IN_TARGET.has(p.base));
}
function migrateZoneSourceFilter<T extends { action?: string; target?: string; fromZones?: string[]; targetFilter?: ConditionPair[]; targetFilterChain?: ConditionChainEntry[]; fromFilter?: ConditionPair[]; fromFilterChain?: ConditionChainEntry[] }>(o: T): T {
  if (!o || !isZoneSourceEffect(o.action, o.target, o.fromZones, o.targetFilter)) return o;
  if ((o.fromFilter && o.fromFilter.length > 0) || (o.fromFilterChain && o.fromFilterChain.length > 0)) return o;
  const tf = o.targetFilter || [];
  const move = tf.filter((p) => p && p.base && !ZONE_SOURCE_KEEP_IN_TARGET.has(p.base));
  const keep = tf.filter((p) => !(p && p.base && !ZONE_SOURCE_KEEP_IN_TARGET.has(p.base)));
  let chain = o.targetFilterChain && o.targetFilterChain.length > 0 ? o.targetFilterChain : undefined;
  if (move.length === 0 && !chain) return o;
  // 対象の条件の OR（各条件の orGroup。同じ番号同士は AND、番号が違えば OR。-1 は全選択肢に共通）は、
  // 取得元カードの条件では OR の選択肢（chain）として持つので、ここで並べ替える（そのまま移すと全部 AND になる）
  let common = move;
  if (!chain && move.some((p) => p.orGroup && p.orGroup > 0)) {
    const groups = new Map<number, ConditionPair[]>();
    const maxG = Math.max(0, ...move.map((p) => p.orGroup || 0));
    move.filter((p) => p.orGroup !== -1).forEach((p) => {
      const g = p.orGroup ?? maxG;
      const { orGroup, ...rest } = p; void orGroup;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(rest as ConditionPair);
    });
    chain = [...groups.keys()].sort((x, y) => x - y).map((g, i) => ({ conditions: groups.get(g)!, op: i === 0 ? undefined : 'or' as const }));
    common = move.filter((p) => p.orGroup === -1).map((p) => { const { orGroup, ...rest } = p; void orGroup; return rest as ConditionPair; });
  }
  return { ...o, fromFilter: common, fromFilterChain: chain, targetFilter: keep, targetFilterChain: undefined };
}
// 区分を複数選んだ効果（「メイン」＋「進化元」等）は、保存時に区分ごとに同じ内容を書き出すため、読み込むと区分の数だけ
// ブロックに分かれてしまう。区分以外がまったく同じブロックは1つに戻し、sections（複数選択）にする
// （オーバーフローのキーワードレシピ等で、開き直すと「メイン」「進化元」が別々になっていた）
function mergeSameContentSections(blocks: EffectBlock[]): EffectBlock[] {
  const keyOf = (b: EffectBlock) => { const { section, sections, ...rest } = b; void section; void sections; return JSON.stringify(rest); };
  const out: EffectBlock[] = [];
  blocks.forEach((b) => {
    if ((b.section === 'evo_source' || b.section === 'link') && !(b.sections && b.sections.length > 1)) {
      const k = keyOf(b);
      const host = out.find((o) => o.section === 'main' && keyOf(o) === k && !(o.sections || []).includes(b.section));
      if (host) {
        const list = (host.sections && host.sections.length > 0 ? host.sections : [host.section]).slice();
        list.push(b.section);
        host.sections = list;
        return;
      }
    }
    out.push(b);
  });
  return out;
}
export function recipeToBlocks(rawRecipe: any): EffectBlock[] {
  if (!rawRecipe || typeof rawRecipe !== 'object') return [];
  const recipe = mapActionsDeep(mapActionsDeep(normalizeKeywordAliasesDeep(rawRecipe), useMainEffectToNegate), returnDeckFromToZoneTarget);
  const blocks: EffectBlock[] = [];

  if (Array.isArray(recipe.passive)) {
    blocks.push(...passivesToBlocks('main', recipe.passive));
  }
  const mergedMainKeys = collectMergeGroups(recipe, new Set(['evo_source', 'link', 'passive', 'security', ...CARD_LEVEL_KEYS]));
  Object.keys(recipe).forEach((k) => {
    if (k === 'evo_source' || k === 'link' || k === 'passive') return;
    // カード全体のルール（alias_names 等）は parseCardLevelSettings 側で復元する
    if (CARD_LEVEL_KEYS.has(k)) return;
    const arr = recipe[k];
    if (!Array.isArray(arr)) return;
    if (k === 'security') {
      // _mirror_of マーカー付きのstepは「他トリガーの内容をそのまま複製したもの」なので、
      // 独立したセキュリティブロックとしては復元しない（後段で対応する元ブロックの
      // sectionsへ'security'を追加する形で結び付ける。マッチする元ブロックが見付からなければ、
      // データを失わないよう通常のセキュリティブロックとして復元する）
      const ownSteps = arr.filter((s: any) => !(s && s._mirror_of));
      if (ownSteps.length > 0) blocks.push(...stepsArrayToBlocks('security', 'security', ownSteps));
    } else if (mergedMainKeys.consumedKeys.has(k)) {
      const unit = mergedMainKeys.units.find((u) => u.sourceKeys.has(k));
      if (unit && !unit.emitted) {
        unit.emitted = true;
        blocks.push(stepToBlockWithTiming('main', unit.key, unit.step, unit.timingByCode));
      }
    } else {
      blocks.push(...stepsArrayToBlocks('main', k, arr));
    }
  });
  if (recipe.evo_source && typeof recipe.evo_source === 'object') {
    if (Array.isArray(recipe.evo_source.passive)) {
      blocks.push(...passivesToBlocks('evo_source', recipe.evo_source.passive));
    }
    const mergedEvoKeys = collectMergeGroups(recipe.evo_source, new Set(['passive']));
    Object.keys(recipe.evo_source).forEach((k) => {
      if (k === 'passive') return;
      const arr = recipe.evo_source[k];
      if (!Array.isArray(arr)) return;
      if (mergedEvoKeys.consumedKeys.has(k)) {
        const unit = mergedEvoKeys.units.find((u) => u.sourceKeys.has(k));
        if (unit && !unit.emitted) {
          unit.emitted = true;
          blocks.push(stepToBlockWithTiming('evo_source', unit.key, unit.step, unit.timingByCode));
        }
      } else {
        blocks.push(...stepsArrayToBlocks('evo_source', k, arr));
      }
    });
  }
  // リンク効果（進化元効果と同じ、トリガーでネストされた構造）
  if (recipe.link && typeof recipe.link === 'object' && !Array.isArray(recipe.link)) {
    if (Array.isArray(recipe.link.passive)) {
      blocks.push(...passivesToBlocks('link', recipe.link.passive));
    }
    const mergedLinkKeys = collectMergeGroups(recipe.link, new Set(['passive']));
    Object.keys(recipe.link).forEach((k) => {
      if (k === 'passive') return;
      const arr = recipe.link[k];
      if (!Array.isArray(arr)) return;
      if (mergedLinkKeys.consumedKeys.has(k)) {
        const unit = mergedLinkKeys.units.find((u) => u.sourceKeys.has(k));
        if (unit && !unit.emitted) {
          unit.emitted = true;
          blocks.push(stepToBlockWithTiming('link', unit.key, unit.step, unit.timingByCode));
        }
      } else {
        blocks.push(...stepsArrayToBlocks('link', k, arr));
      }
    });
  }
  // security:"on_destroy" のような文字列参照（区分の複数選択機能・現行フォーマット）を
  // 対応する元ブロック（トリガーが一致するブロック）に結び付け、区分に'security'を追加する
  // （区分の複数選択＝「メイン」+「セキュリティ」等として復元）。マッチする元ブロックが
  // 見付からなければ何もしない（参照先が消えている壊れたデータのため、復元しようがない）
  const addSecuritySection = (target: EffectBlock) => {
    const base = (target.sections && target.sections.length > 0) ? target.sections : [target.section];
    if (!base.includes('security')) target.sections = [...base, 'security'];
  };
  if (typeof recipe.security === 'string' && recipe.security) {
    const target = blocks.find((b) => b.section !== 'security'
      && (b.trigger === recipe.security || (b.triggers && b.triggers.includes(recipe.security))));
    if (target) addSecuritySection(target);
  }
  // _mirror_of マーカー付きのセキュリティstep（旧フォーマット・複製配列）を、対応する
  // 元ブロックに結び付け、区分に'security'を追加する。マッチする元ブロックが見付からなければ
  // 通常のセキュリティブロックとして復元する（データを失わないため）
  if (Array.isArray(recipe.security)) {
    recipe.security.forEach((s: any) => {
      if (!s || !s._mirror_of) return;
      const target = blocks.find((b) => b.section !== 'security'
        && (b.trigger === s._mirror_of || (b.triggers && b.triggers.includes(s._mirror_of))));
      if (target) {
        addSecuritySection(target);
      } else {
        blocks.push(...stepsArrayToBlocks('security', 'security', [s]));
      }
    });
  }
  const migrated = blocks.map((b) => {
    const nb = migrateZoneSourceFilter(b);
    return Array.isArray(nb.altActions) ? { ...nb, altActions: nb.altActions.map((a) => migrateZoneSourceFilter(a)) } : nb;
  });
  return mergeSameContentSections(migrated);
}

// blocksToRecipe側のgroupTriggersByTimingで「発動ターンが異なる」ために分割出力された
// 複数のトリガーキーを、エディタで再読み込みした際に1つのブロックへ統合するための
// 前処理。「発動条件(trigger_conditions)を除けば内容が完全に同じstep」を持つキー同士を
// グループ化し、各キーが実際に持っていた発動ターンをtimingByCodeとして記録する。
// 誤爆防止のため、グループ内の少なくとも1件が cond_during_own_turn/opp_turn を明示的に
// 持っている場合のみ統合する（無条件のキー同士がたまたま内容一致しているだけの
// 無関係な効果まで誤って結合しないようにするため）。対象は要素数1の配列のみ
// （複数stepの配列・'security'・'passive'は個別処理のまま）
function collectMergeGroups(container: Record<string, any>, excludeKeys: Set<string>): {
  consumedKeys: Set<string>;
  units: { key: string; step: any; timingByCode?: Record<string, 'self' | 'opp' | 'any'>; sourceKeys: Set<string>; emitted: boolean }[];
} {
  type Group = { sig: string; codes: string[]; step: any; timingByCode: Record<string, 'self' | 'opp' | 'any'>; hasTimingMarker: boolean; sourceKeys: Set<string> };
  const groups: Group[] = [];
  Object.keys(container).forEach((key) => {
    if (excludeKeys.has(key)) return;
    const arr = container[key];
    if (!Array.isArray(arr) || arr.length !== 1) return;
    const step = arr[0];
    if (!step || typeof step !== 'object') return;
    const { trigger_conditions, ...rest } = step;
    const sig = JSON.stringify(rest);
    const timing = inferTimingFromTriggerConditions(trigger_conditions);
    const codes = key.split(',').map((c: string) => c.trim()).filter(Boolean);
    const existing = groups.find((g) => g.sig === sig);
    if (existing) {
      existing.codes.push(...codes);
      codes.forEach((c) => { existing.timingByCode[c] = timing; });
      existing.hasTimingMarker = existing.hasTimingMarker || timing !== 'any';
      existing.sourceKeys.add(key);
    } else {
      const timingByCode: Record<string, 'self' | 'opp' | 'any'> = {};
      codes.forEach((c) => { timingByCode[c] = timing; });
      groups.push({ sig, codes, step, timingByCode, hasTimingMarker: timing !== 'any', sourceKeys: new Set([key]) });
    }
  });
  const consumedKeys = new Set<string>();
  const units: { key: string; step: any; timingByCode?: Record<string, 'self' | 'opp' | 'any'>; sourceKeys: Set<string>; emitted: boolean }[] = [];
  groups.forEach((g) => {
    // 統合対象は「2キー以上から集まった」かつ「発動ターンの明示指定が1件以上ある」場合のみ
    if (g.sourceKeys.size >= 2 && g.hasTimingMarker) {
      g.sourceKeys.forEach((k) => consumedKeys.add(k));
      units.push({ key: g.codes.join(','), step: g.step, timingByCode: g.timingByCode, sourceKeys: g.sourceKeys, emitted: false });
    }
  });
  return { consumedKeys, units };
}

function inferTimingFromTriggerConditions(tc: any): 'self' | 'opp' | 'any' {
  if (!Array.isArray(tc)) return 'any';
  if (tc.some((s: string) => String(s).startsWith('cond_during_own_turn'))) return 'self';
  if (tc.some((s: string) => String(s).startsWith('cond_during_opp_turn'))) return 'opp';
  return 'any';
}

// stepToBlock の結果に triggerTimingByCode を付加する（統合済みブロック用）。
// step は trigger_conditions を持ったままでよい（block.triggerConditionsに入るが、
// timingByCodeが全トリガーをカバーしていれば保存時は無視される＝実害なし）
function stepToBlockWithTiming(
  section: 'main' | 'evo_source' | 'security' | 'link',
  trigger: string,
  step: any,
  timingByCode?: Record<string, 'self' | 'opp' | 'any'>
): EffectBlock {
  const block = stepToBlock(section, trigger, step);
  if (timingByCode) {
    // トリガーごとの発動ターンがあるときは、ブロック共通の発動ターン（cond_during_own_turn/opp_turn）は持たない。
    // 「どちらでも」(any) は、エディタで指定しなかったトリガー（共通に従う＝発動ターンなし）と同じ意味なので、
    // 開き直したときに入力どおり「指定なし」で表示されるよう外す（保存される内容は同じ）
    const isTiming = (b: string) => b === 'cond_during_own_turn' || b === 'cond_during_opp_turn';
    if (Array.isArray(block.triggerConditions)) block.triggerConditions = block.triggerConditions.filter((c) => !isTiming(c.base));
    const t: Record<string, 'self' | 'opp' | 'any'> = {};
    Object.keys(timingByCode).forEach((k) => { if (timingByCode[k] !== 'any') t[k] = timingByCode[k]; });
    block.triggerTimingByCode = Object.keys(t).length > 0 ? t : timingByCode;
  }
  return block;
}

// 1つのトリガー配列を EffectBlock[] に変換する。配列内で continue_on_fail 修飾子を
// 持つstepは「その後」連結として直前のブロックへ altActions(先頭にthenBreak:true) で
// 吸収し、独立したブロックにはしない（blocksToRecipeの「その後」出力の逆変換）。
// そのstep自身がさらに alt_actions を持つ場合（AND/ORでもう1件以上束ねている場合）は、
// 同じセグメントの後続項目（thenBreakなし）としてそのまま続けて吸収する
// 以前の保存形（1体選択の複数キーワードを「2つ目以降は same_target の別 step」に分けたもの）を、読込時に1つの step（カンマ区切り）へ戻す。
// 対象の絞り込み・値が無い単純なキーワードで、キーワード・対象以外が同じ step だけ（P-159「再起動」＋「ブロッカー」＋DP+2000）
// カンマ区切りの複数キーワード（"penetrate,security_attack_plus"）を keywordEntries に戻す。
// step の数値は、2つ目以降の数値を持つキーワード（Sアタック± 等）の欄に出す（1つ目の数値は今までどおり）。
// 1つ目以外の欄に出しても、保存では out.value として同じ値に戻る
const VALUE_KEYWORD_RE = /^(security_attack_(plus|minus)|assembly|digixros|overflow|partition)$/;
function splitKeywordEntries(kw: any, value: any): KeywordEntry[] {
  const list: KeywordEntry[] = String(kw).split(',').map((k: string) => k.trim()).filter(Boolean).map((k: string) => ({ keyword: k }));
  if (value !== undefined && value !== '' && value !== null && list.length > 0) {
    const idx = list.findIndex((e) => VALUE_KEYWORD_RE.test(String(e.keyword)));
    const n = Number(value);
    if (idx > 0) list[idx] = { ...list[idx], value: isNaN(n) ? value : n };
  }
  return list;
}

function mergeSplitKeywordSteps(arr: any[]): any[] {
  const isKw = (x: any) => x && (x.action === 'grant_keyword' || x.action === 'grant_keyword_to');
  const noDesig = (x: any) => !x.designated && !x.designated_groups && !x.designated_common;
  const hasVal = (x: any) => !(x.value === undefined || x.value === '' || x.value === null);
  const isSimple = (x: any) => noDesig(x) && !hasVal(x);
  const rest = (x: any) => { const { keyword: _k, target: _t, value: _v, ...o } = x; return JSON.stringify(o); };
  const out: any[] = [];
  arr.forEach((step) => {
    const prev = out[out.length - 1];
    // 2つ目以降が数値を持つキーワード（Sアタック+1 等。前の step は数値なし）でも1つにまとめる（BT25-057）
    const stepOk = isSimple(step) || (noDesig(step) && hasVal(step) && VALUE_KEYWORD_RE.test(String(step.keyword)) && !String(step.keyword).includes(','));
    if (prev && isKw(step) && isKw(prev) && step.action === prev.action && step.target === 'same_target'
      && /^(own|opponent):1$/.test(String(prev.target || '')) && stepOk && isSimple(prev)
      && step.keyword && prev.keyword && rest(step) === rest(prev)) {
      out[out.length - 1] = hasVal(step)
        ? { ...prev, keyword: prev.keyword + ',' + step.keyword, value: step.value }
        : { ...prev, keyword: prev.keyword + ',' + step.keyword };
      return;
    }
    out.push(step);
  });
  return out;
}

function stepsArrayToBlocks(section: 'main' | 'evo_source' | 'security' | 'link', triggerKey: string, arr: any[]): EffectBlock[] {
  const blocks: EffectBlock[] = [];
  mergeSplitKeywordSteps(arr).forEach((step0: any) => {
    const step = normalizeChoiceStep(step0);
    const isChainStep = Array.isArray(step?.options) && step.options.includes('continue_on_fail');
    if (isChainStep && blocks.length > 0) {
      const prev = blocks[blocks.length - 1];
      const head = stepObjectToAltAction(step);
      head.thenBreak = true;
      // このstep自身がalt_actionsを持つ（＝「その後」区間が2件以上のAND/OR束）場合、
      // そのstep.alt_actions_opを区間固有の結合方法として復元する
      if (Array.isArray(step?.alt_actions) && step.alt_actions.length > 0) {
        head.thenBreakOp = step.alt_actions_op === 'and' ? 'and' : 'or';
      }
      const nestedRaw: any[] = Array.isArray(step?.alt_actions) ? step.alt_actions : [];
      // 「その後」区間に埋め込まれた「直前の効果に適用」の修正（LM-001 の DP上限+ 等）も、それぞれの効果の直後に戻す
      const nested = nestedRaw.flatMap((a: any) => [{ ...stepObjectToAltAction(a), _chainNext: chainNextOf(a) }, ...prevModAltsOf(a)]);
      prev.altActions = flattenChainedAlts([...(prev.altActions || []), head, ...prevModAltsOf(step), ...nested]);
      return;
    }
    blocks.push(stepToBlock(section, triggerKey, step));
  });
  return blocks;
}

// レシピJSONのstepオブジェクト（'then'連結の後続要素）を AltAction に変換する
// （altActionToStepObjectの逆変換。continue_on_failは'then'モードで暗黙付与されるため、
// UI上のoptions一覧には出さないよう除去する）
function stepObjectToAltAction(step0: any): AltAction {
  // 直前の効果から引き継いだ期間・発動条件は、この効果の設定としては読まない（保存時に写し直す）
  const _inh = !!(step0 && step0.inherit_prev);
  const step = _inh ? stripInheritedFields(step0) : step0;
  const _altOut = stepObjectToAltActionBase(step);
  if (_inh) _altOut.inheritPrev = true;
  if (_inh && step0.inherit_prev === 'own_target') _altOut.inheritOwnTarget = true;
  return _altOut;
}
// 引き継ぐ項目: 対象・対象の条件・期間・発動条件（アクション以外が同じ効果。「進化できず、レストできない」BT27-033 等）
const INHERIT_PREV_KEYS = ['target', 'filter', 'duration', 'condition', 'when', 'extra_conditions', 'condition_op', 'condition_chain'];
// 対象を1体ずつ選ぶ形（own:1 / opponent:up_to_2 等）。引き継ぐときは選び直さず「そのデジモン」（same_target）にする
const INHERIT_PICK_TARGET_RE = /^(own|opponent|both|other_own|target_other_own)(_card)?:(\d+|up_to_\d+)$/;
// 対象は引き継がず自分で選ぶ（inherit_prev:'own_target'）ときに、写さず・消さずに残す項目
const INHERIT_TARGET_KEYS = ['target', 'filter'];
const inheritKeysOf = (ownTarget: boolean) => (ownTarget ? INHERIT_PREV_KEYS.filter((k) => !INHERIT_TARGET_KEYS.includes(k)) : INHERIT_PREV_KEYS);
function stripInheritedFields(step: any): any {
  const o = { ...step };
  inheritKeysOf(step.inherit_prev === 'own_target').forEach((k) => { delete o[k]; });
  delete o.inherit_prev;
  return o;
}
function applyInheritPrev(o: any, src: any, ownTarget: boolean): void {
  inheritKeysOf(ownTarget).forEach((k) => {
    delete o[k];
    if (src && src[k] !== undefined) o[k] = JSON.parse(JSON.stringify(src[k]));
  });
  if (ownTarget) { o.inherit_prev = 'own_target'; return; }
  // 直前の効果が対象を選ぶ形なら、同じデジモンに行う（もう一度選ばせない）
  if (src && INHERIT_PICK_TARGET_RE.test(String(src.target || ''))) { o.target = 'same_target'; delete o.filter; }
  o.inherit_prev = true;
}
function stepObjectToAltActionBase(step: any): AltAction {
  const conditionsRaw: ConditionPair[] = [];
  if (step?.condition) conditionsRaw.push(stringToPair(String(step.condition)));
  if (step?.when) conditionsRaw.push(stringToPair(String(step.when)));
  if (Array.isArray(step?.extra_conditions)) {
    step.extra_conditions.forEach((s: string) => conditionsRaw.push(stringToPair(String(s))));
  }
  const conditions: ConditionPair[] = collapseRefExistsAttributeFilters(conditionsRaw);
  const gateConditions: ConditionPair[] = [];
  if (step?.gate) gateConditions.push(stringToPair(String(step.gate)));
  if (step?.gate_when) gateConditions.push(stringToPair(String(step.gate_when)));
  if (Array.isArray(step?.gate_extra_conditions)) {
    step.gate_extra_conditions.forEach((s: string) => gateConditions.push(stringToPair(String(s))));
  }
  const fromZones: string[] = (() => {
    const f = step?.from;
    if (!f) return [];
    if (Array.isArray(f)) return f.slice();
    const s = String(f);
    if (s.includes('_or_')) return s.split('_or_');
    return [s];
  })();
  const options = Array.isArray(step?.options)
    ? step.options.filter((o: string) => o !== 'continue_on_fail')
    : [];
  // grant_keyword(_to): 複数キーワードのカンマ区切り復元・対象の絞り込み(designated)復元は
  // 効果1(stepToBlockWithTiming)と同じロジック
  const _isAltGrantKeyword = step?.action === 'grant_keyword' || step?.action === 'grant_keyword_to';
  const _altDesignatedGroups = _isAltGrantKeyword ? parseDesignatedGroupsField(step) : [];
  const _altSingleGroup = _altDesignatedGroups.length === 1 ? _altDesignatedGroups[0] : undefined;
  const _altCommonChain = _isAltGrantKeyword && _altDesignatedGroups.length > 1 ? parseConditionChainStrings(step?.designated_common_chain) : undefined;
  const _altCommonPairs = _isAltGrantKeyword && _altDesignatedGroups.length > 1 && !_altCommonChain && step?.designated_common
    ? parseDesignatedFields(step.designated_common)
    : undefined;
  return {
    action: step?.action || '',
    value: step?.value,
    // 「その後」で続くステップの表示テキスト・値の数え方（alt_actions側の復元と同じ。以前はここで落ちていた）
    displayText: step?.display_text ? String(step.display_text) : undefined,
    displaySame: step?.display_same ? true : undefined,
    valueMode: parseValueMode(step),
    blindPick: step?.blind_pick === true ? true : undefined,
    orSelf: step?.or_self === true ? true : undefined,
    tokenCount: Number(step?.token_count) > 1 ? Number(step.token_count) : undefined,
    evolveInto: step?.evolve_into === 'self_card' ? 'self_card' as const : undefined,
    byCause: step?.by_cause ? String(step.by_cause) : undefined,
    byCauseSubject: step?.by_cause_subject ? String(step.by_cause_subject) : undefined,
    keyword: String(step?.keyword || '').includes(',') ? '' : (step?.keyword || ''),
    keywordEntries: String(step?.keyword || '').includes(',')
      ? splitKeywordEntries(step.keyword, step.value)
      : undefined,
    keywordCount: _altSingleGroup ? _altSingleGroup.count : undefined,
    keywordParamConditions: _altSingleGroup && _altSingleGroup.conditions.length > 0 ? _altSingleGroup.conditions : undefined,
    keywordParamConditionsOp: _altSingleGroup && _altSingleGroup.conditions.length > 0 ? _altSingleGroup.conditionsOp : undefined,
    keywordDesignatedGroups: (_altDesignatedGroups.length > 1 || (_altDesignatedGroups.length === 1 && !!_altDesignatedGroups[0].conditionChain)) ? _altDesignatedGroups : undefined /* 1組でもOR選択肢(conditionChain)があればグループとして保持 */,
    keywordCommonConditions: _altCommonPairs && _altCommonPairs.conds.length > 0 ? _altCommonPairs.conds : undefined,
    keywordCommonConditionsChain: _altCommonChain,
    keywordCommonConditionsOp: _altCommonPairs && _altCommonPairs.conds.length > 0 ? _altCommonPairs.op : undefined,
    grantedBlocks: (step?.granted_recipe && typeof step.granted_recipe === 'object') ? recipeToBlocks(step.granted_recipe) : undefined,
    grantedStep: (() => {
      const gr = step?.granted_recipe;
      if (!gr || typeof gr !== 'object') return undefined;
      const trig = Object.keys(gr)[0];
      const inner = trig && Array.isArray(gr[trig]) ? gr[trig][0] : undefined;
      if (!trig || !inner) return undefined;
      const gConds: ConditionPair[] = [];
      if (inner.condition) gConds.push(stringToPair(String(inner.condition)));
      if (inner.when) gConds.push(stringToPair(String(inner.when)));
      if (Array.isArray(inner.extra_conditions)) inner.extra_conditions.forEach((s: string) => gConds.push(stringToPair(String(s))));
      return {
        trigger: trig,
        action: inner.action || '',
        value: inner.value,
        target: inner.target || '',
        duration: inner.duration || '',
        options: Array.isArray(inner.options) ? inner.options.slice() : [],
        conditions: gConds,
      };
    })(),
    target: step?.target || '',
    extraTargets: parseExtraTargetsArray(step?.targets),
    gateConditions,
    conditions,
    conditionsOp: step?.condition_op === 'or' ? 'or' : 'and',
    conditionsChain: parseConditionChainStrings(step?.condition_chain),
    options,
    fromZones,
    fromZonesOp: step?.from_op === 'and' ? 'and' : 'or',
    fromZoneOwner: step?.from_owner === 'self' || step?.from_owner === 'opponent' ? step.from_owner : undefined,

    fromCard: step?.from_card === 'self_card' || step?.from_card === 'other' ? step.from_card : undefined,
    actionParams: pickActionParams(step, ALT_ONLY_PARAM_KEYS),
    rules: rulesFromStep(step?.action, step)?.rules,
    deckPosition: step?.position === 'top' ? 'top'
      : step?.position === 'bottom' ? 'bottom'
      : step?.position === 'select' ? 'both'
      : undefined,
    securityPosition: step?.security_position === 'top' || step?.security_position === 'bottom' ? step.security_position : undefined,
    evoSourcePosition: step?.evo_source_position === 'top' || step?.evo_source_position === 'bottom' || step?.evo_source_position === 'select' ? step.evo_source_position : undefined,
    deckSourcePosition: step?.deck_source_position === 'top' || step?.deck_source_position === 'bottom' ? step.deck_source_position : undefined,
    evoSourceOwner: step?.evo_source_owner === 'self' || step?.evo_source_owner === 'other' ? step.evo_source_owner : undefined,
    evoSourceCardType: step?.evo_source_card_type === 'digimon' || step?.evo_source_card_type === 'tamer' ? step.evo_source_card_type : undefined,
    ...evoHolderFieldsOf(step),
    linkedOwner: step?.linked_owner === 'self' || step?.linked_owner === 'other' ? step.linked_owner : undefined,
    duration: step?.duration || '',
    perCount: step?.per_count != null ? Number(step.per_count) : undefined,
    perRef: step?.ref || '',
    perCountMode: step?.per_count_mode === 'repeat' ? 'repeat' : step?.per_count_mode === 'step' ? 'step' : undefined,
    valueStep: step?.per_count_mode === 'step' && step?.value_step != null ? Number(step.value_step) : undefined,
    valueStepCap: step?.per_count_mode === 'step' && STEP_CAP_ATTRS.has(step?.value_step_cap) ? step.value_step_cap : undefined,
    attackTargetFilter: step?.attack_target_filter ? parseFilterObject(step.attack_target_filter) : undefined,
    refCount: step?.ref_count === 'colors' ? 'colors' : undefined,
    perRefZones: refZoneIn(step?.ref_zone),
    // 「～ごとに」の参照条件・参照状態（「その後」の後続stepでも、開き直して保存したときに
    // 消えないよう復元する。altActionToStepObject の ref_filter / ref_state 出力の逆変換）
    perRefFilter: parseConditionChainFilter(step?.ref_filter).pairs,
    perRefFilterChain: parseConditionChainFilter(step?.ref_filter).chain,
    perRefStateCond: (() => {
      const s = step?.ref_state;
      if (!s || typeof s !== 'string') return undefined;
      const i = s.indexOf(':');
      return i >= 0 ? { base: s.substring(0, i), value: s.substring(i + 1) } : { base: s };
    })(),
    // 原因（バトルで/効果で・誰の効果か）
    destroyCause: isCauseCode(step?.cause) ? step.cause : undefined,
    destroyCauseSubject: step?.cause_subject || undefined,
    costFree: !!step?.cost_free,
    ignoreEvolveCondition: !!step?.ignore_evolve_condition || undefined,
    fixedCost: fixedCostIn(step?.fixed_cost),
    atTurnEnd: atTurnEndIn(step?.at_turn_end),
    requiresPrevCost: !!step?.requires_prev_cost || undefined,
    skipOnPlay: !!step?.skip_on_play,
    enterSuspended: !!step?.enter_suspended || undefined,
    reveal: !!step?.reveal || undefined,
    negateTargetTrigger: (NEGATE_TRIGGERS.includes(step?.target_trigger) ? step.target_trigger : undefined),
    negateDeny: !!step?.deny,
    negateTargetAsType: step?.target_as_type === 'digimon' || step?.target_as_type === 'option' ? step.target_as_type : undefined,
    // 「その後」の効果の対象の条件は、効果2以降と同じ「+ 条件を追加（OR）」の画面（チェーン）で編集するので、
    // 効果1用の orGroup 形式には変換しない（変換すると保存時に OR が AND に変わっていた）
    targetFilter: parseConditionChainFilter(step?.filter).pairs,
    targetFilterChain: parseConditionChainFilter(step?.filter).chain,
    fromFilter: parseConditionChainFilter(step?.from_filter).pairs,
    fromFilterOp: parseFilterObjectWithOp(step?.from_filter).op,
    fromFilterChain: parseConditionChainFilter(step?.from_filter).chain,
    fromExcludeSameNameZone: (step?.from_filter && (step.from_filter.exclude_same_name_zone === 'own_tamer'
      || step.from_filter.exclude_same_name_zone === 'own_digimon' || step.from_filter.exclude_same_name_zone === 'own_any'))
      ? step.from_filter.exclude_same_name_zone : undefined,
    costs: parseCostArray(step?.cost),
    // 取得元の枚数（grant_keyword の count はアセンブリ等の枚数なので除く。以前は読込で消えていた）
    fromCount: !_isAltGrantKeyword && step?.count !== undefined ? step.count : undefined,
    fromCountQuant: !_isAltGrantKeyword && step?.count_quant === 'le' ? 'le' as const : undefined,
    optional: !!step?.optional,
    optionalBy: step?.optional_by === 'opponent' ? 'opponent' as const : undefined,
    bundle: !!step?.bundle || undefined,
  };
}

// designated（1組）/designated_groups（2組以上）のどちらで保存されていても、
// 常に DesignatedGroup[] として読み出す（passiveToBlock/stepToBlock共通の復元ロジック）
// distinct_by（属性名の配列）→ ConditionPair[]（cond_name_distinct等のプレースホルダー）。
// buildDesignatedGroupsFields の逆変換
function distinctByToConditions(distinctBy: any): ConditionPair[] {
  if (!Array.isArray(distinctBy)) return [];
  return distinctBy
    .filter((attr: string) => DISTINCT_ATTR_TO_MARKER[attr])
    .map((attr: string) => ({ base: DISTINCT_ATTR_TO_MARKER[attr] }));
}

function parseDesignatedGroupsField(raw: any): DesignatedGroup[] {
  // グループ間に「OR」がある場合（applyDesignatedGroupsToのisOrGroups経路）は
  // designated.condition_chain（セグメント配列）として保存されている。各セグメント=1グループ
  // として復元する（designated自体に乗っている条件は「共通条件」として先頭グループへ付与）
  if (Array.isArray(raw?.designated?.condition_chain) && raw.designated.condition_chain.length > 0) {
    const chain = parseConditionChainStrings(raw.designated.condition_chain) || [];
    const commonConds = parseDesignatedFields(raw.designated).conds;
    // OR経路のdistinct_by（全グループ共通の「異なる」指定）は先頭グループのプレースホルダーとして戻す
    const distinctConds = distinctByToConditions(raw.designated.distinct_by);
    // 1つの対象として復元する: designated 直下の条件（Lv.4以下 等）は「共通条件」、
    // condition_chain の各セグメントはその対象の中の OR 選択肢（エディタの対象欄と同じ見た目）。
    // 以前は各セグメントを別グループにして共通条件を先頭グループへ混ぜていたため、
    // 開き直すと「共通条件」に1つ目の選択肢まで入って見え、保存し直すと共通条件が
    // 1つ目の選択肢だけに掛かるレシピに変わってしまっていた
    return [{
      conditions: [...commonConds, ...distinctConds],
      conditionChain: chain,
      count: raw?.count,
    }];
  }
  if (Array.isArray(raw?.designated_groups) && raw.designated_groups.length > 0) {
    return raw.designated_groups.map((g: any) => {
      const { conds, op, conditionChain } = parseDesignatedFields(g);
      return { conditions: [...conds, ...distinctByToConditions(g?.distinct_by)], conditionsOp: op, conditionChain, count: g?.count };
    }).map((g: DesignatedGroup, idx: number) => (idx > 0 && raw?.designated_mode === 'any' ? { ...g, op: 'any' as const } : g));
  }
  if (raw?.designated || raw?.count !== undefined) {
    const { conds, op } = raw?.designated ? parseDesignatedFields(raw.designated) : { conds: [], op: 'and' as const };
    const distinctConds = distinctByToConditions(raw?.designated?.distinct_by);
    if (conds.length === 0 && distinctConds.length === 0 && raw?.count === undefined) return [];
    return [{ conditions: [...conds, ...distinctConds], conditionsOp: op, count: raw?.count }];
  }
  return [];
}

// passive 配列 → 効果ステップ。「キーワードを追加」で1つの効果ステップにまとめたキーワード（【突進】【貫通】等）は
// 保存では1件ずつの passive になるので、開いたときに続けて並ぶもののうち、ステップ全体の設定（場所・〜の間の条件・その他）が
// 同じものを1つの効果ステップに戻す（12/15 ユーザー指定。以前は1件ずつ別の効果ステップに分かれていた）。
// 保存は1件ずつのまま・並び順も同じなので、保存結果は変わらない
function passivesToBlocks(section: 'main' | 'evo_source' | 'link', list: any[]): EffectBlock[] {
  const out: EffectBlock[] = [];
  const stepKey = (b: EffectBlock) => JSON.stringify([b.zone || '', b.passiveGate || null, b.passiveGateOp || 'and', b.passiveGateChain || null, b.extras || '']);
  let prevKey = '';
  list.forEach((p: any) => {
    const b = passiveToBlock(section, p);
    const key = stepKey(b);
    const prev = out[out.length - 1];
    if (prev && prev.trigger === 'passive' && key === prevKey && prev.keyword && b.keyword) {
      const entries = [...getKeywordEntries(prev), ...getKeywordEntries(b)];
      out[out.length - 1] = { ...prev, keywordEntries: entries };
      return;
    }
    out.push(b);
    prevKey = key;
  });
  return out;
}

function passiveToBlock(section: 'main' | 'evo_source' | 'link', p: any): EffectBlock {
  const extras: any = {};
  Object.keys(p || {}).forEach((k) => {
    if (k !== 'flag' && k !== 'keyword_mode' && k !== 'colors' && k !== 'in_zone' && k !== 'value' && k !== 'designated' && k !== 'designated_groups' && k !== 'designated_common' && k !== 'designated_common_chain' && k !== 'designated_mode' && k !== 'count'
      && k !== 'gate' && k !== 'gate_op' && k !== 'gate_chain') extras[k] = p[k];
  });
  const groups = parseDesignatedGroupsField(p);
  const single = groups.length === 1 ? groups[0] : undefined;
  const commonChain = groups.length > 1 ? parseConditionChainStrings(p?.designated_common_chain) : undefined;
  const commonPairs = groups.length > 1 && p?.designated_common && !commonChain ? parseDesignatedFields(p.designated_common) : undefined;
  // 条件（〜の間）復元: trigger_conditionsと同じ「文字列配列(AND) + 任意でchain」の形
  const passiveGate: ConditionPair[] = [];
  if (Array.isArray(p?.gate)) collapseRefExistsAttributeFilters(p.gate.map((s: string) => stringToPair(String(s)))).forEach((q) => passiveGate.push(q));
  return {
    section,
    zone: p?.in_zone || '',
    trigger: 'passive',
    keyword: (p && p.flag) || '',
    keywordMode: p?.keyword_mode ? String(p.keyword_mode) : undefined,
    keywordColors: Array.isArray(p?.colors) && p.colors.length > 0 ? p.colors.map(String) : undefined,
    value: p?.value,
    keywordParamConditions: single && single.conditions.length > 0 ? single.conditions : undefined,
    keywordParamConditionsOp: single && single.conditions.length > 0 ? single.conditionsOp : undefined,
    keywordCount: single ? single.count : undefined,
    keywordDesignatedGroups: (groups.length > 1 || (groups.length === 1 && !!groups[0].conditionChain)) ? groups : undefined /* 1組でもOR選択肢(conditionChain)があればグループとして保持 */,
    keywordCommonConditions: commonPairs && commonPairs.conds.length > 0 ? commonPairs.conds : undefined,
    keywordCommonConditionsOp: commonPairs && commonPairs.conds.length > 0 ? commonPairs.op : undefined,
    keywordCommonConditionsChain: commonChain,
    passiveGate: passiveGate.length > 0 ? passiveGate : undefined,
    passiveGateOp: p?.gate_op === 'or' ? 'or' : 'and',
    passiveGateChain: parseConditionChainStrings(p?.gate_chain)?.map((e) => ({ ...e, conditions: collapseRefExistsAttributeFilters(e.conditions) })),
    extras: Object.keys(extras).length > 0 ? JSON.stringify(extras) : '',
  };
}

// filter/from_filter.cost_le_mod（「コスト上限+/-」を直前の効果へ適用した結果）を、
// 元の「コスト上限+/-」AltAction（applyCostModToPrev:true）へ戻す（blocksToRecipeの逆変換）。
// これが無いと、エディタで開き直して保存しただけで cost_le_mod が消える
function costModToAltAction(mod: any, key = 'cost_le_mod', prevAction = ''): AltAction {
  const amount = mod?.amount !== undefined ? mod.amount : 1;
  const alt: AltAction = key === 'cost_le_mod'
    ? { action: mod?.sign === '-' ? 'cost_limit_minus' : 'cost_limit_plus', value: amount, applyCostModToPrev: true }
    // dp_le_mod / lv_le_mod は「効果の上限/数値を修正」として戻す（どのアクションか＝直前の効果のアクション）
    : { action: 'effect_cap_modify', value: mod?.sign === '-' ? -Number(amount) : amount, applyCostModToPrev: true,
      actionParams: { ...(prevAction ? { cap_action: prevAction } : {}), cap_attr: key.replace(/_le_mod$/, '') } };
  if (mod?.per_count && mod?.per_ref) {
    alt.perCount = Number(mod.per_count);
    alt.perRef = String(mod.per_ref);
    if (mod.per_count_mode === 'repeat') alt.perCountMode = 'repeat';
    if (mod.per_count_mode === 'step') {
      alt.perCountMode = 'step';
      if (mod.value_step != null) alt.valueStep = Number(mod.value_step);
      if (STEP_CAP_ATTRS.has(mod.value_step_cap)) alt.valueStepCap = mod.value_step_cap;
    }
    if (mod.ref_count === 'colors') alt.refCount = 'colors';
    if (mod.ref_zone) alt.perRefZones = refZoneIn(mod.ref_zone);
    if (mod.per_ref_state) {
      const s = String(mod.per_ref_state);
      const i = s.indexOf(':');
      alt.perRefStateCond = i >= 0 ? { base: s.substring(0, i), value: s.substring(i + 1) } : { base: s };
    }
    if (mod.ref_filter) {
      const rf = parseConditionChainFilter(mod.ref_filter);
      alt.perRefFilter = rf.pairs;
      if (rf.chain) alt.perRefFilterChain = rf.chain;
    }
  }
  const conds = [mod?.condition, mod?.when, ...(Array.isArray(mod?.extra_conditions) ? mod.extra_conditions : [])].filter(Boolean);
  if (conds.length > 0) {
    alt.conditions = collapseRefExistsAttributeFilters(conds.map((s: any) => stringToPair(String(s))));
    if (mod.condition_op === 'or') alt.conditionsOp = 'or';
  }
  const condChain = parseConditionChainStrings(mod?.condition_chain);
  if (condChain) alt.conditionsChain = condChain;
  return alt;
}
// step に埋め込まれた「直前の効果に適用」の修正（cost/dp/lv_le_mod）を、元の効果（AltAction）に戻したもの。複数あればその順
function prevModAltsOf(o: any): AltAction[] {
  return PREV_MOD_KEYS.flatMap((k) => {
    const m = (o?.from_filter && o.from_filter[k]) || (o?.filter && o.filter[k]);
    return m ? [costModToAltAction(m, k, String(o?.action || ''))] : [];
  });
}
function restoreCostModAltActions(block: EffectBlock, step: any): EffectBlock {
  const pickAll = prevModAltsOf;
  const stepAlts: any[] = Array.isArray(step?.alt_actions) ? step.alt_actions : [];
  const hasAny = pickAll(step).length > 0 || stepAlts.some((a) => pickAll(a).length > 0);
  if (!hasAny) return block;
  const alts: AltAction[] = [...(block.altActions || [])];
  // 後ろから挿入して、先頭側（step.alt_actions[i] ↔ altActions[i]）の対応を崩さない
  for (let i = stepAlts.length - 1; i >= 0; i--) {
    const mods = pickAll(stepAlts[i]);
    if (mods.length > 0) alts.splice(i + 1, 0, ...mods);
  }
  const mods0 = pickAll(step);
  if (mods0.length > 0) alts.splice(0, 0, ...mods0);
  block.altActions = alts;
  // 素通し(extras)側に残ったcost_le_modは除く（UIでコスト上限+/-を消しても復活しないように）
  if (block.extras) {
    try {
      const ex = JSON.parse(block.extras);
      ['filter', 'from_filter'].forEach((k) => {
        if (ex[k] && typeof ex[k] === 'object') {
          PREV_MOD_KEYS.forEach((mk) => { delete ex[k][mk]; });
          if (Object.keys(ex[k]).length === 0) delete ex[k];
        }
      });
      block.extras = Object.keys(ex).length > 0 ? JSON.stringify(ex) : '';
    } catch (_) {}
  }
  return block;
}

function stepToBlock(section: 'main' | 'evo_source' | 'security' | 'link', trigger: string, step0: any): EffectBlock {
  const step = normalizeChoiceStep(step0);
  const core = stepToBlockCore(section, trigger, step);
  // 入れ子の続きの効果（直前の選択肢の「その後」）を、コスト上限±の復元より前に一時データとして付ける
  // （restoreCostModAltActions は step.alt_actions[i] ↔ altActions[i] の対応で挿入するため、展開は最後に行う）
  if (Array.isArray(core.altActions) && Array.isArray(step?.alt_actions)) {
    core.altActions = core.altActions.map((a, i) => {
      const next = chainNextOf(step.alt_actions[i]);
      return next ? { ...a, _chainNext: next } : a;
    });
  }
  const block = restoreCostModAltActions(core, step);
  block.altActions = flattenChainedAlts(block.altActions);
  return block;
}

function stepToBlockCore(section: 'main' | 'evo_source' | 'security' | 'link', trigger: string, step: any): EffectBlock {
  // "on_move,on_play" のようなカンマ区切りの複数トリガーまとめキーを、
  // トリガー複数選択(triggers[])として復元する（blocksToRecipeの出力の逆変換）
  const triggerParts = trigger.split(',').map((t) => t.trim()).filter(Boolean);
  const primaryTrigger = triggerParts[0] || trigger;
  const KNOWN: Record<string, boolean> = {
    ...Object.fromEntries(ACTION_PARAM_KEYS.map((k) => [k, true])),
    cap_kind: true, // 旧形式（pickActionParams で cap_action/cap_attr に変換）
    as_type: true,
    action: true,
    condition: true,
    condition_op: true,
    when: true,
    extra_conditions: true,
    trigger_conditions: true,
    trigger_conditions_op: true,
    // *_chain は専用フィールド（triggerConditionsChain等）へ復元するため素通し(extras)にしない。
    // extrasに残すと出力時に元のchainが再合成され、chainが1セグメントへ収束した場合に
    // trigger_conditions と二重になって保存のたびに条件が増殖する
    trigger_conditions_chain: true,
    condition_chain: true,
    base_conditions: true,
    base_conditions_op: true,
    base_conditions_chain: true,
    tamer_conditions: true,
    tamer_conditions_op: true,
    tamer_conditions_chain: true,
    trigger_from: true,
    trigger_from_op: true,
    duration: true,
    target: true,
    targets: true,
    value: true,
    keyword: true,
    revert_at_turn_end: true,
    at_turn_end: true,
    source_type: true,
    cost_free: true,
    ignore_evolve_condition: true,
    skip_on_play: true,
    enter_suspended: true,
    reveal: true,
    optional: true,
    optional_by: true,
    display_text: true,
    no_announce: true,
    frame_color: true,
    visual_type: true,
    options: true,
    limit: true,
    counter: true,
    also_counter: true,
    per_cost_card: true,
    value_up_to: true,
    value_mode: true,
    blind_pick: true,
    or_self: true,
    token_count: true,
    evolve_into: true,
    by_cause: true,
    by_cause_subject: true,
    in_zone: true,
    subject: true,
    subject_by_code: true,
    subject_or: true,
    link_role: true,
    block_role: true,
    returned_to: true,
    cause: true,
    cause_subject: true,
    cause_by_code: true,
    cause_subject_by_code: true,
    cause_effect: true,
    cause_survived: true,
    cost: true,
    post_cost_condition: true,
    requires_prev_cost: true,
    from: true,
    from_op: true,
    evo_source_owner: true,
    evo_holder_filter: true,
    linked_owner: true,
    from_owner: true,
    from_card: true,
    security_position: true,
    evo_source_position: true,
    deck_source_position: true,
    zone_increase: true,
    zone_increase_op: true,
    per_count: true,
    ref: true,
    ref_state: true,
    ref_filter: true,
    alt_actions: true,
    alt_actions_op: true,
    granted_recipe: true,
    filter: true,
    // from_filter は fromFilter/fromFilterChain/fromExcludeSameNameZone へ復元済み。
    // 素通し(extras)に残すと保存時に古いfrom_filterで上書きされ、取得元の条件をUIで
    // 直しても反映されなかった
    from_filter: true,
    // position→deckPosition、per_count_mode→perCountMode へ復元済み（同上の理由で素通しにしない）
    position: true,
    per_count_mode: true,
    // value_step→valueStep、ref_count→refCount へ復元済み（同上の理由で素通しにしない）
    value_step: true,
    value_step_cap: true,
    inherit_prev: true,
    attack_target_filter: true,
    ref_count: true,
    ref_zone: true,
    designated: true,
    designated_groups: true,
    designated_common: true,
    designated_common_chain: true,
    designated_mode: true,
    materials: true,
    pick_count: true,
    names: true,
    target_trigger: true,
    evo_source_card_type: true,
    deny: true,
    target_as_type: true,
  };
  const extras: any = {};
  Object.keys(step || {}).forEach((k) => {
    // filter が文字列の旧形式（"filter":"デジモン"。select_evo_source 等）は条件欄で表せないので、そのまま素通しで残す（以前は保存で消えていた。ST2-15）
    if (!KNOWN[k] || (k === 'filter' && typeof step[k] === 'string')) extras[k] = step[k];
  });
  // grant_keyword(_to) の count（アセンブリ等の枚数）だけ専用フィールドへ復元する。
  // count は他の複数アクション（N枚引く/選ぶ等）でも使われる汎用フィールドのため、
  // grant_keyword以外はそのままextrasに残す（値を消さない）
  const _isGrantKeywordStep = step?.action === 'grant_keyword' || step?.action === 'grant_keyword_to';
  const _stepCount = _isGrantKeywordStep && extras.count !== undefined ? extras.count : undefined;
  if (_isGrantKeywordStep && extras.count !== undefined) delete extras.count;
  // 取得元（from）があるステップの count/count_quant は「取得元の枚数」欄（fromCount）として復元する
  // （以前は extras に残るだけで、枚数欄が空に見えていた）
  const _stepFromCount = !_isGrantKeywordStep && step?.from && extras.count !== undefined ? extras.count : undefined;
  const _stepFromCountQuant = _stepFromCount !== undefined && extras.count_quant === 'le' ? 'le' as const : undefined;
  if (_stepFromCount !== undefined) { delete extras.count; delete extras.count_quant; }
  // デッキオープン等のルール（selections/return_to）を逆変換して復元。再翻訳で元と一致した
  // 場合だけ採用し、そのキーは素通し(extras)から外す（不一致なら従来通り素通しのまま）
  const _restoredRules = rulesFromStep(step?.action, step);
  if (_restoredRules) _restoredRules.keys.forEach((k) => { delete extras[k]; });
  const _stepDesignatedGroups = _isGrantKeywordStep ? parseDesignatedGroupsField(step) : [];
  const _stepSingleGroup = _stepDesignatedGroups.length === 1 ? _stepDesignatedGroups[0] : undefined;
  const _stepCommonChain = _isGrantKeywordStep && _stepDesignatedGroups.length > 1 ? parseConditionChainStrings(step?.designated_common_chain) : undefined;
  const _stepCommonPairs = _isGrantKeywordStep && _stepDesignatedGroups.length > 1 && !_stepCommonChain && step?.designated_common
    ? parseDesignatedFields(step.designated_common)
    : undefined;
  // 条件復元
  const conditionsRaw: ConditionPair[] = [];
  if (step?.condition) conditionsRaw.push(stringToPair(String(step.condition)));
  if (step?.when) conditionsRaw.push(stringToPair(String(step.when)));
  if (Array.isArray(step?.extra_conditions)) {
    step.extra_conditions.forEach((s: string) => conditionsRaw.push(stringToPair(String(s))));
  }
  const conditions: ConditionPair[] = collapseRefExistsAttributeFilters(conditionsRaw);
  // トリガー条件復元
  const _triggerConditionsRaw: ConditionPair[] = [];
  if (Array.isArray(step?.trigger_conditions)) {
    step.trigger_conditions.forEach((s: string) => _triggerConditionsRaw.push(stringToPair(String(s))));
  }
  // 「進化元に〇〇がある」（cond_evo_exists ＋兄弟の属性条件）は参照＋属性で絞り込むの表示に戻す
  const triggerConditions: ConditionPair[] = _triggerConditionsRaw.some((p) => p.base === 'cond_evo_exists' || /^cond_(hand|trash|security|evo)_match_/.test(p.base))
    ? collapseRefExistsAttributeFilters(_triggerConditionsRaw) : _triggerConditionsRaw;
  // burst_evolve専用条件復元
  const burstBaseFilter: ConditionPair[] = [];
  if (Array.isArray(step?.base_conditions)) {
    step.base_conditions.forEach((s: string) => burstBaseFilter.push(stringToPair(String(s))));
  }
  const burstTamerFilter: ConditionPair[] = [];
  if (Array.isArray(step?.tamer_conditions)) {
    step.tamer_conditions.forEach((s: string) => burstTamerFilter.push(stringToPair(String(s))));
  }
  // コスト復元 (condition / when / extra_conditions を ConditionPair[] へ統合)
  // 先頭のコストが ≪デジバーストN≫（cost_digiburst と値だけ）なら、キーワード効果として表示する
  const rawCost0 = Array.isArray(step?.cost) ? step.cost[0] : undefined;
  const isDigiburst0 = !!rawCost0 && rawCost0.action === 'cost_digiburst'
    && Object.keys(rawCost0).every((k) => k === 'action' || k === 'value');
  const digiburst = isDigiburst0 ? (rawCost0.value ?? 1) : undefined;
  const costs = parseCostArray(isDigiburst0 ? step.cost.slice(1) : step?.cost);
  return {
    section,
    asType: step?.as_type === 'digimon' || step?.as_type === 'tamer' || step?.as_type === 'option' ? step.as_type : undefined,
    zone: step?.in_zone || '',
    trigger: primaryTrigger,
    triggers: triggerParts.length > 1 ? triggerParts : undefined,
    // JSON に subject 無ければ 'self' (このデジモン) としてロード
    triggerSubject: step?.subject || 'self',
    // 発動主体のOR（例:「自分のテイマーの下 か 相手の手札」）
    triggerSubjects: Array.isArray(step?.subject_or) && step.subject_or.length > 0 ? step.subject_or : undefined,
    // subject_by_code（トリガーコードごとに発動主体が異なる場合。groupTriggersByTiming参照）
    triggerSubjectByCode: (step?.subject_by_code && typeof step.subject_by_code === 'object')
      ? { ...step.subject_by_code } : undefined,
    linkRole: step?.link_role === 'target' ? 'target' : 'linker',
    blockRole: step?.block_role === 'blocked' ? 'blocked' : step?.block_role === 'blocker' ? 'blocker' : undefined,
    returnedTo: Array.isArray(step?.returned_to) ? step.returned_to.filter((z: any) => z === 'hand' || z === 'deck') : undefined,
    destroyCause: isCauseCode(step?.cause) ? step.cause : undefined,
    destroyCauseSubject: step?.cause_subject || undefined,
    destroyCauseEffect: parseCauseEffect(step?.cause_effect),
    destroyCauseSurvived: !!step?.cause_survived || undefined,
    triggerCauseByCode: (step?.cause_by_code && typeof step.cause_by_code === 'object')
      ? { ...step.cause_by_code } : undefined,
    triggerCauseSubjectByCode: (step?.cause_subject_by_code && typeof step.cause_subject_by_code === 'object')
      ? { ...step.cause_subject_by_code } : undefined,
    limit: step?.limit || '',
    counter: step?.counter === true ? true : step?.also_counter === true ? 'also' : undefined,
    perCostCard: step?.per_cost_card === true ? true : undefined,
    valueMode: parseValueMode(step),
    blindPick: step?.blind_pick === true ? true : undefined,
    orSelf: step?.or_self === true ? true : undefined,
    tokenCount: Number(step?.token_count) > 1 ? Number(step.token_count) : undefined,
    evolveInto: step?.evolve_into === 'self_card' ? 'self_card' as const : undefined,
    byCause: step?.by_cause ? String(step.by_cause) : undefined,
    byCauseSubject: step?.by_cause_subject ? String(step.by_cause_subject) : undefined,
    triggerConditions,
    triggerConditionsOp: step?.trigger_conditions_op === 'or' ? 'or' : 'and',
    triggerConditionsChain: parseConditionChainStrings(step?.trigger_conditions_chain),
    burstBaseFilter,
    burstBaseFilterOp: step?.base_conditions_op === 'or' ? 'or' : 'and',
    burstBaseFilterChain: parseConditionChainStrings(step?.base_conditions_chain),
    burstTamerFilter,
    burstTamerFilterOp: step?.tamer_conditions_op === 'or' ? 'or' : 'and',
    burstTamerFilterChain: parseConditionChainStrings(step?.tamer_conditions_chain),
    triggerFromZones: Array.isArray(step?.trigger_from) ? step.trigger_from.slice()
      : step?.trigger_from ? [step.trigger_from] : undefined,
    triggerFromZonesOp: step?.trigger_from_op === 'and' ? 'and' : 'or',
    conditions,
    conditionsOp: step?.condition_op === 'or' ? 'or' : 'and',
    conditionsChain: parseConditionChainStrings(step?.condition_chain),
    costs,
    digiburst,
    postCostConditions: (() => {
      const raw = step?.post_cost_condition;
      const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      const pairs = arr.map((s: any) => stringToPair(String(s))).filter((p: ConditionPair) => p.base);
      return pairs.length > 0 ? pairs : undefined;
    })(),
    duration: step?.duration || '',
    action: step?.action || '',
    value: step?.value,
    target: step?.target || '',
    extraTargets: parseExtraTargetsArray(step?.targets),
    // 複数キーワードを1stepにまとめた場合（"keyword":"combo,penetrate,Vortex"）は
    // keywordEntries[]へ分解して復元する（KeywordEntriesEditorの複数選択UIで
    // 個別に編集できるようにするため）。単一キーワードのときはkeywordのみで従来通り
    keyword: String(step?.keyword || '').includes(',') ? '' : (step?.keyword || ''),
    keywordEntries: String(step?.keyword || '').includes(',')
      ? splitKeywordEntries(step.keyword, step.value)
      : undefined,
    // app_gattai_evolve / jogress_evolve 専用: 素材候補スロット一覧の復元。
    // step.materialsが無く、step.names（進化可能判定専用のフラット配列）だけがある場合も、
    // 1名称=1スロットとして復元する（手書き/旧データでmaterialsが無いケースの救済）
    fusionMaterials: Array.isArray(step?.materials)
      ? step.materials.map((m: any) => {
          const slot: any = {};
          if (m?.name) slot.names = String(m.name).split(',').map((s: string) => s.trim()).filter(Boolean);
          if (m?.color) slot.colors = String(m.color).split(',').map((s: string) => s.trim()).filter(Boolean);
          if (m?.lv !== undefined && m?.lv !== null && m?.lv !== '') slot.lv = m.lv;
          return slot;
        })
      : Array.isArray(step?.names)
      ? step.names.map((n: string) => ({ names: [String(n)] }))
      : undefined,
    fusionPickCount: step?.pick_count !== undefined && step?.pick_count !== null ? Number(step.pick_count) : undefined,
    keywordCount: _stepSingleGroup ? _stepSingleGroup.count : _stepCount,
    keywordParamConditions: _stepSingleGroup && _stepSingleGroup.conditions.length > 0 ? _stepSingleGroup.conditions : undefined,
    keywordParamConditionsOp: _stepSingleGroup && _stepSingleGroup.conditions.length > 0 ? _stepSingleGroup.conditionsOp : undefined,
    keywordDesignatedGroups: (_stepDesignatedGroups.length > 1 || (_stepDesignatedGroups.length === 1 && !!_stepDesignatedGroups[0].conditionChain)) ? _stepDesignatedGroups : undefined /* 1組でもOR選択肢(conditionChain)があればグループとして保持 */,
    keywordCommonConditions: _stepCommonPairs && _stepCommonPairs.conds.length > 0 ? _stepCommonPairs.conds : undefined,
    keywordCommonConditionsChain: _stepCommonChain,
    keywordCommonConditionsOp: _stepCommonPairs && _stepCommonPairs.conds.length > 0 ? _stepCommonPairs.op : undefined,
    revertAtTurnEnd: !!step?.revert_at_turn_end,
    immuneCardType: ['digimon', 'tamer', 'option', 'declared', 'dedigivolve'].includes(step?.source_type) ? step.source_type : undefined,
    negateTargetTrigger: (NEGATE_TRIGGERS.includes(step?.target_trigger) ? step.target_trigger : undefined),
    negateDeny: !!step?.deny,
    negateTargetAsType: step?.target_as_type === 'digimon' || step?.target_as_type === 'option' ? step.target_as_type : undefined,
    costFree: !!step?.cost_free,
    ignoreEvolveCondition: !!step?.ignore_evolve_condition || undefined,
    fixedCost: fixedCostIn(step?.fixed_cost),
    atTurnEnd: atTurnEndIn(step?.at_turn_end),
    requiresPrevCost: !!step?.requires_prev_cost || undefined,
    skipOnPlay: !!step?.skip_on_play,
    enterSuspended: !!step?.enter_suspended || undefined,
    reveal: !!step?.reveal || undefined,
    deckPosition: step?.position === 'top' ? 'top'
      : step?.position === 'bottom' ? 'bottom'
      : step?.position === 'select' ? 'both'
      : undefined,
    optional: !!step?.optional,
    optionalBy: step?.optional_by === 'opponent' ? 'opponent' as const : undefined,
    displayText: step?.display_text || '',
    noAnnounce: !!step?.no_announce,
    frameColor: step?.frame_color || '',
    visualType: step?.visual_type || '',
    // 取得元エリアの deserialize: 文字列・配列・旧 'hand_or_trash' 形式すべてサポート
    fromZones: (() => {
      const f = step?.from;
      if (!f) return [];
      if (Array.isArray(f)) return f.slice();
      const s = String(f);
      // 旧形式の互換: 'hand_or_trash' → ['hand', 'trash'] 等
      if (s.includes('_or_')) return s.split('_or_');
      return [s];
    })(),
    fromZonesOp: (() => {
      const op = step?.from_op;
      if (op === 'and') return 'and' as const;
      // 旧 'hand_or_trash' 形式から or 推定
      const f = step?.from;
      if (typeof f === 'string' && f.includes('_or_')) return 'or' as const;
      return 'or' as const;
    })(),
    evoSourceOwner: step?.evo_source_owner === 'self' || step?.evo_source_owner === 'other' ? step.evo_source_owner : undefined,
    evoSourceCardType: step?.evo_source_card_type === 'digimon' || step?.evo_source_card_type === 'tamer' ? step.evo_source_card_type : undefined,
    ...evoHolderFieldsOf(step),
    linkedOwner: step?.linked_owner === 'self' || step?.linked_owner === 'other' ? step.linked_owner : undefined,
    fromZoneOwner: step?.from_owner === 'self' || step?.from_owner === 'opponent' ? step.from_owner : undefined,

    fromCard: step?.from_card === 'self_card' || step?.from_card === 'other' ? step.from_card : undefined,
    actionParams: pickActionParams(step),
    securityPosition: step?.security_position === 'top' || step?.security_position === 'bottom' ? step.security_position : undefined,
    evoSourcePosition: step?.evo_source_position === 'top' || step?.evo_source_position === 'bottom' || step?.evo_source_position === 'select' ? step.evo_source_position : undefined,
    deckSourcePosition: step?.deck_source_position === 'top' || step?.deck_source_position === 'bottom' ? step.deck_source_position : undefined,
    // 【〇〇が増えたとき】専用: どのゾーンが増えたときか (fromZones と同じ規則)
    zoneIncrease: (() => {
      const z = step?.zone_increase;
      if (!z) return [];
      if (Array.isArray(z)) return z.slice();
      return [String(z)];
    })(),
    zoneIncreaseOp: step?.zone_increase_op === 'and' ? 'and' as const : 'or' as const,
    options: Array.isArray(step?.options) ? step.options.slice() : [],
    perCount: step?.per_count !== undefined && step?.per_count !== null ? Number(step.per_count) : undefined,
    perCountMode: step?.per_count_mode === 'repeat' ? 'repeat' : step?.per_count_mode === 'step' ? 'step' : undefined,
    valueStep: step?.per_count_mode === 'step' && step?.value_step != null ? Number(step.value_step) : undefined,
    valueStepCap: step?.per_count_mode === 'step' && STEP_CAP_ATTRS.has(step?.value_step_cap) ? step.value_step_cap : undefined,
    attackTargetFilter: step?.attack_target_filter ? parseFilterObject(step.attack_target_filter) : undefined,
    refCount: step?.ref_count === 'colors' ? 'colors' : undefined,
    perRefZones: refZoneIn(step?.ref_zone),
    perRef: step?.ref || '',
    perRefStateCond: (() => {
      const s = step?.ref_state;
      if (!s || typeof s !== 'string') return undefined;
      const i = s.indexOf(':');
      return i >= 0 ? { base: s.substring(0, i), value: s.substring(i + 1) } : { base: s };
    })(),
    perRefFilter: parseConditionChainFilter(step?.ref_filter).pairs,
    perRefFilterChain: parseConditionChainFilter(step?.ref_filter).chain,
    // 既存レシピの selections/return_to から逆変換できた場合のみルールを復元（できなければ空のまま、
    // 元のJSONは素通しで保持される）
    rules: _restoredRules ? _restoredRules.rules : [],
    // 代替アクション復元
    altActions: Array.isArray(step?.alt_actions)
      ? step.alt_actions.map((a0: any) => {
          // 直前の効果から引き継いだ期間・発動条件（inherit_prev）は、この効果の設定としては読まない
          const a: any = a0 && a0.inherit_prev ? stripInheritedFields(a0) : a0;
          const condArr: ConditionPair[] = collapseRefExistsAttributeFilters((() => {
            const raw: ConditionPair[] = [];
            if (a?.condition) raw.push(stringToPair(String(a.condition)));
            if (a?.when) raw.push(stringToPair(String(a.when)));
            if (Array.isArray(a?.extra_conditions)) {
              a.extra_conditions.forEach((s: string) => raw.push(stringToPair(String(s))));
            }
            return raw;
          })());
          const gateArr: ConditionPair[] = [];
          if (a?.gate) gateArr.push(stringToPair(String(a.gate)));
          if (a?.gate_when) gateArr.push(stringToPair(String(a.gate_when)));
          if (Array.isArray(a?.gate_extra_conditions)) {
            a.gate_extra_conditions.forEach((s: string) => gateArr.push(stringToPair(String(s))));
          }
          const fromZ: string[] = (() => {
            const f = a?.from;
            if (!f) return [];
            if (Array.isArray(f)) return f.slice();
            const s = String(f);
            if (s.includes('_or_')) return s.split('_or_');
            return [s];
          })();
          // grant_keyword(_to): 複数キーワードのカンマ区切り復元・対象の絞り込み(designated)復元
          const _isAAGrantKeyword = a?.action === 'grant_keyword' || a?.action === 'grant_keyword_to';
          const _aaDesignatedGroups = _isAAGrantKeyword ? parseDesignatedGroupsField(a) : [];
          const _aaSingleGroup = _aaDesignatedGroups.length === 1 ? _aaDesignatedGroups[0] : undefined;
          const _aaCommonChain = _isAAGrantKeyword && _aaDesignatedGroups.length > 1 ? parseConditionChainStrings(a?.designated_common_chain) : undefined;
          const _aaCommonPairs = _isAAGrantKeyword && _aaDesignatedGroups.length > 1 && !_aaCommonChain && a?.designated_common
            ? parseDesignatedFields(a.designated_common)
            : undefined;
          return {
            action: a?.action || '',
            displayText: a?.display_text ? String(a.display_text) : undefined,
            displaySame: a?.display_same ? true : undefined,
            valueMode: parseValueMode(a),
            blindPick: a?.blind_pick === true ? true : undefined,
            orSelf: a?.or_self === true ? true : undefined,
            tokenCount: Number(a?.token_count) > 1 ? Number(a.token_count) : undefined,
            evolveInto: a?.evolve_into === 'self_card' ? 'self_card' as const : undefined,
            byCause: a?.by_cause ? String(a.by_cause) : undefined,
            byCauseSubject: a?.by_cause_subject ? String(a.by_cause_subject) : undefined,
            keyword: String(a?.keyword || '').includes(',') ? '' : (a?.keyword || ''),
            keywordEntries: String(a?.keyword || '').includes(',')
              ? splitKeywordEntries(a.keyword, a.value)
              : undefined,
            keywordCount: _aaSingleGroup ? _aaSingleGroup.count : undefined,
            keywordParamConditions: _aaSingleGroup && _aaSingleGroup.conditions.length > 0 ? _aaSingleGroup.conditions : undefined,
            keywordParamConditionsOp: _aaSingleGroup && _aaSingleGroup.conditions.length > 0 ? _aaSingleGroup.conditionsOp : undefined,
            keywordDesignatedGroups: (_aaDesignatedGroups.length > 1 || (_aaDesignatedGroups.length === 1 && !!_aaDesignatedGroups[0].conditionChain)) ? _aaDesignatedGroups : undefined /* 1組でもOR選択肢(conditionChain)があればグループとして保持 */,
            keywordCommonConditions: _aaCommonPairs && _aaCommonPairs.conds.length > 0 ? _aaCommonPairs.conds : undefined,
            keywordCommonConditionsChain: _aaCommonChain,
            keywordCommonConditionsOp: _aaCommonPairs && _aaCommonPairs.conds.length > 0 ? _aaCommonPairs.op : undefined,
            grantedBlocks: (a?.granted_recipe && typeof a.granted_recipe === 'object') ? recipeToBlocks(a.granted_recipe) : undefined,
            grantedStep: (() => {
              const gr = a?.granted_recipe;
              if (!gr || typeof gr !== 'object') return undefined;
              const trig = Object.keys(gr)[0];
              const inner = trig && Array.isArray(gr[trig]) ? gr[trig][0] : undefined;
              if (!trig || !inner) return undefined;
              const gCondsRaw: ConditionPair[] = [];
              if (inner.condition) gCondsRaw.push(stringToPair(String(inner.condition)));
              if (inner.when) gCondsRaw.push(stringToPair(String(inner.when)));
              if (Array.isArray(inner.extra_conditions)) inner.extra_conditions.forEach((s: string) => gCondsRaw.push(stringToPair(String(s))));
              const gConds: ConditionPair[] = collapseRefExistsAttributeFilters(gCondsRaw);
              return {
                trigger: trig,
                action: inner.action || '',
                value: inner.value,
                target: inner.target || '',
                duration: inner.duration || '',
                options: Array.isArray(inner.options) ? inner.options.slice() : [],
                conditions: gConds,
                conditionsChain: parseConditionChainStrings(inner.condition_chain),
              };
            })(),
            value: a?.value,
            target: a?.target || '',
            extraTargets: parseExtraTargetsArray(a?.targets),
            gateConditions: gateArr,
            conditions: condArr,
            conditionsOp: a?.condition_op === 'or' ? 'or' as const : 'and' as const,
            conditionsChain: parseConditionChainStrings(a?.condition_chain),
            options: Array.isArray(a?.options) ? a.options.slice() : [],
            fromZones: fromZ,
            fromZonesOp: a?.from_op === 'and' ? 'and' as const : 'or' as const,
            fromZoneOwner: a?.from_owner === 'self' || a?.from_owner === 'opponent' ? a.from_owner : undefined,

            fromCard: a?.from_card === 'self_card' || a?.from_card === 'other' ? a.from_card : undefined,
            actionParams: pickActionParams(a, ALT_ONLY_PARAM_KEYS),
            rules: rulesFromStep(a?.action, a)?.rules,
            deckPosition: a?.position === 'top' ? 'top' as const
              : a?.position === 'bottom' ? 'bottom' as const
              : a?.position === 'select' ? 'both' as const
              : undefined,
            securityPosition: a?.security_position === 'top' || a?.security_position === 'bottom' ? a.security_position : undefined,
            evoSourcePosition: a?.evo_source_position === 'top' || a?.evo_source_position === 'bottom' || a?.evo_source_position === 'select' ? a.evo_source_position : undefined,
            deckSourcePosition: a?.deck_source_position === 'top' || a?.deck_source_position === 'bottom' ? a.deck_source_position : undefined,
            evoSourceOwner: a?.evo_source_owner === 'self' || a?.evo_source_owner === 'other' ? a.evo_source_owner : undefined,
            evoSourceCardType: a?.evo_source_card_type === 'digimon' || a?.evo_source_card_type === 'tamer' ? a.evo_source_card_type : undefined,
            ...evoHolderFieldsOf(a),
            linkedOwner: a?.linked_owner === 'self' || a?.linked_owner === 'other' ? a.linked_owner : undefined,
            duration: a?.duration || '',
            perCount: a?.per_count != null ? Number(a.per_count) : undefined,
            perRef: a?.ref || '',
            perRefStateCond: (() => {
              const s = a?.ref_state;
              if (!s || typeof s !== 'string') return undefined;
              const i = s.indexOf(':');
              return i >= 0 ? { base: s.substring(0, i), value: s.substring(i + 1) } : { base: s };
            })(),
            perCountMode: a?.per_count_mode === 'repeat' ? 'repeat' as const : a?.per_count_mode === 'step' ? 'step' as const : undefined,
            valueStep: a?.per_count_mode === 'step' && a?.value_step != null ? Number(a.value_step) : undefined,
            valueStepCap: a?.per_count_mode === 'step' && STEP_CAP_ATTRS.has(a?.value_step_cap) ? a.value_step_cap : undefined,
            attackTargetFilter: a?.attack_target_filter ? parseFilterObject(a.attack_target_filter) : undefined,
            inheritPrev: a0 && a0.inherit_prev ? true : undefined,
            inheritOwnTarget: a0 && a0.inherit_prev === 'own_target' ? true : undefined,
            refCount: a?.ref_count === 'colors' ? 'colors' as const : undefined,
            perRefZones: refZoneIn(a?.ref_zone),
            perRefFilter: parseConditionChainFilter(a?.ref_filter).pairs,
            perRefFilterChain: parseConditionChainFilter(a?.ref_filter).chain,
            costFree: !!a?.cost_free,
            ignoreEvolveCondition: !!a?.ignore_evolve_condition || undefined,
            fixedCost: fixedCostIn(a?.fixed_cost),
            atTurnEnd: atTurnEndIn(a?.at_turn_end),
            requiresPrevCost: !!a?.requires_prev_cost || undefined,
            skipOnPlay: !!a?.skip_on_play,
            enterSuspended: !!a?.enter_suspended || undefined,
            reveal: !!a?.reveal || undefined,
            negateTargetTrigger: (NEGATE_TRIGGERS.includes(a?.target_trigger) ? a.target_trigger : undefined),
            negateDeny: !!a?.deny,
            negateTargetAsType: a?.target_as_type === 'digimon' || a?.target_as_type === 'option' ? a.target_as_type : undefined,
            destroyCause: isCauseCode(a?.cause) ? a.cause : undefined,
            destroyCauseSubject: a?.cause_subject || undefined,
            targetFilter: parseConditionChainFilter(a?.filter).pairs,
            targetFilterChain: parseConditionChainFilter(a?.filter).chain,
            fromFilter: parseConditionChainFilter(a?.from_filter).pairs,
            fromFilterOp: parseFilterObjectWithOp(a?.from_filter).op,
            fromFilterChain: parseConditionChainFilter(a?.from_filter).chain,
            fromExcludeSameNameZone: (a?.from_filter && (a.from_filter.exclude_same_name_zone === 'own_tamer'
              || a.from_filter.exclude_same_name_zone === 'own_digimon' || a.from_filter.exclude_same_name_zone === 'own_any'))
              ? a.from_filter.exclude_same_name_zone : undefined,
            costs: parseCostArray(a?.cost),
            // 取得元の枚数（以前は読込で消えていた）
            fromCount: a?.action !== 'grant_keyword' && a?.action !== 'grant_keyword_to' && a?.count !== undefined ? a.count : undefined,
            fromCountQuant: a?.action !== 'grant_keyword' && a?.action !== 'grant_keyword_to' && a?.count_quant === 'le' ? 'le' as const : undefined,
            optional: !!a?.optional,
            optionalBy: a?.optional_by === 'opponent' ? 'opponent' as const : undefined,
            bundle: !!a?.bundle || undefined,
          };
        })
      : [],
    altActionsOp: (step?.alt_actions_op === 'and' ? 'and' : 'or') as 'or' | 'and',
    // 付与効果復元: granted_recipe から先頭トリガー＋先頭ステップを GrantedStep に
    grantedBlocks: (step?.granted_recipe && typeof step.granted_recipe === 'object') ? recipeToBlocks(step.granted_recipe) : undefined,
    grantedStep: (() => {
      const gr = step?.granted_recipe;
      if (!gr || typeof gr !== 'object') return undefined;
      const triggers = Object.keys(gr);
      if (triggers.length === 0) return undefined;
      const trig = triggers[0];
      const arr = gr[trig];
      if (!Array.isArray(arr) || arr.length === 0) return undefined;
      const inner = arr[0];
      const condArrRaw: ConditionPair[] = [];
      if (inner?.condition) condArrRaw.push(stringToPair(String(inner.condition)));
      if (inner?.when) condArrRaw.push(stringToPair(String(inner.when)));
      if (Array.isArray(inner?.extra_conditions)) {
        inner.extra_conditions.forEach((s: string) => condArrRaw.push(stringToPair(String(s))));
      }
      const condArr: ConditionPair[] = collapseRefExistsAttributeFilters(condArrRaw);
      return {
        trigger: trig,
        action: inner?.action || '',
        value: inner?.value,
        target: inner?.target || '',
        duration: inner?.duration || '',
        conditions: condArr,
        conditionsChain: parseConditionChainStrings(inner?.condition_chain),
        options: Array.isArray(inner?.options) ? inner.options.slice() : [],
      };
    })(),
    // {or:[...]}（共通はレスト/アクティブのみ・同じ条件種別が複数の選択肢にまたがらない）なら、
    // エディタでは各条件に orGroup（何番目の選択肢か）を付けた通常の表示に戻す（条件の間で AND/OR を選ぶUI）。
    // それ以外の複雑なORはチェーンのまま
    ...(() => {
      const tf = parseConditionChainFilter(step?.filter);
      const quick = (base: string) => base === 'cond_self_rest' || base === 'cond_self_active';
      if (tf.chain && tf.chain.length > 1) {
        // 共通条件（or の外）は orGroup:-1（レスト/アクティブはクイック条件のまま）
        const seen = new Map<string, number>();
        tf.pairs.filter((p) => !quick(p.base)).forEach((p) => seen.set(p.base, -1));
        const ok = tf.chain.every((e, gi) => e.conditions.every((c) => { const g = seen.get(c.base); if (g !== undefined && g !== gi) return false; seen.set(c.base, gi); return true; }));
        if (ok) return { targetFilter: [...tf.pairs.map((p) => (quick(p.base) ? p : { ...p, orGroup: -1 })), ...tf.chain.flatMap((e, gi) => e.conditions.map((c) => ({ ...c, orGroup: gi })))], targetFilterChain: undefined };
      }
      return { targetFilter: tf.pairs, targetFilterChain: tf.chain };
    })(),
    fromFilter: parseConditionChainFilter(step?.from_filter).pairs,
    fromFilterOp: parseFilterObjectWithOp(step?.from_filter).op,
    fromFilterChain: parseConditionChainFilter(step?.from_filter).chain,
    fromExcludeSameNameZone: (step?.from_filter && (step.from_filter.exclude_same_name_zone === 'own_tamer'
      || step.from_filter.exclude_same_name_zone === 'own_digimon' || step.from_filter.exclude_same_name_zone === 'own_any'))
      ? step.from_filter.exclude_same_name_zone : undefined,
    fromCount: _stepFromCount,
    fromCountQuant: _stepFromCountQuant,
    extras: Object.keys(extras).length > 0 ? JSON.stringify(extras) : '',
  };
}
