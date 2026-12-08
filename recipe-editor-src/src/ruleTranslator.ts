// メインアクション + ルール群 (MiniStep[]) → 既存形式 JSON への翻訳 (B方式)
//
// 編集UI はシンプルなミニ effect step 形式でルールを保持し、保存時にこの翻訳器が
// メインアクション毎の規則に従って既存 JSON 形状 (selections[] / return_to / options[] 等)
// に展開する。エンジンは無改修で既存通り動作。
//
// 翻訳ルールはメインアクションごとに 1 つの関数で表現。新しいメインアクションが
// rules 対応する場合はこの translate map に1関数追加するだけ。

import type { MiniStep, ConditionPair, RuleGroup, RuleActionKind } from './types';

// 条件 (cond_xxx:value) の配列を filter オブジェクトへ変換
// recipe-editor-src 側のフィルタ仕様: { color, type, lv_le, lv_ge, dp_le, dp_ge, feature_contains, name_contains }
// 数値の代わりに使える参照（recipe.ts の LV_REF_MARKERS / COST_REF_MARKERS / DP_REF_MARKERS と同じ値）
const LV_REF = new Set(['trigger_source_lv', 'self_lv', 'last_action_lv', 'cost_card_lv', 'own_hand_count', 'opp_hand_count', 'own_security_count', 'opp_security_count']);
const COST_REF = new Set(['self_evo_count', 'last_action_cost', 'cost_card_cost']);
const DP_REF = new Set(['self', 'own', 'opp', 'other', 'last_action', 'cost_card']);
function condsToFilter(conds?: ConditionPair[]): Record<string, any> {
  const f: Record<string, any> = {};
  if (!Array.isArray(conds)) return f;
  for (const c of conds) {
    if (!c || !c.base) continue;
    const base = c.base.startsWith('cond_') ? c.base : 'cond_' + c.base;
    const v = c.value;
    const num = (x: any) => { const n = parseInt(String(x ?? ''), 10); return isNaN(n) ? undefined : n; };
    switch (base) {
      case 'cond_color':            if (v) f.color = String(v); break;
      case 'cond_type':             if (v) f.type = String(v); break;
      // 完全一致は le + ge の両方を同時にセットして AND 評価。Lvの値は数値か参照マーカー（recipe.ts LV_REF_MARKERS）
      case 'cond_lv':               { const n = LV_REF.has(String(v)) ? v : num(v); if (n !== undefined) { f.lv_le = n; f.lv_ge = n; } break; }
      case 'cond_lv_le':            { const n = LV_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.lv_le = n; break; }
      case 'cond_lv_ge':            { const n = LV_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.lv_ge = n; break; }
      case 'cond_dp':               { const n = DP_REF.has(String(v)) ? v : num(v); if (n !== undefined) { f.dp_le = n; f.dp_ge = n; } break; }
      case 'cond_dp_le':            { const n = DP_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.dp_le = n; break; }
      case 'cond_dp_ge':            { const n = DP_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.dp_ge = n; break; }
      // 値は数値か参照マーカー（'self_evo_count'＝このカードの進化元の枚数。recipe.ts COST_REF_MARKERS）
      case 'cond_cost':             { const n = COST_REF.has(String(v)) ? v : num(v); if (n !== undefined) { f.cost_le = n; f.cost_ge = n; } break; }
      case 'cond_cost_le':          { const n = COST_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.cost_le = n; break; }
      case 'cond_cost_ge':          { const n = COST_REF.has(String(v)) ? v : num(v); if (n !== undefined) f.cost_ge = n; break; }
      case 'cond_feature_contains': if (v) f.feature_contains = String(v); break;
      case 'cond_name_contains':    if (v) f.name_contains = String(v); break;
      // 名前（完全一致）/除外・記述・色以外（FILTER_COND_CODESに入っているのに変換が無く、
      // 「『イクト』か特徴『セイバーズ』を持つカード」の名前条件が保存時に消えていた。ファルコモン BT26-065）
      case 'cond_name':             if (v) f.name = String(v); break;
      case 'cond_name_not':         if (v) f.name_not = String(v); break;
      case 'cond_name_not_contains': if (v) f.name_not_contains = String(v); break;
      case 'cond_description_contains': if (v) f.description_contains = String(v); break;
      case 'cond_color_not':        if (v) f.color_not = String(v); break;
      // 【ブロッカー】等のキーワードを持つカード（複数はOR。LM-014 エスピモン）
      case 'cond_has_keyword': {
        const kws = String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (kws.length === 1) f.keyword = kws[0]; else if (kws.length > 1) f.keyword = kws;
        break;
      }
      // カードの色の数（「1色の〜」）
      case 'cond_color_count':      { const n = num(v); if (n !== undefined) f.color_count = n; break; }
      case 'cond_color_count_ge':   { const n = num(v); if (n !== undefined) f.color_count_ge = n; break; }
      case 'cond_color_count_le':   { const n = num(v); if (n !== undefined) f.color_count_le = n; break; }
      // 完全一致（カンマ区切りで複数指定可・OR）。cardMatchesFilterのfilter.featureは配列時のみ
      // 複数OR判定になるため、カンマ区切り文字列のまま渡さずここで配列化する
      case 'cond_feature': {
        if (v) {
          const feats = String(v).split(',').map((s) => s.trim()).filter(Boolean);
          if (feats.length === 1) f.feature = feats[0];
          else if (feats.length > 1) f.feature = feats;
        }
        break;
      }
      // 知らない条件は無視（filter に出さない）
    }
    // 登場コスト/使用コストの指定
    if (c.costKind && /^cond_cost/.test(base)) f.cost_kind = c.costKind;
  }
  return f;
}

// 値を整数 or そのまま返す
function asNumberOrPass(v: any): any {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v;
  const n = parseInt(String(v), 10);
  if (!isNaN(n) && String(n) === String(v).trim()) return n;
  return v;
}

// === 条件分類 ===
// FILTER 系: selections[].filter に畳めるカード属性条件（色/Lv/DP/タイプ/特徴/名前等）
// CONTEXT 系: 直前選択カード参照や自身状態など、selections に畳めず post_actions で評価する条件
const FILTER_COND_CODES = new Set([
  'cond_color', 'cond_type', 'cond_feature', 'cond_feature_contains',
  'cond_lv', 'cond_lv_le', 'cond_lv_ge',
  'cond_dp', 'cond_dp_le', 'cond_dp_ge',
  'cond_cost', 'cond_cost_le', 'cond_cost_ge',
  'cond_name', 'cond_name_contains', 'cond_name_not', 'cond_name_not_contains', 'cond_description_contains', 'cond_color_not',
  'cond_has_keyword', 'cond_color_count', 'cond_color_count_ge', 'cond_color_count_le',
]);

// ConditionPair[] を「filter畳み可能 / 文脈条件」に分割
function splitConds(conds?: ConditionPair[]): { filterConds: ConditionPair[]; contextConds: ConditionPair[] } {
  const filterConds: ConditionPair[] = [];
  const contextConds: ConditionPair[] = [];
  (conds || []).forEach((c) => {
    if (!c || !c.base) return;
    if (FILTER_COND_CODES.has(c.base)) filterConds.push(c);
    else contextConds.push(c);
  });
  return { filterConds, contextConds };
}

// ConditionPair を "base:value@subject" 文字列へ
function pairToString(p: ConditionPair): string {
  let s = p.base;
  if (p.value !== undefined && p.value !== '') s += ':' + p.value;
  if (p.subject) s += '@' + p.subject;
  return s;
}

// === メインアクション毎の翻訳 ===
// 各翻訳器は (step, rule) を受け取り、step を直接 mutate する

// deck_open / deck_search 系: ルールは「オープンしたカードに対する処理」
//   action='add_to_hand' / 'bounce' → selections.push({...destination:'hand'})
//   action='discard'                → selections.push({...destination:'trash'})
//   action='add_to_evo_source'      → selections.push({...destination:'evo_source'})
//   action='place_on_security_top'  → selections.push({...destination:'security_top'})
//   action='return_deck'            → return_to を value から決定
//   action='use_main_effect'        → use_main_effect: true (option 系)
// ルールの条件チェーン（conditionChain が2つ以上）を、AND 区間ごとの条件の配列にする（OR で区切る）。チェーンが無ければ null
function ruleChainSegments(rule: MiniStep): ConditionPair[][] | null {
  const chain = Array.isArray(rule.conditionChain) ? rule.conditionChain : [];
  if (chain.length < 2) return null;
  const segs: ConditionPair[][] = [[]];
  chain.forEach((e, i) => {
    const conds = Array.isArray(e.conditions) ? e.conditions : [];
    if (i > 0 && e.op !== 'and' && segs[segs.length - 1].length > 0) segs.push(conds.slice());
    else segs[segs.length - 1] = [...segs[segs.length - 1], ...conds];
  });
  return segs.filter((s) => s.length > 0);
}
// ルールの条件をフィルタにする（チェーンがあれば OR の filter.or。区間が1つなら普通のフィルタ）
function ruleFilter(rule: MiniStep, filterConds: ConditionPair[]): { filter: Record<string, any>; orChain: boolean } {
  const segs = ruleChainSegments(rule);
  if (!segs) {
    const f = condsToFilter(filterConds);
    if (rule.type && !f.type) f.type = rule.type;
    return { filter: f, orChain: false };
  }
  // 共通条件（commonConditions）: どの区間にも AND で付ける（「全カード」等）
  const common = Array.isArray(rule.commonConditions) ? rule.commonConditions : [];
  const fs = segs.map((s) => {
    const f = condsToFilter(splitConds([...common, ...s]).filterConds);
    if (rule.type && !f.type) f.type = rule.type;
    return f;
  }).filter((f) => Object.keys(f).length > 0);
  if (fs.length === 0) return { filter: {}, orChain: false };
  if (fs.length === 1) return { filter: fs[0], orChain: false };
  return { filter: { or: fs }, orChain: true };
}
function ruleAllConds(rule: MiniStep): ConditionPair[] {
  return ruleChainSegments(rule)
    ? [...(Array.isArray(rule.commonConditions) ? rule.commonConditions : []), ...(rule.conditionChain || []).flatMap((e) => e.conditions || [])]
    : (rule.conditions || []);
}

function applyDeckOpenRule(step: any, rule: MiniStep): void {
  // 条件を「フィルタ系」「文脈系」に分割
  const { filterConds, contextConds } = splitConds(ruleAllConds(rule));

  // 文脈条件あり → このルールは post_actions として展開（選択完了後の条件付き追加処理）
  if (contextConds.length > 0) {
    const post: any = { action: rule.action };
    if (rule.target) post.target = rule.target;
    if (rule.value !== undefined && rule.value !== '') post.value = asNumberOrPass(rule.value);
    if (Array.isArray(rule.options) && rule.options.length > 0) post.options = rule.options.slice();
    // 条件は condition / when / extra_conditions 形式で直列化（メイン step と同じ）
    if (contextConds.length >= 1) post.condition = pairToString(contextConds[0]);
    if (contextConds.length >= 2) post.when = pairToString(contextConds[1]);
    if (contextConds.length >= 3) post.extra_conditions = contextConds.slice(2).map(pairToString);
    // フィルタ条件も拾えば filter に乗せる（post 側で対象を絞り込む用途）
    const pf = condsToFilter(filterConds);
    if (Object.keys(pf).length > 0) post.filter = pf;
    if (!Array.isArray(step.post_actions)) step.post_actions = [];
    step.post_actions.push(post);
    return;
  }

  // rule.type が指定されていれば filter.type にマージ（条件側との重複は条件側が勝つ）。条件チェーンなら filter.or
  const { filter, orChain } = ruleFilter(rule, filterConds);

  // === 「残ったカード」フラグが立っている場合: return_to の指定として解釈 ===
  // フィルタや count は無視し、rule.action と rule.value から戻し先を決定
  if (rule.isRemaining) {
    switch (rule.action) {
      case 'discard':
      case 'return_trash':
        step.return_to = 'trash'; return;
      // 「残ったカードは手札に加える」（ドルモン P-070）。以前はデッキ（deck_choice）として保存されていた。⚠ エンジン未対応
      case 'add_to_hand':
        step.return_to = 'hand'; return;
      case 'return_deck':
      default: {
        // 「デッキに戻す」ボタン（📍位置: 上/下/上か下）が指定されていればそちらを優先
        if (rule.deckPosition) {
          step.return_to = rule.deckPosition === 'top' ? 'deck_top'
            : rule.deckPosition === 'bottom' ? 'deck_bottom'
            : 'deck_top_or_bottom';
          return;
        }
        // value で variant 指定。空なら 'deck_choice' 既定
        const variant = String(rule.value ?? 'choice');
        step.return_to = (variant.startsWith('deck_') || variant === 'trash')
          ? variant
          : 'deck_' + variant;
        return;
      }
    }
  }

  // designatedGroups（1つのルール内に「条件+枚数」の組を複数持つモード。例:「特徴TBを
  // 持つカード1枚と、緑のカード1枚」）が指定されていれば、グループの数だけ選択肢を積む。
  // 共通条件(commonConditions)は各グループのフィルタ条件へAND合成する。
  // グループごとに action/deckPosition/options を個別指定していれば、そちらを優先する
  // （例:「1枚を手札に加え、1枚をセキュリティの上に置く」を1行の2グループで表現）
  if (Array.isArray(rule.designatedGroups) && rule.designatedGroups.length > 0) {
    const { filterConds: commonFilterConds } = splitConds(rule.commonConditions);
    const buildGroupFilter = (g: RuleGroup) => {
      // conditionChain（1条件ずつAND/ORを選ぶ統一UI）が設定されていればそちらを優先。
      // 標準的な「ANDがORより優先」＝OR区切りでAND区間をまとめる積和評価で filter.or を組む。
      // 例: [色紫](先頭) → [名前レイヴモン](and) → [特徴鳥](or)
      //   = (色紫 AND 名前レイヴモン) OR 特徴鳥
      if (Array.isArray(g.conditionChain) && g.conditionChain.length > 0) {
        const segments: ConditionPair[][] = [[]];
        g.conditionChain.forEach((entry) => {
          if (entry.op === 'or' && segments[segments.length - 1].length > 0) {
            segments.push(entry.conditions.slice());
          } else {
            segments[segments.length - 1] = [...segments[segments.length - 1], ...entry.conditions];
          }
        });
        const segFilters = segments
          .map((segConds) => {
            const f = condsToFilter([...commonFilterConds, ...segConds]);
            if (rule.type && !f.type) f.type = rule.type;
            return f;
          })
          .filter((f) => Object.keys(f).length > 0);
        if (segFilters.length === 0) return {};
        if (segFilters.length === 1) return segFilters[0];
        return { or: segFilters };
      }
      const { filterConds: gFilterConds } = splitConds(g.conditions);
      const gFilter = condsToFilter([...commonFilterConds, ...gFilterConds]);
      if (rule.type && !gFilter.type) gFilter.type = rule.type;
      return gFilter;
    };
    // 'or': 全グループの条件をORで束ね、1つの選択肢として扱う（「AかBのどちらかを満たす
    // カード合計N枚」）。アクション/置き先/枚数は先頭グループ（無指定ならルール本体）を共有する。
    if (rule.groupsOp === 'or') {
      const orFilters = rule.designatedGroups.map(buildGroupFilter).filter((f) => Object.keys(f).length > 0);
      const first = rule.designatedGroups[0];
      // 「グループごとに異なる」でグループの行き先が違う（「手札に加えるか、このデジモンの進化元の下に置く」P-167）:
      // 1つの選択肢には行き先が1つしか書けないので、グループごとに選択肢を積み、同じ group 番号＋group_op:'or'
      // （どれか1つのグループで合計N枚）の印を付ける。以前は先頭グループの行き先だけ保存され、2つ目以降が消えていた
      if (rule.groupsShareAction !== true && rule.designatedGroups.length > 1) {
        // 行き先を空にしたグループは先頭グループ（さらに空ならルール本体）と同じ（従来の OR の扱い）
        const eff = (g: RuleGroup): MiniStep => (g.action ? {
          ...rule,
          action: g.action,
          deckPosition: g.deckPosition ?? rule.deckPosition,
          placeTarget: g.placeTarget ?? rule.placeTarget,
          placeTargetConditions: g.placeTargetConditions ?? rule.placeTargetConditions, placeTargetFilterRaw: g.placeTargetFilterRaw ?? rule.placeTargetFilterRaw,
          options: g.options ?? rule.options,
        } : {
          ...rule,
          action: first?.action || rule.action,
          deckPosition: first?.deckPosition ?? rule.deckPosition,
          placeTarget: first?.placeTarget ?? rule.placeTarget,
          placeTargetConditions: first?.placeTargetConditions ?? rule.placeTargetConditions, placeTargetFilterRaw: first?.placeTargetFilterRaw ?? rule.placeTargetFilterRaw,
          options: first?.options ?? rule.options,
        });
        const sig = (r: MiniStep) => JSON.stringify([r.action, r.deckPosition, r.placeTarget, r.placeTargetConditions || null, r.placeTargetFilterRaw || null, r.options || []]);
        const effs = rule.designatedGroups.map(eff);
        if (effs.some((r) => sig(r) !== sig(effs[0]))) {
          const orCount = asNumberOrPass(first?.count) ?? asNumberOrPass(rule.value) ?? 1;
          const _gidOr = 1 + Math.max(0, ...((Array.isArray(step.selections) ? step.selections : []).map((x: any) => (typeof x?.group === 'number' ? x.group : 0))));
          rule.designatedGroups.forEach((g, gi) => {
            const _n0 = Array.isArray(step.selections) ? step.selections.length : 0;
            applyOneSelection(step, effs[gi], buildGroupFilter(g), orCount);
            if (Array.isArray(step.selections) && step.selections.length > _n0) {
              const sel = step.selections[step.selections.length - 1];
              sel.group = _gidOr;
              sel.group_op = 'or';
            }
          });
          return;
        }
      }
      // groupsShareAction===true（「共通」指定）ならグループ側のaction指定は無視しルール本体を使う
      const effectiveRule: MiniStep = rule.groupsShareAction === true
        ? { ...rule }
        : {
            ...rule,
            action: first?.action || rule.action,
            deckPosition: first?.deckPosition ?? rule.deckPosition,
            placeTarget: first?.placeTarget ?? rule.placeTarget,
            placeTargetConditions: first?.placeTargetConditions ?? rule.placeTargetConditions, placeTargetFilterRaw: first?.placeTargetFilterRaw ?? rule.placeTargetFilterRaw,
            options: first?.options ?? rule.options,
          };
      const combinedFilter = orFilters.length > 1 ? { or: orFilters } : (orFilters[0] || {});
      // 枚数は先頭グループのcount欄を共有（未指定ならルール本体のvalue、さらに未指定なら1）
      const count = asNumberOrPass(first?.count) ?? asNumberOrPass(rule.value) ?? 1;
      const _n0 = Array.isArray(step.selections) ? step.selections.length : 0;
      applyOneSelection(step, effectiveRule, combinedFilter, count);
      markGroupAction(step, _n0, rule);
      return;
    }
    // 'and'（既定・従来通り）: 各グループが別々にその枚数分の選択肢を積む（加算）。
    // 1つのルールから出た選択肢には同じ group 番号を付け、読込時に1つのルール（条件ごとに枚数を分ける）へ戻す
    // （以前は印が無く、開き直すとグループの数だけ別々のルールに分かれていた。アンゴラモン EX12-049）
    const _gid = rule.designatedGroups.length > 1
      ? 1 + Math.max(0, ...((Array.isArray(step.selections) ? step.selections : []).map((x: any) => (typeof x?.group === 'number' ? x.group : 0))))
      : 0;
    rule.designatedGroups.forEach((g) => {
      const gFilter = buildGroupFilter(g);
      const gCount = asNumberOrPass(g.count) ?? 1;
      // groupsShareAction===true（「共通」指定）ならグループ側のaction指定は無視しルール本体を使う
      const effectiveRule: MiniStep = rule.groupsShareAction === true
        ? { ...rule }
        : {
            ...rule,
            action: g.action || rule.action,
            deckPosition: g.deckPosition ?? rule.deckPosition,
            placeTarget: g.placeTarget ?? rule.placeTarget,
            placeTargetConditions: g.placeTargetConditions ?? rule.placeTargetConditions, placeTargetFilterRaw: g.placeTargetFilterRaw ?? rule.placeTargetFilterRaw,
            options: g.options ?? rule.options,
          };
      const _n0 = Array.isArray(step.selections) ? step.selections.length : 0;
      applyOneSelection(step, effectiveRule, gFilter, gCount);
      markGroupAction(step, _n0, rule);
      if (_gid > 0 && Array.isArray(step.selections) && step.selections.length > 0) step.selections[step.selections.length - 1].group = _gid;
    });
    return;
  }

  const count = asNumberOrPass(rule.value) ?? 1;
  const _n0 = Array.isArray(step.selections) ? step.selections.length : 0;
  applyOneSelection(step, rule, filter, count);
  // 条件チェーン（AかB）で保存したことを残す（読込でグループの OR ではなく条件の AND/OR に戻す）
  if (orChain && Array.isArray(step.selections) && step.selections.length > _n0) step.selections[step.selections.length - 1].or_chain = true;
}

// filter/count 1組分を、rule.action に応じて selections[]（または return_to）へ反映する。
// designatedGroups使用時はグループの数だけ呼ばれ、未使用時は1回だけ呼ばれる
function applyOneSelection(step: any, rule: MiniStep, filter: Record<string, any>, count: number | string): void {
  const pushSelection = (destination: string) => {
    if (!Array.isArray(step.selections)) step.selections = [];
    const sel: Record<string, any> = { count, destination };
    if (Object.keys(filter).length > 0) sel.filter = filter;
    // ルール内修飾子をこの選択に限定して適用（メインアクション直下の options とは別系統）
    if (Array.isArray(rule.options) && rule.options.length > 0) sel.options = rule.options.slice();
    // 任意（「〜を手札に加えられる」等。エンジンは !!sel.optional で判定）
    if (rule.optional) sel.optional = true;
    step.selections.push(sel);
  };
  // 「〇〇に置く」(PLACE_ZONE_MAP。コスト側「〇〇に置く」と同じ4択:
  // セキュリティ/テイマー/進化元/バトルエリア) 専用の選択肢を積む。
  // deck_open では常に「今めくったカード」が対象のため、コスト側のfromZones
  // （どこから持ってくるか）に相当する概念は無く、置き先(destination)と
  // 位置(position)・裏表(options)のみを反映する
  const pushPlaceSelection = (destination: string) => {
    if (!Array.isArray(step.selections)) step.selections = [];
    const sel: Record<string, any> = { count, destination };
    if (Object.keys(filter).length > 0) sel.filter = filter;
    if (rule.deckPosition) sel.position = rule.deckPosition;
    if (destination === 'evo_source' && rule.placeTarget) sel.place_target = rule.placeTarget;
    if ((destination === 'evo_source' && rule.placeTarget && rule.placeTarget !== 'self') || destination === 'tamer') {
      const ptf = (rule.placeTargetConditions && rule.placeTargetConditions.length > 0) ? condsToFilter(rule.placeTargetConditions) : (rule.placeTargetFilterRaw || {});
      if (Object.keys(ptf).length > 0) sel.place_target_filter = ptf;
    }
    if (Array.isArray(rule.options) && rule.options.length > 0) sel.options = rule.options.slice();
    if (rule.optional) sel.optional = true;
    step.selections.push(sel);
  };
  // 「登場/使用/進化」（actionKinds）: オープンしたカードを場に出す/使う選択肢。
  // 例: コピペモン「その中の特徴『セブンコード』を持つカード1枚を支払うコスト-3で登場/使用できる」
  // → {count:1, destination:'play', play_kinds:['summon','use'], cost_delta:-3, optional:true, filter}
  // ⚠ エンジン側の deck_open は destination:'play' 未対応（保存のみ）
  if (Array.isArray(rule.actionKinds) && rule.actionKinds.length > 0) {
    if (!Array.isArray(step.selections)) step.selections = [];
    const sel: Record<string, any> = { count, destination: 'play', play_kinds: rule.actionKinds.slice() };
    const delta = asNumberOrPass(rule.costDelta);
    if (rule.costFree) sel.cost_free = true;
    else if (delta !== undefined && delta !== 0) sel.cost_delta = delta;
    if (rule.optional) sel.optional = true;
    if (Object.keys(filter).length > 0) sel.filter = filter;
    if (Array.isArray(rule.options) && rule.options.length > 0) sel.options = rule.options.slice();
    step.selections.push(sel);
    return;
  }
  switch (rule.action) {
    case 'add_to_hand':
    case 'bounce':
      pushSelection('hand'); return;
    case 'discard':
      pushSelection('trash'); return;
    case 'add_to_evo_source':
      pushSelection('evo_source'); return;
    case 'place_on_security_top':
    case 'place_on_security_bottom': {
      // deckPosition指定（PLACE_ZONE_MAP「セキュリティ」ボタン経由）があればそちらを優先。
      // 無指定時は従来通りアクションコード自体（_top/_bottom）で決定（既存レシピ互換）
      const pos = rule.deckPosition || (rule.action === 'place_on_security_bottom' ? 'bottom' : 'top');
      pushPlaceSelection(pos === 'bottom' ? 'security_bottom' : 'security_top');
      return;
    }
    case 'place_under_tamer':
      pushPlaceSelection('tamer'); return;
    case 'place_under_digimon':
      pushPlaceSelection('evo_source'); return;
    case 'place_in_battle_area':
      pushPlaceSelection('battle_area'); return;
    case 'return_deck': {
      // 「デッキに戻す」ボタン（📍位置: 上/下/上か下）が指定されていればそちらを優先。
      // 無指定時は従来通りvalueでのvariant指定（記述入力）にフォールバック
      if (rule.deckPosition) {
        step.return_to = rule.deckPosition === 'top' ? 'deck_top'
          : rule.deckPosition === 'bottom' ? 'deck_bottom'
          : 'deck_top_or_bottom';
        return;
      }
      const variant = String(rule.value ?? 'choice');
      step.return_to = variant.startsWith('deck_') || variant === 'trash' ? variant : 'deck_' + variant;
      return;
    }
    case 'return_trash':
      step.return_to = 'trash'; return;
  }
  // 未知アクション: ad-hoc 形式でそのまま selections に投入（後段で人間が見て判断）
  if (!Array.isArray(step.selections)) step.selections = [];
  step.selections.push({ action: rule.action, count, ...(Object.keys(filter).length > 0 ? { filter } : {}) });
}

// 翻訳器マップ。ここに 1 関数追加するだけで他のメインアクションも rules 対応可能。
const TRANSLATORS: Record<string, (step: any, rule: MiniStep) => void> = {
  deck_open: applyDeckOpenRule,
  deck_search: applyDeckOpenRule, // 同型
  // 自分のセキュリティの確認（「自分のセキュリティを全て確認する。その中の〜1枚を手札に加えられる」）も
  // エンジンはデッキオープンと同じ selections で処理する（残りはセキュリティに戻してシャッフル）
  security_open: applyDeckOpenRule,
};

export function hasRuleTranslator(mainAction: string | undefined): boolean {
  return !!mainAction && !!TRANSLATORS[mainAction];
}

// 1つの step に対し、rules を翻訳して step フィールドへマージ
export function applyRulesToStep(mainAction: string, rules: MiniStep[] | undefined, step: any): void {
  if (!Array.isArray(rules) || rules.length === 0) return;
  // 「登場/使用/進化」（actionKinds）は、翻訳器のあるアクション（deck_open等）では
  // selections[] の {destination:'play', play_kinds,...} として出力する（applyOneSelection）。
  // 旧形式の rule_action_kinds（ルール配列と同じ並びの素通し）は、翻訳器の無いアクションでのみ残す
  const translator = TRANSLATORS[mainAction];
  if (!translator && rules.some((r) => Array.isArray(r.actionKinds) && r.actionKinds.length > 0)) {
    step.rule_action_kinds = rules.map((r) => (Array.isArray(r.actionKinds) && r.actionKinds.length > 0) ? r.actionKinds : null);
  }
  if (!translator) {
    // 翻訳器無しのメインアクション: rules を rules フィールドにそのまま残す（汎用処理）
    // 編集情報のみ保持し、エンジンは無視。後で対応するアクション用の翻訳を足したらここを通らなくなる。
    step.rules = rules.map((r) => {
      const out: any = { action: r.action };
      if (r.target) out.target = r.target;
      if (r.value !== undefined && r.value !== '') out.value = asNumberOrPass(r.value);
      if (Array.isArray(r.options) && r.options.length > 0) out.options = r.options.slice();
      if (r.isRemaining) out.is_remaining = true;
      const { filter: f } = ruleFilter(r, splitConds(ruleAllConds(r)).filterConds);
      if (Object.keys(f).length > 0) out.filter = f;
      return out;
    });
    return;
  }
  rules.forEach((rule) => translator(step, rule));
}

// === 逆変換: 既存JSON（selections[] / return_to）→ ルール群 (MiniStep[]) ===
// これが無いと、既存カードを開いたときにデッキオープン等のルールが画面に出ず、
// selections は素通し(extras)のまま保存時に上書きされるため、ルールを編集しても反映されなかった。
// 逆変換したルールを applyRulesToStep で再翻訳し、元のJSONと完全一致した場合だけ採用する
// （一致しない＝表現しきれない形のときは null を返し、呼び出し側は従来通り素通しのままにする）。
// 戻り値の keys は、採用時に素通しから取り除くべきJSONキー

export const RULE_OUTPUT_KEYS = ['selections', 'return_to', 'post_actions', 'rule_action_kinds'];

// condsToFilter の逆変換。表現できないキーがあれば null
function filterToConds(f: any): ConditionPair[] | null {
  if (!f || typeof f !== 'object') return [];
  const out: ConditionPair[] = [];
  const used = new Set<string>();
  const take = (k: string) => { used.add(k); return f[k]; };
  if (f.color !== undefined) out.push({ base: 'cond_color', value: String(take('color')) });
  if (f.type !== undefined) out.push({ base: 'cond_type', value: String(take('type')) });
  const pairRange = (key: string, eqCode: string, leCode: string, geCode: string) => {
    const le = f[key + '_le'], ge = f[key + '_ge'];
    if (le !== undefined) used.add(key + '_le');
    if (ge !== undefined) used.add(key + '_ge');
    if (le !== undefined && ge !== undefined && le === ge) out.push({ base: eqCode, value: String(le) });
    else {
      if (le !== undefined) out.push({ base: leCode, value: String(le) });
      if (ge !== undefined) out.push({ base: geCode, value: String(ge) });
    }
  };
  pairRange('lv', 'cond_lv', 'cond_lv_le', 'cond_lv_ge');
  pairRange('dp', 'cond_dp', 'cond_dp_le', 'cond_dp_ge');
  pairRange('cost', 'cond_cost', 'cond_cost_le', 'cond_cost_ge');
  if (f.feature_contains !== undefined) out.push({ base: 'cond_feature_contains', value: String(take('feature_contains')) });
  if (f.feature !== undefined) {
    const v = take('feature');
    out.push({ base: 'cond_feature', value: Array.isArray(v) ? v.join(',') : String(v) });
  }
  if (f.name_contains !== undefined) out.push({ base: 'cond_name_contains', value: String(take('name_contains')) });
  if (f.name !== undefined) out.push({ base: 'cond_name', value: String(take('name')) });
  if (f.name_not !== undefined) out.push({ base: 'cond_name_not', value: String(take('name_not')) });
  if (f.name_not_contains !== undefined) out.push({ base: 'cond_name_not_contains', value: String(take('name_not_contains')) });
  if (f.description_contains !== undefined) out.push({ base: 'cond_description_contains', value: String(take('description_contains')) });
  if (f.color_not !== undefined) out.push({ base: 'cond_color_not', value: String(take('color_not')) });
  if (f.keyword !== undefined) { const v = take('keyword'); out.push({ base: 'cond_has_keyword', value: Array.isArray(v) ? v.join(',') : String(v) }); }
  if (f.color_count !== undefined) out.push({ base: 'cond_color_count', value: String(take('color_count')) });
  if (f.color_count_ge !== undefined) out.push({ base: 'cond_color_count_ge', value: String(take('color_count_ge')) });
  if (f.color_count_le !== undefined) out.push({ base: 'cond_color_count_le', value: String(take('color_count_le')) });
  if (f.cost_kind === 'play' || f.cost_kind === 'use') {
    const ck = take('cost_kind');
    out.forEach((p) => { if (/^cond_cost/.test(p.base)) p.costKind = ck; });
  }
  if (Object.keys(f).some((k) => !used.has(k))) return null;
  return out;
}

function selectionToRule(sel: any, legacyKinds: RuleActionKind[] | null): MiniStep | null {
  if (!sel || typeof sel !== 'object') return null;
  const rule: MiniStep = { action: '' };
  if (sel.count !== undefined) rule.value = sel.count;
  if (Array.isArray(sel.options) && sel.options.length > 0) rule.options = sel.options.slice();
  if (sel.optional === true) rule.optional = true;
  // 条件チェーン（「AかB」をルール条件の AND/OR で書いたもの。or_chain の印）: 条件の並びに戻す
  if (sel.or_chain === true && sel.filter && Array.isArray(sel.filter.or) && Object.keys(sel.filter).length === 1) {
    const chain: { conditions: ConditionPair[]; op?: 'and' | 'or' }[] = [];
    // どの区間にも同じ値で入っている項目は共通条件に戻す（各区間に1つ以上の項目が残るときだけ）
    const subs: Record<string, any>[] = sel.filter.or.map((x: any) => (x && typeof x === 'object' ? x : {}));
    const commonKeys = Object.keys(subs[0] || {}).filter((k) => subs.every((x) => k in x && JSON.stringify(x[k]) === JSON.stringify(subs[0][k])));
    const useCommon = commonKeys.length > 0 && subs.every((x) => Object.keys(x).some((k) => !commonKeys.includes(k)));
    for (const sub of subs) {
      const rest: Record<string, any> = {};
      Object.keys(sub).forEach((k) => { if (!useCommon || !commonKeys.includes(k)) rest[k] = sub[k]; });
      const conds = filterToConds(rest);
      if (!conds) return null;
      chain.push(chain.length === 0 ? { conditions: conds } : { conditions: conds, op: 'or' });
    }
    if (useCommon) {
      const cf: Record<string, any> = {};
      commonKeys.forEach((k) => { cf[k] = subs[0][k]; });
      const cc = filterToConds(cf);
      if (!cc) return null;
      rule.commonConditions = cc;
    }
    rule.conditionChain = chain;
  // filter: filter.or のみ（他のキーと併用していない）なら「OR」グループとして復元
  } else if (sel.filter && Array.isArray(sel.filter.or)) {
    if (Object.keys(sel.filter).length !== 1) return null;
    const groups: RuleGroup[] = [];
    for (const sub of sel.filter.or) {
      const conds = filterToConds(sub);
      if (!conds) return null;
      groups.push({ conditions: conds });
    }
    rule.designatedGroups = groups;
    rule.groupsOp = 'or';
    rule.groupsShareAction = sel.group_action === true ? false : true;
    if (sel.count !== undefined && groups.length > 0) groups[0].count = sel.count;
  } else if (sel.filter) {
    const conds = filterToConds(sel.filter);
    if (!conds) return null;
    if (conds.length > 0) rule.conditions = conds;
  }
  switch (sel.destination) {
    case 'hand': rule.action = 'add_to_hand'; break;
    case 'trash': rule.action = 'discard'; break;
    case 'evo_source': rule.action = sel.position !== undefined ? 'place_under_digimon' : 'add_to_evo_source'; break;
    case 'security_top': rule.action = 'place_on_security_top'; break;
    case 'security_bottom': rule.action = 'place_on_security_bottom'; break;
    case 'tamer': rule.action = 'place_under_tamer'; break;
    case 'battle_area': rule.action = 'place_in_battle_area'; break;
    case 'play':
      if (!Array.isArray(sel.play_kinds) || sel.play_kinds.length === 0) return null;
      rule.actionKinds = sel.play_kinds.slice();
      if (sel.cost_free) rule.costFree = true;
      if (sel.cost_delta !== undefined) rule.costDelta = sel.cost_delta;
      break;
    case undefined:
      // ルールの「登場/使用/進化」が旧形式（actionKindsを rule_action_kinds に保存するだけで、
      // 選択肢自体は action:'' の暫定形）で保存されていたもの
      if (legacyKinds && legacyKinds.length > 0) { rule.actionKinds = legacyKinds.slice(); break; }
      rule.action = String(sel.action || '');
      break;
    default: return null;
  }
  if (sel.position === 'top' || sel.position === 'bottom' || sel.position === 'both') rule.deckPosition = sel.position;
  if (typeof sel.place_target === 'string' && sel.place_target) rule.placeTarget = sel.place_target;
  if (sel.place_target_filter && typeof sel.place_target_filter === 'object' && Object.keys(sel.place_target_filter).length > 0) {
    const pc = filterToConds(sel.place_target_filter);
    if (pc && pc.length > 0) rule.placeTargetConditions = pc; else rule.placeTargetFilterRaw = { ...sel.place_target_filter };
  }
  // OR グループで「グループごとに異なる」: アクション・置き先は先頭グループ側に置く（表示はグループ側だけ）
  if (rule.groupsOp === 'or' && rule.groupsShareAction === false && rule.designatedGroups && rule.designatedGroups.length > 0) {
    const g0 = rule.designatedGroups[0];
    g0.action = rule.action;
    if (rule.deckPosition) g0.deckPosition = rule.deckPosition;
    if (rule.options) g0.options = rule.options;
    if (rule.placeTarget) g0.placeTarget = rule.placeTarget;
    if (rule.placeTargetConditions) g0.placeTargetConditions = rule.placeTargetConditions;
    if (rule.placeTargetFilterRaw) g0.placeTargetFilterRaw = rule.placeTargetFilterRaw;
  }
  return rule;
}

function returnToToRule(v: any): MiniStep | null {
  if (v === 'trash') return { action: 'discard', isRemaining: true };
  if (v === 'deck_top') return { action: 'return_deck', isRemaining: true, deckPosition: 'top' };
  if (v === 'deck_bottom') return { action: 'return_deck', isRemaining: true, deckPosition: 'bottom' };
  if (v === 'deck_top_or_bottom') return { action: 'return_deck', isRemaining: true, deckPosition: 'both' };
  if (typeof v === 'string' && v.startsWith('deck_')) return { action: 'return_deck', isRemaining: true, value: v };
  return null;
}

// 「グループごとに異なる」（groupsShareAction:false）を選んだことを選択肢に残す（group_action:true。エディタの表示用・エンジンは見ない）。
// 印が無いと、開き直したときに「共通」へ戻っていた
function markGroupAction(step: any, before: number, rule: MiniStep) {
  if (rule.groupsShareAction !== false || !Array.isArray(step.selections) || step.selections.length <= before) return;
  step.selections[step.selections.length - 1].group_action = true;
}

export function rulesFromStep(mainAction: string | undefined, step: any): { rules: MiniStep[]; keys: string[] } | null {
  if (!mainAction || !TRANSLATORS[mainAction] || !step) return null;
  if (step.post_actions !== undefined) return null;
  const hasSel = Array.isArray(step.selections) && step.selections.length > 0;
  if (!hasSel && step.return_to === undefined) return null;
  const legacyKindsList: any[] = Array.isArray(step.rule_action_kinds) ? step.rule_action_kinds : [];
  const rules: MiniStep[] = [];
  const sels: any[] = hasSel ? step.selections : [];
  for (let i = 0; i < sels.length; i++) {
    // 同じ group 番号が続く選択肢は、1つのルールの「条件ごとに枚数を分ける」（designatedGroups）に戻す
    const gid = typeof sels[i]?.group === 'number' ? sels[i].group : undefined;
    if (gid !== undefined) {
      const parts: MiniStep[] = [];
      let partsGroupAction = false;
      let partsOr = false;
      let j = i;
      while (j < sels.length && sels[j]?.group === gid) {
        const { group, group_action, group_op, ...plain } = sels[j]; void group;
        if (group_action === true) partsGroupAction = true;
        if (group_op === 'or') partsOr = true;
        const r = selectionToRule(plain, Array.isArray(legacyKindsList[j]) ? legacyKindsList[j] : null);
        if (!r) return null;
        parts.push(r);
        j++;
      }
      const first = parts[0];
      const sameAction = !partsGroupAction && parts.every((x) => x.action === first.action && x.deckPosition === first.deckPosition && x.placeTarget === first.placeTarget && JSON.stringify([x.placeTargetConditions || null, x.placeTargetFilterRaw || null]) === JSON.stringify([first.placeTargetConditions || null, first.placeTargetFilterRaw || null]) && JSON.stringify(x.options || []) === JSON.stringify(first.options || []));
      const merged: MiniStep = {
        action: first.action,
        ...(first.deckPosition ? { deckPosition: first.deckPosition } : {}),
        ...(sameAction && first.placeTarget ? { placeTarget: first.placeTarget } : {}),
        ...(sameAction && first.placeTargetConditions ? { placeTargetConditions: first.placeTargetConditions } : {}), ...(sameAction && first.placeTargetFilterRaw ? { placeTargetFilterRaw: first.placeTargetFilterRaw } : {}),
        ...(first.options ? { options: first.options } : {}),
        ...(first.optional ? { optional: true } : {}),
        ...(first.actionKinds ? { actionKinds: first.actionKinds } : {}),
        ...(first.costFree ? { costFree: true } : {}),
        ...(first.costDelta !== undefined ? { costDelta: first.costDelta } : {}),
        designatedGroups: parts.map((x) => ({
          conditions: x.conditions || [],
          conditionsOp: 'and' as const,
          count: x.value,
          ...(sameAction ? {} : { action: x.action, deckPosition: x.deckPosition, options: x.options, ...(x.placeTarget ? { placeTarget: x.placeTarget } : {}), ...(x.placeTargetConditions ? { placeTargetConditions: x.placeTargetConditions } : {}), ...(x.placeTargetFilterRaw ? { placeTargetFilterRaw: x.placeTargetFilterRaw } : {}) }),
        })),
        ...(sameAction ? { groupsShareAction: true } : partsGroupAction ? { groupsShareAction: false } : {}),
        // group_op:'or'＝グループごとに行き先が違う OR（どれか1つのグループで合計N枚。枚数は先頭グループの欄）
        ...(partsOr ? { groupsOp: 'or' as const } : {}),
      };
      rules.push(merged);
      i = j - 1;
      continue;
    }
    const r = selectionToRule(sels[i], Array.isArray(legacyKindsList[i]) ? legacyKindsList[i] : null);
    if (!r) return null;
    rules.push(r);
  }
  if (step.return_to !== undefined) {
    const r = returnToToRule(step.return_to);
    if (!r) return null;
    rules.push(r);
  }
  // 再翻訳して元と一致するか検証（旧形式の「登場/使用/進化」は元々エンジンが動かせない
  // 暫定形のため、新しい出力形式への置き換えを許容して検証を省く）
  const isLegacyKinds = legacyKindsList.some((k) => Array.isArray(k) && k.length > 0);
  if (!isLegacyKinds) {
    const check: any = {};
    applyRulesToStep(mainAction, rules, check);
    // キー順は問わない・optional:false は省略と同義（エンジンは !!sel.optional で判定）として比較
    const canon = (v: any): any => {
      if (Array.isArray(v)) return v.map(canon);
      if (v && typeof v === 'object') {
        const out: any = {};
        Object.keys(v).sort().forEach((k) => { if (!(k === 'optional' && v[k] === false)) out[k] = canon(v[k]); });
        return out;
      }
      return v;
    };
    const norm = (o: any) => JSON.stringify(canon({ selections: o.selections, return_to: o.return_to, post_actions: o.post_actions }));
    if (norm(check) !== norm(step)) return null;
  }
  return { rules, keys: RULE_OUTPUT_KEYS.filter((k) => step[k] !== undefined) };
}
