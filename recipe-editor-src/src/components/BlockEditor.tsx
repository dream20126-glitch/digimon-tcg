import { useState, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import type { EffectBlock, ConditionPair, CostStep, MiniStep, DictEntry, AltAction, GrantedStep, KeywordEntry, DesignatedGroup, RuleGroup, RuleActionKind, ConditionChainEntry, FusionMaterialSlot, ExtraTarget, NegateTrigger } from '../types';
import {
  SECTIONS,
  DURATIONS,
  TARGETS,
  FROM_ZONES,
  REF_SUBJECTS,
} from '../dict';
import type { DictAPI } from '../useDict';
import { isActionImplemented, isKeywordImplemented, isConditionImplemented, isOptionImplemented } from '../implemented';
import { SearchSelect, type SelectOption } from './SearchSelect';
import { hasRuleTranslator } from '../ruleTranslator';
import { suggestCode, suggestVisualType, kindToSingular, type DictKind } from './DictManager';
import { actionTargetLabel } from '../actionTargetLabels';
import { KEYWORD_MODES, KEYWORD_COLOR_PARAM, keywordModeAllowsTarget, recipeToBlocks, COST_REF_MARKERS, LV_REF_MARKERS } from '../recipe';
import { blocksToRecipe, getKeywordEntries, getDesignatedGroups, COST_LIMIT_MOD_ACTIONS, REF_EXISTS_FILTER_MARKER, DP_REF_FILTER_MARKER, LV_REF_FILTER_MARKER, isZoneSourceEffect, zoneSourceHasTargetCardConds } from '../recipe';

interface Props {
  block: EffectBlock;
  index: number;
  dict: DictAPI;
  onChange: (b: EffectBlock) => void;
  onRemove: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  // true のとき、キーワード効果のレシピ作成専用トリガー（アクティブフェイズ開始時 等）も
  // よく使うトリガーに追加表示する（通常のカードレシピ編集画面では出さない）
  isKeywordMode?: boolean;
  // true のとき、このカードの「進化元テキスト」欄が空/なし（＝実際には進化元由来の効果を
  // 持たないカード）であることを示す。区分=進化元 が選ばれているのに true な場合、
  // 「効果テキスト（メイン）由来の効果を誤って進化元区分にしていないか」の注意書きを出す
  hasNoEvoText?: boolean;
  // true のとき、トリガーとアクションの欄だけを出す（発動領域・区分/タイプ/限定・デジバースト・コストを隠す）。
  // 「独自の効果を付与」の付与する効果の編集で使う
  compact?: boolean;
}

// 共通ヘルパ: code/label の配列 → SelectOption[]
function toOpts(arr: { code: string; label: string }[]): SelectOption[] {
  return arr.map((e) => ({ value: e.code, label: e.label }));
}

// ボタン式の単一選択グループ（区分・発動領域など、選択肢が少なく視覚的に選ばせたい項目用）
// === 対象数（target/costのtargetサフィックス）: モード(完全一致/～まで/～なるまで/全て/指定なし)
// + 数値の記述入力。以前は「1〜3体」等の固定コードをボタンでしか選べなかったが、
// 任意の数値を入力できるようにするため base + mode + 数値 に分解して扱う。
// ":until_N" は「（そのゾーンが）N枚になるまで対象を選ぶ」（例:「手札が4枚になるように破棄する」）
// を表す新設サフィックス。エンジンは手札の破棄だけ対応
// ":until_own_security" 等は「参照する枚数と同じになるまで」（12/28 ユーザー要望。BT19-094「自分のセキュリティ枚数と相手のデジモン体数が
// 同じになるように、相手のデジモンを消滅させる」＝ target:'opponent:until_own_security'）。⚠ エンジン未実装
const UNTIL_REF_L1 = [{ code: 'own', label: '自分' }, { code: 'opp', label: '相手' }];
const UNTIL_REF_L2 = [
  { code: 'security', label: 'セキュリティ' },
  { code: 'digimon', label: 'デジモン' },
  { code: 'tamer', label: 'テイマー' },
  { code: 'hand', label: '手札' },
  { code: 'trash', label: 'トラッシュ' },
];
const UNTIL_REF_RE = /^(own|opp)_(security|digimon|tamer|hand|trash)$/;
function untilRefLabel(ref: string): string {
  const m = UNTIL_REF_RE.exec(ref);
  if (!m) return ref;
  return (m[1] === 'own' ? '自分' : '相手') + 'の' + (UNTIL_REF_L2.find((o) => o.code === m[2])?.label || m[2]);
}
type TargetCountMode = '' | 'all' | 'exact' | 'up_to' | 'until';
const TARGET_COUNT_MODE_OPTIONS: { code: TargetCountMode; label: string }[] = [
  { code: '', label: '指定なし' },
  { code: 'all', label: '全て' },
  { code: 'exact', label: '完全一致' },
  { code: 'up_to', label: '～まで' },
  { code: 'until', label: '～なるまで' },
];
// ref: 「～なるまで」で数値の代わりに参照する枚数（own_security 等）
function parseTargetCountSuffix(suffix: string | undefined): { mode: TargetCountMode; num: string; ref?: string } {
  const s = suffix || '';
  if (!s) return { mode: '', num: '' };
  if (s === ':all') return { mode: 'all', num: '' };
  const upToM = s.match(/^:up_to_(\d+)$/);
  if (upToM) return { mode: 'up_to', num: upToM[1] };
  const untilM = s.match(/^:until_(\d+)$/);
  if (untilM) return { mode: 'until', num: untilM[1] };
  if (s.startsWith(':until_') && UNTIL_REF_RE.test(s.slice(7))) return { mode: 'until', num: '', ref: s.slice(7) };
  const exactM = s.match(/^:(\d+)$/);
  if (exactM) return { mode: 'exact', num: exactM[1] };
  return { mode: '', num: '' };
}
function buildTargetCountSuffix(mode: TargetCountMode, num: string): string {
  if (mode === '' || mode === 'all') return mode === 'all' ? ':all' : '';
  const n = num && /^\d+$/.test(num) ? num : '1';
  if (mode === 'exact') return ':' + n;
  if (mode === 'up_to') return ':up_to_' + n;
  return ':until_' + n;
}
function TargetCountField({ suffix, onChange, accentColor = '#b76e00' }: { suffix: string; onChange: (nextSuffix: string) => void; accentColor?: string }) {
  const { mode, num, ref } = parseTargetCountSuffix(suffix);
  const showNum = mode === 'exact' || mode === 'up_to' || (mode === 'until' && !ref);
  const [refL1, refL2] = ref ? ref.split('_') : ['', ''];
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
      <ButtonGroup
        options={TARGET_COUNT_MODE_OPTIONS}
        value={mode}
        onChange={(v) => onChange(buildTargetCountSuffix(v as TargetCountMode, num || '1'))}
        accentColor={accentColor}
      />
      {showNum && (
        <input
          type="number"
          min={1}
          value={num}
          onChange={(e) => onChange(buildTargetCountSuffix(mode, e.target.value))}
          style={{ width: 56, padding: '2px 4px', fontSize: 12, border: '1px solid #bbb', borderRadius: 4 }}
        />
      )}
      {mode === 'until' && !ref && (
        <span style={{ fontSize: 10, color: '#666' }}>枚（体）になるまで（手札の破棄のみ対応）</span>
      )}
      {mode === 'until' && (
        <div style={{ flexBasis: '100%', display: 'flex', flexDirection: 'column', gap: 4 }}>
          <ButtonGroup
            options={[{ code: 'num', label: '数値で指定' }, { code: 'ref', label: '〇〇の枚数（体数）と同じ' }]}
            value={ref ? 'ref' : 'num'}
            onChange={(v) => onChange(v === 'ref' ? ':until_' + (ref || 'own_security') : buildTargetCountSuffix('until', '1'))}
            accentColor={accentColor}
          />
          {ref && (
            <>
              <div style={{ fontSize: 10, color: '#555' }}>どの枚数（体数）と同じにするか</div>
              <ButtonGroup options={UNTIL_REF_L1} value={refL1} onChange={(v) => onChange(':until_' + (v || refL1) + '_' + refL2)} accentColor={accentColor} />
              <ButtonGroup options={UNTIL_REF_L2} value={refL2} onChange={(v) => onChange(':until_' + refL1 + '_' + (v || refL2))} accentColor={accentColor} />
              <div style={{ fontSize: 11, color: '#333' }}>対象の数が「{untilRefLabel(ref)}」の数と同じになるまで</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// 「見ないで」（相手の手札が7枚になるように見ないでデッキの下に戻す BT27-035）: 選ぶのは効果を発動した側で、中身を見ずに選ぶ。
// 相手（か両方）の手札が対象のときに出す。JSON は blind_pick:true（効果・コスト共通）
function blindPickApplies(target: string | undefined, fromZones: string[] | undefined, fromZoneOwner: 'self' | 'opponent' | undefined): boolean {
  const base = splitStackSuffix((target || '').split(':')[0]).base;
  const t = TARGET_SEL_CODE_TO_L1L2[base];
  if (t && t.l2 === 'hand' && (t.l1 === 'opp' || t.l1 === 'both')) return true;
  return (fromZones || []).includes('hand') && fromZoneOwner !== 'self';
}
function BlindPickField({ value, onChange, accentColor = '#b76e00' }: { value: boolean; onChange: (v: boolean) => void; accentColor?: string }) {
  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👁 選び方</div>
      <ButtonGroup
        options={[{ code: 'blind', label: '見ないで（効果を発動した側が選ぶ）' }]}
        value={value ? 'blind' : ''}
        onChange={() => onChange(!value)} // もう1回押すと解除
        accentColor={accentColor}
      />
    </div>
  );
}

// 進化元（重ねられているカード）の対象: 指定なし/自分/相手/他/このデジモン。対象の選び方と同じく、
// 自分/相手/他のときは「デジモン/テイマー」も選べる。保存は既存の項目の組合せ:
//   自分 = evoSourceOwner なし + fromZoneOwner:'self' / 相手 = 'other' + 'opponent' /
//   他（自分の他のデジモン）= 'other' + 'self' / このデジモン = 'self'。デジモン/テイマー = evoSourceCardType
type EvoOwnerPatch = { evoSourceOwner?: 'self' | 'other'; fromZoneOwner?: 'self' | 'opponent'; evoSourceCardType?: 'digimon' | 'tamer' };
function evoOwnerL1Of(owner: 'self' | 'other' | undefined, zoneOwner: 'self' | 'opponent' | undefined): string {
  if (owner === 'self') return 'self';
  if (owner === 'other') return zoneOwner === 'opponent' ? 'opp' : 'other';
  return zoneOwner === 'self' ? 'own' : zoneOwner === 'opponent' ? 'opp' : '';
}
// 「〇〇の下に置く」の📥置くカード: 場所の後に「どのカードか」を発動主体と同じ形で選ぶ（12/12 ユーザー要望・ST23-15）。
// - 1段目〔このカード〕〔自分〕〔相手〕（自分と相手は両方押せる＝どちらでも）、〔他〕は自分だけのとき（＝自分の他のカード）
//   このカード＝from_card:'self_card'（「バトルエリアのこのカード」等。先頭の〔このカード〕＝場所の指定なしとは別）／他＝from_card:'other'
//   自分/相手＝from_owner
// - 2段目〔デジモン〕〔テイマー〕〔オプション〕（このカードのときは出さない）。取得元カードの条件の cond_type に保存し、
//   取得元カードの条件の一覧にはタイプを出さない
// 進化元・重ねられているカード・リンクカードは「どちらの下か」の専用の欄があるので出さない
const PLACE_SRC_TYPE_ZONES = ['hand', 'trash', 'deck', 'security', 'battle_area'];
const PLACE_SRC_TYPES = ['デジモン', 'テイマー', 'オプション'];
export function placeSrcIsSelfCard(zones: string[], fromCard?: string): boolean {
  return fromCard === 'self_card' && zones.some((z) => PLACE_SRC_TYPE_ZONES.includes(z));
}
export function placeSrcHasPicker(zones: string[]): boolean {
  return zones.some((z) => PLACE_SRC_TYPE_ZONES.includes(z));
}
type PlaceSrcPatch = { fromCard?: 'self_card' | 'other'; fromZoneOwner?: 'self' | 'opponent'; fromFilter?: ConditionPair[]; fromFilterChain?: ConditionChainEntry[] };
function PlaceSourceCardPicker({ zones, fromCard, owner, fromFilter, accent, onChange }: {
  zones: string[];
  fromCard?: 'self_card' | 'other';
  owner?: 'self' | 'opponent';
  fromFilter?: ConditionPair[];
  accent: string;
  onChange: (patch: PlaceSrcPatch) => void;
}) {
  if (!placeSrcHasPicker(zones)) return null;
  const isSelf = fromCard === 'self_card';
  const ff = fromFilter || [];
  const typeCond = ff.find((p) => p.base === 'cond_type');
  const types = typeCond ? String(typeCond.value || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  const setTypes = (next: string[]) => {
    const rest = ff.filter((p) => p.base !== 'cond_type');
    onChange({ fromFilter: next.length > 0 ? [...rest, { base: 'cond_type', value: next.join(',') }] : rest });
  };
  // 自分/相手: 未指定（どちらでも）は両方押した表示
  const ownOn = !isSelf && owner !== 'opponent';
  const oppOn = !isSelf && owner !== 'self';
  const setOwners = (own: boolean, opp: boolean) => {
    if (!own && !opp) return;
    const nextOwner = own && opp ? undefined : own ? 'self' : 'opponent';
    onChange({ fromCard: fromCard === 'other' && nextOwner === 'self' ? 'other' : undefined, fromZoneOwner: nextOwner });
  };
  const btn = (active: boolean): React.CSSProperties => ({
    padding: '3px 9px', borderRadius: 5, cursor: 'pointer', fontSize: 11,
    border: active ? `2px solid ${accent}` : '1px solid #bbb',
    background: active ? accent : '#f5f5f5', color: active ? '#fff' : '#333', fontWeight: active ? 'bold' : 'normal',
  });
  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🃏 どのカードか（自分と相手を両方押す＝どちらでも）</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" style={btn(isSelf)}
          onClick={() => onChange({ fromCard: 'self_card', fromZoneOwner: undefined, fromFilter: [], fromFilterChain: undefined })}>このカード</button>
        <button type="button" style={btn(ownOn)} onClick={() => (isSelf ? setOwners(true, false) : setOwners(!ownOn, oppOn))}>自分</button>
        <button type="button" style={btn(oppOn)} onClick={() => (isSelf ? setOwners(false, true) : setOwners(ownOn, !oppOn))}>相手</button>
        {ownOn && !oppOn && (
          <button type="button" style={btn(fromCard === 'other')}
            onClick={() => onChange({ fromCard: fromCard === 'other' ? undefined : 'other', fromZoneOwner: 'self' })}>他</button>
        )}
      </div>
      {!isSelf && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4, paddingLeft: 12 }}>
          <button type="button" style={btn(types.length === 0)} onClick={() => setTypes([])}>指定なし</button>
          {PLACE_SRC_TYPES.map((t) => {
            const active = types.includes(t);
            return (
              <button key={t} type="button" style={btn(active)}
                onClick={() => setTypes(active ? types.filter((x) => x !== t) : [...types, t])}>{t}</button>
            );
          })}
          {types.filter((t) => !PLACE_SRC_TYPES.includes(t)).map((t) => (
            <button key={t} type="button" style={btn(true)} onClick={() => setTypes(types.filter((x) => x !== t))}>{t} ✕</button>
          ))}
        </div>
      )}
      {fromCard === 'other' && (
        <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ 〔他〕（このカード以外）はエンジン未対応です</div>
      )}
    </div>
  );
}
// 「進化元」を選んだときにまとめて出す紫の枠
const EVO_BOX_STYLE: React.CSSProperties = { marginTop: 6, padding: 6, border: '2px solid #8e24aa', borderRadius: 6, background: '#f8f0fb' };
const EVO_BOX_TITLE_STYLE: React.CSSProperties = { fontSize: 11, fontWeight: 'bold', color: '#6a1b9a', marginBottom: 4 };
// 〜の下に置くの「① どこに置くか」「② 何を置くか」の小枠
const UNDER_SUB_BOX_STYLE: React.CSSProperties = { marginTop: 6, padding: 6, border: '1px dashed #ba68c8', borderRadius: 5, background: '#fff' };
// holder: 「どのカードの進化元か」（evoHolderFilter）。進化元の対象が「このデジモン」以外のとき、アクションに関係なく出す
type EvoHolderPatch = { evoHolderFilter?: ConditionPair[]; evoHolderFilterChain?: ConditionChainEntry[] };
function EvoSourceOwnerPicker({ label, owner, zoneOwner, cardType, accent, onChange, holder, position }: {
  label: string; owner?: 'self' | 'other'; zoneOwner?: 'self' | 'opponent'; cardType?: 'digimon' | 'tamer'; accent: string; onChange: (p: EvoOwnerPatch) => void;
  holder?: { pairs?: ConditionPair[]; chain?: ConditionChainEntry[]; dict: any; onChange: (p: EvoHolderPatch) => void };
  // 進化元（重ねられているカード）の位置（上/下/選んで）。渡されたときは枠の中に出す
  position?: { label: string; value?: string; onChange: (v: 'top' | 'bottom' | 'select' | undefined) => void };
}) {
  const l1 = evoOwnerL1Of(owner, zoneOwner);
  const setL1 = (v: string) => {
    const keepType = v === 'own' || v === 'opp' || v === 'other' ? cardType : undefined;
    if (v === 'self') onChange({ evoSourceOwner: 'self', fromZoneOwner: undefined, evoSourceCardType: undefined });
    else if (v === 'own') onChange({ evoSourceOwner: undefined, fromZoneOwner: 'self', evoSourceCardType: keepType });
    else if (v === 'opp') onChange({ evoSourceOwner: 'other', fromZoneOwner: 'opponent', evoSourceCardType: keepType });
    else if (v === 'other') onChange({ evoSourceOwner: 'other', fromZoneOwner: 'self', evoSourceCardType: keepType });
    else onChange({ evoSourceOwner: undefined, fromZoneOwner: undefined, evoSourceCardType: undefined });
  };
  return (
    <div style={EVO_BOX_STYLE}>
      <div style={EVO_BOX_TITLE_STYLE}>🟪 {label.replace(/の対象$/, '')}</div>
      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{label.startsWith('進化元') ? 'どのカードの進化元か' : '誰の重ねられているカードか'}</div>
      <ButtonGroup
        options={[{ code: '', label: '指定なし' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'other', label: '他' }, { code: 'self', label: 'このデジモン' }]}
        value={l1}
        onChange={setL1}
        accentColor={accent}
      />
      {(l1 === 'own' || l1 === 'opp' || l1 === 'other') && (
        <div style={{ marginTop: 4, marginLeft: 12 }}>
          <ButtonGroup
            options={[{ code: '', label: 'どちらでも' }, { code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }]}
            value={cardType || ''}
            onChange={(v) => onChange({ evoSourceOwner: owner, fromZoneOwner: zoneOwner, evoSourceCardType: (v || undefined) as 'digimon' | 'tamer' | undefined })}
            accentColor={accent}
          />
        </div>
      )}
      {owner === 'other' && !zoneOwner && (
        <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>（旧設定: 自分/相手どちらでも「他のデジモン」）</div>
      )}
      {holder && l1 !== 'self' && (
        <div style={{ marginTop: 4, marginLeft: 12 }}>
          <ConditionChainField
            chain={holder.chain}
            legacyPairs={[]}
            onChainChange={(next) => holder.onChange({ evoHolderFilterChain: next })}
            dict={holder.dict}
            titleBase="どのカードの進化元か"
            theme="action"
            accentColor={accent}
            extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
            commonConditions={holder.pairs}
            onCommonConditionsChange={(next) => holder.onChange({ evoHolderFilter: next })}
          />
          <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>例:「自分の『ラグナモン』の進化元から」の“ラグナモン”はここに入れる（取り出すカードの条件は取得元カードの条件へ）</div>
        </div>
      )}
      {position && (
        <div style={{ marginTop: 4 }}>
          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 {position.label}</div>
          <ButtonGroup
            options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }]}
            value={position.value || ''}
            onChange={(v) => position.onChange((v || undefined) as 'top' | 'bottom' | 'select' | undefined)}
            accentColor={accent}
          />
        </div>
      )}
    </div>
  );
}

// 新しいアクション専用の項目（recipe.ts ACTION_PARAM_KEYS）。効果1・効果2以降どちらでも使う。
// 各項目は step のトップレベル（cost_kinds 等）にそのまま保存する。⚠ どれもエンジン未実装
type ActionParamDef = { key: string; label: string; multi?: boolean; options: { code: string; label: string }[]; hint?: string; showIf?: (p: Record<string, any>) => boolean };
// 効果の上限を修正: 対象を絞る上限があるアクション（「DP〜以下を消滅」等）は基準（DP/コスト/Lv）も選ぶ。
// それ以外（DP-/DP+/メモリー+ 等）は数値そのもの（量）を修正する
const CAP_TARGET_ACTIONS = new Set(['destroy', 'bounce', 'return_deck', 'rest', 'summon', 'evo_discard']);
const ACTION_PARAM_DEFS: Record<string, ActionParamDef[]> = {
  effect_cap_modify: [
    { key: 'cap_action', label: 'どのアクションの上限/数値か',
      options: [
        { code: 'destroy', label: '消滅' }, { code: 'bounce', label: '手札に戻す' }, { code: 'return_deck', label: 'デッキに戻す' },
        { code: 'rest', label: 'レスト' }, { code: 'summon', label: '登場' }, { code: 'evo_discard', label: '進化元破棄' },
        { code: 'dp_minus', label: 'DP-' }, { code: 'dp_plus', label: 'DP+' }, { code: 'memory_plus', label: 'メモリー+' },
        { code: 'draw', label: 'ドロー' }, { code: 'recover', label: 'リカバリー' }, { code: 'security_attack_plus', label: 'Sアタック+' },
      ],
      hint: '消滅・手札に戻す等は「DP〜以下を」等の上限、DP-・メモリー+等は数値そのもの（量）を増減する' },
    { key: 'cap_attr', label: '何の上限か', showIf: (p) => CAP_TARGET_ACTIONS.has(p.cap_action),
      options: [{ code: 'dp', label: 'DP' }, { code: 'cost', label: 'コスト' }, { code: 'lv', label: 'Lv' }] },
    { key: 'cap_scope', label: 'どの効果に掛かるか',
      options: [{ code: 'self', label: 'このデジモンの効果' }, { code: 'own', label: '自分の効果全て' }] },
  ],
  declare_category: [
    { key: 'categories', label: '宣言できるカテゴリー（空＝全て）', multi: true,
      options: [{ code: 'デジモン', label: 'デジモン' }, { code: 'テイマー', label: 'テイマー' }, { code: 'オプション', label: 'オプション' }, { code: 'デジタマ', label: 'デジタマ' }] },
  ],
  security_open: [
    { key: 'security_owner', label: '誰のセキュリティか', options: [{ code: '', label: '自分' }, { code: 'opp', label: '相手' }] },
    // どこからオープンするか（open_position。未指定＝上から / bottom / select / all）
    { key: 'open_position', label: 'どこから', options: [{ code: '', label: '上から' }, { code: 'bottom', label: '下から' }, { code: 'select', label: '選んで' }, { code: 'all', label: '全て' }],
      hint: '「選んで」は上から何枚目かを選んでオープンします（残りは元の位置へ戻る）。オンラインの相手のセキュリティを「選んで」は未確認' },
    { key: 'pick_to', label: '選んだ1枚の置き先',
      options: [{ code: '', label: '（ルール等で指定）' }, { code: 'opp_deck_top', label: '相手のデッキの上' }, { code: 'own_hand', label: '自分の手札' }, { code: 'trash', label: 'トラッシュ' }] },
    { key: 'rest_to', label: '残りのカード', options: [{ code: '', label: 'そのまま戻す' }, { code: 'shuffle_security', label: 'シャッフルしてセキュリティに戻す' }] },
  ],
  deck_open: [
    { key: 'deck_owner', label: '誰のデッキか', options: [{ code: '', label: '自分' }, { code: 'opp', label: '相手' }] },
  ],
};
// 「値」を数値の代わりに、直前の効果／コストで処理したカードのコスト・DP・Lvから決める（全アクション共通）。
// JSON: value_from:{ ref:'last_action'|'cost_card', attr:'cost'|'dp'|'lv', sign?:'minus' }
//   例: LM-006「戻したテイマーの登場コスト分、支払う登場コストをマイナス」= { ref:'cost_card', attr:'cost', sign:'minus' }
const VALUE_REF_SOURCES = [{ code: 'last_action', label: '直前の効果で処理したカード' }, { code: 'cost_card', label: 'コストで処理したカード' }];
const VALUE_REF_ATTRS = [{ code: 'cost', label: 'コスト' }, { code: 'dp', label: 'DP' }, { code: 'lv', label: 'Lv' }];
function ValueRefPanel({ params, onChange }: { params?: Record<string, any>; onChange: (next: Record<string, any> | undefined) => void }) {
  const cur = params || {};
  const vf = cur.value_from && typeof cur.value_from === 'object' ? cur.value_from : undefined;
  const setVf = (next: Record<string, any> | undefined) => {
    const p = { ...cur };
    if (next) p.value_from = next; else delete p.value_from;
    onChange(Object.keys(p).length > 0 ? p : undefined);
  };
  return (
    <div className="field" style={{ marginTop: 8, background: '#fff7ed', padding: 8, borderRadius: 4, border: '1px solid #fdba74' }}>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 'bold', color: '#9a3412', cursor: 'pointer' }}>
        <input type="checkbox" checked={!!vf} onChange={(e) => setVf(e.target.checked ? { ref: 'last_action', attr: 'cost' } : undefined)} style={{ margin: 0 }} />
        🔗 値を参照で決める（「戻したカードのコスト分」「破棄したカードのDP分」等）
      </label>
      {vf && (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <ButtonGroup options={VALUE_REF_SOURCES} value={vf.ref || ''} onChange={(v) => setVf({ ...vf, ref: v })} accentColor="#9a3412" />
          <ButtonGroup options={VALUE_REF_ATTRS} value={vf.attr || ''} onChange={(v) => setVf({ ...vf, attr: v })} accentColor="#9a3412" />
          <ButtonGroup
            options={[{ code: '', label: 'そのまま（＋）' }, { code: 'minus', label: 'マイナス（コスト軽減・DP-等）' }]}
            value={vf.sign || ''}
            onChange={(v) => { const n = { ...vf }; if (v) n.sign = v; else delete n.sign; setVf(n); }}
            accentColor="#9a3412"
          />
          <div style={{ fontSize: 10, color: '#666' }}>値の欄は使いません。</div>
        </div>
      )}
    </div>
  );
}
function ActionParamsPanel({ action, params, onChange }: { action: string; params?: Record<string, any>; onChange: (next: Record<string, any> | undefined) => void }) {
  if (!action || action.startsWith('cant_')) return null;
  const defs = ACTION_PARAM_DEFS[action];
  if (!defs) return <ValueRefPanel params={params} onChange={onChange} />;
  const cur = params || {};
  const set = (key: string, v: any) => {
    const next = { ...cur };
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) delete next[key]; else next[key] = v;
    // 表示されなくなった項目（例: 消滅→DP- に変えたときの「何の上限か」）は消す
    defs.forEach((d) => { if (d.showIf && !d.showIf(next)) delete next[d.key]; });
    onChange(Object.keys(next).length > 0 ? next : undefined);
  };
  return (
    <div className="field" style={{ marginTop: 8, background: '#f3e8ff', padding: 8, borderRadius: 4, border: '1px solid #d8b4fe' }}>
      {defs.filter((d) => !d.showIf || d.showIf(cur)).map((d) => (
        <div key={d.key} style={{ marginBottom: 6 }}>
          <div style={{ fontWeight: 'bold', color: '#6b21a8', marginBottom: 4, fontSize: 12 }}>{d.label}</div>
          {d.multi ? (
            <MultiButtonGroup
              options={d.options}
              values={Array.isArray(cur[d.key]) ? cur[d.key] : []}
              onToggle={(code, on) => {
                const arr: string[] = Array.isArray(cur[d.key]) ? cur[d.key] : [];
                set(d.key, on ? d.options.map((o) => o.code).filter((c) => c === code || arr.includes(c)) : arr.filter((c) => c !== code));
              }}
              accentColor="#6b21a8"
            />
          ) : (
            <ButtonGroup options={d.options} value={cur[d.key] || ''} onChange={(v) => set(d.key, v)} accentColor="#6b21a8" />
          )}
          {d.hint && <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>{d.hint}</div>}
        </div>
      ))}
      <ValueRefPanel params={params} onChange={onChange} />
    </div>
  );
}

// 登場・進化の場所（step.options）: 指定なし＝バトルエリアだけ / 'breed_only'＝育成エリア（「空いている自分の育成エリアに登場」
// 「育成エリアのデジモンを進化」）/ 'include_breed'＝エリア（バトルエリア・育成エリアのどちらも。「エリアに登場」LM-068）。
// アクションが登場・進化のときだけ出す（BREED_AREA_ACTIONS）
const BREED_AREA_ACTIONS = new Set(['summon', 'summon_appear', 'summon_use', 'evolve']);
function BreedAreaSelect({ options, onChange, isEvolve }: { options: string[]; onChange: (next: string[]) => void; isEvolve: boolean }) {
  // 「⚙ 登場のしかた／進化のしかた」の他のチェックと同じ形。2つは排他（両方外す＝バトルエリアだけ）
  const toggle = (v: string, on: boolean) => {
    const rest = options.filter((o) => o !== 'breed_only' && o !== 'include_breed');
    onChange(on ? [...rest, v] : rest);
  };
  const lbl = { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' } as const;
  return (
    <>
      <label style={lbl} title={isEvolve ? '育成エリアのデジモンだけを進化させる（【進化時】は育成エリアを指定していなければ発揮しない）' : '空いている育成エリアに登場（埋まっていれば発揮しない。【登場時】は発揮しない）'}>
        <input type="checkbox" checked={options.includes('breed_only')} onChange={(e) => toggle('breed_only', e.target.checked)} />
        {isEvolve ? '育成エリアのデジモンを' : '育成エリアに'}
      </label>
      <label style={lbl} title={isEvolve ? 'バトルエリアと育成エリアのデジモンから選んで進化させる' : '育成エリアが空いていれば、バトルエリアか育成エリアかを選んで登場'}>
        <input type="checkbox" checked={options.includes('include_breed')} onChange={(e) => toggle('include_breed', e.target.checked)} />
        {isEvolve ? 'エリア（育成・バトル）のデジモンを' : 'エリア（育成・バトル）に'}
      </label>
    </>
  );
}

function ButtonGroup({ options, value, onChange, accentColor }: { options: { code: string; label: string }[]; value: string; onChange: (v: string) => void; accentColor?: string }) {
  const accent = accentColor || '#d81b60';
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {options.map((o) => {
        const active = value === o.code;
        return (
          <button
            key={o.code || '(empty)'}
            type="button"
            onClick={() => onChange(o.code)}
            style={{
              padding: '3px 9px',
              borderRadius: 5,
              border: active ? `2px solid ${accent}` : '1px solid #bbb',
              background: active ? accent : '#f5f5f5',
              color: active ? '#fff' : '#333',
              fontWeight: active ? 'bold' : 'normal',
              cursor: 'pointer',
              fontSize: 11,
              boxShadow: active ? `0 0 6px ${accent}99` : 'none',
              transition: 'all 0.12s ease',
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ボタン式の複数選択グループ（色・タイプなど、複数トグルしてOR条件を作る項目用）
// 原因の選択（バトルで / 効果で ＋「以外」）。「以外」はバトル/効果を選んだときだけ表示する
//   効果で → effect、効果+以外 → not_effect（効果以外で）、バトル+以外 → not_battle（バトル以外で）
// allowEmpty: 全部外して「原因を問わない」にできる（トリガーごとの原因欄）
//   バトル＋効果の両方 → battle_effect、両方＋以外 → not_battle_effect（「自分の効果とバトル以外で」【パーティション】。主体は効果のほうに掛かる）
type CauseCodeT = 'battle' | 'effect' | 'not_battle' | 'not_effect' | 'battle_effect' | 'not_battle_effect';
function CauseToggle({ value, onChange, allowEmpty, accentColor }: { value?: string; onChange: (v: CauseCodeT | '') => void; allowEmpty?: boolean; accentColor?: string }) {
  const v = value || '';
  const not = v.startsWith('not_');
  const base = v.replace(/^not_/, '');
  const bases = base === 'battle_effect' ? ['battle', 'effect'] : (base ? [base] : []);
  const opts = [{ code: 'battle', label: 'バトルで' }, { code: 'effect', label: '効果で' }, ...(base ? [{ code: 'not', label: '以外' }] : [])];
  const values = [...bases, ...(not ? ['not'] : [])];
  return (
    <MultiButtonGroup
      options={opts}
      values={values}
      onToggle={(code, on) => {
        let nb = bases.slice(), nn = not;
        if (code === 'not') nn = on;
        else nb = on ? Array.from(new Set(nb.concat([code]))) : nb.filter((x) => x !== code);
        const b = nb.length === 2 ? 'battle_effect' : (nb[0] || '');
        if (!b) { if (allowEmpty) onChange(''); return; }
        onChange(((nn ? 'not_' : '') + b) as CauseCodeT);
      }}
      accentColor={accentColor}
    />
  );
}
function MultiButtonGroup({ options, values, onToggle, accentColor }: { options: { code: string; label: string }[]; values: string[]; onToggle: (code: string, on: boolean) => void; accentColor?: string }) {
  const accent = accentColor || '#d81b60';
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {options.map((o) => {
        const active = values.includes(o.code);
        return (
          <button
            key={o.code || '(empty)'}
            type="button"
            onClick={() => onToggle(o.code, !active)}
            style={{
              padding: '3px 9px',
              borderRadius: 5,
              border: active ? `2px solid ${accent}` : '1px solid #bbb',
              background: active ? accent : '#f5f5f5',
              color: active ? '#fff' : '#333',
              fontWeight: active ? 'bold' : 'normal',
              cursor: 'pointer',
              fontSize: 11,
              boxShadow: active ? `0 0 6px ${accent}99` : 'none',
              transition: 'all 0.12s ease',
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// 自由記述の複数タグ入力（特徴など、固定選択肢が無い項目のOR複数指定用）
export function MultiTextTags({ values, onChange, placeholder, accentColor, valueLabel }: { values: string[]; onChange: (v: string[]) => void; placeholder?: string; accentColor?: string; valueLabel?: (v: string) => string }) {
  const [draft, setDraft] = useState('');
  const accent = accentColor || '#d81b60';
  const add = () => {
    const v = draft.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setDraft('');
  };
  const remove = (v: string) => onChange(values.filter((x) => x !== v));
  return (
    <div>
      {values.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
          {values.map((v) => (
            <span key={v} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', borderRadius: 5, border: `2px solid ${accent}`, background: accent, color: '#fff', fontSize: 11, fontWeight: 'bold' }}>
              {valueLabel ? valueLabel(v) : v}
              <button type="button" onClick={() => remove(v)} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', fontSize: 12, lineHeight: 1, padding: 0 }}>×</button>
            </span>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
          // 入力欄から離れたときも確定する（Enter／「+ 追加」を押さずに保存すると、値の無い条件として保存時に消えていた。ST26-02）
          onBlur={() => { if (draft.trim()) add(); }}
          placeholder={placeholder || '例: サイボーグ型'}
          style={{ flex: 1, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
        />
        <button type="button" onClick={add} style={{ padding: '3px 10px', borderRadius: 5, border: `1px solid ${accent}`, background: '#fff', color: accent, cursor: 'pointer', fontSize: 11, fontWeight: 'bold' }}>+ 追加</button>
      </div>
    </div>
  );
}

// 「特徴」条件専用: 含む/完全一致の2モードのタグを1行にまとめて表示・追加できるタグ入力
// （MultiTextTagsと違い、タグ1つ1つが自分の所属モード(mode)を持つため、追加時にモードを
// 選んでから追加する。含む=cond_feature_contains・完全一致=cond_featureの別々の
// ConditionPairへ振り分けるのは呼び出し側(onAdd/onRemove)の責務）
// withDesc: 3つ目のモード〔記述〕（「〜」の記述がある＝cond_description_contains）も選べる（参照の属性「名称」）
type TagMode = 'contains' | 'exact' | 'desc';
function FeatureTagsCombined({
  combined, onAdd, onRemove, accentColor, placeholder, withDesc = false,
}: {
  combined: { v: string; mode: TagMode }[];
  onAdd: (v: string, mode: TagMode) => void;
  onRemove: (v: string, mode: TagMode) => void;
  accentColor?: string;
  placeholder?: string;
  withDesc?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<TagMode>('contains');
  const accent = accentColor || '#d81b60';
  const add = () => {
    const v = draft.trim();
    if (v) onAdd(v, mode);
    setDraft('');
  };
  return (
    <div>
      {combined.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
          {combined.map(({ v, mode: m }) => (
            <span key={m + ':' + v} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px', borderRadius: 5, border: `2px solid ${accent}`, background: accent, color: '#fff', fontSize: 11, fontWeight: 'bold' }}>
              {m === 'contains' ? `${v}（含む）` : m === 'desc' ? `「${v}」の記述` : v}
              <button type="button" onClick={() => onRemove(v, m)} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', fontSize: 12, lineHeight: 1, padding: 0 }}>×</button>
            </span>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <ButtonGroup
          options={[{ code: 'contains', label: '含む' }, { code: 'exact', label: '完全一致' }, ...(withDesc ? [{ code: 'desc', label: '記述' }] : [])]}
          value={mode}
          onChange={(v) => setMode((v || 'contains') as TagMode)}
          accentColor={accent}
        />
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
          // 入力欄から離れたときも確定する（未確定のまま保存すると消えていた）
          onBlur={() => { if (draft.trim()) add(); }}
          placeholder={placeholder || "例: サイボーグ型"}
          style={{ flex: 1, minWidth: 120, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
        />
        <button type="button" onClick={add} style={{ padding: '3px 10px', borderRadius: 5, border: `1px solid ${accent}`, background: '#fff', color: accent, cursor: 'pointer', fontSize: 11, fontWeight: 'bold' }}>+ 追加</button>
      </div>
    </div>
  );
}

// 参照(バトルエリア/以上)行専用の「属性で絞り込む」パネル。チェックボックスで開閉し、
// 開いたら色/Lv/コスト/特徴のボタンが並び、押した分だけ詳細設定が展開する
// （よく使う条件のカテゴリボタンと同じ操作感）。ローカルstate(開閉・どのボタンを
// 表示中か)を持つため、独立したコンポーネントとして切り出している
function RefExistsAttributeFilterPanel({
  conditions, onChange, marker = REF_EXISTS_FILTER_MARKER, title, warnConflict = true, forEvo = false, forZone = false, withNameDesc = false,
}: {
  // 参照「手札/トラッシュ」の枚数の行に付けるとき（「トラッシュに名称に『デビモン』を含むデジモンカードが7枚以上」）。タイプも出す
  forZone?: boolean;
  // 参照「進化元」の行に付けるとき（「このデジモンの進化元に『ガルルモン』があるとき」）。進化元枚数の属性は出さない
  forEvo?: boolean;
  // 名称・記述も出す（Lv参照の「『シードラモン』の記述がある自分のデジモン」。LV_REF_FILTER_MARKER 用）
  withNameDesc?: boolean;
  conditions: ConditionPair[]; onChange: (next: ConditionPair[]) => void;
  // 呼び出し元ごとに別々のマーカー文字列を使うことで、同じ発動条件欄に複数の
  // 「参照行専用フィルタ」（例: バトルエリア参照用・DP参照用）が混在しても互いに
  // 干渉しないようにする
  marker?: string;
  title?: string;
  // バトルエリア参照(cond_exists)用の既定trueは「同じ発動条件欄内の他の条件が
  // 無視される」仕様に対応した警告。DP参照用はtargetFilter側でdp_ref_filterという
  // 独立した入れ子に分離するため、他の条件に影響しない＝falseで警告を出さない
  warnConflict?: boolean;
}) {
  // 「育成エリア含む」（cond_include_breed）は属性ではなく範囲の印なので、属性の開閉・全消しとは別に扱う
  const breedOn = conditions.some((cc) => cc.subject === marker && cc.base === 'cond_include_breed');
  const attrs = conditions.filter((cc) => cc.subject === marker && cc.base !== 'cond_include_breed');
  const hasAnyAttr = attrs.length > 0;
  const [open, setOpen] = useState(hasAnyAttr);
  const getAttr = (base: string) => attrs.find((a) => a.base === base);
  const setAttr = (base: string, value: string | undefined) => {
    const withoutThis = conditions.filter((cc) => !(cc.subject === marker && cc.base === base));
    onChange(value === undefined || value === '' ? withoutThis : [...withoutThis, { base, value, subject: marker }]);
  };
  const lvGe = getAttr('cond_lv_ge');
  const lvLe = getAttr('cond_lv_le');
  // 一致（cond_lv。複数はOR＝「Lv4かLv5」）
  const lvEq = getAttr('cond_lv');
  const lvMode = lvGe ? 'cond_lv_ge' : lvLe ? 'cond_lv_le' : lvEq ? 'cond_lv' : '';
  const costGe = getAttr('cond_cost_ge');
  const costLe = getAttr('cond_cost_le');
  const costEq = getAttr('cond_cost');
  const costMode = costGe ? 'cond_cost_ge' : costLe ? 'cond_cost_le' : costEq ? 'cond_cost' : '';
  // 属性どうしの結合（cond_attr_or があれば OR＝どれか1つに合えばよい）
  const attrOr = !!getAttr('cond_attr_or');
  const featureVal = getAttr('cond_feature');
  const feats = (featureVal?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
  // 色: 含む（cond_color）／以外（cond_color_not。「白以外の自分のデジモン」ルーチェモン：ラルバ EX14-065）
  const colorNotVal = getAttr('cond_color_not');
  const colorVal = getAttr('cond_color') || colorNotVal;
  const [colorNotMode, setColorNotMode] = useState(!!colorNotVal);
  const colorBase = (colorVal ? colorVal.base === 'cond_color_not' : colorNotMode) ? 'cond_color_not' : 'cond_color';
  const setColor = (base: string, value: string) => {
    const rest = conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_color' || cc.base === 'cond_color_not')));
    onChange(value ? [...rest, { base, value, subject: marker }] : rest);
  };
  // タイプ（手札/トラッシュの参照のみ。デジモン/テイマー/オプション/デジタマ。複数はOR）
  const typeVal = getAttr('cond_type');
  // 記述（「『シードラモン』の記述がある」。カンマ区切りはどれか）
  const descVal = getAttr('cond_description_contains');
  const descs = (descVal?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
  const types = (typeVal?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
  // 進化元の枚数（以上）。値は数値か 'self'＝このデジモンの進化元の枚数以上（LM-040「進化元枚数がこのデジモン以上の〜」）
  const evoVal = getAttr('cond_has_evo');
  // 名称の属性があるか（含む・完全一致のどちらか）
  const nameVal = getAttr('cond_name') || getAttr('cond_name_contains') || (marker === REF_EXISTS_FILTER_MARKER && !withNameDesc ? getAttr('cond_description_contains') : undefined);

  // 名称: 含む（cond_name_contains）と完全一致（cond_name）。両方持てる（P-160）
  const nameContainsVal = getAttr('cond_name_contains');
  const nameExactVal = getAttr('cond_name');
  const [activeSub, setActiveSub] = useState<Set<string>>(() => {
    const s = new Set<string>();
    if (colorVal) s.add('color');
    if (typeVal) s.add('type');
    if (evoVal) s.add('evo');
    if (nameVal) s.add('name');
    if (lvGe || lvLe || lvEq) s.add('lv');
    if (costGe || costLe || costEq) s.add('cost');
    if (featureVal) s.add('feature');
    if (descVal && !(marker === REF_EXISTS_FILTER_MARKER && !withNameDesc)) s.add('desc');
    return s;
  });
  const toggleSub = (key: string) => {
    if (activeSub.has(key)) {
      if (key === 'color') { setColor(colorBase, ''); setColorNotMode(false); }
      else if (key === 'type') setAttr('cond_type', undefined);
      else if (key === 'lv') onChange(conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_lv_ge' || cc.base === 'cond_lv_le' || cc.base === 'cond_lv'))));
      else if (key === 'cost') onChange(conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_cost_ge' || cc.base === 'cond_cost_le' || cc.base === 'cond_cost'))));
      else if (key === 'feature') setAttr('cond_feature', undefined);
      else if (key === 'desc') setAttr('cond_description_contains', undefined);
      else if (key === 'evo') setAttr('cond_has_evo', undefined);
      else if (key === 'name') onChange(conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_name' || cc.base === 'cond_name_contains' || cc.base === 'cond_name_each' || cc.base === 'cond_attr_or' || (marker === REF_EXISTS_FILTER_MARKER && !withNameDesc && cc.base === 'cond_description_contains')))));
      setActiveSub((prev) => { const next = new Set(prev); next.delete(key); return next; });
    } else {
      setActiveSub((prev) => new Set(prev).add(key));
    }
  };
  const subButtons: { key: string; label: string }[] = [
    ...(forZone ? [{ key: 'type', label: 'タイプ' }] : []),
    { key: 'color', label: '色' }, { key: 'lv', label: 'Lv' }, { key: 'cost', label: 'コスト' }, { key: 'feature', label: '特徴' },
    ...(marker === REF_EXISTS_FILTER_MARKER ? [{ key: 'name', label: '名称' }, ...(forEvo || forZone ? [] : [{ key: 'evo', label: '進化元枚数' }])] : []),
    ...(withNameDesc ? [{ key: 'name', label: '名称' }, { key: 'desc', label: '記述' }] : []),
  ];

  return (
    <div style={{ marginBottom: 4 }}>
      {/* 「エリアの〜」（バトルエリアに限らず育成エリアも含む）: バトルエリア・DP/Lv の参照行だけ。保存は兄弟の cond_include_breed（値なしの印） */}
      {marker === REF_EXISTS_FILTER_MARKER && !forEvo && !forZone && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#555', marginBottom: 2 }}>
          <input
            type="checkbox"
            checked={breedOn}
            onChange={(e) => {
              const rest = conditions.filter((cc) => !(cc.subject === marker && cc.base === 'cond_include_breed'));
              onChange(e.target.checked ? [...rest, { base: 'cond_include_breed', subject: marker }] : rest);
            }}
          />
          育成エリア含む（「エリアの〜」）
          {breedOn && <span style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未対応</span>}
        </label>
      )}
      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'bold', color: '#946200' }}>
        <input
          type="checkbox"
          checked={open}
          onChange={(e) => {
            setOpen(e.target.checked);
            if (!e.target.checked) {
              setActiveSub(new Set());
              onChange(conditions.filter((cc) => cc.subject !== marker || cc.base === 'cond_include_breed'));
            }
          }}
        />
        {title || (forZone
          ? '属性で絞り込む（このゾーンのうち、この条件に合うカードの枚数で判定）'
          : forEvo
          ? '属性で絞り込む（進化元のうち、この条件に合うカードの枚数で判定）'
          : '属性で絞り込む（この参照行専用・「1体以上（いる）」「0体（いない）」で使える）')}
      </label>
      {open && (
        <div style={{ marginTop: 4, padding: 6, background: '#fffaf0', border: '1px dashed #f0d9a8', borderRadius: 4 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
            {subButtons.map((b) => {
              const active = activeSub.has(b.key);
              return (
                <button
                  key={b.key}
                  type="button"
                  onClick={() => toggleSub(b.key)}
                  style={{
                    padding: '2px 8px', borderRadius: 5,
                    border: active ? '2px solid #946200' : '1px solid #bbb',
                    background: active ? '#946200' : '#f5f5f5',
                    color: active ? '#fff' : '#333',
                    fontWeight: active ? 'bold' : 'normal',
                    cursor: 'pointer', fontSize: 11,
                  }}
                >
                  {b.label}
                </button>
              );
            })}
          </div>
          {/* 属性を2つ以上選んだとき: 全部に合う（AND）か、どれか1つに合えばよい（OR。「名称に『〇〇』を含むか、特徴『〇〇』を持つ」）か */}
          {marker === REF_EXISTS_FILTER_MARKER && (activeSub.size >= 2 || (activeSub.has('name') && !!nameContainsVal && !!nameExactVal)) && (
            <div style={{ marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: '#666' }}>属性どうし:</span>
              {/* 小さいボタン: 押すたびに AND ⇔ OR を切り替える */}
              <button
                type="button"
                title={attrOr ? 'どれか1つに合えばよい（押すと AND）' : '全部に合う（押すと OR）'}
                onClick={() => {
                  const rest = conditions.filter((cc) => !(cc.subject === marker && cc.base === 'cond_attr_or'));
                  onChange(attrOr ? rest : [...rest, { base: 'cond_attr_or', subject: marker }]);
                }}
                style={{
                  padding: '0 8px', height: 18, borderRadius: 9, cursor: 'pointer', fontSize: 10, fontWeight: 'bold',
                  border: '1px solid ' + (attrOr ? '#e65100' : '#946200'),
                  background: attrOr ? '#fff3e0' : '#fffaf0',
                  color: attrOr ? '#e65100' : '#946200',
                }}
              >
                {attrOr ? 'OR' : 'AND'}
              </button>
              <span style={{ fontSize: 10, color: '#888' }}>{attrOr ? 'どれか1つに合えばよい' : '全部に合う'}</span>
            </div>
          )}
          {activeSub.has('color') && (
            <div style={{ marginBottom: 4, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: '#666' }}>色:</span>
              <ButtonGroup
                options={[{ code: 'cond_color', label: '含む' }, { code: 'cond_color_not', label: '以外' }]}
                value={colorBase}
                onChange={(v) => { setColorNotMode(v === 'cond_color_not'); if (colorVal) setColor(v, colorVal.value || ''); }}
                accentColor="#946200"
              />
              <MultiButtonGroup
                options={RULE_COLOR_OPTS.filter((o) => o.value).map((o) => ({ code: o.value, label: o.label }))}
                values={(colorVal?.value || '').split(',').filter(Boolean)}
                onToggle={(code, on) => {
                  const cur = (colorVal?.value || '').split(',').filter(Boolean);
                  const next = on ? [...cur, code] : cur.filter((x) => x !== code);
                  setColorNotMode(colorBase === 'cond_color_not');
                  setColor(colorBase, next.join(','));
                }}
                accentColor="#946200"
              />
            </div>
          )}
          {activeSub.has('lv') && (
            <div style={{ marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: '#666' }}>Lv:</span>
              <ButtonGroup
                options={[{ code: '', label: '指定なし' }, { code: 'cond_lv_ge', label: '以上' }, { code: 'cond_lv_le', label: '以下' }, ...(marker === REF_EXISTS_FILTER_MARKER ? [{ code: 'cond_lv', label: '一致' }] : [])]}
                value={lvMode}
                onChange={(v) => {
                  const rest = conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_lv_ge' || cc.base === 'cond_lv_le' || cc.base === 'cond_lv')));
                  onChange(v ? [...rest, { base: v, value: v === 'cond_lv' ? '' : '1', subject: marker }] : rest);
                }}
                accentColor="#946200"
              />
              {lvMode === 'cond_lv' && (
                <MultiTextTags
                  values={(lvEq?.value || '').split(',').map((x) => x.trim()).filter(Boolean)}
                  onChange={(next) => {
                    const rest = conditions.filter((cc) => !(cc.subject === marker && cc.base === 'cond_lv'));
                    onChange([...rest, { base: 'cond_lv', value: next.filter((x) => /^\d+$/.test(x)).join(','), subject: marker }]);
                  }}
                  placeholder="例: 4（複数入れると「Lv4かLv5」）"
                  accentColor="#946200"
                />
              )}
              {lvMode && lvMode !== 'cond_lv' && (
                <input
                  type="number" min={1}
                  value={(lvMode === 'cond_lv_ge' ? lvGe?.value : lvLe?.value) || ''}
                  onChange={(e) => setAttr(lvMode, e.target.value)}
                  style={{ width: 60, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                />
              )}
            </div>
          )}
          {activeSub.has('cost') && (
            <div style={{ marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: '#666' }}>コスト:</span>
              <ButtonGroup
                options={[{ code: '', label: '指定なし' }, { code: 'cond_cost_ge', label: '以上' }, { code: 'cond_cost_le', label: '以下' }, ...(marker === REF_EXISTS_FILTER_MARKER ? [{ code: 'cond_cost', label: '一致' }] : [])]}
                value={costMode}
                onChange={(v) => {
                  const rest = conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_cost_ge' || cc.base === 'cond_cost_le' || cc.base === 'cond_cost')));
                  onChange(v ? [...rest, { base: v, value: v === 'cond_cost' ? '' : '1', subject: marker }] : rest);
                }}
                accentColor="#946200"
              />
              {costMode === 'cond_cost' && (
                <MultiTextTags
                  values={(costEq?.value || '').split(',').map((x) => x.trim()).filter(Boolean)}
                  onChange={(next) => {
                    const rest = conditions.filter((cc) => !(cc.subject === marker && cc.base === 'cond_cost'));
                    onChange([...rest, { base: 'cond_cost', value: next.filter((x) => /^\d+$/.test(x)).join(','), subject: marker }]);
                  }}
                  placeholder="例: 3（複数入れると「コスト3か5」）"
                  accentColor="#946200"
                />
              )}
              {costMode && costMode !== 'cond_cost' && (
                <input
                  type="number" min={0}
                  value={(costMode === 'cond_cost_ge' ? costGe?.value : costLe?.value) || ''}
                  onChange={(e) => setAttr(costMode, e.target.value)}
                  style={{ width: 60, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                />
              )}
              {costMode && <span style={{ fontSize: 10, color: '#c62828' }}>⚠ コストはエンジン未対応です（保存はできますが動作しません）</span>}
            </div>
          )}
          {activeSub.has('name') && (() => {
            // 名称: 〔含む〕を選んで追加＝cond_name_contains、〔完全一致〕を選んで追加＝cond_name（特徴の条件と同じ操作）。
            // 両方あるときは「名称に『ティラノモン』を含むカードか『X抗体』」（P-160）＝属性どうし OR
            const listOf = (v?: ConditionPair) => (v?.value || '').split(',').map((x) => x.trim()).filter(Boolean);
            const containsList = listOf(nameContainsVal);
            const exactList = listOf(nameExactVal);
            // 〔記述〕（「〜」の記述がある＝cond_description_contains）も名称と同じ欄で選べる（バトルエリア等の参照。名称・記述を別ボタンで出す参照は除く）
            const nameWithDesc = marker === REF_EXISTS_FILTER_MARKER && !withNameDesc;
            const descList = nameWithDesc ? descs : [];
            const combined = [...containsList.map((v) => ({ v, mode: 'contains' as const })), ...exactList.map((v) => ({ v, mode: 'exact' as const })), ...descList.map((v) => ({ v, mode: 'desc' as const }))];
            const write = (nextContains: string[], nextExact: string[], nextDesc: string[] = descList) => {
              let next = conditions.filter((cc) => !(cc.subject === marker && (cc.base === 'cond_name' || cc.base === 'cond_name_contains' || (nameWithDesc && cc.base === 'cond_description_contains'))));
              if (nextContains.length > 0) next.push({ base: 'cond_name_contains', value: nextContains.join(','), subject: marker });
              if (nextExact.length > 0) next.push({ base: 'cond_name', value: nextExact.join(','), subject: marker });
              if (nameWithDesc && nextDesc.length > 0) next.push({ base: 'cond_description_contains', value: nextDesc.join(','), subject: marker });
              const both = nextContains.length > 0 && nextExact.length > 0;
              // 両方になったとき、ほかの属性が無ければ「どちらか」（OR）にする
              if (both && !attrOr && activeSub.size === 1) next.push({ base: 'cond_attr_or', subject: marker });
              // 「全員いる」は片方だけで2つ以上のときの設定
              if (both || nextContains.length + nextExact.length < 2) next = next.filter((cc) => !(cc.subject === marker && cc.base === 'cond_name_each'));
              onChange(next);
            };
            const both = containsList.length > 0 && exactList.length > 0;
            return (
              <div style={{ marginBottom: 4 }}>
                <div style={{ fontSize: 10, color: '#666', marginBottom: 2 }}>名称:</div>
                <FeatureTagsCombined
                  combined={combined}
                  placeholder="例: トレッドミル・トレーニング"
                  withDesc={nameWithDesc}
                  onAdd={(v, m) => {
                    if (m === 'contains') { if (!containsList.includes(v)) write([...containsList, v], exactList); }
                    else if (m === 'desc') { if (!descList.includes(v)) write(containsList, exactList, [...descList, v]); }
                    else if (!exactList.includes(v)) write(containsList, [...exactList, v]);
                  }}
                  onRemove={(v, m) => (m === 'contains' ? write(containsList.filter((x) => x !== v), exactList) : m === 'desc' ? write(containsList, exactList, descList.filter((x) => x !== v)) : write(containsList, exactList.filter((x) => x !== v)))}
                  accentColor="#946200"
                />
                {both && !attrOr && (
                  <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ 属性どうしが AND です。「含む」か「完全一致」のどちらかに合えばよいなら、上の〔AND〕を押して OR にしてください</div>
                )}
                {/* 名称が2つ以上（片方のモードだけ）: どれか1つ（OR）か、全員いる（AND。「自分の『本宮大輔』と『一条寺賢』がいるとき」）か。
                    全員いる = cond_name_each（値なしの印。名称ごとに「いる」を判定する） */}
                {!both && combined.length >= 2 && (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                    <ButtonGroup
                      options={[{ code: '', label: 'どれか（OR）' }, { code: 'each', label: '全員いる（AND）' }]}
                      value={getAttr('cond_name_each') ? 'each' : ''}
                      onChange={(v) => setAttr('cond_name_each', v === 'each' ? '1' : undefined)}
                      accentColor="#946200"
                    />
                  </div>
                )}
              </div>
            );
          })()}
          {activeSub.has('evo') && (
            <div style={{ marginBottom: 4, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 10, color: '#666' }}>進化元の枚数:</span>
              <ButtonGroup
                options={[{ code: '', label: '数値' }, { code: 'self', label: 'このデジモン以上' }]}
                value={evoVal?.value === 'self' ? 'self' : ''}
                onChange={(v) => setAttr('cond_has_evo', v || '1')}
                accentColor="#946200"
              />
              {evoVal?.value !== 'self' && (
                <>
                  <input
                    type="number" min={0}
                    value={evoVal?.value || ''}
                    onChange={(e) => setAttr('cond_has_evo', e.target.value)}
                    style={{ width: 60, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                  />
                  <span style={{ fontSize: 10, color: '#666' }}>枚以上</span>
                </>
              )}
            </div>
          )}
          {activeSub.has('type') && (
            <div style={{ marginBottom: 4 }}>
              <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>タイプ:</span>
              <MultiButtonGroup
                options={[{ code: 'デジモン', label: 'デジモン' }, { code: 'テイマー', label: 'テイマー' }, { code: 'オプション', label: 'オプション' }, { code: 'デジタマ', label: 'デジタマ' }]}
                values={types}
                onToggle={(code, on) => setAttr('cond_type', (on ? [...types, code] : types.filter((t) => t !== code)).join(','))}
                accentColor="#946200"
              />
            </div>
          )}
          {forZone && open && (
            <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>このゾーンのうち、下の条件に合うカードの枚数で判定します</div>
          )}
          {activeSub.has('desc') && (
            <div>
              <span style={{ fontSize: 10, color: '#666' }}>記述（「〜」の記述がある）:</span>
              <MultiTextTags
                values={descs}
                onChange={(next) => setAttr('cond_description_contains', next.join(','))}
                placeholder="例: シードラモン"
                accentColor="#946200"
              />
            </div>
          )}
          {activeSub.has('feature') && (
            <div>
              <span style={{ fontSize: 10, color: '#666' }}>特徴:</span>
              <MultiTextTags
                values={feats}
                onChange={(next) => setAttr('cond_feature', next.join(','))}
                placeholder="例: サイボーグ型"
                accentColor="#946200"
              />
            </div>
          )}
          {hasAnyAttr && warnConflict && (
            <div style={{ fontSize: 10, color: '#c62828', marginTop: 4 }}>
              ⚠ この行を使うと、同じ発動条件欄内の他の条件は無視されます
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const FUSION_COLOR_OPTS = [
  { code: '赤', label: '赤' }, { code: '青', label: '青' }, { code: '黄', label: '黄' },
  { code: '緑', label: '緑' }, { code: '黒', label: '黒' }, { code: '紫', label: '紫' }, { code: '白', label: '白' },
];

// app_gattai_evolve / jogress_evolve（アプ合体/ジョグレス進化）専用: 素材候補スロットのリスト編集。
// 1スロット=名称OR、または色OR+Lvのどちらか。候補数>使う体数なら「いずれかN体」判定になる
function FusionMaterialsEditor({
  slots: slots0,
  pickCount,
  onSlotsChange,
  onPickCountChange,
  jogress,
}: {
  slots: FusionMaterialSlot[];
  pickCount: number;
  onSlotsChange: (v: FusionMaterialSlot[]) => void;
  onPickCountChange: (v: number) => void;
  // ジョグレス進化: 素材は「左（上に重なる方）」「右（その下）」の2つ固定。体数は常に2
  jogress?: boolean;
}) {
  const slots: FusionMaterialSlot[] = jogress
    ? [slots0[0] || { colors: [] }, slots0[1] || { colors: [] }]
    : slots0;
  const updateSlot = (i: number, next: FusionMaterialSlot) => {
    const copy = slots.slice();
    copy[i] = next;
    onSlotsChange(copy);
  };
  const removeSlot = (i: number) => onSlotsChange(slots.filter((_, idx) => idx !== i));
  const addSlot = () => onSlotsChange([...slots, { names: [] }]);
  return (
    <div>
      {slots.map((s, i) => {
        // colors 配列を持っていれば「色+Lv」（色がまだ1つも選ばれていなくても）。以前は色が空だと「名称」に戻っていた
        const mode: 'name' | 'color' = Array.isArray(s.colors) ? 'color' : 'name';
        return (
          <div key={i} style={{ border: '1px solid #ffb74d', borderRadius: 4, padding: 8, marginBottom: 6, background: 'white' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4, flexWrap: 'wrap', gap: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 'bold', color: '#b76e00' }}>{jogress ? (i === 0 ? '左（上に重なる方）' : '右（その下）') : '素材候補 ' + (i + 1)}</span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <ButtonGroup
                  options={[{ code: 'name', label: '名称' }, { code: 'color', label: '色+Lv' }]}
                  value={mode}
                  onChange={(v) => updateSlot(i, v === 'color' ? { colors: [], lv: s.lv } : { names: s.names || [] })}
                  accentColor="#b76e00"
                />
                {!jogress && (
                <button
                  type="button"
                  onClick={() => removeSlot(i)}
                  style={{ padding: '2px 8px', borderRadius: 4, border: 'none', background: '#e53935', color: '#fff', cursor: 'pointer', fontSize: 11 }}
                >
                  ✕ 削除
                </button>
                )}
              </div>
            </div>
            {mode === 'name' ? (
              <MultiTextTags
                values={s.names || []}
                onChange={(v) => updateSlot(i, { names: v })}
                placeholder="例: エイドモン"
                accentColor="#b76e00"
              />
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <MultiButtonGroup
                  options={FUSION_COLOR_OPTS}
                  values={s.colors || []}
                  onToggle={(code, on) => {
                    const cur = s.colors || [];
                    updateSlot(i, { ...s, colors: on ? [...cur, code] : cur.filter((c) => c !== code) });
                  }}
                  accentColor="#b76e00"
                />
                <ButtonGroup
                  options={[{ code: '', label: 'Lv指定なし' }, ...[2, 3, 4, 5, 6, 7].map((n) => ({ code: String(n), label: 'Lv.' + n }))]}
                  value={s.lv === undefined || s.lv === '' ? '' : String(s.lv)}
                  onChange={(v) => updateSlot(i, { ...s, lv: v === '' ? undefined : Number(v) })}
                  accentColor="#b76e00"
                />
              </div>
            )}
          </div>
        );
      })}
      {!jogress && (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 4 }}>
        <button
          type="button"
          onClick={addSlot}
          style={{ padding: '4px 10px', borderRadius: 5, border: '1px solid #b76e00', background: '#fff', color: '#b76e00', cursor: 'pointer', fontSize: 11, fontWeight: 'bold' }}
        >
          + 素材候補を追加
        </button>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ fontSize: 11 }}>同時に使う体数:</span>
          <input
            type="number"
            min={1}
            value={pickCount}
            onChange={(e) => onPickCountChange(Math.max(1, Number(e.target.value) || 1))}
            style={{ padding: '3px 5px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 50 }}
          />
        </span>
      </div>
      )}
      {/* カードの［ジョグレス進化］表記と見比べられるよう、入力内容を「青/紫Lv.4 ＋ 黒/黄Lv.4」の形で
          プレビューする（EX12-028 グソクモン「［ジョグレス進化］青/紫Lv.4+黒/黄Lv.4」等） */}
      {slots.length > 0 && (
        <div style={{ fontSize: 11, color: '#b76e00', marginTop: 6, fontWeight: 'bold' }}>
          プレビュー: {slots.map((s) => {
            if (s.colors && s.colors.length > 0) return s.colors.join('/') + (s.lv !== undefined && s.lv !== '' ? 'Lv.' + s.lv : '');
            if (s.names && s.names.length > 0) return s.names.map((n) => '「' + n + '」').join('/');
            return '（未入力）';
          }).join(' ＋ ')}
        </div>
      )}
      <div style={{ fontSize: 10, color: '#8a5300', marginTop: 4 }}>
        素材候補の数 ＝ 使う体数 なら全候補が必須（ジョグレス型）。候補数 ＞ 使う体数 なら「いずれかN体」の組合せ判定になります（アプ合体型）。
      </div>
    </div>
  );
}

const DICT_KIND_LABELS: Record<DictKind, string> = {
  triggers: 'トリガー', conditions: '条件', actions: 'アクション', keywords: 'キーワード', options: '修飾子',
};

// レシピ編集中に「この項目が辞書にない」となったとき、その場で効果辞書（スプシ）に
// 新規登録できるミニフォーム。登録成功時は onRegistered(code) で呼び出し元のプルダウンに反映する
function InlineDictAdd({ kind, dict, onRegistered }: { kind: DictKind; dict: DictAPI; onRegistered: (code: string) => void }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState('');
  // キーワード専用: このキーワードの実体となるレシピ（エンジンが対応する出来事の組み合わせで
  // 表現できる場合のみ）。空のままなら今まで通り passive:[{flag}] のみで出力される
  const [templateBlocks, setTemplateBlocks] = useState<EffectBlock[]>([]);
  // キーワード専用:「対象」。true のとき、カード側でこのキーワードを選んだ際に
  // 「対象」絞り込み条件欄が出現し、templateBlocks内のcond_designated_nameがその内容で置き換わる
  const [hasNamedParam, setHasNamedParam] = useState(false);

  function autoSuggest() {
    if (!label.trim()) { setMsg('❌ 先に日本語名を入力してください'); return; }
    const suggested = suggestCode(label, kind, dict);
    if (!suggested) {
      setMsg('❌ 自動変換できませんでした。コードを手入力してください（英数字推奨）');
      return;
    }
    setCode(suggested);
    setMsg('');
  }

  function addTemplateBlock() {
    setTemplateBlocks([...templateBlocks, { section: 'main', trigger: '', triggerSubject: 'self', conditions: [] }]);
  }
  function updateTemplateBlock(i: number, b: EffectBlock) {
    const next = templateBlocks.slice();
    next[i] = b;
    setTemplateBlocks(next);
  }
  function removeTemplateBlock(i: number) {
    setTemplateBlocks(templateBlocks.filter((_, idx) => idx !== i));
  }

  async function handleSubmit() {
    if (!label.trim() || !code.trim()) { setMsg('❌ 日本語名とコードは必須'); return; }
    setSubmitting(true);
    setMsg('💾 スプシに書き込み中...');
    try {
      const extra: Record<string, any> = kind === 'actions' ? suggestVisualType(code.trim()) : {};
      if (kind === 'keywords' && templateBlocks.length > 0) {
        const recipe = blocksToRecipe(templateBlocks);
        if (Object.keys(recipe).length > 0) extra.recipeTemplate = JSON.stringify(recipe);
      }
      if (kind === 'keywords' && hasNamedParam) extra.hasNamedParam = true;
      const r = await dict.addEntry(kind, { code: code.trim(), label: label.trim(), kind: kindToSingular(kind), ...extra });
      if (r.ok) {
        setMsg('✅ 登録しました: ' + code.trim());
        onRegistered(code.trim());
        setOpen(false);
        setLabel('');
        setCode('');
        setTemplateBlocks([]);
        setHasNamedParam(false);
      } else {
        setMsg('❌ ' + (r.msg || '登録失敗'));
      }
    } catch (e: any) {
      setMsg('❌ 通信エラー: ' + (e?.message || e));
    } finally {
      setSubmitting(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => { setOpen(true); setMsg(''); }}
        style={{ marginTop: 4, padding: '2px 8px', fontSize: 11, border: '1px dashed #1976d2', background: 'white', color: '#1976d2', borderRadius: 4, cursor: 'pointer' }}
      >
        ＋ 辞書に新規登録
      </button>
    );
  }

  return (
    <div style={{ marginTop: 6, padding: 8, background: '#fffde7', border: '1px solid #e0c847', borderRadius: 4 }}>
      <div style={{ fontSize: 11, fontWeight: 'bold', color: '#8a6d00', marginBottom: 4 }}>
        ＋ 効果辞書に新規登録（{DICT_KIND_LABELS[kind]}）
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="日本語名（例: 相手のデジモンがアタックしたとき）"
          style={{ flex: 1, minWidth: 160, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
        />
        <input
          type="text"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="コード"
          style={{ width: 140, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
        />
        <button type="button" onClick={autoSuggest} style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #1976d2', background: 'white', color: '#1976d2', borderRadius: 4, cursor: 'pointer' }}>
          🔄推測
        </button>
        <button type="button" onClick={handleSubmit} disabled={submitting} style={{ padding: '3px 10px', fontSize: 11, border: 'none', background: '#2e7d32', color: 'white', borderRadius: 4, cursor: submitting ? 'default' : 'pointer', opacity: submitting ? 0.6 : 1 }}>
          登録
        </button>
        <button type="button" onClick={() => { setOpen(false); setMsg(''); }} style={{ padding: '3px 8px', fontSize: 11, border: '1px solid #999', background: 'white', color: '#555', borderRadius: 4, cursor: 'pointer' }}>
          キャンセル
        </button>
      </div>
      {kind === 'keywords' && (
        <div style={{ marginTop: 8, padding: 8, background: 'white', border: '1px solid #e0c847', borderRadius: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 'bold', color: '#8a6d00', marginBottom: 4 }}>
            🔑 このキーワードの実際の効果（レシピ・任意）
          </div>
          <div style={{ fontSize: 10, color: '#666', marginBottom: 6 }}>
            登場時/継続効果 等、既存のトリガー/アクションの組み合わせで表現できる場合のみ作成してください。
            空のままなら今まで通り「フラグとしてキーワード名を持つだけ」で登録されます（エンジン側の対応が別途必要）。
            ここで組んだ効果は、そのカード自身が「パッシブ」でこのキーワードを持つ場合だけでなく、
            他のカードが「キーワード付与」アクションでこのキーワードを対象に付与する場合にも、
            自動でその通りに発動するようになります（保存時に付与効果として変換されます）。
            <br />※【セキュリティアタック+2】のように数値がカードごとに変わる場合、ここでは値欄を空欄のままにしてください。
            カード側の「キーワード効果」バナーで入力した数値が、保存時にこの空欄部分へ自動で差し込まれます。
            <br />※「キーワード付与」での利用時は、効果ステップは1つ・トリガーも1種類にとどめてください
            （2つ目以降のステップは、そのカードを後で開き直して保存し直した際に失われるおそれがあります）。
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#8a6d00', marginBottom: 6 }}>
            <input type="checkbox" checked={hasNamedParam} onChange={(e) => setHasNamedParam(e.target.checked)} />
            対象（カード側でこのキーワードを選ぶと「対象」の絞り込み条件欄が出現し、下の発動条件/コスト
            対象の絞り込みで「指定」ボタンを使った箇所がその内容で置き換わります）
          </label>
          {templateBlocks.map((b, i) => (
            <BlockEditor
              key={i}
              block={b}
              index={i}
              dict={dict}
              onChange={(nb) => updateTemplateBlock(i, nb)}
              onRemove={() => removeTemplateBlock(i)}
              isKeywordMode
            />
          ))}
          <button
            type="button"
            onClick={addTemplateBlock}
            style={{ padding: '4px 8px', border: '1px dashed #8a6d00', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#8a6d00' }}
          >
            ＋ 効果ステップを追加
          </button>
        </div>
      )}
      {msg && (
        <div style={{ fontSize: 11, marginTop: 4, color: msg.startsWith('✅') ? '#2e7d32' : '#c62828' }}>{msg}</div>
      )}
    </div>
  );
}

// 登録済みキーワードの「実際の効果（レシピ）」を開いて編集・保存するパネル（辞書管理の「🔑 レシピ」ボタンから開く）。
// 新規登録時の「このキーワードの実際の効果」欄と同じ BlockEditor（isKeywordMode）で組み立て、
// スプシの「キーワードレシピ」列（recipeTemplate）と「対象」列（hasNamedParam）を更新する
export function KeywordTemplateEditor({ dict, entry, onClose, onSaved }: {
  dict: DictAPI; entry: DictEntry; onClose: () => void; onSaved?: (msg: string) => void;
}) {
  const [blocks, setBlocks] = useState<EffectBlock[]>(() => {
    try { return entry.recipeTemplate ? recipeToBlocks(JSON.parse(entry.recipeTemplate)) : []; } catch (_) { return []; }
  });
  const [hasNamedParam, setHasNamedParam] = useState<boolean>(!!entry.hasNamedParam);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const parseError = (() => { try { if (entry.recipeTemplate) JSON.parse(entry.recipeTemplate); return ''; } catch (e) { return String(e); } })();
  async function save() {
    setSaving(true); setMsg('');
    const recipe = blocks.length > 0 ? blocksToRecipe(blocks) : {};
    const json = Object.keys(recipe).length > 0 ? JSON.stringify(recipe) : '';
    const r = await dict.updateEntry('keywords', entry.code, { recipeTemplate: json, hasNamedParam } as Partial<DictEntry>);
    setSaving(false);
    const m = r.ok ? '✅ 「' + entry.label + '」のレシピを保存しました' : '❌ 保存に失敗: ' + r.msg;
    setMsg(m);
    if (r.ok && onSaved) onSaved(m);
  }
  return (
    <div style={{ margin: '8px 0', padding: 8, background: 'white', border: '2px solid #e0c847', borderRadius: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <b style={{ color: '#8a6d00' }}>🔑 「{entry.label}」（{entry.code}）の実際の効果（キーワードレシピ）</b>
        <button type="button" onClick={onClose} style={{ marginLeft: 'auto', padding: '2px 8px', border: '1px solid #999', background: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}>閉じる</button>
      </div>
      {parseError && <div style={{ fontSize: 11, color: '#c62828', marginBottom: 6 }}>⚠ 登録済みのレシピが JSON として読めません（{parseError}）。保存すると、ここで組んだ内容で上書きされます</div>}
      <div style={{ fontSize: 10, color: '#666', marginBottom: 6 }}>
        カードのレシピと同じ画面で、このキーワードの効果を組み立てます。カードごとに変わる数値は空欄、
        カードごとに変わる対象は「指定」ボタン（cond_designated_name）を使ってください。
      </div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#8a6d00', marginBottom: 6 }}>
        <input type="checkbox" checked={hasNamedParam} onChange={(e) => setHasNamedParam(e.target.checked)} />
        対象（カード側でこのキーワードを選ぶと「対象」の絞り込み条件欄が出る）
      </label>
      {blocks.map((b, i) => (
        <BlockEditor
          key={i}
          block={b}
          index={i}
          dict={dict}
          onChange={(nb) => { const next = blocks.slice(); next[i] = nb; setBlocks(next); }}
          onRemove={() => setBlocks(blocks.filter((_, idx) => idx !== i))}
          isKeywordMode
        />
      ))}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
        <button type="button" onClick={() => setBlocks([...blocks, { section: 'main', trigger: '', triggerSubject: 'self', conditions: [] }])}
          style={{ padding: '4px 8px', border: '1px dashed #8a6d00', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#8a6d00' }}>
          ＋ 効果ステップを追加
        </button>
        <button type="button" disabled={saving} onClick={save}
          style={{ padding: '4px 12px', border: 'none', background: '#8a6d00', color: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 12, fontWeight: 'bold' }}>
          {saving ? '保存中…' : '💾 レシピを保存'}
        </button>
        {msg && <span style={{ fontSize: 11, color: msg.startsWith('✅') ? '#2e7d32' : '#c62828' }}>{msg}</span>}
      </div>
    </div>
  );
}

// キーワード選択欄（パッシブ/キーワード付与 共通）。1ブロックで複数キーワードを同時に
// 持たせたい場合（例: 進化元効果で【貫通】【分離】を両方常に持つ）に、行を追加して複数選択
// できるようにする。書き込みは keywordEntries[] を正とし、1件目は後方互換のため既存の
// keyword/value/keywordParamConditions* フィールドにも同期して書く（appendStepの通常の
// grant_keyword step構築ロジックが、今まで通りそれらのフィールドを読むだけで済むように
// するため。2件目以降は appendStep 側で getKeywordEntries().slice(1) から個別に処理する）
// 「数値」(value)を実際には使わない（boolean/flagだけの）アクション。真偽を問わず消滅/移動
// できない・強制する系がほとんど。ここに載っていないアクションはvalueを使う可能性がある
// とみなす（隠しすぎて必要な欄を消してしまうより、多めに出す方が安全なため）
const VALUE_IRRELEVANT_ACTIONS = new Set([
  'cant_destroy', 'prevent_any_destroy', 'cant_attack', 'cant_block', 'cant_attack_block',
  'cant_evolve', 'cant_rest', 'cant_redirect_attack', 'cant_return_deck', 'cant_return_hand',
  'cant_discard', 'force_block', 'battle_area', 'immune_effects', 'not_active',
  'prevent_unsuspend', 'do_security_check', 'unlink', 'combat',
]);
// 登録済みのキーワードレシピテンプレート（JSON文字列）を解析し、「数値」(value→step.value)
// と「枚数」(count→cost[].count)のどちらが実際に使われるかを判定する。
// テンプレート未登録（ハードコード実装のキーワード）の場合は数値のみ使う可能性ありとみなす
// （countはテンプレートのcost専用の仕組みのため、テンプレートが無ければ意味を持たない）
function analyzeKeywordTemplate(tplStr: string | undefined): { usesValue: boolean; usesCount: boolean; hasTemplate: boolean } {
  if (!tplStr || !tplStr.trim()) return { usesValue: true, usesCount: false, hasTemplate: false };
  let parsed: any;
  try { parsed = JSON.parse(tplStr); } catch (_) { return { usesValue: true, usesCount: false, hasTemplate: false }; }
  let usesValue = false;
  let usesCount = false;
  const walkSteps = (steps: any) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((s: any) => {
      if (!s || typeof s !== 'object') return;
      if (s.value === undefined && !VALUE_IRRELEVANT_ACTIONS.has(s.action)) usesValue = true;
      if (Array.isArray(s.cost)) {
        s.cost.forEach((c: any) => {
          if (!c || typeof c !== 'object') return;
          // 進化元を破棄するコスト（【フラグメント（N）】等）は、カード側の「数値」がそのコストの枚数（value）に入る（エンジンの _fillKeywordTemplateSteps）
          if (/^evo_discard/.test(String(c.action || ''))) { if (c.value === undefined) usesValue = true; return; }
          if (c.count === undefined) usesCount = true;
        });
      }
      if (Array.isArray(s.alt_actions)) walkSteps(s.alt_actions);
    });
  };
  if (parsed && typeof parsed === 'object') {
    Object.keys(parsed).forEach((k) => {
      if (k === 'evo_source' && parsed[k] && typeof parsed[k] === 'object') {
        Object.values(parsed[k]).forEach((steps) => walkSteps(steps));
      } else {
        walkSteps(parsed[k]);
      }
    });
  }
  return { usesValue, usesCount, hasTemplate: true };
}

function KeywordEntriesEditor({
  block, onChange, dict, accentBorder, primaryValueElsewhere,
}: {
  block: EffectBlock;
  onChange: (b: EffectBlock) => void;
  dict: DictAPI;
  accentBorder: string;
  // true の場合、1件目（インデックス0）の数値欄はこのコンポーネント内では出さない
  // （grant_keyword: 通常のアクション「値」欄が既に block.value を管理しているため、
  // 二重の入力欄になってしまうのを避ける。2件目以降は他に置き場が無いのでここで出す）
  primaryValueElsewhere?: boolean;
}) {
  const entries = getKeywordEntries(block);
  const list: KeywordEntry[] = entries.length > 0 ? entries : [{ keyword: '' }];

  function commit(next: KeywordEntry[]) {
    onChange({
      ...block,
      keywordEntries: next,
      keyword: next[0]?.keyword || '',
      keywordMode: next[0]?.mode,
      keywordColors: next[0]?.colors,
      value: next[0]?.value,
      keywordParamConditions: next[0]?.keywordParamConditions,
      keywordParamConditionsOp: next[0]?.keywordParamConditionsOp,
      keywordCount: next[0]?.count,
      keywordDesignatedGroups: next[0]?.designatedGroups,
      keywordCommonConditions: next[0]?.commonConditions,
      keywordCommonConditionsOp: next[0]?.commonConditionsOp,
    });
  }
  function updateEntry(i: number, patch: Partial<KeywordEntry>) {
    const next = list.slice();
    next[i] = { ...next[i], ...patch };
    commit(next);
  }
  function removeEntry(i: number) {
    commit(list.length <= 1 ? [{ keyword: '' }] : list.filter((_, idx) => idx !== i));
  }
  function addEntry(keyword?: string) {
    commit([...list, { keyword: keyword || '' }]);
  }

  return (
    <>
      {list.map((entry, i) => {
        const tplAnalysis = analyzeKeywordTemplate(dict.keywords.find((k) => k.code === entry.keyword)?.recipeTemplate);
        return (
        <div key={i} style={{ marginBottom: 8, paddingBottom: 8, borderBottom: i < list.length - 1 ? `1px dashed ${accentBorder}` : 'none' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
            <label style={{ fontWeight: 'bold' }}>
              🔑 キーワード{list.length > 1 ? `（${i + 1}）` : ''}
              {entry.keyword && (
                isKeywordImplemented(entry.keyword, !!dict.keywords.find((k) => k.code === entry.keyword)?.recipeTemplate)
                  ? <span style={{ color: '#2e7d32', fontSize: 10, marginLeft: 6 }}>✅実装済</span>
                  : <span style={{ color: '#e65100', fontSize: 10, marginLeft: 6 }} title="エンジン未実装">⚠未実装</span>
              )}
            </label>
            {list.length > 1 && (
              <button
                type="button"
                onClick={() => removeEntry(i)}
                style={{ marginLeft: 'auto', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
              >
                ✕
              </button>
            )}
          </div>
          <SearchSelect
            value={entry.keyword || ''}
            onChange={(v) => updateEntry(i, { keyword: v, mode: KEYWORD_MODES[v] ? KEYWORD_MODES[v][0].code : undefined })}
            options={toOpts(dict.keywords)}
            allowFreeText
          />
          {/* 色を選ぶキーワード（「このカードは黒でも色条件を満たせる」等。複数選べる） */}
          {KEYWORD_COLOR_PARAM.has(entry.keyword) && (
            <div style={{ marginTop: 6 }}>
              <div style={{ fontSize: 11, color: '#555', marginBottom: 2 }}>色（このカードの色に加えて、色条件を満たせる色。複数可）</div>
              <MultiButtonGroup
                options={['赤', '青', '黄', '緑', '黒', '紫', '白'].map((c) => ({ code: c, label: c }))}
                values={entry.colors || []}
                onToggle={(code, on) => {
                  const cur = entry.colors || [];
                  const next = on ? [...cur, code] : cur.filter((c) => c !== code);
                  updateEntry(i, { colors: next.length > 0 ? next : undefined });
                }}
                accentColor="#7b1fa2"
              />
            </div>
          )}
          {/* モードを持つキーワード（「ブラスト〇〇」の 進化/ジョグレス 等）。対象の入力はモードによって出し分ける */}
          {KEYWORD_MODES[entry.keyword] && (
            <div style={{ marginTop: 6 }}>
              <div style={{ fontSize: 11, color: '#555', marginBottom: 2 }}>種類</div>
              <ButtonGroup
                options={KEYWORD_MODES[entry.keyword].map((m) => ({ code: m.code, label: m.label }))}
                value={entry.mode || KEYWORD_MODES[entry.keyword][0].code}
                onChange={(v) => updateEntry(i, { mode: v })}
                accentColor="#7b1fa2"
              />
            </div>
          )}
          {/* 数値はキーワード名のすぐ下（対象の絞り込み欄の下だと見落とすため） */}
          {!(primaryValueElsewhere && i === 0) && (tplAnalysis.usesValue || (!!dict.keywords.find((k) => k.code === entry.keyword)?.hasNamedParam && !KEYWORD_MODES[entry.keyword])) && (
            <div style={{ marginTop: 6 }}>
              <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>
                数値（【セキュリティアタック+2】の 2、アセンブリ-N／デジクロス-N の N 等。数値がある場合のみ）
                {!tplAnalysis.hasTemplate && <span style={{ color: '#999' }}>（テンプレート未登録のため念のため表示）</span>}
              </label>
              <input
                type="number"
                value={entry.value === undefined ? '' : String(entry.value)}
                onChange={(e) => {
                  const v = e.target.value;
                  updateEntry(i, { value: v === '' ? undefined : Number(v) });
                }}
                placeholder="例: 2"
                style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 120 }}
              />
            </div>
          )}
          {!!dict.keywords.find((k) => k.code === entry.keyword)?.hasNamedParam && keywordModeAllowsTarget(entry.keyword, entry.mode || (KEYWORD_MODES[entry.keyword] ? KEYWORD_MODES[entry.keyword][0].code : undefined)) && (() => {
            const groups = getDesignatedGroups(entry);
            const groupList: DesignatedGroup[] = groups.length > 0 ? groups : [{ conditions: [], conditionsOp: 'and' }];
            const setGroups = (next: DesignatedGroup[]) => updateEntry(i, { designatedGroups: next });
            const updateGroup = (gi: number, patch: Partial<DesignatedGroup>) => {
              const next = groupList.slice();
              next[gi] = { ...next[gi], ...patch };
              setGroups(next);
            };
            const removeGroup = (gi: number) => {
              setGroups(groupList.length <= 1 ? [{ conditions: [], conditionsOp: 'and' }] : groupList.filter((_, idx) => idx !== gi));
            };
            const addGroup = () => setGroups([...groupList, { conditions: [], conditionsOp: 'and', op: 'and' }]);
            const hasCommonContent = (entry.commonConditions && entry.commonConditions.length > 0)
              || (Array.isArray(entry.commonConditionsChain) && entry.commonConditionsChain.length > 0);
            const isOrGroups = groupList.length > 1 && groupList.some((g) => g.op === 'or');
            return (
              <div style={{ marginTop: 6, padding: 6, background: '#fff', border: `1px solid ${accentBorder}`, borderRadius: 4 }}>
                {groupList.length > 1 && (
                  hasCommonContent ? (
                    <div style={{ marginBottom: 8, paddingBottom: 8, borderBottom: `1px dashed ${accentBorder}` }}>
                      <div style={{ fontSize: 11, fontWeight: 'bold', color: '#666', marginBottom: 2 }}>
                        共通の絞り込み条件（全グループに自動でAND合成される）
                      </div>
                      <ConditionChainField
                        chain={entry.commonConditionsChain}
                        legacyPairs={entry.commonConditions}
                        legacyOp={entry.commonConditionsOp}
                        onChainChange={(next) => updateEntry(i, { commonConditionsChain: next, commonConditions: [] })}
                        dict={dict}
                        titleBase="共通条件"
                        theme="action"
                        extraProps={{ defaultSubject: '', showSubjectSelector: false }}
                      />
                      {Array.isArray(entry.commonConditionsChain) && entry.commonConditionsChain.length > 1 && (
                        <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ 複合条件（AND内包OR）はエンジン未対応です（保存はできますが動作しません）</div>
                      )}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => updateEntry(i, { commonConditionsChain: [{ conditions: [] }] })}
                      style={{ marginBottom: 8, padding: '2px 8px', border: `1px dashed ${accentBorder}`, background: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 11, color: '#666' }}
                    >
                      ＋ 共通の絞り込み条件を追加（全グループに自動でAND合成される）
                    </button>
                  )
                )}
                {groupList.map((g, gi) => (
                  <div key={gi} style={{ marginBottom: 6, paddingBottom: 6, borderBottom: gi < groupList.length - 1 ? `1px dashed ${accentBorder}` : 'none' }}>
                    {gi > 0 && (
                      <div style={{ margin: '4px 0' }}>
                        <ButtonGroup
                          options={[
                            { code: 'and', label: 'AND（両方必要・別々の候補から複数枚）' },
                            { code: 'or', label: 'OR（いずれか1枚を選ぶ）' },
                            { code: 'any', label: '好きな枚数（1枚以上・デジクロス等）' },
                          ]}
                          value={g.op || 'and'}
                          onChange={(v) => {
                            const op = (v || 'and') as 'and' | 'or' | 'any';
                            // 「好きな枚数」は全グループ共通の選び方なので、全ての間をそろえる（外すときもそろえて戻す）
                            if (op === 'any' || g.op === 'any') setGroups(groupList.map((gg, idx) => (idx === 0 ? gg : { ...gg, op })));
                            else updateGroup(gi, { op });
                          }}
                          accentColor={accentBorder}
                        />
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontSize: 11, fontWeight: 'bold', color: '#666' }}>
                        対象{groupList.length > 1 ? `（${gi + 1}）` : ''}
                      </span>
                      {groupList.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeGroup(gi)}
                          style={{ marginLeft: 'auto', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
                        >
                          ✕
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 10, color: '#666', marginBottom: 2 }}>
                      （このキーワードが参照する対象の絞り込み・カードごとに指定。名前/Lv/記述/色は「異なる」も選べます。
                      例:「特徴セイバーズ AND Lv.5」OR「名称ユノモン」のような複合条件も設定できます）
                    </div>
                    <ConditionChainField
                      chain={g.conditionChain}
                      legacyPairs={[]}
                      onChainChange={(next) => updateGroup(gi, { conditionChain: next })}
                      dict={dict}
                      titleBase="対象"
                      theme="action"
                      // グループ間ORでも「異なる」を選べる（どのグループで選んでも、OR全体＝選ぶカード全体に
                      // 対する制約として designated.distinct_by に出力される。例: 巨神兵器のアセンブリ）
                      extraProps={{ defaultSubject: '', showSubjectSelector: false, allowDistinctVariants: true }}
                      commonConditions={g.conditions || []}
                      onCommonConditionsChange={(next) => updateGroup(gi, { conditions: next })}
                    />
                    {groupList.length > 1 && Array.isArray(g.conditionChain) && g.conditionChain.length > 1 && (
                      <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                        ⚠ 複数の条件グループそれぞれに複合条件（AND内包OR）を設定する組み合わせはエンジン未対応です（保存はできますが動作しません）
                      </div>
                    )}
                    {!isOrGroups && (
                      <div style={{ marginTop: 6 }}>
                        <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>
                          枚数（アセンブリ等、絞り込んだカードを何枚使うか・省略時は1枚）
                        </label>
                        <input
                          type="number"
                          min={1}
                          value={g.count === undefined ? '' : String(g.count)}
                          onChange={(e) => {
                            const v = e.target.value;
                            updateGroup(gi, { count: v === '' ? undefined : Number(v) });
                          }}
                          placeholder="例: 1"
                          style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 80 }}
                        />
                      </div>
                    )}
                  </div>
                ))}
                {isOrGroups && (
                  <div style={{ marginTop: 6, marginBottom: 6 }}>
                    <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>枚数（OR全体で・省略時は1枚）</label>
                    <input
                      type="number"
                      min={1}
                      value={groupList[0]?.count === undefined ? '' : String(groupList[0].count)}
                      onChange={(e) => {
                        const v = e.target.value;
                        updateGroup(0, { count: v === '' ? undefined : Number(v) });
                      }}
                      placeholder="例: 1"
                      style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 80 }}
                    />
                  </div>
                )}
                <button
                  type="button"
                  onClick={addGroup}
                  style={{ padding: '3px 9px', border: `1px dashed ${accentBorder}`, background: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                >
                  ＋ 条件グループを追加（別の絞り込み＋枚数を追加）
                </button>
              </div>
            );
          })()}
          {/* 対象の絞り込み（hasNamedParam）を持たないキーワードのための枚数欄。
              テンプレート側のcostにcount未指定の項目があれば、そこへ自動で差し込まれる
              （例: 【フラグメント《3》】→コスト「進化元を選んで破棄」のcountに3が入る）。
              対象の絞り込みがあるキーワード（アセンブリ等）は対象ごとの枚数欄を別途使うため、
              ここでは出さない（二重入力を避ける）。登録済みテンプレートを解析し、
              実際にcost[].countのプレースホルダーがある場合だけ表示する */}
          {!dict.keywords.find((k) => k.code === entry.keyword)?.hasNamedParam && tplAnalysis.usesCount && (
            <div style={{ marginTop: 6 }}>
              <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>
                枚数（【フラグメント《3》】等、コストの対象枚数がある場合のみ）
              </label>
              <input
                type="number"
                min={1}
                value={entry.count === undefined ? '' : String(entry.count)}
                onChange={(e) => {
                  const v = e.target.value;
                  updateEntry(i, { count: v === '' ? undefined : Number(v) });
                }}
                placeholder="例: 3"
                style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 120 }}
              />
            </div>
          )}
        </div>
        );
      })}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => addEntry()}
          style={{ padding: '3px 9px', border: `1px dashed ${accentBorder}`, background: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
        >
          ＋ キーワードを追加（複数同時に持たせる）
        </button>
        <InlineDictAdd kind="keywords" dict={dict} onRegistered={(v) => addEntry(v)} />
      </div>
    </>
  );
}

// 「〜の下に置く」の「② 何を置くか（置くカード）」にあたる項目。
// 「〇〇に置くか、〇〇に置く」（置き先だけ OR）では、置き先2以降（代わりのコスト）の②を置き先1と共通にする
const PLACE_CARD_KEYS = [
  'fromZones', 'fromZonesOp', 'fromZoneOwner', 'fromCard', 'fromFilter', 'fromFilterOp', 'fromFilterChain',
  'value', 'valueMode', 'designatedGroups',
  'evoSourceOwner', 'evoSourceCardType', 'evoSourcePosition', 'evoHolderFilter', 'evoHolderFilterChain',
  'linkedOwner', 'securityPosition', 'deckSourcePosition',
] as const;
function placeCardPart(c: CostStep): Partial<CostStep> {
  const o: Record<string, unknown> = {};
  PLACE_CARD_KEYS.forEach((k) => {
    const v = (c as unknown as Record<string, unknown>)[k];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) return;
    o[k] = v;
  });
  return o as Partial<CostStep>;
}
function samePlaceCard(a: CostStep, b: CostStep): boolean {
  return JSON.stringify(placeCardPart(a)) === JSON.stringify(placeCardPart(b));
}
function withPlaceCardOf(target: CostStep, src: CostStep): CostStep {
  const out: Record<string, unknown> = { ...target };
  PLACE_CARD_KEYS.forEach((k) => { delete out[k]; });
  return { ...(out as unknown as CostStep), ...placeCardPart(src) };
}

// コスト（「〇〇することで」発動）欄。通常のカードレシピ編集（発動条件の下）と
// コスト軽減トリガー（アセンブリ等）の両方から同じ見た目・同じ機能で使えるよう共通化した。
// action/target/fromZones/conditions等の意味はどちらの文脈でも同じ（block.costs → step.cost[]）
function CostListEditor({
  dict, costs, updateCost: updateCostRaw, addCost, removeCost, noCostLabel, labelSuffix = '', indexOffset = 0, orPlace = false, orParent,
  orSeparate, onOrSeparate,
}: {
  dict: DictAPI;
  costs: CostStep[];
  updateCost: (i: number, c: CostStep) => void;
  addCost: () => void;
  removeCost: (i: number) => void;
  noCostLabel?: string;
  // 「代わりに別のコストでも支払える」で入れ子にした代替コスト一覧(CostListEditorの
  // 再帰利用)と、本来のコスト一覧を見分けやすくするための表示調整。
  // labelSuffix: 本来のコスト一覧側に付ける「（外側）」等の注記
  // indexOffset: 代替コスト側の番号を本来のコストから続き番号にする（例: コスト2〜）
  labelSuffix?: string;
  indexOffset?: number;
  // 外側のコストが「〇〇に置く」の代替コスト一覧（「〇〇に置くか、〇〇に置く」の2つ目以降の置き先）。置き先の欄に「OR条件」と出す
  orPlace?: boolean;
  // orPlace のときの外側のコスト（置き先1）。②何を置くかが同じなら「置き先1と共通」として②を出さない
  orParent?: CostStep;
  // orPlace のとき: 「この置き先だけ別のカードにする」を押した置き先（親が持つ）と、押したときの通知
  orSeparate?: Record<number, boolean>;
  onOrSeparate?: (j: number) => void;
}) {
  const [costOtherOpen, setCostOtherOpen] = useState<Record<number, boolean>>({});
  // 置き先2以降で「この置き先だけ別のカードにする」を押したもの（②を自分で編集する）
  // （外側のコスト i の、置き先 j）を `${i}-${j}` で持つ。押すと置き先 j は①の中から下の代わりのコストの欄に移り、②を自分で入れる
  const [placeCardSeparate, setPlaceCardSeparate] = useState<Record<string, boolean>>({});
  // 置き先1の②を変えたら、②が共通だった置き先2以降（代わりのコストの〜の下に置く）にも同じ内容を入れる
  const updateCost = (i: number, next: CostStep) => {
    const old = costs[i];
    if (old && UNDER_PLACE_ACTIONS.has(old.action || '') && UNDER_PLACE_ACTIONS.has(next.action || '')
        && Array.isArray(next.altCosts) && next.altCosts.length > 0 && !samePlaceCard(old, next)) {
      next = { ...next, altCosts: next.altCosts.map((ac) => (UNDER_PLACE_ACTIONS.has(ac.action || '') && samePlaceCard(ac, old) ? withPlaceCardOf(ac, next) : ac)) };
    }
    // 登場先（育成エリア／エリア）は「登場させる」だけの設定。アクションを変えたら持ち越さない
    if (old && old.action !== next.action && (next.options || []).some((o) => o === 'breed_only' || o === 'include_breed')) {
      next = { ...next, options: (next.options || []).filter((o) => o !== 'breed_only' && o !== 'include_breed') };
    }
    updateCostRaw(i, next);
  };
  return (
    <>
      {costs.length === 0 && (
        <div style={{ color: '#888', fontSize: 11, padding: '4px 0' }}>{noCostLabel || 'コストなし'}</div>
      )}
      {costs.map((c, i) => {
        // 位置サフィックス違い（evo_discard_top/_bottom/_select/_all 等）も同じ場所として
        // 扱えるよう、比較は常にベースコード（サフィックスを剥がしたもの）で行う。
        // ※ getActionVariant は POSITION_VARIANTS（このファイル下部でconst定義）を参照するため、
        //   モジュール読み込み時（top-level）には呼べない（TDZエラーで画面が真っ白になる）。
        //   ここ（コンポーネントのレンダー時＝モジュール読み込み完了後）で計算する
        const discardZoneBases = new Set(DISCARD_ZONE_MAP.map((z) => getActionVariant(z.action)?.base || z.action));
        const cActionBase = getActionVariant(c.action || '')?.base || (c.action || '');
        const isCommonCostAction = COMMON_COST_ACTIONS.some((a) => a.code === (c.action || ''))
          || c.action === 'move_to_breed'
          || discardZoneBases.has(cActionBase)
          || c.action === 'discard'
          || DECKPOS_COST_ACTIONS.some((a) => a.code === (c.action || ''))
          || PLACE_ACTION_CODES.has(c.action || '');
        // 「その他アクション」で辞書の discard（破棄する。エンジン未実装のプレースホルダー）
        // を選んだ直後（まだ場所未選択）も、この📥場所パネルを表示する入り口として扱う
        const isDiscardActive = discardZoneBases.has(cActionBase) || c.action === 'discard';
        // 「進化元」と「テイマー」はどちらも evo_discard 系を流用していてアクションの
        // ベースコードだけでは区別できないため、target も一致条件に加えて逆引きする
        // （target が無い場所=手札/デッキはアクションのみで一意に決まる）
        // 対象セクション側で「下/一番下」(_stack/_stack_bottom サフィックス)を付けても
        // 場所の判定が巻き戻らないよう、target 比較はサフィックスを剥がしたベースで行う
        // 「破棄」で対象を場所（自分の手札/デッキ等）にしたもの（action:'discard' + target own_deck:1 等）も
        // 📥場所のボタンを点灯させる（エンジンは _discardToLegacyStep / 手札破棄でそのまま処理する）
        const discardZoneFromTarget = c.action === 'discard'
          ? (COST_DISCARD_ZONE_OF_TARGET[splitStackSuffix((c.target || '').split(':')[0]).base] || '') : '';
        const activeDiscardZone = discardZoneFromTarget || DISCARD_ZONE_MAP.find((z) => {
          if ((getActionVariant(z.action)?.base || z.action) !== cActionBase) return false;
          if (z.target !== undefined && splitStackSuffix((c.target || '').split(':')[0]).base !== z.target) return false;
          // 進化元と重ねられているカードは同じアクションなので、from（fromZones）で見分ける
          if (z.fromZone ? !(c.fromZones || []).includes(z.fromZone) : (c.fromZones || []).includes('stacked_cards')) return false;
          return true;
        })?.code || '';
        // 「〇〇に置く」: PLACE_ZONE_MAP は各ゾーンのアクションコードが全て異なる
        // （place_on_security_top/place_under_tamer/place_under_digimon）ため、
        // 破棄のようなtarget逆引きは不要でアクションコードだけで一意に決まる
        const isPlaceActive = PLACE_ACTION_CODES.has(c.action || '');
        const activePlaceZone = PLACE_ZONE_MAP.find((z) => z.action === c.action)?.code || '';
        const isDeckPosAction = c.action === 'return_deck';
        // 位置バリアント対応（フラグ駆動+自動グループ化）は「その他」経由選択時のみ引き続き使う
        const { options: costActionOptions, flaggedBases: costFlaggedBases, autoGroupBases: costAutoGroupBases } = buildActionDisplay(dict.actions);
        const costCurVariant = getActionVariant(c.action || '');
        // 📥場所 フラグ判定用（hasFromZones。テイマーの下に置く等、辞書登録された新規
        // アクション向け）: まずアクションコード完全一致で辞書を引き、無ければ
        // 位置バリアントのベースコードでも引く（両対応）。
        // ※ 'place_on_security_top' のように、位置バリアントの一種ではないのに
        //   たまたま "_top" で終わるアクション名だと costCurVariant.base が
        //   実在しない 'place_on_security' になってしまうため、完全一致を優先する
        const costActionHasFlag = (flag: 'hasFromZones' | 'hasFaceOption'): boolean => {
          const exact = dict.actions.find((a) => a.code === (c.action || ''));
          if (exact?.[flag]) return true;
          const base = costCurVariant ? dict.actions.find((a) => a.code === costCurVariant!.base) : undefined;
          return !!base?.[flag];
        };
        const costIsFlaggedBaseDirect = costFlaggedBases.has(c.action || '');
        const costIsVariantOfFlagged = !!(costCurVariant && (costFlaggedBases.has(costCurVariant.base) || costAutoGroupBases.has(costCurVariant.base)));
        const costIsPositional = costIsFlaggedBaseDirect || costIsVariantOfFlagged;

        const costNormalizedActionValue = (() => {
          if (costIsFlaggedBaseDirect) return c.action || '';
          if (costCurVariant && costFlaggedBases.has(costCurVariant.base)) return costCurVariant.base;
          if (costCurVariant && costAutoGroupBases.has(costCurVariant.base)) return costCurVariant.base + '_top';
          return c.action || '';
        })();

        const costVariantOptions: SelectOption[] = (() => {
          if (!costIsPositional) return [];
          if (costIsFlaggedBaseDirect || (costCurVariant && costFlaggedBases.has(costCurVariant.base))) {
            return POSITION_VARIANTS.map((v) => ({ value: v.suffix, label: v.label }));
          }
          if (costCurVariant && costAutoGroupBases.has(costCurVariant.base)) {
            return POSITION_VARIANTS
              .filter((v) => dict.actions.some((a) => a.code === costCurVariant.base + v.suffix))
              .map((v) => ({ value: v.suffix, label: v.label }));
          }
          return [];
        })();
        const costCurrentSuffix = costCurVariant ? costCurVariant.suffix : '';

        function onCostActionChange(newCode: string) {
          const newIsFlaggedBase = costFlaggedBases.has(newCode);
          const newV = getActionVariant(newCode);
          const cur = c.action || '';
          const curV = getActionVariant(cur);
          const newBase = newIsFlaggedBase ? newCode : (newV ? newV.base : null);
          const curBase = curV ? curV.base : (costFlaggedBases.has(cur) ? cur : null);
          if (newBase && curBase && newBase === curBase) return;
          if (newIsFlaggedBase) {
            updateCost(i, { ...c, action: newCode + '_top' });
            return;
          }
          updateCost(i, { ...c, action: newCode });
        }
        function onCostVariantChange(newSuffix: string) {
          if (!newSuffix) return;
          const base = costIsFlaggedBaseDirect ? (c.action || '') : (costCurVariant ? costCurVariant.base : '');
          if (!base) return;
          updateCost(i, { ...c, action: base + newSuffix });
        }

        // 対象（TARGET_SELのL1/L2ボタン方式。アクションの対象と同じ体系）
        // 位置（本体/下/一番下）はカウント接尾辞(:1等)より前のbase側に付くので、
        // カウント分離の前にまずstackサフィックスを剥がす
        const cTgtRaw = (c.target || '').split(':')[0];
        const cTgtSuffix = (c.target || '').substring(cTgtRaw.length);
        const { base: cTgtBase, pos: cTgtStackPos } = splitStackSuffix(cTgtRaw);
        const cCurTgt = TARGET_SEL_CODE_TO_L1L2[cTgtBase] || { l1: '', l2: '' };
        // コストの対象では「プレイヤー/セキュリティ」を選択肢から除外（オプションは「バトルエリアのオプションを破棄することで」等で使う）。
        // 「最も多いプレイヤー」は専用の「何が多いか」選択肢(MOST_PLAYER_METRICS)を使う
        const cTgtL2Options = cCurTgt.l1 === 'most'
          ? MOST_PLAYER_METRICS
          : [
            ...(TARGET_SEL_L2[cCurTgt.l1] || []).filter((o) => !['player', 'security'].includes(o.code)),
            // 破棄: 「自分のデッキを1枚破棄することで」等、場所そのものを対象にする（手札/デッキ）
            ...(isDiscardActive ? (TARGET_SEL_L2_FROM_ZONES[cCurTgt.l1] || []).filter((o) => (COST_DISCARD_TGT_ZONES[cCurTgt.l1] || []).includes(o.code)) : []),
          ];
        const cHideCount = cTgtBase === 'self' || cTgtBase === 'self_card' || cTgtBase === 'same_target';
        // デジモン/テイマー本体のときだけ「本体/下/一番下」を選べる（進化元／テイマーの
        // 下の"既存の"カードを指す。self=このカード自身の下も含む）。
        // 「〇〇に置く」系アクション（place_under_tamer 等）は新しいカードを追加する側で
        // 既存スタック内カードを指す概念が無い（位置は📍位置/deckPositionで別途指定する）
        // ため、対象がテイマー等でもこの欄自体を出さない。
        // evo_discard系（破棄→進化元/テイマー）も同様の理由で出さない: エンジン側が
        // targetの_stack(_bottom)?サフィックスを無条件に剥がして無視するため
        // （実際の上から/下から/選んで/全てはaction.code側のサフィックスでのみ判定される。
        // js/effect-engine.js の evo_discard*ケース _edBaseCode 参照）
        const costActionIsEvoDiscardFamily = /^evo_discard/.test(getActionVariant(c.action || '')?.base || c.action || '');
        const showCostStackPos = !PLACE_ACTION_CODES.has(c.action || '') && !costActionIsEvoDiscardFamily
          && (cCurTgt.l1 === 'self' || cCurTgt.l2 === 'digimon' || cCurTgt.l2 === 'tamer');
        const setCostStackPos = (pos: StackPos) => updateCost(i, { ...c, target: joinStackSuffix(cTgtBase, pos) + cTgtSuffix });
        const setCostTgt = (l1: string, l2?: string) => {
          // OR選択中に他のL1/L2へ切り替えたら、自動設定していたtype絞り込みは持ち越さない
          const cCleared = cIsOrMode ? { conditions: (c.conditions || []).filter((cc) => cc.base !== 'cond_type') } : {};
          if (!l1) { updateCost(i, { ...c, ...cCleared, target: '' }); return; }
          // 〇〇に置く（進化元）: 対象「このカード」= place_under_self、それ以外のデジモン = place_under_digimon
          const evoAct = (activePlaceZone === 'evo_source' || activePlaceZone === 'self') ? { action: l1 === 'self' ? 'place_under_self' : 'place_under_digimon' } : {};
          if (l1 === 'self') { updateCost(i, { ...c, ...cCleared, ...evoAct, target: joinStackSuffix('self_card', cTgtStackPos) + cTgtSuffix }); return; }
          if (l1 === 'same_target') { updateCost(i, { ...c, ...cCleared, target: 'same_target' + cTgtSuffix }); return; }
          const useL2 = l2 || tgtKeepL2(cCurTgt.l1, cCurTgt.l2, l1) || (l1 === 'most' ? 'security' : 'digimon');
          const newBase = TARGET_SEL_L1L2_TO_CODE[l1 + ':' + useL2] || '';
          // 破棄の対象に場所（手札/デッキ）を選んだら、汎用の「破棄する」＋場所の対象で保存する
          // （例: 自分のデッキを1枚破棄 → action:'discard', target:'own_deck:1'）。枚数は対象の :N
          // セキュリティ: 位置（上/下/選んで/全て）はアクションの末尾（security_trash_top 等）。位置を選び直していればそのまま
          if (isDiscardActive && useL2 === 'security' && newBase) {
            const keepAct = cActionBase === 'security_trash' ? c.action : 'security_trash_top';
            updateCost(i, { ...c, ...cCleared, action: keepAct, target: newBase + (cTgtSuffix || ':1'), fromZones: undefined });
            return;
          }
          if (isDiscardActive && (COST_DISCARD_TGT_ZONES[l1] || []).includes(useL2) && newBase) {
            updateCost(i, { ...c, ...cCleared, action: 'discard', target: newBase + (cTgtSuffix || ':1'), fromZones: undefined });
            return;
          }
          // セキュリティから他の対象へ変えたら、破棄は既定（手札の破棄と同じ cost_discard）に戻す
          if (isDiscardActive && cActionBase === 'security_trash') {
            updateCost(i, { ...c, ...cCleared, action: 'cost_discard', target: newBase + cTgtSuffix, fromZones: undefined });
            return;
          }
          // 位置は「デジモン/テイマー」を維持したときだけ引き継ぐ（カード/オプション等に
          // 切り替えたら位置指定自体が無意味になるため破棄する）
          const keepPos = useL2 === 'digimon' || useL2 === 'tamer';
          updateCost(i, { ...c, ...cCleared, ...evoAct, target: joinStackSuffix(newBase, keepPos ? cTgtStackPos : '') + cTgtSuffix });
        };
        // デジモン/テイマーは複数選択可（対象・対象の条件と同じ操作感。両方選ぶと対象コードを
        // card+cond_typeフィルタに切り替える。「最も多いプレイヤー」等L2にdigimon/tamerが
        // 無いカテゴリでは常にfalseになるだけで無害）
        const cHasDigimonTamer = (cCurTgt.l1 === 'own' || cCurTgt.l1 === 'opp' || cCurTgt.l1 === 'other_own' || cCurTgt.l1 === 'both' || cCurTgt.l1 === 'both_other');
        const cIsOrMode = !!typeSelMulti(cCurTgt.l2, c.conditions || []);
        const cTypeChecked = cHasDigimonTamer ? typeSelOf(cCurTgt.l2, c.conditions || []) : [];
        const cExclusiveL2Options = cTgtL2Options.filter((o) => !TYPE_SEL_CODES.includes(o.code));
        const applyCostTypeSelection = (types: string[]) => {
          const r = typeSelApply(cCurTgt.l1, types, c.conditions || []);
          updateCost(i, { ...c, target: r.base ? r.base + cTgtSuffix : '', conditions: r.conds });
        };
        // 「下/一番下」を選んだときだけ、積まれているカードの裏表・種別で絞り込める
        // （例:「テイマーの下にある裏向きのカードを破棄する」コスト）。
        // 実体は c.conditions への cond_face_down/cond_face_up + cond_type の追加。
        // 裏表・種別はそれぞれ単独項目（同時に2種類を選ぶ意味は無い）なので、
        // 見た目は横並びの複数選択ボタンだが内部では各グループ排他で1件ずつ管理する
        const costFaceType = (c.conditions || []).reduce((acc: { face: string; type: string }, p) => {
          if (p.base === 'cond_face_down') acc.face = 'face_down';
          else if (p.base === 'cond_face_up') acc.face = 'face_up';
          else if (p.base === 'cond_type') acc.type = COST_STACK_TYPE_VALUE_TO_CODE[p.value || ''] || '';
          return acc;
        }, { face: '', type: '' });
        const costFaceTypeActive = [costFaceType.face, costFaceType.type].filter(Boolean);
        const toggleCostFaceType = (code: string, on: boolean) => {
          const opt = COST_STACK_FACE_TYPE_OPTS.find((o) => o.code === code);
          if (!opt) return;
          let next = (c.conditions || []).filter((p) =>
            opt.group === 'face' ? (p.base !== 'cond_face_down' && p.base !== 'cond_face_up') : p.base !== 'cond_type'
          );
          if (on) {
            next = opt.group === 'face'
              ? [...next, { base: code === 'face_down' ? 'cond_face_down' : 'cond_face_up' }]
              : [...next, { base: 'cond_type', value: COST_STACK_TYPE_CODE_TO_VALUE[code] }];
          }
          updateCost(i, { ...c, conditions: next });
        };

        // 置き場所「進化元」（このカードの下を含む）: 対象（置き先）と条件を紫の枠の中に出す
        const placeEvo = isPlaceActive && (activePlaceZone === 'evo_source' || activePlaceZone === 'self');
        // 〜の下に置く（進化元・テイマー・このカードの下）: 「① どこに置くか（置き先＝🎯対象＋置き先の条件＋位置/裏表）」と
        // 「② 何を置くか（置くカード＝📥どこから＋置くカードの条件＋枚数）」の2つにまとめる（12/12 ユーザー要望）
        const underBox = isPlaceActive && (placeEvo || UNDER_PLACE_ACTIONS.has(c.action || ''));
        // 選んだアクションで使わない欄は出さない（12/12 ユーザー要望）。アクション未選択なら値・対象・条件とも出さない。
        // 隠した欄に古いデータが残っているときだけ「［消す］」の1行を出す（黙って隠したまま保存しない）
        const cAct = c.action || '';
        const cHideTarget = !cAct || NO_TARGET_ACTIONS.has(cAct);
        const cHideValue = !cAct || COST_NO_VALUE_ACTIONS.has(cAct);
        const cHideConds = cHideTarget || /^security_trash/.test(cAct);
        const cLeftovers: { label: string; clear: Partial<CostStep> }[] = !cAct ? [] : [
          ...(cHideTarget && c.target ? [{ label: '対象「' + c.target + '」', clear: { target: '' } }] : []),
          ...(cHideValue && c.value !== undefined && c.value !== null && String(c.value) !== '' ? [{ label: '値「' + String(c.value) + '」', clear: { value: undefined } }] : []),
          ...(cHideConds && ((c.conditions || []).length > 0 || (c.conditionChain || []).length > 0) ? [{ label: '絞り込み条件', clear: { conditions: [], conditionChain: undefined } }] : []),
        ];
        // 破棄: 「誰の・どこから・位置・裏表・枚数」でまとめて選ぶ（読み取れない書き方なら今までの対象＋場所の選び方）
        const _cdState = isDiscardActive ? parseCostDiscard(c) : null;
        const costTargetJsx = _cdState ? (
          <CostDiscardPicker state={_cdState} onChange={(s) => updateCost(i, composeCostDiscard(c, s))}
            types={discardTypesOf(c.conditions)} onTypesChange={(t) => { const nc = withDiscardTypes(c.conditions, t); updateCost(i, { ...c, conditions: nc.length > 0 ? nc : undefined }); }} />
        ) : (
          <>
              {/* 対象（ボタン方式） */}
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{underBox ? '🎯 置き先（どのデジモン／テイマーの下に置くか）' : '対象'}</div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <MultiButtonGroup
                    options={tgtToggleOptions(cCurTgt.l1)}
                    values={tgtToggleValues(cCurTgt.l1)}
                    onToggle={(code, on) => setCostTgt(tgtToggleNextL1(cCurTgt.l1, code, on))}
                    accentColor="#b76e00"
                  />
                  <ButtonGroup
                    options={TARGET_SEL_L1_REST}
                    value={TGT_TOGGLE_L1.has(cCurTgt.l1) ? TARGET_SEL_NONE_ACTIVE : cCurTgt.l1}
                    onChange={(l1) => setCostTgt(l1)}
                    accentColor="#b76e00"
                  />
                </div>
                {cHasDigimonTamer && (
                  <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <MultiButtonGroup
                      options={typeSelOptions(cCurTgt.l1).filter((o) => cTgtL2Options.some((x) => x.code === o.code))}
                      values={cTypeChecked}
                      onToggle={(code, on) => applyCostTypeSelection(on ? [...cTypeChecked, code] : cTypeChecked.filter((t) => t !== code))}
                      accentColor="#b76e00"
                    />
                    {cExclusiveL2Options.length > 0 && (
                      <TargetL2Group
                        options={cExclusiveL2Options}
                        value={cTypeChecked.length === 0 ? cCurTgt.l2 : ''}
                        onChange={(l2) => setCostTgt(cCurTgt.l1, l2)}
                        l1={cCurTgt.l1}
                        accentColor="#b76e00"
                      />
                    )}
                  </div>
                )}
                {!cHasDigimonTamer && cTgtL2Options.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <ButtonGroup options={cTgtL2Options} value={cCurTgt.l2} onChange={(l2) => setCostTgt(cCurTgt.l1, l2)} accentColor="#b76e00" />
                  </div>
                )}
                {/* 破棄: 場所/位置/裏表（対象欄に統合。以前はアクション欄側にあったが、
                    「対象」で全て設定できるようにするため、対象の絞り込み系コントロールと
                    ここへまとめた。選んだ場所に応じて実アクションコードを切り替える */}
                {/* 対象＝自分/相手のセキュリティ: 位置（上/下/選んで/全て）。アクションの末尾で持つ（security_trash_top 等） */}
                {isDiscardActive && cCurTgt.l2 === 'security' && cActionBase === 'security_trash' && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                    <ButtonGroup
                      options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }, { code: 'all', label: '全て' }]}
                      value={(getActionVariant(c.action || '')?.suffix || '_top').replace(/^_/, '')}
                      onChange={(v) => { if (v) updateCost(i, { ...c, action: 'security_trash_' + v }); }}
                      accentColor="#b76e00"
                    />
                  </div>
                )}
                {isDiscardActive && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📥 場所（どこから破棄するか）</div>
                    <ButtonGroup
                      // セキュリティは🎯対象（自分/相手→セキュリティ）で選ぶので、ここには出さない
                      options={DISCARD_ZONE_MAP.filter((z) => z.code !== 'security').map((z) => ({ code: z.code, label: z.label }))}
                      value={activeDiscardZone}
                      onChange={(zoneCode) => {
                        if (zoneCode === activeDiscardZone) return; // 選び直し済みの位置指定を巻き戻さない
                        const z = DISCARD_ZONE_MAP.find((zz) => zz.code === zoneCode);
                        if (!z) return;
                        // 手札/デッキ: 対象を「自分の手札/デッキ」（相手/お互いを選んでいればその人の）にして汎用の破棄で保存する。
                        // 枚数は対象の :N（以前の deck_trash_top は value しか読まず、対象欄の枚数が効かなかった）
                        if (zoneCode === 'hand' || zoneCode === 'deck') {
                          const l1 = (COST_DISCARD_TGT_ZONES[cCurTgt.l1] || []).includes(zoneCode) ? cCurTgt.l1 : 'own';
                          const base = TARGET_SEL_L1L2_TO_CODE[l1 + ':' + zoneCode];
                          updateCost(i, { ...c, action: 'discard', target: base + (cTgtSuffix || ':1'), fromZones: undefined });
                          return;
                        }
                        // z.targetが無い場所（進化元/テイマー/手札/デッキ/リンクカード）では既存のtargetを
                        // そのまま維持する（「対象」欄で選んだ自分/相手を場所切替で巻き戻さないため）。
                        // fromZones は設定しない（📍位置ボタンで既に場所+位置を action コードへ
                        // エンコード済みのため、汎用の「セキュリティ/進化元の位置」パネルと二重表示になるのを防ぐ）
                        // 手札/デッキを対象にしていた場合、その対象は進化元/セキュリティ等では意味が無いので外す
                        const keepTgt = discardZoneFromTarget ? '' : c.target;
                        updateCost(i, { ...c, action: z.action, target: z.target || keepTgt, fromZones: z.fromZone ? [z.fromZone] : undefined });
                      }}
                      accentColor="#b76e00"
                    />
                    {(() => {
                      const z = DISCARD_ZONE_MAP.find((zz) => zz.code === activeDiscardZone);
                      return z?.warn ? (
                        <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>{z.warn}</div>
                      ) : null;
                    })()}
                    {/* 進化元/テイマー/セキュリティのときだけ、積まれたカードのどこから破棄するか選べる。
                        ※ 辞書側の hasPositionVariant フラグ（costIsPositional等）には依存しない。
                        DISCARD_ZONE_MAP はこのエディタ内で完結したハードコード機構であり、
                        辞書の設定状態に関わらず常に POSITION_VARIANTS 4種を出す。
                        これがevo_discard系の「上から/下から/選んで/全て」を決める唯一の実体
                        （エンジンはaction.codeのサフィックスだけを見る） */}
                    {(() => {
                      const zone = DISCARD_ZONE_MAP.find((zz) => zz.code === activeDiscardZone);
                      if (!zone?.hasPosition) return null;
                      const zoneBase = getActionVariant(zone.action)?.base || zone.action;
                      const curSuffix = getActionVariant(c.action || '')?.suffix || '';
                      return (
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 アクションにかかる位置</div>
                          <ButtonGroup
                            options={POSITION_VARIANTS.map((v) => ({ code: v.suffix, label: v.label }))}
                            value={curSuffix}
                            onChange={(suffix) => { if (!suffix) return; updateCost(i, { ...c, action: zoneBase + suffix }); }}
                            accentColor="#b76e00"
                          />
                        </div>
                      );
                    })()}
                    {/* 進化元/テイマー: 積まれたカードのうち裏向き/表向きのものだけを対象にするか
                        （place_under_tamer/place_under_digimon/deck_to_evo_bottomで裏向きに置かれた
                        カードを区別して破棄したい場合。cond_face_down/cond_face_up を conditions に
                        反映する */}
                    {(() => {
                      const zone = DISCARD_ZONE_MAP.find((zz) => zz.code === activeDiscardZone);
                      if (!zone?.hasFace) return null;
                      const faceConds = c.conditions || [];
                      const faceIdx = faceConds.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                      const faceVal = faceIdx !== -1 ? (faceConds[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                      return (
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                          <ButtonGroup
                            options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                            value={faceVal}
                            onChange={(v) => {
                              const next = faceConds.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                              if (v === 'down') next.push({ base: 'cond_face_down' });
                              else if (v === 'up') next.push({ base: 'cond_face_up' });
                              updateCost(i, { ...c, conditions: next });
                            }}
                            accentColor="#b76e00"
                          />
                        </div>
                      );
                    })()}
                  </div>
                )}
                {/* デジモン/テイマー本体のときだけ「本体/下/一番下」を選べる（進化元／テイマーの下のカードを指す） */}
                {showCostStackPos && (
                  <div style={{ marginTop: 4 }}>
                    <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>位置:</span>
                    <ButtonGroup options={STACK_POS_OPTIONS} value={cTgtStackPos} onChange={(v) => setCostStackPos(v as StackPos)} accentColor="#b76e00" />
                  </div>
                )}
                {/* 「下/一番下」のときだけ、積まれているカードの裏表・種別で絞り込める */}
                {showCostStackPos && cTgtStackPos !== '' && (
                  <div style={{ marginTop: 4 }}>
                    <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>裏表/種別:</span>
                    <MultiButtonGroup options={COST_STACK_FACE_TYPE_OPTS} values={costFaceTypeActive} onToggle={toggleCostFaceType} accentColor="#b76e00" />
                  </div>
                )}
                {!cHideCount && cCurTgt.l1 && (
                  <div style={{ marginTop: 4 }}>
                    <TargetCountField
                      suffix={cTgtSuffix}
                      onChange={(v) => updateCost(i, { ...c, target: joinStackSuffix(cTgtBase, cTgtStackPos) + v })}
                    />
                  </div>
                )}
                {(c.blindPick || blindPickApplies(c.target, c.fromZones, c.fromZoneOwner)) && (
                  <BlindPickField value={!!c.blindPick} onChange={(v) => updateCost(i, { ...c, blindPick: v || undefined })} />
                )}
              </div>
          </>
        );
        // 〇〇に置くの「アクションにかかる位置」「裏表」: 置き先（🎯対象）にかかるので、対象の条件の下に出す（12/12 ユーザー要望。効果側と同じ並び）
        const costPlacePosFaceJsx = isPlaceActive ? (
          <>
              {/* セキュリティ/テイマーのときだけ「上/下/下か上」を選べる */}
              {PLACE_ZONE_MAP.find((zz) => zz.code === activePlaceZone)?.hasPosition && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 アクションにかかる位置</div>
                  <ButtonGroup
                    options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '下か上' }]}
                    value={c.deckPosition || ''}
                    onChange={(v) => updateCost(i, { ...c, deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                    accentColor="#b76e00"
                  />
                </div>
              )}
              {/* セキュリティ/テイマーのときだけ「裏向き/表向き」を選べる */}
              {PLACE_ZONE_MAP.find((zz) => zz.code === activePlaceZone)?.hasFace && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                  <ButtonGroup
                    // 表向きは options:['face_up'] として明示的に保存する（エンジンは指定が無いと
                    // 従来通りの置き方をするため。セキュリティに表向きで置く等で使う）
                    options={[{ code: 'face_up', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                    value={(c.options || []).includes('face_down') ? 'face_down' : 'face_up'}
                    onChange={(v) => updateCost(i, { ...c, options: swapOpts(c.options, FACE_OPTS, v) })}
                    accentColor="#b76e00"
                  />
                </div>
              )}
          </>
        ) : null;
        // 「〇〇に置くか、〇〇に置くことで」: 置き先が2つ以上あるときは代替コスト（altCosts）で書く。
        // 置き先の欄に「OR条件」と出し、ここから置き先を足せるようにする（置くカードの設定は今のコストを写す）
        const orPlaceAlts = (c.altCosts || []).filter((ac) => PLACE_ACTION_CODES.has(ac.action || ''));
        // 置き先2以降で、②何を置くかが置き先1と同じ（＝置き先だけ OR）なら②は「置き先1と共通」とだけ出す
        const sharedPlaceCard = orPlace && underBox && !!orParent && UNDER_PLACE_ACTIONS.has(orParent.action || '')
          && samePlaceCard(c, orParent) && !(orSeparate && orSeparate[i]);
        // ②が置き先1と共通の置き先2以降は、置き先1の「① どこに置くか」の中に置き先の設定だけを出す（アクション・②・代わりのコストは出さない）
        const compactOr = sharedPlaceCard;
        // 置き先1側: 代わりのコストが全部「②共通の〜の下に置く」なら、①の中に置き先2以降を並べる
        const orInside = !orPlace && underBox && Array.isArray(c.altCosts) && c.altCosts.length > 0
          && c.altCosts.every((ac, j) => UNDER_PLACE_ACTIONS.has(ac.action || '') && samePlaceCard(ac, c) && !placeCardSeparate[`${i}-${j}`]);
        const sharedAltCount = underBox ? orPlaceAlts.filter((ac) => UNDER_PLACE_ACTIONS.has(ac.action || '') && samePlaceCard(ac, c)).length : 0;
        const costOrPlaceJsx = isPlaceActive ? (
          <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            {(orPlace || orPlaceAlts.length > 0) && (
              <span style={{ fontSize: 11, fontWeight: 'bold', color: '#e65100', background: '#fff3e0', border: '1px solid #ffb74d', borderRadius: 10, padding: '1px 8px' }}>
                {orPlace ? `OR条件：上の置き先の代わりに、ここ（置き先${i + 2}）に置いてもよい${compactOr ? '（置くカードは置き先1と共通）' : ''}`
                  : `OR条件：ここ（置き先1）か、${orInside ? '下' : '下の「代わりのコスト」'}の置き先${orPlaceAlts.length >= 2 ? '2〜' + (orPlaceAlts.length + 1) : '2'}のどちらかに置く${sharedAltCount > 0 ? '（② 何を置くか は共通）' : ''}`}
              </span>
            )}
            {compactOr && onOrSeparate && (
              <button
                type="button"
                onClick={() => onOrSeparate(i)}
                style={{ border: '1px solid #bbb', background: 'white', borderRadius: 4, padding: '1px 8px', cursor: 'pointer', fontSize: 11, color: '#555' }}
              >
                この置き先だけ別のカードにする
              </button>
            )}
            {!orPlace && (
              <button
                type="button"
                onClick={() => updateCost(i, { ...c, altCosts: [...(c.altCosts || []), { ...c, altCosts: undefined }] })}
                style={{ border: '1px dashed #e65100', color: '#e65100', background: 'white', borderRadius: 4, padding: '2px 10px', cursor: 'pointer', fontSize: 11 }}
                title="「〇〇に置くか、〇〇に置くことで」。今のコストを写した代わりのコストを足すので、置き場所・置き先・位置・裏表を変えてください"
              >
                ＋ OR条件で置き先を追加（〇〇に置くか、〇〇に置く）
              </button>
            )}
          </div>
        ) : null;
        // 代わりのコスト一覧（orInside のときは①の中、それ以外は下の「代わりに別のコストでも支払える」の中に出す）
        const altCostsEditorJsx = Array.isArray(c.altCosts) && c.altCosts.length > 0 ? (
          <CostListEditor
            dict={dict}
            costs={c.altCosts}
            indexOffset={i + 1}
            orPlace={isPlaceActive}
            orParent={isPlaceActive ? c : undefined}
            orSeparate={Object.fromEntries((c.altCosts || []).map((_, j) => [j, !!placeCardSeparate[`${i}-${j}`]]))}
            onOrSeparate={(j) => setPlaceCardSeparate((s) => ({ ...s, [`${i}-${j}`]: true }))}
            updateCost={(j, ac) => {
              const next = (c.altCosts || []).slice();
              next[j] = ac;
              updateCost(i, { ...c, altCosts: next });
            }}
            addCost={() => updateCost(i, { ...c, altCosts: [...(c.altCosts || []), { action: '' }] })}
            removeCost={(j) => updateCost(i, { ...c, altCosts: (c.altCosts || []).filter((_, idx) => idx !== j) })}
            noCostLabel="代替コストなし"
          />
        ) : null;
        // 条件ごとに枚数を分ける。〜の下に置くでは「② 何を置くか」の枠の中に出す（置くカードを分けるため）
        const costGroupsJsx = (
          <>
                {/* 条件ごとに枚数を分ける（ルールの「条件ごとに枚数を分ける」と同じ。cost[].designated_groups）
                    例:「自分の手札の『エクスブイモン』と『スティングモン』1枚ずつをデッキの下に戻すことで」 */}
                {(() => {
                  const groups = c.designatedGroups || [];
                  const on = groups.length > 0;
                  const setGroups = (next: DesignatedGroup[] | undefined) => updateCost(i, { ...c, designatedGroups: next && next.length > 0 ? next : undefined });
                  const updGroup = (gi: number, patch: Partial<DesignatedGroup>) => setGroups(groups.map((g, k) => (k === gi ? { ...g, ...patch } : g)));
                  return (
                    <div style={{ marginTop: 6, padding: 6, background: '#fdf6ec', border: '1px solid #f0d9a8', borderRadius: 4 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'bold', color: '#946200' }}>
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={(e) => setGroups(e.target.checked
                            ? [{ conditions: [], conditionsOp: 'and', count: 1 }, { conditions: [], conditionsOp: 'and', count: 1 }]
                            : undefined)}
                        />
                        条件ごとに枚数を分ける（例:「エクスブイモン」と「スティングモン」1枚ずつ）
                      </label>
                      {on && (
                        <div style={{ marginTop: 6 }}>
                          <div style={{ fontSize: 10, color: '#c62828', marginBottom: 4 }}>
                            ⚠ エンジンが対応しているのはアクション「デッキに戻す」（手札/トラッシュから）だけです。ONの間は、各グループの条件と枚数で選びます{underBox ? '（上の「置くカードの条件」は全グループ共通の条件、下の「枚数（置くカードの枚数）」は使いません）' : '（上の「コスト対象の絞り込み」は全グループ共通の条件、対象の枚数は使いません）'}
                          </div>
                          {groups.map((g, gi) => (
                            <div key={gi} style={{ marginBottom: 6, paddingBottom: 6, borderBottom: gi < groups.length - 1 ? '1px dashed #f0d9a8' : 'none' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
                                <span style={{ fontSize: 11, fontWeight: 'bold', color: '#666' }}>グループ（{gi + 1}）</span>
                                <span style={{ fontSize: 10, color: '#666' }}>枚数:</span>
                                <input
                                  type="number" min={1}
                                  value={g.count === undefined || g.count === null ? '' : String(g.count)}
                                  onChange={(e) => updGroup(gi, { count: e.target.value === '' ? undefined : Number(e.target.value) })}
                                  style={{ width: 50, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                                />
                                {groups.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() => setGroups(groups.filter((_, k) => k !== gi))}
                                    style={{ marginLeft: 'auto', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                              <ConditionsHybridEditor
                                conditions={g.conditions || []}
                                onChange={(next) => updGroup(gi, { conditions: next })}
                                dict={dict}
                                title="このグループの条件"
                                hint="（例: 名称＝エクスブイモン）"
                                theme="action"
                                defaultSubject=""
                                showSubjectSelector={false}
                                multiType={true}
                                conditionsOp={g.conditionsOp || 'and'}
                                onConditionsOpChange={(op) => updGroup(gi, { conditionsOp: op })}
                              />
                            </div>
                          ))}
                          <button
                            type="button"
                            onClick={() => setGroups([...groups, { conditions: [], conditionsOp: 'and', count: 1 }])}
                            style={{ border: '1px dashed #946200', color: '#946200', background: 'white', borderRadius: 4, padding: '2px 10px', cursor: 'pointer', fontSize: 11 }}
                          >
                            ＋ グループを追加
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })()}
          </>
        );
        const costCondsJsx = (
          <>
              {/* === コスト対象の絞り込み条件（発動条件と同じConditionsHybridEditorを再利用） ===
                  裏向き/表向き(cond_face_down/up)は上の「対象」欄の🂠裏表クイックトグルで管理する
                  ため、ここには表示しない（同じconditions配列に書き込まれるが、このパネルの
                  表示・編集対象からは除外し、他の条件を編集してもそのまま保持する） */}
              <div style={{ marginTop: 6 }}>
                {/* よく使う状態（クイックチェックボックス）: アクションの対象の条件と同じパターン */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginBottom: 6, padding: '4px 6px', background: 'white', borderRadius: 3, border: '1px solid #b2dfdb' }}>
                  {[
                    { code: 'cond_self_rest',   label: 'レスト状態' },
                    { code: 'cond_self_active', label: 'アクティブ状態' },
                  ].map((f) => {
                    const checked = (c.conditions || []).some((cc) => cc.base === f.code);
                    return (
                      <label key={f.code} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer', userSelect: 'none' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const cur = c.conditions || [];
                            if (e.target.checked) { if (!checked) updateCost(i, { ...c, conditions: [...cur, { base: f.code, value: '' }] }); }
                            else updateCost(i, { ...c, conditions: cur.filter((cc) => cc.base !== f.code) });
                          }}
                          style={{ margin: 0 }}
                        />
                        {f.label}
                      </label>
                    );
                  })}
                </div>
                {/* コスト対象の絞り込み条件チェーン: 1条件ずつ追加し、2個目以降は直前との関係を
                    AND/ORで選ぶ（デッキ検索等のグループ条件チェーンと同じ「ANDがORより優先」＝
                    OR区切りでAND区間をまとめる積和評価）。例:「Lv4以下」→[AND]→「名前クロノモン」
                    →[OR]→「特徴TS」 = (Lv4以下 AND 名前クロノモン) OR 特徴TS
                    レスト状態/裏表（cond_self_rest等・isRefFaceCond）はc.conditionsに残し、
                    このチェーンには含めない（上のクイックチェックボックス/🂠裏表で管理） */}
                {(() => {
                  const isCommonCostCond = (base: string) => isRefFaceCond(base) || base === 'cond_self_rest' || base === 'cond_self_active';
                  const commonConds = (c.conditions || []).filter((cc) => isCommonCostCond(cc.base));
                  const legacyPairs = (c.conditions || []).filter((cc) => !isCommonCostCond(cc.base));
                  return (
                    <ConditionChainField
                      chain={c.conditionChain}
                      legacyPairs={legacyPairs}
                      legacyOp={c.conditionsOp}
                      onChainChange={(next) => updateCost(i, { ...c, conditionChain: next, conditions: commonConds })}
                      dict={dict}
                      titleBase={underBox ? '置き先の条件' : 'コスト対象の絞り込み'}
                      theme="action"
                      extraProps={{ defaultSubject: '', showSubjectSelector: false, multiType: true, allowSameLv: true, targetL2: cCurTgt.l2 as 'digimon' | 'tamer' | 'card' | '' }}
                      commonConditions={commonConds.filter((cc) => !isRefFaceCond(cc.base))}
                      onCommonConditionsChange={(next) => updateCost(i, { ...c, conditions: [...commonConds.filter((cc) => isRefFaceCond(cc.base)), ...next] })}
                    />
                  );
                })()}
                {!underBox && costGroupsJsx}
                {/* 進化元/テイマーの下から破棄するコスト専用: 上の「コスト対象の絞り込み」は
                    破棄されるカード自体（裏向き・Lv等）の条件。こちらは「どのデジモン/テイマーの
                    進化元（下のカード）から破棄するか」というコンテナ側の条件 → cost[].filter */}
                {costActionIsEvoDiscardFamily && cCurTgt.l1 !== 'self' && cCurTgt.l1 !== 'same_target' && (
                  <div style={{ marginTop: 6 }}>
                    <ConditionChainField
                      chain={c.containerFilterChain}
                      legacyPairs={[]}
                      onChainChange={(next) => updateCost(i, { ...c, containerFilterChain: next })}
                      dict={dict}
                      titleBase="進化元を持つデジモン/テイマーの条件"
                      theme="action"
                      accentColor="#b76e00"
                      extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
                      commonConditions={c.containerFilter}
                      onCommonConditionsChange={(next) => updateCost(i, { ...c, containerFilter: next })}
                    />
                    <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                      例:「特徴『バグラ軍』を持つ自分のデジモンの進化元を2枚破棄」の“バグラ軍”はここに入れる
                      （上の「コスト対象の絞り込み」は破棄されるカード側の条件になる）
                    </div>
                  </div>
                )}
              </div>
          </>
        );
        // 値（枚数）。〜の下に置くでは「② 何を置くか」の枠の中に出す
        const costValueJsx = (
          <>
            {/* 値: action:'evolve' のときは通常の値入力の代わりに「コスト増減」UIを出す
                （block.action側の登場/進化と同じ操作感。「コストを支払わず」は上の
                「アクション」ラベル隣に移設済み）。
                ※ コスト増減はエンジン実装済み（case 'evolve'がstep.valueを進化コストへ加算） */}
            {c.action === 'evolve' ? (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>💰 コスト増減</div>
                {(() => {
                  const isFixed = c.fixedCost !== undefined;
                  const raw = c.value;
                  const isPlaceholder = raw === '-' || raw === '+';
                  const num = raw === undefined || raw === '' || isPlaceholder ? undefined : Number(raw);
                  const sign: 'plus' | 'minus' | '' = isPlaceholder
                    ? (raw === '-' ? 'minus' : 'plus')
                    : (num === undefined || isNaN(num) || num === 0 ? '' : (num > 0 ? 'plus' : 'minus'));
                  const magnitude = isFixed
                    ? String(c.fixedCost)
                    : (num === undefined || isNaN(num) ? '' : String(Math.abs(num)));
                  const applyValue = (nextSign: 'plus' | 'minus' | 'fixed', nextMagnitudeStr: string) => {
                    if (nextSign === 'fixed') {
                      updateCost(i, { ...c, fixedCost: nextMagnitudeStr === '' ? '' : Number(nextMagnitudeStr), value: undefined });
                      return;
                    }
                    const m = nextMagnitudeStr === '' ? undefined : Number(nextMagnitudeStr);
                    if (m === undefined || isNaN(m) || m === 0) {
                      updateCost(i, { ...c, value: nextSign === 'minus' ? '-' : '+', fixedCost: undefined });
                      return;
                    }
                    updateCost(i, { ...c, value: nextSign === 'minus' ? -m : m, fixedCost: undefined });
                  };
                  const mode: 'plus' | 'minus' | 'fixed' | '' = isFixed ? 'fixed' : sign;
                  return (
                    <div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <ButtonGroup
                          options={[{ code: 'minus', label: '減' }, { code: 'plus', label: '増' }, { code: 'fixed', label: '指定（完全一致）' }]}
                          value={mode}
                          onChange={(v) => applyValue((v || 'minus') as 'plus' | 'minus' | 'fixed', magnitude)}
                          accentColor="#b76e00"
                        />
                        <input
                          type="text"
                          value={magnitude}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v !== '' && !/^\d+$/.test(v)) return;
                            applyValue(mode === 'fixed' ? 'fixed' : (sign === 'plus' ? 'plus' : 'minus'), v);
                          }}
                          placeholder={isFixed ? 'コスト（例: 2）' : '空欄可'}
                          style={{ width: 150 }}
                        />
                      </div>
                      {isFixed && (
                        <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                          「進化コスト{magnitude || 'N'}で進化できる」（元の進化コストに関係なくこの値を支払う）
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            ) : _cdState ? null : (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{underBox ? '枚数（置くカードの枚数）' : '値'}</div>
                <input
                  type="text"
                  value={c.value === undefined ? '' : String(c.value)}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '') updateCost(i, { ...c, value: undefined });
                    else if (/^\d+$/.test(v)) updateCost(i, { ...c, value: Number(v) });
                    else updateCost(i, { ...c, value: v });
                  }}
                  placeholder="値（枚数等）"
                  style={{ width: 160, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                />
                {/* 値の数え方（効果の値と同じボタン）: 指定なし / 全て / 完全一致 / 〜まで / 〜なるまで */}
                <div style={{ marginTop: 4 }}>
                  <ButtonGroup
                    options={[{ code: '', label: '指定なし' }, { code: 'all', label: '全て' }, { code: 'exact', label: '完全一致' }, { code: 'up_to', label: '〜まで' }, { code: 'until', label: '〜なるまで' }]}
                    value={c.valueMode || ''}
                    onChange={(v) => updateCost(i, { ...c, valueMode: (v || undefined) as 'all' | 'exact' | 'up_to' | 'until' | undefined })}
                    accentColor="#b76e00"
                  />
                </div>
              </div>
            )}
          </>
        );
        // 進化させる: アクション欄の「進化」と同じ紫の枠で、① 進化させるデジモン → ② 進化先のカード の順に選ぶ（1/1 ユーザー要望）
        const evolveBox = cAct === 'evolve';
        // コストを支払わず・進化条件を無視して
        const costFlagsJsx = (
          <>
                {/* action:'evolve' / 'summon': コストを支払わずに進化/登場させる */}
                {(c.action === 'evolve' || c.action === 'summon') && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                    <input
                      type="checkbox"
                      checked={!!c.costFree}
                      onChange={(e) => updateCost(i, { ...c, costFree: e.target.checked })}
                    />
                    コストを支払わず
                  </label>
                )}
                {c.action === 'evolve' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                    <input
                      type="checkbox"
                      checked={!!c.ignoreEvolveCondition}
                      onChange={(e) => updateCost(i, { ...c, ignoreEvolveCondition: e.target.checked || undefined })}
                    />
                    進化条件を無視して
                  </label>
                )}
          </>
        );
        // 📥場所（どこから）と位置。進化させるでは②の枠の中に出す
        const costFromJsx = (
          <>
              {/* 📥場所: 辞書の hasFromZones=true なアクション（例:「テイマーの下に置く」）
                  選択時、および「進化させる」(evolve。登場/使用/リンクと同じくビルトインの
                  取得元エリア持ちアクション。BUILTIN_FROM_ZONE_ACTIONS参照)選択時に表示。
                  破棄ボタン(DISCARD_ZONE_MAP)とは独立した汎用機構。
                  「〇〇に置く」(isPlaceActive)専用の📥場所パネルと辞書側hasFromZonesが
                  両方満たされるアクション（place_on_security_top等）では二重表示になって
                  しまうため、isPlaceActive中はこちらを出さない */}
              {(() => {
                // 破棄は専用の「📥 場所（どこから破棄するか）」で設定するので出さない（二重表示になる）
                if (isPlaceActive || isDiscardActive || (!costActionHasFlag('hasFromZones') && c.action !== 'evolve' && c.action !== 'summon')) return null;
                const zones = c.fromZones || [];
                const op = c.fromZonesOp || 'or';
                const toggleZone = (code: string) => {
                  const next = zones.includes(code) ? zones.filter((z) => z !== code) : [...zones, code];
                  updateCost(i, { ...c, fromZones: next });
                };
                return (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{evolveBox ? (c.evolveInto === 'self_card' ? '📥 このカードがある場所' : '📥 どこから') : '📥 場所'}</div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {FROM_ZONES.map((z) => {
                        const active = zones.includes(z.code);
                        return (
                          <button
                            key={z.code}
                            type="button"
                            onClick={() => toggleZone(z.code)}
                            style={{
                              padding: '3px 9px', borderRadius: 5,
                              border: active ? '2px solid #1a4f8a' : '1px solid #bbb',
                              background: active ? '#1a4f8a' : '#f5f5f5',
                              color: active ? '#fff' : '#333',
                              fontWeight: active ? 'bold' : 'normal',
                              cursor: 'pointer', fontSize: 11,
                            }}
                          >
                            {z.label}
                          </button>
                        );
                      })}
                    </div>
                    {c.action === 'evolve' && zones.some((z) => z !== 'hand' && z !== 'trash') && (
                      <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                        ⚠ エンジン未対応: 「進化させる」で使える場所は手札とトラッシュだけです（他は保存はできますが動作しません）
                      </div>
                    )}
                    {zones.length >= 2 && (
                      <div style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                        <span style={{ color: '#666' }}>結合:</span>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                          <input type="radio" name={`costFromZonesOp_${i}`} checked={op === 'or'} onChange={() => updateCost(i, { ...c, fromZonesOp: 'or' })} style={{ margin: 0 }} />
                          OR（いずれか）
                        </label>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                          <input type="radio" name={`costFromZonesOp_${i}`} checked={op === 'and'} onChange={() => updateCost(i, { ...c, fromZonesOp: 'and' })} style={{ margin: 0 }} />
                          AND（全て）
                        </label>
                      </div>
                    )}
                    {c.evolveInto !== 'self_card' && zones.some((z) => z !== 'evo_source' && z !== 'stacked_cards' && z !== 'linked') && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 誰の場所か</div>
                        <ButtonGroup
                          options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                          value={c.fromZoneOwner || ''}
                          onChange={(v) => updateCost(i, { ...c, fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                          accentColor="#1a4f8a"
                        />
                      </div>
                    )}
                    {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                      <EvoSourceOwnerPicker label={zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの対象' : '進化元の対象'} owner={c.evoSourceOwner} zoneOwner={c.fromZoneOwner} cardType={c.evoSourceCardType} accent="#1a4f8a"
                        onChange={(p) => updateCost(i, { ...c, ...p })}
                        holder={{ pairs: c.evoHolderFilter, chain: c.evoHolderFilterChain, dict, onChange: (p) => updateCost(i, { ...c, ...p }) }}
                        position={{ label: zones.includes('stacked_cards') ? '重ねられているカードの位置' : '進化元の位置', value: c.evoSourcePosition, onChange: (v) => updateCost(i, { ...c, evoSourcePosition: v }) }} />
                    )}
                    {zones.includes('linked') && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>リンクカードの対象</div>
                        <ButtonGroup
                          options={[{ code: '', label: '指定なし' }, { code: 'self', label: 'このデジモン' }, { code: 'other', label: '他のデジモン' }]}
                          value={c.linkedOwner || ''}
                          onChange={(v) => updateCost(i, { ...c, linkedOwner: (v || undefined) as 'self' | 'other' | undefined })}
                          accentColor="#1a4f8a"
                        />
                        {c.linkedOwner === 'other' && (
                          <div style={{ marginTop: 4 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 自分/相手</div>
                            <ButtonGroup
                              options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                              value={c.fromZoneOwner || ''}
                              onChange={(v) => updateCost(i, { ...c, fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                              accentColor="#1a4f8a"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}
              {/* 場所に「セキュリティ」/「進化元」/「重ねられているカード」を含む場合のみ:
                  積み重ね順の上/下どちらから見るか（isPlaceActive中は901行目付近の専用パネルと
                  二重表示になるためこちらは出さない） */}
              {!isPlaceActive && ((c.fromZones || []).includes('security') || (c.fromZones || []).includes('evo_source') || (c.fromZones || []).includes('stacked_cards') || (c.fromZones || []).includes('deck')) && (
                <div style={{ marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {(c.fromZones || []).includes('deck') && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 デッキの位置</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                        value={c.deckSourcePosition || ''}
                        onChange={(v) => updateCost(i, { ...c, deckSourcePosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                  {(c.fromZones || []).includes('security') && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 セキュリティの位置</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                        value={c.securityPosition || ''}
                        onChange={(v) => updateCost(i, { ...c, securityPosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                </div>
              )}
          </>
        );
        const hasEvoBaseCond = (pairs?: ConditionPair[], chain?: CostStep['containerFilterChain']) => (pairs || []).some((p) => p.base) || (chain || []).some((e) => e.conditions.some((p) => p.base));
        // ①の条件だけで②の条件が空だと、エンジンは①の条件を進化先のカードの条件として読む。そのため①に条件を入れたとき、
        // ②が空なら「タイプ：デジモン」を入れておく（BT7-111 と同じ形）
        const updateEvoBase = (patch: Partial<CostStep>) => {
          const n = { ...c, ...patch };
          if (hasEvoBaseCond(n.containerFilter, n.containerFilterChain) && !hasEvoBaseCond(n.fromFilter, n.fromFilterChain)) n.fromFilter = [{ base: 'cond_type', value: 'デジモン' }];
          updateCost(i, n);
        };
        const costEvolveJsx = evolveBox ? (
          <div style={EVO_BOX_STYLE}>
            <div style={EVO_BOX_TITLE_STYLE}>🟪 進化させる</div>
            <div style={UNDER_SUB_BOX_STYLE}>
              <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>① 進化させるデジモン（進化元になる側・数・条件）</div>
              {costTargetJsx}
              {cCurTgt.l1 === 'same_target' && (
                <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>そのデジモン＝「〜したとき」のデジモン（アタックしたデジモン等）</div>
              )}
              {(cCurTgt.l1 !== 'self' || hasEvoBaseCond(c.containerFilter, c.containerFilterChain)) && (
                <ConditionChainField
                  chain={c.containerFilterChain}
                  legacyPairs={[]}
                  onChainChange={(next) => updateEvoBase({ containerFilterChain: next })}
                  dict={dict}
                  titleBase="進化させるデジモンの条件"
                  theme="action"
                  accentColor="#b76e00"
                  extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
                  commonConditions={c.containerFilter}
                  onCommonConditionsChange={(next) => updateEvoBase({ containerFilter: next })}
                />
              )}
            </div>
            <div style={UNDER_SUB_BOX_STYLE}>
              <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>② 進化先のカード（どこから・条件・コスト）</div>
              <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 10, color: '#555' }}>進化先:</span>
                <ButtonGroup
                  options={[{ code: '', label: '取得元から選ぶ' }, { code: 'self_card', label: 'このカード' }]}
                  value={c.evolveInto || ''}
                  onChange={(v) => updateCost(i, { ...c, evolveInto: v === 'self_card' ? 'self_card' : undefined })}
                  accentColor="#b76e00"
                />
              </div>
              {costFromJsx}
              {(c.evolveInto !== 'self_card' || hasEvoBaseCond(c.fromFilter, c.fromFilterChain)) && (
                <ConditionChainField
                  chain={c.fromFilterChain}
                  legacyPairs={[]}
                  legacyOp={c.fromFilterOp}
                  onChainChange={(next) => updateCost(i, { ...c, fromFilterChain: next })}
                  dict={dict}
                  titleBase="進化先のカードの条件"
                  theme="action"
                  accentColor="#b76e00"
                  extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
                  commonConditions={c.fromFilter}
                  onCommonConditionsChange={(next) => updateCost(i, { ...c, fromFilter: next })}
                />
              )}
              {/* 前の形（condition）で「または」を使ったもの等、②へ移せなかった条件が残っているときだけ出す */}
              {((c.conditions || []).length > 0 || (c.conditionChain || []).length > 0) && costCondsJsx}
              <div style={{ marginTop: 6, display: 'flex', gap: 12, flexWrap: 'wrap' }}>{costFlagsJsx}</div>
              {(!c.costFree || (c.value !== undefined && c.value !== '') || c.fixedCost !== undefined) && costValueJsx}
            </div>
          </div>
        ) : null;
        return (
          <div key={i} style={{ marginBottom: 6, padding: 6, border: compactOr ? '1px dashed #e65100' : '1px solid #ffe0b2', borderRadius: 4, background: compactOr ? '#fffaf3' : '#fffbe6' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ fontSize: 11, color: compactOr ? '#e65100' : '#b76e00', fontWeight: 'bold' }}>{compactOr ? `OR（または）置き先${i + 2}` : `コスト${indexOffset + i + 1}${labelSuffix}`}</div>
              <button
                onClick={() => removeCost(i)}
                style={{ padding: '0 8px', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, height: 22 }}
              >
                ✕
              </button>
            </div>
            {/* アクション（よく使うコストアクション + 破棄(場所) + デッキに戻す/セキュリティに置く(位置) + その他） */}
            <div style={{ marginTop: 4 }}>
              {/* 置き先2以降（②共通）は置き先の設定だけ出す: アクションのボタン列は出さない（〇〇に置くのまま） */}
              {!compactOr && (<>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 2 }}>
                <div style={{ fontSize: 10, color: '#555' }}>アクション</div>
                {!evolveBox && costFlagsJsx}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {COMMON_COST_ACTIONS.map((a) => {
                  const active = c.action === a.code || (a.code === 'battle_area_make' && c.action === 'move_to_breed');
                  return (
                    <button
                      key={a.code}
                      type="button"
                      onClick={() => updateCost(i, { ...c, action: active ? '' : a.code })}
                      style={{
                        padding: '3px 9px', borderRadius: 5,
                        border: active ? '2px solid #b76e00' : '1px solid #bbb',
                        background: active ? '#b76e00' : '#f5f5f5',
                        color: active ? '#fff' : '#333',
                        fontWeight: active ? 'bold' : 'normal',
                        cursor: 'pointer', fontSize: 11,
                      }}
                    >
                      {a.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => {
                    if (isDiscardActive) { updateCost(i, { ...c, action: '' }); return; } // もう1回押すと解除
                    // 何も選んでいない状態から「どこから・誰の」を選ぶ（CostDiscardPicker）。前のアクションの対象・値は持ち越さない
                    updateCost(i, { ...c, action: 'discard', target: '', value: undefined, fromZones: undefined });
                  }}
                  style={{
                    padding: '3px 9px', borderRadius: 5,
                    border: isDiscardActive ? '2px solid #b76e00' : '1px solid #bbb',
                    background: isDiscardActive ? '#b76e00' : '#f5f5f5',
                    color: isDiscardActive ? '#fff' : '#333',
                    fontWeight: isDiscardActive ? 'bold' : 'normal',
                    cursor: 'pointer', fontSize: 11,
                  }}
                >
                  破棄
                </button>
                {DECKPOS_COST_ACTIONS.map((a) => {
                  const active = c.action === a.code;
                  return (
                    <button
                      key={a.code}
                      type="button"
                      onClick={() => updateCost(i, { ...c, action: active ? '' : a.code })}
                      style={{
                        padding: '3px 9px', borderRadius: 5,
                        border: active ? '2px solid #b76e00' : '1px solid #bbb',
                        background: active ? '#b76e00' : '#f5f5f5',
                        color: active ? '#fff' : '#333',
                        fontWeight: active ? 'bold' : 'normal',
                        cursor: 'pointer', fontSize: 11,
                      }}
                    >
                      {a.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => {
                    if (isPlaceActive) { updateCost(i, { ...c, action: '' }); return; } // もう1回押すと解除
                    const z = PLACE_ZONE_MAP.find((zz) => zz.code === 'security')!;
                    updateCost(i, { ...c, action: z.action, target: z.target || '' });
                  }}
                  style={{
                    padding: '3px 9px', borderRadius: 5,
                    border: isPlaceActive ? '2px solid #b76e00' : '1px solid #bbb',
                    background: isPlaceActive ? '#b76e00' : '#f5f5f5',
                    color: isPlaceActive ? '#fff' : '#333',
                    fontWeight: isPlaceActive ? 'bold' : 'normal',
                    cursor: 'pointer', fontSize: 11,
                  }}
                >
                  〇〇に置く
                </button>
              </div>
              </>)}
              {/* 〇〇に置く: 場所ボタン（セキュリティ/テイマー/バトルエリア。
                  選んだ場所に応じて実アクションコード・対象を切り替える） */}
              {isPlaceActive && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🎯 置き場所（どこに置くか）</div>
                  {/* 「このカード」は置き場所「進化元」＋対象「このカード」で表す（置き場所ボタンには出さない） */}
                  <ButtonGroup
                    options={PLACE_ZONE_MAP.filter((z) => z.code !== 'self').map((z) => ({ code: z.code, label: z.label }))}
                    value={activePlaceZone === 'self' ? 'evo_source' : activePlaceZone}
                    onChange={(zoneCode) => {
                      if (zoneCode === activePlaceZone || (zoneCode === 'evo_source' && activePlaceZone === 'self')) return; // 選び直し済みの位置/裏表/場所を巻き戻さない
                      const z = PLACE_ZONE_MAP.find((zz) => zz.code === zoneCode);
                      if (!z) return;
                      // 〜の下に置くどうし（進化元⇔テイマー）は「② 何を置くか」の意味が同じなので📥どこからも残す
                      // （「〇〇に置くか、〇〇に置く」で置き先2の置き場所を変えても、置き先1と共通の②が消えないように）
                      const keepFrom = UNDER_PLACE_ACTIONS.has(c.action || '') && UNDER_PLACE_ACTIONS.has(z.action);
                      updateCost(i, { ...c, action: z.action, target: z.target || '', deckPosition: undefined, options: [], fromZones: keepFrom ? c.fromZones : [] });
                    }}
                    accentColor="#b76e00"
                  />
                  {(() => {
                    const z = PLACE_ZONE_MAP.find((zz) => zz.code === activePlaceZone);
                    return z?.warn ? (
                      <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>{z.warn}</div>
                    ) : null;
                  })()}
                  {/* 置き場所「進化元」（このカード含む）: 紫の枠に「どのカードの進化元の下か（対象＋条件）」と「どこから置くか」をまとめる */}
                  <div style={underBox && !compactOr ? EVO_BOX_STYLE : undefined}>
                  {underBox && (
                    <>
                      {!compactOr && <div style={EVO_BOX_TITLE_STYLE}>🟪 {placeEvo ? '進化元の下に置く' : activePlaceZone === 'tamer' ? 'テイマーの下に置く' : '〜の下に置く'}</div>}
                      <div style={compactOr ? { marginTop: 4 } : UNDER_SUB_BOX_STYLE}>
                        <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>{compactOr ? `${placeEvo ? '進化元' : activePlaceZone === 'tamer' ? 'テイマー' : ''}の下に置く（置き先${i + 2}）` : `① どこに置くか（置き先${orPlace ? i + 2 : orPlaceAlts.length > 0 ? '1' : ''}）`}</div>
                        {costTargetJsx}
                        {costCondsJsx}
                        {costPlacePosFaceJsx}
                        {/* 置き先2以降（②共通）は、置き先1の①の中にここで並べる */}
                        {orInside && altCostsEditorJsx}
                        {costOrPlaceJsx}
                      </div>
                    </>
                  )}
                  {/* ②何を置くか: 置き先2以降で置き先1と共通のときは出さない（置き先1の②で設定する） */}
                  {!compactOr && (
                  <div style={underBox ? UNDER_SUB_BOX_STYLE : undefined}>
                  {underBox && <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>② 何を置くか（置くカード）</div>}
                  {(<>
                  {/* セキュリティ/テイマー/進化元のときだけ、置くカードの取得元（手札等）を選べる。
                      辞書のhasFromZonesフラグには頼らずPLACE_ZONE_MAP側で直接持たせている
                      （このボタン自体が辞書未登録のハードコードのため） */}
                  {/* バトルエリア: 取得元を選ばなければ従来通り「このカード」を置く（target:self_card）。
                      手札等を選ぶとそこから置く（from。対象は空にする。外すと self_card に戻す） */}
                  {(PLACE_ZONE_MAP.find((zz) => zz.code === activePlaceZone)?.hasFromZones || activePlaceZone === 'battle_area') && (() => {
                    const zones = c.fromZones || [];
                    const op = c.fromZonesOp || 'or';
                    const toggleZone = (code: string) => {
                      const next = zones.includes(code) ? zones.filter((z) => z !== code) : [...zones, code];
                      const fc = placeSrcHasPicker(next) ? c.fromCard : undefined;
                      if (activePlaceZone === 'battle_area' && (!c.target || c.target === 'self_card')) {
                        updateCost(i, { ...c, fromZones: next, fromCard: fc, target: next.length > 0 ? '' : 'self_card' });
                        return;
                      }
                      updateCost(i, { ...c, fromZones: next, fromCard: fc });
                    };
                    return (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{underBox ? '📥 どこから持ってくるか' : '📥 置くカード（どこから持ってきて置くか）'}</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {/* 〜の下に置く: 置くカードを「このデジモン」自身にもできる（効果側と同じ。JSON は from:'self_card'） */}
                          {[...(UNDER_PLACE_ACTIONS.has(c.action || '') ? [{ code: 'self_card', label: 'このカード' }] : []), ...FROM_ZONES].map((z) => {
                            const active = zones.includes(z.code);
                            return (
                              <button
                                key={z.code}
                                type="button"
                                onClick={() => toggleZone(z.code)}
                                style={{
                                  padding: '3px 9px', borderRadius: 5,
                                  border: active ? '2px solid #b76e00' : '1px solid #bbb',
                                  background: active ? '#b76e00' : '#f5f5f5',
                                  color: active ? '#fff' : '#333',
                                  fontWeight: active ? 'bold' : 'normal',
                                  cursor: 'pointer', fontSize: 11,
                                }}
                              >
                                {z.label}
                              </button>
                            );
                          })}
                        </div>
                        {zones.length >= 2 && (
                          <div style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                            <span style={{ color: '#666' }}>結合:</span>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                              <input type="radio" name={`placeFromZonesOp_${i}`} checked={op === 'or'} onChange={() => updateCost(i, { ...c, fromZonesOp: 'or' })} style={{ margin: 0 }} />
                              OR（いずれか）
                            </label>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                              <input type="radio" name={`placeFromZonesOp_${i}`} checked={op === 'and'} onChange={() => updateCost(i, { ...c, fromZonesOp: 'and' })} style={{ margin: 0 }} />
                              AND（全て）
                            </label>
                          </div>
                        )}
                        {/* 進化元/重ねられているカード/リンクカード以外の場所を含む場合のみ表示。
                            それらは専用の「〜の対象」欄（下記）で「誰の場所か」を表せるため省略する */}
                        {UNDER_PLACE_ACTIONS.has(c.action || '') && (
                          <PlaceSourceCardPicker zones={zones} fromCard={c.fromCard} owner={c.fromZoneOwner} fromFilter={c.fromFilter} accent="#b76e00"
                            onChange={(p) => updateCost(i, { ...c, ...p })} />
                        )}
                        {!UNDER_PLACE_ACTIONS.has(c.action || '') && zones.some((z) => z !== 'evo_source' && z !== 'stacked_cards' && z !== 'linked' && z !== 'self_card') && (
                          <div style={{ marginTop: 4 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 誰の場所か</div>
                            <ButtonGroup
                              options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                              value={c.fromZoneOwner || ''}
                              onChange={(v) => updateCost(i, { ...c, fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                              accentColor="#b76e00"
                            />
                          </div>
                        )}
                        {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                          <EvoSourceOwnerPicker label={zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの対象' : '進化元の対象'} owner={c.evoSourceOwner} zoneOwner={c.fromZoneOwner} cardType={c.evoSourceCardType} accent="#b76e00"
                            onChange={(p) => updateCost(i, { ...c, ...p })}
                            holder={{ pairs: c.evoHolderFilter, chain: c.evoHolderFilterChain, dict, onChange: (p) => updateCost(i, { ...c, ...p }) }}
                            position={{ label: zones.includes('stacked_cards') ? '重ねられているカードの位置' : '進化元の位置', value: c.evoSourcePosition, onChange: (v) => updateCost(i, { ...c, evoSourcePosition: v }) }} />
                        )}
                        {zones.includes('linked') && (
                          <div style={{ marginTop: 4 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>リンクカードの対象</div>
                            <ButtonGroup
                              options={[{ code: '', label: '指定なし' }, { code: 'self', label: 'このデジモン' }, { code: 'other', label: '他のデジモン' }]}
                              value={c.linkedOwner || ''}
                              onChange={(v) => updateCost(i, { ...c, linkedOwner: (v || undefined) as 'self' | 'other' | undefined })}
                              accentColor="#b76e00"
                            />
                            {c.linkedOwner === 'other' && (
                              <div style={{ marginTop: 4 }}>
                                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 自分/相手</div>
                                <ButtonGroup
                                  options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                                  value={c.fromZoneOwner || ''}
                                  onChange={(v) => updateCost(i, { ...c, fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                                  accentColor="#b76e00"
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {/* 📥 取得元カードの条件: 置かれるカード自体の絞り込み（上のconditionsは
                      置き先＝コンテナ側(例:「アイギオモン」)を絞り込むのに対し、こちらは
                      取得元＝置かれるカード側(例:「結城ダン/結城カナン」)を絞り込む） */}
                  {(PLACE_ZONE_MAP.find((zz) => zz.code === activePlaceZone)?.hasFromZones || (activePlaceZone === 'battle_area' && (c.fromZones || []).length > 0))
                    // このカードのときは選ぶカードが無いので出さない（前に入れた条件が残っていれば、消せるように出す）
                    && !(placeSrcIsSelfCard(c.fromZones || [], c.fromCard) && (c.fromFilter || []).length === 0 && (c.fromFilterChain || []).length === 0) && (() => {
                    // 〜の下に置く: タイプは上の「🏷️ カードの種類」で指定する（条件の一覧には出さず、保存は同じ cond_type）
                    const typeByPicker = UNDER_PLACE_ACTIONS.has(c.action || '');
                    const ffAll = c.fromFilter || [];
                    const ffType = typeByPicker ? ffAll.filter((p) => p.base === 'cond_type') : [];
                    return (
                    <div style={{ marginTop: 4 }}>
                      <ConditionChainField
                        chain={c.fromFilterChain}
                        legacyPairs={[]}
                        legacyOp={c.fromFilterOp}
                        onChainChange={(next) => updateCost(i, { ...c, fromFilterChain: next })}
                        dict={dict}
                        titleBase={underBox ? '置くカードの条件' : '取得元カードの条件'}
                        theme="action"
                        accentColor="#b76e00"
                        extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: !typeByPicker }}
                        commonConditions={typeByPicker ? ffAll.filter((p) => p.base !== 'cond_type') : c.fromFilter}
                        onCommonConditionsChange={(next) => updateCost(i, { ...c, fromFilter: [...ffType, ...next] })}
                      />
                    </div>
                    );
                  })()}
                  {/* 場所に「セキュリティ」/「進化元」/「重ねられているカード」を含む場合のみ:
                      積み重ね順の上/下どちらから見るか（重ねられているカードもevo_sourceと同じ
                      evoSourcePosition/evoSourceOwnerを共用する） */}
                  {((c.fromZones || []).includes('security') || (c.fromZones || []).includes('evo_source') || (c.fromZones || []).includes('stacked_cards') || (c.fromZones || []).includes('deck')) && (
                    <div style={{ marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      {(c.fromZones || []).includes('deck') && (
                        <div>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 デッキの位置</div>
                          <ButtonGroup
                            options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                            value={c.deckSourcePosition || ''}
                            onChange={(v) => updateCost(i, { ...c, deckSourcePosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                            accentColor="#b76e00"
                          />
                        </div>
                      )}
                      {(c.fromZones || []).includes('security') && (
                        <div>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 セキュリティの位置</div>
                          <ButtonGroup
                            options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                            value={c.securityPosition || ''}
                            onChange={(v) => updateCost(i, { ...c, securityPosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                            accentColor="#b76e00"
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {underBox && costGroupsJsx}
                  {underBox && costValueJsx}
                  </>)}
                  </div>
                  )}
                  </div>
                </div>
              )}
              {/* デッキに戻す: 位置ボタン（下/上/下か上） */}
              {isDeckPosAction && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 アクションにかかる位置</div>
                  <ButtonGroup
                    options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '下か上' }]}
                    value={c.deckPosition || ''}
                    onChange={(v) => updateCost(i, { ...c, deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                    accentColor="#b76e00"
                  />
                  {c.deckPosition === 'both' && (
                    <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応です（保存はできますが「下」として動作します）</div>
                  )}
                </div>
              )}
              {!evolveBox && costFromJsx}
              {/* 📍登場先:「トラッシュから『ルーチェモン：ラルバ』1枚を空いている自分の育成エリアに登場させることで」（BT18-101 / EX10-060）。
                  効果側の BreedAreaSelect と同じ c.options の 'breed_only'（育成エリア）／'include_breed'（エリア）に保存する */}
              {c.action === 'summon' && (
                <div style={{ marginTop: 4 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 登場先（どのエリアに登場させるか）</div>
                  <ButtonGroup
                    options={[{ code: '', label: 'バトルエリア' }, { code: 'breed_only', label: '育成エリア' }, { code: 'include_breed', label: 'エリア（両方）' }]}
                    value={(c.options || []).includes('breed_only') ? 'breed_only' : (c.options || []).includes('include_breed') ? 'include_breed' : ''}
                    onChange={(v) => updateCost(i, { ...c, options: [...(c.options || []).filter((o) => o !== 'breed_only' && o !== 'include_breed'), ...(v ? [v] : [])] })}
                    accentColor="#1a4f8a"
                  />
                  {(c.options || []).includes('breed_only') && (
                    <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>育成エリアが空いていなければ、コストを支払えません（【登場時】は発揮しません）</div>
                  )}
                  {(c.options || []).includes('include_breed') && (
                    <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>育成エリアが空いていれば、どちらに登場させるかをプレイヤーが選びます（埋まっていればバトルエリア）</div>
                  )}
                </div>
              )}
              {/* 🂠裏表: 辞書の hasFaceOption=true なアクション選択時のみ表示。
                  既存の修飾子コード face_down を c.options に書き込む
                  （「表向き」は指定なし＝デフォルトなので、options を空にするだけ） */}
              {(() => {
                if (!costActionHasFlag('hasFaceOption') || isDiscardActive) return null;
                const isFaceDown = (c.options || []).includes('face_down');
                return (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                    <ButtonGroup
                      options={[{ code: '', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                      value={isFaceDown ? 'face_down' : ''}
                      onChange={(v) => updateCost(i, { ...c, options: swapOpts(c.options, FACE_OPTS, v) })}
                      accentColor="#b76e00"
                    />
                  </div>
                );
              })()}
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 10, marginTop: 4, color: '#666' }}>
                <input
                  type="checkbox"
                  checked={!!costOtherOpen[i] || (!!c.action && !isCommonCostAction)}
                  onChange={(e) => setCostOtherOpen((prev) => ({ ...prev, [i]: e.target.checked }))}
                />
                その他のアクション
              </label>
              {(!!costOtherOpen[i] || (!!c.action && !isCommonCostAction)) && (
                <div style={{ marginTop: 2 }}>
                  <SearchSelect
                    value={costNormalizedActionValue}
                    onChange={onCostActionChange}
                    options={costActionOptions}
                    allowFreeText
                    placeholder="--コストアクション--"
                  />
                  {costIsPositional && costVariantOptions.length > 0 && (
                    <div style={{ marginTop: 2 }}>
                      <SearchSelect
                        value={costCurrentSuffix}
                        onChange={onCostVariantChange}
                        options={costVariantOptions}
                        placeholder="📍 アクションにかかる位置"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
            {/* 📍 移動先（コストの「移動させる」）: 効果欄と同じ。バトルエリアへ＝育成エリアから（battle_area_make）、
                育成エリアへ＝バトルエリアから（move_to_breed）。移動させるデジモンの条件は上の「コスト対象の絞り込み」 */}
            {MOVE_AREA_ACTIONS.some((m) => m.action === c.action) && (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 移動先</div>
                <ButtonGroup
                  options={MOVE_AREA_ACTIONS.map((m) => ({ code: m.action, label: m.label }))}
                  value={c.action || ''}
                  onChange={(code) => { if (code && code !== c.action) updateCost(i, { ...c, action: code }); }}
                  accentColor="#b76e00"
                />
                <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                  {c.action === 'move_to_breed' ? 'バトルエリアのデジモンを育成エリアに移動します' : '育成エリアのデジモンをバトルエリアに移動します'}
                </div>
              </div>
            )}
            {costEvolveJsx}
            {!underBox && !evolveBox && !cHideValue && costValueJsx}
            {!underBox && !evolveBox && !cHideTarget && costTargetJsx}
            {!underBox && !evolveBox && !cHideConds && costCondsJsx}
            {cLeftovers.map((lo) => (
              <div key={lo.label} style={{ marginTop: 4, fontSize: 11, color: '#946200', display: 'flex', alignItems: 'center', gap: 6 }}>
                ⚠ このアクションでは使わない{lo.label}が残っています
                <button type="button" onClick={() => updateCost(i, { ...c, ...lo.clear })} style={{ fontSize: 11, padding: '1px 8px', cursor: 'pointer' }}>消す</button>
              </div>
            ))}
            {!underBox && costPlacePosFaceJsx}
            {!underBox && costOrPlaceJsx}

            {/* === 代替コスト:「〇〇するか、〇〇することで」。効果1の代替アクション(altActions)
                と全く同じ仕組み（executeRecipeStep→runWithAltActions選択UI）をコストにも
                流用する。CostListEditor自身を再帰的に使い回し、2つ以上の代替も追加できる。
                置き先2以降（②共通）は置き先1の①の中に出しているので、ここは出さない === */}
            <div style={{ marginTop: 6, display: compactOr ? 'none' : undefined }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#e65100' }}>
                <input
                  type="checkbox"
                  checked={Array.isArray(c.altCosts) && c.altCosts.length > 0}
                  onChange={(e) => {
                    updateCost(i, { ...c, altCosts: e.target.checked ? [{ action: '' }] : [] });
                  }}
                />
                🔀 代わりに別のコストでも支払える（「〇〇するか、〇〇することで」）
              </label>
              {Array.isArray(c.altCosts) && c.altCosts.length > 0 && (
                <div style={{ marginTop: 4, marginLeft: 16, padding: 8, background: '#fff8ec', border: '1px dashed #f9a825', borderRadius: 4 }}>
                  {orInside ? (
                    <div style={{ fontSize: 11, color: '#e65100' }}>
                      🔀 OR条件の置き先（置き先2〜）は、上の「① どこに置くか」の中で設定しています
                    </div>
                  ) : (
                    <>
                      {isPlaceActive && orPlaceAlts.length > 0 && (
                        <div style={{ fontSize: 11, fontWeight: 'bold', color: '#e65100', marginBottom: 4 }}>
                          🔀 OR条件の置き先（上の置き先の代わりに、ここに置いてもよい）
                        </div>
                      )}
                      {altCostsEditorJsx}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      <button
        onClick={addCost}
        style={{
          padding: '4px 8px',
          border: '1px dashed #f9a825',
          background: 'white',
          borderRadius: 3,
          cursor: 'pointer',
          fontSize: 11,
          marginTop: 2,
          color: '#e65100',
        }}
      >
        ＋ コストを追加
      </button>
    </>
  );
}

// 発動領域ボタンの表示順・ラベル（ZONESの code:'' はバトルエリアを指す）
const ZONE_BUTTONS = [
  { code: 'hand', label: '手札' },
  { code: 'trash', label: 'トラッシュ' },
  { code: 'security', label: 'セキュリティ' },
  // デッキ: 「このカードがデッキから破棄されたとき」等（デッキにある間の効果）
  { code: 'deck', label: 'デッキ' },
  { code: 'breed', label: '育成エリア' },
  { code: '', label: 'バトルエリア' },
];

// 発動主体の2段階ボタン選択:
// 1段目「このカード/自分/相手/他/両方」→ 2段目「デジモン/カード/テイマー/プレイヤー」
// own_card/opp_card/other_own_card/other_own_tamer はエディタ側でのみ選べる新コード
// （エンジン側は未実装。実際にこの範囲を使うカードが出てきたら実装する）
// 「両方」は「デッキが増えたとき」のように、対象がデジモン/カード/テイマー等に
// 分解できないゾーン系トリガーで「自分/相手どちらでも」を表すための単独選択（L2無し）
const SUBJECT_L1 = [
  { code: 'self', label: 'このカード' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'other_own', label: '自分の他' },
  { code: 'both', label: '両方' },
  { code: 'both_other', label: '自分/相手の他' },
];
// 「自分」「相手」は複数選択できるトグルボタンにする（両方押すと'both'系に自動で切り替わる。
// アクションの対象/コストの対象と同じ操作感）。それ以外は従来通り単一選択のまま
// 発動主体も対象と同じ「自分 / 相手 / 他」トグル（他は自分を選んだときだけ表示）
const SUBJECT_L1_REST = SUBJECT_L1.filter((o) => !['own', 'opp', 'other_own', 'both', 'both_other'].includes(o.code));
// 「トリガーごとに発動主体を分ける」専用: このトリガーコードには発動主体を設定しない
// （subject_by_codeにエントリを作らない＝共有のtriggerSubject/デフォルトにフォールバックさせる）
// という状態を明示的に選べるようにする
const SUBJECT_L1_REST_WITH_NONE = [{ code: '__none__', label: 'なし' }, ...SUBJECT_L1_REST];
const SUBJECT_L2 = [
  { code: 'digimon', label: 'デジモン' },
  { code: 'card', label: 'カード' },
  { code: 'tamer', label: 'テイマー' },
  { code: 'player', label: 'プレイヤー' },
];
const SUBJECT_L1L2_TO_CODE: Record<string, string> = {
  'own:digimon': 'own', 'own:card': 'own_card', 'own:tamer': 'own_tamer', 'own:player': 'own_player',
  'opp:digimon': 'opp', 'opp:card': 'opp_card', 'opp:tamer': 'opp_tamer', 'opp:player': 'opp_player',
  'other_own:digimon': 'other_own', 'other_own:card': 'other_own_card', 'other_own:tamer': 'other_own_tamer',
  // 「両方」+デジモン/カード/テイマー/プレイヤー: 自分/相手どちらでも該当する全てが対象
  // （例:「デジモンが登場したとき」を自分/相手どちらでも）。エンジン未実装のプレースホルダー
  'both:digimon': 'both_digimon', 'both:card': 'both_card', 'both:tamer': 'both_tamer', 'both:player': 'both_player',
  // 自分+相手+他: このカード以外の、自分/相手どちらでも該当する全て（エンジン未実装のプレースホルダー）
  'both_other:digimon': 'both_other_digimon', 'both_other:card': 'both_other_card', 'both_other:tamer': 'both_other_tamer',
  // オプション（「自分のオプションが破棄されたとき」等。発動主体の種類ボタン〔オプション〕）
  'own:option': 'own_option', 'opp:option': 'opp_option', 'other_own:option': 'other_own_option',
  'both:option': 'both_option', 'both_other:option': 'both_other_option',
  // リンクカード（「リンクカードが破棄されたとき」等。破棄されたときの場所の行〔リンクカード〕）
  'own:linked': 'own_linked', 'opp:linked': 'opp_linked', 'other_own:linked': 'other_own_linked',
  'both:linked': 'both_linked', 'both_other:linked': 'both_other_linked', 'self:linked': 'self_linked',
};
const SUBJECT_CODE_TO_L1L2: Record<string, { l1: string; l2: string }> = {
  '': { l1: 'self', l2: '' },
  self: { l1: 'self', l2: '' },
  own: { l1: 'own', l2: 'digimon' },
  own_card: { l1: 'own', l2: 'card' },
  own_tamer: { l1: 'own', l2: 'tamer' },
  own_player: { l1: 'own', l2: 'player' },
  opp: { l1: 'opp', l2: 'digimon' },
  opp_card: { l1: 'opp', l2: 'card' },
  opp_tamer: { l1: 'opp', l2: 'tamer' },
  opp_player: { l1: 'opp', l2: 'player' },
  other_own: { l1: 'other_own', l2: 'digimon' },
  other_own_card: { l1: 'other_own', l2: 'card' },
  other_own_tamer: { l1: 'other_own', l2: 'tamer' },
  both: { l1: 'both', l2: '' },
  both_digimon: { l1: 'both', l2: 'digimon' },
  both_card: { l1: 'both', l2: 'card' },
  both_tamer: { l1: 'both', l2: 'tamer' },
  both_player: { l1: 'both', l2: 'player' },
  both_other_digimon: { l1: 'both_other', l2: 'digimon' },
  both_other_card: { l1: 'both_other', l2: 'card' },
  both_other_tamer: { l1: 'both_other', l2: 'tamer' },
  own_option: { l1: 'own', l2: 'option' },
  opp_option: { l1: 'opp', l2: 'option' },
  other_own_option: { l1: 'other_own', l2: 'option' },
  both_option: { l1: 'both', l2: 'option' },
  both_other_option: { l1: 'both_other', l2: 'option' },
  own_linked: { l1: 'own', l2: 'linked' },
  opp_linked: { l1: 'opp', l2: 'linked' },
  other_own_linked: { l1: 'other_own', l2: 'linked' },
  both_linked: { l1: 'both', l2: 'linked' },
  both_other_linked: { l1: 'both_other', l2: 'linked' },
  self_linked: { l1: 'self', l2: 'linked' },
  // 場所（手札/トラッシュ/セキュリティ）: 辞書側「場所指定」フラグが立っているトリガー
  // （破棄されたとき等）でのみ選択肢に出す。エンジンのsubjectMatchesに対応ケースが無く、
  // 保存はできても発火しない（進化元/テイマー下の破棄のみ対応済みのエンジン未実装枠）
  own_hand: { l1: 'own', l2: 'hand' },
  own_trash: { l1: 'own', l2: 'trash' },
  own_security: { l1: 'own', l2: 'security' },
  own_deck: { l1: 'own', l2: 'deck' },
  opp_hand: { l1: 'opp', l2: 'hand' },
  opp_trash: { l1: 'opp', l2: 'trash' },
  opp_security: { l1: 'opp', l2: 'security' },
  opp_deck: { l1: 'opp', l2: 'deck' },
  // 「このカード」+場所（例:「このカードが手札から破棄されたとき」）。
  // このカード自身の識別が必要なため own/opp側の場所より対応がさらに限定的
  // （エンジン未実装のプレースホルダー。保存はできるが発火しない）
  self_hand: { l1: 'self', l2: 'hand' },
  self_trash: { l1: 'self', l2: 'trash' },
  self_security: { l1: 'self', l2: 'security' },
  self_deck: { l1: 'self', l2: 'deck' },
};
Object.assign(SUBJECT_L1L2_TO_CODE, {
  'own:hand': 'own_hand', 'own:trash': 'own_trash', 'own:security': 'own_security', 'own:deck': 'own_deck',
  'opp:hand': 'opp_hand', 'opp:trash': 'opp_trash', 'opp:security': 'opp_security', 'opp:deck': 'opp_deck',
  'self:hand': 'self_hand', 'self:trash': 'self_trash', 'self:security': 'self_security', 'self:deck': 'self_deck',
});
// 「場所指定」フラグが立っているトリガー（破棄されたとき等）でのみ、通常のL2一覧に
// 手札/トラッシュ/セキュリティ/デッキを追加する（アクション対象欄のTARGET_SEL_L2_FROM_ZONESと
// 同じ考え方。バトルエリア/リンクカードはここでは対象外）
const SUBJECT_L2_FROM_ZONES = [
  { code: 'hand', label: '手札' },
  { code: 'trash', label: 'トラッシュ' },
  { code: 'security', label: 'セキュリティ' },
  { code: 'deck', label: 'デッキ' },
];
// own_trash/own_security/own_deck等はエンジンのsubjectMatchesに対応ケースが無く、保存はできても
// 発火しない（own_hand/opp_hand は「破棄されたとき」でfireWhenHandDiscardTriggers対応済み）
const SUBJECT_UNIMPLEMENTED_ZONES = new Set(['own_trash', 'own_security', 'opp_trash', 'opp_security', 'own_deck', 'opp_deck']);

// 条件の「対象」用の2段階ボタン選択（発動主体と同じ見た目のパターンだが、
// CONDITION_SUBJECTS のコード体系が発動主体と異なる＝別テーブルで持つ）
// - '既定'（空文字）= 対象を指定しない（アクション対象そのものを見る）
// - このカード配下は self（このデジモン）/ self_card（このカード全般）の2択のみ
// - 「他の自分のデジモン」は独立したL1ボタンではなく、自分+デジモン選択時の
//   「このカードを含める/含めない」トグルとして表現する（旧 other_own コード）
// 「両方」は「自分の効果で」のように自分/相手どちらでも成立しうる条件で使う単独選択（L2無し）
const COND_SUBJECT_L1 = [
  { code: '', label: 'なし' },
  { code: 'self', label: 'このカード' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'both', label: '両方' },
];
const COND_SUBJECT_L2: Record<string, { code: string; label: string }[]> = {
  self: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
  ],
  own: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'any', label: '指定なし' },
  ],
  opp: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'any', label: '指定なし' },
    { code: 'blocker', label: 'ブロッカー' },
  ],
  both: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'any', label: '指定なし' },
  ],
};
const COND_SUBJECT_L1L2_TO_CODE: Record<string, string> = {
  'self:digimon': 'self', 'self:card': 'self_card',
  'own:digimon': 'own', 'own:card': 'own_card', 'own:tamer': 'own_tamer', 'own:any': 'own_any',
  'opp:digimon': 'opp', 'opp:card': 'opp_card', 'opp:tamer': 'opp_tamer', 'opp:any': 'opp_any', 'opp:blocker': 'opp_blocker',
  'both:digimon': 'both', 'both:card': 'both_card', 'both:tamer': 'both_tamer', 'both:any': 'both_any',
};
// other_own: 旧「他」L1ボタンの単独コード。現在は 自分+デジモン 選択時の
// 「このカードを含めない」トグルとして残す（表示上は own+digimon と同じ扱い）
const COND_SUBJECT_CODE_TO_L1L2: Record<string, { l1: string; l2: string }> = {
  '': { l1: '', l2: '' },
  self: { l1: 'self', l2: 'digimon' },
  self_card: { l1: 'self', l2: 'card' },
  own: { l1: 'own', l2: 'digimon' },
  own_card: { l1: 'own', l2: 'card' },
  own_tamer: { l1: 'own', l2: 'tamer' },
  own_any: { l1: 'own', l2: 'any' },
  opp: { l1: 'opp', l2: 'digimon' },
  opp_card: { l1: 'opp', l2: 'card' },
  opp_tamer: { l1: 'opp', l2: 'tamer' },
  opp_any: { l1: 'opp', l2: 'any' },
  opp_blocker: { l1: 'opp', l2: 'blocker' },
  other_own: { l1: 'own', l2: 'digimon' },
  // both（デジモンの既定値。own/oppと同じ「無印=デジモン」の規約に揃える）
  both: { l1: 'both', l2: 'digimon' },
  both_card: { l1: 'both', l2: 'card' },
  both_tamer: { l1: 'both', l2: 'tamer' },
  both_any: { l1: 'both', l2: 'any' },
};

// 「アクションの対象」用の2段階ボタン選択（TARGETS辞書のコード体系専用テーブル）。
// - 発動主体/条件対象とはコード名が異なる（相手のデジモン=opponent 等）
// - このカード(self)/他(other_own)/直前選択(same_target) はL2を持たない単独コード
//   （このカードは「デジモンでもテイマーでも同じ」ため self_card 固定でL2自体を出さない）
// - レスト/アクティブ状態は「対象の条件（ターゲットフィルタ）」側のチェックボックスで指定する
//   （対象コード自体に持たせる opponent_suspended 等の専用コードは使わない）
// - opp_security/target_other_own_card/target_other_own_tamer/opponent_tamer は
//   エンジン未実装のプレースホルダー（選べるが⚠警告を出す。既存の実装パターンと同様）
// === スタック位置（進化元／テイマーの下のカード）===
// 発動主体・対象で「デジモン」「テイマー」を指しているとき、それ自身ではなく
// 「その下に積まれているカード（進化元／テイマーの下のカード）」を指したい場合に使う。
// L1/L2の組合せコード表を位置ごとに増やす（combinatorial explosion）代わりに、
// 既存のコード文字列にサフィックス(_stack / _stack_bottom)を後付けする方式にしている。
// 「下」=進化元/テイマー下のスタック全体（任意の1枚）、「一番下」=スタックの一番下（末尾）の1枚。
// 例:「自分のテイマーの下のカードが破棄されたとき」→ subject: 'own_tamer_stack'
type StackPos = '' | 'stack' | 'stack_bottom';
const STACK_POS_OPTIONS: { code: StackPos; label: string }[] = [
  { code: '', label: '本体' },
  { code: 'stack', label: '下' },
  { code: 'stack_bottom', label: '一番下' },
];

// 「下」「一番下」を選んだときだけ出す、そのスタック内カードの種別絞り込み。
// 例:「自分のテイマーの下の“デジモンカード”が破棄されたとき」のように、進化元/テイマー
// 下のカードの中身をデジモン/テイマー/オプションで限定したいケース向け。
// 実体は trigger_conditions（発火元カードへのフィルタ）に cond_type として追加するだけ
// （RULE_TYPE_OPTS と同じ値セットを使い回す）。位置が「本体」のときは種別がL2選択
// （デジモン/テイマー）で既に確定しているため表示しない。
// ★エンジン未実装: when_evo_discard 系（_fireSidedReactionTriggers）は現状
//   trigger_conditions 自体を評価しないため、保存はできても動作しない（要エンジン対応）。
const STACK_CARD_TYPE_OPTS: { code: string; label: string }[] = [
  { code: '', label: 'カード' },
  { code: 'デジモン', label: 'デジモン' },
  { code: 'テイマー', label: 'テイマー' },
  { code: 'オプション', label: 'オプション' },
];

// コスト対象の「下/一番下」選択時に出す、積まれているカードの裏表・種別の
// 絞り込みボタン（複数選択見た目だが、内部は face/type 各グループ排他の1件ずつ）。
// 例:「テイマーの下にある裏向きのカードを1枚破棄することで」→ 裏向き + カード
// cond_face_down/cond_face_up はエンジン実装済み（card._faceDownを見る。
// place_under_tamer/place_under_digimon/deck_to_evo_bottomの裏向き配置と対応）
const COST_STACK_FACE_TYPE_OPTS: { code: string; label: string; group: 'face' | 'type' }[] = [
  { code: 'face_down', label: '裏向き', group: 'face' },
  { code: 'face_up', label: '表向き', group: 'face' },
  { code: 'card', label: 'カード', group: 'type' },
  { code: 'digimon', label: 'デジモン', group: 'type' },
  { code: 'tamer', label: 'テイマー', group: 'type' },
  { code: 'option', label: 'オプション', group: 'type' },
];
// COST_STACK_FACE_TYPE_OPTS の type 系ボタンコード ⇄ cond_type の実値（RULE_TYPE_OPTSと同じ表記）
const COST_STACK_TYPE_CODE_TO_VALUE: Record<string, string> = {
  card: 'カード', digimon: 'デジモン', tamer: 'テイマー', option: 'オプション',
};
const COST_STACK_TYPE_VALUE_TO_CODE: Record<string, string> = {
  'カード': 'card', 'デジモン': 'digimon', 'テイマー': 'tamer', 'オプション': 'option',
};

function splitStackSuffix(code: string): { base: string; pos: StackPos } {
  if (code.endsWith('_stack_bottom')) return { base: code.slice(0, -('_stack_bottom'.length)), pos: 'stack_bottom' };
  if (code.endsWith('_stack')) return { base: code.slice(0, -('_stack'.length)), pos: 'stack' };
  return { base: code, pos: '' };
}
function joinStackSuffix(base: string, pos: StackPos): string {
  return pos ? base + '_' + pos : base;
}

// 発動主体（トリガー）専用の第3段階（進化元/重ねられているカード）＋第4段階（上/下/選んで）
// サフィックス。既存の_stack/_stack_bottom（splitStackSuffix）とは別体系だが、
// 後方互換のため「_evo_」プレフィックスが無い_stack系は「重ねられているカード」として読む。
// 新設: _stack_top（重ねられているカード×上）/ _evo_stack, _evo_stack_top, _evo_stack_bottom（進化元系）
type TriggerStackFamily = '' | 'evo' | 'stacked';
// 発動主体の「進化元」（破棄されたとき専用）＝進化元にあるカードそのもの（「このデジモンの進化元」等は 自分＞進化元 側）。
// self_evo_card＝進化元にあるこのカード（進化元効果のカード自身。P-032）／own_evo_card・opp_evo_card＝進化元にある
// 自分/相手のカード。カードの種類は _digimon/_tamer/_option を付ける（例: own_evo_card_tamer＝進化元にある自分のテイマーカード）
const EVO_CARD_SUBJECT_RE = /^(self|own|opp)_evo_card(?:_(digimon|tamer|option))?$/;
const EVO_CARD_OWNER_OPTIONS = [
  { code: 'self', label: 'このカード' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
];
const EVO_CARD_TYPE_OPTIONS = [
  { code: '', label: '指定なし' },
  { code: 'digimon', label: 'デジモン' },
  { code: 'tamer', label: 'テイマー' },
  { code: 'option', label: 'オプション' },
];
type TriggerStackPos = '' | 'top' | 'bottom';
function splitTriggerSubjectSuffix(code: string): { base: string; family: TriggerStackFamily; pos: TriggerStackPos } {
  if (code.endsWith('_evo_stack_top')) return { base: code.slice(0, -'_evo_stack_top'.length), family: 'evo', pos: 'top' };
  if (code.endsWith('_evo_stack_bottom')) return { base: code.slice(0, -'_evo_stack_bottom'.length), family: 'evo', pos: 'bottom' };
  if (code.endsWith('_evo_stack')) return { base: code.slice(0, -'_evo_stack'.length), family: 'evo', pos: '' };
  if (code.endsWith('_stack_top')) return { base: code.slice(0, -'_stack_top'.length), family: 'stacked', pos: 'top' };
  if (code.endsWith('_stack_bottom')) return { base: code.slice(0, -'_stack_bottom'.length), family: 'stacked', pos: 'bottom' };
  if (code.endsWith('_stack')) return { base: code.slice(0, -'_stack'.length), family: 'stacked', pos: '' };
  return { base: code, family: '', pos: '' };
}
function joinTriggerSubjectSuffix(base: string, family: TriggerStackFamily, pos: TriggerStackPos): string {
  if (!family) return base;
  return base + (family === 'evo' ? '_evo_stack' : '_stack') + (pos ? '_' + pos : '');
}

// 発動主体の段階式ピッカー（共有パネル／トリガーごとに発動主体を分けるモードの両方から
// 使う共通実装。以前は2箇所に丸ごと複製されており、片方だけ直して片方直し忘れる事故が
// 繰り返し起きていたため、ロジックを1箇所に集約する）。
// 第1段階(自分/相手/他/このカード/[なし]) → 第2段階(デジモン/テイマー/カード/プレイヤー
// +手札/トラッシュ/セキュリティ[hasFromZonesの時のみ]) → 第3段階(進化元/重ねられている
// カード。デジモン選択時+hasFromZonesの時のみ) → 第4段階(位置:上/下/選んで。テイマー選択時
// または第3段階を選んだ時のみ)
function TriggerSubjectStagedPicker({
  subject, onChange, hasFromZones, allowNone = false, hasEntry = true, onClear,
  accentColor = '#2e7d32', suppressTypeButtons = false,
  zoneIncreaseValue, onZoneAndSubjectChange, extraZoneOptions, showEvoSourceL1 = false,
}: {
  subject: string;
  onChange: (next: string) => void;
  hasFromZones: boolean;
  allowNone?: boolean;
  hasEntry?: boolean;
  onClear?: () => void;
  accentColor?: string;
  suppressTypeButtons?: boolean;
  // 【〇〇が増えたとき】専用: 「場所」はsubjectではなくblock.zoneIncrease[]に書く
  // （発動主体の種別=subjectとは独立した別フィールドのため）。指定時のみゾーン系L2選択肢が
  // 有効になる。subject/zoneIncreaseは同じblockオブジェクトの別キーなので、両方を
  // 同時に書き換える必要がある操作（場所⇔種別の切替）は必ずこの1つのコールバックに
  // まとめて渡す（onChange+別コールバックの2回呼びは、親のonChangeが直前のblockを
  // クロージャで持つ実装だと片方が消える不具合になるため厳禁）
  zoneIncreaseValue?: string[];
  onZoneAndSubjectChange?: (nextSubject: string, nextZone: string[]) => void;
  extraZoneOptions?: { code: string; label: string }[];
  // 「破棄されたとき」専用: 1段目に「進化元」を出す（進化元にあるこのカード／このデジモンの進化元／自分・相手のデジモンの進化元）
  showEvoSourceL1?: boolean;
}) {
  // 「このカード」+セキュリティの位置（上/下）。self_security_top/self_security_bottom
  // サフィックス（evo/stacked家系のjoinTriggerSubjectSuffixとは別体系。セキュリティ以外の
  // 場所（手札/トラッシュ）には積み重ね順の概念が無いため対象外）
  const rawSelfSec = splitTriggerSubjectSuffix(subject || '');
  const selfSecPos: '' | 'top' | 'bottom' =
    rawSelfSec.base === 'self_security_top' ? 'top'
    : rawSelfSec.base === 'self_security_bottom' ? 'bottom'
    : '';
  const raw = selfSecPos ? { ...rawSelfSec, base: 'self_security' } : rawSelfSec;
  const cur = SUBJECT_CODE_TO_L1L2[raw.base] || { l1: 'self', l2: '' };
  const zoneMode = !!onZoneAndSubjectChange;
  const currentZone = (zoneIncreaseValue && zoneIncreaseValue[0]) || '';
  // zoneMode時は「増えた場所」が選ばれていればそちらをL2として優先表示する
  // （subject自体は種別(digimon/tamer等)を別途保持できるが、L2ボタンの見た目は単一選択にする）
  const effectiveL2 = zoneMode && currentZone ? currentZone : cur.l2;
  // subjectだけを更新する（zoneMode時は場所を一緒にクリアして1回のコールバックで済ませる）
  const setSubject = (nextSubject: string) => {
    if (zoneMode) onZoneAndSubjectChange!(nextSubject, []);
    else onChange(nextSubject);
  };
  const setSelfSecPos = (pos: '' | 'top' | 'bottom') => {
    setSubject('self_security' + (pos ? '_' + pos : ''));
  };
  const setZone = (zone: string) => {
    onZoneAndSubjectChange!(cur.l1, [zone]); // 種別は指定なし（陣営のみ）に戻す
  };
  const handleL1 = (l1: string) => {
    if (l1 === 'self') {
      // 場所（手札/トラッシュ/セキュリティ）は保持する（例:「このカードが手札から
      // 破棄されたとき」を再選択しても場所が消えないように）
      const l2 = cur.l1 === 'self' && cur.l2 ? cur.l2 : '';
      setSubject(l2 ? (SUBJECT_L1L2_TO_CODE['self:' + l2] || 'self') : 'self');
      return;
    }
    const l2 = cur.l2 && (cur.l1 === l1 || (TGT_TOGGLE_L1.has(cur.l1) && TGT_TOGGLE_L1.has(l1))) && SUBJECT_L1L2_TO_CODE[l1 + ':' + cur.l2] ? cur.l2 : 'digimon';
    setSubject(SUBJECT_L1L2_TO_CODE[l1 + ':' + l2] || SUBJECT_L1L2_TO_CODE[l1 + ':digimon'] || l1);
  };
  const zoneOptionCodes = new Set([...SUBJECT_L2_FROM_ZONES.map((o) => o.code), ...(extraZoneOptions || []).map((o) => o.code)]);
  const handleL2 = (l2: string) => {
    if (zoneMode && zoneOptionCodes.has(l2)) { setZone(l2); return; }
    setSubject(SUBJECT_L1L2_TO_CODE[cur.l1 + ':' + l2]);
  };
  const baseL2Options = (cur.l1 === 'other_own' || cur.l1 === 'both_other') ? SUBJECT_L2.filter((o) => o.code !== 'player') : SUBJECT_L2;
  const l2Options = hasFromZones ? [...baseL2Options, ...SUBJECT_L2_FROM_ZONES, ...(extraZoneOptions || [])] : baseL2Options;
  const hasDigimonTamer = !suppressTypeButtons && TGT_TOGGLE_L1.has(cur.l1);
  const subjDigimonCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':digimon'];
  const subjTamerCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':tamer'];
  const subjCardCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':card'];
  const subjDigimonChecked = hasDigimonTamer && (effectiveL2 === 'digimon' || effectiveL2 === 'card');
  const subjTamerChecked = hasDigimonTamer && (effectiveL2 === 'tamer' || effectiveL2 === 'card');
  const subjExclusiveL2Options = l2Options.filter((o) => o.code !== 'digimon' && o.code !== 'tamer' && o.code !== 'card' && o.code !== 'option');
  // 〔オプション〕は〔デジモン〕〔テイマー〕と同じ行に出すが、1つだけ選ぶ（押すとデジモン/テイマーは外れる）
  const subjOptionCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':option'];
  const subjOptionChecked = hasDigimonTamer && effectiveL2 === 'option';
  const applySubjDigiTamer = (nextDigimon: boolean, nextTamer: boolean) => {
    if (nextDigimon && nextTamer) setSubject(subjCardCode);
    else if (nextDigimon) setSubject(subjDigimonCode);
    else if (nextTamer) setSubject(subjTamerCode);
    else setSubject(cur.l1);
  };
  // 第3段階: デジモンを選択している場合、または発動主体が「このカード」の場合
  // （このカードがテイマーの可能性もあるため、「このカード自身の下」に重ねられた
  // カードを指したいケース向け。例:「このテイマーの下から破棄されたとき」）に、
  // 進化元/重ねられているカードのサブ選択肢を出す
  const showStage3 = hasFromZones && (effectiveL2 === 'digimon' || cur.l1 === 'self');
  // 第4段階: テイマー選択時、または第3段階で進化元/重ねられているカードを選んだ時
  // （「破棄されたとき」の〔テイマー〕だけ＝テイマー本体のときは位置を出さない。〔進化元〕を押したら出す）
  const showStage4 = hasFromZones && (effectiveL2 === 'tamer' || (showStage3 && raw.family !== ''))
    && !(suppressTypeButtons && TGT_TOGGLE_L1.has(cur.l1) && raw.family === '');
  const setFamily = (family: TriggerStackFamily) => setSubject(joinTriggerSubjectSuffix(raw.base, family, family ? raw.pos : ''));
  const setPos = (pos: TriggerStackPos) => setSubject(joinTriggerSubjectSuffix(raw.base, raw.family || 'stacked', pos));
  // 「進化元」モード（破棄されたとき専用）: 進化元にある このカード／自分のカード／相手のカード（＋種類）
  const evoMatch = showEvoSourceL1 && hasEntry ? EVO_CARD_SUBJECT_RE.exec(subject || '') : null;
  const evoMode = !!evoMatch;
  const evoOwner = evoMatch ? evoMatch[1] : '';
  const evoType = evoMatch ? (evoMatch[2] || '') : '';
  const setEvoCard = (owner: string, type: string) => {
    setSubject(owner + '_evo_card' + (owner !== 'self' && type ? '_' + type : ''));
  };
  const l1Value = !hasEntry ? '__none__' : evoMode ? '__evo__' : TGT_TOGGLE_L1.has(cur.l1) ? '' : cur.l1;
  const l1RestOptions = [...(allowNone ? SUBJECT_L1_REST_WITH_NONE : SUBJECT_L1_REST), ...(showEvoSourceL1 ? [{ code: '__evo__', label: '進化元' }] : [])];
  return (
    <>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <MultiButtonGroup
          options={tgtToggleOptions(cur.l1)}
          values={hasEntry && !evoMode ? tgtToggleValues(cur.l1) : []}
          onToggle={(code, on) => handleL1(tgtToggleNextL1(hasEntry && !evoMode ? cur.l1 : '', code, on) || 'self')}
          accentColor={accentColor}
        />
        <ButtonGroup
          options={l1RestOptions}
          value={l1Value}
          onChange={(v) => {
            if (v === '__none__') { onClear && onClear(); }
            else if (v === '__evo__') { if (!evoMode) setEvoCard('self', ''); }
            else { handleL1(v); }
          }}
          accentColor={accentColor}
        />
      </div>
      {evoMode && (
        <div style={{ marginTop: 4 }}>
          <ButtonGroup
            options={EVO_CARD_OWNER_OPTIONS}
            value={evoOwner}
            onChange={(v) => setEvoCard(v || 'self', evoType)}
            accentColor={accentColor}
          />
          {evoOwner !== 'self' && (
            <div style={{ marginTop: 4 }}>
              <ButtonGroup
                options={EVO_CARD_TYPE_OPTIONS}
                value={evoType}
                onChange={(v) => setEvoCard(evoOwner, v || '')}
                accentColor={accentColor}
              />
            </div>
          )}
          <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
            {evoOwner === 'self'
              ? '進化元にあるこのカード（進化元効果のカード自身）が破棄されたとき（P-032 等）。'
              : '進化元にある' + (evoOwner === 'own' ? '自分' : '相手') + 'の' + (evoType ? EVO_CARD_TYPE_OPTIONS.find((o) => o.code === evoType)!.label : '') + 'カードが破棄されたとき。'}
            「このデジモンの進化元」等は 自分/このカード＞進化元 で選んでください。
          </div>
        </div>
      )}
      {!evoMode && hasDigimonTamer && (
        <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <MultiButtonGroup
            options={[{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }, ...(subjOptionCode ? [{ code: 'option', label: 'オプション' }] : [])]}
            values={[...(subjDigimonChecked ? ['digimon'] : []), ...(subjTamerChecked ? ['tamer'] : []), ...(subjOptionChecked ? ['option'] : [])]}
            onToggle={(code, on) => {
              if (code === 'option') { setSubject(on ? subjOptionCode : cur.l1); return; }
              applySubjDigiTamer(
                code === 'digimon' ? on : subjDigimonChecked,
                code === 'tamer' ? on : subjTamerChecked
              );
            }}
            accentColor={accentColor}
          />
          {subjExclusiveL2Options.length > 0 && (
            <ButtonGroup
              options={subjExclusiveL2Options}
              value={!subjDigimonChecked && !subjTamerChecked ? effectiveL2 : ''}
              onChange={handleL2}
              accentColor={accentColor}
            />
          )}
        </div>
      )}
      {/* suppressTypeButtons時（種別概念の無い単一ゾーン系トリガー）はこのフォールバックも
          出さない。hasDigimonTamerがfalseになる理由がsuppressTypeButtons以外
          （l1がown/opp/other_own/both以外）のときのみ従来通り表示する */}
      {!hasDigimonTamer && !suppressTypeButtons && cur.l1 !== 'self' && (
        <div style={{ marginTop: 4 }}>
          <ButtonGroup options={l2Options} value={effectiveL2} onChange={handleL2} accentColor={accentColor} />
        </div>
      )}
      {/* suppressTypeButtons時でも、場所（手札/トラッシュ/セキュリティ/デッキ）は別軸の情報
          なので種別とは独立して出す（「破棄されたとき」のように、辞書の「種別なし」フラグは
          デジモン/テイマー等の種別だけを隠したい意図で、場所まで隠す意図ではないケース向け） */}
      {/* 自分/相手＞進化元・重ねられているカード（「自分のデジモンの進化元が破棄されたとき」＝ own_evo_stack）も
          同じ行に並べる（以前は別の行（第3段階）にあり、場所の行からは選べなかった） */}
      {suppressTypeButtons && hasFromZones && TGT_TOGGLE_L1.has(cur.l1) && (() => {
        // 「破棄されたとき」: 自分/相手 →〔デジモン〕〔テイマー〕→〔進化元〕で「そのデジモンの進化元」「そのテイマーの下」を選ぶ
        // （12/15 ユーザー指定。テイマー＋進化元＝テイマーの下 own_tamer_stack（BT26-044 / BT27-032）、デジモン＋進化元＝own_evo_stack）
        const digiCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':digimon'] || cur.l1;
        const tamerCode = SUBJECT_L1L2_TO_CODE[cur.l1 + ':tamer'];
        const showKind = showEvoSourceL1 && !!tamerCode;
        const kind = showKind ? (cur.l2 === 'tamer' ? 'tamer' : cur.l2 === 'digimon' ? 'digimon' : '') : '';
        const underTamer = kind === 'tamer' && raw.family !== '';
        const setKind = (k: string) => {
          if (k === 'tamer') setSubject(raw.family ? joinTriggerSubjectSuffix(tamerCode, 'stacked', raw.pos) : tamerCode);
          else if (k === 'digimon') setSubject(raw.family ? joinTriggerSubjectSuffix(digiCode, underTamer ? 'evo' : raw.family, raw.pos) : digiCode);
          else setSubject(cur.l1);
        };
        return (
          <div style={{ marginTop: 4 }}>
            {showKind && (
              <div style={{ marginBottom: 4 }}>
                <ButtonGroup options={[{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }]} value={kind}
                  onChange={(v) => setKind(v === kind ? '' : v)} accentColor={accentColor} />
              </div>
            )}
            <ButtonGroup
              options={[...SUBJECT_L2_FROM_ZONES, { code: '__evo', label: kind === 'tamer' ? '進化元（テイマーの下）' : '進化元' },
                ...(kind === 'tamer' ? [] : [{ code: '__stacked', label: '重ねられているカード' }]),
                // 種類ボタンを出さないトリガー（破棄されたとき）でも、オプション（「自分/相手のオプションが破棄されたとき」）は選べる
                ...(SUBJECT_L1L2_TO_CODE[cur.l1 + ':option'] ? [{ code: 'option', label: 'オプション' }] : []),
                ...(SUBJECT_L1L2_TO_CODE[cur.l1 + ':linked'] ? [{ code: 'linked', label: 'リンクカード' }] : [])]}
              value={underTamer || raw.family === 'evo' ? '__evo' : raw.family === 'stacked' ? '__stacked' : effectiveL2}
              onChange={(v) => {
                if (v === '__evo' && kind === 'tamer') {
                  if (!underTamer) setSubject(joinTriggerSubjectSuffix(tamerCode, 'stacked', ''));
                  return;
                }
                if (v === '__evo' || v === '__stacked') {
                  const fam: TriggerStackFamily = v === '__evo' ? 'evo' : 'stacked';
                  if (raw.family === fam) return;
                  setSubject(joinTriggerSubjectSuffix(digiCode, fam, raw.family ? raw.pos : ''));
                  return;
                }
                handleL2(v);
              }}
              accentColor={accentColor}
            />
            {underTamer && <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>＝{cur.l1 === 'opp' ? '相手' : '自分'}のテイマーの下のカード</div>}
          </div>
        );
      })()}
      {/* 「このカード」+場所（例:「このカードが手札から破棄されたとき」）。
          zoneMode（〇〇が増えたとき）は「このカードの手札が増えた」等が意味を成さないため対象外 */}
      {!zoneMode && hasFromZones && cur.l1 === 'self' && (
        <div style={{ marginTop: 4 }}>
          <ButtonGroup
            options={[{ code: '', label: '指定なし' }, ...SUBJECT_L2_FROM_ZONES, { code: 'linked', label: 'リンクカード' }]}
            value={effectiveL2}
            onChange={(l2) => setSubject(l2 ? (SUBJECT_L1L2_TO_CODE['self:' + l2] || 'self') : 'self')}
            accentColor={accentColor}
          />
          {effectiveL2 && (
            <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ 「このカード」+場所はエンジン未実装です（保存はできますが動作しません）</div>
          )}
          {/* セキュリティのときだけ位置（上/下）。手札/トラッシュには積み重ね順の概念が無い */}
          {effectiveL2 === 'security' && (
            <div style={{ marginTop: 4 }}>
              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
              <ButtonGroup
                options={[{ code: '', label: '指定なし' }, { code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                value={selfSecPos}
                onChange={(v) => setSelfSecPos(v as '' | 'top' | 'bottom')}
                accentColor={accentColor}
              />
            </div>
          )}
        </div>
      )}
      {zoneMode && currentZone && ZONE_INCREASE_UNIMPLEMENTED.has(currentZone) && (
        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>⚠ デッキ/進化元以外は保存はできますがエンジンが現状対応していないため発火しません</div>
      )}
      {!evoMode && showStage3 && !(suppressTypeButtons && TGT_TOGGLE_L1.has(cur.l1)) && (
        <div style={{ marginTop: 4 }}>
          <ButtonGroup
            options={[{ code: '', label: '指定なし' }, { code: 'evo', label: '進化元' }, { code: 'stacked', label: '重ねられているカード' }]}
            value={raw.family}
            onChange={(v) => setFamily((v || '') as TriggerStackFamily)}
            accentColor={accentColor}
          />
        </div>
      )}
      {!evoMode && showStage4 && (
        <div style={{ marginTop: 4 }}>
          <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>位置:</span>
          <ButtonGroup
            options={[{ code: '', label: '指定なし（どのカードでも）' }, { code: 'top', label: '一番上だけ' }, { code: 'bottom', label: '一番下だけ' }]}
            value={raw.pos}
            onChange={(v) => setPos((v || '') as TriggerStackPos)}
            accentColor={accentColor}
          />
          {/* 発動主体の位置は「破棄されたカードがその位置だったときだけ」の意味（エンジン fireWhenEvoDiscardTriggers の _top/_bottom）。
              以前は〔選んで〕〔上〕〔下〕で、「テイマーの下のカード」に〔下〕が選ばれていた（12/15 BT25-029・ST24-11・BT27-032） */}
          <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>テキストに「一番上の」「一番下の」と書かれているときだけ選ぶ</div>
        </div>
      )}
    </>
  );
}

// 最も多いプレイヤー = 自分/相手のうち、指定ゾーン（セキュリティ/トラッシュ/手札/進化元）の
// 枚数が最も多い方のプレイヤー1人を対象にする。エンジン未実装（比較ロジックが無い）
const MOST_PLAYER_METRICS = [
  { code: 'security', label: 'セキュリティ' },
  { code: 'trash', label: 'トラッシュ' },
  { code: 'hand', label: '手札' },
  { code: 'evo_source', label: '進化元' },
];
const TARGET_SEL_UNIMPLEMENTED = new Set([
  'opp_security', 'target_other_own_card', 'target_other_own_tamer', 'opponent_tamer',
  'own_option', 'opponent_option',
  'most_security_player', 'most_trash_player', 'most_hand_player', 'most_evo_source_player',
  // 「両方（自分/相手）」＝側を問わず該当する全てが対象。「他」(other_own)と違い
  // このカード自身も対象に含む。エンジン未実装のプレースホルダー
  'both', 'both_card', 'both_tamer',
]);
const TARGET_SEL_L1 = [
  // target:''（空文字）はrecipe.ts保存時にfalsy判定でtargetフィールドごと省かれるため、
  // 実質的に「対象なし」と同じ結果になる（対象を持たないアクション用）
  { code: '', label: 'なし' },
  { code: 'self', label: 'このカード' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'other_own', label: '自分の他' }, { code: 'both_other', label: '自分/相手の他' },
  // 自分/相手どちらでも該当する全てが対象（このカードを含む）。例:「デジモン1体をレストできる」
  // ボタン自体は単独では出さず、下の「自分」「相手」を両方トグルすると自動でこのコードになる
  // （登場/使用ボタンと同じ操作感）。describeTarget等のラベル逆引き用にリストには残す
  { code: 'both', label: '両方（自分/相手）' },
  { code: 'same_target', label: 'そのデジモン' },
  { code: 'most', label: '最も多いプレイヤー' },
];
// 「アクションの対象」L1のうち「自分」「相手」は複数選択できるトグルボタンにする
// （両方押すと'both'に自動で切り替わる。登場/使用ボタンと同じ操作感）。
// それ以外（既定/このカード/他/そのデジモン/最も多いプレイヤー）は従来通り単一選択のまま
const TARGET_SEL_OWN_OPP = TARGET_SEL_L1.filter((o) => o.code === 'own' || o.code === 'opp');
// 対象の「自分 / 相手 / 他」トグル。「他」=このカード（このデジモン）を含めない。
//   自分        → own（このカードも含めた自分のデジモン）
//   自分+他     → target_other_own（他の自分のデジモン）
//   自分+相手   → both（このカードも含めた、自分/相手どちらでもいいデジモン）
//   自分+相手+他 → both_other（他のデジモン。自分/相手どちらでもいい）
//   相手        → opp（「他」ボタンは自分を選んだときだけ表示）
const TARGET_SEL_OWN_OPP_OTHER = [
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'other', label: '他' },
];
const TGT_TOGGLE_L1 = new Set(['own', 'opp', 'other_own', 'both', 'both_other']);
// 「他」ボタンは「自分」が選ばれているときだけ出す
function tgtToggleOptions(l1: string) {
  return tgtToggleValues(l1).includes('own') ? TARGET_SEL_OWN_OPP_OTHER : TARGET_SEL_OWN_OPP_OTHER.filter((o) => o.code !== 'other');
}
function tgtToggleValues(l1: string): string[] {
  const v: string[] = [];
  if (l1 === 'own' || l1 === 'other_own' || l1 === 'both' || l1 === 'both_other') v.push('own');
  if (l1 === 'opp' || l1 === 'both' || l1 === 'both_other') v.push('opp');
  if (l1 === 'other_own' || l1 === 'both_other') v.push('other');
  return v;
}
function tgtToggleNextL1(l1: string, code: string, on: boolean): string {
  const cur = tgtToggleValues(l1);
  let own = code === 'own' ? on : cur.includes('own');
  const opp = code === 'opp' ? on : cur.includes('opp');
  let other = code === 'other' ? on : cur.includes('other');
  // 「他」は自分を選んでいるときだけ表示する。自分を外したら「他」も外す
  if (!own) other = false;
  if (own && opp) return other ? 'both_other' : 'both';
  if (own) return other ? 'other_own' : 'own';
  if (opp) return 'opp';
  return '';
}
// 自分/相手/他 の切替では、選んでいた「デジモン/カード/テイマー」等を引き継ぐ（新しい組合せに無ければ''）
function tgtKeepL2(curL1: string, curL2: string, l1: string): string {
  if (!curL2) return '';
  if (curL1 !== l1 && !(TGT_TOGGLE_L1.has(curL1) && TGT_TOGGLE_L1.has(l1))) return '';
  return TARGET_SEL_L1L2_TO_CODE[l1 + ':' + curL2] ? curL2 : '';
}
const TARGET_SEL_L1_REST = TARGET_SEL_L1.filter((o) => !TGT_TOGGLE_L1.has(o.code));
// TARGET_SEL_L1_RESTには code:'' の「なし」が含まれるため、自分/相手/両方選択中に
// 「REST側は何も選ばれていない」ことを表すのに空文字は使えない（「なし」と誤って
// 一致してハイライトされてしまう）。どの実コードとも一致しない番兵値を使う
const TARGET_SEL_NONE_ACTIVE = ' none';
// 通常（場所を表示する必要のないアクション）のL2一覧。セキュリティはここには含めず、
// 「破棄する」等の場所を表示する必要があるアクションでのみ表示する（下記TARGET_SEL_L2_FROM_ZONES）
const TARGET_SEL_L2: Record<string, { code: string; label: string }[]> = {
  own: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'option', label: 'オプション' },
    // セキュリティデジモン（「自分のセキュリティデジモン全てをDP+」等。own_security）。
    // 破棄する等の場所ボタン「セキュリティ」と同じコードなので、そちらがあるときは重複させない（tgtL2Uniq）
    { code: 'security', label: 'セキュリティデジモン' },
  ],
  opp: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'option', label: 'オプション' },
    { code: 'security', label: 'セキュリティデジモン' },
    { code: 'player', label: 'プレイヤー' },
  ],
  other_own: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
  ],
  both: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    // お互いのオプション（自分/相手を両方押したとき。both_option）
    { code: 'option', label: 'オプション' },
  ],
  // 他のデジモン/テイマー（自分/相手どちらでも。このカード以外。P-187「他のデジモン/テイマー1体をセキュリティの上か下に置く」）
  both_other: [
    { code: 'digimon', label: 'デジモン' },
    { code: 'card', label: 'カード' },
    { code: 'tamer', label: 'テイマー' },
    { code: 'option', label: 'オプション' },
  ],
};
// 対象の種類ボタンと場所ボタンを並べたとき、同じコード（セキュリティ）が2つ出ないようにする（後の場所ボタン側を残す）
function tgtL2Uniq(opts: { code: string; label: string }[]): { code: string; label: string }[] {
  return opts.filter((o, i) => !opts.some((x, j) => j > i && x.code === o.code));
}
// hasFromZonesフラグを持つアクション（破棄する/〇〇に置く/デッキに戻す/手札に加える/
// 手札に戻す等、場所/位置/裏表の表示が必要なアクション）を選択中のときだけ、通常のL2一覧に
// 追加で表示するゾーン系オプション（＝「場所」）。旧DISCARD_ZONE_MAP/PLACE_ZONE_MAPが
// 担っていた「場所」概念を対象欄のL2に統合するためのもの。
// プレイヤーはこれらのアクションでは対象にならないため含めない
const TARGET_SEL_L2_FROM_ZONES: Record<string, { code: string; label: string }[]> = {
  own: [
    { code: 'hand', label: '手札' },
    { code: 'trash', label: 'トラッシュ' },
    { code: 'security', label: 'セキュリティ' },
    { code: 'deck', label: 'デッキ' },
    { code: 'battle_area', label: 'バトルエリア' },
    { code: 'linked', label: 'リンクカード' },
  ],
  opp: [
    { code: 'hand', label: '手札' },
    { code: 'trash', label: 'トラッシュ' },
    { code: 'security', label: 'セキュリティ' },
    { code: 'deck', label: 'デッキ' },
    { code: 'battle_area', label: 'バトルエリア' },
    { code: 'linked', label: 'リンクカード' },
  ],
  both: [
    { code: 'hand', label: '手札' },
    { code: 'trash', label: 'トラッシュ' },
    { code: 'security', label: 'セキュリティ' },
    { code: 'deck', label: 'デッキ' },
    { code: 'battle_area', label: 'バトルエリア' },
    { code: 'linked', label: 'リンクカード' },
  ],
};
const TARGET_SEL_L1L2_TO_CODE: Record<string, string> = {
  'own:digimon': 'own', 'own:card': 'own_card', 'own:tamer': 'own_tamer', 'own:option': 'own_option', 'own:security': 'own_security',
  'opp:digimon': 'opponent', 'opp:card': 'opponent_card', 'opp:tamer': 'opponent_tamer', 'opp:option': 'opponent_option', 'opp:player': 'opp_player', 'opp:security': 'opp_security',
  'other_own:digimon': 'target_other_own', 'other_own:card': 'target_other_own_card', 'other_own:tamer': 'target_other_own_tamer',
  'both:digimon': 'both', 'both:card': 'both_card', 'both:tamer': 'both_tamer', 'both:option': 'both_option',
  'both_other:digimon': 'both_other', 'both_other:card': 'both_other_card', 'both_other:tamer': 'both_other_tamer', 'both_other:option': 'both_other_option',
  'most:security': 'most_security_player', 'most:trash': 'most_trash_player', 'most:hand': 'most_hand_player', 'most:evo_source': 'most_evo_source_player',
  // 旧DISCARD_ZONE_MAP/PLACE_ZONE_MAPが担っていた場所（手札/トラッシュ/バトルエリア/
  // リンクカード）を対象欄のL2に統合した新規コード（hasFromZonesアクションのときのみ選択可）
  'own:hand': 'own_hand', 'own:trash': 'own_trash', 'own:deck': 'own_deck', 'own:battle_area': 'own_battle_area', 'own:linked': 'own_linked',
  'opp:hand': 'opponent_hand', 'opp:trash': 'opponent_trash', 'opp:deck': 'opponent_deck', 'opp:battle_area': 'opponent_battle_area', 'opp:linked': 'opponent_linked',
  'both:hand': 'both_hand', 'both:trash': 'both_trash', 'both:security': 'both_security', 'both:deck': 'both_deck', 'both:battle_area': 'both_battle_area', 'both:linked': 'both_linked',
};
const TARGET_SEL_CODE_TO_L1L2: Record<string, { l1: string; l2: string }> = {
  '': { l1: '', l2: '' },
  self: { l1: 'self', l2: '' },
  self_card: { l1: 'self', l2: '' },
  // L1（自分/相手/他/両方）だけ選んでいてL2（デジモン等）を未選択の状態を表す番兵コード。
  // 「デジモン」がデフォルトで自動選択されないようにするためhandleTgtL1から使う
  own_none: { l1: 'own', l2: '' },
  opponent_none: { l1: 'opp', l2: '' },
  target_other_own_none: { l1: 'other_own', l2: '' },
  both_none: { l1: 'both', l2: '' },
  own: { l1: 'own', l2: 'digimon' },
  own_card: { l1: 'own', l2: 'card' },
  own_tamer: { l1: 'own', l2: 'tamer' },
  own_option: { l1: 'own', l2: 'option' },
  own_security: { l1: 'own', l2: 'security' },
  opponent: { l1: 'opp', l2: 'digimon' },
  opponent_card: { l1: 'opp', l2: 'card' },
  opponent_tamer: { l1: 'opp', l2: 'tamer' },
  opponent_option: { l1: 'opp', l2: 'option' },
  opp_player: { l1: 'opp', l2: 'player' },
  opp_security: { l1: 'opp', l2: 'security' },
  target_other_own: { l1: 'other_own', l2: 'digimon' },
  target_other_own_card: { l1: 'other_own', l2: 'card' },
  target_other_own_tamer: { l1: 'other_own', l2: 'tamer' },
  both: { l1: 'both', l2: 'digimon' },
  // 「他のデジモン（自分/相手どちらでも。このデジモン以外）」。自分+相手+他 のトグルで選ぶ
  both_other: { l1: 'both_other', l2: 'digimon' },
  both_other_card: { l1: 'both_other', l2: 'card' },
  both_other_tamer: { l1: 'both_other', l2: 'tamer' },
  both_other_option: { l1: 'both_other', l2: 'option' },
  both_option: { l1: 'both', l2: 'option' },
  both_card: { l1: 'both', l2: 'card' },
  both_tamer: { l1: 'both', l2: 'tamer' },
  same_target: { l1: 'same_target', l2: '' },
  // 効果1で「そのデジモン」を選んだ場合の実コード（トリガー発火元カードを指す。
  // same_targetの「直前選択カードを再利用」とは別物だが、ボタンの見た目は共有する）
  target_trigger_source: { l1: 'same_target', l2: '' },
  most_security_player: { l1: 'most', l2: 'security' },
  most_trash_player: { l1: 'most', l2: 'trash' },
  most_hand_player: { l1: 'most', l2: 'hand' },
  most_evo_source_player: { l1: 'most', l2: 'evo_source' },
  own_hand: { l1: 'own', l2: 'hand' },
  own_trash: { l1: 'own', l2: 'trash' },
  own_deck: { l1: 'own', l2: 'deck' },
  own_battle_area: { l1: 'own', l2: 'battle_area' },
  own_linked: { l1: 'own', l2: 'linked' },
  opponent_hand: { l1: 'opp', l2: 'hand' },
  opponent_trash: { l1: 'opp', l2: 'trash' },
  opponent_deck: { l1: 'opp', l2: 'deck' },
  opponent_battle_area: { l1: 'opp', l2: 'battle_area' },
  opponent_linked: { l1: 'opp', l2: 'linked' },
  both_hand: { l1: 'both', l2: 'hand' },
  both_trash: { l1: 'both', l2: 'trash' },
  both_security: { l1: 'both', l2: 'security' },
  both_deck: { l1: 'both', l2: 'deck' },
  both_battle_area: { l1: 'both', l2: 'battle_area' },
  both_linked: { l1: 'both', l2: 'linked' },
};
// 対象の「場所」（手札/トラッシュ等）の複数選択。例: 自分+手札+トラッシュ → own_hand_or_trash（L2は 'hand+trash'）。
// 「自分の手札/トラッシュから〇〇する」を対象欄だけで設定できるようにする（エンジン未対応のコードあり）
const MULTI_ZONE_L2 = ['hand', 'trash', 'deck', 'security', 'battle_area', 'linked'];
const isZoneL2 = (l2: string) => !!l2 && l2.split('+').every((z) => MULTI_ZONE_L2.includes(z));
{
  const prefixes: Record<string, string> = { own: 'own', opp: 'opponent', both: 'both' };
  Object.keys(prefixes).forEach((l1) => {
    for (let mask = 1; mask < (1 << MULTI_ZONE_L2.length); mask++) {
      const zs = MULTI_ZONE_L2.filter((_, i) => mask & (1 << i));
      if (zs.length < 2) continue;
      const code = prefixes[l1] + '_' + zs.join('_or_');
      TARGET_SEL_L1L2_TO_CODE[l1 + ':' + zs.join('+')] = code;
      TARGET_SEL_CODE_TO_L1L2[code] = { l1, l2: zs.join('+') };
    }
  });
}
// 対象の種類（デジモン/テイマー/オプション）の複数選択。1種類なら従来の対象コード（own / own_tamer 等）、
// 2種類以上なら「カード」の対象コード＋cond_type「デジモン,テイマー」等（JSONでは filter.type_in）で保存する
const TYPE_SEL_JA: Record<string, string> = { digimon: 'デジモン', tamer: 'テイマー', option: 'オプション' };
const TYPE_SEL_CODES = Object.keys(TYPE_SEL_JA);
// 対象コード（L2）と条件から、選ばれている種類を逆算する
function typeSelOf(l2: string, conds: ConditionPair[]): string[] {
  if (TYPE_SEL_CODES.includes(l2)) return [l2];
  return typeSelMulti(l2, conds) || [];
}
// 2種類以上の複数選択中なら、その種類一覧（そうでなければ null）
function typeSelMulti(l2: string, conds: ConditionPair[]): string[] | null {
  if (l2 !== 'card') return null;
  const tc = conds.find((c) => c.base === 'cond_type');
  if (!tc) return null;
  const vals = (tc.value || '').split(',').map((s) => s.trim());
  const types = TYPE_SEL_CODES.filter((t) => vals.includes(TYPE_SEL_JA[t]));
  return types.length >= 2 ? types : null;
}
// その「自分/相手/他/両方」で選べる種類ボタン
function typeSelOptions(l1: string): { code: string; label: string }[] {
  return TYPE_SEL_CODES.filter((t) => TARGET_SEL_L1L2_TO_CODE[l1 + ':' + t]).map((t) => ({ code: t, label: TYPE_SEL_JA[t] }));
}
// 種類の選択結果 → { 対象コード（数の指定なし）, cond_type を除いた条件に足す cond_type }
function typeSelApply(l1: string, types: string[], conds: ConditionPair[]): { base: string; conds: ConditionPair[] } {
  const rest = conds.filter((c) => c.base !== 'cond_type');
  const ordered = TYPE_SEL_CODES.filter((t) => types.includes(t));
  if (ordered.length === 0) return { base: '', conds: rest };
  if (ordered.length === 1) return { base: TARGET_SEL_L1L2_TO_CODE[l1 + ':' + ordered[0]] || '', conds: rest };
  return { base: TARGET_SEL_L1L2_TO_CODE[l1 + ':card'] || '', conds: [...rest, { base: 'cond_type', value: ordered.map((t) => TYPE_SEL_JA[t]).join(',') }] };
}

// 対象欄の単一選択ボタン列（カード/オプション/手札/トラッシュ…）。場所ボタンだけは複数選べる
function TargetL2Group({ options, value, onChange, l1, accentColor }: { options: { code: string; label: string }[]; value: string; onChange: (l2: string) => void; l1: string; accentColor?: string }) {
  const cur = isZoneL2(value) ? value.split('+') : (value ? [value] : []);
  return (
    <MultiButtonGroup
      options={options}
      values={cur}
      onToggle={(code, on) => {
        // 選択中のボタンを押しても外さない（外すと対象そのものが消えるため）。場所同士だけ足し引きできる
        if (!MULTI_ZONE_L2.includes(code) || !isZoneL2(value)) { if (on) onChange(code); return; }
        const next = MULTI_ZONE_L2.filter((z) => (z === code ? on : cur.includes(z)));
        const l2 = next.join('+');
        // その組み合わせのコードが無い（例: プレイヤー系）なら単一選択に戻す
        if (next.length === 0) return;
        onChange((next.length === 1 || TARGET_SEL_L1L2_TO_CODE[l1 + ':' + l2]) ? l2 : code);
      }}
      accentColor={accentColor}
    />
  );
}

// アクションの対象コード（例:"opponent:1"）→ 対応する発動条件/トリガー条件の「対象」コードに
// 変換する（「対象と同じ」チェックボックス用）。対象側にしか無い種別（オプション/セキュリティ/
// プレイヤー/そのデジモン/最も多いプレイヤー等）は条件の対象に対応が無いためundefinedを返す
function targetBaseToCondSubject(targetStr: string | undefined): string | undefined {
  if (!targetStr) return undefined;
  const base = targetStr.split(':')[0];
  if (base === 'self_card') return 'self_card';
  if (base === 'self') return 'self';
  const l1l2 = TARGET_SEL_CODE_TO_L1L2[base];
  if (!l1l2 || !l1l2.l1 || l1l2.l1 === 'same_target' || l1l2.l1 === 'most') return undefined;
  return COND_SUBJECT_L1L2_TO_CODE[l1l2.l1 + ':' + l1l2.l2];
}

// よく使うトリガー:
// - 'event' 種別（登場時/進化時/アタック時/アタック終了時/消滅時）は実際に起きる出来事。
//   発動ターン(自分/相手/お互い)を選ぶと、トリガーコード自体は変えず
//   cond_during_own_turn/cond_during_opp_turnを条件として追加する（お互い=条件なし）。
//   「誰がアタックしたか」等の主体は発動ターンではなく発動主体(subject)で表現する
//   （on_attack 等の source-only トリガーは、他カードの subject 付き反応レシピも
//    _scanReactiveSubjectsForSourceOnly が拾うため、when_opp_attack 等の専用トリガー
//    コードに切り替える必要が無い。かつ trigger_conditions も使えるためこちらが高機能）。
// - 'timing' 種別（メイン/ターン開始時/ターン終了時/継続効果/メインフェイズ開始時）は
//   発動ターンによってトリガーコード自体が切り替わる。
//   engine未実装の組み合わせ（例: メイン+相手）も選べるようにするため、実在しない
//   プレースホルダーコードを用意している（isImplemented:falseの箇所）。
type TimingKey = 'self' | 'opp' | 'any';
interface TriggerFamily {
  code: string; // ボタンのkey
  label: string;
  kind: 'event' | 'timing';
  variants?: Record<TimingKey, string>; // kind='timing'のときのみ
  implemented?: Partial<Record<TimingKey, boolean>>; // 未指定=true扱い
}
const COMMON_TRIGGER_FAMILIES: TriggerFamily[] = [
  { code: 'on_play', label: '登場時', kind: 'event' },
  { code: 'on_evolve', label: '進化時', kind: 'event' },
  { code: 'on_move', label: '移動時', kind: 'event' },
  { code: 'on_link', label: 'リンク時', kind: 'event' },
  // アタック時/アタック終了時は event 種別（トリガーコード自体は on_attack/on_attack_end 固定）。
  // 「誰がアタックしたか」は発動主体（subject: self/own/other_own/opp）で表現する
  // （on_attack は source-only トリガーだが、subject 付きの他カードの反応レシピも
  //   _scanReactiveSubjectsForSourceOnly が拾ってくれるため、when_opp_attack 等の
  //   専用トリガーコードに切り替える必要が無い。かつ trigger_conditions もそちらでは
  //   使えないため、subject 方式の方が高機能）。「誰のターンか」は発動ターンが
  //   別途 cond_during_own_turn/opp_turn を付与する。
  // ※ on_attack_end は現状 _scanReactiveSubjectsForSourceOnly の対象外のため、
  //   subject:'opp' 等の他カード反応は拾えない（要エンジン対応）
  { code: 'on_attack', label: 'アタック時', kind: 'event' },
  { code: 'on_attack_end', label: 'アタック終了時', kind: 'event' },
  { code: 'on_destroy', label: '消滅時', kind: 'event' },
  // 破棄（トリガーコード discard。辞書の「破棄されたとき」）。押すと［する］［される］を選べる（DISCARD_TRIGGER_CODE 参照）
  { code: 'discard', label: '破棄', kind: 'event' },
  {
    code: 'main', label: 'メイン', kind: 'timing',
    variants: { self: 'main', opp: 'opp_main', any: 'any_main' },
    implemented: { self: true, opp: false, any: false },
  },
  {
    code: 'turn_start', label: 'ターン開始時', kind: 'timing',
    variants: { self: 'on_own_turn_start', opp: 'on_opp_turn_start', any: 'on_any_turn_start' },
    implemented: { self: true, opp: true, any: false },
  },
  {
    code: 'turn_end', label: 'ターン終了時', kind: 'timing',
    variants: { self: 'on_own_turn_end', opp: 'on_opp_turn_end', any: 'on_any_turn_end' },
    implemented: { self: true, opp: true, any: true },
  },
  {
    code: 'during_turn', label: '継続効果', kind: 'timing',
    variants: { self: 'during_own_turn', opp: 'during_opp_turn', any: 'during_any_turn' },
    implemented: { self: true, opp: true, any: true },
  },
  {
    code: 'main_phase_start', label: 'メインフェイズ開始時', kind: 'timing',
    variants: { self: 'on_main_phase_start', opp: 'on_opp_main_phase_start', any: 'on_any_main_phase_start' },
    implemented: { self: true, opp: true, any: false },
  },
];
// キーワード効果のレシピ作成画面でのみ選べるトリガー。通常のカードレシピでは
// 「相手のアクティブフェイズ開始時」のような出来事を使うことがまず無いため、
// 選択肢を汚さないようにこちらに分離している（isKeywordMode時のみ結合して使う）
const KEYWORD_ONLY_TRIGGER_FAMILIES: TriggerFamily[] = [
  {
    code: 'active_phase_start', label: 'アクティブフェイズ開始時', kind: 'timing',
    variants: { self: 'on_own_active_phase_start', opp: 'on_opp_active_phase_start', any: 'on_any_active_phase_start' },
    implemented: { self: false, opp: false, any: false },
  },
];
// 【アタック時】【アタック終了時】ファミリーの全バリアントコード。
// アタック対象(cond_attack_target_*)関連のUIをこのトリガーのときだけ出す判定に使う
const ATTACK_TRIGGER_CODES = ['on_attack', 'when_opp_attack', 'on_any_attack', 'on_attack_end', 'when_opp_attack_end', 'on_any_attack_end'];
// 【リンク時】のときだけ、リンクする側/される側を選べるUIを出す判定に使う
const LINK_TRIGGER_CODES = ['on_link'];
// 「ブロック」(辞書のトリガー block) のときだけ、［する］［される］を選べるUIを出す（step.block_role）
const BLOCK_TRIGGER_CODE = 'block';
// アクション「オープン」の場所 → 実際のアクションコード（hand_open＝手札をオープン は ⚠ エンジン未対応）
const OPEN_ZONE_ACTIONS: { code: string; label: string; action: string }[] = [
  { code: 'deck', label: 'デッキ', action: 'deck_open' },
  { code: 'security', label: 'セキュリティ', action: 'security_open' },
  { code: 'hand', label: '手札', action: 'hand_open' },
];
const OPEN_ACTION_CODES = new Set(OPEN_ZONE_ACTIONS.map((z) => z.action));
// 効果1の「＋ 一緒に行う」で、対象を持たず数値だけで済むアクション（それ以外は「同じ対象」にする）
const BUNDLE_VALUE_ONLY = new Set(['draw', 'memory_plus', 'memory_minus', 'memory', 'recover', 'deck_open', 'delay']);
// 複数選んだときに値の箱を出すアクション（辞書の「数値の意味」があるものも出す）
const BUNDLE_NEEDS_VALUE = new Set(['draw', 'memory_plus', 'memory_minus', 'memory', 'recover', 'dp_plus', 'dp_minus', 'deck_open', 'dedigivolve']);
// 「カードが戻ったとき」(辞書のトリガー deck_bounce) のときだけ、戻った先（手札/デッキ）を選べるUIを出す（step.returned_to）
const RETURNED_TRIGGER_CODE = 'deck_bounce';
// 「破棄」トリガー: ［する］＝（発動主体の側が）効果で破棄したとき＝原因「効果で」＋原因の対象「自分」（このデジモンの効果なら「このデジモン」）。
// ［される］＝カードが破棄されたとき（原因の指定なし。「効果で破棄されたとき」等は下の原因選択で足す）。
// 「自分の手札が自分の効果で破棄されたとき」と「自分が手札を破棄したとき」は同じデータになる
const DISCARD_TRIGGER_CODE = 'discard';
// 「破棄」トリガーの「どこから」（破棄元のゾーン。step.trigger_from。エンジンの fireWhenEvoDiscardTriggers / 手札の破棄が読む）
const DISCARD_TRIGGER_FROM_OPTIONS = [
  { code: 'hand', label: '手札' },
  // バトルエリアから破棄されたとき（ビショップ・デヴァイス P-161 等。場のオプション・デジモン）
  { code: 'battle_area', label: 'バトルエリア' },
  { code: 'evo_source', label: '進化元' },
  { code: 'tamer', label: 'テイマーの下' },
  // デッキ（上から破棄等）・セキュリティからの破棄は ⚠ エンジン未対応（破棄されたときのトリガーを誘発していない）
  { code: 'deck', label: 'デッキ' },
  { code: 'security', label: 'セキュリティ' },
  { code: 'trash', label: 'トラッシュ' },
];
const DISCARD_TRIGGER_FROM_UNIMPLEMENTED = new Set(['deck', 'security', 'trash']);

// ===== 「破棄」トリガーの発動主体（誰の・どこから・種類。12/8 ユーザー指定）=====
// 保存の形は今までどおり（subject / subject の配列＝OR / trigger_from）。画面だけ「誰の」「どこから」「種類」に分けて見せる。
// 読み込みでは subject と trigger_from から組み立て、ボタンを押したときだけ両方を作り直す（開いて保存しただけなら変わらない）
type DiscardWho = '' | 'self' | 'own' | 'opp' | 'both';
const DISCARD_WHO_OPTIONS = [{ code: 'self', label: 'このカード' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }];
const DISCARD_ZONE_OPTIONS = [
  { code: 'hand', label: '手札' }, { code: 'battle_area', label: 'バトルエリア' }, { code: 'evo_source', label: '進化元' },
  { code: 'tamer', label: 'テイマーの下' }, { code: 'linked', label: 'リンクカード' }, { code: 'deck', label: 'デッキ' }, { code: 'security', label: 'セキュリティ' },
  { code: 'trash', label: 'トラッシュ' },
];
const DISCARD_TYPE_OPTIONS = [{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }, { code: 'option', label: 'オプション' }];
// trigger_from にも書く場所（手札・テイマーの下・リンクカードは subject だけで表す。今までのレシピの書き方に合わせる）
const DISCARD_ZONE_WITH_FROM = new Set(['battle_area', 'evo_source', 'deck', 'security', 'trash']);
export function parseDiscardSubject(code: string): { who: DiscardWho; zone: string; type: string } | null {
  const c = String(code || '');
  if (c === '') return { who: '', zone: '', type: '' };
  if (c === 'self') return { who: 'self', zone: '', type: '' };
  let m = c.match(/^self_(hand|deck|security|trash|linked)$/); if (m) return { who: 'self', zone: m[1], type: '' };
  if (c === 'self_evo_card') return { who: 'self', zone: 'evo_source', type: '' };
  // このテイマーの下のカード（BT26-091 で確認済みの形）
  if (c === 'self_stack') return { who: 'self', zone: 'tamer', type: '' };
  m = c.match(/^(own|opp)_(hand|deck|security|trash)$/); if (m) return { who: m[1] as DiscardWho, zone: m[2], type: '' };
  m = c.match(/^(own|opp)_evo_stack$/); if (m) return { who: m[1] as DiscardWho, zone: 'evo_source', type: '' };
  m = c.match(/^(own|opp)_tamer_stack$/); if (m) return { who: m[1] as DiscardWho, zone: 'tamer', type: '' };
  m = c.match(/^(own|opp|both)_linked$/); if (m) return { who: m[1] as DiscardWho, zone: 'linked', type: '' };
  m = c.match(/^(own|opp|both)_(option|tamer)$/); if (m) return { who: m[1] as DiscardWho, zone: 'battle_area', type: m[2] };
  if (c === 'both_digimon') return { who: 'both', zone: 'battle_area', type: 'digimon' };
  m = c.match(/^(own|opp)$/); if (m) return { who: m[1] as DiscardWho, zone: '', type: '' };
  m = c.match(/^(own|opp|both)_card$/); if (m) return { who: m[1] as DiscardWho, zone: '', type: '' };
  if (c === 'both') return { who: 'both', zone: '', type: '' };
  return null;
}
// 今の subject の並びと trigger_from から、誰の・どこから・種類 を作る。読み取れない subject があれば null（今までの選び方を出す）
export function readDiscardSubject(subjects: string[], fromZones: string[] | undefined): { who: DiscardWho; zones: string[]; type: string } | null {
  const parts = (subjects.length > 0 ? subjects : ['']).map(parseDiscardSubject);
  if (parts.some((p) => !p)) return null;
  const ps = parts as { who: DiscardWho; zone: string; type: string }[];
  const sides = new Set(ps.map((p) => p.who).filter(Boolean));
  let who: DiscardWho = '';
  if (sides.has('self')) who = sides.size === 1 ? 'self' : '';
  else if (sides.has('both') || (sides.has('own') && sides.has('opp'))) who = 'both';
  else if (sides.has('own')) who = 'own';
  else if (sides.has('opp')) who = 'opp';
  if (sides.has('self') && sides.size > 1) return null;
  const zones = [...new Set([...ps.map((p) => p.zone).filter(Boolean), ...(fromZones || [])])];
  const type = ps.map((p) => p.type).find(Boolean) || '';
  return { who, zones: DISCARD_ZONE_OPTIONS.map((o) => o.code).filter((z) => zones.includes(z)), type };
}
export function composeDiscardSubject(who: DiscardWho, zones: string[], type: string): { subjects: string[]; fromZones: string[] } {
  const sides: ('own' | 'opp')[] = who === 'both' ? ['own', 'opp'] : (who === 'own' || who === 'opp') ? [who] : [];
  const out: string[] = [];
  const add = (c: string) => { if (!out.includes(c)) out.push(c); };
  // 誰のを選んでいない（誰のカードでも）: 場所は全部 trigger_from で持つ（以前は手札・テイマーの下・リンクカードが残らず、
  // 「どこから」のボタンが押せないように見えていた）
  if (who === '') return { subjects: [''], fromZones: zones.slice() };
  if (zones.length === 0) add(who === 'self' ? 'self' : who + '_card');
  zones.forEach((z) => {
    if (who === 'self') {
      add(z === 'hand' ? 'self_hand' : z === 'deck' ? 'self_deck' : z === 'security' ? 'self_security' : z === 'trash' ? 'self_trash' : z === 'evo_source' ? 'self_evo_card' : z === 'linked' ? 'self_linked' : z === 'tamer' ? 'self_stack' : 'self');
      return;
    }
    if (z === 'linked') { add(who + '_linked'); return; }
    if (z === 'battle_area') {
      if (type === 'option' || type === 'tamer') add(who + '_' + type);
      else if (type === 'digimon') { if (who === 'both') add('both_digimon'); else add(who); }
      else add(who + '_card');
      return;
    }
    sides.forEach((s) => {
      if (z === 'hand' || z === 'deck' || z === 'security' || z === 'trash') add(s + '_' + z);
      else if (z === 'evo_source') add(s + '_evo_stack');
      else if (z === 'tamer') add(s + '_tamer_stack');
    });
  });
  return { subjects: out.length > 0 ? out : [''], fromZones: zones.filter((z) => DISCARD_ZONE_WITH_FROM.has(z)) };
}
function DiscardSubjectPicker({ who, zones, type, onChange }: { who: DiscardWho; zones: string[]; type: string; onChange: (who: DiscardWho, zones: string[], type: string) => void }) {
  const whoVals = who === 'both' ? ['own', 'opp'] : who ? [who] : [];
  const toggleWho = (code: string, on: boolean) => {
    if (code === 'self') { onChange(on ? 'self' : '', zones, type); return; }
    const cur = new Set(whoVals.filter((w) => w !== 'self'));
    if (on) cur.add(code); else cur.delete(code);
    const next: DiscardWho = cur.has('own') && cur.has('opp') ? 'both' : cur.has('own') ? 'own' : cur.has('opp') ? 'opp' : '';
    onChange(next, zones, type);
  };
  const toggleZone = (code: string, on: boolean) => {
    const next = on ? [...zones.filter((z) => z !== code), code] : zones.filter((z) => z !== code);
    onChange(who, DISCARD_ZONE_OPTIONS.map((o) => o.code).filter((z) => next.includes(z)), next.includes('battle_area') ? type : '');
  };
  const row = (label: string, el: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 11, color: '#666', minWidth: 52 }}>{label}</span>{el}
    </div>
  );
  return (
    <div>
      {row('誰の:', <MultiButtonGroup options={DISCARD_WHO_OPTIONS} values={whoVals} onToggle={toggleWho} accentColor="#2e7d32" />)}
      {row('どこから:', <MultiButtonGroup options={DISCARD_ZONE_OPTIONS} values={zones} onToggle={toggleZone} accentColor="#2e7d32" />)}
      {zones.includes('battle_area') && who !== 'self' && row('種類:', <ButtonGroup options={[{ code: '', label: '指定なし' }, ...DISCARD_TYPE_OPTIONS]} value={type} onChange={(v) => onChange(who, zones, v)} accentColor="#2e7d32" />)}
      <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>
        自分＋相手＝お互い／どこからを複数選ぶとどれか／どこから未選択＝場所を問わない
        {zones.some((z) => DISCARD_TRIGGER_FROM_UNIMPLEMENTED.has(z)) && <span style={{ color: '#c62828' }}>　⚠ デッキ・セキュリティ・トラッシュからの破棄は、エンジンは「このカードがデッキから破棄されたとき」だけ対応</span>}
      </div>
    </div>
  );
}
// 原因の「どの効果で」のキーワード候補のうち、キーワード辞書に無いもの（コスト等で表すキーワード）
const CAUSE_EFFECT_EXTRA_KEYWORDS = [
  { code: 'digiburst', label: 'デジバースト' },
  { code: 'delay', label: 'ディレイ' },
];
// event種別のトリガーファミリーのうち、「〜するとき（事前・置換効果用）」の対になる
// コードを持つもの。該当ファミリーボタンがアクティブな間だけ、ボタンの隣に小さく
// 「するとき」チェックボックスを出し、チェックで通常コード⇔するときコードを切り替える。
// 進化するときはエンジンのキー before_evolve（BT2-062 等。以前のエディタは when_evolve で保存しており、エンジンが読まなかった）。
// when_play（「このテイマーをレストさせることで支払うコスト-N」等）・before_evolve・when_destroy はエンジン対応あり、when_attack は未実装
const PRE_EVENT_TRIGGER_PAIR: Record<string, string> = {
  on_play: 'when_play',
  on_evolve: 'before_evolve',
  on_attack: 'when_attack',
  on_destroy: 'when_destroy',
  // 「カードが戻ったとき」（辞書のトリガー deck_bounce）⇔「手札/デッキに戻るとき」（戻る前・置換効果用。⚠ エンジン未対応）
  deck_bounce: 'when_deck_bounce',
  // 「オプションを使用したとき」⇔「オプションを使用するとき」（使用する前。⚠ エンジン未対応。12/8 エディタのみ）
  on_option_used: 'when_option_use',
};
const TIMING_OPTIONS: { code: TimingKey; label: string }[] = [
  { code: 'self', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'any', label: 'お互い' },
];

// 【コスト軽減】は自分/相手/お互いの軸ではなく「何のコストを軽減するか」の軸を持つ特殊トリガー。
// 登場コスト・使用コスト(オプション/テイマー)は実装上どちらも summon_cost 一本（getEffectivePlayCost
// が playCost に対して一律に適用するため区別がない）。ボタンを分けると同一コードで選択状態が
// 一致してしまい押しても反映されないため、「登場/使用」1ボタンにまとめる。
// 進化コストは常時軽減の専用recipeキーが未実装（evo_cost_minusは単発アクションのみ）なので、
// エンジン未対応のプレースホルダーコードとして用意する。
const COST_REDUCTION_VARIANTS: { code: string; label: string; trigger: string; implemented: boolean }[] = [
  { code: 'summon', label: '登場/使用', trigger: 'summon_cost', implemented: true },
  { code: 'evolve', label: '進化', trigger: 'evo_cost', implemented: false },
];
const COST_REDUCTION_TRIGGERS = new Set(COST_REDUCTION_VARIANTS.map((v) => v.trigger));

// アプ合体/ジョグレス進化: 複数体の素材を同時使用する特殊進化トリガー。
// 演出が異なるため2つの独立したトリガーコードに分けているが、素材候補UI（FusionMaterialsEditor）は共通
const FUSION_EVOLVE_TRIGGERS = new Set(['app_gattai_evolve', 'jogress_evolve']);

// バースト進化: 指定した自分のテイマー1体を手札に戻すことで、指定した自分のデジモンに
// 指定コストで進化できる特殊進化トリガー（alt_evolveの兄弟。条件3=戻すテイマーの絞り込みを
// 追加で持つ点だけが異なる）。エンジン未実装（保存はできますが動作しません）
const BURST_EVOLVE_TRIGGER = 'burst_evolve';

// 【〇〇が増えたとき】: 元々「デッキが増えたとき」(when_deck_increase) 専用だったトリガーを、
// どのゾーンが増えたときかを選べるように一般化したもの。トリガーキー自体は常に
// when_deck_increase のまま1つで、どのゾーンを見るかは block.zoneIncrease[]（既存の
// fromZones/fromZonesOpと全く同じ「複数選択+OR/AND」の作り）で表現する。
// COST_REDUCTION_VARIANTS と違い、こちらは通常の「〇〇したとき」系トリガーと同じく
// アクション/対象/条件を普通に編集する（常時判定される特殊トリガーではないため、
// 専用パネルには置き換えない）
const ZONE_INCREASE_TRIGGER = 'when_deck_increase';
const ZONE_INCREASE_OPTIONS: { code: string; label: string; implemented: boolean }[] = [
  { code: 'deck', label: 'デッキ', implemented: true },
  { code: 'hand', label: '手札', implemented: false },
  { code: 'security', label: 'セキュリティ', implemented: false },
  { code: 'trash', label: 'トラッシュ', implemented: false },
  { code: 'evo_source', label: '進化元', implemented: true },
];
// 発動主体パネルの第2段階に統合する際、手札/トラッシュ/セキュリティは
// SUBJECT_L2_FROM_ZONES（破棄されたとき等と共通）にあるため、ここでは
// デッキ/進化元のみ追加すればZONE_INCREASE_OPTIONSと同じ5択が揃う
const ZONE_INCREASE_EXTRA_OPTIONS = [{ code: 'deck', label: 'デッキ' }, { code: 'evo_source', label: '進化元' }];
const ZONE_INCREASE_UNIMPLEMENTED = new Set(ZONE_INCREASE_OPTIONS.filter((o) => !o.implemented).map((o) => o.code));
// 発動主体に「デジモン/テイマー/プレイヤー」の種別概念が無い単一ゾーン系トリガー
// （例:「セキュリティが減ったとき」＝カード種別ではなく陣営(自分/相手)のみで完結する）。
// 辞書側「場所指定なし」列（noSubjectType）が立っているトリガーと同様に扱い、
// 発動主体パネルの第2段階（デジモン/テイマー/プレイヤー）ボタン自体を出さない
// （＝「自分」「相手」だけ選べば「指定なし」の状態になる。ZONE_INCREASE_TRIGGERと同じ
// ハードコード方式。辞書列が整備されたら不要になる）
const NO_SUBJECT_TYPE_TRIGGERS = new Set(['on_security_reduced']);
// スプシ由来のトリガーコードは前後に余分な空白/改行が混入していることがあるため、
// 完全一致ではなく trim() してから判定する（NO_SUBJECT_TYPE_TRIGGERS.has(t) の代わりに使う）
function isNoSubjectTypeTriggerCode(code: string): boolean {
  return NO_SUBJECT_TYPE_TRIGGERS.has(String(code || '').trim());
}

// よく使うアクション: カードDB(data/cards.json)のレシピ内action出現数を集計し、
// 上位のものをボタン化（トリガー家族ボタンと同じ操作感にするため）。
// 出現数目安: DP+84 / メモリー+48 / レスト40 / 登場36 / ドロー35 / キーワード付与33 /
// 消滅31 / アクティブ27 / デッキオープン24 / DP-21 / メモリー-20 / 回復16
const COMMON_ACTIONS: { code: string; label: string }[] = [
  { code: 'dp_plus', label: 'DP+' },
  { code: 'dp_minus', label: 'DP-' },
  { code: 'memory_plus', label: 'メモリー+' },
  { code: 'memory_minus', label: 'メモリー-' },
  { code: 'memory', label: 'メモリー＝' },
  { code: 'rest', label: 'レスト' },
  { code: 'active', label: 'アクティブ' },
  // 「登場/使用」は独立した2ボタン（SUMMON_KIND_OPTIONS）に置き換えたため、ここには含めない
  // （トリガーの複数選択と同じ操作感で、両方押すとsummon/片方だけだとsummon_appear/
  // summon_useになる。COMMON_ACTIONS.mapの直前で個別にレンダリングする）
  { code: 'draw', label: 'ドロー' },
  { code: 'grant_keyword', label: 'キーワード付与' },
  { code: 'destroy', label: '消滅' },
  // 「オープン」: 押すと場所（デッキ/セキュリティ/手札）を選ぶ（OPEN_ZONE_ACTIONS。deck_open/security_open/hand_open）
  { code: 'deck_open', label: 'オープン' },
  { code: 'recover', label: 'リカバリー' },
  { code: 'evolve', label: '進化' },
  { code: 'dedigivolve', label: '退化' },
  { code: 'link', label: 'リンク' },
  { code: 'attack', label: 'アタック' },
  { code: 'force_block', label: 'ブロック' },
  { code: 'delay', label: 'ディレイ' },
  // ≪セーブ≫（このカードを自分のテイマー1体の下に置ける）。対象・値は持たない
  { code: 'save', label: 'セーブ' },
];
// ディレイ/セーブ: キーワードをそのままアクションにしたもの（ふつうのアクションと毛色が違うので、ボタンを別枠にまとめる）
const KEYWORD_ACTION_CODES = new Set(['delay', 'save']);
// 効果一覧の各効果（効果2以降）が「効果を発揮する」の何番目の選択肢か（選択肢でなければ null）。
// 区間（効果1〜／「その後」〜）の先頭が choose_effect のとき、その後ろの効果が選択肢。
// 「効果Nの続き」(chainPrev) の効果は直前の選択肢に含まれる
function choiceLabelsOf(block: EffectBlock): (string | null)[] {
  const alts = block.altActions || [];
  let headIsChoose = block.action === 'choose_effect';
  let n = 0;
  return alts.map((a) => {
    if (a.thenBreak) { headIsChoose = a.action === 'choose_effect'; n = 0; return null; }
    if (!headIsChoose) return null;
    if (a.chainPrev && n > 0) return '選択肢' + n + 'の続き';
    n += 1;
    return '選択肢' + n;
  });
}
// 「ディレイ」選択時: このカードを破棄して効果2以降（alt_actions, AND）を発動する設計のため、
// 効果2以降は必ずAND（同時発動）で組む必要がある旨をヒント表示する
const DELAY_ACTION_CODES = new Set(['delay']);
// 「登場」「使用」の2ボタン（SUMMON_KIND_OPTIONS）: トリガーの複数選択と同じ操作感で、
// 両方押すと action:'summon'（従来通りどちらも対象）、片方だけだと summon_appear
// （デジモン/テイマー限定）／summon_use（オプション限定）になる。3つとも
// summon/evolve/linkと同じ辞書未登録のビルトインアクション（BUILTIN_FROM_ZONE_ACTIONS）
const SUMMON_KIND_CODES = new Set(['summon', 'summon_appear', 'summon_use']);
const SUMMON_KIND_OPTIONS: { code: 'appear' | 'use'; label: string }[] = [
  { code: 'appear', label: '登場' },
  { code: 'use', label: '使用' },
];
// 「レスト」「アクティブ」「進化」「アタック」「ブロック」「消滅」ボタン専用: 「する」
// （通常の状態変化アクション）と「できない」（それを封じるアクション）を切り替えられるようにする。
// アクションコード自体が別物（例: rest⇔cant_rest）なため、単純な位置バリアント
// （POSITION_VARIANTS的なsuffix切替）ではなく専用の対応表で管理する。
// これはあくまでフォールバック既定値。実際に使われるのはコンポーネント内で構築する
// DOABLE_TO_CANT_LIVE（このデフォルト値 ＋ 辞書側 dict.actions[].cantActionCode で
// 上書き/追加したもの）。「する/できない」表示を出したい新規アクションは、今後は
// ここに直書きせず「効果辞書管理」画面のアクション編集フォームで
// 「できないコード」を登録すれば自動で反映される
// cant_rest / cant_redirect_attack は辞書未登録・エンジンも未実装（該当カードが来たら追加実装）。
// block（する側）は force_block（相手に強制ブロックさせる。衝突キーワード用）に対応。
// 「ブロック」ボタンは自コードが block ではなく force_block（既存実装済コード）である点に注意
// ※ cant_destroy は「選んだ対象は消滅しない」の意味。既存のprevent_destroy系アクションは
// 対象選択ではなくctx.card（効果を持つカード自身）を保護する別物のため流用しない。
// 対象解決・原因（バトルで/効果で）の絞り込みはエンジン実装済み（js/effect-engine.js の
// case 'cant_destroy'）。ただし付与されるバフ(keyword_prevent_battle_destroy/
// keyword_prevent_destroy)自体は、消滅処理の中核（_tryCancelDestroy/doDestroy）では
// まだ未チェック（prevent_destroy系と同じ既知の制約。中核チェックの追加は別対応）
// アタックの［されない］＝「アタックされない」（対象は相手のデジモンのアタック対象に選ばれない）
const CANT_BE_ATTACKED = 'cant_be_attacked';
const DOABLE_TO_CANT: Record<string, string> = {
  rest: 'cant_rest',
  active: 'not_active',
  evolve: 'cant_evolve',
  attack: 'cant_attack',
  force_block: 'cant_block',
  destroy: 'cant_destroy',
  dp_minus: 'cant_dp_minus',
};
const CANT_TO_DOABLE: Record<string, string> = Object.fromEntries(
  Object.entries(DOABLE_TO_CANT).map(([doable, cant]) => [cant, doable])
);
// よく使うコストアクション（「〇〇することで」の〇〇部分）
// 「破棄」と「デッキに戻す/セキュリティに置く」は下の DISCARD_ZONE_MAP / DECKPOS_COST_ACTIONS で
// 第二ボタン（場所・位置）付きで個別にレンダリングするため、ここには含めない
const COMMON_COST_ACTIONS: { code: string; label: string }[] = [
  { code: 'rest', label: 'レストさせる' },
  { code: 'active', label: 'アクティブにする' },
  { code: 'cost_destroy_other', label: '消滅させる' },
  { code: 'evolve', label: '進化させる' },
  // 「自分の手札から『パルモン』1枚をコストを支払わずに登場させることで」: 📥場所＝手札、
  // 登場させるカードの条件は「コスト対象の絞り込み」（エンジンは候補1枚ずつに判定。候補が無ければ払えない）
  { code: 'summon', label: '登場させる' },
  // 「育成エリアのLv.3以上の自分のデジモン1体をバトルエリアに移動させることで」: 📍移動先で battle_area_make／move_to_breed を切り替える
  { code: 'battle_area_make', label: '移動させる' },
  // 「メモリーを-1することで」「1コスト支払うことで」（値＝支払う数。相手側の10を超えるなら払えない）
  { code: 'memory_minus', label: 'メモリー-（コストを支払う）' },
];
// 「破棄」ボタン: 押すと「どこから破棄するか」の第二ボタン（場所）が現れ、選んだ場所に応じて
// 実際のアクションコードに切り替える（エンジンには「破棄+場所」の汎用実装が無く、手札/進化元/
// セキュリティ/デッキそれぞれ別のアクションコードで実装されているため）。
// target は「対象」欄（自分/相手デジモン等）と共有のフィールドなので、ここでは基本的に
// 触らない（場所を選んでも対象欄の値を上書きしない・対象欄を変えても場所の選択状態が
// 崩れないようにするため）。
//   - hand/deck (cost_discard/deck_trash_top) はもともとtarget不要
//   - security (security_trash_select) は、かつてtarget:'own_security'を初期値として
//     設定していたが、「対象」欄（自分/相手→セキュリティ）と書き込みが競合し、位置選択後に
//     場所/位置の選択表示が消える不具合があったため撤廃。誰のセキュリティから破棄するかは
//     「対象」欄で選ぶ（位置ボタンも「対象」欄のセキュリティ選択時に表示する。下記の
//     「セキュリティ/テイマーのときだけ「上/下/下か上」を選べる」パネルとは別に、
//     🎯対象パネル内の「セキュリティ選択時の位置」を参照）
//   - evo_source (evo_discard系) はtargetのown/own_tamer/opponent_tamerを見て自分の
//     デジモン/自分のテイマー/相手のテイマーの下を正しく判定できる（js/effect-engine.js
//     の evo_discard* ケース参照。実カードBT26-003/005/021で target:"own_tamer"実績あり）。
//     かつて別コード（evo_discard_tamer_*）でテイマー専用の場所ボタンを分けていたが、
//     自分固定でtargetの自分/相手選択も効かない下位互換だったため撤廃し、evo_sourceに統合。
//     「対象」欄でデジモン/テイマーどちらを選んでも、この1つの場所ボタンで完結する
// hasPosition:true の場所は「進化元/テイマー/セキュリティ」のように積まれたカードから
// 1枚選ぶ概念があるため、下に「上から/下から/選んで/全て」ボタンを追加表示する
// （実体は POSITION_VARIANTS と同じ仕組みでアクションコードのsuffixを切り替える。
// costIsPositional/costVariantOptions/onCostVariantChange を流用）。
// 手札/デッキには順序の概念が無い（デッキは上からのみ固定）ため出さない。
// fromZone: 同じアクションコードを使う場所どうしを、保存の from（c.fromZones）で区別する
const DISCARD_ZONE_MAP: { code: string; label: string; action: string; target?: string; fromZone?: string; warn?: string; hasPosition?: boolean; hasFace?: boolean }[] = [
  { code: 'evo_source', label: '進化元／テイマーの下', action: 'evo_discard_top', hasPosition: true, hasFace: true },
  // 重ねられているカード: 一番上のカード（デジモン本体）も含めた積み重ね全体から破棄する
  // （「このデジモンに重ねられているカードを上から1枚破棄することで」）。進化元と同じ evo_discard 系＋from:"stacked_cards"
  { code: 'stacked_cards', label: '重ねられているカード', action: 'evo_discard_top', fromZone: 'stacked_cards', hasPosition: true },
  { code: 'hand', label: '手札', action: 'cost_discard' },
  // 位置（上/下/選んで）と「誰の」セキュリティかは、このパネルではなく🎯対象パネル側
  // （対象＝自分/相手→セキュリティを選んだときに表示される位置ボタン）で設定する
  { code: 'security', label: 'セキュリティ', action: 'security_trash_select' },
  { code: 'deck', label: 'デッキ', action: 'deck_trash_top' },
  // バトルエリア: 場のカード（ディレイオプション等）を破棄する。汎用の「破棄する」＋from:"battle_area"（対象は🎯対象で選ぶ）
  { code: 'battle_area', label: 'バトルエリア', action: 'discard', fromZone: 'battle_area' },
  // リンクカード: このカード自身がリンクしているカードを破棄する（unlinkアクションを流用）
  { code: 'linked', label: 'リンクカード', action: 'unlink', warn: '⚠ エンジン未対応: 現状は対象を選べず、リンクしている先頭のカードから自動で破棄されます（指定/絞り込みは未反映）' },
];
// ===== コストの「破棄」: 誰の・どこから・位置・裏表・枚数 でまとめて選ぶ（12/8 ユーザー指定）=====
// 保存の形は今までどおり（discard＋target own_hand:N / evo_discard_*＋own_tamer / security_trash_*＋own_security:N 等）。
// 開いただけでは変えず、ボタンを押したときだけ作り直す。読み取れない書き方（最もセキュリティが多いプレイヤー等）は今までの選び方を出す
type CostDiscardState = { who: string; zone: string; pos: string; face: string; n: number; upTo?: boolean };
type CostDiscardStepLike = { action?: string; target?: string; value?: any; fromZones?: string[]; conditions?: ConditionPair[] };
const COST_DISCARD_WHO = [
  { code: 'self', label: 'このカード' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'both', label: 'お互い' },
  { code: 'most', label: 'セキュリティが最も多いプレイヤー' },
];
const COST_DISCARD_ZONES = [
  { code: 'hand', label: '手札' }, { code: 'evo_source', label: '進化元' }, { code: 'tamer', label: 'テイマーの下' }, { code: 'stacked', label: '重ねられているカード' },
  { code: 'battle_area', label: 'バトルエリアのオプション' }, { code: 'linked', label: 'リンクカード' }, { code: 'deck', label: 'デッキ' }, { code: 'security', label: 'セキュリティ' },
];
// 場所ごとに選べる「誰の」（エンジンが扱えるものだけ）
const COST_DISCARD_WHO_OF_ZONE: Record<string, string[]> = {
  hand: ['own', 'opp', 'both'], evo_source: ['self', 'own', 'opp'], tamer: ['own', 'opp'], stacked: ['self'],
  battle_area: ['own', 'opp', 'both'], linked: ['self'], deck: ['own', 'opp', 'both'], security: ['own', 'opp', 'both', 'most'],
};
const COST_DISCARD_POS_ZONES = new Set(['evo_source', 'tamer', 'stacked', 'security']);
const COST_DISCARD_FACE_ZONES = new Set(['evo_source', 'tamer']);
// 枚数を value で持つ場所（evo_discard 系・unlink）。それ以外は対象の :N
const COST_DISCARD_VALUE_ZONES = new Set(['evo_source', 'tamer', 'stacked', 'linked']);
const _CD_SUFFIX = /:(up_to_)?(\d+)$/;
function _cdCount(c: CostDiscardStepLike, zone: string): { n: number; upTo: boolean } {
  const m = String(c.target || '').match(_CD_SUFFIX);
  const v = parseInt(String(c.value ?? ''), 10);
  // 進化元・テイマーの下等はエンジンが value を読むので value を優先（対象の :N は表示用の名残）
  if (COST_DISCARD_VALUE_ZONES.has(zone) && !isNaN(v) && v >= 1) return { n: v, upTo: !!(m && m[1]) };
  if (m) return { n: parseInt(m[2], 10) || 1, upTo: !!m[1] };
  return { n: isNaN(v) || v < 1 ? 1 : v, upTo: false };
}
function _cdParseShape(c: CostDiscardStepLike): { who: string; zone: string; pos: string } | null {
  const a = String(c.action || '');
  const tg = String(c.target || '').replace(/:.*$/, '');
  const fz = c.fromZones || [];
  const sideOf = (s: string) => (s === 'opponent' || s === 'opp' ? 'opp' : s);
  if (a === 'discard') {
    if (!tg && fz.length === 0) return { who: '', zone: '', pos: '' };
    let m = tg.match(/^(own|opponent|both)_(hand|deck)$/);
    if (m) return { who: sideOf(m[1]), zone: m[2], pos: '' };
    if (!tg && fz.length === 1 && fz[0] === 'deck') return { who: 'own', zone: 'deck', pos: '' };
    if (!tg && fz.length === 1 && fz[0] === 'hand') return { who: 'own', zone: 'hand', pos: '' };
    m = tg.match(/^(own|opponent|opp|both)_option$/);
    if (m && fz.includes('battle_area')) return { who: sideOf(m[1]), zone: 'battle_area', pos: '' };
    return null;
  }
  if (a === 'cost_discard' && (!tg || ['own_card', 'own_hand', 'own_any'].includes(tg))) return { who: 'own', zone: 'hand', pos: '' };
  if (a === 'deck_trash_top' && (!tg || tg === 'own_deck' || tg === 'own')) return { who: 'own', zone: 'deck', pos: '' };
  let m = a.match(/^security_trash_(top|bottom|select|all|both)$/);
  if (m) {
    const w = tg === 'own_security' ? 'own' : (tg === 'opponent_security' || tg === 'opp_security') ? 'opp' : tg === 'both_security' ? 'both' : tg === 'most_security_player' ? 'most' : '';
    return w ? { who: w, zone: 'security', pos: m[1] } : null;
  }
  m = a.match(/^evo_discard_tamer(?:_(top|bottom|select|all|both))?$/);
  if (m) return (!tg || tg === 'own_card' || tg === 'own_tamer') ? { who: 'own', zone: 'tamer', pos: m[1] || '' } : null;
  m = a.match(/^evo_discard(?:_(top|bottom|select|all|both))?$/);
  if (m) {
    const pos = m[1] || '';
    if (fz.includes('stacked_cards')) return (!tg || tg === 'self' || tg === 'self_card') ? { who: 'self', zone: 'stacked', pos } : null;
    if (tg === 'own_tamer' || tg === 'own_tamer_stack') return { who: 'own', zone: 'tamer', pos };
    if (tg === 'opponent_tamer' || tg === 'opp_tamer' || tg === 'opponent_tamer_stack') return { who: 'opp', zone: 'tamer', pos };
    if (!tg || tg === 'self' || tg === 'self_card') return { who: 'self', zone: 'evo_source', pos };
    if (tg === 'own') return { who: 'own', zone: 'evo_source', pos };
    if (tg === 'opponent') return { who: 'opp', zone: 'evo_source', pos };
    return null;
  }
  if (a === 'unlink' && (!tg || tg === 'self' || tg === 'self_card')) return { who: 'self', zone: 'linked', pos: '' };
  return null;
}
export function parseCostDiscard(c: CostDiscardStepLike): CostDiscardState | null {
  const sh = _cdParseShape(c);
  if (!sh) return null;
  const conds = c.conditions || [];
  const face = conds.some((p) => p.base === 'cond_face_down') ? 'down' : conds.some((p) => p.base === 'cond_face_up') ? 'up' : '';
  return { ...sh, face, ..._cdCount(c, sh.zone) };
}
// 誰の・どこからが変わらなければ、触った項目（位置・裏表・枚数）だけを書き換える（今の保存の形を崩さない）。
// 変わったときだけ、その場所の標準の形で作り直す
export function composeCostDiscard<T extends CostDiscardStepLike>(c: T, s: CostDiscardState): T {
  const conds = (c.conditions || []).filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
  if (COST_DISCARD_FACE_ZONES.has(s.zone) && s.face) conds.push({ base: s.face === 'down' ? 'cond_face_down' : 'cond_face_up' });
  const n = Math.max(1, s.n || 1);
  const cnt = (s.upTo ? 'up_to_' : '') + n;
  const prev = parseCostDiscard(c);
  if (prev && prev.zone === s.zone && prev.who === s.who) {
    const out: any = { ...c };
    if ((COST_DISCARD_FACE_ZONES.has(s.zone) ? s.face : '') !== prev.face) out.conditions = conds.length > 0 ? conds : undefined;
    if (s.pos && s.pos !== prev.pos) {
      const a = String(c.action || '');
      out.action = /_(top|bottom|select|all|both)$/.test(a) ? a.replace(/_(top|bottom|select|all|both)$/, '_' + s.pos) : a + '_' + s.pos;
    }
    if (n !== prev.n || !!s.upTo !== !!prev.upTo) {
      const tgt = String(c.target || '');
      const hasSuffix = _CD_SUFFIX.test(tgt);
      const hasValue = c.value !== undefined && c.value !== '';
      if (hasSuffix || (s.upTo && tgt)) out.target = (hasSuffix ? tgt.replace(_CD_SUFFIX, '') : tgt) + ':' + cnt;
      if (hasValue || (!hasSuffix && COST_DISCARD_VALUE_ZONES.has(s.zone))) out.value = s.upTo && out.target && _CD_SUFFIX.test(out.target) ? undefined : n;
      if (!hasSuffix && !hasValue && !COST_DISCARD_VALUE_ZONES.has(s.zone)) out.target = (tgt || (s.zone === 'deck' ? 'own_deck' : 'own_hand')) + ':' + cnt;
    }
    return out;
  }
  const base: any = { ...c, conditions: conds.length > 0 ? conds : undefined, fromZones: undefined, value: undefined };
  const side = (w: string) => (w === 'opp' ? 'opponent' : w || 'own');
  const pos = s.pos || 'top';
  const vOrT = (tgt: string) => (s.upTo ? { target: tgt + ':' + cnt } : { target: tgt, value: n });
  switch (s.zone) {
    case 'hand': return { ...base, action: 'discard', target: side(s.who) + '_hand:' + cnt };
    case 'deck': return { ...base, action: 'discard', target: side(s.who) + '_deck:' + cnt };
    case 'battle_area': return { ...base, action: 'discard', fromZones: ['battle_area'], target: side(s.who) + '_option:' + cnt };
    case 'security': return { ...base, action: 'security_trash_' + pos, target: (s.who === 'most' ? 'most_security_player' : s.who === 'opp' ? 'opponent_security' : s.who === 'both' ? 'both_security' : 'own_security') + ':' + cnt };
    case 'evo_source': return { ...base, action: 'evo_discard_' + pos, ...vOrT(s.who === 'own' ? 'own' : s.who === 'opp' ? 'opponent' : 'self') };
    case 'tamer': return { ...base, action: 'evo_discard_' + pos, ...vOrT(s.who === 'opp' ? 'opponent_tamer' : 'own_tamer') };
    case 'stacked': return { ...base, action: 'evo_discard_' + pos, fromZones: ['stacked_cards'], ...vOrT('self') };
    case 'linked': return { ...base, action: 'unlink', target: 'self', value: n };
    default: return { ...base, action: 'discard', target: '' };
  }
}
// 破棄の3段目「種類」（どこから → 誰の → デジモン/テイマー/オプション）。破棄するカード自体のカテゴリー。
// 保存は条件の cond_type（複数選ぶとカンマ区切り＝どれか）。手札・進化元・テイマーの下・重ねられているカードで出す
const DISCARD_TYPE_ZONES = new Set(['hand', 'evo_source', 'tamer', 'stacked']);
const DISCARD_TYPE_OPTS = ['デジモン', 'テイマー', 'オプション'];
function discardTypesOf(conds: ConditionPair[] | undefined): string[] {
  const p = (conds || []).find((x) => x.base === 'cond_type');
  return p ? String(p.value || '').split(',').map((s) => s.trim()).filter((s) => DISCARD_TYPE_OPTS.includes(s)) : [];
}
function withDiscardTypes(conds: ConditionPair[] | undefined, types: string[]): ConditionPair[] {
  const rest = (conds || []).filter((x) => x.base !== 'cond_type');
  const ordered = DISCARD_TYPE_OPTS.filter((t) => types.includes(t));
  return ordered.length > 0 ? [...rest, { base: 'cond_type', value: ordered.join(',') }] : rest;
}
function DiscardTypeRow({ types, onChange }: { types: string[]; onChange: (types: string[]) => void }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 10, color: '#555', minWidth: 48 }}>種類:</span>
      <MultiButtonGroup
        options={DISCARD_TYPE_OPTS.map((t) => ({ code: t, label: t }))}
        values={types}
        onToggle={(code, on) => onChange(on ? [...types, code] : types.filter((t) => t !== code))}
        accentColor="#b76e00"
      />
      <span style={{ fontSize: 10, color: '#888' }}>未選択＝どれでも／複数選ぶとどれか</span>
    </div>
  );
}
function CostDiscardPicker({ state, onChange, types, onTypesChange }: { state: CostDiscardState; onChange: (s: CostDiscardState) => void; types?: string[]; onTypesChange?: (t: string[]) => void }) {
  const whoAllowed = COST_DISCARD_WHO_OF_ZONE[state.zone] || [];
  // 自分・相手・お互いを選べる場所は、効果の「破棄」と同じく〔自分〕〔相手〕を両方押してお互いにする
  // （「お互いのセキュリティを上から1枚破棄することで」BT19-043。12/28 ユーザー要望）。デッキも同じ（1/1 ユーザー要望）
  const whoToggle = ['own', 'opp', 'both'].every((w) => whoAllowed.includes(w));
  const whoOpts = COST_DISCARD_WHO.filter((o) => whoAllowed.includes(o.code) && !(whoToggle && o.code === 'both'));
  const whoVals = whoToggle && state.who === 'both' ? ['own', 'opp'] : state.who ? [state.who] : [];
  const toggleWho = (code: string, on: boolean) => {
    const sides = whoVals.filter((v) => (v === 'own' || v === 'opp') && v !== code);
    const next = code === 'own' || code === 'opp' ? (on ? [...sides, code] : sides) : on ? [code] : [];
    const w = next.length >= 2 ? 'both' : (next[0] || '');
    if (w && w !== state.who) onChange({ ...state, who: w });
  };
  const setZone = (z: string) => {
    const allowed = COST_DISCARD_WHO_OF_ZONE[z] || [];
    const who = allowed.includes(state.who) ? state.who : (allowed[0] || '');
    onChange({ ...state, zone: z, who, pos: COST_DISCARD_POS_ZONES.has(z) ? (state.pos || (z === 'tamer' ? 'bottom' : 'top')) : '', face: COST_DISCARD_FACE_ZONES.has(z) ? state.face : '' });
  };
  const row = (label: string, el: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 10, color: '#555', minWidth: 48 }}>{label}</span>{el}
    </div>
  );
  return (
    <div style={{ marginTop: 4 }}>
      {row('どこから:', <ButtonGroup options={COST_DISCARD_ZONES} value={state.zone} onChange={(v) => { if (v && v !== state.zone) setZone(v); }} accentColor="#b76e00" />)}
      {state.zone && row('誰の:', whoToggle
        ? <><MultiButtonGroup options={whoOpts} values={whoVals} onToggle={toggleWho} accentColor="#b76e00" /><span style={{ fontSize: 10, color: '#888' }}>自分＋相手＝お互い</span></>
        : <ButtonGroup options={whoOpts} value={state.who} onChange={(v) => { if (v && v !== state.who) onChange({ ...state, who: v }); }} accentColor="#b76e00" />)}
      {state.zone === 'deck' && state.who === 'opp' && <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: 相手のデッキだけの破棄はまだ動きません</div>}
      {state.zone === 'security' && state.who === 'both' && <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>枚数は「それぞれから何枚か」です</div>}
      {onTypesChange && DISCARD_TYPE_ZONES.has(state.zone) && <DiscardTypeRow types={types || []} onChange={onTypesChange} />}
      {COST_DISCARD_POS_ZONES.has(state.zone) && row('位置:', <ButtonGroup options={[{ code: 'top', label: '上から' }, { code: 'bottom', label: '下から' }, { code: 'both', label: '上か下' }, { code: 'select', label: '選んで' }, { code: 'all', label: '全て' }]} value={state.pos || 'top'} onChange={(v) => { if (v && v !== (state.pos || 'top')) onChange({ ...state, pos: v }); }} accentColor="#b76e00" />)}
      {COST_DISCARD_FACE_ZONES.has(state.zone) && row('裏表:', <ButtonGroup options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向き' }, { code: 'up', label: '表向き' }]} value={state.face} onChange={(v) => { if (v !== state.face) onChange({ ...state, face: v }); }} accentColor="#b76e00" />)}
      {state.zone && state.pos !== 'all' && row('枚数:', (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <input type="number" min={1} value={state.n} onChange={(e) => onChange({ ...state, n: Math.max(1, parseInt(e.target.value, 10) || 1) })} style={{ width: 60, fontSize: 12, padding: '2px 4px' }} />
          <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
            <input type="checkbox" checked={!!state.upTo} onChange={(e) => onChange({ ...state, upTo: e.target.checked })} />まで
          </label>
        </span>
      ))}
      {state.zone === 'linked' && <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: リンクしている先頭のカードから自動で破棄されます（指定/絞り込みは未反映）</div>}
    </div>
  );
}
// ===== 効果（アクション）の「破棄」: コストと同じ「どこから・誰の・位置・裏表・枚数」で選ぶ（12/8 ユーザー指定）=====
// 効果は「どのデジモンの進化元か（1体/全て/合わせて選ぶ）」と「対象の条件」があるので、🎯対象の枠の中で
// 左＝どこから・誰の・どのデジモン（＋対象の条件）、右＝位置・裏表・枚数 に置く。
// 保存の形は今までどおり（discard＋own_hand:N / discard＋opponent:1＋対象の条件「進化元」＋値 / discard＋opp_security:1＋「重ねられているカード」位置 等）。
// 誰の・どこからが変わらなければ、触った項目だけ書き換える。読み取れない書き方は今までの選び方を出す
// chooser: 選ぶ人（''＝指定なし／'owner'＝持ち主（「相手は自身の手札を選んで」）／'self'＝効果を発揮した側）→ options の chooser_owner / chooser_self
type EffDiscardState = { zone: string; who: string; holders: string; pos: string; face: string; n: number; mode: string; legacy: boolean; poolBySuffix: boolean; chooser?: string };
type EffDiscardLike = { action?: string; target?: string; value?: any; valueMode?: string; targetFilter?: ConditionPair[]; fromZones?: string[]; options?: string[] };
const _edChooserOf = (opts?: string[]) => ((opts || []).includes('chooser_owner') ? 'owner' : (opts || []).includes('chooser_self') ? 'self' : '');
const _edWithChooser = (opts: string[] | undefined, c: string) => [...(opts || []).filter((o) => o !== 'chooser_owner' && o !== 'chooser_self'), ...(c ? ['chooser_' + c] : [])];
const EFF_DISCARD_ZONES = [
  { code: 'hand', label: '手札' }, { code: 'evo_source', label: '進化元' }, { code: 'tamer', label: 'テイマーの下' },
  { code: 'deck', label: 'デッキ' }, { code: 'security', label: 'セキュリティ' },
  { code: '__other', label: 'その他（今までの選び方）' },
];
const EFF_DISCARD_WHO_OF_ZONE: Record<string, string[]> = {
  hand: ['own', 'opp', 'both'], evo_source: ['self', 'own', 'opp'], tamer: ['own', 'opp'], deck: ['own', 'opp', 'both'], security: ['own', 'opp'],
};
// 「どこから」を複数選んだとき（state.zone は 'hand+security' のように + でつなぐ）。保存は target <誰の>_hand_or_security:N
// （場所は下の並び順で _or_ でつなぐ。「相手は自身の手札/セキュリティを選んで1枚破棄する」）。⚠ エンジン未対応
const EFF_DISCARD_MULTI_ORDER = ['hand', 'deck', 'security', 'evo_source', 'tamer'];
const _edZoneList = (z: string) => (z ? z.split('+').filter(Boolean) : []);
const _edWhoOf = (z: string): string[] => (z.includes('+') ? ['own', 'opp', 'both'] : (EFF_DISCARD_WHO_OF_ZONE[z] || []));
const EFF_DISCARD_WHO_LABEL: Record<string, string> = { self: 'このカード', own: '自分', opp: '相手', both: 'お互い' };
const EFF_DISCARD_POS_ZONES = new Set(['evo_source', 'tamer', 'security']);
const EFF_DISCARD_FACE_ZONES = new Set(['evo_source', 'tamer']);
const EFF_DISCARD_HOLDER_ZONES = new Set(['evo_source', 'tamer']);
const _ED_SIDE: Record<string, string> = { own: 'own', opponent: 'opp', opp: 'opp', both: 'both' };
function _edSplit(t: string | undefined): { base: string; suf: string } {
  const s = String(t || '');
  const i = s.indexOf(':');
  return i === -1 ? { base: s, suf: '' } : { base: s.slice(0, i), suf: s.slice(i + 1) };
}
// 対象の :N / :all / :up_to_N / :until_N → 枚数と数え方
function _edSufCount(suf: string, value: any): { n: number; mode: string } | null {
  const v = parseInt(String(value ?? ''), 10);
  if (!suf) return { n: isNaN(v) || v < 1 ? 1 : v, mode: '' };
  if (suf === 'all') return { n: 1, mode: 'all' };
  let m = suf.match(/^(up_to|until)_(\d+)$/);
  if (m) return { n: parseInt(m[2], 10) || 1, mode: m[1] };
  m = suf.match(/^(\d+)$/);
  return m ? { n: parseInt(m[1], 10) || 1, mode: '' } : null;
}
function _edFaceOf(tf: ConditionPair[]): string {
  return tf.some((p) => p.base === 'cond_face_down') ? 'down' : tf.some((p) => p.base === 'cond_face_up') ? 'up' : '';
}
export function parseEffectDiscard(e: EffDiscardLike): EffDiscardState | null {
  const a = String(e.action || '');
  const { base, suf } = _edSplit(e.target);
  const tf = e.targetFilter || [];
  const evo = tf.find((p) => p.base === 'cond_target_evo_source');
  const stk = tf.find((p) => p.base === 'cond_target_stack');
  const face = _edFaceOf(tf);
  const v = parseInt(String(e.value ?? ''), 10);
  const hasV = !isNaN(v);
  const mk = (o: Partial<EffDiscardState>): EffDiscardState => ({ zone: '', who: '', holders: '', pos: '', face: '', n: 1, mode: '', legacy: false, poolBySuffix: false, chooser: _edChooserOf(e.options), ...o });
  // 進化元・テイマーの下: どのデジモン（:1＝1体 / :all＝全て / なし＝合わせて選ぶ）と枚数（値）
  const holderOf = (): { holders: string; n: number; poolBySuffix: boolean } | null => {
    if (suf === '1') return { holders: 'one', n: hasV ? v : 1, poolBySuffix: false };
    if (suf === 'all') return { holders: 'all', n: hasV ? v : 1, poolBySuffix: false };
    if (!suf) return { holders: 'pool', n: hasV ? v : 1, poolBySuffix: false };
    // 「相手のデジモンの進化元を選んで4枚」（opponent:4・値なし。LM-040）
    if (/^\d+$/.test(suf) && !hasV) return { holders: 'pool', n: parseInt(suf, 10), poolBySuffix: true };
    return null;
  };
  // 取得元は「進化元」（昔の進化元を破棄に付いていたもの。BT26-021）だけ読める
  if ((e.fromZones || []).some((z) => z !== 'evo_source')) return null;
  if ((e.fromZones || []).length > 0 && !/^evo_discard/.test(a)) return null;
  if (a === 'discard') {
    if (!base && !evo && !stk) return mk({});
    let m = base.match(/^(own|opponent|opp|both)_([a-z_]+_or_[a-z_]+)$/);
    if (m && !evo && !stk) {
      const zs = m[2].split('_or_');
      const c = _edSufCount(suf, e.value);
      return c && zs.length >= 2 && zs.every((z) => EFF_DISCARD_MULTI_ORDER.includes(z)) ? mk({ zone: zs.join('+'), who: _ED_SIDE[m[1]], ...c }) : null;
    }
    m = base.match(/^(own|opponent|opp|both)_(hand|deck)$/);
    if (m && !evo && !stk) {
      const c = _edSufCount(suf, e.value);
      return c ? mk({ zone: m[2], who: _ED_SIDE[m[1]], ...c }) : null;
    }
    m = base.match(/^(own|opp|opponent)_security$/);
    if (m && !evo) {
      const c = _edSufCount(suf, e.value);
      return c ? mk({ zone: 'security', who: _ED_SIDE[m[1]], pos: stk?.value || '', ...c }) : null;
    }
    if (evo && !stk) {
      const pos = String(evo.value || '');
      const mode = e.valueMode || '';
      if (base === 'self' || base === 'self_card') return mk({ zone: 'evo_source', who: 'self', pos, face, n: hasV ? v : 1, mode });
      const z = base === 'own' ? ['evo_source', 'own'] : (base === 'opponent' || base === 'opp') ? ['evo_source', 'opp']
        : base === 'own_tamer' ? ['tamer', 'own'] : (base === 'opponent_tamer' || base === 'opp_tamer') ? ['tamer', 'opp'] : null;
      const h = z ? holderOf() : null;
      return z && h ? mk({ zone: z[0], who: z[1], pos, face, mode, ...h }) : null;
    }
    return null;
  }
  // 昔の専用アクション（進化元を破棄・セキュリティを破棄・デッキを破棄・手札を破棄）
  let m = a.match(/^evo_discard(?:_(top|bottom|select|all|both))?$/);
  if (m && !evo && !stk) {
    const pos = m[1] || '';
    if (base === 'self' || base === 'self_card' || !base) return mk({ zone: 'evo_source', who: 'self', pos, face, n: hasV ? v : 1, legacy: true });
    const who = base === 'own' ? 'own' : (base === 'opponent' || base === 'opp') ? 'opp' : '';
    const h = who ? holderOf() : null;
    return who && h ? mk({ zone: 'evo_source', who, pos, face, legacy: true, ...h }) : null;
  }
  m = a.match(/^security_trash_(top|bottom|select|all|both)$/);
  if (m && (base === 'opp_security' || base === 'opponent_security' || base === 'own_security')) {
    const c = hasV ? { n: v, mode: '' } : _edSufCount(suf, undefined);
    return c ? mk({ zone: 'security', who: base === 'own_security' ? 'own' : 'opp', pos: m[1], legacy: true, ...c }) : null;
  }
  if (a === 'deck_trash_top' && (!base || base === 'own' || base === 'own_deck' || base === 'own_any')) return mk({ zone: 'deck', who: 'own', n: hasV ? v : 1, legacy: true });
  if (a === 'cost_discard' && (!base || base === 'own_card' || base === 'own_hand')) {
    const c = hasV ? { n: v, mode: '' } : _edSufCount(suf, undefined);
    return c ? mk({ zone: 'hand', who: 'own', legacy: true, ...c }) : null;
  }
  return null;
}
// 変わった項目だけの patch を返す（updateEffect にそのまま渡す）
export function composeEffectDiscard(e: EffDiscardLike, s: EffDiscardState): Record<string, any> {
  const tf = e.targetFilter || [];
  const tfNoFace = tf.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
  const withFace = (list: ConditionPair[]) => (EFF_DISCARD_FACE_ZONES.has(s.zone) && s.face ? [...list, { base: s.face === 'down' ? 'cond_face_down' : 'cond_face_up' }] : list);
  const n = Math.max(1, s.n || 1);
  const sufOf = (mode: string) => (mode === 'all' ? 'all' : mode === 'up_to' ? 'up_to_' + n : mode === 'until' ? 'until_' + n : String(n));
  const prev = parseEffectDiscard(e);
  if (prev && prev.zone && prev.zone === s.zone && prev.who === s.who) {
    const patch: Record<string, any> = {};
    if ((s.chooser || '') !== (prev.chooser || '')) patch.options = _edWithChooser(e.options, s.chooser || '');
    let nextTf: ConditionPair[] | null = null;
    const a = String(e.action || '');
    const { base, suf } = _edSplit(e.target);
    if (s.pos !== prev.pos) {
      if (prev.legacy) patch.action = /_(top|bottom|select|all|both)$/.test(a) ? a.replace(/_(top|bottom|select|all|both)$/, s.pos ? '_' + s.pos : '') : a + (s.pos ? '_' + s.pos : '');
      else {
        const key = s.zone === 'security' ? 'cond_target_stack' : 'cond_target_evo_source';
        const cur = nextTf || tf;
        const has = cur.some((p) => p.base === key);
        nextTf = s.zone === 'security' && !s.pos ? cur.filter((p) => p.base !== key)
          : has ? cur.map((p) => (p.base === key ? { ...p, value: s.pos } : p)) : [...cur, { base: key, value: s.pos }];
      }
    }
    if (s.face !== prev.face) nextTf = withFace((nextTf || tf).filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up'));
    if (nextTf) patch.targetFilter = nextTf;
    let poolBySuffix = prev.poolBySuffix;
    if (s.holders !== prev.holders) {
      patch.target = base + (s.holders === 'one' ? ':1' : s.holders === 'all' ? ':all' : '');
      if (poolBySuffix) { patch.value = n; poolBySuffix = false; }
    }
    if (n !== prev.n || s.mode !== prev.mode) {
      if (EFF_DISCARD_HOLDER_ZONES.has(s.zone) || prev.legacy) {
        if (poolBySuffix && s.holders === 'pool') patch.target = base + ':' + n;
        else if (prev.legacy && s.zone !== 'evo_source' && e.value === undefined && suf) patch.target = base + ':' + n;
        else patch.value = n;
        if (!prev.legacy) patch.valueMode = s.mode || undefined;
      } else {
        // 手札・デッキ・セキュリティは対象の :N（値で持っていたものは値のまま）
        if (!suf && e.value !== undefined && e.value !== '' && !s.mode) patch.value = n;
        else {
          patch.target = base + ':' + sufOf(s.mode);
          // 値も入っていればエンジンは値を先に読むので、値もそろえる（BT2-020）
          if (!suf) patch.value = undefined;
          else if (e.value !== undefined && e.value !== '') patch.value = s.mode === 'all' ? undefined : n;
        }
      }
    }
    return patch;
  }
  // 誰の・どこからが変わった → その場所の標準の形で作り直す
  const tfBase = tfNoFace.filter((p) => p.base !== 'cond_target_evo_source' && p.base !== 'cond_target_stack');
  const side = (w: string) => (w === 'opp' ? 'opponent' : w || 'own');
  const common = { action: 'discard', value: undefined, valueMode: undefined, fromZones: [] as string[] };
  if (s.zone.includes('+')) return { ...common, target: (s.who === 'both' ? 'both' : side(s.who)) + '_' + _edZoneList(s.zone).join('_or_') + ':1', targetFilter: tfBase };
  switch (s.zone) {
    case 'hand': return { ...common, target: side(s.who) + '_hand:1', targetFilter: tfBase };
    case 'deck': return { ...common, target: side(s.who) + '_deck:1', targetFilter: tfBase };
    case 'security': return { ...common, target: (s.who === 'opp' ? 'opp' : 'own') + '_security:1', targetFilter: [...tfBase, { base: 'cond_target_stack', value: 'top' }] };
    case 'evo_source': return { ...common, value: 1, target: s.who === 'self' ? 'self' : side(s.who) + ':1', targetFilter: withFace([...tfBase, { base: 'cond_target_evo_source', value: 'top' }]) };
    case 'tamer': return { ...common, value: 1, target: side(s.who) + '_tamer:1', targetFilter: withFace([...tfBase, { base: 'cond_target_evo_source', value: 'bottom' }]) };
    // 今までの選び方に戻す（対象＝自分のデジモン。バトルエリアのカード等はそちらで選ぶ）
    case '__other': return { ...common, target: 'own:1', targetFilter: tfBase };
    default: return { ...common, target: '', targetFilter: tfBase };
  }
}
function EffectDiscardPicker({ state, onChange, part, types, onTypesChange }: { state: EffDiscardState; onChange: (s: EffDiscardState) => void; part: 'left' | 'right'; types?: string[]; onTypesChange?: (t: string[]) => void }) {
  const row = (label: string, el: React.ReactNode) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 10, color: '#555', minWidth: 48 }}>{label}</span>{el}
    </div>
  );
  if (part === 'left') {
    const allowed = _edWhoOf(state.zone);
    const setZone = (z: string) => {
      const who = z === '__other' ? '' : (allowed.includes(state.who) && _edWhoOf(z).includes(state.who) ? state.who : _edWhoOf(z)[0] || '');
      onChange({ ...state, zone: z, who, holders: EFF_DISCARD_HOLDER_ZONES.has(z) && who !== 'self' ? 'one' : '', pos: '', face: '', n: 1, mode: '' });
    };
    return (
      <div>
        {/* どこから・誰の は複数押せる（どこから: 複数＝合わせた中から選ぶ／誰の: 自分＋相手＝お互い） */}
        {row('どこから:', (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <MultiButtonGroup options={EFF_DISCARD_ZONES.filter((z) => z.code !== '__other')} values={state.zone === '__other' ? [] : _edZoneList(state.zone)}
              onToggle={(code, on) => {
                const cur = state.zone === '__other' ? [] : _edZoneList(state.zone);
                const next = EFF_DISCARD_MULTI_ORDER.filter((z) => (z === code ? on : cur.includes(z)));
                const nz = next.join('+');
                if (nz !== state.zone) setZone(nz);
              }} accentColor="#b76e00" />
            <ButtonGroup options={EFF_DISCARD_ZONES.filter((z) => z.code === '__other')} value={state.zone === '__other' ? '__other' : ''} onChange={(v) => { if (v && v !== state.zone) setZone(v); }} accentColor="#b76e00" />
          </span>
        ))}
        {state.zone && state.zone !== '__other' && row('誰の:', (() => {
          const opts = allowed.filter((c) => c !== 'both');
          const vals = state.who === 'both' ? ['own', 'opp'] : state.who ? [state.who] : [];
          return (
            <MultiButtonGroup options={opts.map((c) => ({ code: c, label: EFF_DISCARD_WHO_LABEL[c] }))} values={vals}
              onToggle={(code, on) => {
                let next = on ? (code === 'self' ? ['self'] : [...vals.filter((v) => v !== 'self'), code]) : vals.filter((v) => v !== code);
                // 自分＋相手＝お互い（その場所でお互いを選べるときだけ。選べなければ押したほうに切り替える）
                if (next.length >= 2 && !allowed.includes('both')) next = [code];
                const w = next.length >= 2 ? 'both' : (next[0] || '');
                if (w && w !== state.who) onChange({ ...state, who: w, holders: EFF_DISCARD_HOLDER_ZONES.has(state.zone) && w !== 'self' ? 'one' : '' });
              }} accentColor="#b76e00" />
          );
        })())}
        {onTypesChange && DISCARD_TYPE_ZONES.has(state.zone) && <DiscardTypeRow types={types || []} onChange={onTypesChange} />}
        {(state.who === 'opp' || state.who === 'both') && state.zone !== '__other' && (state.zone !== 'deck' || state.who === 'both' || !!state.chooser) && row('選ぶ人:', (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <ButtonGroup options={[{ code: '', label: '指定なし' }, { code: 'owner', label: state.who === 'both' ? 'それぞれの持ち主' : '相手（自身で選ぶ）' }, { code: 'self', label: '効果を発揮した側' }]}
              value={state.chooser || ''} onChange={(v) => { if (v !== (state.chooser || '')) onChange({ ...state, chooser: v }); }} accentColor="#b76e00" />
            {state.chooser === 'self' && state.zone === 'hand' && <span style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未対応（手札は持ち主が選ぶ）</span>}
            {state.chooser === 'owner' && state.zone !== 'hand' && !state.zone.includes('+') && <span style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未対応（発揮した側が選ぶ）</span>}
          </span>
        ))}
        {/* 手札＋セキュリティ（自分か相手）はエンジン対応済み（12/15）。2枚以上は混ぜて選べる（12/31） */}
        {state.zone.includes('+') && (state.zone === 'hand+security' && state.who !== 'both'
          ? (state.n >= 2 && <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>手札とセキュリティを混ぜて、合わせて{state.n}枚を選べます</div>)
          : <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: 複数の場所を合わせて選ぶ破棄はまだ動きません</div>)}
        {state.zone === 'deck' && state.who === 'opp' && <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: 相手のデッキだけの破棄はまだ動きません</div>}
        {state.who === 'both' && !state.zone.includes('+') && state.zone !== 'hand' && state.zone !== 'deck' && <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: お互い</div>}
        {EFF_DISCARD_HOLDER_ZONES.has(state.zone) && state.who !== 'self' && row(state.zone === 'tamer' ? 'どのテイマー:' : 'どのデジモン:', (
          <ButtonGroup options={[{ code: 'one', label: '1体' }, { code: 'all', label: '全て（それぞれから）' }, { code: 'pool', label: '体を決めずに合わせて選ぶ' }]}
            value={state.holders} onChange={(v) => { if (v && v !== state.holders) onChange({ ...state, holders: v }); }} accentColor="#b76e00" />
        ))}
      </div>
    );
  }
  if (!state.zone) return null;
  // 上か下（both）: 上の1枚か下の1枚かを発揮時に選ぶ（「〇〇に置く」の「上か下（発揮時に選ぶ）」と同じ値）
  const posOpts = [{ code: 'top', label: '上から' }, { code: 'bottom', label: '下から' }, { code: 'both', label: '上か下' }, { code: 'select', label: '選んで' }, ...(state.pos === 'all' ? [{ code: 'all', label: '全て' }] : [])];
  const valueZone = EFF_DISCARD_HOLDER_ZONES.has(state.zone);
  const modeOpts = state.legacy ? [] : valueZone
    ? [{ code: '', label: '指定なし' }, { code: 'all', label: '全て' }, { code: 'exact', label: '完全一致' }, { code: 'up_to', label: '〜まで' }, { code: 'until', label: '〜なるまで' }]
    : [{ code: '', label: '指定なし' }, { code: 'up_to', label: '〜まで' }, ...(state.zone === 'hand' ? [{ code: 'until', label: '〜なるまで' }] : []), { code: 'all', label: '全て' }];
  return (
    <div>
      {EFF_DISCARD_POS_ZONES.has(state.zone) && row('位置:', <ButtonGroup options={posOpts} value={state.pos} onChange={(v) => { if (v && v !== state.pos) onChange({ ...state, pos: v }); }} accentColor="#b76e00" />)}
      {EFF_DISCARD_FACE_ZONES.has(state.zone) && row('裏表:', <ButtonGroup options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向き' }, { code: 'up', label: '表向き' }]} value={state.face} onChange={(v) => { if (v !== state.face) onChange({ ...state, face: v }); }} accentColor="#b76e00" />)}
      {state.pos !== 'all' && state.mode !== 'all' && row('枚数:', <input type="number" min={1} value={state.n} onChange={(e) => onChange({ ...state, n: Math.max(1, parseInt(e.target.value, 10) || 1) })} style={{ width: 60, fontSize: 12, padding: '2px 4px' }} />)}
      {modeOpts.length > 0 && row('数え方:', <ButtonGroup options={modeOpts} value={state.mode} onChange={(v) => { if (v !== state.mode) onChange({ ...state, mode: v }); }} accentColor="#b76e00" />)}
      {state.mode === 'until' && <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>「手札が{state.n}枚になるまで破棄」</div>}
    </div>
  );
}
// コストの「破棄」で🎯対象に出す場所（エンジンの汎用 discard が扱えるもの: own/opponent/both_hand・own/both_deck。opponent_deck はエンジン未対応）
// セキュリティ（自分/相手）も対象で選ぶ（「自分のセキュリティを上から1枚破棄することで」→ security_trash_top ＋ target own_security）
const COST_DISCARD_TGT_ZONES: Record<string, string[]> = { own: ['hand', 'deck', 'security'], opp: ['hand', 'deck', 'security'], both: ['hand', 'deck'] };
const COST_DISCARD_ZONE_OF_TARGET: Record<string, string> = {
  own_hand: 'hand', opponent_hand: 'hand', both_hand: 'hand', own_deck: 'deck', opponent_deck: 'deck', both_deck: 'deck',
};
// 汎用の discard（バトルエリア）は含めない（効果側の「その他」一覧から消さないため）
const DISCARD_ACTION_CODES = new Set(DISCARD_ZONE_MAP.map((z) => z.action).filter((a) => a !== 'discard'));
// 「デッキに戻す」: 押すと「下/上/下か上」の位置ボタンが現れる（CostStep.deckPosition）。
const DECKPOS_COST_ACTIONS: { code: string; label: string }[] = [
  { code: 'return_deck', label: 'デッキに戻す' },
];
// 「〇〇に置く」ボタン: 押すと「どこに置くか」の場所ボタン（セキュリティ/テイマー/バトルエリア）
// が現れ、選んだ場所に応じて実際のアクションコード・対象を切り替える（破棄のDISCARD_ZONE_MAPと
// 同じパターン）。位置(上/下/下か上・CostStep.deckPosition)と裏表(裏向き/表向き・
// CostStep.options=['face_down'])は、場所ごとに hasPosition/hasFace で出し分ける
// （セキュリティ/テイマーの下は位置も裏表も意味を持つが、バトルエリア＝進化元の下は
// 常に表向き・スタック先頭固定という想定のためどちらも出さない）
// 「バトルエリア」＝進化元/テイマーの下のような「下に積む」置き方ではなく、このカード自身が
// テイマーエリアに永続カードとして留まる置き方（BT24-089「ユニークエンブレム：烈火の指揮者」/
// BT24-093「はじまりの神殿」等のオプション「その後、このカードをバトルエリアに置く」）。
// 対応する既存アクションが無いため place_in_battle_area を新規コードとして想定（要辞書登録）。
// 対象は「このカード自身」が置かれるので target:'self_card'（位置/裏表の概念は無い）
// デッキオープン等のルール〔進化元〕: どのデジモン（テイマー）の下に置くか（selections[].place_target）。
// このデジモン / 自分の〔デジモン〕〔テイマー〕（両方押すと own_card＝デジモンかテイマー）
// 置き先の条件だけの編集（〔テイマー〕＝テイマーの下に置く とき。どのテイマーの下に置けるか）
function PlaceTargetCondEditor({ conditions, onChange, dict, what }: { conditions?: ConditionPair[]; onChange: (c: ConditionPair[] | undefined) => void; dict: any; what: string }) {
  return (
    <div style={{ marginTop: 4 }}>
      <ConditionsHybridEditor
        conditions={conditions || []}
        onChange={(next) => onChange(next && next.length > 0 ? next : undefined)}
        dict={dict}
        title="置き先の条件"
        hint={'（どの' + what + 'の下に置けるか。複数指定時はAND）'}
        theme="action"
        defaultSubject=""
        showSubjectSelector={false}
        supportsMultiValue={true}
      />
    </div>
  );
}
// filter / onFilterChange: 置き先（自分のデジモン／テイマー）の条件（selections[].place_target_filter。{feature, name}）。
// 「特徴『グローイングドーン』を持つ自分のテイマーの下に裏向きで置く」（12/8 エディタのみ・エンジン未対応）
function PlaceTargetPicker({ value, onChange, accent, conditions, onConditionsChange, dict }: { value?: string; onChange: (v: string | undefined) => void; accent: string; conditions?: ConditionPair[]; onConditionsChange?: (c: ConditionPair[] | undefined) => void; dict?: any }) {
  const pt = value || '';
  const isOwn = pt === 'own' || pt === 'own_tamer' || pt === 'own_card';
  const digi = pt === 'own' || pt === 'own_card';
  const tamer = pt === 'own_tamer' || pt === 'own_card';
  const setOwn = (d: boolean, t: boolean) => onChange(d && t ? 'own_card' : t ? 'own_tamer' : d ? 'own' : undefined);
  const tg = (active: boolean): React.CSSProperties => ({
    padding: '3px 9px', borderRadius: 5, cursor: 'pointer', fontSize: 11,
    border: active ? `2px solid ${accent}` : '1px solid #bbb',
    background: active ? accent : '#f5f5f5', color: active ? '#fff' : '#333', fontWeight: active ? 'bold' : 'normal',
  });
  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🎯 どのデジモンの進化元に置くか</div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" onClick={() => onChange(pt === 'self' ? undefined : 'self')} style={tg(pt === 'self')}>このデジモン</button>
        <button type="button" onClick={() => setOwn(!isOwn, false)} style={tg(isOwn)}>自分の</button>
        {isOwn && (
          <>
            <button type="button" onClick={() => setOwn(!digi, tamer)} style={tg(digi)}>デジモン</button>
            <button type="button" onClick={() => setOwn(digi, !tamer)} style={tg(tamer)}>テイマー</button>
          </>
        )}
      </div>
      {isOwn && digi && tamer && <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>自分のデジモンかテイマー1体の下に置く</div>}
      {isOwn && onConditionsChange && dict && (
        <div style={{ marginTop: 4 }}>
          <ConditionsHybridEditor
            conditions={conditions || []}
            onChange={(next) => onConditionsChange(next && next.length > 0 ? next : undefined)}
            dict={dict}
            title="置き先の条件"
            hint="（どのデジモン／テイマーの下に置けるか。複数指定時はAND）"
            theme="action"
            defaultSubject=""
            showSubjectSelector={false}
            supportsMultiValue={true}
          />
          <div style={{ color: '#c62828', fontSize: 10, marginTop: 2 }}>⚠ エンジン未対応（置き先が「このデジモン」以外のデッキオープンはまだ動きません）</div>
        </div>
      )}
    </div>
  );
}
const PLACE_ZONE_MAP: { code: string; label: string; action: string; target?: string; hasPosition?: boolean; hasFace?: boolean; hasFromZones?: boolean; warn?: string }[] = [
  {
    code: 'security', label: 'セキュリティ', action: 'place_on_security_top', target: 'own_security',
    hasPosition: true, hasFace: true, hasFromZones: true,
    warn: '⚠ エンジン未対応: 現状「上」固定・常に表向きで動作します（position/options未反映）',
  },
  {
    // 自分+デッキ（上/下は右の位置）。例:「手札1枚を自分のデッキの上に置く」
    code: 'deck', label: 'デッキ', action: 'place_on_deck', target: 'own_deck',
    hasPosition: true, hasFace: true, hasFromZones: true,
    warn: '⚠ エンジン未対応: デッキに置く（該当カードが来たら追加実装）',
  },
  {
    code: 'tamer', label: 'テイマー', action: 'place_under_tamer', target: 'own_tamer',
    hasPosition: true, hasFace: true, hasFromZones: true,
    warn: '⚠ エンジン未対応: target/位置/裏表/場所のいずれも反映されません（該当カードが来たら追加実装）',
  },
  {
    code: 'evo_source', label: '進化元', action: 'place_under_digimon', target: 'own',
    hasPosition: true, hasFace: true, hasFromZones: true,
    warn: '⚠ エンジン未対応: target/位置/裏表/場所のいずれも反映されません（該当カードが来たら追加実装）',
  },
  {
    // 「進化元」(target:'own'。🎯対象パネルで選んだ自分のデジモンの下に置く)とは別に、
    // 常に「このカード自身」の下に置く専用の場所。target:'own'側とアクションコードを
    // 共有すると（activePlaceZoneのz.action===c.action判定、remapPlaceActionForTargetの
    // z.target逆引き判定の両方が）区別できなくなるため、専用のアクションコードを持たせる
    code: 'self', label: 'このカード', action: 'place_under_self', target: 'self_card',
    hasPosition: true, hasFace: true, hasFromZones: true,
  },
  {
    code: 'battle_area', label: 'バトルエリア', action: 'place_in_battle_area', target: 'self_card',
    // 「このカード自身」が置かれる（BT24-089等）ため、取得元(場所)の概念は無い
  },
];
const PLACE_ACTION_CODES = new Set(PLACE_ZONE_MAP.map((z) => z.action));
// 「移動」の📍移動先（移動元は移動先で決まる: バトルエリアへ＝育成エリアから、育成エリアへ＝バトルエリアから）
const MOVE_AREA_ACTIONS: { action: string; label: string }[] = [
  { action: 'battle_area_make', label: 'バトルエリア' },
  { action: 'move_to_breed', label: '育成エリア' },
];
// 「〜の下に置く」（進化元/テイマー/このカードの下）: 🎯対象＝置き先（どのデジモン/テイマーの下か）、📥取得元＝置くカード。
// それ以外（セキュリティ/デッキ/バトルエリア）: 📍置き場所で置き先を選び、🎯対象＝置くカード（このカード・相手のデジモン等）
const UNDER_PLACE_ACTIONS = new Set(['place_under_digimon', 'place_under_tamer', 'place_under_self']);
// 🎯対象を使わないアクション: エンジン（effect-engine.js）の処理が step.target を読まないもの。対象欄を出さない。
// （draw は「お互い」で target を読むので入れない。追加するときはエンジンの case を確認してから）
// コストで🔢値を使わないアクション: エンジンの処理が step.value を読まないもの（rest は対象数が無いとき値を枚数に使うので入れない）
const COST_NO_VALUE_ACTIONS = new Set(['active', 'cost_destroy_other', 'security_trash_select', 'battle_area_make', 'move_to_breed', 'place_in_battle_area']);
const NO_TARGET_ACTIONS = new Set([
  'memory', 'memory_plus', 'memory_minus', 'recover', 'delay', 'choose_effect', 'summon_token', 'hatch',
  'security_open', 'cost_digiburst', 'trash_to_hand', 'summon_from_trash', 'evo_cost_minus', 'select_evo_source',
  'save', 'rest_chain', 'end_attack', 'declare_category', 'deck_open',
]);
// 対象（① 下になる側・リンク先等）と取得元のカード（② 進化先・リンクするカード等）の両方を使うアクション: 紫の枠に2つの塊で出す
const TWO_PART_ACTIONS: Record<string, { title: string; second: string }> = {
  evolve: { title: '進化させる', second: '進化先のカード（どこから・条件・コスト）' },
  jogress_evolve: { title: 'ジョグレス進化させる', second: 'ジョグレス進化先のカード（どこから・条件・コスト）' },
  App_Fusion: { title: 'アプ合体させる', second: '合体先のカード（どこから・条件）' },
  link: { title: 'リンクさせる', second: 'リンクするカード（どこから・条件・コスト）' },
};
// 対象もどこから持ってくるカードのことを言うアクション（登場・使用）: 紫の枠に1つの塊で出す
const ONE_PART_ACTIONS: Record<string, { title: string; second: string }> = {
  summon: { title: '登場させる', second: '登場させるカード（種類・数・どこから・条件・コスト）' },
  summon_appear: { title: '登場させる', second: '登場させるカード（種類・数・どこから・条件・コスト）' },
  summon_use: { title: '使用する', second: '使用するカード（種類・数・どこから・条件・コスト）' },
};
// COMMON_ACTIONS の一部（登場/使用・進化）は辞書に登録せず常時使えるビルトインのため、
// 辞書のhasFromZonesフラグに頼らず「場所」ボタンを常に表示する
// jogress_evolve: 効果での「手札の〇〇にジョグレス進化できる」も、進化と同じく取得元（手札等）と取得元カードの条件を指定する
// （EX12-001 ニャロモン「このデジモンと他の自分のデジモンで、手札の特徴『VB』を持つデジモンカードにジョグレス進化できる」）
// appear_or_evolve: 「登場」「進化」ボタンを両方押したもの（登場か進化。「するとき」なら支払う登場/進化コスト-N）
const BUILTIN_FROM_ZONE_ACTIONS = new Set(['summon', 'summon_appear', 'summon_use', 'evolve', 'link', 'jogress_evolve', 'appear_or_evolve']);
// よく使う期間（対象と同じ2段ボタン式）
const DURATION_L1 = [
  { code: 'dur_this_turn', label: 'このターン中' },
  { code: 'turn_end', label: 'ターン終了まで' },
  { code: 'active_phase', label: 'アクティブフェイズ開始まで' },
  { code: 'dur_until_battle_end', label: 'バトル終了まで' },
  { code: 'dur_while', label: '〜の間（汎用）' },
];
const DURATION_L2: Record<string, { code: string; label: string }[]> = {
  turn_end: [
    { code: 'dur_next_own_turn', label: '自分' },
    { code: 'dur_next_opp_turn', label: '相手' },
  ],
  active_phase: [
    { code: 'dur_next_own_unsuspend', label: '自分' },
    { code: 'dur_next_opp_unsuspend', label: '相手' },
  ],
};
// duration コード → L1 の逆引き
function durationToL1(dur?: string): string {
  if (dur === 'dur_this_turn') return 'dur_this_turn';
  if (dur === 'dur_next_own_turn' || dur === 'dur_next_opp_turn') return 'turn_end';
  if (dur === 'dur_next_own_unsuspend' || dur === 'dur_next_opp_unsuspend') return 'active_phase';
  if (dur === 'dur_until_battle_end') return 'dur_until_battle_end';
  if (dur === 'dur_while') return 'dur_while';
  return '';
}
// 「～ごとに」の対象（REF_SUBJECTS）も2段ボタン式に統一。L2のコードはそのままREF_SUBJECTSの
// コードを使う（TARGET_SELのようなL1+L2合成は不要）。opp_no_evo_digimon/last_rest_count は
// このL1/L2に収まらない特殊枠のため「その他の対象」プルダウン側に残す。
// デジモン/テイマーは「デジモン/テイマー」という効果表現があるため複数選択可（両方チェック
// → own_digimon_tamer / opp_digimon_tamer という組合せコードになる）。
// 「全カード」は自分/相手を問わず両方のカード全てを数える第一ボタン（all_cards、L2無し）。
// いずれもエンジン未対応のため⚠未実装扱い（保存はできるが動作しない）
const PERREF_L1 = [
  { code: 'self', label: 'このカード' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'both', label: '両方' },
  // 直前の効果（同じ効果ブロック内・代替アクションの直前ステップ）が処理した枚数
  // （bs._lastActionCount）。既定はrefSubject='last_action_count'（security_trash_top/bottom/select・
  // deck_trash_top・destroyのみ実際に値を記録するため、他のアクションではまだ0のまま）。
  // L2で「処理したカード」(last_action_cards・色の種類を数える用)も選べる（PERREF_L2.last_action）
  { code: 'last_action', label: '直前の効果' },
];
// 直前の効果で処理したカードの元の場所（perRefZones → ref_zone）
const PERREF_LAST_ZONES = [
  { code: 'hand', label: '手札' }, { code: 'security', label: 'セキュリティ' }, { code: 'deck', label: 'デッキ' }, { code: 'trash', label: 'トラッシュ' },
  { code: 'battle_area', label: 'バトルエリア' }, { code: 'evo_source', label: '進化元' }, { code: 'tamer', label: 'テイマーの下' },
];
const PERREF_LAST_ZONES_TODO = new Set(['trash', 'evo_source', 'tamer']); // エンジンが場所を覚えていないもの
const PERREF_L2: Record<string, { code: string; label: string }[]> = {
  // 本体＝このデジモン自身（「このデジモンの色1色ごとに」＝本体＋数え方「色の種類の数」。self_card・⚠ エンジン未対応）
  self: [
    { code: 'self_card', label: '本体（このデジモン）' },
    { code: 'evo_source', label: '進化元' },
    // このデジモンのDP（「このデジモンのDP8000ごとに」ST25-05。枚数ではなくDPを N で割った数。⚠ エンジン未実装）
    { code: 'self_dp', label: 'DP' },
  ],
  // 直前の効果: 「処理した枚数」(last_action_count・既存)と「処理したカード」(last_action_cards)。
  // 後者はカード自体を参照するため、数え方「色の種類の数」と組み合わせて
  // EX12-047 アマテラスモン「戻したカードの色1色ごとに」を表す。⚠ last_action_cards はエンジン未実装
  last_action: [
    { code: 'last_action_count', label: '処理した枚数' },
    { code: 'last_action_cards', label: '処理したカード' },
  ],
  own: [
    { code: 'own_digimon', label: 'デジモン' },
    { code: 'own_tamer', label: 'テイマー' },
    { code: 'own_card', label: 'カード' },
    { code: 'own_hand', label: '手札' },
    { code: 'own_trash', label: 'トラッシュ' },
    { code: 'own_security', label: 'セキュリティ' },
    { code: 'own_battle_area', label: 'バトルエリア' },
    { code: 'own_memory', label: 'メモリー' },
  ],
  opp: [
    { code: 'opp_digimon', label: 'デジモン' },
    { code: 'opp_tamer', label: 'テイマー' },
    { code: 'opp_card', label: 'カード' },
    { code: 'opp_hand', label: '手札' },
    { code: 'opp_trash', label: 'トラッシュ' },
    { code: 'opp_security', label: 'セキュリティ' },
    { code: 'opp_battle_area', label: 'バトルエリア' },
    { code: 'opp_memory', label: 'メモリー' },
  ],
  // 両方（自分+相手を合算してカウント）。「お互いのトラッシュ合計5枚ごとに」のように手札/トラッシュ等も合算できる
  // （both_hand / both_trash / both_security / both_battle_area は ⚠ エンジン未実装）
  both: [
    { code: 'both_digimon', label: 'デジモン' },
    { code: 'both_tamer', label: 'テイマー' },
    { code: 'both_card', label: 'カード' },
    { code: 'both_hand', label: '手札' },
    { code: 'both_trash', label: 'トラッシュ' },
    { code: 'both_security', label: 'セキュリティ' },
    { code: 'both_battle_area', label: 'バトルエリア' },
  ],
};
// 「デジモン」「テイマー」ボタンを両方ONにしたときに使う結合コード。ボタンとしては表示しない
// （トグル操作で自動的にこのコードへ切り替わる）が、保存済みレシピの読み込み時に
// PERREF_L2_CODES/perRefToL1 が認識できるようにしておく
const PERREF_COMBO_ONLY_CODES = ['own_digimon_tamer', 'opp_digimon_tamer', 'both_digimon_tamer'];
// 「自分のデジモンの進化元1枚ごとに」: デジモンを選んだときの〔本体〕／〔進化元〕の進化元側（自分/相手/両方のデジモン全ての進化元の合計枚数）。
// ボタンは〔デジモン〕の下に出す。⚠ エンジン未実装
const PERREF_EVO_SOURCE_CODES: Record<string, string> = { own: 'own_evo_source', opp: 'opp_evo_source', both: 'both_evo_source' };
PERREF_COMBO_ONLY_CODES.push(...Object.values(PERREF_EVO_SOURCE_CODES));
// 「レスト状態の他のデジモン1体ごとに」: デジモン（本体）を選んだときの〔他の〕＝このデジモン以外を数える。
// 相手側にこのデジモンはいないので自分/両方だけ。⚠ エンジン未実装
const PERREF_OTHER_DIGIMON_CODES: Record<string, string> = { own: 'own_other_digimon', both: 'both_other_digimon' };
// 〜ごとにの「自分 / 相手 / 他の」トグル（アクションの対象と同じ操作。自分+相手＝両方）
const PERREF_SIDE_TOGGLES = [{ code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'other', label: '他の' }];
PERREF_COMBO_ONLY_CODES.push(...Object.values(PERREF_OTHER_DIGIMON_CODES));
// 〔このカード〕と〔自分/相手〕を両方押したとき: このカード（本体）＋自分/相手の〇〇を合わせて数える。
// コードは 'self_and_' ＋ 自分/相手側のコード（例:「このデジモンとテイマーの色1色ごとに」＝ self_and_own_tamer）。⚠ エンジン未実装
const PERREF_SELF_AND = 'self_and_';
// デジモン+テイマーの複合対象（トグルで両方ON）のうち、自分/相手側はエンジン未対応・⚠表示用
// （「両方」側(both_digimon_tamer)と「カード」(own_card/opp_card/both_card)はエンジン対応済みのため対象外）
const PERREF_COMBO_CODES = new Set(['own_digimon_tamer', 'opp_digimon_tamer']);
const PERREF_L2_CODES = new Set([
  ...Object.values(PERREF_L2).flatMap((opts) => opts.map((o) => o.code)),
  ...PERREF_COMBO_ONLY_CODES,
]);
// 状態（レスト/アクティブ）が意味を持つ対象。ゾーン系（手札/トラッシュ等）には無い概念のため除外
const PERREF_STATE_ELIGIBLE_SUBJECTS = new Set([
  'own_digimon', 'own_tamer', 'own_digimon_tamer', 'own_card',
  'opp_digimon', 'opp_tamer', 'opp_digimon_tamer', 'opp_card',
  'both_digimon', 'both_tamer', 'both_digimon_tamer', 'both_card',
  'own_other_digimon', 'both_other_digimon',
]);
// メモリーはカードの枚数ではなくメモリーゲージの数値そのものを数える特殊対象。
// 「N枚ごと」ではなく「Nごと」と表示するため、枚数系（ゾーン/カード）と区別する
const PERREF_MEMORY_CODES = new Set(['own_memory', 'opp_memory']);
// 枚数ではなく数値（DP）を数えるもの: 「8000ごと」の単位・数え方（色）を出さない
const PERREF_DP_CODES = new Set(['self_dp']);
// REF_SUBJECTSコード → PERREF_L1 の逆引き
function perRefToL1(code: string): string {
  if (code === 'evo_source' || code === 'self_card' || code === 'self_dp') return 'self';
  if (code === 'last_action_count' || code === 'last_action_cards') return 'last_action';
  if (code.startsWith('own_') && PERREF_L2_CODES.has(code)) return 'own';
  if (code.startsWith('opp_') && PERREF_L2_CODES.has(code)) return 'opp';
  if (code.startsWith('both_') && PERREF_L2_CODES.has(code)) return 'both';
  return '';
}
// 現在選択中のtriggers/triggerConditionsから、共有の発動ターンを逆算する
function inferTiming(currentTriggers: string[], triggerConditions: ConditionPair[], families: TriggerFamily[] = COMMON_TRIGGER_FAMILIES): TimingKey {
  for (const fam of families) {
    if (fam.kind !== 'timing' || !fam.variants) continue;
    if (currentTriggers.includes(fam.variants.opp)) return 'opp';
    if (currentTriggers.includes(fam.variants.any)) return 'any';
    if (currentTriggers.includes(fam.variants.self)) return 'self';
  }
  // どのファミリーのバリアントにも該当しない（=単発の通常トリガー）場合は、
  // トリガー条件の cond_during_own_turn / cond_during_opp_turn の有無だけで判定する。
  // どちらも無ければ「お互い」（未設定・ターンを問わない）が正しい既定値
  // （以前はここで一律 'self' を返しており、単発トリガーで「お互い」を選んでも
  // 再描画時に「自分」表示へ巻き戻ってしまう不具合があった）
  if (triggerConditions.some((c) => c.base === 'cond_during_own_turn')) return 'self';
  if (triggerConditions.some((c) => c.base === 'cond_during_opp_turn')) return 'opp';
  return 'any';
}
// 辞書に存在しない可能性がある新規プレースホルダーコード（メイン+相手 等）の表示名フォールバック
const FAMILY_VARIANT_FALLBACK_LABELS: Record<string, string> = { when_deck_bounce: 'カードが戻るとき', when_option_use: 'オプションを使用するとき' };
[...COMMON_TRIGGER_FAMILIES, ...KEYWORD_ONLY_TRIGGER_FAMILIES].forEach((fam) => {
  if (fam.kind !== 'timing' || !fam.variants) return;
  (Object.keys(fam.variants) as TimingKey[]).forEach((k) => {
    const timingLabel = TIMING_OPTIONS.find((t) => t.code === k)!.label;
    FAMILY_VARIANT_FALLBACK_LABELS[fam.variants![k]] = fam.label + '（' + timingLabel + '）';
  });
});

// 限定文字列の split/combine
// 'once_per_turn' → { type:'per_turn', count:1 }
// 'per_turn:2' → { type:'per_turn', count:2 }
// '' → { type:'', count:1 }
function splitLimit(s: string | undefined): { type: string; count: number } {
  if (!s) return { type: '', count: 1 };
  if (s === 'once_per_turn') return { type: 'per_turn', count: 1 };
  const m = s.match(/^per_turn:(\d+)$/);
  if (m) return { type: 'per_turn', count: parseInt(m[1], 10) };
  return { type: s.split(':')[0], count: 1 };
}
function combineLimit(type: string, count: number): string {
  if (!type) return '';
  if (type === 'per_turn') {
    return count === 1 ? 'once_per_turn' : 'per_turn:' + count;
  }
  return type;
}

export function BlockEditor({ block, index, dict, onChange, onRemove, onMoveUp, onMoveDown, isKeywordMode, hasNoEvoText, compact }: Props) {
  const effectiveTriggerFamilies = isKeywordMode ? [...COMMON_TRIGGER_FAMILIES, ...KEYWORD_ONLY_TRIGGER_FAMILIES] : COMMON_TRIGGER_FAMILIES;
  // 「する/できない」トグルのペア表を辞書（dict.actions[].cantActionCode）駆動で構築。
  // 辞書に未登録のコードはモジュール直書きの DOABLE_TO_CANT をフォールバックとして使う
  const DOABLE_TO_CANT_LIVE: Record<string, string> = { ...DOABLE_TO_CANT };
  dict.actions.forEach((a) => {
    if (a.cantActionCode && a.cantActionCode.trim()) DOABLE_TO_CANT_LIVE[a.code] = a.cantActionCode.trim();
  });
  const CANT_TO_DOABLE_LIVE: Record<string, string> = Object.fromEntries(
    Object.entries(DOABLE_TO_CANT_LIVE).map(([doable, cant]) => [cant, doable])
  );
  function update(key: keyof EffectBlock, value: any) {
    onChange({ ...block, [key]: value });
  }

  // アクションコード → 辞書エントリ（位置バリアント suffix を剥がしてベース code でも引ける）
  function findActionEntry(code: string) {
    if (!code) return undefined;
    const direct = dict.actions.find((a) => a.code === code);
    if (direct) return direct;
    const v = getActionVariant(code);
    if (v) return dict.actions.find((a) => a.code === v.base);
    return undefined;
  }

  // アクション変更時、新アクションが rules 非対応なら既存 rules をクリア
  function changeAction(newAction: string) {
    const next = { ...block, action: newAction };
    const dictEntry = findActionEntry(newAction);
    const allowsRules = !!(dictEntry && dictEntry.allowsRules) || hasRuleTranslator(newAction);
    if (!allowsRules && Array.isArray(block.rules) && block.rules.length > 0) {
      next.rules = [];
    }
    onChange(next);
  }

  // target は base + count の合成
  const tgtBase = (block.target || '').split(':')[0];
  const tgtSuffix = (block.target || '').substring(tgtBase.length);
  // 対象のL1/L2（「対象の条件」を表示すべきかの判定にも使うため、コンポーネント直下で保持）
  const curTgt = TARGET_SEL_CODE_TO_L1L2[tgtBase] || { l1: '', l2: '' };
  // 「対象の条件」は対象が下記の場合のみ表示する（＝アクションが実際に処理する対象自身に
  // 掛かる条件。例:「レスト状態のこのデジモン」「クロノモンの記述があるこのデジモン」）:
  // このカード自身・そのデジモン（直前選択）・またはL1（自分/相手/両方/他等）を問わず
  // デジモン/テイマー/カード（デジモン+テイマー）のいずれかが選択されているとき。
  // トラッシュ/バトルエリアも「手札に戻す」等hasFromZonesアクションの取得元として選択可能な
  // ため、同様に条件で絞り込めるようにする（例:「トラッシュから特徴〇〇のカード1枚を手札に戻す」）
  // 効果1の対象の条件に OR（〇〇か〇〇）が設定されているか
  const tgtOrMode = !!(block.targetFilterChain && block.targetFilterChain.length > 1);
  // 対象の条件の数（レスト/アクティブのクイック条件は除く）。2つ以上で AND/OR を選べる
  const tgtCondCount = (block.targetFilter || []).filter((c) => c.base && c.base !== 'cond_self_rest' && c.base !== 'cond_self_active').length;
  const showTargetFilter0 =
    curTgt.l1 === 'self' ||
    curTgt.l1 === 'same_target' ||
    ['digimon', 'tamer', 'card'].includes(curTgt.l2)
    // 〇〇に置くの置き先（セキュリティ/デッキ）には条件が無い（置くカードの条件は取得元カードの条件）
    || (isZoneL2(curTgt.l2) && !PLACE_ACTION_CODES.has(block.action || ''));
  // 手札・トラッシュ・デッキから選ぶ「手札に戻す/デッキに戻す/破棄する」は、選ぶカードの条件を「取得元カードの条件」に
  // 一本化する（対象の条件は出さない。recipe.ts isZoneSourceEffect）
  const block1ZoneSrc = isZoneSourceEffect(block.action, block.target, block.fromZones, block.targetFilter);
  const showTargetFilter = showTargetFilter0 && !(block1ZoneSrc && !zoneSourceHasTargetCardConds(block.targetFilter) && !(block.targetFilterChain && block.targetFilterChain.length > 0));
  // 「取得元カードの条件」は進化/登場(BUILTIN_FROM_ZONE_ACTIONS)専用。対象＝このカード自身
  // （進化する側）であっても、実際に絞り込みたいのは取得元エリア（手札等）から選ぶカードの方
  // なので、「対象の条件」とは別枠・別データ（block.fromFilter → step.from_filter）として扱う
  // （例:「このデジモンを手札の『クロノモン』の記述があるカードに進化できる」）
  // 実際の表示判定は effectAction 定義後（下部）で行う（そちらは編集中の効果を見る）
  const showRetrievalFilter = !!block.action && BUILTIN_FROM_ZONE_ACTIONS.has(block.action);

  function setTarget(base: string, suffix: string) {
    if (!base) return update('target', '');
    const remapAction = remapPlaceActionForTarget(base);
    if (remapAction) { onChange({ ...block, target: base + (suffix || ''), action: remapAction }); return; }
    update('target', base + (suffix || ''));
  }


  // 条件操作（発動条件）
  const conditions = block.conditions || [];
  function updateCondition(i: number, p: ConditionPair) {
    const next = conditions.slice();
    next[i] = p;
    update('conditions', next);
  }
  function addCondition() {
    update('conditions', [...conditions, { base: '', value: '' }]);
  }
  function removeCondition(i: number) {
    update('conditions', conditions.filter((_, idx) => idx !== i));
  }

  // 取得元カードの条件（進化/登場アクション専用。対象＝このカード自身の条件とは別物。
  // step.from_filter に serialize）
  const fromFilter = block.fromFilter || [];
  // ターゲットフィルタ操作（step.filter に serialize）
  const targetFilter = block.targetFilter || [];
  function updateTargetFilter(i: number, p: ConditionPair) {
    const next = targetFilter.slice();
    next[i] = p;
    update('targetFilter', next);
  }
  function addTargetFilter() {
    update('targetFilter', [...targetFilter, { base: '', value: '' }]);
  }
  function removeTargetFilter(i: number) {
    update('targetFilter', targetFilter.filter((_, idx) => idx !== i));
  }

  // このブロックのトリガーが【アタック時】【アタック終了時】系か（アタック対象専用の
  // 条件UIをこのときだけ出すために使う）
  const isAttackTrigger = ((block.triggers && block.triggers.length > 0) ? block.triggers : (block.trigger ? [block.trigger] : []))
    .some((t) => ATTACK_TRIGGER_CODES.includes(t));

  // トリガー条件操作（トリガー発火元カードへのフィルタ）
  const triggerConditions = block.triggerConditions || [];
  function updateTriggerCondition(i: number, p: ConditionPair) {
    const next = triggerConditions.slice();
    next[i] = p;
    update('triggerConditions', next);
  }
  function addTriggerCondition() {
    update('triggerConditions', [...triggerConditions, { base: '', value: '' }]);
  }
  function removeTriggerCondition(i: number) {
    update('triggerConditions', triggerConditions.filter((_, idx) => idx !== i));
  }

  // ルール操作 (MiniStep[])
  const ruleSteps: MiniStep[] = block.rules || [];
  // メインアクションが rules 対応か判定（dict 由来の allowsRules または翻訳器あり）
  // 位置バリアント suffix が付いていてもベース code で辞書を引く
  const dictAction = findActionEntry(block.action || '');
  const actionAllowsRules = !!(dictAction && dictAction.allowsRules) || hasRuleTranslator(block.action);
  function setRuleSteps(next: MiniStep[]) { update('rules', next); }
  function addRuleStep() { setRuleSteps([...ruleSteps, { action: '' }]); }
  function updateRuleStep(i: number, patch: Partial<MiniStep>) {
    const next = ruleSteps.slice();
    next[i] = { ...next[i], ...patch };
    setRuleSteps(next);
  }
  function removeRuleStep(i: number) { setRuleSteps(ruleSteps.filter((_, j) => j !== i)); }
  function moveRuleStep(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= ruleSteps.length) return;
    const next = ruleSteps.slice();
    [next[i], next[j]] = [next[j], next[i]];
    setRuleSteps(next);
  }

  // 代替アクション操作（OR / AND 結合）
  const altActions = block.altActions || [];
  // 効果1にまとめて表示する効果2以降（先頭から続く分だけ）: 「＋ 一緒に行う」（bundle）と、
  // 「できない」の複数選択で自動で作った同じ対象の「できない」。効果2以降のタブには出さない
  const leadBundleCount = (() => {
    if ((block.altActionsOp || 'or') !== 'and') return 0;
    let k = 0;
    while (k < altActions.length) {
      const a = altActions[k];
      const autoCant = !!a && a.target === 'same_target' && !a.thenBreak && !!CANT_TO_DOABLE_LIVE[a.action || ''];
      if (!a || a.thenBreak || !(a.bundle || autoCant)) break;
      // 効果1が対象を取らない（ドロー等）のに対象が要る効果で、まとめた印（bundle）が無いものは効果2のタブに出す（対象を選べるように）。
      // まとめた印があれば、効果1の「行う順番」の〔🎯 対象・設定〕で対象を選ぶのでタブにしない（「1ドローし、手札1枚を破棄」等）
      if (bundleNeedsOwnTarget(block.action, a.action) && !a.bundle) break;
      k++;
    }
    return k;
  })();
  // 効果1が対象を取らないアクション（ドロー・メモリー等）で、追加するアクションは対象が要る
  // （「1ドローし、自分の手札を1枚破棄する」）。「そのデジモン」にまとめると対象が選べないので別タブにする
  function bundleNeedsOwnTarget(primary: string | undefined, code: string | undefined): boolean {
    return !!primary && !!code && BUNDLE_VALUE_ONLY.has(primary) && !BUNDLE_VALUE_ONLY.has(code);
  }
  function updateAltAction(i: number, patch: Partial<AltAction>) {
    const next = altActions.slice();
    next[i] = { ...next[i], ...patch };
    update('altActions', next);
  }
  function removeAltAction(i: number) {
    update('altActions', altActions.filter((_, idx) => idx !== i));
    if (editingEffect > i + 1) setEditingEffect(editingEffect - 1);
    else if (editingEffect === i + 1) setEditingEffect(0);
  }
  // 現在、末尾の効果が属している「区間」の結合方法（AND/OR）を調べる。末尾から遡って
  // 直近のthenBreak付き効果を探し、そのthenBreakOp（省略時はblock.altActionsOp）を返す。
  // thenBreakが1つも無ければ区間は1つだけ＝block.altActionsOpがそのまま区間の結合方法
  function currentSegmentOp(): 'and' | 'or' {
    // 区間の先頭が「効果を発揮する」(choose_effect)なら、選択肢は「＋ ORで追加」で増やすため常に OR 扱い
    for (let i = altActions.length - 1; i >= 0; i--) {
      if (altActions[i].thenBreak) {
        if (altActions[i].action === 'choose_effect') return 'or';
        return altActions[i].thenBreakOp === 'and' ? 'and' : 'or';
      }
    }
    if (block.action === 'choose_effect') return 'or';
    return block.altActionsOp === 'and' ? 'and' : 'or';
  }
  // 条件チェーンの「＋条件を追加」と同じ発想: 効果を追加する時点でAND/ORを直接選ぶ。
  // 1件目（効果2）は単純にblock.altActionsOpを決めるだけ。2件目以降は、選んだ結合方法が
  // 現在の区間と同じならそのまま同じ区間に追加、違えば自動的に「その後」区切り
  // （thenBreak:true + thenBreakOp）で新しい区間を開始する
  function addAltActionWithOp(op: 'and' | 'or') {
    const base: AltAction = { action: '', value: '', target: '', conditions: [], options: [], fromZones: [] };
    if (altActions.length === 0) {
      onChange({ ...block, altActions: [base], altActionsOp: op });
      setEditingEffect(1);
      return;
    }
    const entry = (op === currentSegmentOp()) ? base : { ...base, thenBreak: true, thenBreakOp: op };
    const next = [...altActions, entry];
    update('altActions', next);
    setEditingEffect(next.length);
  }
  // 複数アクション自体を解除し、単一効果（効果1のみ）に戻す
  function clearAltActions() {
    onChange({ ...block, altActions: [], altActionsOp: undefined });
    setEditingEffect(0);
  }

  // 「編集中」の効果スロット: 0=このステップ自体（効果1）/ 1..N=altActions[i-1]（効果2以降）。
  // OR/AND有効時、共通のアクション/対象/発動条件ボタン群がこのスロットに対して読み書きする
  const [editingEffect, setEditingEffect] = useState(0);
  // 「特殊進化」ボタンのサブメニュー開閉（バースト進化/アプ合体/ジョグレス進化をまとめて選ばせる）。
  // block.triggerには影響しない純粋なUI表示state
  const [showSpecialEvolveMenu, setShowSpecialEvolveMenu] = useState(false);
  const isEditingAlt = editingEffect > 0 && !!altActions[editingEffect - 1];
  const editingAlt = isEditingAlt ? altActions[editingEffect - 1] : undefined;
  // 効果1にまとめた「効果を受けない」（bundle）の位置。無ければ -1
  const immuneBundleIdx = isEditingAlt ? -1 : altActions.findIndex((a, i) => i < leadBundleCount && a.action === 'immune_effects');
  // ディレイ（効果1＝ディレイ）: 最初の「その後」までの効果2以降が「ディレイで発動する効果」。
  // ディレイ効果どうしは前の効果が空振りしても順番に実行される（＝テキストの「その後」と同じ）ので、中では「その後」を使わない
  const isDelayBlock = DELAY_ACTION_CODES.has(block.action || '');
  const delayEnd = (() => { const k = altActions.findIndex((a) => a.thenBreak); return k === -1 ? altActions.length : k; })();
  const isDelayInner = (altIdx: number) => isDelayBlock && altIdx < delayEnd;
  // ディレイ効果を追加（最初の「その後」より前＝ディレイの中に入れる）
  function addDelayEffect() {
    const base: AltAction = { action: '', value: '', target: '', conditions: [], options: [], fromZones: [] };
    const next = [...altActions.slice(0, delayEnd), base, ...altActions.slice(delayEnd)];
    onChange({ ...block, altActions: next, altActionsOp: 'and' });
    setEditingEffect(delayEnd + 1);
  }
  const effectTabLabel = (altIdx: number) => {
    if (!isDelayBlock) return '効果' + (altIdx + 2);
    if (altIdx < delayEnd) return 'ディレイ効果' + (altIdx + 1);
    return 'その後' + (altIdx - delayEnd + 1);
  };
  // alt_evolve/burst_evolve/アプ合体/ジョグレス進化は常時判定される特殊トリガーで、
  // アクション/対象/複数アクション(OR/AND)/期間のいずれも意味を持たない（専用バナー内で完結する）
  const isSpecialEvolveTrigger = block.trigger === 'alt_evolve' || block.trigger === BURST_EVOLVE_TRIGGER || FUSION_EVOLVE_TRIGGERS.has(block.trigger);
  const effectAction = isEditingAlt ? (editingAlt!.action || '') : (block.action || '');
  const effectValue = isEditingAlt ? editingAlt!.value : block.value;
  const effectFromCount = isEditingAlt ? editingAlt!.fromCount : block.fromCount;
  const effectFromCountQuant = (isEditingAlt ? editingAlt!.fromCountQuant : block.fromCountQuant) || 'eq';
  const effectTarget = isEditingAlt ? (editingAlt!.target || '') : (block.target || '');
  const effectExtraTargets = isEditingAlt ? (editingAlt!.extraTargets || []) : (block.extraTargets || []);
  // 「追加」チェックボックス: ONで対象2以降の枠を出す（OFFにすると追加分は全て削除）
  const hasExtraTargets = effectExtraTargets.length > 0;
  const setHasExtraTargets = (on: boolean) => {
    if (on) { if (effectExtraTargets.length === 0) updateEffect({ extraTargets: [{ target: '' }] }); }
    else { updateEffect({ extraTargets: [] }); }
  };
  const effectConditions = isEditingAlt ? (editingAlt!.conditions || []) : conditions;
  // ゲート条件（AltAction専用。「〜のとき、代わりに〜する」用）:
  // メイン側（効果1）にゲート条件が無く、この効果（効果2以降）にゲート条件があって
  // 条件が成立していれば、メインの代わりにこちらが自動実行される（OR結合時のみ意味を持つ。
  // ネガモン等で実績あり・エンジン実装済み）
  const effectGateConditions = isEditingAlt ? (editingAlt!.gateConditions || []) : [];
  const effectConditionsOp: 'and' | 'or' = isEditingAlt ? (editingAlt!.conditionsOp || 'and') : (block.conditionsOp || 'and');
  const effectConditionsChain = isEditingAlt ? editingAlt!.conditionsChain : block.conditionsChain;
  // 編集中の効果（効果2以降も含む）に入っている発動条件の数。欄を開いておくか・件数の表示に使う
  const effectCondCount = effectConditions.filter((c) => c.base).length + (effectConditionsChain || []).reduce((n, e) => n + e.conditions.filter((c) => c.base).length, 0);
  const effectFromZones = isEditingAlt ? (editingAlt!.fromZones || []) : (block.fromZones || []);
  const effectFromZonesOp = isEditingAlt ? (editingAlt!.fromZonesOp || 'or') : (block.fromZonesOp || 'or');
  const effectFromZoneOwner = isEditingAlt ? editingAlt!.fromZoneOwner : block.fromZoneOwner;
  const effectFromCard = isEditingAlt ? editingAlt!.fromCard : block.fromCard;
  // 取得元カードの条件の一覧に出さず、別の欄で持つもの（セキュリティの裏表／〜の下に置くのカードの種類）
  const effFfKeptOut = (base: string) => (effectFromZones.includes('security') && (base === 'cond_face_up' || base === 'cond_face_down'))
    || (base === 'cond_type' && PLACE_ACTION_CODES.has(effectAction || '') && UNDER_PLACE_ACTIONS.has(effectAction || ''));
  const effectSecurityPosition = isEditingAlt ? editingAlt!.securityPosition : block.securityPosition;
  const effectEvoSourcePosition = isEditingAlt ? editingAlt!.evoSourcePosition : block.evoSourcePosition;
  const effectDeckSourcePosition = isEditingAlt ? editingAlt!.deckSourcePosition : block.deckSourcePosition;
  const effectEvoSourceOwner = isEditingAlt ? editingAlt!.evoSourceOwner : block.evoSourceOwner;
  const effectEvoSourceCardType = isEditingAlt ? editingAlt!.evoSourceCardType : block.evoSourceCardType;
  const effectEvoHolderFilter = isEditingAlt ? editingAlt!.evoHolderFilter : block.evoHolderFilter;
  const effectEvoHolderFilterChain = isEditingAlt ? editingAlt!.evoHolderFilterChain : block.evoHolderFilterChain;
  const effectLinkedOwner = isEditingAlt ? editingAlt!.linkedOwner : block.linkedOwner;
  const effectDuration = isEditingAlt ? editingAlt!.duration : block.duration;
  const effectPerCount = isEditingAlt ? editingAlt!.perCount : block.perCount;
  const effectPerRef = isEditingAlt ? editingAlt!.perRef : block.perRef;
  const effectPerCountMode = isEditingAlt ? editingAlt!.perCountMode : block.perCountMode;
  const effectValueStep = isEditingAlt ? editingAlt!.valueStep : block.valueStep;
  const effectValueStepCap = isEditingAlt ? editingAlt!.valueStepCap : block.valueStepCap;
  const effectRefCount = isEditingAlt ? editingAlt!.refCount : block.refCount;
  const effectPerRefZones = isEditingAlt ? editingAlt!.perRefZones : block.perRefZones;
  const effectPerRefFilter = isEditingAlt ? (editingAlt!.perRefFilter || []) : (block.perRefFilter || []);
  const effectPerRefFilterChain = isEditingAlt ? editingAlt!.perRefFilterChain : block.perRefFilterChain;
  const effectPerRefStateCond = isEditingAlt ? editingAlt!.perRefStateCond : block.perRefStateCond;
  const effectApplyCostModToPrev = isEditingAlt ? !!editingAlt!.applyCostModToPrev : false;
  const effectCostFree = isEditingAlt ? !!editingAlt!.costFree : !!block.costFree;
  const effectIgnoreEvolveCondition = isEditingAlt ? !!editingAlt!.ignoreEvolveCondition : !!block.ignoreEvolveCondition;
  const effectSkipOnPlay = isEditingAlt ? !!editingAlt!.skipOnPlay : !!block.skipOnPlay;
  const effectEnterSuspended = isEditingAlt ? !!editingAlt!.enterSuspended : !!block.enterSuspended;
  const effectNegateTargetTrigger = isEditingAlt ? editingAlt!.negateTargetTrigger : block.negateTargetTrigger;
  const effectNegateDeny = isEditingAlt ? !!editingAlt!.negateDeny : !!block.negateDeny;
  const effectNegateTargetAsType = isEditingAlt ? editingAlt!.negateTargetAsType : block.negateTargetAsType;
  const effectDestroyCause = isEditingAlt ? editingAlt!.destroyCause : block.destroyCause;
  const effectDestroyCauseSubject = isEditingAlt ? editingAlt!.destroyCauseSubject : block.destroyCauseSubject;
  const effectOptions = isEditingAlt ? (editingAlt!.options || []) : (block.options || []);
  const effectOptional = isEditingAlt ? !!editingAlt!.optional : !!block.optional;
  const effectOptionalBy = isEditingAlt ? editingAlt!.optionalBy : block.optionalBy;
  const effectFromFilter = isEditingAlt ? (editingAlt!.fromFilter || []) : (block.fromFilter || []);
  const effectFromFilterOp = isEditingAlt ? (editingAlt!.fromFilterOp || 'and') : (block.fromFilterOp || 'and');
  const effectFromFilterChain = isEditingAlt ? editingAlt!.fromFilterChain : block.fromFilterChain;
  const effectTargetFilter = isEditingAlt ? (editingAlt!.targetFilter || []) : targetFilter;
  const effectTargetFilterChain = isEditingAlt ? editingAlt!.targetFilterChain : block.targetFilterChain;
  // 「〇〇に置く」(PLACE_ACTION_CODES)も📥場所（どこから置くか）で取得元エリアを選ぶ以上、
  // 「どんなカードを」取得するかの絞り込み（取得元カードの条件）が同様に必要なため対象に含める
  // 手札・トラッシュ・デッキから選ぶ「手札に戻す/デッキに戻す/破棄する」も取得元カードの条件で絞る（対象の条件の代わり）
  const effZoneSrc = isZoneSourceEffect(effectAction, effectTarget, effectFromZones, effectTargetFilter);
  const showRetrievalFilterEffective = !!effectAction && (BUILTIN_FROM_ZONE_ACTIONS.has(effectAction) || PLACE_ACTION_CODES.has(effectAction) || effZoneSrc);
  function updateEffect(patch: Record<string, any>) {
    // まとめたアクション（対象は先頭と同じ）で対象を選んだら、そのアクションだけの対象にする（選んだ対象が保存で消えないように）
    if (isEditingAlt && editingAlt!.inheritPrev && !editingAlt!.inheritOwnTarget && !('inheritOwnTarget' in patch) && !('inheritPrev' in patch)
        && ((patch.target && patch.target !== 'same_target') || (Array.isArray(patch.targetFilter) && patch.targetFilter.some((p: ConditionPair) => p && p.base)))) {
      patch = { ...patch, inheritOwnTarget: true };
    }
    if (isEditingAlt) updateAltAction(editingEffect - 1, patch);
    else onChange({ ...block, ...patch });
  }
  // 効果の「破棄」: 読み取れる書き方なら🎯対象の枠を「どこから・誰の・位置・裏表・枚数」に置き換える（EffectDiscardPicker）
  const _edSrc: EffDiscardLike = { action: effectAction, target: effectTarget, value: effectValue, valueMode: isEditingAlt ? editingAlt!.valueMode : block.valueMode, targetFilter: effectTargetFilter, fromZones: effectFromZones, options: effectOptions };
  const _edState = (!isSpecialEvolveTrigger && effectExtraTargets.length === 0 && !(effectTargetFilterChain && effectTargetFilterChain.length > 0)) ? parseEffectDiscard(_edSrc) : null;
  const setEdState = (s: EffDiscardState) => updateEffect(composeEffectDiscard(_edSrc, s));
  // 👁 見ないで（効果を発動した側が選ぶ）: 相手（か両方）の手札が対象のとき。🎯対象数の下に出す
  const effectBlindPick = !!(isEditingAlt ? editingAlt!.blindPick : block.blindPick);
  const effectBlindJsx = (effectBlindPick || blindPickApplies(effectTarget, effectFromZones, effectFromZoneOwner))
    ? <BlindPickField value={effectBlindPick} onChange={(v) => updateEffect({ blindPick: v || undefined })} />
    : null;
  // ルール（デッキオープン等）は編集中の効果のものを出す（効果2以降のデッキオープンでもルールを付けられる。LM-020）
  const effRuleSteps: MiniStep[] = isEditingAlt ? (editingAlt!.rules || []) : ruleSteps;
  const effActionAllowsRules = isEditingAlt
    ? (!!findActionEntry(effectAction)?.allowsRules || hasRuleTranslator(effectAction))
    : actionAllowsRules;
  function setEffRuleSteps(next: MiniStep[]) { if (isEditingAlt) updateEffect({ rules: next }); else setRuleSteps(next); }
  // アクション変更（ルールクリア判定は効果1=block自身のときのみ。代替アクションにルールは無い）
  function changeEffectAction(newAction: string) {
    if (isEditingAlt) { updateEffect({ action: newAction }); return; }
    changeAction(newAction);
  }

  // === 位置（上/下/上か下）・裏表（裏向き/表向き）: 対象欄の右側に一本化して表示するための
  // 共通ロジック。以前は①辞書の「対象指定」(hasPositionVariant)フラグ付きアクション→
  // アクション欄隣の「📍アクションにかかる位置」列、②辞書の「裏表指定」(hasFaceOption)フラグ→
  // アクション欄そばの「裏向きで」チェックボックス、③「〇〇に置く」→置き場所ボタン下の
  // 「上/下/下か上」(deckPosition、別語彙)の3箇所に分散していたが、対象欄の右側の1箇所に統合する。
  const effectCurVariant = getActionVariant(effectAction);
  const { flaggedBases: effectFlaggedBases, autoGroupBases: effectAutoGroupBases } = buildActionDisplay(dict.actions);
  const effectIsFlaggedBaseDirect = effectFlaggedBases.has(effectAction);
  const effectIsVariantOfFlagged = !!(effectCurVariant && (effectFlaggedBases.has(effectCurVariant.base) || effectAutoGroupBases.has(effectCurVariant.base)));
  const effectIsPositionalGeneric = effectIsFlaggedBaseDirect || effectIsVariantOfFlagged;
  const effectIsPlaceActive = PLACE_ACTION_CODES.has(effectAction || '');
  // 「〇〇に置く」: 対象・📥置くカード・取得元カードの条件・値を、アクション欄の紫の枠（置き場所の下）の中に出す
  // （コスト側と同じ「① どこに置くか」「② 何を置くか」。12/12 ユーザー要望）。各欄はもとの場所で組み立て、
  // createPortal で枠の中の受け皿（placeSlots）に描く。受け皿がまだ無いときはもとの場所に出す
  const [placeSlots, setPlaceSlots] = useState<Record<string, HTMLDivElement | null>>({});
  const placeSlotRefs = useMemo(() => {
    const mk = (k: string) => (el: HTMLDivElement | null) => setPlaceSlots((prev) => (prev[k] === el ? prev : { ...prev, [k]: el }));
    return { target: mk('target'), from: mk('from'), src: mk('src'), fromFilter: mk('fromFilter'), value: mk('value') };
  }, []);
  // 〇〇に置く以外でも、「対象」と「取得元（どこから・どのカード）」の両方を使うアクションは同じ紫の枠にまとめる（12/12 ユーザー要望）
  //  two: ① 対象（進化させるデジモン等）／② 取得元のカード（進化先のカード等）  one: 1つの枠（登場させるカード等。対象＝登場させるカードの種類・数）
  const effectGroupMode: 'place' | 'two' | 'one' | null = effectIsPlaceActive ? 'place'
    : TWO_PART_ACTIONS[effectAction || ''] ? 'two' : ONE_PART_ACTIONS[effectAction || ''] ? 'one' : null;
  const _placeSlot = (k: 'target' | 'from' | 'src' | 'fromFilter' | 'value', node: ReactNode): ReactNode => {
    if (!effectGroupMode || !node) return node;
    const el = placeSlots[k];
    return el && el.isConnected ? createPortal(node, el) : node;
  };
  // 🎯対象の見出しを選んだアクションに合わせる（破棄する→「破棄する対象」等。actionTargetLabels.ts）
  const effectTargetLabel = actionTargetLabel(effectAction);
  // 置き場所ごとに位置/裏表の有無が異なる（例: バトルエリアには位置/裏表の概念が無い）。
  // 現在選択中のアクションコード自体がどの置き場所かを一意に表すため、PLACE_ZONE_MAPの
  // hasPosition/hasFaceフラグを直接見る（対象欄側の対象がデジモン/テイマー/セキュリティ/
  // 「このカード」いずれでも、アクションコードから正しく判定できる。以前は対象欄のL2から
  // 判定していたため、対象＝「このカード」(target:'self_card'。l2=''になる)のケースで
  // 判定漏れが起きていた）
  const effectActivePlaceZone = PLACE_ZONE_MAP.find((z) => z.action === effectAction);
  const effectPlaceZoneHasPositionFace = !!effectActivePlaceZone?.hasPosition || !!effectActivePlaceZone?.hasFace;
  const effectHasFaceOptionFlag = (() => {
    const exact = dict.actions.find((a) => a.code === effectAction);
    if (exact?.hasFaceOption) return true;
    const base = effectCurVariant ? dict.actions.find((a) => a.code === effectCurVariant!.base) : undefined;
    return !!base?.hasFaceOption;
  })();
  // 破棄する（isDiscardActive）は📥場所パネル側で位置・裏表を独自に扱うため対象外のまま
  const effectDiscardZoneBases = new Set(DISCARD_ZONE_MAP.map((z) => getActionVariant(z.action)?.base || z.action));
  const effectActionBaseForDiscard = getActionVariant(effectAction || '')?.base || (effectAction || '');
  const effectIsDiscardActive = effectDiscardZoneBases.has(effectActionBaseForDiscard) || effectAction === 'discard';
  const showEffectPosition = !effectIsDiscardActive && ((effectIsPlaceActive && effectPlaceZoneHasPositionFace) || effectIsPositionalGeneric);
  const showEffectFace = !effectIsDiscardActive && ((effectIsPlaceActive && effectPlaceZoneHasPositionFace) || effectHasFaceOptionFlag);
  // デッキに戻す（hasDeckPosition）は、対象に関わらず常にアクション欄側で独自の位置/裏表
  // （block.deckPosition/options）を持つため、対象＝セキュリティのときの位置/裏表パネルと
  // 二重表示にならないよう、そちらではこのフラグ付きアクションを除外する
  // 「破棄する」は辞書上は上下指定ありだが、アクション欄側の上/下は出さず（対象欄側と重複するため）、
  // 対象＝セキュリティのときは対象欄側で位置を出す。そのため「アクション欄が位置を持つ」扱いから除く
  const effectHasDeckPositionFlag = effectAction !== 'discard' && !!dict.actions.find((a) => a.code === effectAction)?.hasDeckPosition;
  // 「上か下」(both→JSON position:'select') は発揮するときに上下どちらに置くかを選ぶ
  // （EX12-018 シリウスモン/EX12-077「進化元の上か下に置ける」）。ラベルで意味を明示する
  const effectPositionOptions: { code: string; label: string }[] = effectIsPlaceActive
    ? [{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '上か下（発揮時に選ぶ）' }]
    : effectIsFlaggedBaseDirect || (effectCurVariant && effectFlaggedBases.has(effectCurVariant.base))
    ? POSITION_VARIANTS.map((v) => ({ code: v.suffix.slice(1), label: v.label }))
    : effectCurVariant && effectAutoGroupBases.has(effectCurVariant.base)
    ? POSITION_VARIANTS.filter((v) => dict.actions.some((a) => a.code === effectCurVariant!.base + v.suffix)).map((v) => ({ code: v.suffix.slice(1), label: v.label }))
    : [];
  const effectCurrentPosition: string = effectIsPlaceActive
    ? (() => {
        const dp = isEditingAlt ? editingAlt!.deckPosition : block.deckPosition;
        return dp === 'top' ? 'top' : dp === 'bottom' ? 'bottom' : dp === 'both' ? 'both' : '';
      })()
    : (effectCurVariant ? effectCurVariant.suffix.slice(1) : '');
  function setEffectPosition(pos: string) {
    if (effectIsPlaceActive) {
      const dp = pos === 'top' ? 'top' : pos === 'bottom' ? 'bottom' : pos === 'both' ? 'both' : undefined;
      updateEffect({ deckPosition: dp });
      return;
    }
    if (!pos) return;
    const base = effectIsFlaggedBaseDirect ? effectAction : (effectCurVariant ? effectCurVariant.base : '');
    if (!base) return;
    changeEffectAction(base + '_' + pos);
  }
  // 裏向き=options:['face_down']、表向き=options:['face_up']（明示）。どちらも無い既存レシピは
  // 表向き扱いで表示する。エンジンは「セキュリティに置く」で face_up がある（またはテキストに
  // 「表向きで置」がある）ときだけ表向きで置くため、表向きを選んだら face_up を明示的に保存する
  const effectFaceValue: 'face_down' | 'face_up' = effectOptions.includes('face_down') ? 'face_down' : 'face_up';
  function setEffectFace(v: 'face_down' | 'face_up') {
    const rest = effectOptions.filter((o) => o !== 'face_down' && o !== 'face_up');
    updateEffect({ options: [...rest, v] });
  }
  // 対象欄で新しい対象(base)を選んだとき、現在「〇〇に置く」系アクション(PLACE_ACTION_CODES)を
  // 選択中であれば、新対象のゾーン（テイマー/デジモン/セキュリティ/バトルエリア）に対応する
  // アクションコードへ自動的に切り替える。「置き場所」専用ボタンを廃止し、対象欄の選択だけで
  // 置き場所も決まるようにするため（例: 対象を「自分の→セキュリティ」に変えたら
  // action が自動で place_on_security_top になる）
  function remapPlaceActionForTarget(newTargetBase: string): string | undefined {
    if (!effectIsPlaceActive || !newTargetBase) return undefined;
    // バトルエリア（このカード自身を置く）は「このカード」のまま。それ以外の対象を選んだら切り替える
    if (effectAction === 'place_in_battle_area' && newTargetBase === 'self_card') return undefined;
    // セキュリティ/デッキ/バトルエリアに置くときの対象は「置くカード」なので、対象を選んでも置き先は変えない
    // （置き先は📍置き場所ボタンで選ぶ）。進化元/テイマー/このカードの下の間だけ、対象（置き先）に合わせて切り替える
    if (!UNDER_PLACE_ACTIONS.has(effectAction || '')) return undefined;
    const l1l2 = TARGET_SEL_CODE_TO_L1L2[newTargetBase] || { l1: '', l2: '' };
    // 「そのデジモン」の下に置く: このカードの下（place_under_self）のままだと置き先を見ないので、進化元（place_under_digimon）にする（LM-026）
    if (l1l2.l1 === 'same_target') return effectAction === 'place_under_self' ? 'place_under_digimon' : undefined;
    const zone = PLACE_ZONE_MAP.find((z) => {
      const zl = TARGET_SEL_CODE_TO_L1L2[z.target || ''] || { l1: '', l2: '' };
      return zl.l2 ? zl.l2 === l1l2.l2 : (zl.l1 === 'self' && l1l2.l1 === 'self');
    });
    return zone && UNDER_PLACE_ACTIONS.has(zone.action) && zone.action !== effectAction ? zone.action : undefined;
  }

  const summarizeAction = (act?: string, val?: number | string) => {
    if (!act) return '(未設定)';
    const label = dict.actions.find((d) => d.code === act)?.label || act;
    const valPart = (val !== undefined && val !== '') ? ` ${val}` : '';
    return `${label}${valPart}`;
  };
  // 対象コード（例: "own_tamer:1"）→「自分のテイマー 1体」のような表記に復元
  const describeTarget = (targetStr?: string) => {
    if (!targetStr) return '';
    const base = targetStr.split(':')[0];
    const suffix = targetStr.substring(base.length);
    const l1l2 = TARGET_SEL_CODE_TO_L1L2[base];
    let label = base;
    if (l1l2) {
      const l1Label = TARGET_SEL_L1.find((o) => o.code === l1l2.l1)?.label || '';
      const l2Label = !l1l2.l2 ? '' : l1l2.l2.split('+').map((z) =>
        [...(TARGET_SEL_L2_FROM_ZONES[l1l2.l1] || []), ...(TARGET_SEL_L2[l1l2.l1] || [])].find((o) => o.code === z)?.label || '').filter(Boolean).join('/');
      label = [l1Label, l2Label].filter(Boolean).join('の');
    }
    const { mode: countMode, num: countNum, ref: countRef } = parseTargetCountSuffix(suffix);
    const countLabel = countMode === 'all' ? '全て'
      : countMode === 'exact' ? `${countNum}体`
      : countMode === 'up_to' ? `${countNum}体まで`
      : countMode === 'until' ? (countRef ? `（${untilRefLabel(countRef)}の数と同じになるまで）` : `${countNum}体になるまで`)
      : '';
    return [label, countLabel].filter(Boolean).join(' ');
  };
  // 条件配列 → ボタン表記をそのまま連結した文字列に復元（例:「テイマーの色:黄」）
  const describeConditions = (conds?: ConditionPair[]) => {
    if (!conds || conds.length === 0) return '';
    return conds.map((c) => {
      if (!c.base) return '';
      const def = COMMON_CONDS.find((cc) => cc.code === c.base);
      const label = def?.label || dict.conditions.find((d) => d.code === c.base)?.label || c.base;
      const valuePart = (c.value && !NO_VALUE_CONDS.has(c.base)) ? String(c.value) : '';
      const sl = c.subject ? COND_SUBJECT_CODE_TO_L1L2[c.subject] : undefined;
      const subjLabel = sl
        ? [
            COND_SUBJECT_L1.find((o) => o.code === sl.l1)?.label || '',
            sl.l2 ? (COND_SUBJECT_L2[sl.l1] || []).find((o) => o.code === sl.l2)?.label || '' : '',
          ].filter(Boolean).join('の')
        : '';
      return [subjLabel, label, valuePart].filter(Boolean).join(' ');
    }).filter(Boolean).join('・');
  };
  const describeEffect = (act?: string, val?: number | string, tgt?: string, conds?: ConditionPair[]) => {
    return [summarizeAction(act, val), describeTarget(tgt), describeConditions(conds)].filter(Boolean).join('　');
  };
  const altBtnStyle = (active: boolean) => ({
    padding: '4px 10px', borderRadius: 5,
    border: active ? '2px solid #9333ea' : '1px solid #bbb',
    background: active ? '#9333ea' : '#f5f5f5',
    color: active ? '#fff' : '#333',
    fontWeight: active ? 'bold' : 'normal',
    cursor: 'pointer', fontSize: 12,
  });

  // 「独自の効果を付与」の中身（カードの効果と同じ編集画面で組む効果ブロック）。効果1・効果2以降とも updateEffect 経由
  const grantedBlocksNow: EffectBlock[] = (isEditingAlt ? editingAlt!.grantedBlocks : block.grantedBlocks) || [];
  const newGrantedBlock = (): EffectBlock => ({ section: 'main', trigger: 'on_attack', triggers: ['on_attack'], triggerSubject: 'self', conditions: [] });
  // 付与効果操作（grantedStep）。効果1・効果2以降とも同じ場所（updateEffect経由）を使い回す
  const grantedStep: GrantedStep = (isEditingAlt ? editingAlt!.grantedStep : block.grantedStep) || { trigger: '', action: '', conditions: [], options: [] };
  function updateGrantedStep(patch: Partial<GrantedStep>) {
    updateEffect({ grantedStep: { ...grantedStep, ...patch } });
  }
  // キーワード付与（KeywordEntriesEditor）操作。効果2以降編集中は、そのAltActionが持つ
  // キーワード関連フィールドだけを抜き出した仮想blockを渡し、書き込みはupdateEffect経由で
  // AltAction側へ反映する（KeywordEntriesEditor自体はblock専用のシンプルな実装のまま）
  const KEYWORD_FIELD_KEYS = ['keyword', 'keywordEntries', 'value', 'keywordParamConditions', 'keywordParamConditionsOp', 'keywordCount', 'keywordDesignatedGroups', 'keywordCommonConditions', 'keywordCommonConditionsOp'] as const;
  const keywordEditBlock: EffectBlock = isEditingAlt
    ? { ...block, ...Object.fromEntries(KEYWORD_FIELD_KEYS.map((k) => [k, (editingAlt as any)![k]])) }
    : block;
  const onKeywordEditChange = (nb: EffectBlock) => {
    if (isEditingAlt) {
      updateEffect(Object.fromEntries(KEYWORD_FIELD_KEYS.map((k) => [k, (nb as any)[k]])));
    } else {
      onChange(nb);
    }
  };

  // コスト操作（効果1・代替アクションとも同じ場所を使い回す）
  const costs = isEditingAlt ? (editingAlt!.costs || []) : (block.costs || []);
  function updateCost(i: number, c: CostStep) {
    const next = costs.slice();
    next[i] = c;
    updateEffect({ costs: next });
  }
  function addCost() {
    updateEffect({ costs: [...costs, { action: '', value: '', target: '' }] });
  }
  function removeCost(i: number) {
    updateEffect({ costs: costs.filter((_, idx) => idx !== i) });
  }

  // === 折りたたみ state ===
  // 「条件を設定する（トリガー条件）」は、専用ボタンで入れる条件（発動ターン・レスト/アクティブ・アタック対象・裏/表）
  // しか無いときは閉じたまま（以前は発動ターン「自分」等だけでも✅が入っていた）
  const [triggerCondsOpen, setTriggerCondsOpen] = useState<boolean>(
    (block.triggerConditions || []).some((c) => c.base && !TRIGGER_DEDICATED_CONDS.has(c.base))
    || (Array.isArray(block.triggerConditionsChain) && block.triggerConditionsChain.length > 0));
  // 発動ターンをトリガーごとに個別設定するモード（既にtriggerTimingByCodeが
  // 入っているデータを開いた場合は最初から展開しておく）
  const [perTriggerTimingOpen, setPerTriggerTimingOpen] = useState<boolean>(
    Object.keys(block.triggerTimingByCode || {}).length > 0
  );
  // 発動主体をトリガーごとに個別設定するモード（既にtriggerSubjectByCodeが
  // 入っているデータを開いた場合は最初から展開しておく）
  const [perTriggerSubjectOpen, setPerTriggerSubjectOpen] = useState<boolean>(
    Object.keys(block.triggerSubjectByCode || {}).length > 0
  );
  // 原因（バトルで/効果で）をトリガーごとに個別設定するモード
  const [perTriggerCauseOpen, setPerTriggerCauseOpen] = useState<boolean>(
    Object.keys(block.triggerCauseByCode || {}).length > 0
  );
  const [otherTriggerOpen, setOtherTriggerOpen] = useState<boolean>(false);
  const [otherActionOpen, setOtherActionOpen] = useState<boolean>(false);
  // ～ごとにの「状態（条件）」その他プルダウン開閉状態
  const [perStateOtherOpen, setPerStateOtherOpen] = useState<boolean>(false);
  // ゲート条件（効果2以降専用）その他プルダウン開閉状態
  const [gateOtherOpen, setGateOtherOpen] = useState<boolean>(false);
  const [pccOtherOpen, setPccOtherOpen] = useState<boolean>(false);
  // 「対象の条件」をアクションの対象/対象数の2箇所に分けて描画するため、
  // その他チェックボックスの開閉状態をここで共有する
  const [targetFilterOtherOpen, setTargetFilterOtherOpen] = useState<boolean>(false);
  // ⏳ 期間（クイックボタン）: ✅を入れるとボタンが現れる。データがあれば初期表示ONにする
  const [showDurationPanel, setShowDurationPanel] = useState<boolean>(!!block.duration);

  // ✖ ～ごとに（倍率設定）: 値 × floor(count / N) でスケーリング。
  // 通常は⚙追加オプション内に表示するが、コスト軽減トリガーでは💰バナー内（発動条件の隣）
  // に直接埋め込むため、関数として切り出して2箇所から呼べるようにしている
  function renderPerCountEditor(forEffect: boolean = false) {
    // forEffect=true のとき、効果1(block)ではなく「編集中」の効果（effect*/updateEffect）に対して
    // 読み書きする。効果2以降(AltAction)もperRefStateCondを持てる（状態(条件)UIは効果1/2以降共通）
    const curPerRef = forEffect ? (effectPerRef || '') : (block.perRef || '');
    const curPerCount = forEffect ? effectPerCount : block.perCount;
    const curPerCountMode = forEffect ? effectPerCountMode : block.perCountMode;
    const curValueStep = forEffect ? effectValueStep : block.valueStep;
    const curValueStepCap = forEffect ? effectValueStepCap : block.valueStepCap;
    const curRefCount = forEffect ? effectRefCount : block.refCount;
    const curPerRefZones = (forEffect ? effectPerRefZones : block.perRefZones) || [];
    const curPerRefFilter = forEffect ? effectPerRefFilter : (block.perRefFilter || []);
    const curPerRefFilterChain = forEffect ? effectPerRefFilterChain : block.perRefFilterChain;
    const curPerRefStateCond = forEffect ? effectPerRefStateCond : block.perRefStateCond;
    const setFields = (patch: Record<string, any>) => {
      if (forEffect) updateEffect(patch);
      else onChange({ ...block, ...patch });
    };
    // 旧形式 (own_rest_digimon 等) を subject + 状態cond に分解（読み込み時の互換）
    const decomposeRef = (ref: string): { subject: string; legacyState: string } => {
      switch (ref) {
        case 'own_rest_digimon':   return { subject: 'own_digimon', legacyState: 'cond_self_rest' };
        case 'own_active_digimon': return { subject: 'own_digimon', legacyState: 'cond_self_active' };
        case 'opp_rest_digimon':   return { subject: 'opp_digimon', legacyState: 'cond_self_rest' };
        case 'opp_active_digimon': return { subject: 'opp_digimon', legacyState: 'cond_self_active' };
        default: return { subject: ref || '', legacyState: '' };
      }
    };
    const { subject: legacySubject, legacyState } = decomposeRef(curPerRef);
    const refSubject = legacySubject;
    // 〔このカード〕＋〔自分/相手〕（self_and_〇〇）: 自分/相手側の部分（perBaseRef）だけを他のボタンで扱う
    const perSelfAnd = refSubject.startsWith(PERREF_SELF_AND);
    const perBaseRef = perSelfAnd ? refSubject.slice(PERREF_SELF_AND.length) : refSubject;
    const perFullRef = refSubject;
    // 状態(条件)UIは、デジモン/テイマー系の対象（自分/相手/両方）のときだけ表示
    const isDigimonSubject = PERREF_STATE_ELIGIBLE_SUBJECTS.has(perBaseRef);
    const isEnabled = !!(curPerCount && curPerRef);
    // 現在の状態 cond（perRefStateCond > legacyState の優先順）
    const currentStateCond: ConditionPair = curPerRefStateCond
      || (legacyState ? { base: legacyState, value: '' } : { base: '', value: '' });

    // 状態 pulldown 候補: dict.conditions のうちカード単体に適用できるものをフィルタ
    // 除外: cond_during_*_turn / cond_memory_* / cond_own_security_* / cond_opp_no_attack_* / cond_exists* 等
    const stateCondOptions: SelectOption[] = [
      { value: '', label: '状態問わず' },
      ...dict.conditions
        .filter((c) => {
          const code = c.code || '';
          if (/^cond_during_/.test(code)) return false;
          if (/^cond_memory_/.test(code)) return false;
          if (/^cond_own_security_/.test(code)) return false;
          if (/^cond_opp_no_attack/.test(code)) return false;
          if (code === 'cond_exists' || code === 'cond_opp_exists' || code === 'cond_own_exists' || code === 'cond_exists_count_ge') return false;
          if (code === 'cond_evolved_this_turn' || code === 'cond_rest_count_ge' || code === 'cond_battle_win') return false;
          return true;
        })
        .map((c) => ({ value: c.code, label: c.label || c.code })),
    ];

    function setSubject(newSubject: string) {
      // 2フィールド同時更新: setFieldsを2回呼ぶと古い参照で2回目が1回目を上書きするため
      // まとめて1回で反映する
      const isDigimonRef = PERREF_STATE_ELIGIBLE_SUBJECTS.has(newSubject);
      setFields({
        perRef: newSubject,
        // 非デジモン系: 状態をクリア（card-state は意味薄）
        perRefStateCond: isDigimonRef ? curPerRefStateCond : undefined,
        // 「どこのカードを数えるか」は直前の効果のときだけ
        ...(newSubject.startsWith('last_action') ? {} : { perRefZones: undefined }),
      });
    }
    const setPerSubjectRaw = (code: string) => setSubject(code);
    function setStateBase(newBase: string) {
      // 同じく 2フィールド (perRefStateCond + perRef のlegacy正規化) を1回でまとめて更新
      const newStateCond = newBase
        ? { base: newBase, value: currentStateCond.value || '' }
        : undefined;
      let nextPerRef = curPerRef;
      if (curPerRef === 'own_rest_digimon' || curPerRef === 'own_active_digimon') {
        nextPerRef = 'own_digimon';
      } else if (curPerRef === 'opp_rest_digimon' || curPerRef === 'opp_active_digimon') {
        nextPerRef = 'opp_digimon';
      }
      setFields({ perRefStateCond: newStateCond, perRef: nextPerRef });
    }
    function setStateValue(newValue: string) {
      if (!currentStateCond.base) return;
      setFields({ perRefStateCond: { base: currentStateCond.base, value: newValue } });
    }

    return (
      <div className="field" style={{ gridColumn: '1 / span 2' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={isEnabled}
            onChange={(e) => {
              // 2フィールドを同時更新する必要があるため、update を2回呼ばず setFields でまとめる
              if (e.target.checked) {
                setFields({ perCount: curPerCount || 1, perRef: curPerRef || 'opp_digimon' });
              } else {
                setFields({ perCount: undefined, perRef: '', perCountMode: undefined, valueStep: undefined, valueStepCap: undefined, refCount: undefined, perRefZones: undefined });
              }
            }}
          />
          <b>✖ ～ごとに（倍率設定）</b>
          <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666' }}>
            （指定対象を数えて 値 × その数 を掛ける、または N 回発動）
          </span>
        </label>
        {isEnabled && (
          <div style={{ marginTop: 6, padding: 8, background: '#f3f6fc', borderRadius: 4, border: '1px solid #c5d4ea' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <input
                  type="number"
                  min={1}
                  step={PERREF_DP_CODES.has(refSubject) ? 1000 : 1}
                  value={curPerCount || 1}
                  onChange={(e) => setFields({ perCount: Math.max(1, parseInt(e.target.value, 10) || 1) })}
                  style={{ width: PERREF_DP_CODES.has(refSubject) ? 80 : 50, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                />
                <span style={{ fontSize: 11, color: '#555' }}>{PERREF_MEMORY_CODES.has(refSubject) || PERREF_DP_CODES.has(refSubject) ? 'ごと、' : curRefCount === 'colors' ? '色ごと、' : '枚ごと、'}</span>
              </div>
              {/* 対象（2段ボタン方式: このカード/自分/相手/両方/直前の効果 → 進化元/デジモン/
                  テイマー/手札/トラッシュ/セキュリティ/バトルエリア）。「直前の効果」はL1単独で
                  完結する特殊枠（L2無し。security_trash_top/bottom/select・deck_trash_top・
                  destroyのみ実際にbs._lastActionCountを記録するため、他のアクションでは0のまま） */}
              <div>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>対象</div>
                {(() => {
                  // 以下の自分/相手/デジモン/テイマー等のボタンは自分/相手側の部分だけを読み書きする（このカードONなら self_and_ を付けて保存）
                  // eslint-disable-next-line @typescript-eslint/no-shadow
                  const refSubject = perBaseRef;
                  // eslint-disable-next-line @typescript-eslint/no-shadow
                  const setSubject = (code: string) => {
                    if (!perSelfAnd) { setPerSubjectRaw(code); return; }
                    setPerSubjectRaw(code && perRefToL1(code) !== 'self' && perRefToL1(code) !== 'last_action' ? PERREF_SELF_AND + code : 'self_card');
                  };
                  const curL1 = perRefToL1(refSubject);
                  const l2Options = PERREF_L2[curL1] || [];
                  // 〔このカード〕: 自分/相手と一緒に押せる（両方＝self_and_〇〇）
                  const selfOn = curL1 === 'self' || perSelfAnd;
                  const toggleSelf = () => {
                    if (perSelfAnd) { setPerSubjectRaw(perBaseRef); return; }
                    if (curL1 === 'self') return; // このカードだけのときは外さない（全部外すと「〜ごとに」自体が消えるため）
                    const side = curL1 === 'own' || curL1 === 'opp' || curL1 === 'both';
                    // 「他の」はこのデジモン以外なので、このカードと一緒には数えない（デジモンに戻す）
                    const base = /_other_digimon$/.test(perFullRef) ? curL1 + '_digimon' : perFullRef;
                    setPerSubjectRaw(side ? PERREF_SELF_AND + base : 'self_card');
                  };
                  const handleL1 = (l1: string) => {
                    // eslint-disable-next-line @typescript-eslint/no-shadow
                    const setSubject = setPerSubjectRaw;
                    if (!l1) { setSubject(''); return; }
                    // 色の種類を数えるときは枚数(last_action_count)では数えられないため「処理したカード」を既定にする
                    if (l1 === 'last_action') { setSubject(refSubject === 'last_action_cards' || curRefCount === 'colors' ? 'last_action_cards' : 'last_action_count'); return; }
                    const opts = PERREF_L2[l1] || [];
                    if (opts.length === 0) return;
                    const keepCurrent = opts.some((o) => o.code === refSubject);
                    setSubject(keepCurrent ? refSubject : opts[0].code);
                  };
                  // デジモン/テイマーは「デジモン/テイマー」表現があるため複数選択可
                  // （両方ONにすると own_digimon_tamer / opp_digimon_tamer / both_digimon_tamer へ切り替わる）
                  const digimonCode = curL1 === 'own' ? 'own_digimon' : curL1 === 'opp' ? 'opp_digimon' : curL1 === 'both' ? 'both_digimon' : '';
                  const tamerCode = curL1 === 'own' ? 'own_tamer' : curL1 === 'opp' ? 'opp_tamer' : curL1 === 'both' ? 'both_tamer' : '';
                  const comboCode = curL1 === 'own' ? 'own_digimon_tamer' : curL1 === 'opp' ? 'opp_digimon_tamer' : curL1 === 'both' ? 'both_digimon_tamer' : '';
                  const hasDigiTamer = curL1 === 'own' || curL1 === 'opp' || curL1 === 'both';
                  const evoCode = PERREF_EVO_SOURCE_CODES[curL1] || '';
                  const otherCode = PERREF_OTHER_DIGIMON_CODES[curL1] || '';
                  const digimonChecked = refSubject === digimonCode || refSubject === comboCode || (!!evoCode && refSubject === evoCode) || (!!otherCode && refSubject === otherCode);
                  const tamerChecked = refSubject === tamerCode || refSubject === comboCode;
                  const applyDigiTamer = (nextDigimon: boolean, nextTamer: boolean) => {
                    if (nextDigimon && nextTamer) setSubject(comboCode);
                    else if (nextDigimon) setSubject(digimonCode);
                    else if (nextTamer) setSubject(tamerCode);
                    else setSubject('');
                  };
                  const exclusiveL2Options = l2Options.filter((o) => o.code !== digimonCode && o.code !== tamerCode && o.code !== comboCode && o.code !== evoCode && o.code !== otherCode);
                  const toggleBtnStyle = (active: boolean) => ({
                    padding: '3px 9px', borderRadius: 5,
                    border: active ? '2px solid #1a4f8a' : '1px solid #bbb',
                    background: active ? '#1a4f8a' : '#f5f5f5',
                    color: active ? '#fff' : '#333',
                    fontWeight: active ? 'bold' : 'normal',
                    cursor: 'pointer', fontSize: 11,
                  });
                  // 自分/相手/他の は複数押せる（自分+相手＝両方、他の＝このデジモン以外のデジモン。他のは自分を押しているときだけ出す）
                  const sideOwn = curL1 === 'own' || curL1 === 'both';
                  const sideOpp = curL1 === 'opp' || curL1 === 'both';
                  const sideOther = !!otherCode && refSubject === otherCode;
                  const toggleSide = (code: string, on: boolean) => {
                    const own = code === 'own' ? on : sideOwn;
                    const opp = code === 'opp' ? on : sideOpp;
                    const other = own && !selfOn && (code === 'other' ? on : sideOther);
                    if (!own && !opp) { setSubject(''); return; }
                    // このカードだけを押している状態から自分/相手を足す
                    if (curL1 === 'self') { const l1 = own && opp ? 'both' : own ? 'own' : 'opp'; setPerSubjectRaw(PERREF_SELF_AND + PERREF_L2[l1][0].code); return; }
                    const l1 = own && opp ? 'both' : own ? 'own' : 'opp';
                    if (other) { setSubject(PERREF_OTHER_DIGIMON_CODES[l1]); return; }
                    // 数えるもの（デジモン/テイマー/手札など）は引き継ぐ。行き先に無ければその先頭（デジモン）
                    const kind = /_other_digimon$/.test(refSubject) ? 'digimon' : refSubject.replace(/^(own|opp|both)_/, '');
                    const next = l1 + '_' + kind;
                    setSubject(PERREF_L2_CODES.has(next) ? next : PERREF_L2[l1][0].code);
                  };
                  return (
                    <>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <button type="button" onClick={toggleSelf} style={toggleBtnStyle(selfOn)}
                          title="自分/相手と一緒に押すと、このカードも合わせて数える（「このデジモンとテイマーの〜ごとに」）">このカード</button>
                        {PERREF_SIDE_TOGGLES.filter((o) => o.code !== 'other' || (sideOwn && !selfOn)).map((o) => {
                          const on = o.code === 'own' ? sideOwn : o.code === 'opp' ? sideOpp : sideOther;
                          return (
                            <button key={o.code} type="button" onClick={() => toggleSide(o.code, !on)} style={toggleBtnStyle(on)}
                              title={o.code === 'other' ? 'このデジモン自身は数えない（「他のデジモン1体ごとに」）' : undefined}>{o.label}</button>
                          );
                        })}
                        <ButtonGroup options={PERREF_L1.filter((o) => o.code === 'last_action')} value={curL1} onChange={handleL1} accentColor="#1a4f8a" />
                      </div>
                      {hasDigiTamer && (
                        <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <button type="button" onClick={() => applyDigiTamer(!digimonChecked, tamerChecked)} style={toggleBtnStyle(digimonChecked)}>デジモン</button>
                          <button type="button" onClick={() => applyDigiTamer(digimonChecked, !tamerChecked)} style={toggleBtnStyle(tamerChecked)}>テイマー</button>
                          {exclusiveL2Options.length > 0 && (
                            <ButtonGroup options={exclusiveL2Options} value={!digimonChecked && !tamerChecked ? refSubject : ''} onChange={setSubject} accentColor="#1a4f8a" />
                          )}
                        </div>
                      )}
                      {/* デジモンだけを選んでいるとき: 本体（デジモンの数）か進化元（デジモンの進化元の枚数）か */}
                      {hasDigiTamer && evoCode && (refSubject === digimonCode || refSubject === evoCode || (!!otherCode && refSubject === otherCode)) && (
                        <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <ButtonGroup
                            options={[{ code: digimonCode, label: '本体' }, { code: evoCode, label: '進化元' }]}
                            value={refSubject === otherCode ? digimonCode : refSubject}
                            onChange={setSubject}
                            accentColor="#1a4f8a"
                          />
                        </div>
                      )}
                      {/^both_(hand|trash|security|battle_area)$/.test(refSubject) && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>⚠ エンジン未実装（自分と相手の合計を数える）</div>
                      )}
                      {otherCode && refSubject === otherCode && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>⚠ エンジン未実装（このデジモン以外を数える）</div>
                      )}
                      {/* このカード: 本体／進化元。何を数えるか分かるよう常に表示する */}
                      {!hasDigiTamer && (l2Options.length > 1 || curL1 === 'self') && (
                        <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <ButtonGroup options={l2Options} value={refSubject} onChange={setSubject} accentColor="#1a4f8a" />
                        </div>
                      )}
                      {/* 直前の効果: どこにあったカードだけを数えるか（「この効果で破棄したセキュリティ1枚ごとに」EX14-062・P-074） */}
                      {curL1 === 'last_action' && (
                        <div style={{ marginTop: 6 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>どこのカードを数えるか（選ばなければ全部・複数可）</div>
                          <MultiButtonGroup options={PERREF_LAST_ZONES} values={curPerRefZones}
                            onToggle={(code, on) => {
                              const next = PERREF_LAST_ZONES.map((z) => z.code).filter((z) => (z === code ? on : curPerRefZones.includes(z)));
                              setFields({ perRefZones: next.length > 0 ? next : undefined });
                            }} accentColor="#1a4f8a" />
                          {curPerRefZones.length > 0 && (
                            <div style={{ marginTop: 4, fontSize: 10, color: curPerRefZones.some((z) => PERREF_LAST_ZONES_TODO.has(z)) ? '#c62828' : '#666' }}>
                              直前の効果で処理したカードのうち、{PERREF_LAST_ZONES.filter((z) => curPerRefZones.includes(z.code)).map((z) => z.label).join('・')}にあったものだけを数えます。{curPerRefZones.some((z) => PERREF_LAST_ZONES_TODO.has(z)) ? '⚠ トラッシュ・進化元・テイマーの下はエンジン未対応です（保存はできますが、今の対戦では0枚になります）' : ''}
                            </div>
                          )}
                        </div>
                      )}
                      {perSelfAnd && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>
                          このカード（本体）と、自分/相手側で選んだものを合わせて数えます（例: 数え方「色の種類の数」で「このデジモンとテイマーの色1色ごとに」）。⚠ エンジン未実装
                        </div>
                      )}
                      {refSubject === 'self_dp' && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>
                          このデジモンのDPを左の数で割った数（切り捨て）を数えます（「このデジモンのDP8000ごとに」→ 8000）
                        </div>
                      )}
                      {refSubject === 'self_card' && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>
                          このデジモン自身を数えます（数え方「色の種類の数」で「このデジモンの色1色ごとに」）
                        </div>
                      )}
                      {PERREF_COMBO_CODES.has(refSubject) && (
                        <div style={{ marginTop: 4, fontSize: 10, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '3px 6px' }}>
                          ⚠ 「デジモン+テイマー」（自分/相手の複合対象）はエンジン未実装です（保存はできますが動作しません）
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
              {/* 状態: デジモン系のみ表示。よく使う2状態はボタン、他は辞書からその他選択 */}
              {isDigimonSubject && (
                <div style={{ minWidth: 200 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2, display: 'flex', alignItems: 'center', gap: 4 }}>
                    状態（条件）
                    {currentStateCond.base && (
                      isConditionImplemented(currentStateCond.base)
                        ? <span style={{ color: '#2e7d32', fontSize: 9 }}>✅</span>
                        : <span style={{ color: '#e65100', fontSize: 9 }} title="エンジン未実装">⚠</span>
                    )}
                  </div>
                  <ButtonGroup
                    options={[
                      { code: '', label: '状態問わず' },
                      { code: 'cond_self_rest', label: 'レスト状態' },
                      { code: 'cond_self_active', label: 'アクティブ状態' },
                    ]}
                    value={['cond_self_rest', 'cond_self_active'].includes(currentStateCond.base) ? currentStateCond.base : ''}
                    onChange={setStateBase}
                    accentColor="#1a4f8a"
                  />
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 10, marginTop: 4, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={perStateOtherOpen || (!!currentStateCond.base && !['cond_self_rest', 'cond_self_active'].includes(currentStateCond.base))}
                      onChange={(e) => {
                        setPerStateOtherOpen(e.target.checked);
                        // ✅を入れたら上のボタン(レスト/アクティブ)は未選択状態にする
                        if (e.target.checked && ['cond_self_rest', 'cond_self_active'].includes(currentStateCond.base)) {
                          setStateBase('');
                        }
                      }}
                    />
                    その他の状態（辞書の条件を流用）
                  </label>
                  {(perStateOtherOpen || (!!currentStateCond.base && !['cond_self_rest', 'cond_self_active'].includes(currentStateCond.base))) && (
                    <div style={{ marginTop: 2 }}>
                      <SearchSelect
                        value={currentStateCond.base}
                        onChange={setStateBase}
                        options={stateCondOptions}
                        allowFreeText
                      />
                      <InlineDictAdd kind="conditions" dict={dict} onRegistered={setStateBase} />
                    </div>
                  )}
                  {/* 値が必要な条件（cond_lv_le など）の値入力 */}
                  {currentStateCond.base && (
                    <input
                      type="text"
                      value={currentStateCond.value || ''}
                      onChange={(e) => setStateValue(e.target.value)}
                      placeholder="値（必要な場合・例: 5）"
                      style={{ marginTop: 4, padding: '3px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: '100%', boxSizing: 'border-box' }}
                    />
                  )}
                </div>
              )}
              <span style={{ fontSize: 10, color: '#666', alignSelf: 'flex-end', paddingBottom: 4 }}>
                を数える
              </span>
            </div>
            {/* 数え方: 枚数（既定・既存出力のまま）か、数えたカードの色の種類の数か。
                メモリーはカードではなく数値そのものを数えるため出さない。
                例: EX12-076 スサノオモン「このデジモンの進化元の色1色ごとにDP-3000」(このカード→進化元＋色)、
                EX12-047 アマテラスモン「戻したカードの色1色ごとにDP-5000」(直前の効果→処理したカード＋色) */}
            {!PERREF_MEMORY_CODES.has(refSubject) && !PERREF_DP_CODES.has(refSubject) && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, fontSize: 11, flexWrap: 'wrap' }}>
                <span style={{ color: '#1a4f8a', fontWeight: 'bold', whiteSpace: 'nowrap' }}>数え方:</span>
                <ButtonGroup
                  options={[
                    { code: '', label: '枚数' },
                    { code: 'colors', label: '色の種類の数' },
                  ]}
                  value={curRefCount === 'colors' ? 'colors' : ''}
                  onChange={(v) => {
                    const next = v === 'colors' ? 'colors' as const : undefined;
                    // 「直前の効果で処理した枚数」は数値しか持たず色を数えられないため、
                    // 色を選んだら「処理したカード」へ自動で切り替える
                    if (next === 'colors' && refSubject === 'last_action_count') setFields({ refCount: next, perRef: 'last_action_cards' });
                    else setFields({ refCount: next });
                  }}
                  accentColor="#1a4f8a"
                />
                {curRefCount === 'colors' && (
                  <span style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未実装（保存はできますが動作しません）。同じ色は1色として数えます</span>
                )}
              </div>
            )}
            {refSubject === 'last_action_cards' && (
              <div style={{ marginTop: 4, fontSize: 10, color: '#c62828' }}>
                ⚠ 「直前の効果で処理したカード」はエンジン未実装です（保存はできますが動作しません）
              </div>
            )}
            {/* 発動モード: 値×N か N回発動か */}
            <div style={{ display: 'flex', gap: 16, alignItems: 'center', marginTop: 8, padding: '6px 8px', background: '#eaf0fb', borderRadius: 4, border: '1px solid #b3c8ff', fontSize: 11 }}>
              <span style={{ color: '#1a4f8a', fontWeight: 'bold', whiteSpace: 'nowrap' }}>発動モード:</span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input
                  type="radio"
                  name={`perCountMode_${index}_${forEffect ? 'alt' : 'main'}`}
                  // 「1つごとに数値を増減する」（step）のときに選ばれている扱いにしない（以前は step でも ON 扱いで、
                  // 押しても変更として受け付けられず「値 × N」に戻せなかった。ST25-05）
                  checked={curPerCountMode !== 'repeat' && curPerCountMode !== 'step'}
                  onChange={() => setFields({ perCountMode: undefined })}
                  style={{ margin: 0 }}
                />
                <span>値 × N（合計）</span>
                <span style={{ color: '#888', fontSize: 10 }}>例: DP-4000×2体=-8000</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input
                  type="radio"
                  name={`perCountMode_${index}_${forEffect ? 'alt' : 'main'}`}
                  checked={curPerCountMode === 'repeat'}
                  onChange={() => setFields({ perCountMode: 'repeat' })}
                  style={{ margin: 0 }}
                />
                <span style={{ fontWeight: curPerCountMode === 'repeat' ? 'bold' : 'normal', color: curPerCountMode === 'repeat' ? '#1a4f8a' : 'inherit' }}>N 回発動</span>
                <span style={{ color: '#888', fontSize: 10 }}>例: DP-4000 を2回（対象を毎回選べる）</span>
              </label>
              {/* 'step': 基準値(value)はそのままに、1つごとに数値を増減する。
                  EX12-048 セイテンゴクウモン「DP-8000。進化元のLv.5のカード1枚ごとに、このDPマイナス効果の数値-3000」
                  → value:8000 / per_count_mode:'step' / value_step:-3000 */}
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input
                  type="radio"
                  name={`perCountMode_${index}_${forEffect ? 'alt' : 'main'}`}
                  checked={curPerCountMode === 'step'}
                  onChange={() => setFields({ perCountMode: 'step' })}
                  style={{ margin: 0 }}
                />
                <span style={{ fontWeight: curPerCountMode === 'step' ? 'bold' : 'normal', color: curPerCountMode === 'step' ? '#1a4f8a' : 'inherit' }}>1つごとに数値を増減する</span>
                <span style={{ color: '#888', fontSize: 10 }}>例: DP-8000、1枚ごとに数値-3000</span>
              </label>
            </div>
            {curPerCountMode === 'step' && (
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, padding: '6px 8px', background: '#fff', borderRadius: 4, border: '1px dashed #b3c8ff', fontSize: 11, flexWrap: 'wrap' }}>
                <span style={{ color: '#1a4f8a', fontWeight: 'bold' }}>1つごとの増減:</span>
                <input
                  type="number"
                  step={curValueStepCap === 'count' ? 1 : 1000}
                  value={curValueStep === undefined || curValueStep === null ? '' : String(curValueStep)}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const n = Number(raw);
                    setFields({ valueStep: raw === '' || isNaN(n) ? undefined : n });
                  }}
                  placeholder={curValueStepCap === 'count' ? '例: -1' : '例: -3000'}
                  style={{ width: 90, padding: '3px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                />
                <span style={{ color: '#666', fontSize: 10 }}>
                  {curValueStepCap === 'count'
                    ? '対象の数は元の数のまま（例: 2体）。カードの文言どおりの符号で入力（「対数-1」→ -1）'
                    : '値欄の数値は基準値のまま（例: 8000）。カードの文言どおりの符号で入力（「数値-3000」→ -3000）'}
                </span>
                {/* 何を増減するか: 効果の数値（DP-8000 の 8000 等）か、対象の上限（「DP合計7000まで」「DP4000以下の」の数値）か */}
                <div style={{ flexBasis: '100%', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ color: '#1a4f8a', fontWeight: 'bold' }}>増減するもの:</span>
                  <ButtonGroup
                    options={[
                      { code: '', label: '効果の数値' },
                      { code: 'dp', label: '上限（DP）' },
                      { code: 'cost', label: '上限（コスト）' },
                      { code: 'lv', label: '上限（Lv）' },
                      { code: 'count', label: '対象の数（体数・枚数）' },
                    ]}
                    value={curValueStepCap || ''}
                    onChange={(v) => setFields({ valueStepCap: v === 'dp' || v === 'cost' || v === 'lv' || v === 'count' ? v : undefined })}
                    accentColor="#1a4f8a"
                  />
                  {curValueStepCap === 'count' && (
                    <span style={{ color: '#666', fontSize: 10 }}>
                      対象の数（「2体」「2枚」など）をこの数だけ増減します（例: 2体で -1 なら、1枚で1体・2枚で0体）
                    </span>
                  )}
                  {curValueStepCap && curValueStepCap !== 'count' && (
                    <span style={{ color: '#666', fontSize: 10 }}>
                      対象の条件の「{curValueStepCap === 'dp' ? 'DP' : curValueStepCap === 'cost' ? 'コスト' : 'Lv'}合計N以下」「{curValueStepCap === 'dp' ? 'DP' : curValueStepCap === 'cost' ? 'コスト' : 'Lv'} N以下」の N に足します（例: DP合計7000まで、DP8000ごとに上限+4000 → 4000）
                    </span>
                  )}
                </div>
              </div>
            )}
            {/* フィルタ: カウント時に追加で絞り込み（発動条件と同じボタン式のConditionsHybridEditorを再利用） */}
            <div style={{ marginTop: 8 }}>
              <ConditionChainField
                chain={curPerRefFilterChain}
                legacyPairs={[]}
                onChainChange={(next) => setFields({ perRefFilterChain: next })}
                dict={dict}
                titleBase="さらに絞り込み"
                theme="action"
                extraProps={{ defaultSubject: '', showSubjectSelector: false }}
                commonConditions={curPerRefFilter}
                onCommonConditionsChange={(next) => setFields({ perRefFilter: next })}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="block">
      <div className="block-header">
        <span className="order">効果ステップ {index + 1}</span>
        <span className="actions">
          {onMoveUp && <button onClick={onMoveUp}>↑</button>}
          {onMoveDown && <button onClick={onMoveDown}>↓</button>}
          <button className="danger" onClick={onRemove}>削除</button>
        </span>
      </div>

      <div className="block-grid">
        {/* === 発動領域 ===
            「セキュリティにある間、常に発動」のようにキーワード自体の定義（テンプレート）に
            発動領域の指定が必要になるケースがあるため、isKeywordModeでも常に表示する
            （区分/タイプ/限定はカード固有の概念のため、そちらは従来通り非表示のまま） */}
        {!compact && (
        <div style={{
          gridColumn: '1 / span 2', padding: 10, background: '#fdeef2',
          border: '1px solid #f3b8ce', borderRadius: 6, marginBottom: isKeywordMode ? 8 : 0,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <label style={{ fontSize: 12, fontWeight: 'bold', minWidth: 56 }}>発動領域</label>
            <ButtonGroup options={ZONE_BUTTONS} value={block.zone || ''} onChange={(v) => update('zone', v)} accentColor="#d6336c" />
          </div>
        </div>
        )}

        {/* キーワード効果のテンプレート編集でも「区分」だけは選べるようにする（オーバーフローのように、バトルエリアにいるときと
            進化元にあるときの両方で発揮するキーワードがあるため。タイプ/限定はカード固有なので出さない） */}
        {isKeywordMode && !compact && (() => {
          const sectionsList: string[] = (block.sections && block.sections.length > 0) ? block.sections : [block.section];
          const toggleSection = (code: string) => {
            const has = sectionsList.includes(code);
            let next = has ? sectionsList.filter((s) => s !== code) : [...sectionsList, code];
            if (next.length === 0) next = [code];
            const nonSecurity = next.filter((s) => s !== 'security');
            const primary = (nonSecurity.length > 0 ? nonSecurity[0] : next[0]) as EffectBlock['section'];
            onChange({ ...block, section: primary, sections: next.length > 1 ? (next as EffectBlock['section'][]) : undefined });
          };
          return (
            <div style={{ gridColumn: '1 / span 2', padding: 10, background: '#fdeef2', border: '1px solid #f3b8ce', borderRadius: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label style={{ fontSize: 12, fontWeight: 'bold', minWidth: 56 }}>区分 *</label>
                <MultiButtonGroup options={SECTIONS} values={sectionsList} onToggle={(code) => toggleSection(code)} accentColor="#d6336c" />
              </div>
              <div style={{ fontSize: 10, color: '#666', marginTop: 2, marginLeft: 64 }}>
                このキーワードを持つカードが、どこにあるときに発揮するか（メイン＝そのカード自身・進化元＝他のカードの下にあるとき）。両方押せます。
              </div>
            </div>
          );
        })()}
        {/* === ＜前提＞ブロック: 区分 / タイプ / 限定 をボタン式で選択 ===
            キーワード効果のテンプレート編集(isKeywordMode)では、カード固有の概念（区分/
            ターン制限）は不要なため非表示にする */}
        {!isKeywordMode && !compact && (
        <div style={{
          gridColumn: '1 / span 2', padding: 10, background: '#fdeef2',
          border: '1px solid #f3b8ce', borderRadius: 6,
        }}>
          {(() => {
            const sectionsList: string[] = (block.sections && block.sections.length > 0) ? block.sections : [block.section];
            const toggleSection = (code: string) => {
              const has = sectionsList.includes(code);
              let next = has ? sectionsList.filter((s) => s !== code) : [...sectionsList, code];
              if (next.length === 0) next = [code]; // 最低1つは必須（外そうとした最後の1つは残す）
              const nonSecurity = next.filter((s) => s !== 'security');
              const primary = (nonSecurity.length > 0 ? nonSecurity[0] : next[0]) as EffectBlock['section'];
              onChange({ ...block, section: primary, sections: next.length > 1 ? (next as EffectBlock['section'][]) : undefined });
            };
            const sectionDesc: Record<string, string> = {
              main: '「メイン」＝このカード自身の効果テキストです（進化元になったときの効果ではありません）。',
              evo_source: '「進化元」＝このカードが他のカードの進化元（下敷き）になったときに発揮する効果（カード情報一覧の「進化元テキスト」欄の内容）専用です。',
              security: '「セキュリティ」＝このカードがセキュリティとして表向きになったときの効果（セキュリティテキスト欄）専用です。2つ目以降の区分として追加選択すると、レシピを二重に書かずに同じ内容をセキュリティでも発動できます（JSONも二重記載にはなりません）。',
              link: '「リンク」＝このカードがリンクしている間に発揮する効果専用です。',
            };
            return (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 2 }}>
                  <label style={{ fontSize: 12, fontWeight: 'bold', minWidth: 56 }}>区分 *</label>
                  <MultiButtonGroup options={SECTIONS} values={sectionsList} onToggle={(code) => toggleSection(code)} accentColor="#d6336c" />
                </div>
                <div style={{ fontSize: 10, color: '#666', marginBottom: 6, marginLeft: 64 }}>
                  {sectionsList.map((s) => <div key={s}>{sectionDesc[s]}</div>)}
                </div>
              </>
            );
          })()}
          {(block.sections && block.sections.length > 0 ? block.sections : [block.section]).includes('evo_source') && hasNoEvoText && (
            <div style={{ fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px', marginBottom: 6 }}>
              ⚠ このカードの「進化元テキスト」欄は空/なしです。効果テキスト（メイン）由来の効果を誤って「進化元」区分にしていませんか？
            </div>
          )}

          {/* タイプ: この効果ステップが「デジモンの効果」か「オプションの効果」かのメモ書き。
              trigger='main'はオプション使用時の効果とデジモンの起動効果の両方に使われる
              コードのため、デュアルカードのように1枚に両方の効果が混在する場合に
              区別しやすくする目的の編集時の目印（エンジンには影響しない・保存のみ） */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <label style={{ fontSize: 12, fontWeight: 'bold', minWidth: 56 }}>
              タイプ
              <span style={{ fontSize: 10, fontWeight: 'normal', color: '#888', marginLeft: 2 }} title="デュアルカード等、1枚に両方の効果が混在する場合の目印（保存のみ・エンジンには影響しません）">ℹ</span>
            </label>
            <ButtonGroup
              options={[{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }, { code: 'option', label: 'オプション' }]}
              value={block.asType || ''}
              onChange={(v) => update('asType', v || undefined)}
              accentColor="#d6336c"
            />
          </div>

          <div>
            {(() => {
              const { type: limType, count: limCount } = splitLimit(block.limit);
              const limitOn = limType === 'per_turn';
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12, fontWeight: 'bold' }}>
                    <input
                      type="checkbox"
                      checked={limitOn}
                      onChange={(e) => update('limit', e.target.checked ? combineLimit('per_turn', 1) : '')}
                    />
                    ターンにN回
                  </label>
                  {limitOn && (
                    <ButtonGroup
                      options={[1, 2, 3].map((n) => ({ code: String(n), label: n + '回' }))}
                      value={String(limCount)}
                      onChange={(v) => update('limit', combineLimit('per_turn', parseInt(v, 10)))}
                      accentColor="#d6336c"
                    />
                  )}
                </div>
              );
            })()}
            {/* 【カウンター】: BT26 と同じく「アタック時」(on_attack)+発動主体＝相手 で書き、
                このstepに counter:true の印を付ける（EX12-017 ウォーグレイモン・EX12-055 アンドロモン等）。
                アタック時を選んでいるときだけ表示（既にONのレシピはトリガーを変えても外せるよう表示を残す） */}
            {(((block.triggers && block.triggers.length > 0) ? block.triggers : [block.trigger]).includes('on_attack') || !!block.counter) && (
              <div style={{ marginTop: 6 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12, fontWeight: 'bold' }}>
                  <input
                    type="checkbox"
                    checked={!!block.counter}
                    onChange={(e) => update('counter', e.target.checked || undefined)}
                  />
                  【カウンター】として発揮
                </label>
                <div style={{ fontSize: 10, color: '#666', marginLeft: 20 }}>
                  相手のデジモンのアタックへの【カウンター】効果（1回のアタックに1つだけ・【アタック時】の効果の後に発揮）
                </div>
                {block.counter && (
                  <div style={{ marginLeft: 20, marginTop: 4 }}>
                    <ButtonGroup
                      options={[
                        { code: 'only', label: '【カウンター】のみ' },
                        { code: 'also', label: '【アタック時】と【カウンター】の両方' },
                      ]}
                      value={block.counter === 'also' ? 'also' : 'only'}
                      onChange={(v) => update('counter', v === 'also' ? 'also' : true)}
                      accentColor="#d6336c"
                    />
                    <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                      {block.counter === 'also'
                        ? '発動主体は「自分」のまま。自分のアタックでは【アタック時】、相手のデジモンのアタックでは【カウンター】として発揮します'
                        : '発動主体を「相手」にしてください（相手のデジモンがアタックしたとき）'}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        )}

        {/* === 🎬 トリガーグループ === */}
        {/* セキュリティ効果(区分=セキュリティ単独)は常に「セキュリティチェック時」に発動するため、
            トリガー/発動主体/タイミング等の入力は不要（内部的に trigger:'security' が自動設定される）。
            「メイン」等と「セキュリティ」を併せて選んでいる場合は、通常通りトリガー選択が必要
            （その内容がそのままセキュリティでも発動する＝区分の複数選択機能） */}
        {((block.sections && block.sections.length > 0) ? block.sections : [block.section]).every((s) => s === 'security') ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#f0f9f0',
            border: '2px solid #93c693', borderRadius: 6,
            fontSize: 12, color: '#1a5a1a',
          }}>
            🔒 セキュリティ効果は「セキュリティでめくれたとき」に自動で発動します。トリガーの指定は不要です。
          </div>
        ) : block.trigger === 'alt_evolve' ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#f0f9f0',
            border: '2px solid #93c693', borderRadius: 6,
            fontSize: 12, color: '#1a5a1a', lineHeight: 1.6,
          }}>
            🔄 <b>代替進化（進化条件を無視して進化できる）</b>は常時判定される特殊トリガーです。アクション/対象は不要（空のままでOK）。下の「🎯 発動条件」欄をこの意味で使います:
            <br />・<b>条件1</b> = この効果が有効になる条件（例:「自分のトラッシュがN枚以上」）
            <br />・<b>条件2</b> = 進化元（進化させたい元のデジモン）の絞り込み（例:「名前を含む: インプモン」）
            <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px solid #ffb74d' }}>
              <label style={{ display: 'block', fontWeight: 'bold', color: '#b76e00', marginBottom: 4 }}>
                💰 進化コスト（無視して支払うコスト。下のアクション欄ではなく、ここに入力してください）
              </label>
              <input
                type="number"
                value={block.value === undefined ? '' : String(block.value)}
                onChange={(e) => {
                  const v = e.target.value;
                  update('value', v === '' ? undefined : Number(v));
                }}
                placeholder="例: 4"
                style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 120 }}
              />
            </div>
          </div>
        ) : block.trigger === BURST_EVOLVE_TRIGGER ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#fff3e0',
            border: '2px solid #ffb74d', borderRadius: 6,
            fontSize: 12, color: '#8a5300', lineHeight: 1.6,
          }}>
            <div style={{ marginBottom: 6, fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px' }}>
              ⚠ バースト進化はエンジン未実装です（保存はできますが動作しません）。バースト進化完了時の
              「1枚ドロー」「ターン終了時に重ねられているカードの一番上を1枚破棄（保留処理）」も
              現状未対応です（総合ルール8-3-2-1/8-3-3-4）
            </div>
            🔥 <b>バースト進化（指定テイマーを手札に戻すことでコスト0で進化できる）</b>は常時判定される特殊トリガーです。アクション/対象は不要（空のままでOK）。
            <div style={{ marginTop: 8 }}>
              <ConditionChainField
                chain={block.burstBaseFilterChain}
                legacyPairs={[]}
                onChainChange={(next) => onChange({ ...block, burstBaseFilterChain: next })}
                dict={dict}
                titleBase="🧬 進化元の条件"
                theme="action"
                extraProps={{ defaultSubject: '', showSubjectSelector: false }}
                commonConditions={block.burstBaseFilter}
                onCommonConditionsChange={(next) => onChange({ ...block, burstBaseFilter: next })}
              />
            </div>
            <div style={{ marginTop: 8 }}>
              <ConditionChainField
                chain={block.burstTamerFilterChain}
                legacyPairs={[]}
                onChainChange={(next) => onChange({ ...block, burstTamerFilterChain: next })}
                dict={dict}
                titleBase="💰 コストの条件（手札に戻すテイマー）"
                theme="action"
                extraProps={{ defaultSubject: '', showSubjectSelector: false }}
                commonConditions={block.burstTamerFilter}
                onCommonConditionsChange={(next) => onChange({ ...block, burstTamerFilter: next })}
              />
            </div>
          </div>
        ) : FUSION_EVOLVE_TRIGGERS.has(block.trigger) ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#fff3e0',
            border: '2px solid #ffb74d', borderRadius: 6,
            fontSize: 12, color: '#8a5300', lineHeight: 1.6,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
              <ButtonGroup
                options={[{ code: 'app_gattai_evolve', label: '🧬 アプ合体' }, { code: 'jogress_evolve', label: '🧬 ジョグレス進化' }]}
                value={block.trigger}
                onChange={(v) => onChange({ ...block, trigger: v, triggers: [v] })}
                accentColor="#b76e00"
              />
              <button
                type="button"
                onClick={() => onChange({ ...block, trigger: '', triggers: [] })}
                style={{ padding: '3px 9px', borderRadius: 5, border: 'none', background: '#757575', color: '#fff', cursor: 'pointer', fontSize: 11 }}
              >
                戻る
              </button>
            </div>
            {block.trigger === 'jogress_evolve' ? (
              <>
                🧬 <b>ジョグレス進化の条件</b>（「［ジョグレス進化］青/黄Lv.6+赤/黒Lv.6」）。アクション/対象は不要です。
                <br />・<b>効果テキストに「［ジョグレス進化］…」の表記があれば、ここを設定しなくても自動で読み取ります。</b>テキストと違う条件にしたいときだけ設定してください（設定するとこちらが優先）。
                <br />・左の条件のデジモンが上に重なります（公式ルール 8-2-2-2）。条件が複数あるカードは、ブロックを追加して1つずつ設定します。
              </>
            ) : (
              <>
                🧬 <b>アプ合体（複数体の素材を同時に使って進化）</b>は常時判定される特殊トリガーです。アクション/対象は不要（空のままでOK）。
                <br />・素材候補が3つで使う体数が2 → いずれか2つを満たせばOK（例:「エイドモン/サブリモン/スバモン」のいずれか2体）
              </>
            )}
            <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px solid #ffb74d' }}>
              <label style={{ display: 'block', fontWeight: 'bold', color: '#b76e00', marginBottom: 6 }}>
                🧩 {block.trigger === 'jogress_evolve' ? 'ジョグレス進化する2体の条件' : '素材候補'}
              </label>
              <FusionMaterialsEditor
                slots={block.fusionMaterials || []}
                pickCount={block.trigger === 'jogress_evolve' ? 2 : (block.fusionPickCount || 2)}
                onSlotsChange={(v) => update('fusionMaterials', v)}
                onPickCountChange={(v) => update('fusionPickCount', v)}
                jogress={block.trigger === 'jogress_evolve'}
              />
            </div>
            <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px solid #ffb74d' }}>
              <label style={{ display: 'block', fontWeight: 'bold', color: '#b76e00', marginBottom: 4 }}>
                💰 進化コスト（下のアクション欄ではなく、ここに入力してください）
              </label>
              <input
                type="number"
                value={block.value === undefined ? '' : String(block.value)}
                onChange={(e) => {
                  const v = e.target.value;
                  update('value', v === '' ? undefined : Number(v));
                }}
                placeholder="例: 4"
                style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 120 }}
              />
            </div>
          </div>
        ) : COST_REDUCTION_TRIGGERS.has(block.trigger) ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#fff8e1',
            border: '2px solid #ffcc80', borderRadius: 6,
            fontSize: 12, color: '#8a5300', lineHeight: 1.6,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
              <b>💰 コスト軽減</b>
              <ButtonGroup
                options={COST_REDUCTION_VARIANTS.map((v) => ({ code: v.code, label: v.label }))}
                value={COST_REDUCTION_VARIANTS.find((v) => v.trigger === block.trigger)?.code || 'summon'}
                onChange={(code) => {
                  const v = COST_REDUCTION_VARIANTS.find((x) => x.code === code)!;
                  // 登場/使用コストは手札にある間の効果、進化コストはバトルエリアにいるこのデジモンの効果（発動エリア＝バトルエリア）
                  onChange({ ...block, trigger: v.trigger, triggers: [v.trigger], zone: v.trigger === 'evo_cost' ? (block.zone === 'hand' ? '' : (block.zone || '')) : (block.zone || 'hand') });
                }}
                accentColor="#ef6c00"
              />
              {/* 軽減量: block.valueは「コスト-N」を表す正の数（エンジン側
                  getEffectivePlayCostがreduction+=valueしてbase-reductionする体系のため、
                  正の値=軽減・負の値=増加という向き）。増加側も選べるよう符号ボタンを用意する */}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {(() => {
                  const raw = block.value;
                  // '-'/'+' はプレースホルダー（まだ数値未入力の段階で符号の選択だけを保持する）。
                  // これが無いと、数値が空のままボタンだけ押しても符号を記憶できず
                  // 「増加」ボタンが反応しないように見えるバグになる
                  const isPlaceholder = raw === '-' || raw === '+';
                  const numVal = raw === undefined || raw === '' || isPlaceholder ? undefined : Number(raw);
                  const sign: 'reduce' | 'increase' = isPlaceholder
                    ? (raw === '-' ? 'increase' : 'reduce')
                    : (numVal === undefined || isNaN(numVal) || numVal >= 0) ? 'reduce' : 'increase';
                  const magnitude = numVal === undefined || isNaN(numVal) ? '' : String(Math.abs(numVal));
                  const applyValue = (nextSign: 'reduce' | 'increase', magStr: string) => {
                    const m = magStr === '' ? undefined : Number(magStr);
                    if (m === undefined || isNaN(m) || m === 0) {
                      update('value', nextSign === 'increase' ? '-' : '+');
                      return;
                    }
                    update('value', nextSign === 'increase' ? -m : m);
                  };
                  return (
                    <>
                      <ButtonGroup
                        options={[{ code: 'reduce', label: '軽減（コスト-）' }, { code: 'increase', label: '増加（コスト+）' }]}
                        value={sign}
                        onChange={(v) => applyValue((v || 'reduce') as 'reduce' | 'increase', magnitude)}
                        accentColor="#ef6c00"
                      />
                      <input
                        type="number"
                        min={0}
                        value={magnitude}
                        onChange={(e) => applyValue(sign, e.target.value)}
                        placeholder="例: 1"
                        style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 70 }}
                      />
                    </>
                  );
                })()}
              </span>
              <button
                type="button"
                onClick={() => onChange({ ...block, trigger: '', triggers: [] })}
                style={{ padding: '3px 9px', borderRadius: 5, border: 'none', background: '#757575', color: '#fff', cursor: 'pointer', fontSize: 11 }}
              >
                戻る
              </button>
            </div>
            {!COST_REDUCTION_VARIANTS.find((v) => v.trigger === block.trigger)?.implemented && (
              <div style={{ marginBottom: 6, fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px' }}>
                ⚠ 進化コスト軽減はエンジン未実装です（保存はできますが動作しません）
              </div>
            )}
            {/* 発動ターン（自分/相手/お互い）: trigger_conditions の cond_during_own_turn / cond_during_opp_turn として保存 */}
            {(() => {
              const cur = triggerConditions.some((c) => c.base === 'cond_during_own_turn') ? 'self'
                : triggerConditions.some((c) => c.base === 'cond_during_opp_turn') ? 'opp' : 'any';
              const setTiming = (v: string) => {
                const rest = triggerConditions.filter((c) => !isTriggerTimingCond(c.base));
                const add = v === 'self' ? [{ base: 'cond_during_own_turn' }] : v === 'opp' ? [{ base: 'cond_during_opp_turn' }] : [];
                onChange({ ...block, triggerConditions: [...add, ...rest] });
              };
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <b style={{ fontSize: 12 }}>発動ターン</b>
                  <ButtonGroup options={[{ code: 'self', label: '自分のターン' }, { code: 'opp', label: '相手のターン' }, { code: 'any', label: 'お互いのターン' }]} value={cur} onChange={setTiming} accentColor="#ef6c00" />
                </div>
              );
            })()}
            常時判定される特殊トリガーです。アクション/対象は不要（空のままでOK）。
            下の「コスト」を設定すると、アセンブリ等の「〇〇することで軽減」という任意効果になります。
            <div style={{ marginTop: 8 }}>
              <label style={{ fontWeight: 'bold', fontSize: 12 }}>コスト（「〇〇することで軽減」の場合のみ・任意）</label>
              <CostListEditor
                dict={dict}
                costs={costs}
                updateCost={updateCost}
                addCost={addCost}
                removeCost={removeCost}
                noCostLabel="コストなし（常に軽減）"
                labelSuffix="（外側）"
              />
              {/* デジクロス: 置いたカード1枚ごとに軽減（アセンブリは全部置いて一度だけ軽減＝チェックなし） */}
              {costs.length > 0 && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" checked={!!block.perCostCard} onChange={(e) => update('perCostCard', e.target.checked || undefined)} />
                  コストで置いた（処理した）カード1枚ごとに軽減する（デジクロス等）
                  <span style={{ fontSize: 10, color: '#888' }}>※未チェック＝一度だけ軽減（アセンブリ等）</span>
                </label>
              )}
            </div>
            <div style={{ marginTop: 8 }}>
              <ConditionChainField
                chain={block.conditionsChain}
                legacyPairs={[]}
                onChainChange={(next) => onChange({ ...block, conditionsChain: next })}
                dict={dict}
                titleBase="発動条件"
                theme="trigger"
                extraProps={{ defaultSubject: '', attackContextActive: isAttackTrigger }}
                commonConditions={conditions}
                onCommonConditionsChange={(next) => onChange({ ...block, conditions: next })}
              />
              {Array.isArray(block.conditionsChain) && block.conditionsChain.length > 1 && (
                <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ 複合条件（AND内包OR）はエンジン未対応です（保存はできますが動作しません）</div>
              )}
            </div>
            {/* 進化コスト軽減: 進化先のカードの条件（例:「このデジモンが特徴『TB』を持つデジモンカードに進化するとき」）。
                step.from_filter に出力（進化アクションの取得元カードの条件と同じ形）。⚠ evo_cost はエンジン未対応 */}
            {/* 進化コスト軽減: どのデジモンが進化するときか（未指定＝このデジモン。subject は 'self' のとき出力しない） */}
            {block.trigger === 'evo_cost' && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 'bold', marginBottom: 2 }}>進化するデジモン</div>
                <ButtonGroup
                  options={[{ code: 'self', label: 'このデジモン' }, { code: 'own', label: '自分のデジモン' }, { code: 'other_own', label: '他の自分のデジモン' }]}
                  value={block.triggerSubject || 'self'}
                  onChange={(v) => update('triggerSubject', v || 'self')}
                  accentColor="#ef6c00"
                />
              </div>
            )}
            {block.trigger === 'evo_cost' && (
              <div style={{ marginTop: 8, background: '#e0f7f5', border: '1px solid #b2dfdb', borderRadius: 4, padding: 8 }}>
                <ConditionChainField
                  chain={block.fromFilterChain}
                  legacyPairs={[]}
                  legacyOp={block.fromFilterOp}
                  onChainChange={(next) => onChange({ ...block, fromFilterChain: next })}
                  dict={dict}
                  titleBase="進化先のカードの条件"
                  theme="action"
                  extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
                  commonConditions={block.fromFilter || []}
                  onCommonConditionsChange={(next) => onChange({ ...block, fromFilter: next })}
                />
              </div>
            )}
            {renderPerCountEditor()}
          </div>
        ) : block.trigger === 'passive' ? (
          <div style={{
            gridColumn: '1 / span 2', padding: 10, background: '#f3e8fd',
            border: '2px solid #c39bf0', borderRadius: 6,
            fontSize: 12, color: '#5e2a8a', lineHeight: 1.6,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
              <b>🔑 キーワード効果</b>
              <button
                type="button"
                onClick={() => onChange({ ...block, trigger: '', triggers: [] })}
                style={{ padding: '3px 9px', borderRadius: 5, border: 'none', background: '#757575', color: '#fff', cursor: 'pointer', fontSize: 11 }}
              >
                戻る
              </button>
            </div>
            【再起動】【セキュリティアタック+】のような、それ自体で1つの効果を表すキーワードです。
            常時判定される特殊トリガーです。アクション/対象/発動条件は不要（空のままでOK）。
            <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px solid #d8b4fe' }}>
              <KeywordEntriesEditor block={block} onChange={onChange} dict={dict} accentBorder="#d8b4fe" />
            </div>
            {/* ≪デジバースト≫は「以下の効果」を持つキーワード。押すと通常の効果欄に切り替わり、
                上に ≪デジバーストN≫ の枠が付く（以下の効果はそのままアクション欄で設定する） */}
            {!isKeywordMode && (
              <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px solid #d8b4fe' }}>
                <div style={{ fontWeight: 'bold', marginBottom: 4 }}>「以下の効果」を持つキーワード</div>
                <button
                  type="button"
                  onClick={() => onChange({ ...block, trigger: 'main', triggers: ['main'], digiburst: block.digiburst || 1, keyword: undefined, keywordEntries: undefined })}
                  style={{ padding: '3px 9px', borderRadius: 5, border: '1px solid #c39bf0', background: '#f5f5f5', color: '#5e2a8a', cursor: 'pointer', fontSize: 11 }}
                >
                  ≪デジバースト≫
                </button>
                <div style={{ fontSize: 10, color: '#666', marginTop: 4 }}>押すと、タイミング（初期値【メイン】）と「以下の効果」を設定する画面になります。</div>
              </div>
            )}
            {/* 条件（〜の間）: 省略時は常時有効（従来通り）。指定すると、ここで組み立てた条件を
                満たしている間だけ上のキーワード群が有効、という条件付きパッシブになる
                （例:「自分の表向きのセキュリティがない間、色条件を無視できる」）。
                （エンジンは applyPermanentEffects 等で gate を評価する） */}
            <div style={{ marginTop: 8, padding: 8, background: 'white', borderRadius: 4, border: '2px dashed #d8b4fe' }}>
              <div style={{ fontWeight: 'bold', marginBottom: 4 }}>⏱ 条件（〜の間・省略時は常時）</div>
              <ConditionChainField
                chain={block.passiveGateChain}
                legacyPairs={block.passiveGate}
                legacyOp={block.passiveGateOp}
                onChainChange={(next) => onChange({ ...block, passiveGateChain: next })}
                dict={dict}
                titleBase="条件"
                theme="trigger"
                accentColor="#8a4fc9"
              />
            </div>
          </div>
        ) : (
        <div style={{
          gridColumn: '1 / span 2',
          padding: 10,
          background: '#f0f9f0',
          border: '2px solid #93c693',
          borderRadius: 6,
        }}>
          <div style={{ fontWeight: 'bold', fontSize: 13, color: '#1a5a1a', marginBottom: 8 }}>
            🎬 トリガー（いつ発動するか）
          </div>

          {(() => {
            const currentTriggers = (block.triggers && block.triggers.length > 0) ? block.triggers : (block.trigger ? [block.trigger] : []);
            const addTrigger = (code: string) => {
              if (!code || currentTriggers.includes(code)) return;
              const next = [...currentTriggers, code];
              onChange({ ...block, trigger: next[0], triggers: next });
            };
            const removeTrigger = (code: string) => {
              const next = currentTriggers.filter((t) => t !== code);
              onChange({ ...block, trigger: next[0] || '', triggers: next });
            };

            const timing = inferTiming(currentTriggers, triggerConditions, effectiveTriggerFamilies);
            // event種別のファミリーボタンは、通常コード(on_play等)と「するとき」コード
            // (when_play等、PRE_EVENT_TRIGGER_PAIR参照)のどちらでもアクティブ表示・
            // トグルできるようにする
            const isFamilyActive = (fam: TriggerFamily): boolean =>
              fam.kind === 'event' ? (PRE_EVENT_TRIGGER_PAIR[fam.code]
                ? currentTriggers.some((t) => t === fam.code || t === PRE_EVENT_TRIGGER_PAIR[fam.code])
                : currentTriggers.includes(fam.code))
                : Object.values(fam.variants!).some((v) => currentTriggers.includes(v));

            const toggleFamily = (fam: TriggerFamily) => {
              if (fam.kind === 'event') {
                const preCode = PRE_EVENT_TRIGGER_PAIR[fam.code];
                if (preCode && currentTriggers.includes(preCode)) { removeTrigger(preCode); return; }
                if (currentTriggers.includes(fam.code)) removeTrigger(fam.code); else addTrigger(fam.code);
                return;
              }
              const variant = fam.variants![timing];
              if (currentTriggers.includes(variant)) { removeTrigger(variant); return; }
              const others = Object.values(fam.variants!).filter((v) => v !== variant);
              const next = [...currentTriggers.filter((t) => !others.includes(t)), variant];
              onChange({ ...block, trigger: next[0], triggers: next });
            };

            const setTiming = (newTiming: TimingKey) => {
              let next = [...currentTriggers];
              let matchedTimingFamily = false;
              effectiveTriggerFamilies.forEach((fam) => {
                if (fam.kind !== 'timing' || !fam.variants) return;
                const oldVariant = Object.values(fam.variants).find((v) => next.includes(v));
                if (!oldVariant) return;
                matchedTimingFamily = true;
                const newVariant = fam.variants[newTiming];
                next = next.filter((t) => t !== oldVariant);
                if (!next.includes(newVariant)) next.push(newVariant);
              });
              // 「継続効果」「メイン」等のタイミング系ファミリーは、バリアントのコード自体に
              // 自分/相手/お互いが直接エンコードされている（during_own_turn 等）ため、
              // cond_during_own_turn等を重ねて追加すると完全な重複になる。
              // 単発トリガー（on_play 等、自分/相手の区別を持たないイベント系）のときだけ、
              // このトリガー条件で自分/相手ターンを絞り込む
              let nextConds = triggerConditions.filter((c) => c.base !== 'cond_during_own_turn' && c.base !== 'cond_during_opp_turn');
              if (!matchedTimingFamily) {
                if (newTiming === 'self') nextConds = [...nextConds, { base: 'cond_during_own_turn' }];
                else if (newTiming === 'opp') nextConds = [...nextConds, { base: 'cond_during_opp_turn' }];
              }
              onChange({ ...block, trigger: next[0] || '', triggers: next, triggerConditions: nextConds });
            };

            const allFamilyCodes = new Set<string>();
            effectiveTriggerFamilies.forEach((fam) => {
              if (fam.kind === 'event') allFamilyCodes.add(fam.code);
              else Object.values(fam.variants!).forEach((v) => allFamilyCodes.add(v));
            });
            // パッシブ(passive)は専用のよく使うボタンから選ぶため、
            // 「その他のトリガー」には重複して出さない
            allFamilyCodes.add('passive');
            const hasOtherSelected = currentTriggers.some((t) => !allFamilyCodes.has(t));

            const unimplementedActive = effectiveTriggerFamilies
              .map((fam) => {
                if (fam.kind !== 'timing' || !fam.variants) return null;
                const axisVal = timing;
                const variant = fam.variants[axisVal];
                if (!currentTriggers.includes(variant) || fam.implemented?.[axisVal] !== false) return null;
                return { fam, axisLabel: TIMING_OPTIONS.find((t) => t.code === axisVal)?.label || axisVal };
              })
              .filter((x): x is { fam: TriggerFamily; axisLabel: string } => x !== null);

            const rawTriggerSubject = splitTriggerSubjectSuffix(block.triggerSubject || '');
            const cur = SUBJECT_CODE_TO_L1L2[rawTriggerSubject.base] || { l1: 'self', l2: '' };
            // 辞書「場所指定」フラグが立っているトリガー（破棄されたとき等）を1つでも選んでいれば、
            // 第2段階に手札/トラッシュ/セキュリティ、第3/4段階（進化元/重ねられているカード＋位置）を表示する
            const allTriggersTypeless = currentTriggers.length > 0
              && currentTriggers.every((t) => isNoSubjectTypeTriggerCode(t) || dict.triggers.find((d) => d.code === t)?.noSubjectType);
            const isZoneIncreaseTrigger = currentTriggers.includes(ZONE_INCREASE_TRIGGER);
            const triggerHasFromZones = isZoneIncreaseTrigger || currentTriggers.some((t) => dict.triggers.find((d) => d.code === (t === 'when_deck_bounce' ? 'deck_bounce' : t))?.hasFromZones);
            // レスト/アクティブ状態フィルタは「このカード/デジモン/テイマー」のときだけ意味を持つ
            // （「カード」全般やプレイヤーにはレスト/アクティブの概念が無い）
            const showRestActive = cur.l1 === 'self' || cur.l2 === 'digimon' || cur.l2 === 'tamer';
            const isRest = triggerConditions.some((c) => c.base === 'cond_rest');
            const isActive = triggerConditions.some((c) => c.base === 'cond_self_active');
            const setRestActiveState = (mode: 'rest' | 'active' | null) => {
              const rest = triggerConditions.filter((c) => c.base !== 'cond_rest' && c.base !== 'cond_self_active');
              const next = mode === 'rest' ? [...rest, { base: 'cond_rest' }]
                : mode === 'active' ? [...rest, { base: 'cond_self_active' }]
                : rest;
              update('triggerConditions', next);
            };

            // 登場時/進化時/アタック時/消滅時のうち、現在選択中のファミリー（通常コード・
            // するときコードいずれかがcurrentTriggersに含まれるもの）一覧。1個でもあれば
            // 「トリガー（複数選択可）」ラベルの隣に「するとき」チェックボックスを表示する
            const activePreEventFamilyCodes = Object.keys(PRE_EVENT_TRIGGER_PAIR).filter(
              (code) => currentTriggers.includes(code) || currentTriggers.includes(PRE_EVENT_TRIGGER_PAIR[code])
            );
            const isPreEventCheckedAny = activePreEventFamilyCodes.length > 0 && activePreEventFamilyCodes.every((code) => currentTriggers.includes(PRE_EVENT_TRIGGER_PAIR[code]));
            const togglePreEventAll = () => {
              const wantPre = !isPreEventCheckedAny;
              let next = [...currentTriggers];
              activePreEventFamilyCodes.forEach((code) => {
                const preCode = PRE_EVENT_TRIGGER_PAIR[code];
                const removed = wantPre ? code : preCode;
                const added = wantPre ? preCode : code;
                next = next.filter((t) => t !== removed);
                if (!next.includes(added)) next.push(added);
              });
              onChange({ ...block, trigger: next[0] || '', triggers: next });
            };

            return (
              <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: 8 }}>
                <div className="field">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label style={{ margin: 0 }}>トリガー（複数選択可）</label>
                    {/* 登場時/進化時/アタック時/消滅時のいずれかが選択されている間だけ表示。
                        チェックで、選択中の該当ファミリーすべてを「〜したとき」の通常コードから
                        「〜するとき」（事前・置換効果用）コードへまとめて切り替える */}
                    {activePreEventFamilyCodes.length > 0 && (
                      <label
                        title="チェックすると「〜するとき」（事前・置換効果用）のトリガーコードに切り替わります"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, color: '#555', cursor: 'pointer', whiteSpace: 'nowrap' }}
                      >
                        <input
                          type="checkbox"
                          checked={isPreEventCheckedAny}
                          onChange={togglePreEventAll}
                          style={{ width: 11, height: 11, margin: 0 }}
                        />
                        するとき
                      </label>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {effectiveTriggerFamilies.map((fam) => {
                      const active = isFamilyActive(fam);
                      return (
                        <button
                          key={fam.code}
                          type="button"
                          onClick={() => toggleFamily(fam)}
                          style={{
                            padding: '3px 9px', borderRadius: 5,
                            border: active ? '2px solid #2e7d32' : '1px solid #bbb',
                            background: active ? '#2e7d32' : '#f5f5f5',
                            color: active ? '#fff' : '#333',
                            fontWeight: active ? 'bold' : 'normal',
                            cursor: 'pointer', fontSize: 11,
                            boxShadow: active ? '0 0 6px #2e7d3299' : 'none',
                          }}
                        >
                          {fam.label}
                        </button>
                      );
                    })}
                    {/* コスト軽減: アセンブリ等、キーワード自体が「登場/使用コストを軽減する」効果
                        （＋それに伴うコスト）を持つことがあるため、キーワードのテンプレート
                        編集(isKeywordMode)でも出す */}
                    <button
                      type="button"
                      onClick={() => onChange({ ...block, trigger: 'summon_cost', triggers: ['summon_cost'], zone: block.zone || 'hand' })}
                      style={{
                        padding: '3px 9px', borderRadius: 5,
                        border: '1px solid #bbb', background: '#f5f5f5', color: '#333',
                        fontWeight: 'normal', cursor: 'pointer', fontSize: 11,
                      }}
                    >
                      コスト軽減
                    </button>
                    {/* キーワード効果(passive)は、キーワード内でさらにキーワードを使うことは
                        想定しないため、テンプレート編集(isKeywordMode)では出さない */}
                    {!isKeywordMode && (
                      <button
                        type="button"
                        onClick={() => onChange({ ...block, trigger: 'passive', triggers: ['passive'] })}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: '1px solid #bbb', background: '#f5f5f5', color: '#333',
                          fontWeight: 'normal', cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        キーワード効果
                      </button>
                    )}
                    {/* 特殊進化: バースト進化/アプ合体/ジョグレス進化をまとめる入口ボタン。
                        押下でサブメニューを開閉し、そこから個別の特殊進化トリガーを選ぶ。
                        キーワードのテンプレート編集(isKeywordMode)では意味を成さないため出さない */}
                    {!isKeywordMode && (
                      <button
                        type="button"
                        onClick={() => setShowSpecialEvolveMenu((v) => !v)}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: showSpecialEvolveMenu ? '2px solid #b76e00' : '1px solid #bbb',
                          background: showSpecialEvolveMenu ? '#ffe0b2' : '#f5f5f5', color: '#333',
                          fontWeight: showSpecialEvolveMenu ? 'bold' : 'normal', cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        特殊進化
                      </button>
                    )}
                  </div>

                  {!isKeywordMode && showSpecialEvolveMenu && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, padding: 6, background: '#fff8ee', border: '1px solid #ffcc80', borderRadius: 5 }}>
                      <button
                        type="button"
                        onClick={() => { onChange({ ...block, trigger: BURST_EVOLVE_TRIGGER, triggers: [BURST_EVOLVE_TRIGGER] }); setShowSpecialEvolveMenu(false); }}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: '1px solid #bbb', background: '#fff', color: '#333',
                          fontWeight: 'normal', cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        🔥 バースト進化
                      </button>
                      <button
                        type="button"
                        onClick={() => { onChange({ ...block, trigger: 'app_gattai_evolve', triggers: ['app_gattai_evolve'] }); setShowSpecialEvolveMenu(false); }}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: '1px solid #bbb', background: '#fff', color: '#333',
                          fontWeight: 'normal', cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        🧬 アプ合体
                      </button>
                      <button
                        type="button"
                        onClick={() => { onChange({ ...block, trigger: 'jogress_evolve', triggers: ['jogress_evolve'] }); setShowSpecialEvolveMenu(false); }}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: '1px solid #bbb', background: '#fff', color: '#333',
                          fontWeight: 'normal', cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        🧬 ジョグレス進化
                      </button>
                    </div>
                  )}

                  {!perTriggerTimingOpen && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: '#666' }}>発動ターン:</span>
                      <ButtonGroup options={TIMING_OPTIONS.map((t) => ({ code: t.code, label: t.label }))} value={timing} onChange={(v) => setTiming(v as TimingKey)} accentColor="#2e7d32" />
                    </div>
                  )}
                  {/* トリガーごとに発動ターン/発動主体を分ける（スペース節約のため2つのチェック
                      ボックスを横並びにする）。
                      発動ターン: 例:「登場時」は無条件、「メインフェイズ開始時」だけ相手ターン
                      限定、を同じブロックで混在させたい場合。OFFなら上の共有「発動ターン」を
                      使う従来通りの挙動。
                      発動主体: 例:「相手のデジモン/テイマーがレストしたとき」(発動主体=相手) か
                      「自分のテイマーの下のカードが破棄されたとき」(発動主体=自分のテイマー+
                      位置=下) を1ブロックでORしたい場合など、トリガーごとに必要な発動主体が
                      異なるケース向け。ONにすると上の共有「発動主体」パネルは選べなくなる
                      （簡易版のため、デジモン/テイマー同時選択やレスト/アクティブ状態の
                      絞り込みはこのパネルでは選べない。L1/L2＋位置(本体/下/一番下)のみ） */}
                  {currentTriggers.length >= 2 && (
                    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 6 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#1a5a1a' }}>
                        <input
                          type="checkbox"
                          checked={perTriggerTimingOpen}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setPerTriggerTimingOpen(on);
                            if (on) {
                              // 現在の共有発動ターンを、各トリガーの個別値として引き継ぐ
                              // （event系のみ。timing系はコード自体に既に反映済み）
                              const nextMap: Record<string, TimingKey> = { ...(block.triggerTimingByCode || {}) };
                              currentTriggers.forEach((code) => {
                                const isTimingFam = effectiveTriggerFamilies.some((f) => f.kind === 'timing' && f.variants && Object.values(f.variants).includes(code));
                                if (!isTimingFam && nextMap[code] === undefined) nextMap[code] = timing;
                              });
                              onChange({ ...block, triggerTimingByCode: nextMap });
                            } else {
                              onChange({ ...block, triggerTimingByCode: {} });
                            }
                          }}
                        />
                        🔀 トリガーごとに発動ターンを分ける
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#1a5a1a' }}>
                        <input
                          type="checkbox"
                          checked={perTriggerSubjectOpen}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setPerTriggerSubjectOpen(on);
                            if (on) {
                              const nextMap: Record<string, string> = { ...(block.triggerSubjectByCode || {}) };
                              currentTriggers.forEach((code) => {
                                if (nextMap[code] === undefined) nextMap[code] = block.triggerSubject || 'self';
                              });
                              onChange({ ...block, triggerSubjectByCode: nextMap });
                            } else {
                              onChange({ ...block, triggerSubjectByCode: {} });
                            }
                          }}
                        />
                        🔀 トリガーごとに発動主体を分ける
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#1a5a1a' }}>
                        <input
                          type="checkbox"
                          checked={perTriggerCauseOpen}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setPerTriggerCauseOpen(on);
                            if (on) {
                              const nextMap: Record<string, CauseCodeT> = { ...(block.triggerCauseByCode || {}) };
                              currentTriggers.forEach((code) => {
                                if (nextMap[code] === undefined && block.destroyCause) nextMap[code] = block.destroyCause;
                              });
                              onChange({ ...block, triggerCauseByCode: nextMap, destroyCause: undefined, destroyCauseSubject: undefined });
                            } else {
                              onChange({ ...block, triggerCauseByCode: {}, triggerCauseSubjectByCode: {} });
                            }
                          }}
                        />
                        🔀 トリガーごとに原因を分ける
                      </label>
                    </div>
                  )}
                  {perTriggerTimingOpen && (
                    <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {currentTriggers.map((code) => {
                        const fam = effectiveTriggerFamilies.find((f) => f.kind === 'timing' && f.variants && Object.values(f.variants).includes(code));
                        const label = fam ? fam.label : (effectiveTriggerFamilies.find((f) => f.code === code)?.label || FAMILY_VARIANT_FALLBACK_LABELS[code] || code);
                        const curTiming: TimingKey = fam && fam.variants
                          ? ((Object.entries(fam.variants) as [TimingKey, string][]).find(([, v]) => v === code)?.[0] || 'any')
                          : ((block.triggerTimingByCode || {})[code] || 'any');
                        const setThisTiming = (v: TimingKey) => {
                          if (fam && fam.variants) {
                            const newVariant = fam.variants[v];
                            const next = currentTriggers.map((t) => (t === code ? newVariant : t));
                            onChange({ ...block, trigger: next[0] || '', triggers: next });
                            return;
                          }
                          const nextMap = { ...(block.triggerTimingByCode || {}), [code]: v };
                          onChange({ ...block, triggerTimingByCode: nextMap });
                        };
                        return (
                          <div key={code} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                            <span style={{ color: '#333', minWidth: 90 }}>{label}:</span>
                            <ButtonGroup options={TIMING_OPTIONS.map((t) => ({ code: t.code, label: t.label }))} value={curTiming} onChange={(v) => setThisTiming(v as TimingKey)} accentColor="#2e7d32" />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {perTriggerSubjectOpen && (
                    <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {currentTriggers.map((code) => {
                        const label = effectiveTriggerFamilies.find((f) => f.code === code)?.label
                          || FAMILY_VARIANT_FALLBACK_LABELS[code]
                          || dict.triggers.find((d) => d.code === code)?.label
                          || code;
                        // このトリガーコードにsubject_by_codeのエントリが無い（「なし」状態）かどうか。
                        // 無い場合は他コードと違う値になりうる共有のtriggerSubject/'self'に暗黙で
                        // フォールバックさせず、明示的に「未設定」の見た目にする（誤って「このカード」
                        // が選択済みに見えるのを防ぐ）
                        const hasThisSubjectEntry = Object.prototype.hasOwnProperty.call(block.triggerSubjectByCode || {}, code);
                        const curSubjRaw = hasThisSubjectEntry ? (block.triggerSubjectByCode || {})[code] : '';
                        const setThisSubjectCode = (newCode: string) => {
                          const nextMap = { ...(block.triggerSubjectByCode || {}), [code]: newCode };
                          onChange({ ...block, triggerSubjectByCode: nextMap });
                        };
                        const clearThisSubject = () => {
                          const nextMap = { ...(block.triggerSubjectByCode || {}) };
                          delete nextMap[code];
                          onChange({ ...block, triggerSubjectByCode: nextMap });
                        };
                        const thisIsZoneIncrease = code === ZONE_INCREASE_TRIGGER;
                        const thisHasFromZones = thisIsZoneIncrease || !!dict.triggers.find((d) => d.code === (code === 'when_deck_bounce' ? 'deck_bounce' : code))?.hasFromZones;
                        const thisNoSubjectType = isNoSubjectTypeTriggerCode(code) || !!dict.triggers.find((d) => d.code === code)?.noSubjectType;
                        const setThisSubjectAndZone = (nextSubject: string, nextZone: string[]) => {
                          const nextMap = { ...(block.triggerSubjectByCode || {}), [code]: nextSubject };
                          onChange({ ...block, triggerSubjectByCode: nextMap, zoneIncrease: nextZone });
                        };
                        return (
                          <div key={code} style={{ fontSize: 11, border: '1px solid #c5e0c5', borderRadius: 4, padding: 6 }}>
                            <div style={{ color: '#333', fontWeight: 'bold', marginBottom: 3 }}>{label}:</div>
                            <TriggerSubjectStagedPicker
                              subject={curSubjRaw}
                              onChange={setThisSubjectCode}
                              hasFromZones={thisHasFromZones}
                              suppressTypeButtons={thisNoSubjectType}
                              allowNone
                              hasEntry={hasThisSubjectEntry}
                              onClear={clearThisSubject}
                              zoneIncreaseValue={thisIsZoneIncrease ? (block.zoneIncrease || []) : undefined}
                              onZoneAndSubjectChange={thisIsZoneIncrease ? setThisSubjectAndZone : undefined}
                              extraZoneOptions={thisIsZoneIncrease ? ZONE_INCREASE_EXTRA_OPTIONS : undefined}
                              showEvoSourceL1={code === DISCARD_TRIGGER_CODE}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {perTriggerCauseOpen && (
                    <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {currentTriggers.map((code) => {
                        const label = effectiveTriggerFamilies.find((f) => f.code === code)?.label
                          || FAMILY_VARIANT_FALLBACK_LABELS[code]
                          || dict.triggers.find((d) => d.code === code)?.label
                          || code;
                        const curCause = (block.triggerCauseByCode || {})[code];
                        // 未設定＝指定なし（誰の原因でも）。以前は未設定を「このデジモン」と表示していた（保存は未設定のまま＝誰の原因でも）
                        const curCauseSubj = (block.triggerCauseSubjectByCode || {})[code] || '__none';
                        const setThisCause = (v: '' | CauseCodeT) => {
                          const nextMap = { ...(block.triggerCauseByCode || {}) };
                          if (!v) delete nextMap[code]; else nextMap[code] = v;
                          onChange({ ...block, triggerCauseByCode: nextMap });
                        };
                        const setThisCauseSubj = (v: string) => {
                          const nextMap: Record<string, string> = { ...(block.triggerCauseSubjectByCode || {}), [code]: v };
                          if (v === '__none') delete nextMap[code];
                          onChange({ ...block, triggerCauseSubjectByCode: nextMap });
                        };
                        return (
                          <div key={code} style={{ fontSize: 11, border: '1px solid #c5e0c5', borderRadius: 4, padding: 6 }}>
                            <div style={{ color: '#333', fontWeight: 'bold', marginBottom: 3 }}>{label}:</div>
                            <CauseToggle value={curCause} onChange={setThisCause} allowEmpty accentColor="#1a5a1a" />
                            {!curCause && <span style={{ fontSize: 10, color: '#888', marginLeft: 4 }}>（未選択＝原因を問わない）</span>}
                            {curCause && (
                              <div style={{ marginTop: 3 }}>
                                <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>原因の対象:</span>
                                <ButtonGroup
                                  options={[{ code: '__none', label: '指定なし' }, { code: 'self', label: 'このデジモン' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'both', label: '両方' }]}
                                  value={curCauseSubj}
                                  onChange={setThisCauseSubj}
                                  accentColor="#1a5a1a"
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}


                  {unimplementedActive.length > 0 && (
                    <div style={{ marginTop: 4, fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px' }}>
                      {unimplementedActive.map(({ fam, axisLabel }) => (
                        <div key={fam.code}>⚠ 「{fam.label}」×「{axisLabel}」はエンジン未実装です（保存はできますが動作しません）</div>
                      ))}
                    </div>
                  )}

                  {/* 【アタック時】【アタック終了時】のときだけ、アタックの対象（プレイヤー/デジモン）を選べる。
                      実体はtriggerConditionsのcond_attack_target_player/digimonをこのUIから操作するだけ
                      （「対象」なので発動主体でも発動条件でもなく、トリガー自体の付帯情報として並べる） */}
                  {currentTriggers.some((t) => ATTACK_TRIGGER_CODES.includes(t)) && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: '#666' }}>アタック対象:</span>
                      <ButtonGroup
                        options={[{ code: '', label: '指定なし' }, { code: 'player', label: 'プレイヤー' }, { code: 'digimon', label: 'デジモン' }]}
                        value={
                          triggerConditions.some((c) => c.base === 'cond_attack_target_player') ? 'player'
                            : triggerConditions.some((c) => c.base === 'cond_attack_target_digimon') ? 'digimon' : ''
                        }
                        onChange={(v) => {
                          const rest = triggerConditions.filter((c) => c.base !== 'cond_attack_target_player' && c.base !== 'cond_attack_target_digimon');
                          const withNew = v === 'player' ? [...rest, { base: 'cond_attack_target_player' }]
                            : v === 'digimon' ? [...rest, { base: 'cond_attack_target_digimon' }]
                            : rest;
                          update('triggerConditions', withNew);
                        }}
                        accentColor="#2e7d32"
                      />
                    </div>
                  )}

                  {/* 「破棄」のときだけ［する］［される］を選ぶ（原因「効果で」＋原因の対象「自分」で保存。トリガーごとに原因を分けているときはそちらへ） */}
                  {currentTriggers.includes(DISCARD_TRIGGER_CODE) && (() => {
                    const byCode = perTriggerCauseOpen;
                    const cause = byCode ? (block.triggerCauseByCode || {})[DISCARD_TRIGGER_CODE] : block.destroyCause;
                    const causeSubj = byCode ? (block.triggerCauseSubjectByCode || {})[DISCARD_TRIGGER_CODE] : block.destroyCauseSubject;
                    // 画面で選んだ［する］［される］（block.discardMode）を優先する。未設定（読み込んだ直後）は原因から推し量る:
                    // 原因「効果で」＋原因の対象「自分」なら［する］（「このデジモンの効果で」＝self は［される］のまま。
                    // 以前は self も［する］にしていたため、原因選択で「効果で」を選ぶと既定の self で［する］に変わっていた）
                    const isDo = block.discardMode ? block.discardMode === 'do' : (cause === 'effect' && causeSubj === 'own');
                    const setDo = (doIt: boolean) => {
                      const subj = doIt ? (causeSubj === 'self' ? 'self' : 'own') : undefined;
                      const mode: 'do' | 'done' = doIt ? 'do' : 'done';
                      if (byCode) {
                        const cm: Record<string, CauseCodeT> = { ...(block.triggerCauseByCode || {}) };
                        const sm: Record<string, string> = { ...(block.triggerCauseSubjectByCode || {}) };
                        if (doIt) { cm[DISCARD_TRIGGER_CODE] = 'effect'; sm[DISCARD_TRIGGER_CODE] = subj!; }
                        else { delete cm[DISCARD_TRIGGER_CODE]; delete sm[DISCARD_TRIGGER_CODE]; }
                        onChange({ ...block, discardMode: mode, triggerCauseByCode: cm, triggerCauseSubjectByCode: sm });
                      } else {
                        onChange({ ...block, discardMode: mode, destroyCause: doIt ? 'effect' : undefined, destroyCauseSubject: subj });
                      }
                    };
                    return (
                      <div style={{ marginTop: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 11, color: '#666' }}>破棄:</span>
                          <ButtonGroup
                            options={[{ code: 'do', label: 'する（破棄したとき）' }, { code: 'done', label: 'される（破棄されたとき）' }]}
                            value={isDo ? 'do' : 'done'}
                            onChange={(v) => setDo(v === 'do')}
                            accentColor="#2e7d32"
                          />
                        </div>
                        <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                          {isDo
                            ? '発動主体の側が効果で破棄したとき（原因：効果で・原因の対象：自分 で保存。「このデジモンの効果で」なら下の原因の対象を「このデジモン」に）。何を破棄したかは発動主体（相手の手札・相手のデジモンの進化元 等）で選ぶ'
                            : 'カードが破棄されたとき。「効果で破棄されたとき」等は下の「原因選択」で足す'}
                        </div>
                        {/* どこから（場所）: 破棄元のゾーン（trigger_from）。複数選ぶとどれか（OR）。未選択＝場所を問わない。
                            「破棄」だけのトリガーで発動主体を「誰の・どこから」で選べるときは、そちらで選ぶのでここには出さない */}
                        {(() => {
                          const _sl = (block.triggerSubjects && block.triggerSubjects.length > 0) ? block.triggerSubjects : [block.triggerSubject || ''];
                          if (currentTriggers.length === 1 && readDiscardSubject(_sl.map((s) => s || ''), block.triggerFromZones)) return null;
                          const tf = block.triggerFromZones || [];
                          return (
                            <div style={{ marginTop: 4 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap' }}>
                                <span style={{ fontSize: 11, color: '#666', whiteSpace: 'nowrap' }}>どこから:</span>
                                <MultiButtonGroup
                                  options={DISCARD_TRIGGER_FROM_OPTIONS}
                                  values={tf}
                                  onToggle={(code, on) => {
                                    const next = on ? [...tf.filter((z) => z !== code), code] : tf.filter((z) => z !== code);
                                    const ordered = DISCARD_TRIGGER_FROM_OPTIONS.map((o) => o.code).filter((z) => next.includes(z));
                                    onChange({ ...block, triggerFromZones: ordered.length > 0 ? ordered : undefined, triggerFromZonesOp: undefined });
                                  }}
                                  accentColor="#2e7d32"
                                />
                              </div>
                              <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>未選択＝どこからでも／複数選ぶとどれか</div>
                              {tf.some((z) => DISCARD_TRIGGER_FROM_UNIMPLEMENTED.has(z)) && (
                                <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジンが対応しているのは「このカードがデッキから破棄されたとき」（デッキの上から破棄）だけです。セキュリティ・トラッシュからの破棄、他のカードのデッキからの破棄には反応しません</div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })()}

                  {/* 【リンク時】のときだけ、このカードが「リンクする側」か「リンクされる側」かを選べる。
                      「される側」は発動主体（own/other_own/opp）と組み合わせて「他の自分のデジモンが
                      リンクされたとき」等も表現できる（発動主体パネルは下にそのまま表示される） */}
                  {currentTriggers.some((t) => String(t || '').trim() === RETURNED_TRIGGER_CODE || String(t || '').trim() === 'when_deck_bounce') && (() => {
                    const rt = block.returnedTo || [];
                    return (
                      <div style={{ marginTop: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 11, color: '#666' }}>戻った先:</span>
                          <MultiButtonGroup
                            options={[{ code: 'hand', label: '手札' }, { code: 'deck', label: 'デッキ' }]}
                            values={rt}
                            onToggle={(code, on) => {
                              const next = (on ? [...rt.filter((z) => z !== code), code] : rt.filter((z) => z !== code)) as ('hand' | 'deck')[];
                              update('returnedTo', next.length > 0 ? (['hand', 'deck'] as const).filter((z) => next.includes(z)) : undefined);
                            }}
                            accentColor="#2e7d32"
                          />
                        </div>
                        <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                          両方なら手札とデッキを両方選ぶ。どこから戻ったか（自分のトラッシュ等）は下の発動主体の場所で選びます。エンジンは効果で手札/トラッシュ/セキュリティからデッキに戻したときに対応（手札に戻ったとき・オンラインの相手のカードは未対応）
                        </div>
                      </div>
                    );
                  })()}
                  {currentTriggers.some((t) => String(t || '').trim() === BLOCK_TRIGGER_CODE) && (
                    <div style={{ marginTop: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 11, color: '#666' }}>ブロック:</span>
                        <ButtonGroup
                          options={[{ code: 'blocker', label: 'する（ブロックしたとき）' }, { code: 'blocked', label: 'される（ブロックされたとき）' }]}
                          value={block.blockRole || 'blocker'}
                          onChange={(v) => update('blockRole', v === 'blocked' ? 'blocked' : 'blocker')}
                          accentColor="#2e7d32"
                        />
                      </div>
                      <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                        誰が（自分/相手/このデジモン等）は下の発動主体で選びます
                      </div>
                    </div>
                  )}
                  {currentTriggers.some((t) => LINK_TRIGGER_CODES.includes(t)) && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: '#666' }}>リンク:</span>
                      <ButtonGroup
                        options={[{ code: 'linker', label: 'リンクする' }, { code: 'target', label: 'リンクされる' }]}
                        value={block.linkRole || 'linker'}
                        onChange={(v) => update('linkRole', v === 'target' ? 'target' : 'linker')}
                        accentColor="#2e7d32"
                      />
                    </div>
                  )}

                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, marginTop: 6, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={otherTriggerOpen || hasOtherSelected}
                      onChange={(e) => setOtherTriggerOpen(e.target.checked)}
                    />
                    その他のトリガー
                  </label>
                  {(otherTriggerOpen || hasOtherSelected) && (
                    <div style={{ marginTop: 4 }}>
                      <SearchSelect
                        value=""
                        onChange={addTrigger}
                        options={toOpts(dict.triggers).filter((o) => !allFamilyCodes.has(o.value) && !currentTriggers.includes(o.value))}
                        allowFreeText
                      />
                      <InlineDictAdd kind="triggers" dict={dict} onRegistered={addTrigger} />
                    </div>
                  )}

                  {/* チップ表示は「その他のトリガー」で追加した分だけ（よく使うトリガーはボタン自体の
                      ハイライトで選択状態が分かるため、重複表示しない） */}
                  {currentTriggers.some((t) => !allFamilyCodes.has(t)) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                      {currentTriggers.filter((t) => !allFamilyCodes.has(t)).map((t) => {
                        const label = dict.triggers.find((d) => d.code === t)?.label || FAMILY_VARIANT_FALLBACK_LABELS[t] || t;
                        return (
                          <span key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', background: '#e0f7f1', border: '1px solid #93c693', borderRadius: 12, fontSize: 11 }}>
                            {label}
                            <button type="button" onClick={() => removeTrigger(t)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#c62828', fontWeight: 'bold', padding: 0, fontSize: 13, lineHeight: 1 }}>×</button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>

                {!perTriggerSubjectOpen && (
                <div className="field">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <label>発動主体</label>
                    {showRestActive && (
                      <>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'normal' }}>
                          <input type="checkbox" checked={isRest} onChange={(e) => setRestActiveState(e.target.checked ? 'rest' : null)} />
                          レスト状態
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'normal' }}>
                          <input type="checkbox" checked={isActive} onChange={(e) => setRestActiveState(e.target.checked ? 'active' : null)} />
                          アクティブ状態
                        </label>
                      </>
                    )}
                  </div>
                  {(() => {
                    const subjList = (block.triggerSubjects && block.triggerSubjects.length > 0) ? block.triggerSubjects : [block.triggerSubject || ''];
                    const setSubjList = (next: string[]) => onChange({ ...block, triggerSubjects: next.length > 1 ? next : undefined, triggerSubject: next[0] || '' });
                    // 発動主体OR機能は現状「破棄されたとき」（手札/進化元・テイマー下）でのみ
                    // エンジン対応済み（_resolveStepSubjectList・各反応スキャン関数）。
                    // それ以外のトリガーで使うと保存はできるが2件目以降は無視される
                    const orSupported = currentTriggers.includes('discard');
                    // 「破棄」トリガーだけのときは、発動主体を「誰の・どこから・種類」で選ぶ（読み取れない古い指定なら今までの選び方）
                    const _dState = (currentTriggers.length === 1 && currentTriggers[0] === DISCARD_TRIGGER_CODE)
                      ? readDiscardSubject(subjList.map((s) => s || ''), block.triggerFromZones) : null;
                    if (_dState) {
                      return (
                        <DiscardSubjectPicker who={_dState.who} zones={_dState.zones} type={_dState.type}
                          onChange={(w, z, t) => {
                            const { subjects, fromZones } = composeDiscardSubject(w, z, t);
                            onChange({ ...block, triggerSubjects: subjects.length > 1 ? subjects : undefined, triggerSubject: subjects[0] || '',
                              triggerFromZones: fromZones.length > 0 ? fromZones : undefined, triggerFromZonesOp: undefined });
                          }} />
                      );
                    }
                    return (
                      <>
                        {subjList.map((subj, si) => (
                          <div key={si} style={{ marginTop: si === 0 ? 0 : 6 }}>
                            {si > 0 && <div style={{ fontSize: 11, color: '#946200', fontWeight: 'bold', margin: '4px 0' }}>OR（または）</div>}
                            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4 }}>
                              <div style={{ flex: 1 }}>
                                <TriggerSubjectStagedPicker
                                  subject={subj}
                                  onChange={(next) => { const c = subjList.slice(); c[si] = next; setSubjList(c); }}
                                  hasFromZones={triggerHasFromZones}
                                  suppressTypeButtons={allTriggersTypeless}
                                  zoneIncreaseValue={si === 0 && isZoneIncreaseTrigger ? (block.zoneIncrease || []) : undefined}
                                  onZoneAndSubjectChange={si === 0 && isZoneIncreaseTrigger ? (nextSubject, nextZone) => onChange({ ...block, triggerSubject: nextSubject, zoneIncrease: nextZone, triggerSubjects: undefined }) : undefined}
                                  extraZoneOptions={isZoneIncreaseTrigger ? ZONE_INCREASE_EXTRA_OPTIONS : undefined}
                                  showEvoSourceL1={currentTriggers.includes(DISCARD_TRIGGER_CODE)}
                                />
                              </div>
                              {subjList.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => setSubjList(subjList.filter((_, idx) => idx !== si))}
                                  style={{ border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11, marginTop: 4 }}
                                >
                                  ✕
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                        {!isZoneIncreaseTrigger && (
                          <button
                            type="button"
                            onClick={() => setSubjList([...subjList, ''])}
                            style={{ marginTop: 6, padding: '2px 8px', border: '1px dashed #946200', background: 'white', color: '#946200', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                          >
                            + 発動主体を追加（OR）
                          </button>
                        )}
                        {subjList.length > 1 && !orSupported && (
                          <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ このトリガーでは発動主体のOR設定はエンジン未対応です（保存はできますが2件目以降は無視されます）</div>
                        )}
                      </>
                    );
                  })()}
                  {/* 「下」のときだけ、積まれているカードの種別で絞り込める
                      （例:「自分のテイマーの下のデジモンカードが破棄されたとき」）。
                      本体/指定なしを指しているとき（位置未選択）はL2選択自体が種別を兼ねるため出さない。 */}
                  {rawTriggerSubject.pos !== '' && (
                    <div style={{ marginTop: 4 }}>
                      <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>下のカード種別:</span>
                      <ButtonGroup
                        options={STACK_CARD_TYPE_OPTS}
                        value={triggerConditions.find((c) => c.base === 'cond_type')?.value || ''}
                        onChange={(v) => {
                          const rest = triggerConditions.filter((c) => c.base !== 'cond_type');
                          update('triggerConditions', v ? [...rest, { base: 'cond_type', value: v }] : rest);
                        }}
                        accentColor="#2e7d32"
                      />
                    </div>
                  )}
                  {/* 🂠 裏表:「破棄されたとき」(discard/when_evo_discard)等、場所指定フラグ付き
                      トリガー専用。裏向き/表向きのカードのみに反応を絞り込める */}
                  {triggerHasFromZones && (() => {
                    const _tfFaceVal = (() => {
                      const p = triggerConditions.find((c) => c.base === 'cond_face_down' || c.base === 'cond_face_up');
                      return p ? (p.base === 'cond_face_down' ? 'down' : 'up') : '';
                    })();
                    return (
                      <div style={{ marginTop: 4 }}>
                        <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>🂠 裏表:</span>
                        <ButtonGroup
                          options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                          value={_tfFaceVal}
                          onChange={(v) => {
                            const next = triggerConditions.filter((c) => c.base !== 'cond_face_down' && c.base !== 'cond_face_up');
                            if (v === 'down') next.push({ base: 'cond_face_down' });
                            else if (v === 'up') next.push({ base: 'cond_face_up' });
                            update('triggerConditions', next);
                          }}
                          accentColor="#2e7d32"
                        />
                      </div>
                    );
                  })()}
                </div>
                )}
              </div>
            );
          })()}

          {/* ☑ 原因選択: どのトリガーでも使える汎用の「原因」（バトルで/効果で + 原因の対象）。
              「誰が（消滅/破棄等）したか」は発動主体(triggerSubject/triggerSubjectByCode)で
              表現するので、こちらは「何が原因で（誰によって）発生したか」を表す。
              例:「このデジモンがバトルで相手のデジモンを消滅させたとき」
                → 発動主体=相手、原因=バトルで、原因の対象=このデジモン
              現状 on_destroy（消滅）/ when_evo_discard（進化元・テイマーの下の破棄）で
              動作する。それ以外のトリガーでは原因情報が無いため「原因なし」扱いになる。
              「🔀 トリガーごとに原因を分ける」がONのときは、上のトリガーごとの原因欄が
              優先されるためこちらは非表示にする（二重編集を避ける） */}
          {!perTriggerCauseOpen && (
          <>
          <label style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
            marginTop: 10, fontWeight: 'bold', fontSize: 12, color: '#1a5a1a',
          }}>
            <input
              type="checkbox"
              checked={!!block.destroyCause}
              onChange={(e) => {
                // 原因の対象は画面の初期表示（このデジモン）と同じ値を保存する（未設定はエンジンでは「誰の原因でも」になるため）
                if (e.target.checked) onChange({ ...block, destroyCause: 'effect', destroyCauseSubject: block.destroyCauseSubject || 'self' });
                else onChange({ ...block, destroyCause: undefined, destroyCauseSubject: undefined });
              }}
            />
            ☑ 原因選択（バトルで/効果で/〜以外で・トリガーが発生した原因を絞り込む）
          </label>
          {block.destroyCause && (
            <div style={{ marginTop: 6 }}>
              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>原因</div>
              <CauseToggle value={block.destroyCause} onChange={(v) => { if (v) update('destroyCause', v); }} accentColor="#1a5a1a" />
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>
                  原因の対象
                  <span title="バトルで消滅した場合、通常の勝敗（相打ち/道連れ含む）なら「このデジモン」は実際に勝ったカードまで正確に判定されます。ただし【衝突】の自滅やセキュリティデジモンとのバトルなど一部の特殊ケースでは「自分」と同じ扱いになります">ℹ️</span>
                </div>
                <ButtonGroup
                  options={[{ code: '__none', label: '指定なし' }, { code: 'self', label: 'このデジモン' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'both', label: '両方' }]}
                  value={block.destroyCauseSubject || '__none'}
                  onChange={(v) => update('destroyCauseSubject', v === '__none' ? undefined : v)}
                  accentColor="#1a5a1a"
                />
              </div>
              {/* 原因〔バトルで〕: 相打ちは除く（cause_survived。P-090「バトルで相手のデジモンだけを消滅させたとき」） */}
              {block.destroyCause === 'battle' && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, cursor: 'pointer', fontSize: 11, color: block.destroyCauseSurvived ? '#1a5a1a' : '#555', fontWeight: block.destroyCauseSurvived ? 'bold' : 'normal' }}>
                  <input
                    type="checkbox"
                    checked={!!block.destroyCauseSurvived}
                    onChange={(e) => update('destroyCauseSurvived', e.target.checked || undefined)}
                  />
                  ☑ 相打ちは除く（相手のデジモンだけが消滅したとき）
                </label>
              )}
              {/* 原因の「どの効果で」: キーワード（≪デジバースト≫等）／タイミング（【メイン】等）で原因の効果を絞り込む。
                  例: P-032「このデジモンが発揮した【デジバースト】で」= 効果で＋このデジモン＋キーワード「デジバースト」 */}
              {block.destroyCause.replace(/^not_/, '') === 'effect' && (() => {
                const ce = block.destroyCauseEffect || {};
                const setCe = (patch: { keyword?: string; trigger?: string }) => {
                  const next = { ...ce, ...patch };
                  if (!next.keyword) delete next.keyword;
                  if (!next.trigger) delete next.trigger;
                  update('destroyCauseEffect', next.keyword || next.trigger ? next : undefined);
                };
                return (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>どの効果で（指定なし＝どの効果でも）</div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: 10, color: '#666' }}>キーワード:</span>
                      <div style={{ width: 200 }}>
                        <SearchSelect
                          value={ce.keyword || ''}
                          onChange={(v) => setCe({ keyword: v || undefined })}
                          options={[{ value: '', label: '指定なし' }, ...CAUSE_EFFECT_EXTRA_KEYWORDS.map((k) => ({ value: k.code, label: '≪' + k.label + '≫' })), ...dict.keywords.map((k) => ({ value: k.code, label: '≪' + k.label + '≫' }))]}
                          placeholder="指定なし"
                        />
                      </div>
                      <span style={{ fontSize: 10, color: '#666' }}>タイミング:</span>
                      <div style={{ width: 200 }}>
                        <SearchSelect
                          value={ce.trigger || ''}
                          onChange={(v) => setCe({ trigger: v || undefined })}
                          options={[{ value: '', label: '指定なし' }, ...dict.triggers.map((t) => ({ value: t.code, label: t.label }))]}
                          placeholder="指定なし"
                        />
                      </div>
                    </div>
                    {(ce.keyword || ce.trigger) && (
                      <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジンが「どの効果で」を記録しているのは、≪デジバースト≫で進化元を破棄したときだけです</div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
          </>
          )}

          {/* ☑ 条件を設定する（トリガー条件） */}
          <label style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
            marginTop: 10, fontWeight: 'bold', fontSize: 12, color: '#1a5a1a',
          }}>
            <input
              type="checkbox"
              checked={triggerCondsOpen}
              onChange={(e) => {
                setTriggerCondsOpen(e.target.checked);
                if (!e.target.checked && (triggerConditions.some((c) => !isTriggerTimingCond(c.base)) || (block.triggerConditionsChain && block.triggerConditionsChain.length > 0))) {
                  // 発動ターン（cond_during_own_turn等・「発動ターン」欄が別途管理）は
                  // このチェックボックスの対象外なので残す
                  onChange({ ...block, triggerConditions: triggerConditions.filter((c) => isTriggerTimingCond(c.base)), triggerConditionsChain: [] });
                }
              }}
            />
            ☑ 条件を設定する（トリガー条件・発火元カードへのフィルタ）
          </label>
          {triggerCondsOpen && (
            <div style={{ marginTop: 6 }}>
              <ConditionChainField
                chain={block.triggerConditionsChain}
                legacyPairs={[]}
                onChainChange={(next) => onChange({ ...block, triggerConditionsChain: next })}
                dict={dict}
                titleBase="トリガー条件"
                theme="trigger"
                extraProps={{ defaultSubject: '', sameAsTargetSubject: targetBaseToCondSubject(block.target), attackContextActive: isAttackTrigger }}
                commonConditions={triggerConditions.filter((c) => !isTriggerTimingCond(c.base))}
                onCommonConditionsChange={(next) => onChange({
                  ...block,
                  triggerConditions: [...triggerConditions.filter((c) => isTriggerTimingCond(c.base)), ...next],
                })}
              />
            </div>
          )}
        </div>
        )}

        {/* === ≪デジバーストN≫（キーワード効果欄の「≪デジバースト≫」で付けたもの）。
            「以下の効果」はこのブロックのアクション欄。保存時に cost の先頭へ cost_digiburst を置く === */}
        {!compact && block.digiburst !== undefined && block.trigger !== 'passive' && (
          <div style={{ gridColumn: '1 / span 2', marginTop: 8, padding: 8, background: '#f3e8fd', border: '2px solid #c39bf0', borderRadius: 6, fontSize: 12, color: '#5e2a8a' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <b>🔑 ≪デジバースト</b>
              <input
                type="number" min={1}
                value={String(block.digiburst)}
                onChange={(e) => onChange({ ...block, digiburst: e.target.value === '' ? '' : Number(e.target.value) })}
                style={{ width: 50, padding: '2px 4px', border: '1px solid #c39bf0', borderRadius: 3, fontSize: 12 }}
              />
              <b>≫</b>
              <button
                type="button"
                onClick={() => onChange({ ...block, digiburst: undefined })}
                style={{ marginLeft: 'auto', padding: '2px 8px', borderRadius: 5, border: '1px solid #d33', background: 'white', color: '#d33', cursor: 'pointer', fontSize: 11 }}
              >
                デジバーストを外す
              </button>
            </div>
            <div style={{ fontSize: 11, marginTop: 4 }}>
              このデジモンの進化元を{String(block.digiburst || 'N')}枚破棄することで、<b>以下の効果</b>を発揮する。
              「以下の効果」は、下のアクション欄（対象・値など）でそのまま設定してください。タイミング（【メイン】等）は上のトリガーで選びます。
            </div>
          </div>
        )}

        {/* === 💰 コスト（トリガー/アクションの間に独立配置。コストを伴う効果が多いため
            折りたたみトグルで表示/非表示できるようにする。効果1・代替アクション（その後/
            OR/AND）とも同じCostListEditorを使い回す） === */}
        {!compact && !COST_REDUCTION_TRIGGERS.has(block.trigger) && block.trigger !== 'passive' && (
        <details className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }} open={costs.length > 0}>
          <summary style={{ cursor: 'pointer', fontWeight: 'bold', padding: '4px 0', color: '#b76e00' }}>
            💰 コスト（「〇〇することで」発動）{costs.length > 0 ? ` (${costs.length})` : ''}
          </summary>
          <CostListEditor
            dict={dict}
            costs={costs}
            updateCost={updateCost}
            addCost={addCost}
            removeCost={removeCost}
            labelSuffix="（外側）"
          />
          {/* コストを払ったあとで判定する条件（「〜することで、〜なら、〜する」の「〜なら」）→ step.post_cost_condition */}
          <div style={{ marginTop: 8, padding: 8, border: '1px dashed #e0b060', borderRadius: 6, background: '#fffaf0' }}>
            <div style={{ fontWeight: 'bold', fontSize: 12, color: '#b76e00', marginBottom: 2 }}>
              ⏩ コストを払ったあとの条件（「〜することで、〜なら」の「〜なら」）{(block.postCostConditions || []).length > 0 ? ` (${(block.postCostConditions || []).length})` : ''}
            </div>
            <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>
              コストを支払い終えてから判定します。満たさなければ効果本体だけ行いません（コストは支払ったまま）。
              発動条件（🎯）はコストより前に判定されるため、「相手のターンでもコストは払える」効果はこちらを使います
              （例: プルートモン「手札1枚を破棄することで、自分のターンなら、〜登場できる」→ 自分のターン中）
            </div>
            <ConditionsHybridEditor
              conditions={block.postCostConditions || []}
              onChange={(next) => onChange({ ...block, postCostConditions: next })}
              dict={dict}
              title="コスト後の条件"
              hint="（複数指定時はAND）"
              theme="action"
              defaultSubject=""
              otherOpen={pccOtherOpen}
              onOtherOpenChange={setPccOtherOpen}
            />
          </div>
        </details>
        )}

        {/* === ⚡ アクショングループ ===（コスト軽減・キーワード効果トリガーはアクション不要のため
            丸ごと非表示。条件・～ごとに は💰バナー側に埋め込み済み・キーワードは対象/条件が無い） */}
        {!COST_REDUCTION_TRIGGERS.has(block.trigger) && block.trigger !== 'passive' && (
        <div style={{
          gridColumn: '1 / span 2',
          padding: 10,
          background: '#eff5fd',
          border: '2px solid #b9c8e0',
          borderRadius: 6,
        }}>
          <div style={{ fontWeight: 'bold', fontSize: 13, color: '#1976d2', marginBottom: 8 }}>
            ⚡ アクション（何をするか）
          </div>

          {/* 強制 / 任意 + 演出タイプ: 「〜できる」効果は optional をONにする。ONの間、発動前に
              「発動しますか？」の確認ダイアログが入る。アクション選択前から常に表示する
              （枠色は削除。演出タイプはこの行に統合）。
              強制/任意は効果1・代替アクションとも編集中の効果に対して個別に設定できる
              （例:「DP+3000し、その後そのデジモンでアタックできる」で、DP+3000（効果1）は
              強制のまま、その後のアタック（効果2）だけ任意にする、という使い方）。
              ただし現状、確認ダイアログはブロック全体でまとめて1回しか出せないため、
              代替アクション側だけ任意にしても実際の挙動には反映されない
              （JSON上は正しく区別して保存されるが、エンジン側の対応が別途必要）。
              演出タイプは効果1専用のまま（代替アクションには無い概念） */}
          {block.trigger !== 'alt_evolve' && block.trigger !== BURST_EVOLVE_TRIGGER && !FUSION_EVOLVE_TRIGGERS.has(block.trigger) && (
            <div style={{ marginBottom: 8, display: 'flex', flexDirection: 'row', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap' }}>
              <div>
                <ButtonGroup
                  options={[{ code: 'forced', label: '強制' }, { code: 'optional', label: '任意' }, { code: 'opponent', label: '任意（相手が選ぶ）' }]}
                  value={effectOptionalBy === 'opponent' ? 'opponent' : effectOptional ? 'optional' : 'forced'}
                  onChange={(v) => updateEffect({ optional: v === 'optional', optionalBy: v === 'opponent' ? 'opponent' : undefined })}
                  accentColor="#2e7d32"
                />
                {/* 「相手は〜できる」（ルーチェモン BT18-034）: するかどうかを相手が選ぶ。JSONでは optional_by:'opponent' */}
                {effectOptionalBy === 'opponent' && (
                  <div style={{ fontSize: 11, color: '#555', marginTop: 2, maxWidth: 560 }}>
                    「相手は〜できる」: するかどうかと、どのカードにするかを相手が選びます。「この効果で〜しなかったなら」は、
                    次の効果の発動条件を〔参照〕→〔直前の効果〕→〔完全一致〕0枚 にします
                    <div style={{ color: '#888' }}>テイマーも選べるのは「消滅」のときだけです</div>
                  </div>
                )}
                {isEditingAlt && effectOptionalBy !== 'opponent' && (
                  <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                    ⚠この効果だけ独立して確認ダイアログを出す対応はエンジン未実装です（保存はできますが動作しません）
                  </div>
                )}
              </div>
              {!isEditingAlt && (
                <div>
                  <label style={{ fontSize: 11, color: '#666' }}>✨ 演出タイプ（空欄ならアクションコードから自動推測）</label>
                  <select value={block.visualType || ''} onChange={(e) => update('visualType', e.target.value)}>
                    <option value="">（自動推測）</option>
                    <option value="数値ポップアップ">数値ポップアップ</option>
                    <option value="消滅演出">消滅演出</option>
                    <option value="ドロー演出">ドロー演出</option>
                    <option value="カード登場">カード登場</option>
                    <option value="カード移動">カード移動</option>
                    <option value="状態付与演出">状態付与演出</option>
                    <option value="Sアタック+">Sアタック+</option>
                    <option value="ジョグレス進化">ジョグレス進化</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* 効果発動ポップアップの表示テキスト: 空欄なら効果テキストから自動抽出にフォールバック。
              強制効果のみ「表示しない」を選べる（任意効果は確認ダイアログが必須のため対象外）。
              強制/任意ボタンと同様、アクション選択前から常に表示する */}
          {block.trigger !== 'alt_evolve' && block.trigger !== BURST_EVOLVE_TRIGGER && !FUSION_EVOLVE_TRIGGERS.has(block.trigger) && (
            <div className="field" style={{ marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <label>💬 効果発動ポップアップの表示テキスト{isEditingAlt ? '（効果' + (editingEffect + 1) + '：この効果に進むときに表示。空欄なら表示しない）' : '（空欄なら効果テキストから自動抽出）'}</label>
                {!block.optional && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={!!block.noAnnounce}
                      onChange={(e) => update('noAnnounce', e.target.checked)}
                    />
                    表示しない
                  </label>
                )}
                {isEditingAlt && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={!!editingAlt!.displaySame}
                      onChange={(e) => updateEffect(e.target.checked ? { displaySame: true, displayText: undefined } : { displaySame: undefined })}
                    />
                    効果1と同じ（ポップアップは効果1の1回だけ）
                  </label>
                )}
              </div>
              {!block.noAnnounce && isEditingAlt && editingAlt!.displaySame && (
                <div style={{ fontSize: 12, color: '#888', background: '#f5f5f5', border: '1px dashed #ccc', borderRadius: 4, padding: '6px 8px', whiteSpace: 'pre-wrap' }}>
                  {block.displayText ? '効果1の表示テキスト: ' + block.displayText : '効果1の表示テキスト（空欄＝効果テキストから自動抽出）'}
                </div>
              )}
              {!block.noAnnounce && !(isEditingAlt && editingAlt!.displaySame) && (
                <textarea
                  // 効果2以降を編集中ならその効果の表示テキスト（効果1とは別に持つ）
                  value={(isEditingAlt ? editingAlt!.displayText : block.displayText) || ''}
                  onChange={(e) => { if (isEditingAlt) updateEffect({ displayText: e.target.value }); else update('displayText', e.target.value); }}
                  rows={2}
                  placeholder="例: このデジモンは、進化元を持たない相手のデジモンにはブロックされない。"
                />
              )}
            </div>
          )}

          {block.trigger === 'alt_evolve' ? (
            <div style={{ fontSize: 11, color: '#888' }}>
              🔄 代替進化トリガーはアクション不要です（進化コストは上の🔄バナー内に入力済み）。
            </div>
          ) : block.trigger === BURST_EVOLVE_TRIGGER ? (
            <div style={{ fontSize: 11, color: '#888' }}>
              🔥 バースト進化トリガーはアクション不要です（進化条件は下の🎯発動条件欄に入力済み）。
            </div>
          ) : FUSION_EVOLVE_TRIGGERS.has(block.trigger) ? (
            <div style={{ fontSize: 11, color: '#888' }}>
              🧬 アプ合体/ジョグレス進化トリガーはアクション不要です（素材候補・進化コストは上の🧬バナー内に入力済み）。
            </div>
          ) : COST_REDUCTION_TRIGGERS.has(block.trigger) ? (
            <div style={{ fontSize: 11, color: '#888' }}>
              💰 コスト軽減トリガーはアクション不要です（軽減量は上の💰バナー内に入力済み）。
            </div>
          ) : (() => {
          // アクションのグループ表示処理（_top/_bottom/_select 系を1エントリに）
          // ※ effectAction/effectValue = 編集中の効果（効果1=block自身 / 効果2以降=altActions[i]）
          const { options: rawActionDisplayOptions, flaggedBases, autoGroupBases } = buildActionDisplay(dict.actions);
          // よく使うボタン（COMMON_ACTIONS／レスト等のできない形／破棄／〇〇に置く）で
          // 既に選べるアクションは「その他のアクション」の候補から除外する（二重掲載を避ける）。
          // ※ DOABLE_TO_CANT_LIVE には redirect_attack のように COMMON_ACTIONS ボタンを持たない
          // （その他のアクションのみから選ぶ）コードも辞書経由で登録されうるため、実際に
          // ボタンとして存在するコードのできない形だけを除外対象にする
          const _cantButtonDoableCodes = COMMON_ACTIONS.map((a) => a.code).filter((c) => !!DOABLE_TO_CANT_LIVE[c]);
          const _cantButtonCantCodes = new Set(_cantButtonDoableCodes.map((c) => DOABLE_TO_CANT_LIVE[c]));
          const _buttonReachableCodes = new Set<string>([
            ...COMMON_ACTIONS.map((a) => a.code),
            ..._cantButtonDoableCodes,
            ..._cantButtonDoableCodes.map((c) => DOABLE_TO_CANT_LIVE[c]),
            'cant_attack_block',
            ...OPEN_ACTION_CODES,
            ...DISCARD_ACTION_CODES,
            ...PLACE_ACTION_CODES,
            ...SUMMON_KIND_CODES,
          ]);
          const actionDisplayOptions = rawActionDisplayOptions.filter((o) => !_buttonReachableCodes.has(o.value));
          const curVariant = getActionVariant(effectAction);
          // 現在 effectAction が「位置バリアント表示」の対象か判定
          // ケースA: effectAction がフラグ付き base そのもの（例: "security_trash"）
          const isFlaggedBaseDirect = flaggedBases.has(effectAction);

          // 表示用 value 正規化
          // - フラグ付き base 直: そのまま
          // - suffix 付き: 自動グループ化なら代表 code（autoGroupBases）、フラグ付き base なら base コード
          const normalizedActionValue = (() => {
            if (effectAction === 'choose_effect') return 'negate';
            // 移動（育成エリアへ）は「移動」（battle_area_make）の📍移動先の切り替えなので、プルダウンは「移動」のまま
            if (effectAction === 'move_to_breed') return 'battle_area_make';
            if (isFlaggedBaseDirect) return effectAction;
            if (curVariant && flaggedBases.has(curVariant.base)) return curVariant.base;
            if (curVariant && autoGroupBases.has(curVariant.base)) return curVariant.base + '_top'; // 代表
            return effectAction;
          })();

          // その他のアクションのプルダウン: 既にアクションがあれば追加（下にチップで並ぶ）、無ければ効果1のアクションにする
          function onOtherActionPick(newCode: string) {
            if (!newCode) return;
            const code = flaggedBases.has(newCode) ? newCode + '_top' : newCode;
            if (isEditingAlt && editingAlt && editingAlt.action && editingAlt.action !== code) {
              if (toggleMultiAction(code)) return;
            }
            if (!isEditingAlt && block.action && block.action !== code) {
              const d = CANT_TO_DOABLE_LIVE[code] || code;
              if (DOABLE_TO_CANT_LIVE[d] && selectedSet.length > 0 && bundleAlts.length === 0) {
                if (!selectedSet.includes(d)) toggleCantAction(d);
                return;
              }
              if (toggleMultiAction(code)) return;
            }
            onActionPulldownChange(newCode);
          }
          function onActionPulldownChange(newCode: string) {
            const newIsFlaggedBase = flaggedBases.has(newCode);
            const newV = getActionVariant(newCode);
            const cur = effectAction;
            const curV = getActionVariant(cur);

            // 同じ base なら何もしない（バリアント保持）
            const newBase = newIsFlaggedBase ? newCode : (newV ? newV.base : null);
            const curBase = curV ? curV.base : (flaggedBases.has(cur) ? cur : null);
            if (newBase && curBase && newBase === curBase) return;

            // フラグ付き base を新規選択 → デフォルト _top を付与
            if (newIsFlaggedBase) {
              changeEffectAction(newCode + '_top');
              return;
            }
            // 自動グループ化の代表 code (newCode = base + '_top')
            changeEffectAction(newCode);
          }

          // 破棄（DISCARD_ZONE_MAP）: コスト側(CostListEditor)と全く同じ「場所ごとに実アクション
          // コードを切り替える」仕組みを効果1/代替アクションでも使えるようにする。
          // 辞書のhasPositionVariantフラグには頼らず、コスト側と同じくこのエディタ内で
          // 完結したハードコード機構として扱う（対象欄右側の位置・裏表UIは showEffectPosition/
          // showEffectFace が effectIsDiscardActive を除外しているため二重表示にならない）。
          // 「その他アクション」で辞書の discard（破棄する。エンジン未実装のプレースホルダー）
          // を選んだ直後（まだ場所未選択）も、この📥場所パネルを表示する入り口として扱う
          const discardZoneBases = new Set(DISCARD_ZONE_MAP.map((z) => getActionVariant(z.action)?.base || z.action));
          const effectActionBase = getActionVariant(effectAction || '')?.base || (effectAction || '');
          const isDiscardActive = discardZoneBases.has(effectActionBase) || effectAction === 'discard';
          const activeDiscardZone = DISCARD_ZONE_MAP.find((z) => {
            if ((getActionVariant(z.action)?.base || z.action) !== effectActionBase) return false;
            if (z.target !== undefined && splitStackSuffix((effectTarget || '').split(':')[0]).base !== z.target) return false;
            return true;
          })?.code || '';

          // 〇〇に置く: 置き場所（テイマー/進化元/セキュリティ/バトルエリア）は対象欄の選択だけで
          // 決まる（remapPlaceActionForTarget）。「〇〇に置く」クイックボタンはセキュリティ配置を
          // 既定値として place モードに入るための入口として残す
          const isPlaceActive = PLACE_ACTION_CODES.has(effectAction || '');

          // レスト/アクティブ/進化/アタック/ブロックの5ボタンは複数選択できる（例:
          // アタック＋ブロックを両方押す）。1つだけ選んでいるときは「する/できない」を
          // 選べるが、2つ以上選んでいるときは「する」（=複数の行動を同時に強制する、の意味に
          // なってしまい成立しない）が無く「できない」だけになる。
          // selectedSet=現在選ばれている項目一覧、mode=する/できないのどちらか
          // （effectActionが単一cant_X、またはcant_attack_block、またはAND altActionsで
          // 複数のcant_Xが積まれている状態から復元する。altActionsはブロック単位の概念のため、
          // 代替アクション編集中は自分の1件のみを見る）
          const { selectedSet, mode } = (() => {
            // 「アタックされない」（cant_be_attacked）＝アタックボタンの［されない］
            if (effectAction === CANT_BE_ATTACKED) return { selectedSet: ['attack'], mode: 'notbe' as const };
            if (isEditingAlt) {
              if (DOABLE_TO_CANT_LIVE[effectAction]) return { selectedSet: [effectAction], mode: 'do' as const };
              if (effectAction === 'cant_attack_block') return { selectedSet: ['attack', 'force_block'], mode: 'cant' as const };
              const d = CANT_TO_DOABLE_LIVE[effectAction];
              return d ? { selectedSet: [d], mode: 'cant' as const } : { selectedSet: [] as string[], mode: 'do' as const };
            }
            if (DOABLE_TO_CANT_LIVE[effectAction]) return { selectedSet: [effectAction], mode: 'do' as const };
            if (effectAction === 'cant_attack_block') return { selectedSet: ['attack', 'force_block'], mode: 'cant' as const };
            const primary = CANT_TO_DOABLE_LIVE[effectAction];
            if (primary) {
              const set = [primary];
              if ((block.altActionsOp || 'or') === 'and') {
                (block.altActions || []).forEach((a) => {
                  const d = CANT_TO_DOABLE_LIVE[a.action || ''];
                  if (d && !set.includes(d)) set.push(d);
                });
              }
              return { selectedSet: set, mode: 'cant' as const };
            }
            return { selectedSet: [] as string[], mode: 'do' as const };
          })();
          // selectedSet/modeをblockへ書き戻す（1件なら単一アクション（する/できない）、
          // attack+blockの2件だけなら既存のcant_attack_blockに集約、それ以外の2件以上は
          // 常に「できない」として AND altActions（same_target）で表現）
          function applyCantSelection(nextSet: string[], nextModeIn: 'do' | 'cant' | 'notbe') {
            // ［されない］はアタック1つだけを選んでいるときの選択肢（それ以外は「できない」扱い）
            const _notBe = nextModeIn === 'notbe' && nextSet.length === 1 && nextSet[0] === 'attack';
            const nextMode: 'do' | 'cant' = nextModeIn === 'notbe' ? 'cant' : nextModeIn;
            if (_notBe) {
              if (isEditingAlt) { updateEffect({ action: CANT_BE_ATTACKED, value: undefined }); return; }
              const _ua = altActions.filter((a) => !(a.target === 'same_target' && CANT_TO_DOABLE_LIVE[a.action || ''] && !a.thenBreak));
              onChange({ ...block, action: CANT_BE_ATTACKED, value: undefined, ...(_ua.length > 0 ? { altActions: _ua, altActionsOp: block.altActionsOp } : { altActions: [] as AltAction[], altActionsOp: undefined }) });
              return;
            }
            if (isEditingAlt) {
              // 全部外した → アクション未選択に戻す（DP-を押し直しても外れなかった。12/12）
              if (nextSet.length === 0) { updateEffect({ action: '', value: undefined }); return; }
              // 代替アクション（効果2以降）はaltActionsを持たないため、複数選択は
              // {アタック,ブロック}の2件のみ既存のcant_attack_blockで表現できる。
              // それ以外の2件以上は表現できないため、最後にクリックした1件のみ反映する
              if (nextSet.length === 2 && nextSet.includes('attack') && nextSet.includes('force_block')) {
                updateEffect({ action: 'cant_attack_block' });
                return;
              }
              const last = nextSet[nextSet.length - 1];
              // 「できない」に切り替える際は数値入力欄自体が不要になるため value を破棄する
              updateEffect({ action: nextMode === 'cant' ? DOABLE_TO_CANT_LIVE[last] : last, value: nextMode === 'cant' ? undefined : editingAlt!.value });
              return;
            }
            // この複数選択が自動で作った効果2以降（同じ対象への「できない」）だけを外し、ユーザーが作った効果2以降は残す
            // （以前はアクションを選び直すと効果2以降が全部消えていた）
            const _userAlts = altActions.filter((a) => !(a.target === 'same_target' && CANT_TO_DOABLE_LIVE[a.action || ''] && !a.thenBreak));
            const _keepAlts = _userAlts.length > 0 ? { altActions: _userAlts, altActionsOp: block.altActionsOp } : { altActions: [] as AltAction[], altActionsOp: undefined };
            if (nextSet.length === 0) {
              onChange({ ...block, action: '', ..._keepAlts });
              return;
            }
            if (nextSet.length === 1) {
              const code = nextMode === 'cant' ? DOABLE_TO_CANT_LIVE[nextSet[0]] : nextSet[0];
              onChange({ ...block, action: code, value: nextMode === 'cant' ? undefined : block.value, ..._keepAlts });
              return;
            }
            // 2件以上は常に「できない」
            if (nextSet.length === 2 && nextSet.includes('attack') && nextSet.includes('force_block')) {
              onChange({ ...block, action: 'cant_attack_block', value: undefined, ..._keepAlts });
              return;
            }
            const [first, ...rest] = nextSet;
            onChange({
              ...block,
              action: DOABLE_TO_CANT_LIVE[first],
              value: undefined,
              altActions: [...rest.map((k) => ({ action: DOABLE_TO_CANT_LIVE[k], target: 'same_target' } as AltAction)), ..._userAlts],
              altActionsOp: 'and',
            });
          }
          // ===== 効果1の複数選択（ボタンを複数押す／その他のアクションで追加する） =====
          // 1つめ＝効果1のアクション、2つめ以降＝効果1にまとめる効果（bundle。AND の alt_actions）。
          // 「できない」にできるアクションだけを選んでいるときは従来どおり「できない」の複数選択
          // 効果1が「できない」以外（例: キーワード付与）のときは、同じ対象の「できない」（bundle なしで保存されたもの）も
          // 効果1にまとめた効果として扱う（P-135: キーワード付与＋アタックできない。開き直すとどこにも出なかった）
          const _primaryIsCant = !!CANT_TO_DOABLE_LIVE[block.action || ''] || block.action === 'cant_attack_block' || block.action === CANT_BE_ATTACKED;
          // 効果2以降のアクションの複数選択: 編集中の効果のすぐ後ろに続く「直前の効果の設定を引き継ぐ」（inheritPrev）効果を、
          // この効果にまとめたアクションとして扱う（対象・対象の条件・期間・発動条件は編集中の効果と同じ。BT27-029・BT27-033）
          const _curAltIdx = isEditingAlt ? editingEffect - 1 : -1;
          const altFollowers: { a: AltAction; i: number }[] = (() => {
            if (!isEditingAlt) return [];
            const r: { a: AltAction; i: number }[] = [];
            for (let k = _curAltIdx + 1; k < altActions.length; k++) { const a = altActions[k]; if (!a || !a.inheritPrev) break; r.push({ a, i: k }); }
            return r;
          })();
          const bundleAlts = isEditingAlt ? altFollowers : altActions.map((a, i) => ({ a, i })).filter(({ a, i }) => i < leadBundleCount && (a.bundle || !_primaryIsCant));
          // まとめた効果のアクションがボタン code に当たるか（「できない」形もそのボタン）
          const bundleMatches = (a: AltAction, code: string) => a.action === code || CANT_TO_DOABLE_LIVE[a.action || ''] === code;
          const bundleBlocked = !isEditingAlt && altActions.length > leadBundleCount && (block.altActionsOp || 'or') !== 'and';
          // 先頭のアクションと対象を分けるべきか: 先頭が対象を取らない（リカバリー等）／先頭の対象がセキュリティ・手札・デッキ等で、
          // 足すアクションの対象にならない（「セキュリティを破棄し、このデジモンをアクティブにする」EX10-060）
          const needsSeparateTarget = (headAction: string | undefined, headTarget: string | undefined, code: string) =>
            !BUNDLE_VALUE_ONLY.has(code)
            && (bundleNeedsOwnTarget(headAction, code) || /_(security|hand|deck|trash)(:|$)/.test(String(headTarget || '')));
          function addBundleAction(code: string) {
            if (needsSeparateTarget(block.action, block.target, code)) {
              // 効果1にまとめ、対象は「行う順番」の〔🎯 対象・設定〕で選ぶ
              const na: AltAction = { action: code, value: '', target: '', conditions: [], options: [], fromZones: [], bundle: true };
              const next = [...altActions.slice(0, leadBundleCount), na, ...altActions.slice(leadBundleCount)];
              onChange({ ...block, altActions: next, altActionsOp: 'and' });
              return;
            }
            // 効果1の対象が「全て」や「このデジモン」なら、同じ対象（same_target）ではなく効果1の設定を引き継ぐ（相手のデジモン全ては進化できず、レストできない）
            const _b1Tgt = String(block.target || '');
            const _b1Inh = !BUNDLE_VALUE_ONLY.has(code) && (/:all$/.test(_b1Tgt) || /^self(_card)?$/.test(_b1Tgt));
            const na: AltAction = { action: code, value: '', target: (BUNDLE_VALUE_ONLY.has(code) || _b1Inh) ? '' : 'same_target', conditions: [], options: [], fromZones: [], bundle: true, ...(_b1Inh ? { inheritPrev: true } : {}) };
            const next = [...altActions.slice(0, leadBundleCount), na, ...altActions.slice(leadBundleCount)];
            onChange({ ...block, altActions: next, altActionsOp: 'and' });
          }
          // 破棄・〇〇に置く: 効果1に別のアクションがあれば置き換えず、その後に続く効果（AND）として足してタブを開く
          // （「1ドローし、手札1枚を破棄する」でドローを先に選んだら破棄が上書きしていた）。対象は足した効果で選ぶ
          function addSeparateEffect(action: string, target: string): boolean {
            if (isEditingAlt) {
              // 効果2以降: 選んであるアクションを置き換えず、続けて行うアクションとしてまとめる（対象は別に選ぶ）。
              // 以前は「リカバリー」の後に「破棄」を押すとリカバリーが消えていた（BT18-082「【リカバリー+1】し、〜破棄する」）
              const cur = editingAlt;
              if (!cur || !cur.action || cur.action === action) return false;
              if (CANT_TO_DOABLE_LIVE[cur.action] && DOABLE_TO_CANT_LIVE[action]) return toggleMultiAction(action);
              const had = altFollowers.find((x) => x.a.action === action);
              if (had) { setEditingEffect(had.i + 1); return true; }
              const pos = _curAltIdx + 1 + altFollowers.length;
              const na: AltAction = { action, value: '', target, conditions: [], options: [], fromZones: [], inheritPrev: true, inheritOwnTarget: true, thenBreak: true };
              onChange({ ...block, altActions: [...altActions.slice(0, pos), na, ...altActions.slice(pos)] });
              if (action !== 'discard') setEditingEffect(pos + 1);
              return true;
            }
            if (!block.action || block.action === action || bundleBlocked) return false;
            // 破棄: 他のボタンと同じように効果1にまとめ（bundle）、破棄の選び方は効果1の中に出す
            const _inline = action === 'discard';
            const na: AltAction = { action, value: '', target, conditions: [], options: [], fromZones: [], ...(_inline ? { bundle: true } : {}) };
            const next = [...altActions.slice(0, leadBundleCount), na, ...altActions.slice(leadBundleCount)];
            onChange({ ...block, altActions: next, altActionsOp: 'and' });
            if (!_inline) setEditingEffect(leadBundleCount + 1);
            return true;
          }
          // 処理したら true（false なら従来の単一選択/できないの処理に任せる）
          function toggleMultiAction(code: string): boolean {
            if (isEditingAlt) {
              const cur = editingAlt;
              if (!cur || !cur.action) return false;
              const inF = altFollowers.find((x) => bundleMatches(x.a, code));
              if (inF) { removeAltAction(inF.i); return true; }
              if (cur.action === code || CANT_TO_DOABLE_LIVE[cur.action || ''] === code) {
                if (altFollowers.length > 0) return true;
                // 「できない」にできるもの（DP-等）は toggleCantAction→applyCantSelection 側で外す
                if (!DOABLE_TO_CANT_LIVE[code]) { changeEffectAction(''); return true; }
                return false;
              }
              // 編集中の効果が「できない」なら、追加するものも「できない」にする（進化できず、レストできない）
              const _addCode = (CANT_TO_DOABLE_LIVE[cur.action || ''] && DOABLE_TO_CANT_LIVE[code]) ? DOABLE_TO_CANT_LIVE[code] : code;
              const _own = BUNDLE_VALUE_ONLY.has(_addCode) || needsSeparateTarget(cur.action, cur.target, _addCode);
              const na: AltAction = { action: _addCode, value: '', target: '', conditions: [], options: [], fromZones: [], inheritPrev: true, ...(_own ? { inheritOwnTarget: true } : {}), thenBreak: true };
              const pos = _curAltIdx + 1 + altFollowers.length;
              onChange({ ...block, altActions: [...altActions.slice(0, pos), na, ...altActions.slice(pos)] });
              return true;
            }
            if (!block.action) return false;
            const inB = bundleAlts.find((x) => bundleMatches(x.a, code));
            if (inB) { removeAltAction(inB.i); return true; }
            if (block.action === code) {
              if (bundleAlts.length > 0) {
                const f = bundleAlts[0];
                const next = altActions.filter((_, k) => k !== f.i);
                onChange({ ...block, action: f.a.action || '', value: f.a.value, altActions: next, altActionsOp: next.length > 0 ? block.altActionsOp : undefined });
                return true;
              }
              if (!DOABLE_TO_CANT_LIVE[code]) { changeEffectAction(''); return true; }
              return false;
            }
            // 「できない」にできるものだけを選んでいる → 従来の「できない」の複数選択
            if (DOABLE_TO_CANT_LIVE[code] && selectedSet.length > 0 && bundleAlts.length === 0) return false;
            if (bundleBlocked) return false;
            addBundleAction(code);
            return true;
          }
          function toggleCantAction(code: string) {
            const isSelected = selectedSet.includes(code);
            const nextSet = isSelected ? selectedSet.filter((x) => x !== code) : [...selectedSet, code];
            const nextMode = nextSet.length >= 2 ? 'cant' : mode;
            applyCantSelection(nextSet, nextMode);
          }

          // よく使うアクション（トリガー家族ボタンと同じ操作感）: 該当すればボタン1つで即選択、
          // 無ければ「その他のアクション」を開いて既存のプルダウン(+位置バリアント)から選ぶ
          const isCommonAction = COMMON_ACTIONS.some((a) => a.code === effectAction) || effectAction === 'appear_or_evolve' || isDiscardActive || isPlaceActive || _cantButtonCantCodes.has(effectAction) || effectAction === 'cant_attack_block' || effectAction === CANT_BE_ATTACKED || OPEN_ACTION_CODES.has(effectAction) || SUMMON_KIND_CODES.has(effectAction);
          function selectCommonAction(code: string) {
            if (isEditingAlt) { updateEffect({ action: code, value: '' }); return; }
            const dictEntry = findActionEntry(code);
            const allowsRules = !!(dictEntry && dictEntry.allowsRules) || hasRuleTranslator(code);
            const next: EffectBlock = { ...block, action: code, value: '' };
            if (!allowsRules && Array.isArray(block.rules) && block.rules.length > 0) next.rules = [];
            onChange(next);
          }

          // コストを支払わず/登場時効果は発揮しない は効果1・代替アクション（その後/OR/AND）とも
          // 対応。裏向きで、は効果1（メインアクション）専用のまま
          const showCostCheckboxes = effectAction === 'summon' || effectAction === 'summon_appear' || effectAction === 'summon_use' || effectAction === 'summon_from_trash' || effectAction === 'evolve' || effectAction === 'summon_from_evo_source' || effectAction === 'link' || effectAction === 'jogress_evolve';
          const showSkipOnPlay = effectAction === 'summon' || effectAction === 'summon_appear' || effectAction === 'summon_use' || effectAction === 'summon_from_trash';

          return (
            <div style={{
              display: 'grid',
              // 〇〇に置くは紫の枠を横いっぱいに使う（値は枠の中に出すので右の列は要らない）
              gridTemplateColumns: isPlaceActive ? '1fr' : '2fr 1fr',
              gap: 8,
            }}>
              <div className="field">
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <label>
                    アクション
                    {effectAction && (
                      isActionImplemented(effectAction, dict.actions.find((a) => a.code === effectAction)?.logicCode)
                        ? <span style={{ color: '#2e7d32', fontSize: 10, marginLeft: 6 }}>✅実装済</span>
                        : <span style={{ color: '#e65100', fontSize: 10, marginLeft: 6 }} title="エンジン未実装">⚠未実装</span>
                    )}
                  </label>
                  {isEditingAlt && (() => {
                    const lab = choiceLabelsOf(block)[editingEffect - 1];
                    if (!lab) return null;
                    let h = editingEffect - 2;
                    while (h >= 0 && !altActions[h].thenBreak) h--;
                    return (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 'bold', color: '#0f766e', background: '#f0fdfa', border: '1px solid #99f6e4', borderRadius: 4, padding: '2px 8px' }}>
                        🔀 効果を発揮＞選択の【{lab}】を編集中
                        <button type="button" onClick={() => setEditingEffect(h + 1)} style={{ padding: '1px 6px', borderRadius: 3, border: '1px solid #0f766e', background: 'white', color: '#0f766e', cursor: 'pointer', fontSize: 10 }}>
                          ← 選択の設定へ
                        </button>
                      </span>
                    );
                  })()}
                  {/* 「その後」: 効果2以降（代替アクション）のみ表示。この効果からAND/OR区間を
                      切り離し、独立した後続step（前段が不発でも必ず発動する）にする */}
                  {isEditingAlt && isDelayInner(editingEffect - 1) && (
                    <span style={{ fontSize: 10, color: '#9333ea', whiteSpace: 'nowrap' }} title="ディレイ効果は、前の効果が実行できなくても順番に実行されます">
                      ⏳ ディレイ効果{editingEffect}（テキストの「その後」もそのままここに入れる）
                    </span>
                  )}
                  {isEditingAlt && !isDelayInner(editingEffect - 1) && (
                    <label
                      style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', color: editingAlt?.thenBreak ? '#9333ea' : '#666', fontWeight: editingAlt?.thenBreak ? 'bold' : 'normal' }}
                      title="この効果から「その後」として独立させる（前の効果群が不発でもこの効果以降は必ず発動する）"
                    >
                      <input
                        type="checkbox"
                        checked={!!editingAlt?.thenBreak}
                        onChange={(e) => updateEffect({ thenBreak: e.target.checked || undefined, thenBreakOp: e.target.checked ? editingAlt?.thenBreakOp : undefined })}
                      />
                      その後
                    </label>
                  )}
                  {/* 「このターン終了時、〜する」: この効果をすぐ実行せず、このターンの終了時に実行する（at_turn_end）。
                      例: P-029「進化できる。そうしたとき、このターン終了時このデジモンを消滅させる」の消滅 */}
                  {(() => {
                    const cur = isEditingAlt ? editingAlt?.atTurnEnd : block.atTurnEnd;
                    const on = !!cur;
                    const whose = cur === 'own' || cur === 'opp' ? cur : 'both';
                    return (
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                        <label
                          style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', color: on ? '#9333ea' : '#666', fontWeight: on ? 'bold' : 'normal' }}
                          title="この効果をすぐには実行せず、ターン終了時に実行する（テキストの「このターン終了時、〜する」「相手のターン終了時、〜する」など）"
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={(e) => updateEffect({ atTurnEnd: e.target.checked || undefined })}
                          />
                          🌙 ターン終了時に実行
                        </label>
                        {on && (['both', 'own', 'opp'] as const).map(w => (
                          <button
                            key={w}
                            type="button"
                            onClick={() => updateEffect({ atTurnEnd: w === 'both' ? true : w })}
                            title={w === 'both' ? '次に来るターン終了時（このターン終了時）' : w === 'own' ? '自分のターン終了時' : '相手のターン終了時'}
                            style={{ fontSize: 11, padding: '1px 6px', borderRadius: 4, cursor: 'pointer', border: '1px solid ' + (whose === w ? '#9333ea' : '#ccc'), background: whose === w ? '#9333ea' : '#fff', color: whose === w ? '#fff' : '#555', fontWeight: whose === w ? 'bold' : 'normal' }}
                          >
                            {w === 'opp' ? '相手' : w === 'own' ? '自分' : 'このターン'}
                          </button>
                        ))}
                      </span>
                    );
                  })()}
                  {/* 「その後」の効果を、効果1のコストを支払ったときだけ行う（requires_prev_cost）。
                      例: P-087「このテイマーをレストさせることで、Aなら〜。Bなら〜」の「Bなら〜」。効果1にコストがあるときだけ出す */}
                  {isEditingAlt && (editingAlt?.thenBreak || !!editingAlt?.requiresPrevCost) && ((block.costs || []).length > 0 || !!editingAlt?.requiresPrevCost) && (() => {
                    const on = !!editingAlt?.requiresPrevCost;
                    return (
                      <label
                        style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', color: on ? '#9333ea' : '#666', fontWeight: on ? 'bold' : 'normal' }}
                        title="効果1のコストを支払わなかったとき（使わないを選んだ・払えなかった）は、この効果を行わない"
                      >
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={(e) => updateEffect({ requiresPrevCost: e.target.checked || undefined })}
                        />
                        💰 効果1のコストを支払ったときだけ
                      </label>
                    );
                  })()}
                  {/* 直前の選択肢の続き（OR の選択肢の中の「その後」）。例:「・セキュリティを1枚破棄する。
                      その後【リカバリー+1】」の【リカバリー+1】。直前が選択肢（効果1や「その後」区間の
                      先頭ではない効果）のときだけ出す */}
                  {isEditingAlt && (() => {
                    let k = editingEffect - 2;
                    while (k >= 0 && altActions[k] && altActions[k].chainPrev) k--;
                    const canChain = k >= 0 && !!altActions[k] && !altActions[k].thenBreak && !editingAlt?.thenBreak;
                    if (!canChain && !editingAlt?.chainPrev) return null;
                    return (
                      <label
                        style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', color: editingAlt?.chainPrev ? '#0f766e' : '#666', fontWeight: editingAlt?.chainPrev ? 'bold' : 'normal' }}
                        title={`直前の選択肢（効果${k + 2}）を選んだときに、その後続けて実行する効果にする`}
                      >
                        <input
                          type="checkbox"
                          checked={!!editingAlt?.chainPrev}
                          onChange={(e) => updateEffect({ chainPrev: e.target.checked || undefined, ...(e.target.checked ? { thenBreak: undefined, thenBreakOp: undefined } : {}) })}
                        />
                        効果{k + 2}の続き（その後）
                        {editingAlt?.chainPrev && <span style={{ fontSize: 10, color: '#c62828', fontWeight: 'normal' }}>⚠ エンジン未実装</span>}
                      </label>
                    );
                  })()}
                  {/* 「その後」区間（この効果から始まる、次の「その後」までのグループ）独自の
                      AND/OR。省略時（指定なし）はブロック全体の「🔀複数アクション」設定を
                      引き継ぐ（後方互換）。これで「効果1・2はAND、その後の効果3・4はOR」のように
                      区切り前後で異なる結合方法を設定できる */}
                  {isEditingAlt && editingAlt?.thenBreak && effectAction !== 'choose_effect' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span style={{ fontSize: 10, color: '#666' }}>この「その後」区間の結合:</span>
                      <ButtonGroup
                        options={[{ code: '', label: '指定なし（全体設定を継承）' }, { code: 'and', label: 'AND' }, { code: 'or', label: 'OR' }]}
                        value={editingAlt?.thenBreakOp || ''}
                        onChange={(v) => updateEffect({ thenBreakOp: (v || undefined) as 'and' | 'or' | undefined })}
                        accentColor="#9333ea"
                      />
                    </div>
                  )}
                  {/* 「オープンして」: 手札/デッキ等の見えないカードを公開してから行う（「手札の紫のカード1枚をオープンしてデッキの上に戻す」）。
                      取得元（📥場所）か🎯対象が手札/デッキ/セキュリティのときだけ出す */}
                  {(() => {
                    const _rz = (isEditingAlt ? editingAlt!.fromZones : block.fromZones) || [];
                    // 手札から戻す等は🎯対象が own_hand 等（取得元ではなく対象側のゾーン）になるので、対象も見る
                    const _tz = String(effectTarget || '').split(':')[0];
                    if (!_rz.some((z) => z === 'hand' || z === 'deck' || z === 'security') && !/(^|_)(hand|deck|security)$/.test(_tz)) return null;
                    const _on = isEditingAlt ? !!editingAlt!.reveal : !!block.reveal;
                    return (
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                        <input type="checkbox" checked={_on} onChange={(e) => updateEffect({ reveal: e.target.checked || undefined })} />
                        オープンして（相手に見せて）
                        {_on && <span style={{ fontSize: 10, color: '#666' }}>相手の画面でも表向きで見せます（エンジンは手札からデッキに戻すときに対応）</span>}
                      </label>
                    );
                  })()}
                  {/* summon / summon_from_trash / evolve / summon_from_evo_source 専用:
                      コストを支払わず / 登場時効果は発揮しない
                      （裏向きで、は対象欄の右側「🂠裏表」に統合済み） */}
                  {showCostCheckboxes && (
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginTop: 4, padding: '6px 8px', border: '1px solid #c9d3e0', borderRadius: 6, background: '#f5f8fc' }}>
                      <span style={{ fontSize: 10, fontWeight: 'bold', color: '#555', whiteSpace: 'nowrap' }}>⚙ {effectAction === 'evolve' ? '進化のしかた' : '登場のしかた'}</span>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                        <input
                          type="checkbox"
                          checked={effectCostFree}
                          onChange={(e) => updateEffect({ costFree: e.target.checked })}
                        />
                        コストを支払わず
                      </label>
                      {BREED_AREA_ACTIONS.has(effectAction || '') && (
                        <BreedAreaSelect options={effectOptions} onChange={(next) => updateEffect({ options: next })} isEvolve={effectAction === 'evolve'} />
                      )}
                      {effectAction === 'evolve' && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                          <input
                            type="checkbox"
                            checked={effectIgnoreEvolveCondition}
                            onChange={(e) => updateEffect({ ignoreEvolveCondition: e.target.checked || undefined })}
                          />
                          進化条件を無視して
                        </label>
                      )}
                      {showSkipOnPlay && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                          <input
                            type="checkbox"
                            checked={effectSkipOnPlay}
                            onChange={(e) => updateEffect({ skipOnPlay: e.target.checked })}
                          />
                          登場時効果は発揮しない
                        </label>
                      )}
                      {showSkipOnPlay && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                          <input
                            type="checkbox"
                            checked={effectEnterSuspended}
                            onChange={(e) => updateEffect({ enterSuspended: e.target.checked || undefined })}
                          />
                          レスト状態で登場
                        </label>
                      )}
                    </div>
                  )}
                  {/* attack（効果からアタックを宣言）専用: アタック対象をデジモン/プレイヤーに
                      固定するか。指定なし＝従来通り（レスト中の相手デジモンがいればそちら優先・
                      いなければセキュリティにフォールバック）。デジモン＝レスト中の相手デジモン
                      のみ対象にし、いなければ何もしない（「相手のデジモンにアタックできる」）。
                      プレイヤー＝常にセキュリティを対象にし、無ければ何もしない
                      （「相手プレイヤーにアタックできる」） */}
                  {/* アタック〔できない〕（cant_attack）: アタック対象をデジモンにすると「デジモンにアタックできない」
                      （プレイヤーにはできる）。P-135「自分のデジモンにアタックできない」 */}
                  {effectAction === 'cant_attack' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 11, color: '#666' }}>アタック対象:</span>
                      <ButtonGroup
                        options={[{ code: 'digimon', label: 'デジモン' }, { code: 'player', label: 'プレイヤー' }, { code: '', label: '指定なし' }]}
                        value={effectOptions.includes('digimon_only') ? 'digimon' : effectOptions.includes('player_only') ? 'player' : ''}
                        onChange={(v) => updateEffect({ options: swapOpts(effectOptions, ['digimon_only', 'player_only'], v === 'digimon' ? 'digimon_only' : v === 'player' ? 'player_only' : '') })}
                        accentColor="#1976d2"
                      />
                      {(effectOptions.includes('digimon_only') || effectOptions.includes('player_only')) && (
                        <span style={{ fontSize: 10, color: '#555' }}>「{effectOptions.includes('digimon_only') ? 'デジモン' : 'プレイヤー'}にアタックできない」</span>
                      )}
                    </div>
                  )}
                  {effectAction === 'attack' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {/* レストせず: 即時アタックを実行せず、対象に「アタックしてもレストしない」
                          永続フラグだけを付与する（旧attack_without_restアクションの後継）。
                          今はチェックしてもアタックする（エンジンは印を付けてから通常どおりアタック）ので、下の欄は常に出す */}
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, whiteSpace: 'nowrap', fontWeight: 'normal' }}>
                        <input
                          type="checkbox"
                          checked={effectOptions.includes('without_rest')}
                          onChange={(e) => updateEffect({ options: swapOpts(effectOptions, ['without_rest'], e.target.checked ? 'without_rest' : '') })}
                        />
                        レストせず（アタックしてもレストしない。アタック対象などはそのまま選べる）
                      </label>
                      {true && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'normal' }}>
                          <input
                            type="checkbox"
                            checked={effectOptions.includes('allow_active')}
                            onChange={(e) => updateEffect({ options: swapOpts(effectOptions, ['allow_active'], e.target.checked ? 'allow_active' : '') })}
                          />
                          アクティブ状態の相手のデジモンにもアタックできる（options: allow_active）
                        </label>
                      )}
                      {true && (
                        <div style={{ background: '#fff7ed', border: '1px solid #fdba74', borderRadius: 4, padding: 6 }}>
                          <ConditionsHybridEditor
                            conditions={(isEditingAlt ? editingAlt!.attackTargetFilter : block.attackTargetFilter) || []}
                            onChange={(next) => updateEffect({ attackTargetFilter: next.length ? next : undefined })}
                            dict={dict}
                            title="アタック先の条件"
                            hint="（アタックできる相手のデジモンの条件。例: 進化元の枚数 → より少ない → アタックするデジモン）"
                            theme="action"
                            defaultSubject=""
                            showSubjectSelector={false}
                            supportsMultiValue={true}
                          />
                        </div>
                      )}
                      {true && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 11, color: '#666' }}>アタック対象:</span>
                          <ButtonGroup
                            options={[{ code: 'digimon', label: 'デジモン' }, { code: 'player', label: 'プレイヤー' }, { code: '', label: '指定なし' }]}
                            value={effectOptions.includes('digimon_only') ? 'digimon' : effectOptions.includes('player_only') ? 'player' : ''}
                            onChange={(v) => updateEffect({ options: swapOpts(effectOptions, ['digimon_only', 'player_only'], v === 'digimon' ? 'digimon_only' : v === 'player' ? 'player_only' : '') })}
                            accentColor="#1976d2"
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {/* 進化/ジョグレス進化: 進化先を「手札のこのカード」にする（ブラスト〇〇等。step.evolve_into:'self_card'）。
                      対象（自分のデジモン）を、このカードに進化させる向きになる */}
                  {(effectAction === 'evolve' || effectAction === 'jogress_evolve') && (() => {
                    const into = isEditingAlt ? editingAlt!.evolveInto : block.evolveInto;
                    return (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11, color: '#666' }}>進化先:</span>
                        <ButtonGroup
                          options={[{ code: '', label: '取得元から選ぶ' }, { code: 'self_card', label: 'このカード（手札のこのカード）' }]}
                          value={into || ''}
                          onChange={(v) => updateEffect({ evolveInto: v === 'self_card' ? 'self_card' : undefined })}
                          accentColor="#1976d2"
                        />

                      </div>
                    );
                  })()}
                  {/* negate（「効果を発揮」）専用: どのトリガー効果を対象にするか + する/しない
                      （例:「登場時」＋「発揮しない」＝対象の登場時効果を発揮しない） */}
                  {(effectAction === 'negate' || effectAction === 'choose_effect') && (
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 11, color: '#666' }}>対象のタイミング:</span>
                      <ButtonGroup
                        options={[{ code: 'on_evolve', label: '進化時' }, { code: 'on_play', label: '登場時' }, { code: 'on_attack', label: 'アタック時' }, { code: 'main', label: 'メイン' }, { code: 'security', label: 'セキュリティ' }, { code: 'choose', label: '選択' }]}
                        value={effectAction === 'choose_effect' ? 'choose' : (effectNegateTargetTrigger || '')}
                        onChange={(v) => {
                          if (v === 'choose') {
                            // 「以下の効果から1つを発揮する」。効果2以降なら、選択肢の範囲をはっきりさせるため「その後」区間の先頭にする
                            updateEffect({ action: 'choose_effect', negateTargetTrigger: undefined, negateDeny: undefined, ...(isEditingAlt ? { thenBreak: true, chainPrev: undefined } : {}) });
                            return;
                          }
                          updateEffect({ action: 'negate', negateTargetTrigger: (v || undefined) as NegateTrigger | undefined, ...(v !== 'main' ? { negateTargetAsType: undefined } : {}) });
                        }}
                        accentColor="#1976d2"
                      />
                      {/* メイン: デュアルカードのデジモン側/オプション側のどちらの【メイン】か（未選択=区別しない） */}
                      {effectAction === 'negate' && effectNegateTargetTrigger === 'main' && (
                        <ButtonGroup
                          options={[{ code: 'digimon', label: 'デジモン側' }, { code: 'option', label: 'オプション側' }]}
                          value={effectNegateTargetAsType || ''}
                          onChange={(v) => updateEffect({ negateTargetAsType: (v || undefined) as 'digimon' | 'option' | undefined })}
                          accentColor="#1976d2"
                        />
                      )}
                      {effectAction === 'negate' && effectNegateTargetTrigger === 'security' && (
                        <span style={{ fontSize: 10, color: '#c62828' }}>⚠ 【セキュリティ】はエンジン未対応（保存はできますが動作しません）</span>
                      )}
                      {effectAction === 'negate' && (
                        <ButtonGroup
                          options={[{ code: 'enable', label: 'できる' }, { code: 'deny', label: 'できない' }]}
                          value={effectNegateDeny ? 'deny' : 'enable'}
                          // 「できない」は発揮する数を使わないので値を消す
                          onChange={(v) => updateEffect(v === 'deny' ? { negateDeny: true, value: undefined } : { negateDeny: false })}
                          accentColor="#1976d2"
                        />
                      )}
                    </div>
                  )}
                  {/* 「効果を発揮」＞「選択」: 選択肢の一覧と追加ボタン。選択肢の中身（アクション/条件/コスト等）は
                      各選択肢のボタンを押すと、この編集欄でふつうの効果と同じように設定できる */}
                  {effectAction === 'choose_effect' && (() => {
                    const headIdx = isEditingAlt ? editingEffect - 1 : -1; // altActions 上の位置（効果1なら -1）
                    let segEnd = headIdx + 1;
                    while (segEnd < altActions.length && !altActions[segEnd].thenBreak) segEnd++;
                    // 選択肢ごとに altActions の添字をまとめる（chainPrev＝直前の選択肢の続き）
                    const groups: number[][] = [];
                    for (let k = headIdx + 1; k < segEnd; k++) {
                      if (altActions[k].chainPrev && groups.length > 0) groups[groups.length - 1].push(k);
                      else groups.push([k]);
                    }
                    const insertAlt = (at: number, chain: boolean) => {
                      const entry: AltAction = { action: '', value: '', target: '', conditions: [], options: [], fromZones: [], ...(chain ? { chainPrev: true } : {}) };
                      const next = [...altActions];
                      next.splice(at, 0, entry);
                      onChange({ ...block, altActions: next, ...(headIdx === -1 ? { altActionsOp: 'or' as const } : {}) });
                      setEditingEffect(at + 1);
                    };
                    const chipStyle = (k: number) => ({
                      padding: '3px 9px', borderRadius: 5, cursor: 'pointer', fontSize: 11,
                      border: '1px solid #0f766e', background: '#f0fdfa', color: '#0f766e',
                    });
                    return (
                      <div style={{ marginTop: 6, padding: 8, border: '1px solid #99f6e4', borderRadius: 6, background: '#f0fdfa', width: '100%', boxSizing: 'border-box' }}>
                        <div style={{ fontSize: 12, fontWeight: 'bold', color: '#0f766e', marginBottom: 4 }}>🔀 選択肢（この中から「選ぶ数」だけ発揮）</div>
                        {groups.length === 0 && <div style={{ fontSize: 11, color: '#666', marginBottom: 4 }}>まだ選択肢がありません。「＋ ORで選択肢を追加」で追加してください。</div>}
                        {groups.map((g, gi) => (
                          <div key={gi} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 4 }}>
                            <span style={{ fontSize: 11, fontWeight: 'bold', color: '#0f766e', minWidth: 56 }}>選択肢{gi + 1}</span>
                            {g.map((k, j) => (
                              <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                {j > 0 && <span style={{ fontSize: 10, color: '#666' }}>→ その後</span>}
                                <button type="button" onClick={() => setEditingEffect(k + 1)} style={chipStyle(k)} title={'効果' + (k + 2) + 'として編集'}>
                                  {describeEffect(altActions[k].action, altActions[k].value, altActions[k].target, altActions[k].conditions) || '(未設定)'}
                                </button>
                              </span>
                            ))}
                            <button
                              type="button"
                              onClick={() => insertAlt(g[g.length - 1] + 1, true)}
                              style={{ padding: '2px 8px', borderRadius: 4, border: '1px dashed #0f766e', background: 'white', color: '#0f766e', cursor: 'pointer', fontSize: 10 }}
                              title="この選択肢を選んだときに、その後続けて行う効果を追加"
                            >
                              ＋ ANDで続けて追加
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={() => insertAlt(segEnd, false)}
                          style={{ padding: '3px 10px', borderRadius: 4, border: '1px dashed #0f766e', background: 'white', color: '#0f766e', cursor: 'pointer', fontSize: 11 }}
                        >
                          ＋ ORで選択肢を追加
                        </button>
                        <div style={{ fontSize: 10, color: '#666', marginTop: 4 }}>
                          選択肢のボタンを押すと、その中身（アクション・対象・条件・コスト等）をこの欄で設定できます。
                          「〜ごとに、以下から1つ」は、この効果に「〜ごとに」（N回発動）を設定します。
                        </div>
                      </div>
                    );
                  })()}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {/* 登場/使用: トリガーの複数選択と同じ操作感の独立2ボタン。両方押すと
                      action:'summon'（従来通りどちらも対象）、片方だけだとsummon_appear/
                      summon_use（デジモン/テイマー限定・オプション限定）になる */}
                  {(() => {
                    const appearOn = effectAction === 'summon' || effectAction === 'summon_appear' || effectAction === 'appear_or_evolve';
                    const useOn = effectAction === 'summon' || effectAction === 'summon_use';
                    const toggleSummonKind = (kind: 'appear' | 'use', on: boolean) => {
                      // 登場＋進化（appear_or_evolve）⇔ 進化 の切り替え。値（「するとき」の -2 等）は残す
                      if (kind === 'appear' && on && effectAction === 'evolve') { updateEffect({ action: 'appear_or_evolve' }); return; }
                      if (kind === 'appear' && !on && effectAction === 'appear_or_evolve') { updateEffect({ action: 'evolve' }); return; }
                      const nextAppear = kind === 'appear' ? on : appearOn;
                      const nextUse = kind === 'use' ? on : useOn;
                      const nextAction = nextAppear && nextUse ? 'summon' : nextAppear ? 'summon_appear' : nextUse ? 'summon_use' : '';
                      selectCommonAction(nextAction);
                    };
                    return (
                      <MultiButtonGroup
                        options={SUMMON_KIND_OPTIONS}
                        values={[...(appearOn ? ['appear'] : []), ...(useOn ? ['use'] : [])]}
                        onToggle={(code, on) => toggleSummonKind(code as 'appear' | 'use', on)}
                        accentColor="#1976d2"
                      />
                    );
                  })()}
                  {(() => {
                  const renderCommonActionBtn = (a: { code: string; label: string }) => {
                    const isCantToggleGroup = !!DOABLE_TO_CANT_LIVE[a.code];
                    // レスト/アクティブ/進化/アタック/ブロックは複数選択できるトグル式ボタン
                    // （選んでいても「できない」形（cant_X等）になっていることがあるため、
                    // selectedSetでの判定にする。それ以外のボタンは従来通り単一選択）
                    const active = (isCantToggleGroup ? selectedSet.includes(a.code) : effectAction === a.code)
                      || (a.code === 'evolve' && effectAction === 'appear_or_evolve')
                      || (a.code === 'deck_open' && OPEN_ACTION_CODES.has(effectAction))
                      || bundleAlts.some((x) => bundleMatches(x.a, a.code));
                    return (
                      <button
                        key={a.code}
                        type="button"
                        onClick={() => {
                          // 「登場」と「進化」は両方押せる（appear_or_evolve＝登場/進化。「するとき」なら値-2で「支払う登場/進化コスト-2」）
                          if (a.code === 'evolve' && effectAction === 'summon_appear') { updateEffect({ action: 'appear_or_evolve' }); return; }
                          if (a.code === 'evolve' && effectAction === 'appear_or_evolve') { updateEffect({ action: 'summon_appear' }); return; }
                          // 「オープン」（セキュリティ/手札のオープンも含む）が選ばれているときに押したら外す
                          if (a.code === 'deck_open' && OPEN_ACTION_CODES.has(effectAction) && bundleAlts.length === 0) { changeEffectAction(''); return; }
                          if (toggleMultiAction(a.code)) return;
                          if (isCantToggleGroup) toggleCantAction(a.code); else selectCommonAction(a.code);
                        }}
                        style={{
                          padding: '3px 9px', borderRadius: 5,
                          border: active ? '2px solid #1976d2' : '1px solid #bbb',
                          background: active ? '#1976d2' : '#f5f5f5',
                          color: active ? '#fff' : '#333',
                          fontWeight: active ? 'bold' : 'normal',
                          cursor: 'pointer', fontSize: 11,
                        }}
                      >
                        {a.label}
                      </button>
                    );
                  };
                  return (
                  <>
                  {COMMON_ACTIONS.filter((a) => !KEYWORD_ACTION_CODES.has(a.code)).map(renderCommonActionBtn)}
                  {/* 破棄: 押すと🎯対象の枠で「どこから・誰の・位置・裏表・枚数」を選ぶ（EffectDiscardPicker。コストの破棄と同じ形） */}
                  <button
                    type="button"
                    onClick={() => {
                      if (isDiscardActive) { changeEffectAction(''); return; } // もう1回押すと解除
                      { const _bd = bundleAlts.find((x) => x.a.action === 'discard'); if (_bd) { removeAltAction(_bd.i); return; } }
                      // 効果1が「できない」（デッキに戻らない等）なら、破棄も「できない」（重ねられているカードは破棄されない＝cant_discard）として
                      // 複数選択に足す（12/13 BT27-090: 本当に破棄する bundle で保存されていた）
                      if (!isEditingAlt && DOABLE_TO_CANT_LIVE['discard'] && (selectedSet.length > 0 && !!CANT_TO_DOABLE_LIVE[block.action || ''])) { toggleCantAction('discard'); return; }
                      if (addSeparateEffect('discard', '')) return;
                      updateEffect({ action: 'discard', target: '', value: '', valueMode: undefined, fromZones: [],
                        targetFilter: effectTargetFilter.filter((p) => !['cond_target_evo_source', 'cond_target_stack', 'cond_face_down', 'cond_face_up'].includes(p.base)) });
                    }}
                    style={{
                      padding: '3px 9px', borderRadius: 5,
                      border: (isDiscardActive || bundleAlts.some((x) => x.a.action === 'discard') || (selectedSet.includes('discard') && !!CANT_TO_DOABLE_LIVE[block.action || ''])) ? '2px solid #b76e00' : '1px solid #bbb',
                      background: (isDiscardActive || bundleAlts.some((x) => x.a.action === 'discard') || (selectedSet.includes('discard') && !!CANT_TO_DOABLE_LIVE[block.action || ''])) ? '#b76e00' : '#f5f5f5',
                      color: (isDiscardActive || bundleAlts.some((x) => x.a.action === 'discard') || (selectedSet.includes('discard') && !!CANT_TO_DOABLE_LIVE[block.action || ''])) ? '#fff' : '#333',
                      fontWeight: (isDiscardActive || bundleAlts.some((x) => x.a.action === 'discard') || (selectedSet.includes('discard') && !!CANT_TO_DOABLE_LIVE[block.action || ''])) ? 'bold' : 'normal',
                      cursor: 'pointer', fontSize: 11,
                    }}
                  >
                    破棄
                  </button>
                  {/* 〇〇に置く: コスト側(CostListEditor)と同じ「置き場所ごとに実アクション
                      コード・対象を切り替える」ボタン */}
                  <button
                    type="button"
                    onClick={() => {
                      if (isPlaceActive) { changeEffectAction(''); return; } // もう1回押すと解除
                      const z = PLACE_ZONE_MAP.find((zz) => zz.code === 'security')!;
                      if (addSeparateEffect(z.action, z.target || '')) return;
                      updateEffect({ action: z.action, target: z.target || '', value: '' });
                    }}
                    style={{
                      padding: '3px 9px', borderRadius: 5,
                      border: isPlaceActive ? '2px solid #1976d2' : '1px solid #bbb',
                      background: isPlaceActive ? '#1976d2' : '#f5f5f5',
                      color: isPlaceActive ? '#fff' : '#333',
                      fontWeight: isPlaceActive ? 'bold' : 'normal',
                      cursor: 'pointer', fontSize: 11,
                    }}
                  >
                    〇〇に置く
                  </button>
                  {/* キーワード効果（ディレイ/セーブ）: 別枠 */}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', padding: '2px 6px', border: '1px dashed #9333ea', borderRadius: 6, background: '#faf5ff' }}>
                    <span style={{ fontSize: 10, fontWeight: 'bold', color: '#6b21a8', whiteSpace: 'nowrap' }}>キーワード効果</span>
                    {COMMON_ACTIONS.filter((a) => KEYWORD_ACTION_CODES.has(a.code)).map(renderCommonActionBtn)}
                  </span>
                  </>
                  );
                  })()}
                </div>
                {/* 消滅「できない」(cant_destroy): 上の🎯対象欄で誰を守るか選べる。
                    原因（バトルで/効果で）はdestroyCause/destroyCauseSubject（トリガー側の
                    「☑ 原因選択」と同じ考え方のフィールド）をここでも直接編集できるようにする
                    （トリガー欄まで探しに行かなくて済むように、アクション欄側にも同じUIを複製）。
                    効果2以降（代替アクション）ではeditingAlt側のdestroyCauseを使う */}
                {effectAction === 'cant_destroy' && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#c62828', marginBottom: 4 }}>
                      ⚠ 対象への付与自体は保存・実行できますが、そのバフ（消滅しない）を実際に消滅処理側で
                      チェックする中核実装がまだ無いため、現状は効果がありません（別途エンジン実装が必要です）
                    </div>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 11, fontWeight: 'bold', color: '#1a5a1a' }}>
                      <input
                        type="checkbox"
                        checked={!!effectDestroyCause}
                        onChange={(e) => {
                          if (e.target.checked) updateEffect({ destroyCause: 'effect' });
                          else updateEffect({ destroyCause: undefined, destroyCauseSubject: undefined });
                        }}
                      />
                      ☑ 原因選択（バトルで/効果で/〜以外で・未選択なら両方防ぐ）
                    </label>
                    {effectDestroyCause && (
                      <div style={{ marginTop: 4 }}>
                        <CauseToggle value={effectDestroyCause} onChange={(v) => { if (v) updateEffect({ destroyCause: v }); }} accentColor="#1a5a1a" />
                      </div>
                    )}
                  </div>
                )}
                {/* 「〜できない／〜されない」の原因（例:「相手の効果で破棄されない」）。トリガーの「☑ 原因選択」と同じボタン。
                    消滅できない(cant_destroy)は上の専用欄（destroyCause）を使う。JSON は by_cause / by_cause_subject */}
                {/^cant_/.test(effectAction || '') && effectAction !== 'cant_destroy' && (() => {
                  const bc = isEditingAlt ? editingAlt!.byCause : block.byCause;
                  const bcs = isEditingAlt ? editingAlt!.byCauseSubject : block.byCauseSubject;
                  return (
                    <div style={{ marginTop: 4 }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 11, fontWeight: 'bold', color: '#1a5a1a' }}>
                        <input
                          type="checkbox"
                          checked={!!bc}
                          onChange={(e) => {
                            if (e.target.checked) updateEffect({ byCause: 'effect', byCauseSubject: 'opp' });
                            else updateEffect({ byCause: undefined, byCauseSubject: undefined });
                          }}
                        />
                        ☑ 原因選択（〜の効果で／バトルで〜されない。未選択なら原因を問わない）
                      </label>
                      {bc && (
                        <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>原因</div>
                            <CauseToggle value={bc} onChange={(v) => { if (v) updateEffect({ byCause: v }); }} accentColor="#1a5a1a" />
                          </div>
                          <div>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>原因の対象（誰の効果／バトルか）</div>
                            <ButtonGroup
                              options={[{ code: 'opp', label: '相手' }, { code: 'own', label: '自分' }, { code: 'both', label: '両方' }]}
                              value={bcs || 'both'}
                              onChange={(v) => updateEffect({ byCauseSubject: v === 'both' ? undefined : v })}
                              accentColor="#1a5a1a"
                            />
                          </div>
                          <div style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未実装（保存はできますが、原因の絞り込みはまだ反映されません）</div>
                        </div>
                      )}
                    </div>
                  );
                })()}
                {/* 📍 移動先: 「移動」は移動先だけ選ぶ（バトルエリアへ＝育成エリアから、育成エリアへ＝バトルエリアから）。
                    バトルエリア→ battle_area_make、育成エリア→ move_to_breed */}
                {MOVE_AREA_ACTIONS.some((m) => m.action === effectAction) && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 移動先</div>
                    <ButtonGroup
                      options={MOVE_AREA_ACTIONS.map((m) => ({ code: m.action, label: m.label }))}
                      value={effectAction}
                      onChange={(code) => { if (code && code !== effectAction) updateEffect({ action: code }); }}
                      accentColor="#1976d2"
                    />
                    <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                      {effectAction === 'move_to_breed' ? 'バトルエリアのデジモンを育成エリアに移動します' : '育成エリアのデジモンをバトルエリアに移動します'}
                    </div>
                  </div>
                )}
                {/* 置き場所は対象欄（🎯アクションの対象/対象数の隣）の選択だけで決まる
                    （対象を変えると action が自動でplace_under_tamer/place_under_digimon/
                    place_on_security_top/place_in_battle_areaへ切り替わる。remapPlaceActionForTarget参照）。
                    警告文だけはここに残す */}
                {isPlaceActive && (() => {
                  const z = PLACE_ZONE_MAP.find((zz) => zz.action === effectAction);
                  const curZone = z ? (z.code === 'self' ? 'evo_source' : z.code) : '';
                  return (
                    <div style={EVO_BOX_STYLE}>
                      <div style={EVO_BOX_TITLE_STYLE}>🟪 〇〇に置く</div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 置き場所（〇〇に置く の〇〇）</div>
                      {/* 「このカードの下」は置き場所「進化元」＋置き先「このカード」で表す（コスト欄と同じ） */}
                      <ButtonGroup
                        options={PLACE_ZONE_MAP.filter((zz) => zz.code !== 'self').map((zz) => ({ code: zz.code, label: zz.label }))}
                        value={curZone}
                        onChange={(zoneCode) => {
                          if (zoneCode === curZone) return;
                          const nz = PLACE_ZONE_MAP.find((zz) => zz.code === zoneCode);
                          if (!nz) return;
                          const under = UNDER_PLACE_ACTIONS.has(nz.action);
                          // セキュリティ/デッキ/バトルエリア: 対象＝置くカード（既定は「このカード」）。進化元/テイマー: 対象＝置き先
                          const nextTarget = !under ? 'self_card' : nz.code === 'tamer' ? 'own_tamer' : 'own:1';
                          updateEffect({
                            action: nz.action, target: nextTarget, deckPosition: undefined, options: [],
                            ...(under ? {} : { fromZones: [] }),
                            targetFilter: effectTargetFilter.filter((c) => c.base !== 'cond_target_evo_source' && c.base !== 'cond_target_stack'),
                          });
                        }}
                        accentColor="#1976d2"
                      />
                      {z?.warn && <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>{z.warn}</div>}
                      {z && UNDER_PLACE_ACTIONS.has(z.action) ? (
                        <>
                          <div style={UNDER_SUB_BOX_STYLE}>
                            <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>① どこに置くか（置き先・数・位置・裏表）</div>
                            <div ref={placeSlotRefs.target} />
                          </div>
                          <div style={UNDER_SUB_BOX_STYLE}>
                            <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>② 何を置くか（置くカード・条件・枚数）</div>
                            <div ref={placeSlotRefs.from} />
                            <div ref={placeSlotRefs.fromFilter} />
                            <div ref={placeSlotRefs.value} />
                          </div>
                        </>
                      ) : (
                        <div style={UNDER_SUB_BOX_STYLE}>
                          <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>何を置くか（置くカード・数・位置・裏表）</div>
                          <div ref={placeSlotRefs.target} />
                          <div ref={placeSlotRefs.from} />
                          <div ref={placeSlotRefs.fromFilter} />
                          <div ref={placeSlotRefs.value} />
                        </div>
                      )}
                    </div>
                  );
                })()}
                {/* 📥 場所（どこから置くか）: 「〇〇に置く」でPLACE_ZONE_MAP側のhasFromZonesが
                    立っている置き場所（セキュリティ/テイマー/進化元/このカード）のときだけ、
                    置くカードの取得元をここ（アクション欄・警告文の下）に表示する。
                    CostListEditorの同名パネルと見た目・データ（effectFromZones等）を揃えている。
                    バトルエリアは「このカード自身」が置かれるだけなので取得元の概念が無い */}
                {_placeSlot('from', isPlaceActive && effectActivePlaceZone?.hasFromZones && (UNDER_PLACE_ACTIONS.has(effectAction || '') || effectFromZones.length > 0) && (() => {
                  const zones = effectFromZones;
                  const op = effectFromZonesOp;
                  const toggleZone = (code: string) => {
                    const next = zones.includes(code) ? zones.filter((z) => z !== code) : [...zones, code];
                    updateEffect({ fromZones: next, fromCard: placeSrcHasPicker(next) ? effectFromCard : undefined });
                  };
                  return (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📥 置くカード（どこから持ってきて置くか）</div>
                      {!UNDER_PLACE_ACTIONS.has(effectAction || '') && (
                        <div style={{ fontSize: 10, color: '#c62828', marginBottom: 2 }}>⚠ 置き場所がセキュリティ/デッキ/バトルエリアのときは使いません（置くカードは🎯対象で選ぶ）。外してください</div>
                      )}
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {/* 〜の下に置く: 置くカードを「このカード（このデジモン）」にもできる（LM-026「このデジモンを登場したデジモンの進化元の下に置く」）。JSON は from:'self_card' */}
                        {[...(UNDER_PLACE_ACTIONS.has(effectAction || '') ? [{ code: 'self_card', label: 'このカード' }] : []), ...FROM_ZONES].map((z) => {
                          const active = zones.includes(z.code);
                          return (
                            <button
                              key={z.code}
                              type="button"
                              onClick={() => toggleZone(z.code)}
                              style={{
                                padding: '3px 9px', borderRadius: 5,
                                border: active ? '2px solid #1976d2' : '1px solid #bbb',
                                background: active ? '#1976d2' : '#f5f5f5',
                                color: active ? '#fff' : '#333',
                                fontWeight: active ? 'bold' : 'normal',
                                cursor: 'pointer', fontSize: 11,
                              }}
                            >
                              {z.label}
                            </button>
                          );
                        })}
                      </div>
                      {zones.length >= 2 && (
                        <div style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                          <span style={{ color: '#666' }}>結合:</span>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                            <input type="radio" name={`placeFromZonesOp_${index}_${editingEffect}`} checked={op === 'or'} onChange={() => updateEffect({ fromZonesOp: 'or' })} style={{ margin: 0 }} />
                            OR（いずれか）
                          </label>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                            <input type="radio" name={`placeFromZonesOp_${index}_${editingEffect}`} checked={op === 'and'} onChange={() => updateEffect({ fromZonesOp: 'and' })} style={{ margin: 0 }} />
                            AND（全て）
                          </label>
                        </div>
                      )}
                      {UNDER_PLACE_ACTIONS.has(effectAction || '') && (
                        <PlaceSourceCardPicker zones={zones} fromCard={effectFromCard} owner={effectFromZoneOwner} fromFilter={effectFromFilter} accent="#1976d2"
                          onChange={(p) => updateEffect(p)} />
                      )}
                      {!UNDER_PLACE_ACTIONS.has(effectAction || '') && zones.some((z) => z !== 'evo_source' && z !== 'stacked_cards' && z !== 'linked' && z !== 'self_card') && (
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 誰の場所か</div>
                          <ButtonGroup
                            options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                            value={effectFromZoneOwner || ''}
                            onChange={(v) => updateEffect({ fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                            accentColor="#1976d2"
                          />
                        </div>
                      )}
                      {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                        <EvoSourceOwnerPicker label={zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの対象' : '進化元の対象'} owner={effectEvoSourceOwner} zoneOwner={effectFromZoneOwner} cardType={effectEvoSourceCardType} accent="#1976d2"
                          onChange={(p) => updateEffect(p)}
                          holder={{ pairs: effectEvoHolderFilter, chain: effectEvoHolderFilterChain, dict, onChange: (p) => updateEffect(p) }} />
                      )}
                      {zones.includes('linked') && (
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>リンクカードの対象</div>
                          <ButtonGroup
                            options={[{ code: '', label: '指定なし' }, { code: 'self', label: 'このデジモン' }, { code: 'other', label: '他のデジモン' }]}
                            value={effectLinkedOwner || ''}
                            onChange={(v) => updateEffect({ linkedOwner: (v || undefined) as 'self' | 'other' | undefined })}
                            accentColor="#1976d2"
                          />
                          {effectLinkedOwner === 'other' && (
                            <div style={{ marginTop: 4 }}>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 自分/相手</div>
                              <ButtonGroup
                                options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                                value={effectFromZoneOwner || ''}
                                onChange={(v) => updateEffect({ fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                                accentColor="#1976d2"
                              />
                            </div>
                          )}
                        </div>
                      )}
                      {(zones.includes('security') || zones.includes('evo_source') || zones.includes('stacked_cards') || zones.includes('deck')) && (
                        <div style={{ marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                          {zones.includes('deck') && (
                            <div>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 デッキの位置</div>
                              <ButtonGroup
                                options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                                value={effectDeckSourcePosition || ''}
                                onChange={(v) => updateEffect({ deckSourcePosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                                accentColor="#1976d2"
                              />
                            </div>
                          )}
                          {zones.includes('security') && (
                            <div>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 セキュリティの位置</div>
                              <ButtonGroup
                                options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                                value={effectSecurityPosition || ''}
                                onChange={(v) => updateEffect({ securityPosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                                accentColor="#1976d2"
                              />
                            </div>
                          )}
                          {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                            <div>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 {zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの位置' : '進化元の位置'}</div>
                              <ButtonGroup
                                options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }]}
                                value={effectEvoSourcePosition || ''}
                                onChange={(v) => updateEffect({ evoSourcePosition: (v || undefined) as 'top' | 'bottom' | 'select' | undefined })}
                                accentColor="#1976d2"
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })())}
                {/* レスト/アクティブ/進化/アタック/ブロック: 「する」（通常）/「できない」（封じる）の
                    切り替え。上のボタンで2つ以上選んでいる場合は複数の行動を同時に強制する
                    「する」が成立しないため、「できない」固定（選択不要）になる */}
                {OPEN_ACTION_CODES.has(effectAction) && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>オープンする場所</div>
                    <ButtonGroup
                      options={OPEN_ZONE_ACTIONS.map((z) => ({ code: z.action, label: z.label }))}
                      value={effectAction}
                      onChange={(v) => { if (v && v !== effectAction) changeEffectAction(v); }}
                      accentColor="#1976d2"
                    />
                  </div>
                )}
                {selectedSet.length === 1 && (
                  <div style={{ marginTop: 4 }}>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{selectedSet[0] === 'attack' ? 'する/できない/されない' : 'する/できない'}</div>
                    <ButtonGroup
                      options={[{ code: 'do', label: 'する' }, { code: 'cant', label: 'できない' },
                        ...(selectedSet[0] === 'attack' ? [{ code: 'notbe', label: 'されない' }] : [])]}
                      value={mode}
                      onChange={(v) => applyCantSelection(selectedSet, v === 'cant' ? 'cant' : v === 'notbe' ? 'notbe' : 'do')}
                      accentColor="#1976d2"
                    />
                    {mode === 'notbe' && (
                      <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                        「対象（このデジモン等）は相手にアタックされない」（cant_be_attacked）
                      </div>
                    )}
                  </div>
                )}
                {selectedSet.length >= 2 && (
                  <div style={{ marginTop: 4, fontSize: 10, color: '#946200' }}>
                    ⚠ 複数選択中のため「できない」になります（同時に「する」ことはできないため）
                  </div>
                )}
                {/* 効果1にまとめた効果（例: キーワード付与＋アタック）のうち「できない」にできるもの:
                    それぞれ する/できない を選ぶ。アタックはアタック対象（デジモン/プレイヤー）も */}
                {bundleAlts.filter((x) => DOABLE_TO_CANT_LIVE[x.a.action || ''] || CANT_TO_DOABLE_LIVE[x.a.action || '']).map((x) => {
                  const doable = DOABLE_TO_CANT_LIVE[x.a.action || ''] ? (x.a.action || '') : CANT_TO_DOABLE_LIVE[x.a.action || ''];
                  const isCant = !DOABLE_TO_CANT_LIVE[x.a.action || ''];
                  const opts = x.a.options || [];
                  const lab = COMMON_ACTIONS.find((c) => c.code === doable)?.label || findActionEntry(doable)?.label || doable;
                  return (
                    <div key={'bc' + x.i} style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 10, color: '#555' }}>{lab}:</span>
                      <ButtonGroup
                        options={[{ code: 'do', label: 'する' }, { code: 'cant', label: 'できない' }]}
                        value={isCant ? 'cant' : 'do'}
                        onChange={(v) => updateAltAction(x.i, { action: v === 'cant' ? DOABLE_TO_CANT_LIVE[doable] : doable, value: v === 'cant' ? undefined : x.a.value })}
                        accentColor="#1976d2"
                      />
                      {doable === 'attack' && (
                        <>
                          <span style={{ fontSize: 11, color: '#666' }}>アタック対象:</span>
                          <ButtonGroup
                            options={[{ code: 'digimon', label: 'デジモン' }, { code: 'player', label: 'プレイヤー' }, { code: '', label: '指定なし' }]}
                            value={opts.includes('digimon_only') ? 'digimon' : opts.includes('player_only') ? 'player' : ''}
                            onChange={(v) => updateAltAction(x.i, { options: swapOpts(opts, ['digimon_only', 'player_only'], v === 'digimon' ? 'digimon_only' : v === 'player' ? 'player_only' : '') })}
                            accentColor="#1976d2"
                          />
                          {isCant && (opts.includes('digimon_only') || opts.includes('player_only')) && (
                            <span style={{ fontSize: 10, color: '#555' }}>「{opts.includes('digimon_only') ? 'デジモン' : 'プレイヤー'}にアタックできない」</span>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
                <div style={{ marginTop: 6 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={otherActionOpen || (!!effectAction && !isCommonAction) || bundleAlts.some((x) => !COMMON_ACTIONS.some((c) => c.code === x.a.action))}
                      onChange={(e) => setOtherActionOpen(e.target.checked)}
                    />
                    その他のアクション
                  </label>
                </div>
                {(otherActionOpen || (!!effectAction && !isCommonAction) || bundleAlts.some((x) => !COMMON_ACTIONS.some((c) => c.code === x.a.action))) && (
                  <div style={{ marginTop: 4 }}>
                    <SearchSelect
                      value={(bundleAlts.length > 0 || selectedSet.length >= 2) ? '' : normalizedActionValue}
                      onChange={onOtherActionPick}
                      options={actionDisplayOptions}
                      allowFreeText
                    />
                    <InlineDictAdd kind="actions" dict={dict} onRegistered={onOtherActionPick} />
                  </div>
                )}
                {/* 複数選んでいるとき: その他のアクションで選んだ分はチップ（×で外す）、値が要るものは押した分だけ値の箱 */}
                {(() => {
                  const labelOf = (code: string) => findActionEntry(code)?.label || COMMON_ACTIONS.find((x) => x.code === code)?.label || code;
                  const buttonCodes = new Set(COMMON_ACTIONS.map((x) => x.code));
                  const isCantMulti = selectedSet.length >= 2;
                  const _mainAction = isEditingAlt ? (editingAlt && editingAlt.action) : block.action;
                  const doCodes = (_mainAction && bundleAlts.length > 0) ? [_mainAction, ...bundleAlts.map((x) => x.a.action || '')] : [];
                  const chipCodes = isCantMulti ? selectedSet.filter((c) => !buttonCodes.has(c)) : doCodes.filter((c) => !buttonCodes.has(c));
                  const removeChip = (c: string) => { if (isCantMulti) toggleCantAction(c); else if (!toggleMultiAction(c)) changeEffectAction(''); };
                  const needsValue = (c: string) => BUNDLE_NEEDS_VALUE.has(c) || !!findActionEntry(c)?.valueLabel;
                  const valueRows = doCodes.length >= 2 ? [
                    ...(needsValue(_mainAction || '') ? [{ key: 'main', code: _mainAction || '', value: effectValue, set: (v: any) => updateEffect({ value: v }) }] : []),
                    ...bundleAlts.filter((x) => needsValue(x.a.action || '')).map((x) => ({ key: 'b' + x.i, code: x.a.action || '', value: x.a.value, set: (v: any) => updateAltAction(x.i, { value: v }) })),
                  ] : [];
                  // ⚙ で開くまとめたアクション: 効果2以降は後ろに続く効果、効果1は効果1にまとめた効果のうち
                  // 値や「できない」だけでは済まない固有の設定（キーワード等）を持つもの（BT25-104: デジモンとしても扱う＋キーワード付与）
                  const settingsFollowers = isEditingAlt ? altFollowers : bundleAlts.filter((x) => {
                    const ac = x.a.action || '';
                    // 値だけのアクション（DP−・ドロー等）も⚙で開けるようにする（「チェスモン1体ごとに、DP-3000」のように
                    // 値を参照で決める・条件を付けるため。12/13 ユーザー指摘）
                    return !!ac && !CANT_TO_DOABLE_LIVE[ac] && ac !== 'cant_attack_block' && ac !== 'immune_effects';
                  });
                  // 「できない」を複数選んでいるとき（効果1にまとめた「できない」）: 2つめ以降も⚙で開いて、対象等を個別に変えられるようにする
                  // （「手札・デッキに戻らず、重ねられているカードは破棄されない」の破棄だけ対象が違う。12/13 ユーザー指摘）
                  const cantGear = (!isEditingAlt && isCantMulti) ? altActions.map((a, i) => ({ a, i })).filter((x) => i_lt(x.i) && !!CANT_TO_DOABLE_LIVE[x.a.action || '']) : [];
                  function i_lt(i: number) { return i < Math.max(leadBundleCount, selectedSet.length - 1); }
                  if (cantGear.length > 0) settingsFollowers.push(...cantGear.filter((x) => !settingsFollowers.some((y) => y.i === x.i)));
                  // 効果1にまとめた破棄: 破棄の選び方（どこから・誰の・枚数）をここに出す
                  const discardRows = bundleAlts.filter((x) => x.a.action === 'discard' && (!x.a.inheritPrev || x.a.inheritOwnTarget));
                  if (chipCodes.length === 0 && valueRows.length === 0 && !(bundleBlocked && block.action) && settingsFollowers.length === 0 && discardRows.length === 0) return null;
                  return (
                    <div style={{ marginTop: 6 }}>
                      {discardRows.map((x) => {
                        const src: EffDiscardLike = { action: 'discard', target: x.a.target || '', value: x.a.value, valueMode: x.a.valueMode, targetFilter: x.a.targetFilter || [], fromZones: x.a.fromZones || [], options: x.a.options || [] };
                        const st = parseEffectDiscard(src);
                        const set = (ns: EffDiscardState) => updateAltAction(x.i, composeEffectDiscard(src, ns));
                        const _before = bundleAlts[bundleAlts.findIndex((y) => y.i === x.i) - 1];
                        return (
                          <div key={'bd' + x.i} style={{ border: '1px solid #e0b070', background: '#fffaf0', borderRadius: 6, padding: 6, marginBottom: 6 }}>
                            <div style={{ fontSize: 11, fontWeight: 'bold', color: '#b76e00', marginBottom: 4 }}>🗑 破棄（{labelOf((_before ? _before.a.action : _mainAction) || '')}の後に行う）</div>
                            {st ? (<>
                              <EffectDiscardPicker state={st} onChange={set} part="left"
                                types={discardTypesOf(x.a.targetFilter || [])} onTypesChange={(t) => updateAltAction(x.i, { targetFilter: withDiscardTypes(x.a.targetFilter || [], t) })} />
                              <div style={{ marginTop: 4 }}><EffectDiscardPicker state={st} onChange={set} part="right" /></div>
                            </>) : (
                              <span style={{ fontSize: 11, color: '#946200' }}>この破棄はここでは編集できない書き方です</span>
                            )}
                          </div>
                        );
                      })}
                      {chipCodes.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
                          {chipCodes.map((c) => (
                            <span key={c} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', background: '#e3f0fd', border: '1px solid #93b5e5', borderRadius: 12, fontSize: 11 }}>
                              {labelOf(c)}{isCantMulti ? '（できない）' : ''}
                              <button type="button" onClick={() => removeChip(c)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#c62828', fontWeight: 'bold', padding: 0, fontSize: 13, lineHeight: 1 }}>×</button>
                            </span>
                          ))}
                        </div>
                      )}
                      {valueRows.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {valueRows.map((r) => (
                            <label key={r.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#1976d2', fontWeight: 'bold' }}>
                              {labelOf(r.code)}
                              <input
                                type="text"
                                value={r.value === undefined || r.value === null ? '' : String(r.value)}
                                onChange={(e) => { const v = e.target.value; r.set(v === '' ? '' : (/^-?\d+$/.test(v) ? Number(v) : v)); }}
                                placeholder="値"
                                style={{ width: 60, padding: '2px 4px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12 }}
                              />
                            </label>
                          ))}
                        </div>
                      )}
                      {/* まとめたアクション（効果1・効果2以降とも）: 原因・キーワード等そのアクション固有の設定は「⚙」から開いて入れる */}
                      {settingsFollowers.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 4, fontSize: 11 }}>
                          <span style={{ color: '#558b2f', fontWeight: 'bold' }}>{doCodes.length >= 2 ? '行う順番:' : 'まとめたアクション:'}</span>
                          {doCodes.length >= 2 && <span style={{ padding: '2px 8px', background: '#f1f8e9', border: '1px solid #aed581', borderRadius: 12 }}>① {CANT_TO_DOABLE_LIVE[_mainAction || ''] ? labelOf(CANT_TO_DOABLE_LIVE[_mainAction || '']) + '（できない）' : labelOf(_mainAction || '')}</span>}
                          {settingsFollowers.map((x) => (
                            <span key={x.i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', background: '#f1f8e9', border: '1px solid #aed581', borderRadius: 12 }}>
                              {doCodes.length >= 2 ? '→ ' + ('①②③④⑤⑥⑦⑧⑨'[bundleAlts.findIndex((y) => y.i === x.i) + 1] || '') + ' ' : ''}
                              {CANT_TO_DOABLE_LIVE[x.a.action || ''] ? labelOf(CANT_TO_DOABLE_LIVE[x.a.action || '']) + '（できない）' : labelOf(x.a.action || '')}
                              {(() => {
                                // 対象をどうするか: 先頭と同じ／別に選んだ対象／まだ選んでいない
                                if (doCodes.length < 2 || BUNDLE_VALUE_ONLY.has(x.a.action || '')) return null;
                                const same = x.a.inheritPrev ? !x.a.inheritOwnTarget : x.a.target === 'same_target';
                                if (same) return <span style={{ fontSize: 10, color: '#666' }}>（対象は①と同じ）</span>;
                                const _dt = describeTarget(x.a.target);
                                // セキュリティ・手札・デッキ等のカードは「枚」で数える
                                const t = (/_(security|hand|deck|trash)(:|$)/.test(String(x.a.target || '')) ? _dt.replace(/体/g, '枚') : _dt) || (((x.a.fromZones || []).length > 0) ? '場所を指定' : '');
                                return t ? <span style={{ fontSize: 10, color: '#666' }}>（{t}）</span> : <span style={{ fontSize: 10, color: '#c62828', fontWeight: 'bold' }}>（対象が未設定）</span>;
                              })()}
                              <button type="button" title="このアクションの対象と、固有の設定（原因・キーワード等）を開く" onClick={() => setEditingEffect(x.i + 1)} style={{ border: '1px solid #7cb342', background: '#fff', color: '#33691e', borderRadius: 10, cursor: 'pointer', padding: '0 7px', fontSize: 11 }}>🎯 対象・設定</button>
                              <button type="button" title="外す" onClick={() => removeAltAction(x.i)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#c62828', fontWeight: 'bold', padding: 0, fontSize: 13, lineHeight: 1 }}>×</button>
                            </span>
                          ))}
                        </div>
                      )}
                      {bundleBlocked && block.action && (
                        <div style={{ fontSize: 10, color: '#946200', marginTop: 2 }}>効果2以降を OR でつないでいるため、アクションを複数選ぶことはできません</div>
                      )}
                    </div>
                  );
                })()}
              </div>
              {/* 位置（上/下/選んで）・裏表は対象欄の右側（🎯アクションの対象数の隣）に統合済み */}
              {/* 登場/使用・進化・リンクのときだけ「💰 コスト増減」を出し、通常の「値」入力は隠す
                  （同じ block.value を使うが、符号付き数値を直接入力させるより
                  増/減ボタン+絶対値入力の方が分かりやすいため）。
                  ※ エンジン側は現状 evolve の value を未参照（要実装）。link は対応済み。
                  増=+N（コスト+N）/ 減=-N（コスト-N）として value に符号付きで保存する。
                  キーワード付与(grant_keyword)のときは、下の「🎁 付与する効果」内の
                  キーワードごとの数値欄で block.value を管理するため、ここでは二重表示を避けて隠す */}
              {_placeSlot('value', (effectAction === 'grant_keyword' || effectAction === 'grant_keyword_to') ? null
              : (effectAction === 'summon' || effectAction === 'summon_appear' || effectAction === 'summon_use' || effectAction === 'evolve' || effectAction === 'link' || effectAction === 'jogress_evolve' || effectAction === 'appear_or_evolve') ? (
                <div className="field">
                  <label>💰 コスト増減</label>
                  {(() => {
                    // 「指定（完全一致）」＝「進化コストNで進化できる」。fixed_cost:N として保存し、増減の value は消す
                    const fixedRaw = isEditingAlt ? editingAlt!.fixedCost : block.fixedCost;
                    const isFixed = fixedRaw !== undefined;
                    const raw = effectValue;
                    // '-'/'+' は「符号だけ決まっていて数値は未定」のプレースホルダー
                    // （キーワードのレシピテンプレート登録時、実際の数値はカードごとに保存された
                    // 値が保存時に差し込まれるため、テンプレート側では数値を空にしておきたい場合に使う。
                    // 保存時（appendStep）はこの2文字をstep.valueへは出力せず、素通りさせる）
                    const isPlaceholder = raw === '-' || raw === '+';
                    const num = raw === undefined || raw === '' || isPlaceholder ? undefined : Number(raw);
                    const sign: 'plus' | 'minus' | '' = isPlaceholder
                      ? (raw === '-' ? 'minus' : 'plus')
                      : (num === undefined || isNaN(num) || num === 0 ? '' : (num > 0 ? 'plus' : 'minus'));
                    const magnitude = isFixed
                      ? String(fixedRaw)
                      : (num === undefined || isNaN(num) ? '' : String(Math.abs(num)));
                    const applyValue = (nextSign: 'plus' | 'minus' | 'fixed', nextMagnitudeStr: string) => {
                      if (nextSign === 'fixed') {
                        updateEffect({ fixedCost: nextMagnitudeStr === '' ? '' : Number(nextMagnitudeStr), value: undefined });
                        return;
                      }
                      const m = nextMagnitudeStr === '' ? undefined : Number(nextMagnitudeStr);
                      if (m === undefined || isNaN(m) || m === 0) {
                        // 数値未入力でも符号の選択だけは保持する（テンプレート用プレースホルダー）
                        updateEffect({ value: nextSign === 'minus' ? '-' : '+', fixedCost: undefined });
                        return;
                      }
                      updateEffect({ value: nextSign === 'minus' ? -m : m, fixedCost: undefined });
                    };
                    const mode: 'plus' | 'minus' | 'fixed' | '' = isFixed ? 'fixed' : sign;
                    return (
                      <div>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <ButtonGroup
                            options={[{ code: 'minus', label: '減' }, { code: 'plus', label: '増' }, { code: 'fixed', label: '指定（完全一致）' }]}
                            value={mode}
                            onChange={(v) => applyValue((v || 'minus') as 'plus' | 'minus' | 'fixed', magnitude)}
                            accentColor="#1976d2"
                          />
                          <input
                            type="text"
                            value={magnitude}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v !== '' && !/^\d+$/.test(v)) return;
                              applyValue(mode === 'fixed' ? 'fixed' : (sign === 'plus' ? 'plus' : 'minus'), v);
                            }}
                            placeholder={isFixed ? 'コスト（例: 2）' : '空欄可（キーワード登録時等）'}
                            style={{ width: 150 }}
                          />
                        </div>
                        {isFixed && (
                          <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                            「コスト{magnitude || 'N'}で進化/登場できる」（元のコストに関係なくこの値を支払う）。⚠ エンジンが対応しているのは「進化」だけです
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {/* 対象が「このカード」または「なし」のときは「アクションの対象数」欄が
                      非表示になるため、取得元エリア（手札/進化元等）から何枚選ぶかをここで
                      別途指定できるようにする。
                      例1:「進化元から特徴セイバーズを持つデジモンカード1枚を、このカードにリンクできる」
                      例2:「自分の手札から、特徴「CS」を持つテイマーカード1枚をコストを支払わず登場できる」
                      （対象なし・取得元フィルタのみ・1枚超を指定したい場合）。
                      summon/summon_appear/summon_use かつ対象が空欄のケースはstep.countとして
                      エンジン実装済み。それ以外（link・evolve、または対象=self/self_card）は
                      現状エンジン未実装（要実装） */}
                  {(() => {
                    const _fcBase = (effectTarget || '').split(':')[0];
                    if (_fcBase !== 'self' && _fcBase !== 'self_card' && _fcBase !== '') return null;
                    const _fcImplemented = _fcBase === '' && ['summon', 'summon_appear', 'summon_use'].includes(effectAction || '');
                    return (
                      <div style={{ marginTop: 8 }}>
                        <label>枚数（取得元エリアから何枚選ぶか・省略時は1枚）</label>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <ButtonGroup
                            options={[{ code: 'eq', label: '完全一致' }, { code: 'le', label: '〜まで' }]}
                            value={effectFromCountQuant}
                            onChange={(v) => updateEffect({ fromCountQuant: (v || 'eq') as 'eq' | 'le' })}
                            accentColor="#1976d2"
                          />
                          <input
                            type="text"
                            value={effectFromCount === undefined ? '' : String(effectFromCount)}
                            onChange={(e) => {
                              const v = e.target.value;
                              if (v === '') { updateEffect({ fromCount: undefined }); return; }
                              if (!/^\d+$/.test(v)) return;
                              updateEffect({ fromCount: Number(v) });
                            }}
                            placeholder="例: 1"
                            style={{ width: 150 }}
                          />
                        </div>
                        {!_fcImplemented && (
                          <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ この組み合わせはエンジン未実装（保存はできますが動作しません）</div>
                        )}
                        {_fcImplemented && effectFromCountQuant === 'le' && (
                          <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠「〜まで」はエンジン未対応（保存はできますが「完全一致」として動作します）</div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              ) : (CANT_TO_DOABLE_LIVE[effectAction] || (_edState && _edState.zone)) ? null /* 破棄は🎯対象の枠の「枚数」で入れる。 「できない」(cant_X)系は値入力自体が不要なため非表示 */ : (
                <div className="field">
                  <label>
                    {effectAction === 'choose_effect' ? '選ぶ数' : effectAction === 'negate' && !effectNegateDeny ? '発揮できる数' : (effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '枚数（置くカードの枚数）' : (findActionEntry(effectAction || '')?.valueLabel || '値')}
                    {(effectAction === 'choose_effect' || (effectAction === 'negate' && !effectNegateDeny)) && <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>（空欄なら1つ）</span>}
                    {effectAction === 'memory' && <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>（自分側のメモリー数。マイナスなら相手側のメモリー数）</span>}
                  </label>
                  <input
                    type="text"
                    value={effectValue === undefined ? '' : String(effectValue)}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === '') updateEffect({ value: undefined });
                      else if (/^\d+$/.test(v)) {
                        // 効果の上限/数値の修正: 下の「増やす／減らす」で選んだ符号を保つ（数字だけ打ち直してもマイナスのまま）
                        const keepMinus = effectAction === 'effect_cap_modify' && Number(effectValue) < 0;
                        updateEffect({ value: keepMinus ? -Number(v) : Number(v) });
                      }
                      else if (effectAction === 'effect_cap_modify' && /^-\d+$/.test(v)) updateEffect({ value: Number(v) });
                      else updateEffect({ value: v });
                    }}
                    placeholder={effectAction === 'summon_token' ? 'トークンのカードNo (例: TK_017)' : '数値 (例: 1000)'}
                  />
                  {/* 効果の上限/数値の修正: 増やす（+）か減らす（−）か。値の符号として保存する（減らす＝マイナスの値。
                      SD01-03「DP消滅効果の上限+1000」＝増やす 1000） */}
                  {effectAction === 'effect_cap_modify' && (() => {
                    const n = Number(effectValue);
                    const minus = !isNaN(n) && n < 0;
                    const setSign = (s: string) => {
                      const abs = Math.abs(Number(effectValue));
                      if (effectValue === undefined || effectValue === '' || isNaN(abs)) return;
                      updateEffect({ value: s === '-' ? -abs : abs });
                    };
                    return (
                      <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <ButtonGroup
                          options={[{ code: '+', label: '増やす（＋）' }, { code: '-', label: '減らす（－）' }]}
                          value={minus ? '-' : '+'}
                          onChange={setSign}
                          accentColor="#6b21a8"
                        />
                        <span style={{ fontSize: 10, color: '#666' }}>
                          {effectValue === undefined || effectValue === '' ? '先に値を入れてください' : `上限/数値を ${minus ? '－' : '＋'}${Math.abs(Number(effectValue)) || ''}`}
                        </span>
                      </div>
                    );
                  })()}
                  {/* トークンを登場させる体数（token_count。1体なら省略して保存） */}
                  {effectAction === 'summon_token' && (() => {
                    const curCount = (isEditingAlt ? editingAlt!.tokenCount : block.tokenCount) || 1;
                    return (
                      <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 11, color: '#555' }}>体数</span>
                        <input
                          type="number"
                          min={1}
                          value={curCount}
                          onChange={(e) => {
                            const n = Math.max(1, parseInt(e.target.value, 10) || 1);
                            updateEffect({ tokenCount: n > 1 ? n : undefined });
                          }}
                          style={{ width: 60 }}
                        />
                        <span style={{ fontSize: 11, color: '#555' }}>体</span>
                      </div>
                    );
                  })()}
                  {/* 値の数え方（対象数と同じボタン）: 指定なし / 全て / 完全一致 / 〜まで / 〜なるまで */}
                  {effectAction === 'choose_effect' ? (
                    <div style={{ marginTop: 4, fontSize: 11, color: '#0f766e', lineHeight: 1.6 }}>
                      🔀 選択肢は「効果を発揮」欄の「🔀 選択肢」で追加・編集します。<br />
                      <span style={{ color: '#c62828' }}>⚠ エンジン未実装</span>
                    </div>
                  ) : (
                  <div style={{ marginTop: 4 }}>
                    <ButtonGroup
                      options={[{ code: '', label: '指定なし' }, { code: 'all', label: '全て' }, { code: 'exact', label: '完全一致' }, { code: 'up_to', label: '〜まで' }, { code: 'until', label: '〜なるまで' }]}
                      value={(isEditingAlt ? editingAlt!.valueMode : block.valueMode) || ''}
                      onChange={(v) => updateEffect({ valueMode: (v || undefined) as 'all' | 'exact' | 'up_to' | 'until' | undefined })}
                      accentColor="#1976d2"
                    />
                  </div>
                  )}
                </div>
              ))}
              {isEditingAlt && COST_LIMIT_MOD_ACTIONS.has(effectAction) && (
                <div className="field" style={{ marginTop: 8 }}>
                  <label>
                    <input
                      type="checkbox"
                      checked={effectApplyCostModToPrev}
                      onChange={(e) => updateEffect({ applyCostModToPrev: e.target.checked })}
                    />
                    ☑ 直前の効果に適用する
                  </label>
                  <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                    ONの場合、この効果は独立したステップにはならず、直前の効果（効果{editingEffect}）の
                    「登場/使用コスト◯以下」の閾値を、上の「値」「～ごとに（倍率設定）」の設定に応じて動的に増減させます。
                  </div>
                  <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                    「〜なら、上限+N」は、下の「🎯 発動条件」に条件を入れます（条件を満たすときだけ増減）。
                  </div>
                  {((editingAlt!.conditions || []).some((p) => p.base) || (editingAlt!.conditionsChain || []).some((e) => e.conditions.some((p) => p.base))) && editingAlt!.applyCostModToPrev && (
                    <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: 条件は保存されますが、対戦ではまだ条件を見ず、常に増減します</div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        {/* === 📐 ルール（アクション欄＝「その他のアクション」欄のすぐ下に配置。
            メインアクションが対応している場合のみ。block.action（効果1）に紐づく設定のため、
            効果2以降を編集中は非表示にする（効果1を選び直せば再表示される） === */}
        {effActionAllowsRules && (
          <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }}>
            <label>📐 ルール（メインアクションに紐づく追加処理）</label>
            <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>
              💡 各ルール = メインアクションと同じ「アクション + 対象 + 値 + 条件」の構造。
              例（デッキオープン）: ルール「アクション=手札に加える / 値=1 / 条件: 色=緑, タイプ=デジモン」
            </div>
            <div style={{ border: '1px solid #d8e0f0', borderRadius: 4, padding: 8, background: '#f3f6fc' }}>
              {effRuleSteps.length === 0 && (
                <div style={{ color: '#888', fontSize: 11, padding: '4px 0' }}>（ルール未追加）</div>
              )}
              {effRuleSteps.map((rs, i) => {
                const move = (dir: -1 | 1) => {
                  const next = effRuleSteps.slice();
                  [next[i], next[i + dir]] = [next[i + dir], next[i]];
                  setEffRuleSteps(next);
                };
                return (
                  <RuleStepEditor
                    key={i}
                    index={i}
                    step={rs}
                    dict={dict}
                    onChange={(patch) => setEffRuleSteps(effRuleSteps.map((x, j) => (j === i ? { ...x, ...patch } : x)))}
                    onRemove={() => setEffRuleSteps(effRuleSteps.filter((_, j) => j !== i))}
                    onUp={i > 0 ? () => move(-1) : undefined}
                    onDown={i < effRuleSteps.length - 1 ? () => move(1) : undefined}
                    isAttackTrigger={isAttackTrigger}
                  />
                );
              })}
              <button
                onClick={() => setEffRuleSteps([...effRuleSteps, { action: '' }])}
                style={{
                  padding: '4px 10px', border: '1px dashed #88a', background: 'white',
                  borderRadius: 3, cursor: 'pointer', fontSize: 12, color: '#3b6cd1', marginTop: 4,
                }}
              >
                ＋ ルールを追加
              </button>
            </div>
          </div>
        )}

        {/* OR/AND（複数アクションの組合せ方）: 📐ルールより下に配置
            （その他のアクションとは別の設定なので、混同しないよう枠と背景色で視覚的に分ける）。
            「その後」は各効果タブの「アクション」欄の隣にあるチェックボックスで個別に指定する。
            alt_evolve/burst_evolve/アプ合体/ジョグレス進化はアクション自体が無いため丸ごと非表示 */}
        {/* ⏳ ディレイ: 汎用の「複数アクション」の代わりに、ディレイで発動する効果の欄を出す */}
        {!isSpecialEvolveTrigger && isDelayBlock && (
          <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }}>
            <div style={{ padding: 10, background: '#f5eefc', border: '2px solid #9333ea', borderRadius: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <b style={{ color: '#6b21a8' }}>⏳ ディレイで発動する効果</b>
                <button
                  type="button"
                  onClick={addDelayEffect}
                  style={{ padding: '4px 10px', border: '1px dashed #9333ea', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#9333ea' }}
                >
                  ＋ ディレイ効果を追加
                </button>
              </div>
              <div style={{ fontSize: 11, color: '#555', marginTop: 4 }}>
                このカードを破棄したときに、上から順番に発動します（ディレイを使わなかったときは発動しません）。
                前の効果が実行できなくても次の効果は実行されるので、テキストの「その後、〜なら…」もそのまま次のディレイ効果として追加し、「〜なら」は発動条件に入れてください。
              </div>
              {delayEnd === 0 ? (
                <div style={{ fontSize: 11, color: '#c62828', marginTop: 6 }}>（ディレイ効果が未設定です。「＋ ディレイ効果を追加」で追加してください）</div>
              ) : (
                <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {altActions.slice(0, delayEnd).map((a, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button type="button" onClick={() => setEditingEffect(i + 1)} style={altBtnStyle(editingEffect === i + 1)}>
                        ディレイ効果{i + 1}
                      </button>
                      <span style={{ fontSize: 12, color: '#333' }}>{describeEffect(a.action, a.value, a.target, a.conditions) || '(未設定)'}{a.optionalBy === 'opponent' ? '【相手が選ぶ】' : ''}</span>
                      <button
                        type="button"
                        onClick={() => removeAltAction(i)}
                        title="このディレイ効果を削除"
                        style={{ marginLeft: 'auto', padding: '2px 6px', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 10 }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {editingEffect > 0 && (
                <button type="button" onClick={() => setEditingEffect(0)} style={{ ...altBtnStyle(false), marginTop: 6 }}>
                  ← ディレイ本体（効果1）の設定に戻る
                </button>
              )}
            </div>
          </div>
        )}
        {/* 🔀 複数アクション: 条件チェーン（＋条件を追加）と同じ発想で、効果を追加する
            その場でAND/ORを選ぶ。選んだ結合方法が直前の区間と同じならそのまま同じ区間に
            追加、違えば自動的に「その後」区切りで新しい区間を開始する（addAltActionWithOp）。
            既存の効果の結合方法を後から変えたい場合は、各効果タブの「アクション」欄の隣にある
            「その後」チェック＋区間の結合ボタンで個別に調整できる */}
        {!isSpecialEvolveTrigger && !isDelayBlock && (
        <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }}>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
            padding: '4px 10px', background: '#f5eefc', border: '1px solid #d8b4fe', borderRadius: 14,
          }}>
            <span style={{ fontSize: 10, color: '#9333ea', fontWeight: 'bold' }}>🔀 複数アクション</span>
            <button
              type="button"
              onClick={() => addAltActionWithOp('and')}
              style={{ padding: '4px 10px', border: '1px dashed #9333ea', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#9333ea' }}
            >
              + ANDで追加（両方行う）
            </button>
            <button
              type="button"
              onClick={() => addAltActionWithOp('or')}
              style={{ padding: '4px 10px', border: '1px dashed #9333ea', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#9333ea' }}
            >
              + ORで追加（どちらかを選ぶ）
            </button>
            {altActions.length > 0 && (
              <button
                type="button"
                onClick={clearAltActions}
                title="複数アクションを解除し、効果1だけに戻す"
                style={{ padding: '4px 10px', border: '1px solid #bbb', background: '#f5f5f5', color: '#666', borderRadius: 3, cursor: 'pointer', fontSize: 11 }}
              >
                ✕ 複数アクションを解除
              </button>
            )}
          </div>
        </div>
        )}

        {/* 「編集中」の効果切替 + 設定内容一覧 */}
        {!isSpecialEvolveTrigger && altActions.length > 0 && !(isDelayBlock && delayEnd === altActions.length) && (
          <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }}>
            {isDelayBlock && (
              <div style={{ fontSize: 11, color: '#c62828', marginBottom: 4 }}>
                ⚠ ディレイの外（「その後」）に効果があります。ディレイを使わなくても発動してしまうので、テキストがディレイの中の効果なら、その効果の「その後」のチェックを外してディレイ効果にしてください。
              </div>
            )}
            <div style={{ fontSize: 11, color: '#666', marginBottom: 4 }}>
              💡 編集中の効果を選んでください。上のアクション/対象/対象数/発動条件/場所/期間は選んだ効果に反映されます。
              「+ ANDで追加」「+ ORで追加」は直前の区間と結合方法が違えば自動的に「その後」で区切ります。
              既存の効果の結合方法を後から変えたい場合は、その効果タブの「アクション」欄の隣の「その後」で調整できます。
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <button type="button" onClick={() => setEditingEffect(0)} style={altBtnStyle(editingEffect === 0)}>
                効果1
              </button>
              {altActions.map((a, i) => (i < leadBundleCount || (i > 0 && a.inheritPrev && i > leadBundleCount)) ? null : (
                <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                  <button type="button" onClick={() => setEditingEffect(i + 1)} style={altBtnStyle(editingEffect === i + 1)}>
                    {effectTabLabel(i)}
                  </button>
                  <button
                    type="button"
                    onClick={() => removeAltAction(i)}
                    title="この効果を削除"
                    style={{ padding: '2px 6px', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 10 }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
            {/* 選択内容の一覧表示: 押したボタンの表記をそのまま連結して書き出す。
                thenBreakが立っている効果には「（その後）」を付けて見分けられるようにする */}
            <div style={{ marginTop: 8, padding: 8, background: 'white', border: '1px solid #d4b8f0', borderRadius: 4 }}>
              <div style={{ fontSize: 11, color: '#9333ea', fontWeight: 'bold', marginBottom: 4 }}>📋 設定内容</div>
              <div style={{ fontSize: 12, color: '#333', lineHeight: 1.8 }}>
                <div>効果1：{describeEffect(block.action, block.value, block.target, block.conditions) || '(未設定)'}{block.optionalBy === 'opponent' ? '【相手が選ぶ】' : ''}（{(block.altActionsOp === 'and') ? 'AND' : 'OR'}区間開始）</div>
                {(() => { const choiceLabels = choiceLabelsOf(block); return altActions.map((a, i) => (
                  <div key={i}>
                    {choiceLabels[i] ? <span style={{ marginLeft: choiceLabels[i]!.endsWith('の続き') ? 32 : 16 }} /> : null}{(a.inheritPrev || i < leadBundleCount) ? '　└ 続けて' : '効果' + (i + 2)}{(a.inheritPrev || i < leadBundleCount) ? '' : a.thenBreak ? (a.action === 'choose_effect' ? '（その後・以下から選ぶ）' : `（その後・${(a.thenBreakOp === 'and') ? 'AND' : 'OR'}区間開始）`) : ''}{choiceLabels[i] ? `【${choiceLabels[i]}】` : (a.chainPrev ? '（↳ 直前の選択肢の続き・その後）' : '')}：{describeEffect(a.action, a.value, a.target, a.conditions) || '(未設定)'}{a.optionalBy === 'opponent' ? '【相手が選ぶ】' : ''}
                  </div>
                )); })()}
              </div>
            </div>
          </div>
        )}



        {/* 📍 場所（取得元エリア）: 登場/使用・進化はビルトインのため常時対象、
            それ以外は辞書の hasFromZones=true のアクションのみ表示。編集中の効果に対して読み書き。
            「〇〇に置く」(isPlaceActive)はアクション欄側（〇〇に置くボタンの警告文の下）に
            専用の📥場所（どこから置くか）パネルを別途持つため、二重表示を避けるためこちらを
            出さない。「破棄する」(isDiscardActive)も同様に専用の📥場所（どこから破棄するか）
            パネルを別途持つため、二重表示を避けるためこちらを出さない */}
        {_placeSlot('src', !effectIsPlaceActive && !(DISCARD_ACTION_CODES.has(getActionVariant(effectAction || '')?.base || (effectAction || '')) || effectAction === 'discard') && effectAction !== 'return_deck' && effectAction !== 'add_to_hand'
          && (BUILTIN_FROM_ZONE_ACTIONS.has(effectAction) || !!dict.actions.find((a) => a.code === effectAction)?.hasFromZones)
          && (() => {
          const zones = effectFromZones;
          const op = effectFromZonesOp;
          const toggleZone = (code: string) => {
            const next = zones.includes(code) ? zones.filter((z) => z !== code) : [...zones, code];
            updateEffect({ fromZones: next });
          };
          return (
            <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8 }}>
              <label>📍 場所</label>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {FROM_ZONES.map((z) => {
                  const active = zones.includes(z.code);
                  return (
                    <button
                      key={z.code}
                      type="button"
                      onClick={() => toggleZone(z.code)}
                      style={{
                        padding: '3px 9px', borderRadius: 5,
                        border: active ? '2px solid #1a4f8a' : '1px solid #bbb',
                        background: active ? '#1a4f8a' : '#f5f5f5',
                        color: active ? '#fff' : '#333',
                        fontWeight: active ? 'bold' : 'normal',
                        cursor: 'pointer', fontSize: 11,
                      }}
                    >
                      {z.label}
                    </button>
                  );
                })}
              </div>
              {zones.length >= 2 && (
                <div style={{ marginTop: 6, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                  <span style={{ color: '#666' }}>結合:</span>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name={`fromZonesOp_${index}_${editingEffect}`}
                      checked={op === 'or'}
                      onChange={() => updateEffect({ fromZonesOp: 'or' })}
                      style={{ margin: 0 }}
                    />
                    OR（いずれか）
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 2, cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name={`fromZonesOp_${index}_${editingEffect}`}
                      checked={op === 'and'}
                      onChange={() => updateEffect({ fromZonesOp: 'and' })}
                      style={{ margin: 0 }}
                    />
                    AND（全て）
                  </label>
                </div>
              )}
              {zones.some((z) => z !== 'evo_source' && z !== 'stacked_cards' && z !== 'linked') && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 誰の場所か</div>
                  <ButtonGroup
                    options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                    value={effectFromZoneOwner || ''}
                    onChange={(v) => updateEffect({ fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                    accentColor="#1a4f8a"
                  />
                </div>
              )}
              {/* 場所に「進化元」/「重ねられているカード」を含む場合のみ: どのデジモンの
                  進化元から探すか ('self'=このデジモン / 'other'=他のデジモン / 未指定='指定なし')。
                  「他のデジモン」のときだけ「自分/相手」を追加表示する */}
              {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                <EvoSourceOwnerPicker label={zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの対象' : '進化元の対象'} owner={effectEvoSourceOwner} zoneOwner={effectFromZoneOwner} cardType={effectEvoSourceCardType} accent="#1a4f8a"
                  onChange={(p) => updateEffect(p)}
                  holder={{ pairs: effectEvoHolderFilter, chain: effectEvoHolderFilterChain, dict, onChange: (p) => updateEffect(p) }} />
              )}
              {/* 場所に「リンクカード」を含む場合のみ: どのデジモンのリンクカードから探すか */}
              {zones.includes('linked') && (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>リンクカードの対象</div>
                  <ButtonGroup
                    options={[
                      { code: '', label: '指定なし' },
                      { code: 'self', label: 'このデジモン' },
                      { code: 'other', label: '他のデジモン' },
                    ]}
                    value={effectLinkedOwner || ''}
                    onChange={(v) => updateEffect({ linkedOwner: (v || undefined) as 'self' | 'other' | undefined })}
                    accentColor="#1a4f8a"
                  />
                  {effectLinkedOwner === 'other' && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>👤 自分/相手</div>
                      <ButtonGroup
                        options={[{ code: '', label: 'どちらでも' }, { code: 'self', label: '自分' }, { code: 'opponent', label: '相手' }]}
                        value={effectFromZoneOwner || ''}
                        onChange={(v) => updateEffect({ fromZoneOwner: (v || undefined) as 'self' | 'opponent' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                </div>
              )}
              {/* 場所に「セキュリティ」/「進化元」/「重ねられているカード」を含む場合のみ:
                  積み重ね順の上/下どちらから見るか */}
              {(zones.includes('security') || zones.includes('evo_source') || zones.includes('stacked_cards') || zones.includes('deck')) && (
                <div style={{ marginTop: 6, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {zones.includes('deck') && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 デッキの位置</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                        value={effectDeckSourcePosition || ''}
                        onChange={(v) => updateEffect({ deckSourcePosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                  {zones.includes('security') && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 セキュリティの位置</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }]}
                        value={effectSecurityPosition || ''}
                        onChange={(v) => updateEffect({ securityPosition: (v || undefined) as 'top' | 'bottom' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                  {(zones.includes('evo_source') || zones.includes('stacked_cards')) && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 {zones.includes('stacked_cards') && !zones.includes('evo_source') ? '重ねられているカードの位置' : '進化元の位置'}</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }]}
                        value={effectEvoSourcePosition || ''}
                        onChange={(v) => updateEffect({ evoSourcePosition: (v || undefined) as 'top' | 'bottom' | 'select' | undefined })}
                        accentColor="#1a4f8a"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })())}

        {/* 🎯 追加の対象: 「対象」ボックスの「追加」チェックボックスONで表示。対象1に加えて
            2体目以降の当事者を自由に追加できる汎用機能。全アクション共通（このカード自身を
            暗黙の当事者にする設計は廃止し、必要なら対象1/対象2...のどちらでも「このカード」を
            明示的に選べるようにする）。対象1と同じコード体系（TARGET_SEL_L1/L2）＋
            各枠ごとに独立した「対象の条件」を持てる ⚠ エンジン未実装（保存はできますが動作しません） */}
        {hasExtraTargets && (() => {
          const setExtraTargets = (next: ExtraTarget[]) => updateEffect({ extraTargets: next });
          const addExtraTarget = () => setExtraTargets([...effectExtraTargets, { target: '' }]);
          const removeExtraTarget = (idx: number) => setExtraTargets(effectExtraTargets.filter((_: ExtraTarget, i: number) => i !== idx));
          const updateExtraTarget = (idx: number, patch: Partial<ExtraTarget>) => {
            const next = effectExtraTargets.slice();
            next[idx] = { ...next[idx], ...patch };
            setExtraTargets(next);
          };
          return (
            <div className="field" style={{ marginTop: 8, background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
              <label style={{ fontWeight: 'bold', color: '#b76e00' }}>
                🎯 追加の対象
                <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>
                  （対象1に加えてもう1体以上の当事者。例:「バトルする」で
                  「自分の他のデジモン1体と相手のデジモン1体を戦わせる」）
                </span>
              </label>
              {effectExtraTargets.map((et: ExtraTarget, idx: number) => {
                const etBase = (et.target || '').split(':')[0];
                const etSuffix = (et.target || '').substring(etBase.length);
                const etCurL1L2 = TARGET_SEL_CODE_TO_L1L2[etBase] || { l1: '', l2: '' };
                const setEtTarget = (l1: string, l2?: string) => {
                  if (!l1) { updateExtraTarget(idx, { target: '' }); return; }
                  if (l1 === 'self') { updateExtraTarget(idx, { target: 'self_card' }); return; }
                  const useL2 = l2 || tgtKeepL2(etCurL1L2.l1, etCurL1L2.l2, l1) || 'digimon';
                  updateExtraTarget(idx, { target: (TARGET_SEL_L1L2_TO_CODE[l1 + ':' + useL2] || '') + etSuffix });
                };
                const etL2Options = TARGET_SEL_L2[etCurL1L2.l1] || [];
                const etHideCount = etBase === 'self' || etBase === 'self_card' || etBase === 'same_target' || !etBase;
                return (
                  <div key={idx} style={{ marginTop: idx === 0 ? 4 : 8, paddingTop: idx === 0 ? 0 : 8, borderTop: idx === 0 ? 'none' : '1px dashed #ffd591' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ fontSize: 11, fontWeight: 'bold', color: '#b76e00' }}>対象{idx + 2}</div>
                      <button
                        type="button"
                        onClick={() => removeExtraTarget(idx)}
                        style={{ fontSize: 10, color: '#c62828', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 4px' }}
                      >
                        ✕ 削除
                      </button>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 }}>
                      <MultiButtonGroup
                        options={tgtToggleOptions(etCurL1L2.l1)}
                        values={tgtToggleValues(etCurL1L2.l1)}
                        onToggle={(code, on) => setEtTarget(tgtToggleNextL1(etCurL1L2.l1, code, on))}
                        accentColor="#b76e00"
                      />
                      <ButtonGroup
                        options={TARGET_SEL_L1_REST}
                        value={TGT_TOGGLE_L1.has(etCurL1L2.l1) ? TARGET_SEL_NONE_ACTIVE : etCurL1L2.l1}
                        onChange={(l1) => setEtTarget(l1)}
                        accentColor="#b76e00"
                      />
                    </div>
                    {etL2Options.length > 0 && (
                      <div style={{ marginTop: 4 }}>
                        <ButtonGroup
                          options={etL2Options}
                          value={etCurL1L2.l2}
                          onChange={(l2) => setEtTarget(etCurL1L2.l1, l2)}
                          accentColor="#b76e00"
                        />
                      </div>
                    )}
                    {!etHideCount && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🎯 対象数</div>
                        <TargetCountField
                          suffix={etSuffix}
                          onChange={(v) => updateExtraTarget(idx, { target: etBase + v })}
                        />
                      </div>
                    )}
                    <div style={{ marginTop: 6 }}>
                      <ConditionChainField
                        chain={et.targetFilterChain}
                        legacyPairs={[]}
                        onChainChange={(next) => updateExtraTarget(idx, { targetFilterChain: next })}
                        dict={dict}
                        titleBase={(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置き先の条件' : '対象の条件'}
                        theme="action"
                        extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, targetL2: etCurL1L2.l2 as 'digimon' | 'tamer' | 'card' | '' }}
                        commonConditions={et.targetFilter}
                        onCommonConditionsChange={(next) => updateExtraTarget(idx, { targetFilter: next })}
                      />
                    </div>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={addExtraTarget}
                style={{ marginTop: 8, fontSize: 11, padding: '3px 8px', background: '#fff', border: '1px solid #ffd591', borderRadius: 4, cursor: 'pointer', color: '#b76e00' }}
              >
                + 対象を追加
              </button>
              {effectAction === 'combat' ? (
                <div style={{ marginTop: 6, fontSize: 10, color: '#666' }}>
                  「バトルする」では対象2が「バトルする相手」として使われます（対象3以降は未対応）。
                </div>
              ) : (
                <div style={{ marginTop: 6, fontSize: 10, color: '#2e7d32' }}>
                  対象1と同じアクションを、追加した対象それぞれにも順番に実行します。
                </div>
              )}
            </div>
          );
        })()}

        {/* 上/下（デッキに戻す位置など）: 辞書の hasDeckPosition=true なアクションのみ表示。
            両方チェック＝「どちらか選んで」はエンジン未対応（'top'以外は全て下として扱われる）。
            OR/AND/その後で「効果2」以降を編集中のときは、そちらのアクション/位置を見る
            （常にblock=効果1側を見てしまうと、効果2で「デッキに戻す」を選んでも出てこない）。
            「破棄する」は対象欄側の位置表示と重複するため除外する */}
        {!(() => {
          const discardZoneBasesForDeckPos = new Set(DISCARD_ZONE_MAP.map((z) => getActionVariant(z.action)?.base || z.action));
          const effectActionBaseForDeckPos = getActionVariant(effectAction || '')?.base || (effectAction || '');
          return discardZoneBasesForDeckPos.has(effectActionBaseForDeckPos) || effectAction === 'discard';
        })() && !!dict.actions.find((a) => a.code === effectAction)?.hasDeckPosition && (() => {
          const effectDeckPosition = isEditingAlt ? editingAlt!.deckPosition : block.deckPosition;
          return (
            <div className="field" style={{ marginTop: 8 }}>
              <label>📍 {effectAction === 'return_deck' ? 'デッキのどこに戻すか（上/下）' : '上/下'}</label>
              <ButtonGroup
                options={[
                  { code: 'top', label: '上' },
                  { code: 'bottom', label: '下' },
                  { code: 'both', label: '上か下' },
                ]}
                value={effectDeckPosition || ''}
                onChange={(v) => updateEffect({ deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                accentColor="#1976d2"
              />
            </div>
          );
        })()}

        {/* 効果2以降で、直前の効果にまとめたアクション（inheritPrev）を編集しているとき: 対象・期間・発動条件は直前の効果と同じ */}
        {/* 効果2（効果1にまとめたもの）でも出す。以前は効果3以降だけで、効果2は対象・期間を変えても保存で効果1のものに戻っていた（BT27-080） */}
        {isEditingAlt && (editingAlt!.inheritPrev || (editingAlt!.bundle && editingEffect <= leadBundleCount)) && editingEffect >= 1 && (() => {
          const cur = editingAlt!;
          let h = editingEffect - 2;
          while (h >= 0 && altActions[h] && (altActions[h].inheritPrev || (altActions[h].bundle && h < leadBundleCount))) h--;
          const parentEff = h + 2; // 効果番号（効果1=1）
          const parentAction = h >= 0 ? altActions[h].action : block.action;
          const noTarget = BUNDLE_VALUE_ONLY.has(cur.action || '');           // リカバリー等: 対象を取らない
          const canShare = !BUNDLE_VALUE_ONLY.has(parentAction || '');        // 先頭が対象を取らないなら「同じ」は選べない
          const own = cur.inheritPrev ? !!cur.inheritOwnTarget : cur.target !== 'same_target';
          const setOwn = (v: boolean) => {
            if (cur.inheritPrev) updateEffect(v ? { inheritOwnTarget: true } : { inheritOwnTarget: undefined, target: '', targetFilter: [], targetFilterChain: undefined });
            else updateEffect(v ? { target: '' } : { target: 'same_target', targetFilter: [], targetFilterChain: undefined });
          };
          const tgtBtn = (on: boolean) => ({ padding: '2px 8px', border: on ? '2px solid #558b2f' : '1px solid #bbb', background: on ? '#558b2f' : 'white', color: on ? 'white' : '#333', borderRadius: 3, cursor: 'pointer', fontSize: 11 });
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, marginTop: 6, padding: '4px 8px', background: '#f1f8e9', border: '1px solid #aed581', borderRadius: 4 }}>
              <b>効果{parentEff}にまとめたアクションです</b>
              {!noTarget && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  🎯 対象:
                  {canShare && <button type="button" onClick={() => setOwn(false)} style={tgtBtn(!own)}>効果{parentEff}と同じ</button>}
                  <button type="button" onClick={() => { if (!own) setOwn(true); }} style={tgtBtn(own)}>別に選ぶ</button>
                </span>
              )}
              <span style={{ fontSize: 10, color: '#666' }}>（{noTarget ? '' : own ? '対象は下の対象の欄で選びます。' : '対象の欄で選ぶと「別に選ぶ」になります。'}期間・発動条件は効果{parentEff}と同じなので、入れなくて大丈夫です）</span>
              <button type="button" onClick={() => setEditingEffect(parentEff - 1)} style={{ padding: '2px 8px', border: '1px solid #7cb342', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11 }}>← 効果{parentEff}に戻る</button>
              {cur.inheritPrev && <button type="button" onClick={() => updateEffect({ inheritPrev: undefined, inheritOwnTarget: undefined })} style={{ padding: '2px 8px', border: '1px solid #e65100', background: 'white', color: '#e65100', borderRadius: 3, cursor: 'pointer', fontSize: 11 }}>まとめるのをやめる（この効果だけの対象・期間・発動条件にする）</button>}
            </div>
          );
        })()}
        {/* 新しいアクション専用の項目（支払うコスト-の登場/進化、効果の上限の種類 等）。効果1・効果2以降共通 */}
        <ActionParamsPanel
          action={effectAction}
          params={isEditingAlt ? editingAlt!.actionParams : block.actionParams}
          onChange={(next) => updateEffect({ actionParams: next })}
        />
        {/* 効果の上限/数値を修正: 「直前の効果に適用する」（LM-001「このDP消滅効果の上限+1000」）。紫の枠のすぐ下に出す */}
        {effectAction === 'effect_cap_modify' && (() => {
          const attr = (isEditingAlt ? editingAlt!.actionParams : block.actionParams)?.cap_attr;
          const attrLabel = ({ dp: 'DP', cost: 'コスト', lv: 'Lv' } as Record<string, string>)[attr || ''];
          return (
            <div className="field" style={{ marginTop: 4, background: '#f3e8ff', padding: 8, borderRadius: 4, border: '1px solid #d8b4fe' }}>
              {!isEditingAlt ? (
                <div style={{ fontSize: 11, color: '#6b21a8' }}>
                  💡「直前の効果に適用する」（この効果の消滅等だけ上限を変える）は効果2以降で使えます。消滅などの効果の後ろに、この効果を追加してください。
                </div>
              ) : !attrLabel ? (
                <div style={{ fontSize: 11, color: '#6b21a8' }}>💡 上の「何の上限か」（DP／コスト／Lv）を選ぶと「直前の効果に適用する」を選べます。</div>
              ) : (
                <>
                  <label style={{ fontSize: 12, fontWeight: 'bold', color: '#6b21a8', display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                    <input type="checkbox" checked={!!editingAlt!.applyCostModToPrev} onChange={(e) => updateEffect({ applyCostModToPrev: e.target.checked })} style={{ margin: 0 }} />
                    ☑ 直前の効果に適用する
                  </label>
                  <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                    ONの場合、この効果は独立した効果にはならず、直前の効果（効果{editingEffect}）の「{attrLabel}◯以下」の上限を、
                    「値」「～ごとに（倍率設定）」の設定に応じて増減させます。
                  </div>
                  <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>
                    「〜なら、上限+N」は、下の「🎯 発動条件」に条件を入れます（条件を満たすときだけ増減）。
                  </div>
                  {((editingAlt!.conditions || []).some((p) => p.base) || (editingAlt!.conditionsChain || []).some((e) => e.conditions.some((p) => p.base))) && editingAlt!.applyCostModToPrev && (
                    <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応: 条件は保存されますが、対戦ではまだ条件を見ず、常に増減します</div>
                  )}
                </>
              )}
            </div>
          );
        })()}

        {/* immune_effects 専用:「相手の効果を受けない」の対象範囲
            （デジモン/テイマー/オプション全て なのか、デジモンの効果のみ なのか） */}
        {/* 効果1にまとめた効果（bundle）の「効果を受けない」も同じ欄で設定する
            （P-162「DPをマイナスされず、【退化】の効果を受けない」＝DPマイナスされない＋効果を受けない（退化）） */}
        {(effectAction === 'immune_effects' || immuneBundleIdx >= 0) && (
          <div className="field" style={{ marginTop: 8, background: '#fdf2f8', padding: 8, borderRadius: 4, border: '1px solid #f5b8d8' }}>
            <div style={{ fontWeight: 'bold', color: '#9d174d', marginBottom: 4, fontSize: 12 }}>
              🛡 相手のどの効果を受けないか
            </div>
            <ButtonGroup
              options={[
                { code: '', label: 'カード（デジモン/テイマー/オプション問わず）' },
                { code: 'digimon', label: 'デジモンの効果のみ' },
                { code: 'tamer', label: 'テイマーの効果のみ' },
                { code: 'option', label: 'オプションの効果のみ' },
                { code: 'declared', label: '宣言したカテゴリーの効果（カードカテゴリーを宣言する と組み合わせる）' },
                // 「【退化】の効果を受けない」（source_type:'dedigivolve'）
                { code: 'dedigivolve', label: '【退化】の効果' },
              ]}
              value={(effectAction !== 'immune_effects' ? altActions[immuneBundleIdx]?.actionParams?.source_type : isEditingAlt ? editingAlt!.actionParams?.source_type : block.immuneCardType) || ''}
              onChange={(v) => {
                if (effectAction !== 'immune_effects') {
                  const ap = { ...(altActions[immuneBundleIdx]?.actionParams || {}) };
                  if (v) ap.source_type = v; else delete ap.source_type;
                  updateAltAction(immuneBundleIdx, { actionParams: Object.keys(ap).length > 0 ? ap : undefined });
                  return;
                }
                // 効果2以降は専用欄が無いので actionParams.source_type に持つ（JSON は同じ step.source_type）
                if (isEditingAlt) {
                  const ap = { ...(editingAlt!.actionParams || {}) };
                  if (v) ap.source_type = v; else delete ap.source_type;
                  updateEffect({ actionParams: Object.keys(ap).length > 0 ? ap : undefined });
                } else update('immuneCardType', (v || '') as 'digimon' | 'tamer' | 'option' | 'declared' | 'dedigivolve' | '');
              }}
              accentColor="#9d174d"
            />
            <div style={{ fontSize: 10, color: '#c62828', marginTop: 4 }}>
              ⚠ 「デジモンの効果のみ」「オプションの効果のみ」は保存はできますが、現状エンジンが
              絞り込みを見ておらず、常に相手の効果全てをブロックする動作になります（別途エンジン
              実装が必要です）
            </div>
          </div>
        )}

        {/* memory_plus 専用: このターン終了時メモリー-N */}
        {block.action === 'memory_plus' && (
          <div className="field" style={{ marginTop: 8, background: '#eef4ff', padding: 8, borderRadius: 4, border: '1px solid #b3c8ff' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontWeight: 'bold', color: '#1a5fb4' }}>
              <input
                type="checkbox"
                checked={!!block.revertAtTurnEnd}
                onChange={(e) => update('revertAtTurnEnd', e.target.checked)}
              />
              このターン終了時にメモリーを-N（revert_at_turn_end）
            </label>
            <span style={{ fontSize: 10, color: '#666' }}>
              「メモリーを+Nする。このターン終了時、メモリーを-Nする。」のカード用（グラビティブレス / メタルグレイモン等）
            </span>
          </div>
        )}

        {/* 対象と取得元を使うアクション（進化・リンク・登場等）: 紫の枠。中身は下の対象欄・上の📍場所・取得元カードの条件・値を _placeSlot で描く */}
        {(effectGroupMode === 'two' || effectGroupMode === 'one') && !isSpecialEvolveTrigger && (() => {
          const g = effectGroupMode === 'two' ? TWO_PART_ACTIONS[effectAction || ''] : ONE_PART_ACTIONS[effectAction || ''];
          const gl = effectTargetLabel ? effectTargetLabel.label : '対象';
          return (
            <div style={{ ...EVO_BOX_STYLE, marginTop: 8 }}>
              <div style={EVO_BOX_TITLE_STYLE}>🟪 {g.title}</div>
              {effectGroupMode === 'two' ? (
                <>
                  <div style={UNDER_SUB_BOX_STYLE}>
                    <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>① {gl}（数・条件）</div>
                    <div ref={placeSlotRefs.target} />
                  </div>
                  <div style={UNDER_SUB_BOX_STYLE}>
                    <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>② {g.second}</div>
                    <div ref={placeSlotRefs.src} />
                    <div ref={placeSlotRefs.fromFilter} />
                    <div ref={placeSlotRefs.value} />
                  </div>
                </>
              ) : (
                <div style={UNDER_SUB_BOX_STYLE}>
                  <div style={{ fontSize: 11, fontWeight: 'bold', color: '#6a1b9a' }}>{g.second}</div>
                  <div ref={placeSlotRefs.target} />
                  <div ref={placeSlotRefs.src} />
                  <div ref={placeSlotRefs.fromFilter} />
                  <div ref={placeSlotRefs.value} />
                </div>
              )}
            </div>
          );
        })()}
        {/* 対象 / 対象数 (アクションのターゲット)。〇〇に置くでは紫の枠の中（_placeSlot） */}
        {_placeSlot('target', (() => {
          // alt_evolve/burst_evolve/アプ合体/ジョグレス進化は対象という概念自体が無い
          if (isSpecialEvolveTrigger) return null;
          // 対象を使わないアクション（エンジンが対象を読まない。12/12 ユーザー要望で非表示）。
          // 古いレシピに対象が残っているときだけ、消せるように1行出す（黙って隠したまま保存しない）
          if (NO_TARGET_ACTIONS.has(effectAction || '')) {
            if (!effectTarget) return null;
            return (
              <div style={{ marginTop: 8, fontSize: 11, color: '#946200', display: 'flex', alignItems: 'center', gap: 6 }}>
                ⚠ このアクションは🎯対象を使いません。使わない対象「{effectTarget}」が残っています
                <button type="button" onClick={() => updateEffect({ target: '' })} style={{ fontSize: 11, padding: '1px 8px', cursor: 'pointer' }}>消す</button>
              </div>
            );
          }
          // 「破棄する」等hasFromZonesフラグ付きアクション、「〇〇に置く」「手札に戻す」の
          // ときだけ、通常のL2一覧に手札/トラッシュ/セキュリティ/デッキ/バトルエリア/
          // リンクカードを追加する（効果1と同じ判定。効果2以降でも同じ場所選択肢が必要なため
          // isEditingAlt分岐に入る前に、対象の効果(effectAction)基準で共通計算する）。
          // 「手札に戻す」の辞書コードは実際には return_hand（bounceは同義の旧/別コード、
          // 既存カードデータとの互換のため両方見る）。
          // 「できない」（cant_discard等）を選んでいる場合も、対応する「する」側のコード
          // （CANT_TO_DOABLE_LIVE）でhasFromZones等を判定する（できない形でも場所/位置の
          // 指定自体は必要なため。例:「破棄できない」の対象がテイマーの下のカードのとき）
          const effectActionForZones = CANT_TO_DOABLE_LIVE[effectAction || ''] || effectAction || '';
          const commonActionHasFromZones = !!dict.actions.find(
            (a) => a.code === (getActionVariant(effectActionForZones)?.base || effectActionForZones)
          )?.hasFromZones || PLACE_ACTION_CODES.has(effectActionForZones) || effectActionForZones === 'bounce' || effectActionForZones === 'return_hand';
          // 〜の下に置く: 🎯対象＝置き先（デジモン/テイマー）なので場所は出さない（置くカードは📥で選ぶ）。
          // セキュリティ/デッキ/バトルエリアに置く: 🎯対象＝置くカードなので、手札・トラッシュのカードも選べる（LM-023）
          const commonFromZoneExcludeCodes = UNDER_PLACE_ACTIONS.has(effectActionForZones) ? new Set(['hand', 'trash', 'battle_area', 'linked'])
            : PLACE_ACTION_CODES.has(effectActionForZones) ? new Set(['battle_area', 'linked'])
            : effectActionForZones === 'add_to_hand' ? new Set(['hand', 'trash', 'battle_area'])
            : (effectActionForZones === 'bounce' || effectActionForZones === 'return_hand') ? new Set(['hand', 'deck', 'security'])
            : null;
          // 効果2以降（代替アクション）を編集中は「デジモン+テイマー同時選択(AND)」だけ省略する
          // （AND側は altActions を入れ子で使う実装のため、代替アクション自身には適用できない）。
          // OR側（対象コード=card+cond_typeフィルタ）はaltActionsのネストが不要なので効果1と同様に対応する。
          // 「対象の条件」（targetFilter）は効果1と同じ ConditionsHybridEditor を使い回す
          if (isEditingAlt) {
            const eBase = (effectTarget || '').split(':')[0];
            const eSuffix = (effectTarget || '').substring(eBase.length);
            const eCurTgt = TARGET_SEL_CODE_TO_L1L2[eBase] || { l1: '', l2: '' };
            const eL2Options = eCurTgt.l1 === 'most' ? MOST_PLAYER_METRICS : tgtL2Uniq([
              ...(TARGET_SEL_L2[eCurTgt.l1] || []),
              ...(commonActionHasFromZones ? (TARGET_SEL_L2_FROM_ZONES[eCurTgt.l1] || []).filter((o) => !commonFromZoneExcludeCodes?.has(o.code)) : []),
            ]);
            const eHasDigimonTamer = (eCurTgt.l1 === 'own' || eCurTgt.l1 === 'opp' || eCurTgt.l1 === 'other_own' || eCurTgt.l1 === 'both' || eCurTgt.l1 === 'both_other');
            const eIsOrMode = !!typeSelMulti(eCurTgt.l2, effectTargetFilter);
            const eTypeChecked = eHasDigimonTamer ? typeSelOf(eCurTgt.l2, effectTargetFilter) : [];
            const eExclusiveL2Options = eL2Options.filter((o) => !TYPE_SEL_CODES.includes(o.code));
            const eHideCount = eBase === 'self' || eBase === 'self_card' || eBase === 'same_target' || eBase === 'target_trigger_source';
            const eIsUnimplemented = TARGET_SEL_UNIMPLEMENTED.has(eBase) || eIsOrMode;
            const eShowTargetFilter = !(effZoneSrc && !zoneSourceHasTargetCardConds(effectTargetFilter) && !(effectTargetFilterChain && effectTargetFilterChain.length > 0)) && (
              eCurTgt.l1 === 'self' ||
              eCurTgt.l1 === 'same_target' ||
              ['digimon', 'tamer', 'card'].includes(eCurTgt.l2) || (isZoneL2(eCurTgt.l2) && !PLACE_ACTION_CODES.has(effectAction || '')));
            const eStackSubCond = effectTargetFilter.find((c) => c.base === 'cond_target_evo_source' || c.base === 'cond_target_stack');
            const setEffTgt = (l1: string, l2?: string) => {
              // OR選択中に他のL1/L2へ切り替えたら、自動設定していたtype絞り込みは持ち越さない
              const cleared = eIsOrMode ? { targetFilter: effectTargetFilter.filter((c) => c.base !== 'cond_type') } : {};
              if (!l1) { updateEffect({ ...cleared, target: '' }); return; }
              // self/self_card・same_target は「対象数」UIを表示しない（eHideCount）ため、
              // 直前の対象で付いていた数指定を持ち越さないようここで破棄する
              if (l1 === 'self') {
                const remapAction = remapPlaceActionForTarget('self_card');
                updateEffect({ ...cleared, target: 'self_card', ...(remapAction ? { action: remapAction } : {}) });
                return;
              }
              // 「そのデジモン」: 効果1ではトリガー発火元カードを指す(target_trigger_source)、
              // 効果2以降では直前の効果が選んだ対象を再利用する(same_target)、という別コードになる
              // （ボタンの見た目・ラベルは共通の「そのデジモン」のまま）
              if (l1 === 'same_target') { updateEffect({ ...cleared, target: isEditingAlt ? 'same_target' : 'target_trigger_source' }); return; }
              const useL2 = l2 || tgtKeepL2(eCurTgt.l1, eCurTgt.l2, l1) || (l1 === 'most' ? 'security' : 'digimon');
              const newEffBase = TARGET_SEL_L1L2_TO_CODE[l1 + ':' + useL2] || '';
              const remapAction = remapPlaceActionForTarget(newEffBase);
              updateEffect({ ...cleared, target: newEffBase + eSuffix, ...(remapAction ? { action: remapAction } : {}) });
            };
            // 種類（デジモン/テイマー/オプション）の複数選択を反映（2種類以上=対象コードcard + cond_typeフィルタ）
            const applyEffTypeSelection = (types: string[]) => {
              const r = typeSelApply(eCurTgt.l1, types, effectTargetFilter);
              const remapAction = types.length === 1 ? remapPlaceActionForTarget(r.base) : '';
              updateEffect({ target: r.base ? r.base + eSuffix : '', targetFilter: r.conds, ...(remapAction ? { action: remapAction } : {}) });
            };
            return (
              <div style={{ display: 'grid', gridTemplateColumns: (_edState ? !_edState.zone : eHideCount) ? '1fr' : '1fr 1fr', gap: 8, marginTop: 8 }}>
                <div className="field" style={{ background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                  <label style={{ fontWeight: 'bold', color: '#b76e00', display: 'flex', alignItems: 'center' }}>
                    🎯 {effectTargetLabel ? effectTargetLabel.label : '対象'}{hasExtraTargets ? '1' : ''}
                    {!_edState && (
                    <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 'normal', color: '#666', cursor: 'pointer' }}>
                      <input type="checkbox" checked={hasExtraTargets} onChange={(e) => setHasExtraTargets(e.target.checked)} style={{ margin: 0 }} />
                      追加
                    </span>
                    )}
                  </label>
                  {_edState ? <EffectDiscardPicker state={_edState} onChange={setEdState} part="left"
                    types={discardTypesOf(effectTargetFilter)} onTypesChange={(t) => updateEffect({ targetFilter: withDiscardTypes(effectTargetFilter, t) })} /> : (<>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <MultiButtonGroup
                      options={tgtToggleOptions(eCurTgt.l1)}
                      values={tgtToggleValues(eCurTgt.l1)}
                      onToggle={(code, on) => setEffTgt(tgtToggleNextL1(eCurTgt.l1, code, on))}
                      accentColor="#b76e00"
                    />
                    <ButtonGroup
                      /* 効果2以降の「そのデジモン」は直前の効果が選んだ対象をそのまま再利用する
                         （same_target）ため、対象がデジモンとは限らない（テイマー/オプション等も
                         あり得る）。ラベルだけ「そのカード」に変える（コード自体はsame_targetのまま） */
                      options={TARGET_SEL_L1_REST.map((o) => (o.code === 'same_target' ? { ...o, label: 'そのカード' } : o))}
                      value={TGT_TOGGLE_L1.has(eCurTgt.l1) ? TARGET_SEL_NONE_ACTIVE : eCurTgt.l1}
                      onChange={(l1) => setEffTgt(l1)}
                      accentColor="#b76e00"
                    />
                  </div>
                  {eHasDigimonTamer && (
                    <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <MultiButtonGroup
                        options={typeSelOptions(eCurTgt.l1)}
                        values={eTypeChecked}
                        onToggle={(code, on) => applyEffTypeSelection(on ? [...eTypeChecked, code] : eTypeChecked.filter((t) => t !== code))}
                        accentColor="#b76e00"
                      />
                      {eExclusiveL2Options.length > 0 && (
                        <TargetL2Group
                          options={eExclusiveL2Options}
                          value={eTypeChecked.length === 0 ? eCurTgt.l2 : ''}
                          onChange={(l2) => setEffTgt(eCurTgt.l1, l2)}
                          l1={eCurTgt.l1}
                          accentColor="#b76e00"
                        />
                      )}
                    </div>
                  )}
                  {!eHasDigimonTamer && eL2Options.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      <ButtonGroup options={eL2Options} value={eCurTgt.l2} onChange={(l2) => setEffTgt(eCurTgt.l1, l2)} accentColor="#b76e00" />
                    </div>
                  )}
                  {/* デジモン対象、「このカード」対象、または「そのデジモン」対象:
                      「進化元」/「重ねられているカード」をサブ選択肢として表示する
                      （位置は右の対象数ボックス側に表示）。メインの対象欄と同じ仕組み */}
                  {commonActionHasFromZones && (eCurTgt.l2 === 'digimon' || eCurTgt.l2 === 'tamer' || eIsOrMode || eCurTgt.l1 === 'self' || eCurTgt.l1 === 'same_target') && (() => {
                    const eIsPlaceAction = PLACE_ACTION_CODES.has(effectAction || '');
                    const eEvoCond = effectTargetFilter.find((c) => c.base === 'cond_target_evo_source');
                    const eStackCond = effectTargetFilter.find((c) => c.base === 'cond_target_stack');
                    const eActiveSub: '' | 'evo_source' | 'stacked' | 'battle_area' | 'security' = effectAction === 'place_in_battle_area' ? 'battle_area'
                      : (effectAction === 'place_on_security_top' && eCurTgt.l1 === 'self') ? 'security' : eEvoCond ? 'evo_source' : eStackCond ? 'stacked' : '';
                    const setESub = (next: '' | 'evo_source' | 'stacked' | 'battle_area' | 'security') => {
                      const cleared = effectTargetFilter.filter((c) => c.base !== 'cond_target_evo_source' && c.base !== 'cond_target_stack');
                      if (next === 'battle_area') { updateEffect({ action: 'place_in_battle_area', target: 'self_card', targetFilter: cleared }); return; }
                      // このカード自身をセキュリティに置く（「このカードをセキュリティの下に表向きで置く」EX12-069等）。位置/裏表は下の欄で選ぶ
                      if (next === 'security') { updateEffect({ action: 'place_on_security_top', target: 'self_card', targetFilter: cleared, fromZones: [] }); return; }
                      const act = eIsPlaceAction && eCurTgt.l1 === 'self' && (effectAction === 'place_in_battle_area' || effectAction === 'place_on_security_top') ? { action: 'place_under_self' } : {};
                      if (!next) { updateEffect({ ...act, targetFilter: cleared }); return; }
                      updateEffect({ ...act, targetFilter: [...cleared, { base: next === 'evo_source' ? 'cond_target_evo_source' : 'cond_target_stack', value: '' }] });
                    };
                    return (
                      <div style={{ marginTop: 4 }}>
                        <ButtonGroup
                          options={[
                            ...(eIsPlaceAction && UNDER_PLACE_ACTIONS.has(effectAction || '') ? [] : [{ code: '', label: '指定なし' }]),
                            { code: 'evo_source', label: '進化元' },
                            { code: 'stacked', label: '重ねられているカード' },

                          ]}
                          value={eActiveSub}
                          onChange={(v) => setESub(v as '' | 'evo_source' | 'stacked' | 'battle_area' | 'security')}
                          accentColor="#b76e00"
                        />
                      </div>
                    );
                  })()}
                  </>)}
                  {eIsUnimplemented && !_edState && (
                    <div style={{ marginTop: 4, fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px' }}>
                      ⚠ {eIsOrMode ? '複数対象（OR）は' : 'この対象は'}エンジン未実装です（保存はできますが動作しません）
                    </div>
                  )}
                </div>
                {(_edState ? !!_edState.zone : (!eHideCount || showEffectPosition || showEffectFace || eStackSubCond || eCurTgt.l2 === 'security')) && (
                  <div className="field" style={{ background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                    {_edState ? <><EffectDiscardPicker state={_edState} onChange={setEdState} part="right" />{effectBlindJsx}</> : (<>
                    {!eHideCount && (
                      <>
                        <label style={{ fontWeight: 'bold', color: '#b76e00' }}>🎯 対象数</label>
                        <TargetCountField
                          suffix={eSuffix}
                          onChange={(v) => updateEffect({ target: eBase + v })}
                        />
                      </>
                    )}
                    {effectBlindJsx}
                    {/* 対象＝自分/相手→セキュリティのときは常に「位置」「裏表」を表示する
                        （効果1側の同機構と同じ）。action:'security_trash'系のときはsuffix
                        （_top/_bottom/_select/_all）に位置をエンコードする（エンジン実装済み・
                        showEffectPositionはeffectIsDiscardActive判定によりsecurity_trash系では
                        falseになるためここでの表示と重複しない）。それ以外のアクションでは
                        targetFilterのcond_target_stackへ保存する（⚠エンジン未対応・要実装）。
                        「デッキに戻す」等hasDeckPosition持ちのアクションも表示する（戻し先の上/下はアクション欄。12/13） */}
                    {/* 「デッキに戻す」等（hasDeckPosition）も、どのセキュリティを戻すか（上/下/選んで/上か下）はここで選ぶ。
                        戻し先（デッキの上/下）はアクション欄の「📍 アクションにかかる位置」なので、見出しを「セキュリティの位置」に変える */}
                    {eCurTgt.l2 === 'security' && !effectIsPlaceActive && (() => {
                      const eIsSecurityTrash = (getActionVariant(effectAction || '')?.base || effectAction) === 'security_trash';
                      const eSecStackCond = effectTargetFilter.find((c) => c.base === 'cond_target_stack');
                      const currentPos = eIsSecurityTrash
                        ? (getActionVariant(effectAction || '')?.suffix || '').replace(/^_/, '')
                        : (eSecStackCond?.value || '');
                      const setPos = (v: string) => {
                        if (eIsSecurityTrash) {
                          if (!v) return;
                          changeEffectAction('security_trash_' + v);
                          return;
                        }
                        const cleared = effectTargetFilter.filter((c) => c.base !== 'cond_target_stack');
                        if (!v) { updateEffect({ targetFilter: cleared }); return; }
                        updateEffect({ targetFilter: [...cleared, { base: 'cond_target_stack', value: v }] });
                      };
                      const faceIdx = effectTargetFilter.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                      const faceVal = faceIdx !== -1 ? (effectTargetFilter[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                      const setFace = (v: string) => {
                        const next = effectTargetFilter.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                        if (v === 'down') next.push({ base: 'cond_face_down' });
                        else if (v === 'up') next.push({ base: 'cond_face_up' });
                        updateEffect({ targetFilter: next });
                      };
                      return (
                        <>
                          <div style={{ marginTop: 6 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{effectHasDeckPositionFlag ? '📍 セキュリティの位置（どのカードを）' : '📍 位置'}</div>
                            <ButtonGroup
                              options={eIsSecurityTrash
                                ? [{ code: '', label: '指定なし' }, { code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }, { code: 'all', label: '全て' }]
                                : [{ code: '', label: '指定なし' }, { code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }, { code: 'both', label: '上か下' }]}
                              value={currentPos}
                              onChange={setPos}
                              accentColor="#b76e00"
                            />
                            {!eIsSecurityTrash && currentPos !== '' && (
                              <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠「セキュリティを破棄する」以外のアクションでは位置指定はエンジン未対応（保存はできますが動作しません）</div>
                            )}
                          </div>
                          <div style={{ marginTop: 6 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                            <ButtonGroup
                              options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                              value={faceVal}
                              onChange={setFace}
                              accentColor="#b76e00"
                            />
                          </div>
                        </>
                      );
                    })()}
                    {/* 対象＝セキュリティのときは上のセキュリティ用の位置/裏表で設定済み（cond_target_stack を共用するため二重表示しない） */}
                    {eStackSubCond && !effectIsPlaceActive && eCurTgt.l2 !== 'security' && (() => {
                      const currentPos = eStackSubCond.value || '';
                      const setSubPosition = (v: string) => {
                        updateEffect({ targetFilter: effectTargetFilter.map((c) => (c === eStackSubCond ? { ...c, value: v } : c)) });
                      };
                      // 裏表はtargetFilter（対象の絞り込み）へ保存する
                      const faceIdx = effectTargetFilter.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                      const faceVal = faceIdx !== -1 ? (effectTargetFilter[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                      const setFace = (v: string) => {
                        const next = effectTargetFilter.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                        if (v === 'down') next.push({ base: 'cond_face_down' });
                        else if (v === 'up') next.push({ base: 'cond_face_up' });
                        updateEffect({ targetFilter: next });
                      };
                      return (
                        <>
                          <div style={{ marginTop: 6 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                            <ButtonGroup
                              options={[
                                { code: '', label: '本体' },
                                { code: 'top', label: '上' },
                                { code: 'bottom', label: '下' },
                                { code: 'select', label: '選んで' },
                              ]}
                              value={currentPos}
                              onChange={setSubPosition}
                              accentColor="#b76e00"
                            />
                          </div>
                          {currentPos !== '' && (
                            <div style={{ marginTop: 6 }}>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                              <ButtonGroup
                                options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                                value={faceVal}
                                onChange={setFace}
                                accentColor="#b76e00"
                              />
                            </div>
                          )}
                        </>
                      );
                    })()}
                    {showEffectPosition && (
                      <div style={{ marginTop: 6 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                        <ButtonGroup options={effectPositionOptions} value={effectCurrentPosition} onChange={setEffectPosition} accentColor="#b76e00" />
                      </div>
                    )}
                    {showEffectFace && (
                      <div style={{ marginTop: 6 }}>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                        <ButtonGroup
                          options={[{ code: 'face_up', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                          value={effectFaceValue}
                          onChange={(v) => setEffectFace(v as 'face_down' | 'face_up')}
                          accentColor="#b76e00"
                        />
                      </div>
                    )}
                    </>)}
                  </div>
                )}
                  {eShowTargetFilter && (
                    <div style={{ gridColumn: '1 / -1', background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginBottom: 6, padding: '4px 6px', background: 'white', borderRadius: 3, border: '1px solid #b2dfdb' }}>
                        {[
                          { code: 'cond_self_rest',   label: 'レスト状態' },
                          { code: 'cond_self_active', label: 'アクティブ状態' },
                        ].map((f) => {
                          const checked = effectTargetFilter.some((c) => c.base === f.code);
                          return (
                            <label key={f.code} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer', userSelect: 'none' }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  if (e.target.checked) { if (!checked) updateEffect({ targetFilter: [...effectTargetFilter, { base: f.code, value: '' }] }); }
                                  else updateEffect({ targetFilter: effectTargetFilter.filter((c) => c.base !== f.code) });
                                }}
                                style={{ margin: 0 }}
                              />
                              {f.label}
                            </label>
                          );
                        })}
                      </div>
                      {(() => {
                        const isQuickCond = (base: string) => base === 'cond_self_rest' || base === 'cond_self_active';
                        const quickConds = effectTargetFilter.filter((cc) => isQuickCond(cc.base));
                        return (
                          <ConditionChainField
                            chain={effectTargetFilterChain}
                            legacyPairs={[]}
                            onChainChange={(next) => updateEffect({ targetFilterChain: next, targetFilter: quickConds })}
                            dict={dict}
                            titleBase={(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置き先の条件' : '対象の条件'}
                            theme="action"
                            extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: commonActionHasFromZones, targetL2: eCurTgt.l2 as 'digimon' | 'tamer' | 'card' | '' }}
                            commonConditions={effectTargetFilter.filter((cc) => !isQuickCond(cc.base))}
                            onCommonConditionsChange={(next) => updateEffect({ targetFilter: [...quickConds, ...next] })}
                          />
                        );
                      })()}
                    </div>
                  )}
              </div>
            );
          }
          // 「破棄する」等hasFromZonesフラグ付きアクション、および「〇〇に置く」
          // （PLACE_ACTION_CODES、辞書側はhasFaceOptionしか立っておらずhasFromZonesを
          // 見ないため個別に判定）・「手札に戻す」（bounce、辞書側にフラグが無いため個別判定）
          // のときだけ、通常のL2一覧に手札/トラッシュ/セキュリティ/デッキ/バトルエリアを
          // 追加する（旧DISCARD_ZONE_MAP/PLACE_ZONE_MAPの「場所」選択を対象欄に統合するためのもの）。
          // isEditingAlt分岐に入る前に計算済みのcommon版をそのまま使う（!isEditingAlt時は
          // effectAction===block.actionなので同じ結果になる）
          const actionHasFromZones = commonActionHasFromZones;
          const fromZoneExcludeCodes = commonFromZoneExcludeCodes;
          const tgtL2Options = curTgt.l1 === 'most' ? MOST_PLAYER_METRICS : tgtL2Uniq([
            ...(TARGET_SEL_L2[curTgt.l1] || []),
            ...(actionHasFromZones ? (TARGET_SEL_L2_FROM_ZONES[curTgt.l1] || []).filter((o) => !fromZoneExcludeCodes?.has(o.code)) : []),
          ]);
          // デジモン/テイマーだけは複数選択可（例:「相手のデジモン/テイマーを1体消滅させる」）。
          // カード/セキュリティ/プレイヤーは従来通り単一選択（デジモン/テイマーの複数選択とは排他）
          const exclusiveL2Options = tgtL2Options.filter((o) => !TYPE_SEL_CODES.includes(o.code));
          const hasDigimonTamer = (curTgt.l1 === 'own' || curTgt.l1 === 'opp' || curTgt.l1 === 'other_own' || curTgt.l1 === 'both' || curTgt.l1 === 'both_other');
          const typeOptions = typeSelOptions(curTgt.l1);
          const digimonCode = TARGET_SEL_L1L2_TO_CODE[curTgt.l1 + ':digimon'];
          const tamerCode = TARGET_SEL_L1L2_TO_CODE[curTgt.l1 + ':tamer'];
          const cardCode = TARGET_SEL_L1L2_TO_CODE[curTgt.l1 + ':card'];
          // 現在の複数選択状態を、target(+targetFilter/altActions)から逆算する
          const isOrMode = !!typeSelMulti(curTgt.l2, targetFilter);
          // デジモン＋テイマー(AND)で自動で作った効果2（テイマーへの同じアクション）が先頭に何個あるか。
          // 以前は効果2以降が1つだけのときしか AND と判定せず、ユーザーの効果（「上限+1」等）があると見落として、
          // OR に切り替えても自動の効果2が残っていた（デストロモン P-094 で「相手のテイマーを消滅」が2つ残り、
          // 上限+1 がそちらに付いていた）
          const _isAutoTamerAlt = (a?: AltAction) => !!a && a.target === tamerCode && a.action === block.action && !a.thenBreak && !a.chainPrev;
          let _autoTamerN = 0;
          if (block.altActionsOp === 'and') { while (_autoTamerN < altActions.length && _isAutoTamerAlt(altActions[_autoTamerN])) _autoTamerN++; }
          const isAndMode = curTgt.l2 === 'digimon' && _autoTamerN >= 1;
          const digimonChecked = hasDigimonTamer && (curTgt.l2 === 'digimon' || isOrMode || isAndMode);
          const tamerChecked = hasDigimonTamer && (curTgt.l2 === 'tamer' || isOrMode || isAndMode);
          // 選択中の種類（デジモン/テイマー/オプション。AND はデジモン＋テイマーのときだけ）
          const typeChecked = isAndMode ? ['digimon', 'tamer'] : typeSelOf(curTgt.l2, targetFilter);
          const combineMode: 'or' | 'and' = isAndMode ? 'and' : 'or';
          const hideCount = tgtBase === 'self' || tgtBase === 'self_card' || tgtBase === 'same_target' || tgtBase === 'target_trigger_source';
          const isUnimplemented = TARGET_SEL_UNIMPLEMENTED.has(tgtBase) || isOrMode || isAndMode;

          // デジモン＋テイマー(AND)で自動で作った効果2（テイマーへの同じアクション）だけを外した効果2以降。
          // ユーザーが作った効果2以降（その後 等）は対象を変えても消さない（以前は「デジモン」ボタン等で全部消えていた。EX12-056）
          // （OR の対象〔デジモン/テイマー〕のときに残っている自動の効果2も外す）
          const keepUserAlts = _autoTamerN > 0 && (isAndMode || isOrMode)
            ? { altActions: altActions.slice(_autoTamerN), altActionsOp: altActions.length > _autoTamerN ? block.altActionsOp : undefined }
            : { altActions: block.altActions, altActionsOp: block.altActionsOp };
          // extra: 一緒に変える項目（〔このカード〕と〔自分〕等を同時に選んだときの orSelf）
          const handleTgtL1 = (l1: string, extra: Partial<EffectBlock> = {}) => {
            // 〔このカード〕を〔自分〕〔相手〕と一緒に選ぶ（orSelf）のは自分/相手/他/両方のときだけ。それ以外に切り替えたら外す
            const ex: Partial<EffectBlock> = { ...(TGT_TOGGLE_L1.has(l1) ? {} : { orSelf: undefined }), ...extra };
            // OR/ANDで自動設定していたフィルタ/代替アクションはL1切替時に一旦クリアする
            const cleared = isAndMode
              ? { ...keepUserAlts, targetFilter: targetFilter.filter((c) => c.base !== 'cond_type') }
              : isOrMode ? { targetFilter: targetFilter.filter((c) => c.base !== 'cond_type') } : {};
            if (!l1) { onChange({ ...block, ...cleared, ...ex, target: '' }); return; }
            // self/self_card・same_target は「対象数」UI自体を表示しない（hideCount）ため、
            // 直前に他の対象で付いていた数指定(例: ":1")を持ち越さないようここで破棄する
            if (l1 === 'self') {
              const remapAction = remapPlaceActionForTarget('self_card');
              onChange({ ...block, ...cleared, ...ex, target: 'self_card', ...(remapAction ? { action: remapAction } : {}) });
              return;
            }
            // 「そのデジモン」: このパネルは常に効果1（block直下）なので、トリガー発火元カードを
            // 指すtarget_trigger_sourceを使う。ただしトリガーの元が無い【メイン】＋コストありは「直前に対象にしたカード」
            // （コストで選んだカード。same_target。プリズムギャレット P-096「〜をデジモン1体の進化元の下に置くことで、
            // そのデジモンをDP+1000」）。下の〔どの「その」〕で切り替えられる
            if (l1 === 'same_target') { onChange({ ...block, ...cleared, ...ex, target: block.trigger === 'main' && (block.costs || []).length > 0 ? 'same_target' : 'target_trigger_source' }); return; }
            // 既に同じL1でL2も選択済みならそれを維持する。新規にL1を選んだ場合は
            // 「デジモン」等を自動選択せず、L2未選択の番兵コード（own_none等）にする
            // （「most」だけは既存の「最も多いセキュリティ」既定を維持）
            const keepL2 = (isOrMode || isAndMode) ? (curTgt.l1 === l1 ? curTgt.l2 : '') : tgtKeepL2(curTgt.l1, curTgt.l2, l1);
            if (keepL2) {
              onChange({ ...block, ...cleared, ...ex, target: (TARGET_SEL_L1L2_TO_CODE[l1 + ':' + keepL2] || '') + tgtSuffix });
              return;
            }
            if (l1 === 'most') {
              onChange({ ...block, ...cleared, ...ex, target: (TARGET_SEL_L1L2_TO_CODE['most:security'] || '') + tgtSuffix });
              return;
            }
            const noneCode = l1 === 'own' ? 'own_none' : l1 === 'opp' ? 'opponent_none' : l1 === 'other_own' ? 'target_other_own_none' : l1 === 'both' ? 'both_none' : l1 === 'both_other' ? 'both_other' : '';
            onChange({ ...block, ...cleared, ...ex, target: noneCode + tgtSuffix });
          };
          const handleTgtL2 = (l2: string) => {
            const next = TARGET_SEL_L1L2_TO_CODE[curTgt.l1 + ':' + l2] || '';
            if (isAndMode) {
              // デジモン+テイマー(AND)で自動設定した代替アクションを解除してから切り替える
              onChange({ ...block, target: next + tgtSuffix, ...keepUserAlts });
            } else {
              setTarget(next, tgtSuffix);
            }
          };
          // デジモン/テイマーの複数選択（OR=同一対象コード+タイプフィルタ／AND=代替アクションで2体別々に指定）を反映
          // 種類の複数選択（デジモン/テイマー/オプション）。AND はデジモン＋テイマーの2つだけのときに使える
          const applyTypeSelection = (types: string[], mode: 'or' | 'and') => {
            if (mode === 'and' && types.length === 2 && types.includes('digimon') && types.includes('tamer')) {
              applyDigiTamerSelection(true, true, 'and');
              return;
            }
            const r = typeSelApply(curTgt.l1, types, targetFilter);
            const remapAction = types.length === 1 ? remapPlaceActionForTarget(r.base) : '';
            onChange({ ...block, target: r.base ? r.base + tgtSuffix : '', ...keepUserAlts, targetFilter: r.conds, ...(remapAction ? { action: remapAction } : {}) });
          };
          const applyDigiTamerSelection = (nextDigimon: boolean, nextTamer: boolean, mode: 'or' | 'and') => {
            if (nextDigimon && nextTamer) {
              if (mode === 'or') {
                onChange({ ...block, target: cardCode + tgtSuffix, ...keepUserAlts,
                  targetFilter: [...targetFilter.filter((c) => c.base !== 'cond_type'), { base: 'cond_type', value: 'デジモン,テイマー' }] });
              } else {
                onChange({ ...block, target: digimonCode + tgtSuffix,
                  targetFilter: targetFilter.filter((c) => c.base !== 'cond_type'),
                  altActions: [{ action: block.action || '', value: block.value, target: tamerCode }, ...(keepUserAlts.altActions || [])], altActionsOp: 'and' });
              }
            } else if (nextDigimon) {
              const remapAction = remapPlaceActionForTarget(digimonCode);
              onChange({ ...block, target: digimonCode + tgtSuffix, ...keepUserAlts,
                targetFilter: targetFilter.filter((c) => c.base !== 'cond_type'), ...(remapAction ? { action: remapAction } : {}) });
            } else if (nextTamer) {
              const remapAction = remapPlaceActionForTarget(tamerCode);
              onChange({ ...block, target: tamerCode + tgtSuffix, ...keepUserAlts,
                targetFilter: targetFilter.filter((c) => c.base !== 'cond_type'), ...(remapAction ? { action: remapAction } : {}) });
            } else {
              onChange({ ...block, target: '', ...keepUserAlts,
                targetFilter: targetFilter.filter((c) => c.base !== 'cond_type') });
            }
          };

          // 対象数ボックス（右列）自体は hideCount のとき非表示だが、対象の条件（詳細パネル側）
          // は「このカード」等でも表示したいため、条件パネルがある場合は列を維持する
          const showSecondColumn = _edState ? (!!_edState.zone || showTargetFilter) : (!hideCount || showTargetFilter);
          return (
            <div style={{ display: 'grid', gridTemplateColumns: showSecondColumn ? '1fr 1fr' : '1fr', gap: 8, marginTop: 8 }}>
              <div className="field" style={{ background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                <label style={{ fontWeight: 'bold', color: '#b76e00', display: 'flex', alignItems: 'center' }}>
                  {effectIsPlaceActive
                    ? (UNDER_PLACE_ACTIONS.has(effectAction || '') ? '🎯 置き先' : '🎯 置くカード')
                    : <>🎯 {effectTargetLabel ? effectTargetLabel.label : 'アクションの対象'}{hasExtraTargets ? '1' : ''}</>}
                  <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>
                    {effectIsPlaceActive
                      ? (UNDER_PLACE_ACTIONS.has(effectAction || '') ? '（どのデジモン／テイマーの下に置くか）' : '（何を置くか。例: このカード／相手のデジモン1体）')
                      : (effectTargetLabel && effectTargetLabel.hint) || '（このアクションが効果を与えるカード／デジモン）'}
                  </span>
                  {!_edState && (
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 'normal', color: '#666', cursor: 'pointer' }}>
                    <input type="checkbox" checked={hasExtraTargets} onChange={(e) => setHasExtraTargets(e.target.checked)} style={{ margin: 0 }} />
                    追加
                  </span>
                  )}
                </label>
                {_edState ? <EffectDiscardPicker state={_edState} onChange={setEdState} part="left"
                    types={discardTypesOf(effectTargetFilter)} onTypesChange={(t) => updateEffect({ targetFilter: withDiscardTypes(effectTargetFilter, t) })} /> : (<>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <MultiButtonGroup
                    options={tgtToggleOptions(curTgt.l1)}
                    values={tgtToggleValues(curTgt.l1)}
                    onToggle={(code, on) => {
                      const next = tgtToggleNextL1(curTgt.l1, code, on);
                      // 〔このカード〕を選んだまま〔自分〕等を押したら、両方選んだ状態（orSelf）にする
                      if (curTgt.l1 === 'self' && next) { handleTgtL1(next, { orSelf: true }); return; }
                      // 〔自分〕等を全部外して〔このカード〕だけ残ったら、対象＝このカード
                      if (!next && block.orSelf) { handleTgtL1('self'); return; }
                      handleTgtL1(next);
                    }}
                    accentColor="#b76e00"
                  />
                  {/* 〔このカード〕は〔自分〕〔相手〕と一緒に選べる（「このデジモン/テイマー」＝このデジモンか自分のテイマー。P-153。JSON: or_self） */}
                  <ButtonGroup
                    options={TARGET_SEL_L1_REST}
                    value={TGT_TOGGLE_L1.has(curTgt.l1) ? (block.orSelf ? 'self' : TARGET_SEL_NONE_ACTIVE) : curTgt.l1}
                    onChange={(code) => {
                      if (code === 'self' && TGT_TOGGLE_L1.has(curTgt.l1)) { onChange({ ...block, orSelf: block.orSelf ? undefined : true }); return; }
                      handleTgtL1(code);
                    }}
                    accentColor="#b76e00"
                  />
                </div>
                {hasDigimonTamer && (
                  <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <MultiButtonGroup
                      options={typeOptions}
                      values={typeChecked}
                      onToggle={(code, on) => applyTypeSelection(on ? [...typeChecked, code] : typeChecked.filter((t) => t !== code), combineMode)}
                      accentColor="#b76e00"
                    />
                    {/* デジモンを選択したら、カード/オプション/手札/デッキ等の他のL2選択肢は隠し、
                        進化元/重ねられているカードのサブ選択肢（下記）のみを見せる */}
                    {!digimonChecked && exclusiveL2Options.length > 0 && (
                      <TargetL2Group
                        options={exclusiveL2Options}
                        value={typeChecked.length === 0 ? curTgt.l2 : ''}
                        onChange={handleTgtL2}
                        l1={curTgt.l1}
                        accentColor="#b76e00"
                      />
                    )}
                  </div>
                )}
                {!hasDigimonTamer && tgtL2Options.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <ButtonGroup options={tgtL2Options} value={curTgt.l2} onChange={handleTgtL2} accentColor="#b76e00" />
                  </div>
                )}
                {/* 効果1の「そのデジモン」: 〜したときのカード（target_trigger_source）か、直前に対象にしたカード（コストで選んだカード。same_target）か。
                    他のボタンと見分けやすいよう、点線の枠の中にラジオ（◉/○）の文字で並べる */}
                {(tgtBase === 'same_target' || tgtBase === 'target_trigger_source') && (
                  <div style={{ marginTop: 4, display: 'inline-flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: '2px 8px', border: '1px dashed #b76e00', borderRadius: 4, background: '#fffaf0' }}>
                    <span style={{ fontSize: 10, color: '#8a5300', fontWeight: 'bold' }}>どの「その」</span>
                    {[{ code: 'target_trigger_source', label: '〜したときのカード' }, { code: 'same_target', label: '直前に対象にしたカード（コスト等）' }].map((o) => {
                      const on = tgtBase === o.code;
                      return (
                        <span
                          key={o.code}
                          role="radio"
                          aria-checked={on}
                          tabIndex={0}
                          onClick={() => { if (!on) onChange({ ...block, target: o.code }); }}
                          onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !on) { e.preventDefault(); onChange({ ...block, target: o.code }); } }}
                          style={{ fontSize: 10, cursor: 'pointer', color: on ? '#b76e00' : '#777', fontWeight: on ? 'bold' : 'normal', textDecoration: on ? 'underline' : 'none', whiteSpace: 'nowrap' }}
                        >
                          {on ? '◉' : '○'} {o.label}
                        </span>
                      );
                    })}
                  </div>
                )}
                {/* デジモン対象、「このカード」対象、または「そのデジモン」対象:
                    「進化元」（スタックのみ）/「重ねられているカード」（スタック＋本体）を
                    サブ選択肢として表示する（位置は右の対象数ボックス側に表示）。
                    値はcond_target_evo_source/cond_target_stackとしてtargetFilterに保存する。
                    場所/位置/裏表の表示が必要なアクション（hasFromZones）のときのみ表示する。
                    「〇〇に置く」では「指定なし」を選べず、進化元/重ねられているカードの
                    いずれかを必ず選ぶ（置く先が必ずどちらかのスタックになるため） */}
                {actionHasFromZones && (curTgt.l2 === 'digimon' || curTgt.l2 === 'tamer' || isOrMode || curTgt.l1 === 'self' || curTgt.l1 === 'same_target') && (() => {
                  const isPlaceAction = PLACE_ACTION_CODES.has(block.action || '');
                  const evoCond = targetFilter.find((c) => c.base === 'cond_target_evo_source');
                  const stackCond = targetFilter.find((c) => c.base === 'cond_target_stack');
                  const activeSub: '' | 'evo_source' | 'stacked' | 'battle_area' | 'security' = block.action === 'place_in_battle_area' ? 'battle_area'
                    : (block.action === 'place_on_security_top' && curTgt.l1 === 'self') ? 'security' : evoCond ? 'evo_source' : stackCond ? 'stacked' : '';
                  const setSub = (next: '' | 'evo_source' | 'stacked' | 'battle_area' | 'security') => {
                    const cleared = targetFilter.filter((c) => c.base !== 'cond_target_evo_source' && c.base !== 'cond_target_stack');
                    // このカード: バトルエリア／セキュリティ ⇔ このカードの下（進化元/重ねられているカード）でアクションも切り替える
                    if (next === 'battle_area') { onChange({ ...block, action: 'place_in_battle_area', target: 'self_card', targetFilter: cleared }); return; }
                    if (next === 'security') { onChange({ ...block, action: 'place_on_security_top', target: 'self_card', targetFilter: cleared, fromZones: [] }); return; }
                    const act = isPlaceAction && curTgt.l1 === 'self' && (block.action === 'place_in_battle_area' || block.action === 'place_on_security_top') ? { action: 'place_under_self' } : {};
                    if (!next) { onChange({ ...block, ...act, targetFilter: cleared }); return; }
                    onChange({ ...block, ...act, targetFilter: [...cleared, { base: next === 'evo_source' ? 'cond_target_evo_source' : 'cond_target_stack', value: '' }] });
                  };
                  return (
                    <div style={{ marginTop: 4 }}>
                      <ButtonGroup
                        options={[
                          ...(isPlaceAction && UNDER_PLACE_ACTIONS.has(block.action || '') ? [] : [{ code: '', label: '指定なし' }]),
                          { code: 'evo_source', label: '進化元' },
                          { code: 'stacked', label: '重ねられているカード' },

                        ]}
                        value={activeSub}
                        onChange={(v) => setSub(v as '' | 'evo_source' | 'stacked' | 'battle_area' | 'security')}
                        accentColor="#b76e00"
                      />
                    </div>
                  );
                })()}
                {digimonChecked && tamerChecked && typeChecked.length === 2 && (
                  <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 11, color: '#666' }}>対象の結合:</span>
                    <ButtonGroup
                      options={[{ code: 'or', label: 'OR' }, { code: 'and', label: 'AND' }]}
                      value={combineMode}
                      onChange={(v) => applyDigiTamerSelection(true, true, v as 'or' | 'and')}
                      accentColor="#b76e00"
                    />
                  </div>
                )}
                </>)}
                {isUnimplemented && !_edState && (
                  <div style={{ marginTop: 4, fontSize: 11, color: '#c62828', background: '#fdecea', border: '1px solid #f5c6cb', borderRadius: 4, padding: '4px 8px' }}>
                    ⚠ {(isOrMode || isAndMode) ? '複数対象（OR/AND）は' : 'この対象は'}エンジン未実装です（保存はできますが動作しません）
                  </div>
                )}
              </div>
              {showSecondColumn && (
                <div className="field" style={{ background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                  {_edState ? <><EffectDiscardPicker state={_edState} onChange={setEdState} part="right" />{effectBlindJsx}</> : (<>
                  {!hideCount && (
                    <>
                      <label style={{ fontWeight: 'bold', color: '#b76e00' }}>
                        🎯 アクションの対象数
                        <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>
                          （何体に適用するか）
                        </span>
                      </label>
                      <TargetCountField
                        suffix={tgtSuffix}
                        onChange={(v) => setTarget(tgtBase, v)}
                      />
                    </>
                  )}
                  {effectBlindJsx}
                  {/* 対象＝自分/相手→セキュリティのときは常に「位置」「裏表」を表示する。
                      アクションが「セキュリティを破棄」のときは従来通りアクションのsuffix
                      （_top/_bottom/_select/_all）に位置をエンコードする（エンジン実装済み）。
                      それ以外のアクションではtargetFilterのcond_target_stack（デジモン/テイマー
                      対象の位置サブ選択と同じ仕組み）に保存する（⚠エンジン未対応・要実装）。
                      以前は📥場所パネル側でtarget:'own_security'を初期値にしていたが、この対象欄と
                      書き込みが競合し位置選択後に場所/位置の表示が消える不具合があったため、
                      位置はこちらの対象欄に一本化した（誰の・どの位置のセキュリティかをここで完結できる）。
                      「デッキに戻す」等hasDeckPosition持ちのアクションも表示する（戻し先の上/下はアクション欄。12/13） */}
                  {/* 「デッキに戻す」等（hasDeckPosition）も、どのセキュリティを戻すかはここで選ぶ（戻し先の上/下はアクション欄） */}
                  {curTgt.l2 === 'security' && !effectIsPlaceActive && (() => {
                    const isSecurityTrash = (getActionVariant(block.action || '')?.base || block.action) === 'security_trash';
                    const secStackCond = targetFilter.find((c) => c.base === 'cond_target_stack');
                    const currentPos = isSecurityTrash
                      ? (getActionVariant(block.action || '')?.suffix || '').replace(/^_/, '')
                      : (secStackCond?.value || '');
                    const setPos = (v: string) => {
                      if (isSecurityTrash) {
                        if (!v) return;
                        changeAction('security_trash_' + v);
                        return;
                      }
                      const cleared = targetFilter.filter((c) => c.base !== 'cond_target_stack');
                      if (!v) { update('targetFilter', cleared); return; }
                      update('targetFilter', [...cleared, { base: 'cond_target_stack', value: v }]);
                    };
                    // 裏表はtargetFilter（対象の絞り込み）へ保存する。block.conditions（発動条件と
                    // 共用の配列）に書くと「発動条件」＞「参照」欄に意図せず反映されてしまうため
                    const faceIdx = targetFilter.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                    const faceVal = faceIdx !== -1 ? (targetFilter[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                    const setFace = (v: string) => {
                      const next = targetFilter.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                      if (v === 'down') next.push({ base: 'cond_face_down' });
                      else if (v === 'up') next.push({ base: 'cond_face_up' });
                      update('targetFilter', next);
                    };
                    return (
                      <>
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>{effectHasDeckPositionFlag ? '📍 セキュリティの位置（どのカードを）' : '📍 位置'}</div>
                          <ButtonGroup
                            options={isSecurityTrash
                              ? [{ code: '', label: '指定なし' }, { code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }, { code: 'all', label: '全て' }]
                              : [{ code: '', label: '指定なし' }, { code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'select', label: '選んで' }, { code: 'both', label: '上か下' }]}
                            value={currentPos}
                            onChange={setPos}
                            accentColor="#b76e00"
                          />
                          {!isSecurityTrash && currentPos !== '' && (
                            <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠「セキュリティを破棄する」以外のアクションでは位置指定はエンジン未対応（保存はできますが動作しません）</div>
                          )}
                        </div>
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                          <ButtonGroup
                            options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                            value={faceVal}
                            onChange={setFace}
                            accentColor="#b76e00"
                          />
                        </div>
                      </>
                    );
                  })()}
                  {/* テイマー対象: 「本体」（テイマー自身。cond_target_stack無し）/「上」/「下」/「選んで」
                      （テイマーの下に重ねられたカード。cond_target_stackとしてtargetFilterに保存）。
                      裏表指定（cond_face_down/up、block.conditionsへ保存）は「本体」以外の
                      ときのみ表示する（「本体」＝テイマー自身には裏表の概念が無いため）。
                      場所/位置/裏表の表示が必要なアクション（hasFromZones）のときのみ表示する */}
                  {actionHasFromZones && curTgt.l2 === 'tamer' && !effectIsPlaceActive && (() => {
                    const tamerStackCond = targetFilter.find((c) => c.base === 'cond_target_stack');
                    const currentPos = tamerStackCond?.value || '';
                    const setTamerStackPosition = (v: string) => {
                      if (!v) { update('targetFilter', targetFilter.filter((c) => c !== tamerStackCond)); return; }
                      if (tamerStackCond) {
                        update('targetFilter', targetFilter.map((c) => (c === tamerStackCond ? { ...c, value: v } : c)));
                      } else {
                        update('targetFilter', [...targetFilter, { base: 'cond_target_stack', value: v }]);
                      }
                    };
                    // 裏表はtargetFilter（対象の絞り込み）へ保存する。block.conditions（発動条件と
                    // 共用の配列）に書くと「発動条件」＞「参照」欄に意図せず反映されてしまうため
                    const faceIdx = targetFilter.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                    const faceVal = faceIdx !== -1 ? (targetFilter[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                    const setFace = (v: string) => {
                      const next = targetFilter.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                      if (v === 'down') next.push({ base: 'cond_face_down' });
                      else if (v === 'up') next.push({ base: 'cond_face_up' });
                      update('targetFilter', next);
                    };
                    return (
                      <>
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                          <ButtonGroup
                            options={[
                              { code: '', label: '本体' },
                              { code: 'top', label: '上' },
                              { code: 'bottom', label: '下' },
                              { code: 'select', label: '選んで' },
                            ]}
                            value={currentPos}
                            onChange={setTamerStackPosition}
                            accentColor="#b76e00"
                          />
                        </div>
                        {currentPos !== '' && (
                          <div style={{ marginTop: 4 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                            <ButtonGroup
                              options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                              value={faceVal}
                              onChange={setFace}
                              accentColor="#b76e00"
                            />
                          </div>
                        )}
                      </>
                    );
                  })()}
                  {/* デジモン対象、「このカード」対象、または「そのデジモン」対象＋進化元/
                      重ねられているカードのサブ選択肢（左の対象ボックス側）を選んでいるときだけ、
                      その位置（本体/上/下/選んで）をここに表示する。
                      裏表指定は「本体」以外（上/下/選んで）のときのみ表示する（block.conditionsへ保存） */}
                  {(curTgt.l2 === 'digimon' || isOrMode || curTgt.l1 === 'self' || curTgt.l1 === 'same_target') && !effectIsPlaceActive && (() => {
                    const evoCond = targetFilter.find((c) => c.base === 'cond_target_evo_source');
                    const stackCond = targetFilter.find((c) => c.base === 'cond_target_stack');
                    const activeCond = evoCond || stackCond;
                    if (!activeCond) return null;
                    const currentPos = activeCond.value || '';
                    const setSubPosition = (v: string) => {
                      update('targetFilter', targetFilter.map((c) => (c === activeCond ? { ...c, value: v } : c)));
                    };
                    // 裏表はtargetFilter（対象の絞り込み）へ保存する。block.conditions（発動条件と
                    // 共用の配列）に書くと「発動条件」＞「参照」欄に意図せず反映されてしまうため
                    const faceIdx = targetFilter.findIndex((p) => p.base === 'cond_face_down' || p.base === 'cond_face_up');
                    const faceVal = faceIdx !== -1 ? (targetFilter[faceIdx].base === 'cond_face_down' ? 'down' : 'up') : '';
                    const setFace = (v: string) => {
                      const next = targetFilter.filter((p) => p.base !== 'cond_face_down' && p.base !== 'cond_face_up');
                      if (v === 'down') next.push({ base: 'cond_face_down' });
                      else if (v === 'up') next.push({ base: 'cond_face_up' });
                      update('targetFilter', next);
                    };
                    return (
                      <>
                        <div style={{ marginTop: 4 }}>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                          <ButtonGroup
                            options={[
                              { code: '', label: '本体' },
                              { code: 'top', label: '上' },
                              { code: 'bottom', label: '下' },
                              { code: 'select', label: '選んで' },
                            ]}
                            value={currentPos}
                            onChange={setSubPosition}
                            accentColor="#b76e00"
                          />
                        </div>
                        {currentPos !== '' && (
                          <div style={{ marginTop: 4 }}>
                            <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                            <ButtonGroup
                              options={[{ code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' }]}
                              value={faceVal}
                              onChange={setFace}
                              accentColor="#b76e00"
                            />
                          </div>
                        )}
                      </>
                    );
                  })()}
                  {/* 位置（上/下/選んで）・裏表（裏向き/表向き）: 辞書の「対象指定」(hasPositionVariant)/
                      「裏表指定」(hasFaceOption)フラグ付きアクション、および「〇〇に置く」用。
                      破棄する/セキュリティ・テイマー対象への絞り込み等、既に専用UIがある場合は
                      showEffectPosition/showEffectFace側でfalseになり重複表示しない */}
                  {showEffectPosition && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>📍 位置</div>
                      <ButtonGroup options={effectPositionOptions} value={effectCurrentPosition} onChange={setEffectPosition} accentColor="#b76e00" />
                    </div>
                  )}
                  {showEffectFace && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                      <ButtonGroup
                        options={[{ code: 'face_up', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                        value={effectFaceValue}
                        onChange={(v) => setEffectFace(v as 'face_down' | 'face_up')}
                        accentColor="#b76e00"
                      />
                    </div>
                  )}
                  </>)}
                  {showTargetFilter && tgtOrMode && (
                    <div style={{ marginTop: hideCount ? 0 : 8, border: '1px solid #b2dfdb', borderRadius: 4, background: '#e0f7f5', padding: 8 }}>
                      {(() => {
                      const isQuickCond = (base: string) => base === 'cond_self_rest' || base === 'cond_self_active';
                      const quickConds = targetFilter.filter((cc) => isQuickCond(cc.base));
                      return (
                        <ConditionChainField
                          chain={block.targetFilterChain}
                          legacyPairs={[]}
                          onChainChange={(next) => {
                            // ORが1つだけに戻ったら通常の（左右分割の）表示に戻す
                            if (next.length <= 1) onChange({ ...block, targetFilterChain: undefined, targetFilter: [...targetFilter, ...((next[0] && next[0].conditions) || [])] });
                            else onChange({ ...block, targetFilterChain: next, targetFilter: targetFilter });
                          }}
                          dict={dict}
                          titleBase={(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置き先の条件' : '対象の条件'}
                          theme="action"
                          extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, targetL2: curTgt.l2 as 'digimon' | 'tamer' | 'card' | '' }}
                          commonConditions={targetFilter.filter((cc) => !isQuickCond(cc.base))}
                          onCommonConditionsChange={(next) => update('targetFilter', [...quickConds, ...next])}
                        />
                      );
                    })()}
                    </div>
                  )}
                  {showTargetFilter && !tgtOrMode && (
                    <div style={{ marginTop: hideCount ? 0 : 8, border: '1px solid #b2dfdb', borderRadius: 4, background: '#e0f7f5', padding: 8 }}>
                      <ConditionsHybridEditor
                        conditions={targetFilter}
                        onChange={(next) => update('targetFilter', next)}
                        dict={dict}
                        title={(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置き先の条件' : '対象の条件'}
                        hint=""
                        theme="action"
                        defaultSubject=""
                        showSubjectSelector={false}
                        supportsMultiValue={true}
                        part="panels"
                        showTypeInTargetFilter={actionHasFromZones}
                        onConditionsOpChange={tgtCondCount >= 2 ? (() => {}) : undefined}
                        otherOpen={targetFilterOtherOpen}
                        onOtherOpenChange={setTargetFilterOtherOpen}
                        targetL2={curTgt.l2 as 'digimon' | 'tamer' | 'card' | ''}
                      />
                    </div>
                  )}
                </div>
              )}
                {/* 対象の条件は対象・対象数の2列の下に横いっぱいで出す（縦長で見にくいため。12/12） */}
                {/* === 🔍 対象の条件: ボタン列はここ（対象ボックス側）、詳細パネルは
                    右の対象数ボックス側に表示する（対象条件を開いたときの縦の余白を防ぐため）。
                    対象が 自分→デジモン/カード/テイマー・相手→デジモン/テイマー・他→デジモン のときのみ表示 */}
                {showTargetFilter && (
                  <div style={{ gridColumn: '1 / -1', background: '#fff8e6', padding: 6, borderRadius: 4, border: '1px solid #ffd591' }}>
                    {/* よく使う状態（クイックチェックボックス） */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', marginBottom: 6, padding: '4px 6px', background: 'white', borderRadius: 3, border: '1px solid #b2dfdb' }}>
                      {[
                        { code: 'cond_self_rest',   label: 'レスト状態' },
                        { code: 'cond_self_active', label: 'アクティブ状態' },
                      ].map((f) => {
                        const checked = targetFilter.some((c) => c.base === f.code);
                        return (
                          <label key={f.code} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer', userSelect: 'none' }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) { if (!checked) update('targetFilter', [...targetFilter, { base: f.code, value: '' }]); }
                                else update('targetFilter', targetFilter.filter((c) => c.base !== f.code));
                              }}
                              style={{ margin: 0 }}
                            />
                            {f.label}
                          </label>
                        );
                      })}
                    </div>
                    {tgtOrMode ? (
                      <div style={{ fontSize: 11, color: '#b76e00', fontWeight: 'bold' }}>
                        🎯 対象の条件：OR（〇〇か〇〇）設定中 → 右側で編集
                      </div>
                    ) : (
                    <ConditionsHybridEditor
                      conditions={targetFilter}
                      onChange={(next) => update('targetFilter', next)}
                      dict={dict}
                      title={(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置き先の条件' : '対象の条件'}
                      hint="（対象カードの絞り込み条件・2つ以上選ぶと右側で AND/OR を選べる）"
                      theme="action"
                      defaultSubject=""
                      showSubjectSelector={false}
                      supportsMultiValue={true}
                      allowDistinctVariants={true}
                      // 手札/トラッシュ等から選ぶアクション（手札に戻す等）は「デジモンカード」等の種別も条件にできる
                      showTypeInTargetFilter={actionHasFromZones}
                      // 条件を2つ以上選んだら AND/OR を選べる（レスト/アクティブのチェックは常にAND）
                      onConditionsOpChange={() => {}}
                      part="buttons"
                      otherOpen={targetFilterOtherOpen}
                      onOtherOpenChange={setTargetFilterOtherOpen}
                      targetL2={curTgt.l2 as 'digimon' | 'tamer' | 'card' | ''}
                    />
                    )}
                  </div>
                )}
            </div>
          );
        })())}

        {/* ⬆ 進化先のカードの条件（継続効果の「進化できない」）:「このデジモンは名称に『ルーチェモン』を含むデジモンにしか
            進化できない」（BT4-115）＝ 名称〔含む・除外〕ルーチェモン のカードには進化できない。保存先は進化コスト軽減と同じ from_filter。
            空なら何にも進化できない。エンジンが進化先を見るのは継続効果だけなので、それ以外のトリガーでは出さない */}
        {effectAction === 'cant_evolve' && (/^during_/.test(block.trigger || '') || (block.triggers || []).some((t) => /^during_/.test(t || ''))
          || effectFromFilter.length > 0 || !!(effectFromFilterChain && effectFromFilterChain.length > 0)) && (
          <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8, background: '#e0f7f5', border: '1px solid #b2dfdb', borderRadius: 4, padding: 8 }}>
            <ConditionChainField
              chain={effectFromFilterChain}
              legacyPairs={[]}
              legacyOp={effectFromFilterOp}
              onChainChange={(next) => updateEffect({ fromFilterChain: next })}
              dict={dict}
              titleBase="進化先のカードの条件"
              theme="action"
              extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: true }}
              commonConditions={effectFromFilter}
              onCommonConditionsChange={(next) => updateEffect({ fromFilter: next })}
            />
            <div style={{ fontSize: 11, color: '#00695c', marginTop: 4 }}>
              入れた条件に合うカードにだけ進化できなくなります（空なら、何にも進化できない）。
              「名称に『〇〇』を含むデジモンにしか進化できない」は、〔名前/記述〕→〔含む・除外〕で〇〇を入れます
            </div>
          </div>
        )}

        {/* 📥 取得元カードの条件: 進化/登場アクション専用。対象＝このカード自身であっても、
            実際に絞り込みたいのは取得元エリア（手札等）から選ぶカードの方（例:「このデジモンを
            手札の『クロノモン』の記述があるデジモンカードに進化できる」）。「対象の条件」
            （このカード自身に掛かる条件）とは別データ（block.fromFilter/AltAction.fromFilter）
            で持つ。効果1・代替アクション（その後/OR/AND）とも同じ場所を使い回す */}
        {_placeSlot('fromFilter', showRetrievalFilterEffective
          // 〇〇に置くは取得元をアクション欄の「📥 場所（取得元）」で選ぶので、取得元カードの条件は常に出す
          && ((effectIsPlaceActive && (UNDER_PLACE_ACTIONS.has(effectAction || '') || effectFromZones.length > 0 || !!(effectFromFilter && effectFromFilter.length > 0))) || effZoneSrc || !(isZoneL2((TARGET_SEL_CODE_TO_L1L2[(effectTarget || '').split(':')[0]] || { l2: '' }).l2)
            && !(effectFromFilter && effectFromFilter.length > 0) && !(effectFromFilterChain && effectFromFilterChain.length > 0)))
          // 「バトルエリアのこのカード」を置くときは選ぶカードが無いので条件も出さない
          && !(effectIsPlaceActive && placeSrcIsSelfCard(effectFromZones, effectFromCard) && (effectFromFilter || []).length === 0 && (effectFromFilterChain || []).length === 0)
          && (
          <div className="field" style={{ gridColumn: '1 / span 2', marginTop: 8, background: '#e0f7f5', border: '1px solid #b2dfdb', borderRadius: 4, padding: 8 }}>
            <ConditionChainField
              chain={effectFromFilterChain}
              legacyPairs={[]}
              legacyOp={effectFromFilterOp}
              onChainChange={(next) => updateEffect({ fromFilterChain: next })}
              dict={dict}
              /* 手札・トラッシュから選ぶ「手札に戻す/デッキに戻す/破棄する」は🎯対象で場所を選ぶので、
                 見出しも「対象の条件」にそろえる（保存先は取得元カードの条件＝from_filter のまま） */
              titleBase={effZoneSrc ? '対象の条件（選ぶカード）' : (effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) ? '置くカードの条件' : '取得元カードの条件'}
              theme="action"
              /* 〜の下に置く: タイプはアクション欄の「🏷️ カードの種類」で指定する（ここには出さない。保存は同じ cond_type） */
              extraProps={{ defaultSubject: '', showSubjectSelector: false, supportsMultiValue: true, showTypeInTargetFilter: !(effectIsPlaceActive && UNDER_PLACE_ACTIONS.has(effectAction || '')) }}
              /* 取得元がセキュリティのときの裏表（cond_face_up/down）は下の「セキュリティの裏表」だけで扱う
                 （条件の一覧に渡すと〔参照〕〔進化元〕の裏表の行として開いてしまう） */
              commonConditions={(effectFromFilter || []).filter((p) => !effFfKeptOut(p.base))}
              onCommonConditionsChange={(next) => updateEffect({ fromFilter: [...next, ...(effectFromFilter || []).filter((p) => effFfKeptOut(p.base))] })}
            />
            {/* 取得元がセキュリティのとき: 表向き/裏向き（「自分のセキュリティから〜を持つ表向きのデジモンカード1枚を登場できる」）。
                取得元カードの条件の cond_face_up / cond_face_down（from_filter.face_up / face_down）として保存する */}
            {effectFromZones.includes('security') && (() => {
              const ff = effectFromFilter || [];
              const face = ff.some((p) => p.base === 'cond_face_up') ? 'up' : ff.some((p) => p.base === 'cond_face_down') ? 'down' : '';
              const setFace = (v: string) => {
                const rest = ff.filter((p) => p.base !== 'cond_face_up' && p.base !== 'cond_face_down');
                updateEffect({ fromFilter: v === 'up' ? [...rest, { base: 'cond_face_up' }] : v === 'down' ? [...rest, { base: 'cond_face_down' }] : rest });
              };
              return (
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, color: '#555' }}>🔄 セキュリティの裏表:</span>
                  <ButtonGroup
                    options={[{ code: '', label: '指定なし' }, { code: 'up', label: '表向き' }, { code: 'down', label: '裏向き' }]}
                    value={face}
                    onChange={setFace}
                    accentColor="#00796b"
                  />
                </div>
              );
            })()}
            {/* 既に場にいる同名カードは除外（例:「自分のテイマーと同じ名称のカードは登場できない」）。
                対象数/取得元とは独立したチェックのため、条件エディタとは別枠のチェックボックスで持つ */}
            {!isEditingAlt && (
              <div style={{ marginTop: 6 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={!!block.fromExcludeSameNameZone}
                    onChange={(e) => update('fromExcludeSameNameZone', e.target.checked ? 'own_tamer' : undefined)}
                  />
                  既に場にある同名カードは除外する
                </label>
                {block.fromExcludeSameNameZone && (
                  <div style={{ marginTop: 4 }}>
                    <ButtonGroup
                      options={[
                        { code: 'own_tamer', label: '自分のテイマー' },
                        { code: 'own_digimon', label: '自分のデジモン' },
                        { code: 'own_any', label: '自分のデジモン/テイマー' },
                      ]}
                      value={block.fromExcludeSameNameZone}
                      onChange={(v) => update('fromExcludeSameNameZone', v || 'own_tamer')}
                      accentColor="#2e7d32"
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {/* ⏳ 期間（クイックボタン）: ✅を入れるとボタンが現れる。編集中の効果（効果1/効果2以降）
            に対して読み書きする。「〜の間（汎用）」等もL1に含む。
            alt_evolve/burst_evolve/アプ合体/ジョグレス進化には「期間」の概念が無いため非表示 */}
        {!isSpecialEvolveTrigger && (
        <div className="field" style={{ marginTop: 8 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={showDurationPanel || !!effectDuration}
              onChange={(e) => {
                setShowDurationPanel(e.target.checked);
                if (!e.target.checked) updateEffect({ duration: undefined });
              }}
            />
            ⏳ 期間
          </label>
          {(showDurationPanel || !!effectDuration) && (() => {
            const durL1 = durationToL1(effectDuration);
            const durL2Options = DURATION_L2[durL1] || [];
            const durL2Value = durL2Options.some((o) => o.code === effectDuration) ? (effectDuration || '') : '';
            return (
              <div style={{ marginTop: 4 }}>
                <ButtonGroup
                  options={DURATION_L1}
                  value={durL1}
                  onChange={(l1) => {
                    if (!DURATION_L2[l1]) { updateEffect({ duration: l1 }); return; }
                    // 既に同じグループ内なら自分/相手の選択を保持、そうでなければ「自分」を既定に
                    updateEffect({ duration: durL1 === l1 ? (effectDuration || DURATION_L2[l1][0].code) : DURATION_L2[l1][0].code });
                  }}
                  accentColor="#1a4f8a"
                />
                {durL2Options.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <ButtonGroup
                      options={durL2Options}
                      value={durL2Value}
                      onChange={(v) => updateEffect({ duration: v })}
                      accentColor="#1a4f8a"
                    />
                  </div>
                )}
              </div>
            );
          })()}
        </div>
        )}

        {/* === 🎯 発動条件（常時表示・デフォルト折りたたみ・データあれば展開） ===
            コスト軽減トリガーは同内容の編集欄を上の💰バナー内に直接表示しているため、
            バースト進化は専用の「進化元の条件」「コストの条件」欄を上の🔥バナー内に
            直接表示しているため、それぞれここでの二重表示は避ける */}
        {!COST_REDUCTION_TRIGGERS.has(block.trigger) && block.trigger !== BURST_EVOLVE_TRIGGER && (
        <details className="field" style={{ marginTop: 8 }} open={effectCondCount > 0 || (!isEditingAlt && !!block.perCount)}>
          <summary style={{ cursor: 'pointer', fontWeight: 'bold', padding: '4px 0', color: '#1a4f8a' }}>
            🎯 発動条件{effectCondCount > 0 ? ` (${effectCondCount})` : ''}
          </summary>
          <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>
            このカード自身やゲーム状況を確認する条件。対象カードを色/タイプで絞る場合は「ターゲットフィルタ」を使用
          </div>
          {/* 「自分のターンなら」「相手のターンなら」: 発動条件（step.condition の cond_during_own_turn / cond_during_opp_turn）をボタンで。
              トリガーの「発動ターン」と同じ見た目。条件欄（その他の条件）には出さない（BT27-094「さらに、相手のターンなら」） */}
          {(() => {
            const cur = effectConditions.some((c) => c.base === 'cond_during_own_turn') ? 'self'
              : effectConditions.some((c) => c.base === 'cond_during_opp_turn') ? 'opp' : 'any';
            const setTurn = (v: string) => {
              const rest = effectConditions.filter((c) => !isTriggerTimingCond(c.base));
              const add = v === 'self' ? [{ base: 'cond_during_own_turn' }] : v === 'opp' ? [{ base: 'cond_during_opp_turn' }] : [];
              updateEffect({ conditions: [...add, ...rest] });
            };
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '2px 0 6px' }}>
                <b style={{ fontSize: 12 }}>〜のターンなら</b>
                <ButtonGroup options={[{ code: 'self', label: '自分のターン' }, { code: 'opp', label: '相手のターン' }, { code: 'any', label: '指定なし' }]} value={cur} onChange={setTurn} accentColor="#1a4f8a" />
              </div>
            );
          })()}
          <ConditionChainField
            chain={effectConditionsChain}
            legacyPairs={[]}
            legacyOp={effectConditionsOp}
            /* 条件欄（chain）を編集しても共通条件（conditions）は消さない。以前は conditions: [] で上書きしており、
               レシピを開き直して条件を足すと、読込で共通条件側に入った既存の条件が消えていた */
            onChainChange={(next) => updateEffect({ conditionsChain: next })}
            dict={dict}
            titleBase={isEditingAlt ? `発動条件（効果${editingEffect + 1}）` : '発動条件'}
            theme="action"
            extraProps={{
              defaultSubject: '',
              sameAsTargetSubject: targetBaseToCondSubject(effectTarget),
              attackContextActive: isAttackTrigger,
              showCostMod: effectAction === 'summon' || effectAction === 'evolve' || effectAction === 'destroy',
              showLastActionRef: isEditingAlt,
            }}
            commonConditions={effectConditions.filter((c) => !isTriggerTimingCond(c.base))}
            onCommonConditionsChange={(next) => updateEffect({ conditions: [...effectConditions.filter((c) => isTriggerTimingCond(c.base)), ...next] })}
          />
          {(() => {
            const hint = isEditingAlt
              ? '（この効果を発動するための条件・複数指定可）'
              : block.trigger === 'alt_evolve'
              ? '（代替進化専用の意味: 条件1=発動条件 / 条件2=進化元の絞り込み・複数追加時は3個目以降は無視されます）'
              : FUSION_EVOLVE_TRIGGERS.has(block.trigger)
              ? '（この効果が有効になる条件。素材候補の指定は上の🧬バナー内で行います）'
              : '（このアクションを発動するために満たすべき条件・複数指定可）';
            return <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>{hint}</div>;
          })()}

        {renderPerCountEditor(isEditingAlt)}
        </details>
        )}

        {/* === 🔀 ゲート条件（効果2以降・OR結合専用）:「〜のとき、代わりに〜する」用。
            効果1（メイン）にゲート条件が無く、この効果にゲート条件があって条件が成立していれば、
            効果1の代わりにこの効果が自動実行される（プレイヤーへの選択確認は出ない）。
            例:「このテイマーをレストさせることで、支払うコスト-1。自分のデジモンがいないなら、
            代わりに支払うコスト-2」→ 効果1=コスト-1（ゲート無し）、効果2=コスト-2＋ゲート条件
            「自分のデジモンがいない」、対象の結合をOR（altActionsOp='or'）にする。
            発動条件（conditions）とは別枠のフィールド（block.altActions[].gate/gate_when/
            gate_extra_conditions）。エンジン実装済み（ネガモン等で実績あり） */}
        {isEditingAlt && (
          <details className="field" style={{ marginTop: 8 }} open={effectGateConditions.length > 0}>
            <summary style={{ cursor: 'pointer', fontWeight: 'bold', padding: '4px 0', color: '#9333ea' }}>
              🔀 ゲート条件（効果{editingEffect + 1}）{effectGateConditions.length > 0 ? ` (${effectGateConditions.length})` : ''}
            </summary>
            <div style={{ fontSize: 10, color: '#666', marginBottom: 4 }}>
              「〜のとき、代わりにこの効果を実行する」の条件。対象の結合がOR、かつ効果1に
              ゲート条件が無い場合のみ機能します（条件が成立していればプレイヤーへの選択確認なしで
              効果1の代わりにこちらが自動実行されます）
            </div>
            <ConditionsHybridEditor
              conditions={effectGateConditions}
              onChange={(next) => updateEffect({ gateConditions: next })}
              dict={dict}
              title="ゲート条件"
              hint="（複数指定時はAND）"
              theme="action"
              defaultSubject=""
              otherOpen={gateOtherOpen}
              onOtherOpenChange={setGateOtherOpen}
            />
          </details>
        )}

        {/* === 🎁 付与する効果（キーワード付与 / 独自の効果付与） ===
            アクションが grant_keyword(_to) / grant_effect のときだけ自動表示。
            パターン切替でどちらの action コードを使うか（effectAction）を直接切り替える。
            効果1・効果2以降とも同じ場所（updateEffect/keywordEditBlock経由）を使い回す */}
        {(effectAction === 'grant_effect' || effectAction === 'grant_keyword' || effectAction === 'grant_keyword_to') && (
          <div style={{ padding: 8, border: '1px solid #5eead4', borderRadius: 4, background: '#f0fdfa', marginTop: 8 }}>
            <div style={{ fontWeight: 'bold', fontSize: 12, color: '#0d9488', marginBottom: 6 }}>
              🎁 付与する効果
            </div>
            <div style={{ marginBottom: 8 }}>
              <ButtonGroup
                options={[
                  { code: 'keyword', label: 'キーワードを付与' },
                  { code: 'custom', label: '独自の効果を付与' },
                ]}
                value={effectAction === 'grant_effect' ? 'custom' : 'keyword'}
                onChange={(v) => {
                  if (v === 'keyword') {
                    updateEffect({ action: 'grant_keyword', grantedStep: undefined, grantedBlocks: undefined });
                  } else {
                    updateEffect({
                      action: 'grant_effect',
                      keyword: undefined,
                      grantedBlocks: (grantedBlocksNow.length > 0 ? grantedBlocksNow : [newGrantedBlock()]),
                    });
                  }
                }}
                accentColor="#0d9488"
              />
            </div>

            {effectAction === 'grant_keyword' || effectAction === 'grant_keyword_to' ? (
              <>
                <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>
                  💡 対象にキーワードを付与する。値・対象・対象数・期間は上の通常のアクション欄で設定してください。
                  選んだキーワードに辞書側でレシピ（効果ステップ）が登録済みの場合、保存時に自動で
                  grant_effect（付与効果）へ変換され、そのレシピ通りに実際に発動します。
                  レシピが空のキーワード（貫通等、エンジンに直接実装済みのもの）は従来通りフラグのみ付与します。
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: 4 }}>付与するキーワード（複数選択可）</label>
                  <KeywordEntriesEditor block={keywordEditBlock} onChange={onKeywordEditChange} dict={dict} accentBorder="#99f6e4" />
                  {getKeywordEntries(keywordEditBlock).length > 1 && (
                    <div style={{ fontSize: 10, color: '#0d9488', marginTop: 2 }}>
                      💡 2つ目以降のキーワードは、1つ目で選んだ「対象」欄の指定に応じて、1体選択系の対象なら
                      同じ対象へ自動で付与されます（対象選択は1回だけ）
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>
                  💡 対象に一時的に効果を付与する。例: 「『【アタック時】相手のデジモン1体をDP-2000』を得る」。
                  付与する効果のトリガー（発動主体を含む）とアクションを、カードの効果と同じ画面で組みます。
                  付与する期間はこの効果（外側）の「期間」で決めます
                </div>
                {grantedBlocksNow.map((gb, gi) => (
                  <div key={gi} style={{ marginBottom: 6, padding: 4, border: '1px dashed #5eead4', borderRadius: 4, background: 'white' }}>
                    <div style={{ fontSize: 11, fontWeight: 'bold', color: '#0d9488', marginBottom: 2 }}>🎁 付与する効果 {gi + 1}</div>
                    <BlockEditor
                      block={gb}
                      index={gi}
                      dict={dict}
                      onChange={(nb) => { const next = grantedBlocksNow.slice(); next[gi] = nb; updateEffect({ grantedBlocks: next }); }}
                      onRemove={() => updateEffect({ grantedBlocks: grantedBlocksNow.filter((_, k) => k !== gi) })}
                      isKeywordMode={isKeywordMode}
                      compact
                    />
                  </div>
                ))}
                <button type="button" onClick={() => updateEffect({ grantedBlocks: [...grantedBlocksNow, newGrantedBlock()] })}
                  style={{ padding: '4px 8px', border: '1px dashed #0d9488', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11, color: '#0d9488' }}>
                  ＋ 付与する効果を追加
                </button>
              </>
            )}
          </div>
        )}

        </div>
        )}
        {/* === アクショングループここまで === */}
      </div>
    </div>
  );
}

// === ルール step エディタ ===
// ルール = ミニ effect step（action / target / value / conditions）。
// メインの effect step UI を縮小したもの。
interface RuleStepEditorProps {
  index: number;
  step: MiniStep;
  dict: DictAPI;
  onChange: (patch: Partial<MiniStep>) => void;
  onRemove: () => void;
  onUp?: () => void;
  onDown?: () => void;
  // 親ブロックのトリガーが【アタック時】系か（アタック対象専用のDP条件を出すかの判定に使う）
  isAttackTrigger?: boolean;
}
const RULE_COLOR_OPTS: SelectOption[] = [
  { value: '', label: '（選択）' },
  { value: '赤', label: '赤' }, { value: '青', label: '青' }, { value: '黄', label: '黄' },
  { value: '緑', label: '緑' }, { value: '黒', label: '黒' }, { value: '紫', label: '紫' }, { value: '白', label: '白' },
];
// 「デジタマ以外」= デジモン/テイマー/オプション（デュアルカードはエンジンがデジモン・オプション両方として扱うので含まれる）
const NON_DIGITAMA_TYPES = ['デジモン', 'テイマー', 'オプション'];
const RULE_TYPE_OPTS: SelectOption[] = [
  { value: '', label: '（選択）' },
  { value: 'デジモン', label: 'デジモン' },
  { value: 'テイマー', label: 'テイマー' },
  { value: 'オプション', label: 'オプション' },
  { value: 'カード', label: '全カード' },
];
// 「対象の条件」の「場所」カテゴリ用: 対象カードがどのエリアにあるかの絞り込み
// （例:「手札の『クロノモン』の記述があるデジモンカード」の「手札」部分）
const RULE_ZONE_OPTS: SelectOption[] = [
  { value: '', label: '（選択）' },
  { value: 'hand', label: '手札' },
  { value: 'trash', label: 'トラッシュ' },
  { value: 'deck', label: 'デッキ' },
  { value: 'security', label: 'セキュリティ' },
  { value: 'battle_area', label: 'バトルエリア' },
  { value: 'breed', label: '育成エリア' },
  { value: 'evo_source', label: '進化元' },
];

// === アクション「位置バリアント」グループ化 ===
// アクションコード末尾が _top / _bottom / _select で、
// 同じ base に2件以上バリアントが存在する場合、エディタ上でグループ化する。
// 例: security_trash_top / security_trash_bottom / security_trash_select
//   → アクションプルダウンには "セキュリティを破棄" 1件のみ表示
//   → 別途「📍 アクションにかかる位置」サブプルダウンで上から/下から/選んで を選択
const POSITION_VARIANTS: { suffix: string; label: string }[] = [
  { suffix: '_top',    label: '上' },
  { suffix: '_bottom', label: '下' },
  { suffix: '_select', label: '選んで' },
  // 「全て」も位置・量バリアントの一種として扱う（例: evo_discard_all = 進化元全破棄）
  // value="all" を入れる代わりにこの位置を選べば action コード自体に "_all" が付く
  { suffix: '_all',    label: '全て' },
  // 「上か下」（上の1枚か下の1枚かを発揮時に選ぶ。破棄の位置。例: evo_discard_both）
  { suffix: '_both',   label: '上か下' },
];
// base コード → 「グループの代表ラベル」のマッピング（自動推測がうまく行かない時の手動指定用）
const POSITION_BASE_LABELS: Record<string, string> = {
  security_trash: 'セキュリティを破棄',
  evo_discard: '進化元を破棄',
  deck_trash: 'デッキを破棄',
};

function getActionVariant(code: string): { base: string; suffix: string } | null {
  if (!code) return null;
  for (const v of POSITION_VARIANTS) {
    if (code.endsWith(v.suffix)) return { base: code.slice(0, -v.suffix.length), suffix: v.suffix };
  }
  return null;
}

// dict.actions を「位置バリアント対応の表示用」に再構成
// ルール:
//   1. dict entry に hasPositionVariant=true フラグがあれば、その entry を base として扱う
//      pulldown には base ラベルだけ表示。代表 value = base コード（保存時に _top suffix が付く）
//      同じ base で suffix 付きの entry (security_trash_top 等) が dict にあれば pulldown から隠す
//   2. フラグなしでも 2件以上の suffix variants が存在する場合は自動グループ化（後方互換）
function buildActionDisplay(actions: DictEntry[]): {
  options: SelectOption[];
  flaggedBases: Set<string>;        // hasPositionVariant=true な base コード集合
  autoGroupBases: Set<string>;      // 自動グループ化された base コード集合
} {
  const allCodes = new Set(actions.map((a) => a.code));
  const flaggedBases = new Set<string>();
  actions.forEach((a) => {
    if (a.hasPositionVariant && !getActionVariant(a.code)) {
      // base コード（suffix無し）+ フラグ
      flaggedBases.add(a.code);
    }
  });

  const autoGroupBases = new Set<string>();
  const variantEntriesByBase = new Map<string, DictEntry[]>();
  actions.forEach((a) => {
    const v = getActionVariant(a.code);
    if (!v) return;
    if (flaggedBases.has(v.base)) return; // base がフラグ付きなら自動グループ化対象外（base 側で表示）
    const otherCount = POSITION_VARIANTS.filter(
      (p) => p.suffix !== v.suffix && allCodes.has(v.base + p.suffix)
    ).length;
    if (otherCount >= 1) {
      autoGroupBases.add(v.base);
      if (!variantEntriesByBase.has(v.base)) variantEntriesByBase.set(v.base, []);
      variantEntriesByBase.get(v.base)!.push(a);
    }
  });

  const options: SelectOption[] = [];
  // フラグ付き base の表示
  flaggedBases.forEach((base) => {
    const entry = actions.find((a) => a.code === base);
    if (!entry) return;
    options.push({ value: base, label: entry.label });
  });
  // 自動グループ化された base の表示
  variantEntriesByBase.forEach((entries, base) => {
    entries.sort((a, b) => {
      const ai = POSITION_VARIANTS.findIndex((v) => a.code.endsWith(v.suffix));
      const bi = POSITION_VARIANTS.findIndex((v) => b.code.endsWith(v.suffix));
      return ai - bi;
    });
    const baseLabel = POSITION_BASE_LABELS[base] || (() => {
      let lbl = entries[0].label;
      ['の上から', 'の下から', 'を選んで', '上から', '下から', '選んで', 'の上', 'の下'].forEach((w) => {
        lbl = lbl.replace(new RegExp(w, 'g'), '');
      });
      return lbl.trim() || entries[0].label;
    })();
    options.push({ value: entries[0].code, label: baseLabel });
  });

  // 残り: 個別表示する entry (フラグ付き base の variant entries は除外)
  actions.forEach((a) => {
    const v = getActionVariant(a.code);
    if (v && flaggedBases.has(v.base)) return;          // フラグ付き base の suffix entry → 隠す
    if (v && autoGroupBases.has(v.base)) return;         // 自動グループ済 → 隠す
    if (flaggedBases.has(a.code)) return;                // 既に追加済
    options.push({ value: a.code, label: a.label });
  });
  return { options, flaggedBases, autoGroupBases };
}

// === 「選んだデジモンと同じ」用の属性選択 ===
// cond_same_as_picked の値はカンマ区切り属性リスト ('name,color' 等)。
// この属性チェックボックス UI で値を編集する。
const SAME_AS_PICKED_FIELDS: { code: string; label: string }[] = [
  { code: 'name',     label: '名前' },
  { code: 'color',    label: '色' },
  { code: 'type',     label: 'タイプ' },
  { code: 'level',    label: 'Lv' },
  { code: 'dp',       label: 'DP' },
  { code: 'playCost', label: 'コスト' },
  { code: 'feature',  label: '特徴' },
  { code: 'cardNo',   label: 'カードNo' },
];

// === 条件のチェックボックス用「よく使う条件」定義 ===
// ConditionsHybridEditor で使用。
// プルダウン側からも cond_xxx で選べるが、こちらはチェックボックス1クリックで追加できる時短UI。
type CommonCondInput = 'select' | 'text' | 'number';
interface CommonCondDef {
  code: string;
  label: string;
  input: CommonCondInput;
  options?: SelectOption[];
}
const COMMON_CONDS: CommonCondDef[] = [
  { code: 'cond_color',            label: '色',           input: 'select', options: RULE_COLOR_OPTS },
  { code: 'cond_type',             label: 'タイプ',       input: 'select', options: RULE_TYPE_OPTS },
  { code: 'cond_lv',               label: 'Lv完全一致',   input: 'number' },
  { code: 'cond_lv_le',            label: 'Lv以下',       input: 'number' },
  { code: 'cond_lv_ge',            label: 'Lv以上',       input: 'number' },
  { code: 'cond_dp',               label: 'DP完全一致',   input: 'number' },
  { code: 'cond_dp_le',            label: 'DP以下',       input: 'number' },
  { code: 'cond_dp_ge',            label: 'DP以上',       input: 'number' },
  { code: 'cond_cost',             label: 'コスト完全一致', input: 'number' },
  { code: 'cond_cost_le',          label: 'コスト以下',   input: 'number' },
  { code: 'cond_cost_ge',          label: 'コスト以上',   input: 'number' },
  { code: 'cond_memory_le',        label: 'メモリー以下', input: 'number' },
  { code: 'cond_memory_ge',        label: 'メモリー以上', input: 'number' },
  { code: 'cond_feature_contains', label: '特徴を含む',   input: 'text' },
  { code: 'cond_feature',          label: '特徴（完全一致）', input: 'text' },
  { code: 'cond_name',             label: '名前（完全一致）', input: 'text' },
  { code: 'cond_name_not',         label: '名前（完全一致・除外）', input: 'text' },
  { code: 'cond_name_not_contains', label: '名前を含まない（除外）', input: 'text' },
  { code: 'cond_name_contains',    label: '名前を含む',   input: 'text' },
  // 「記述」= カード上のどこか（名前/特徴/効果テキスト/進化元テキスト/セキュリティテキスト）に
  // 指定文字列があるか（公式ルールの「「XXX」の記述がある」表記に対応。名前限定の
  // cond_name(_contains) とは別物）
  { code: 'cond_description',          label: '記述（完全一致）', input: 'text' },
  { code: 'cond_description_contains', label: '記述に含む',   input: 'text' },
  // 対象カードの所在エリア（例:「手札の」「デッキの」）。対象の条件（対象フィルタ）専用。
  // 発動条件/トリガー条件の文脈ではエンジンが評価対象を特定できないため意味を持たない
  { code: 'cond_zone',                 label: '場所',         input: 'select', options: RULE_ZONE_OPTS },
  // 直前に選んだ／オープンしたカードのカテゴリー（エンジン cond_picked_type）。'declared'＝「カードカテゴリーを宣言する」で宣言したもの（LM-020）
  { code: 'cond_picked_type', label: '選んだ/オープンしたカードのカテゴリー', input: 'select', options: [
    { value: 'デジモン', label: 'デジモン' }, { value: 'テイマー', label: 'テイマー' }, { value: 'オプション', label: 'オプション' },
    { value: 'デジタマ', label: 'デジタマ' }, { value: 'declared', label: '宣言したカテゴリー' },
  ] },
];
function RuleStepEditor({ index, step, dict, onChange, onRemove, onUp, onDown, isAttackTrigger }: RuleStepEditorProps) {
  // 「条件ごとに枚数を分ける」がONか（1つのルール内に条件+枚数の組を複数持つモード）
  const hasDesignatedGroups = Array.isArray(step.designatedGroups) && step.designatedGroups.length > 0;

  // 値フィールドの記述モード state（ボタンで1/2/3/全てを選ぶ or 記述で自由入力）
  const valueRaw = step.value;
  const valueStr = valueRaw === undefined || valueRaw === null ? '' : String(valueRaw);
  const isPresetValue = ['', '1', '2', '3', 'all'].includes(valueStr);
  const [customMode, setCustomMode] = useState<boolean>(!isPresetValue && valueRaw !== undefined);
  // 「その他のアクション」開閉状態（手札に加える/破棄/〇〇に置く 以外を選んでいるときは自動で開く）
  const [ruleOtherOpen, setRuleOtherOpen] = useState(false);
  // 「条件ごとに枚数を分ける」の「共通の絞り込み条件」欄を非表示にするか
  // （使わないケースの方が多いため、チェックを入れると欄自体を隠せる。表示状態のみの
  // ローカルUI設定で、保存データには影響しない＝空のcommonConditionsのままでOK）
  const [commonCondHidden, setCommonCondHidden] = useState(false);

  return (
    <div style={{ marginBottom: 6, padding: 8, background: 'white', border: '1px solid #c5d4ea', borderRadius: 4 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <span style={{ fontWeight: 'bold', fontSize: 12, color: '#1976d2' }}>ルール {index + 1}</span>
        <span style={{ display: 'flex', gap: 2 }}>
          {onUp && <button onClick={onUp} style={miniBtn()}>↑</button>}
          {onDown && <button onClick={onDown} style={miniBtn()}>↓</button>}
          <button onClick={onRemove} style={{ ...miniBtn(), borderColor: '#d33', color: '#d33' }}>✕ 削除</button>
        </span>
      </div>

      {/* アクションは常に表示・必須。位置指定フラグ付きアクション選択時は 📍 アクションにかかる位置 pulldown も出現 */}
      {(() => {
        const { options: ruleActionOptions, flaggedBases: ruleFlaggedBases, autoGroupBases: ruleAutoGroupBases } = buildActionDisplay(dict.actions);
        const ruleCurVariant = getActionVariant(step.action || '');
        const ruleIsFlaggedBaseDirect = ruleFlaggedBases.has(step.action || '');
        const ruleIsVariantOfFlagged = !!(ruleCurVariant && (ruleFlaggedBases.has(ruleCurVariant.base) || ruleAutoGroupBases.has(ruleCurVariant.base)));
        const ruleIsPositional = ruleIsFlaggedBaseDirect || ruleIsVariantOfFlagged;

        const ruleNormalizedActionValue = (() => {
          if (ruleIsFlaggedBaseDirect) return step.action || '';
          if (ruleCurVariant && ruleFlaggedBases.has(ruleCurVariant.base)) return ruleCurVariant.base;
          if (ruleCurVariant && ruleAutoGroupBases.has(ruleCurVariant.base)) return ruleCurVariant.base + '_top';
          return step.action || '';
        })();

        const ruleVariantOptions: SelectOption[] = (() => {
          if (!ruleIsPositional) return [];
          if (ruleIsFlaggedBaseDirect || (ruleCurVariant && ruleFlaggedBases.has(ruleCurVariant.base))) {
            return POSITION_VARIANTS.map((v) => ({ value: v.suffix, label: v.label }));
          }
          if (ruleCurVariant && ruleAutoGroupBases.has(ruleCurVariant.base)) {
            return POSITION_VARIANTS
              .filter((v) => dict.actions.some((a) => a.code === ruleCurVariant.base + v.suffix))
              .map((v) => ({ value: v.suffix, label: v.label }));
          }
          return [];
        })();
        const ruleCurrentSuffix = ruleCurVariant ? ruleCurVariant.suffix : '';

        function onRuleActionChange(newCode: string) {
          const newIsFlaggedBase = ruleFlaggedBases.has(newCode);
          const newV = getActionVariant(newCode);
          const cur = step.action || '';
          const curV = getActionVariant(cur);
          const newBase = newIsFlaggedBase ? newCode : (newV ? newV.base : null);
          const curBase = curV ? curV.base : (ruleFlaggedBases.has(cur) ? cur : null);
          if (newBase && curBase && newBase === curBase) return;
          if (newIsFlaggedBase) {
            onChange({ action: newCode + '_top' });
            return;
          }
          onChange({ action: newCode });
        }
        function onRuleVariantChange(newSuffix: string) {
          if (!newSuffix) return;
          const base = ruleIsFlaggedBaseDirect ? (step.action || '') : (ruleCurVariant ? ruleCurVariant.base : '');
          if (!base) return;
          onChange({ action: base + newSuffix });
        }

        // よく使うアクション: 手札に加える / 破棄 / 〇〇に置く（PLACE_ZONE_MAP、コスト側
        // 「〇〇に置く」と全く同じセキュリティ/テイマー/進化元/バトルエリアの4択）。
        // これら以外は「その他のアクション」から選ぶ
        const isRulePlaceActive = PLACE_ACTION_CODES.has(step.action || '');
        const activeRulePlaceZone = PLACE_ZONE_MAP.find((z) => z.action === step.action)?.code || '';
        const isRuleCommonAction = step.action === 'add_to_hand' || step.action === 'discard' || step.action === 'return_deck' || isRulePlaceActive;

        return (
          <>
          {hasDesignatedGroups && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666', marginBottom: 6 }}>
              <input
                type="checkbox"
                checked={step.groupsShareAction !== true}
                onChange={(e) => {
                  if (e.target.checked) {
                    onChange({ groupsShareAction: undefined });
                  } else {
                    // 共通化: 各グループの個別アクション指定は不要になるため破棄する
                    const clearedGroups = (step.designatedGroups || []).map((g) => ({ ...g, action: undefined, deckPosition: undefined, options: undefined }));
                    onChange({ groupsShareAction: true, designatedGroups: clearedGroups });
                  }
                }}
              />
              グループごとに異なる（このアクション欄を隠し、下の各グループのアクション欄を使う）
            </label>
          )}
          {(!hasDesignatedGroups || step.groupsShareAction === true) && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 2 }}>
              <div style={miniLbl()}>アクション *</div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer', userSelect: 'none', color: '#666' }}>
                <input
                  type="checkbox"
                  checked={!!step.isRemaining}
                  onChange={(e) => onChange({ isRemaining: e.target.checked || undefined })}
                  style={{ margin: 0 }}
                />
                残ったカード
              </label>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {[{ code: 'add_to_hand', label: '手札に加える' }, { code: 'discard', label: '破棄' }].map((a) => {
                const active = step.action === a.code;
                return (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => onChange({ action: a.code, actionKinds: undefined })}
                    style={{
                      padding: '3px 9px', borderRadius: 5,
                      border: active ? '2px solid #1976d2' : '1px solid #bbb',
                      background: active ? '#1976d2' : '#f5f5f5',
                      color: active ? '#fff' : '#333',
                      fontWeight: active ? 'bold' : 'normal',
                      cursor: 'pointer', fontSize: 11,
                    }}
                  >
                    {a.label}
                  </button>
                );
              })}
              {/* 登場/使用/進化: メインアクション編集の「登場/使用」トグルと同じ操作感だが、
                  カード種別によって実際に取れる行動が異なる（オプションは使用のみ・進化は
                  進化元を持つデジモンのみ等）ため3つとも自由に多重選択できるようにする
                  （例:「登場/使用できる」）。値/コスト増減欄は通常アクションと同じく
                  ルール共通の「値」欄を流用（種別ごとの個別欄は持たない）。
                  ⚠ エンジン未対応（選択UIの実装が必要。保存のみ可） */}
              <MultiButtonGroup
                options={[{ code: 'summon', label: '登場' }, { code: 'use', label: '使用' }, { code: 'evolve', label: '進化' }]}
                values={step.actionKinds || []}
                onToggle={(code, on) => {
                  const cur = step.actionKinds || [];
                  const next = on ? [...cur, code as RuleActionKind] : cur.filter((k) => k !== code);
                  onChange({ actionKinds: next.length > 0 ? next : undefined, action: next.length > 0 ? '' : step.action });
                }}
                accentColor="#1976d2"
              />
              <button
                type="button"
                onClick={() => {
                  if (isRulePlaceActive) return;
                  const z = PLACE_ZONE_MAP.find((zz) => zz.code === 'security')!;
                  onChange({ action: z.action, target: z.target || step.target, actionKinds: undefined });
                }}
                style={{
                  padding: '3px 9px', borderRadius: 5,
                  border: isRulePlaceActive ? '2px solid #1976d2' : '1px solid #bbb',
                  background: isRulePlaceActive ? '#1976d2' : '#f5f5f5',
                  color: isRulePlaceActive ? '#fff' : '#333',
                  fontWeight: isRulePlaceActive ? 'bold' : 'normal',
                  cursor: 'pointer', fontSize: 11,
                }}
              >
                〇〇に置く
              </button>
              <button
                type="button"
                onClick={() => onChange({ action: 'return_deck', actionKinds: undefined })}
                style={{
                  padding: '3px 9px', borderRadius: 5,
                  border: step.action === 'return_deck' ? '2px solid #1976d2' : '1px solid #bbb',
                  background: step.action === 'return_deck' ? '#1976d2' : '#f5f5f5',
                  color: step.action === 'return_deck' ? '#fff' : '#333',
                  fontWeight: step.action === 'return_deck' ? 'bold' : 'normal',
                  cursor: 'pointer', fontSize: 11,
                }}
              >
                デッキに戻す
              </button>
            </div>
            {step.actionKinds && step.actionKinds.length > 0 && (
              <div style={{ marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                {/* 例: コピペモン「その中の特徴『セブンコード』を持つカード1枚を支払うコスト-3で登場/使用できる」
                    → 値(枚数)=1、コスト増減=-3、任意ON。JSONでは selections[] の
                    {destination:'play', play_kinds, cost_delta, cost_free, optional} になる */}
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
                  <span style={miniLbl()}>支払うコストの増減</span>
                  <input
                    type="number"
                    value={step.costDelta === undefined ? '' : String(step.costDelta)}
                    disabled={!!step.costFree}
                    onChange={(e) => onChange({ costDelta: e.target.value === '' ? undefined : Number(e.target.value) })}
                    placeholder="例: -3"
                    style={{ width: 70, padding: '2px 4px', fontSize: 11 }}
                  />
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!!step.costFree}
                    onChange={(e) => onChange({ costFree: e.target.checked || undefined })}
                    style={{ margin: 0 }}
                  />
                  コストを支払わず
                </label>
              </div>
            )}
            {step.actionKinds && step.actionKinds.length > 0 && (
              <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>※「値」は枚数です（デジモン/テイマーは登場、オプションは使用）</div>
            )}
            {!step.isRemaining && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, cursor: 'pointer', marginTop: 4, color: '#666' }}>
                <input
                  type="checkbox"
                  checked={!!step.optional}
                  onChange={(e) => onChange({ optional: e.target.checked || undefined })}
                  style={{ margin: 0 }}
                />
                任意（「〜できる」「〜加えられる」）
              </label>
            )}
            {step.action === 'return_deck' && (
              <div style={{ marginTop: 4 }}>
                <div style={miniLbl()}>📍 アクションにかかる位置</div>
                <ButtonGroup
                  options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '上か下' }]}
                  value={step.deckPosition || ''}
                  onChange={(v) => onChange({ deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                  accentColor="#1976d2"
                />
              </div>
            )}
            {isRulePlaceActive && (
              <div style={{ marginTop: 4 }}>
                <div style={miniLbl()}>📥 場所（どこに置くか）</div>
                <ButtonGroup
                  options={PLACE_ZONE_MAP.map((z) => ({ code: z.code, label: z.label }))}
                  value={activeRulePlaceZone}
                  onChange={(zoneCode) => {
                    if (zoneCode === activeRulePlaceZone) return;
                    const z = PLACE_ZONE_MAP.find((zz) => zz.code === zoneCode);
                    if (!z) return;
                    onChange({ action: z.action, target: z.target || '' });
                  }}
                  accentColor="#1976d2"
                />
                {(() => {
                  const z = PLACE_ZONE_MAP.find((zz) => zz.code === activeRulePlaceZone);
                  return z?.warn ? <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>{z.warn}</div> : null;
                })()}
                {/* 進化元: どのデジモン（テイマー）の下に置くか（selections[].place_target）。
                    このデジモン / 自分の〔デジモン〕〔テイマー〕（両方押すと own_card＝デジモンかテイマー） */}
                {activeRulePlaceZone === 'evo_source' && (
                  <PlaceTargetPicker value={step.placeTarget} onChange={(v) => onChange({ placeTarget: v, ...(v === 'self' || !v ? { placeTargetConditions: undefined, placeTargetFilterRaw: undefined } : {}) })} accent="#1976d2"
                    conditions={step.placeTargetConditions} onConditionsChange={(c) => onChange({ placeTargetConditions: c, placeTargetFilterRaw: undefined })} dict={dict} />
                )}
                {/* 〔テイマー〕（テイマーの下に置く）: どのテイマーの下に置くかの条件（selections[].place_target_filter） */}
                {activeRulePlaceZone === 'tamer' && (
                  <PlaceTargetCondEditor conditions={step.placeTargetConditions} onChange={(c) => onChange({ placeTargetConditions: c, placeTargetFilterRaw: undefined })} dict={dict} what="テイマー" />
                )}
                {(() => {
                  const z = PLACE_ZONE_MAP.find((zz) => zz.code === activeRulePlaceZone);
                  if (!z?.hasPosition) return null;
                  return (
                    <div style={{ marginTop: 4 }}>
                      <div style={miniLbl()}>📍 アクションにかかる位置</div>
                      <ButtonGroup
                        options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '下か上' }]}
                        value={step.deckPosition || ''}
                        onChange={(v) => onChange({ deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                        accentColor="#1976d2"
                      />
                    </div>
                  );
                })()}
                {(() => {
                  const z = PLACE_ZONE_MAP.find((zz) => zz.code === activeRulePlaceZone);
                  if (!z?.hasFace) return null;
                  return (
                    <div style={{ marginTop: 4 }}>
                      <div style={miniLbl()}>🂠 裏表</div>
                      <ButtonGroup
                        options={[{ code: '', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                        value={(step.options || []).includes('face_down') ? 'face_down' : ''}
                        onChange={(v) => onChange({ options: swapOpts(step.options, FACE_OPTS, v) })}
                        accentColor="#1976d2"
                      />
                    </div>
                  );
                })()}
              </div>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666', marginTop: 6 }}>
              <input
                type="checkbox"
                checked={ruleOtherOpen || (!!step.action && !isRuleCommonAction)}
                onChange={(e) => setRuleOtherOpen(e.target.checked)}
              />
              その他のアクション
            </label>
            {(ruleOtherOpen || (!!step.action && !isRuleCommonAction)) && (
              <div style={{ marginTop: 4 }}>
                <SearchSelect
                  value={ruleNormalizedActionValue}
                  onChange={onRuleActionChange}
                  options={ruleActionOptions}
                  allowFreeText
                  placeholder="例: 手札に加える"
                />
                {ruleIsPositional && ruleVariantOptions.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <div style={miniLbl()}>📍 アクションにかかる位置</div>
                    <SearchSelect
                      value={ruleCurrentSuffix}
                      onChange={onRuleVariantChange}
                      options={ruleVariantOptions}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
          )}
          </>
        );
      })()}

      {/* 値（枚数）: ボタンで1/2/3/全てを選択。「条件ごとに枚数を分ける」ON時は
          グループごとの枚数で代替されるため非表示 */}
      {!hasDesignatedGroups && (
        <div style={{ marginBottom: 8 }}>
          <div style={miniLbl()}>値（枚数）</div>
          {!customMode ? (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <ButtonGroup
                options={[{ code: '', label: '（未指定）' }, { code: '1', label: '1' }, { code: '2', label: '2' }, { code: '3', label: '3' }, { code: 'all', label: '全て' }]}
                value={isPresetValue ? valueStr : ''}
                onChange={(v) => {
                  if (!v) onChange({ value: '' });
                  else if (v === 'all') onChange({ value: 'all' });
                  else onChange({ value: Number(v) });
                }}
                accentColor="#1976d2"
              />
              <button
                type="button"
                onClick={() => setCustomMode(true)}
                style={{ padding: '3px 9px', border: '1px dashed #1976d2', color: '#1976d2', background: 'white', borderRadius: 5, cursor: 'pointer', fontSize: 11 }}
              >
                記述で入力
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 2 }}>
              <input
                type="text"
                value={valueStr}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === '') onChange({ value: '' });
                  else if (/^\d+$/.test(v)) onChange({ value: Number(v) });
                  else onChange({ value: v });
                }}
                placeholder="例: deck_choice / 1000"
                autoFocus
                style={{ flex: 1, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, minWidth: 0, maxWidth: 220 }}
              />
              <button
                onClick={() => { setCustomMode(false); onChange({ value: '' }); }}
                title="ボタン選択に戻す（値はクリア）"
                style={{ padding: '0 6px', border: '1px solid #888', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 11 }}
              >
                ↺
              </button>
            </div>
          )}
        </div>
      )}

      {/* === ルール条件: トリガー条件 / 発動条件と同じハイブリッドUI ===
          「条件ごとに枚数を分ける」がOFFのときだけ表示（ONのときは下の対象グループ内で
          グループごとに条件を持つため、こちらは使わない） */}
      {!hasDesignatedGroups && (() => {
        // 条件どうしを AND/OR でつなぐ（「「X抗体」か特徴「クロニクル」を持つカード1枚」）。
        // 条件が1つ（チェーン無し）のときは従来どおり conditions。「＋条件を追加」で2つ目からチェーン（conditionChain）になる。
        // 1つの条件欄の中に複数入れたものは AND。条件欄どうしの間のボタンで AND/OR を選ぶ（AND が OR より優先＝積和）
        const chain: ConditionChainEntry[] = (step.conditionChain && step.conditionChain.length > 1)
          ? step.conditionChain
          : [{ conditions: step.conditions || [] }];
        // 共通条件（AND/OR でつないだ全部の条件欄に AND で付く。「タイプ 全カード」等）。条件欄が1つに戻ったら、その欄にまとめる
        const common: ConditionPair[] = step.commonConditions || [];
        const setChain = (next: ConditionChainEntry[]) => {
          if (next.length <= 1) onChange({ conditions: [...(chain.length > 1 ? common : []), ...((next[0] && next[0].conditions) || [])], conditionChain: undefined, ...(chain.length > 1 ? { commonConditions: undefined } : {}) });
          else onChange({ conditionChain: next, conditions: [] });
        };
        const updateEntry = (ei: number, patch: Partial<ConditionChainEntry>) => {
          const next = chain.slice();
          next[ei] = { ...next[ei], ...patch };
          setChain(next);
        };
        return (
          <div style={{ marginTop: 8 }}>
            {chain.length > 1 && (
              <div style={{ marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed #90caf9' }}>
                <ConditionsHybridEditor
                  conditions={common}
                  onChange={(next) => onChange({ commonConditions: next.length > 0 ? next : undefined })}
                  dict={dict}
                  title="共通条件"
                  hint="（下の全部の条件欄に AND で付く。例: タイプ「全カード」）"
                  theme="action"
                  defaultSubject=""
                  showSubjectSelector={false}
                  attackContextActive={!!isAttackTrigger}
                />
              </div>
            )}
            {chain.map((entry, ei) => (
              <div key={ei}>
                {ei > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0' }}>
                    <ButtonGroup
                      options={[{ code: 'and', label: 'AND（かつ）' }, { code: 'or', label: 'OR（または）' }]}
                      value={entry.op === 'and' ? 'and' : 'or'}
                      onChange={(v) => updateEntry(ei, { op: v === 'and' ? 'and' : 'or' })}
                      accentColor="#1976d2"
                    />
                    <span style={{ fontSize: 10, color: '#666' }}>上の条件と{entry.op === 'and' ? '両方を満たす' : 'どちらかを満たす'}カード</span>
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4 }}>
                  <div style={{ flex: 1 }}>
                    <ConditionsHybridEditor
                      conditions={entry.conditions || []}
                      onChange={(next) => (chain.length === 1 ? onChange({ conditions: next }) : updateEntry(ei, { conditions: next }))}
                      dict={dict}
                      title={ei === 0 ? 'ルール条件' : `ルール条件${ei + 1}`}
                      hint={ei === 0 ? '（このルールが発動する条件・cond_picked_color 等で直前選択を参照可・1つの欄の中は AND）' : '（1つの欄の中は AND）'}
                      theme="action"
                      defaultSubject=""
                      showSubjectSelector={false}
                      attackContextActive={!!isAttackTrigger}
                    />
                  </div>
                  {chain.length > 1 && (
                    <button
                      type="button"
                      title="この条件欄を消す"
                      onClick={() => setChain(chain.filter((_, idx) => idx !== ei).map((e, idx) => (idx === 0 ? { conditions: e.conditions } : e)))}
                      style={{ border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            ))}
            <button
              type="button"
              onClick={() => setChain([...chain, { conditions: [], op: 'or' }])}
              style={{ marginTop: 6, padding: '2px 8px', border: '1px dashed #1976d2', background: 'white', color: '#1976d2', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
            >
              ＋ 条件を追加（AND/OR でつなぐ。例:「「X抗体」か特徴「クロニクル」」）
            </button>
          </div>
        );
      })()}

      {/* === 条件ごとに枚数を分ける（designatedGroups）===
          例:「特徴TBを持つカード1枚と、緑のカード1枚」のように、1つのルールの中で
          複数の(条件+枚数)を指定したい場合に使う。ONにすると上の「ルール条件」/「値」の
          代わりにこちらのグループ一覧を使う（grant_keyword等の対象グループと同じ仕組み） */}
      <div style={{ marginTop: 8, padding: 6, background: '#fdf6ec', border: '1px solid #f0d9a8', borderRadius: 4 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, fontWeight: 'bold', color: '#946200' }}>
          <input
            type="checkbox"
            checked={hasDesignatedGroups}
            onChange={(e) => {
              if (e.target.checked) {
                onChange({
                  designatedGroups: [
                    { conditions: step.conditions || [], conditionsOp: 'and', count: step.value },
                    { conditions: [], conditionsOp: 'and' },
                  ],
                });
              } else {
                onChange({ designatedGroups: undefined, commonConditions: undefined, commonConditionsOp: undefined });
              }
            }}
          />
          条件ごとに枚数を分ける（例:「特徴TBを持つカード1枚と、緑のカード1枚」）
        </label>
        {hasDesignatedGroups && (() => {
          const groupList: RuleGroup[] = (step.designatedGroups && step.designatedGroups.length > 0)
            ? step.designatedGroups
            : [{ conditions: [], conditionsOp: 'and' }];
          const setGroups = (next: RuleGroup[]) => onChange({ designatedGroups: next });
          const updateGroup = (gi: number, patch: Partial<RuleGroup>) => {
            const next = groupList.slice();
            next[gi] = { ...next[gi], ...patch };
            setGroups(next);
          };
          const removeGroup = (gi: number) => {
            setGroups(groupList.length <= 1 ? [{ conditions: [], conditionsOp: 'and' }] : groupList.filter((_, idx) => idx !== gi));
          };
          const addGroup = () => setGroups([...groupList, { conditions: [], conditionsOp: 'and' }]);
          const groupsOp = step.groupsOp || 'and';
          const isOrGroups = groupsOp === 'or' && groupList.length > 1;
          const groupsShareAction = step.groupsShareAction;
          return (
            <div style={{ marginTop: 6 }}>
              {groupList.length > 1 && (
                <div style={{ marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed #f0d9a8' }}>
                  <div style={{ fontSize: 11, fontWeight: 'bold', color: '#666', marginBottom: 4 }}>グループの結合方法</div>
                  <ButtonGroup
                    options={[
                      { code: 'and', label: 'それぞれ別に（AND・加算）' },
                      { code: 'or', label: 'どちらかを満たす（OR）' },
                    ]}
                    value={groupsOp}
                    onChange={(v) => onChange({ groupsOp: (v || 'and') as 'and' | 'or' })}
                    accentColor="#946200"
                  />
                  {isOrGroups && (
                    <div style={{ fontSize: 10, color: '#946200', marginTop: 4 }}>
                      OR時は下の「枚数」は先頭グループの入力欄のみ使われます。
                    </div>
                  )}
                </div>
              )}
              {groupList.length > 1 && (
                <div style={{ marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed #f0d9a8' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666' }}>
                    <input
                      type="checkbox"
                      checked={commonCondHidden}
                      onChange={(e) => {
                        setCommonCondHidden(e.target.checked);
                        // 隠すときは古い共通条件が見えないまま残って効いてしまわないよう破棄する
                        if (e.target.checked) onChange({ commonConditions: undefined, commonConditionsOp: undefined });
                      }}
                    />
                    共通条件なし（各グループの条件が全て異なる場合はチェックして欄を隠せます）
                  </label>
                  {!commonCondHidden && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 11, fontWeight: 'bold', color: '#666', marginBottom: 2 }}>
                        共通の絞り込み条件（全グループに自動でAND合成される）
                      </div>
                      <ConditionsHybridEditor
                        conditions={step.commonConditions || []}
                        onChange={(next) => onChange({ commonConditions: next })}
                        dict={dict}
                        title="共通条件"
                        hint="（例:「特徴TB」を各グループで繰り返し書かなくて済むように、ここに1回だけ設定する）"
                        theme="action"
                        defaultSubject=""
                        showSubjectSelector={false}
                        conditionsOp={step.commonConditionsOp || 'and'}
                        onConditionsOpChange={(op) => onChange({ commonConditionsOp: op })}
                      />
                    </div>
                  )}
                </div>
              )}
              {groupList.map((g, gi) => (
                <div key={gi} style={{ marginBottom: 6, paddingBottom: 6, borderBottom: gi < groupList.length - 1 ? '1px dashed #f0d9a8' : 'none' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 'bold', color: '#666' }}>
                      グループ{groupList.length > 1 ? `（${gi + 1}）` : ''}
                    </span>
                    {groupList.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeGroup(gi)}
                        style={{ marginLeft: 'auto', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  {/* グループごとのアクション（省略時はルール本体のアクションを使う）。
                      例:「1枚を手札に加え、1枚をセキュリティの上に置く」を2グループで表現。
                      「共通」（groupsShareAction===true）のときは全グループとも上の
                      ルール本体のアクションを使うため、個別のアクション欄は隠す */}
                  {groupsShareAction !== true && (() => {
                    const gAction = g.action || step.action;
                    const gIsPlaceActive = PLACE_ACTION_CODES.has(gAction || '');
                    const gActivePlaceZone = PLACE_ZONE_MAP.find((z) => z.action === gAction)?.code || '';
                    const gIsCommon = gAction === 'add_to_hand' || gAction === 'discard' || gAction === 'return_deck' || gIsPlaceActive;
                    return (
                      <div style={{ marginBottom: 6 }}>
                        <div style={miniLbl()}>アクション（省略時はルール本体と同じ）</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {[{ code: 'add_to_hand', label: '手札に加える' }, { code: 'discard', label: '破棄' }].map((a) => {
                            const active = (g.action || step.action) === a.code;
                            return (
                              <button
                                key={a.code}
                                type="button"
                                onClick={() => updateGroup(gi, { action: a.code })}
                                style={{
                                  padding: '2px 8px', borderRadius: 5,
                                  border: active ? '2px solid #946200' : '1px solid #bbb',
                                  background: active ? '#946200' : '#f5f5f5',
                                  color: active ? '#fff' : '#333',
                                  fontWeight: active ? 'bold' : 'normal',
                                  cursor: 'pointer', fontSize: 11,
                                }}
                              >
                                {a.label}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => {
                              if (gIsPlaceActive) return;
                              const z = PLACE_ZONE_MAP.find((zz) => zz.code === 'security')!;
                              updateGroup(gi, { action: z.action });
                            }}
                            style={{
                              padding: '2px 8px', borderRadius: 5,
                              border: gIsPlaceActive ? '2px solid #946200' : '1px solid #bbb',
                              background: gIsPlaceActive ? '#946200' : '#f5f5f5',
                              color: gIsPlaceActive ? '#fff' : '#333',
                              fontWeight: gIsPlaceActive ? 'bold' : 'normal',
                              cursor: 'pointer', fontSize: 11,
                            }}
                          >
                            〇〇に置く
                          </button>
                          <button
                            type="button"
                            onClick={() => updateGroup(gi, { action: 'return_deck' })}
                            style={{
                              padding: '2px 8px', borderRadius: 5,
                              border: gAction === 'return_deck' ? '2px solid #946200' : '1px solid #bbb',
                              background: gAction === 'return_deck' ? '#946200' : '#f5f5f5',
                              color: gAction === 'return_deck' ? '#fff' : '#333',
                              fontWeight: gAction === 'return_deck' ? 'bold' : 'normal',
                              cursor: 'pointer', fontSize: 11,
                            }}
                          >
                            デッキに戻す
                          </button>
                        </div>
                        {gAction === 'return_deck' && (
                          <div style={{ marginTop: 4 }}>
                            <div style={miniLbl()}>📍 アクションにかかる位置</div>
                            <ButtonGroup
                              options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '上か下' }]}
                              value={g.deckPosition || ''}
                              onChange={(v) => updateGroup(gi, { deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                              accentColor="#946200"
                            />
                          </div>
                        )}
                        {gIsPlaceActive && (
                          <div style={{ marginTop: 4 }}>
                            <ButtonGroup
                              options={PLACE_ZONE_MAP.map((z) => ({ code: z.code, label: z.label }))}
                              value={gActivePlaceZone}
                              onChange={(zoneCode) => {
                                if (zoneCode === gActivePlaceZone) return;
                                const z = PLACE_ZONE_MAP.find((zz) => zz.code === zoneCode);
                                if (!z) return;
                                updateGroup(gi, { action: z.action });
                              }}
                              accentColor="#946200"
                            />
                            {(() => {
                              const z = PLACE_ZONE_MAP.find((zz) => zz.code === gActivePlaceZone);
                              return z?.warn ? <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>{z.warn}</div> : null;
                            })()}
                            {(() => {
                              const z = PLACE_ZONE_MAP.find((zz) => zz.code === gActivePlaceZone);
                              if (!z?.hasPosition) return null;
                              return (
                                <div style={{ marginTop: 4 }}>
                                  <div style={miniLbl()}>📍 アクションにかかる位置</div>
                                  <ButtonGroup
                                    options={[{ code: 'top', label: '上' }, { code: 'bottom', label: '下' }, { code: 'both', label: '下か上' }]}
                                    value={g.deckPosition || ''}
                                    onChange={(v) => updateGroup(gi, { deckPosition: (v || undefined) as 'top' | 'bottom' | 'both' | undefined })}
                                    accentColor="#946200"
                                  />
                                </div>
                              );
                            })()}
                            {(() => {
                              const z = PLACE_ZONE_MAP.find((zz) => zz.code === gActivePlaceZone);
                              if (!z?.hasFace) return null;
                              return (
                                <div style={{ marginTop: 4 }}>
                                  <div style={miniLbl()}>🂠 裏表</div>
                                  <ButtonGroup
                                    options={[{ code: '', label: '表向き' }, { code: 'face_down', label: '裏向き' }]}
                                    value={(g.options || []).includes('face_down') ? 'face_down' : ''}
                                    onChange={(v) => updateGroup(gi, { options: swapOpts(g.options, FACE_OPTS, v) })}
                                    accentColor="#946200"
                                  />
                                </div>
                              );
                            })()}
                            {gActivePlaceZone === 'evo_source' && (
                              <PlaceTargetPicker value={g.placeTarget} onChange={(v) => updateGroup(gi, { placeTarget: v, ...(v === 'self' || !v ? { placeTargetConditions: undefined, placeTargetFilterRaw: undefined } : {}) })} accent="#946200"
                                conditions={g.placeTargetConditions} onConditionsChange={(c) => updateGroup(gi, { placeTargetConditions: c, placeTargetFilterRaw: undefined })} dict={dict} />
                            )}
                            {gActivePlaceZone === 'tamer' && (
                              <PlaceTargetCondEditor conditions={g.placeTargetConditions} onChange={(c) => updateGroup(gi, { placeTargetConditions: c, placeTargetFilterRaw: undefined })} dict={dict} what="テイマー" />
                            )}
                          </div>
                        )}
                        {!gIsCommon && (
                          <div style={{ marginTop: 4 }}>
                            <SearchSelect
                              value={gAction}
                              onChange={(v) => updateGroup(gi, { action: v })}
                              options={toOpts(dict.actions)}
                              allowFreeText
                              placeholder="その他のアクション"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {/* グループ内条件チェーン: 1条件ずつ追加し、2個目以降は直前との関係を
                      AND/ORで選ぶ（標準的な「ANDがORより優先」＝OR区切りでAND区間をまとめる
                      積和評価）。例:「色紫」→[AND]→「名前レイヴモン」→[OR]→「特徴鳥」
                      = (色紫 AND 名前レイヴモン) OR 特徴鳥 */}
                  {(() => {
                    const chain: ConditionChainEntry[] = (g.conditionChain && g.conditionChain.length > 0)
                      ? g.conditionChain
                      : [{ conditions: g.conditions || [] }];
                    const setChain = (next: ConditionChainEntry[]) => updateGroup(gi, { conditionChain: next, conditions: [] });
                    const updateEntry = (ei: number, patch: Partial<ConditionChainEntry>) => {
                      const next = chain.slice();
                      next[ei] = { ...next[ei], ...patch };
                      setChain(next);
                    };
                    const removeEntry = (ei: number) => {
                      const next = chain.filter((_, idx) => idx !== ei);
                      setChain(next.length > 0 ? next : [{ conditions: [] }]);
                    };
                    // セグメント内で複数条件を組み合わせたい場合は、各セグメントの
                    // ConditionsHybridEditor自体が複数条件（AND）に対応しているため、
                    // 「＋条件を追加」は常に新しいセグメント（OR）を追加する
                    // （AND/OR選択のボタンは廃止。ANDにしたい場合は既存セグメントに条件を追加すればよい）
                    const addEntry = () => setChain([...chain, { conditions: [], op: 'or' }]);
                    return (
                      <div>
                        {chain.map((entry, ei) => (
                          <div key={ei} style={{ marginTop: ei === 0 ? 0 : 6 }}>
                            {ei > 0 && (
                              <div style={{ margin: '4px 0', fontSize: 11, color: '#946200', fontWeight: 'bold' }}>
                                {entry.op === 'and' ? 'AND（かつ）' : 'OR（または）'}
                              </div>
                            )}
                            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4 }}>
                              <div style={{ flex: 1 }}>
                                <ConditionsHybridEditor
                                  conditions={entry.conditions}
                                  onChange={(next) => updateEntry(ei, { conditions: next })}
                                  dict={dict}
                                  title={ei === 0 ? '条件' : `条件${ei + 1}`}
                                  hint="（複数指定時はAND）"
                                  theme="action"
                                  defaultSubject=""
                                  showSubjectSelector={false}
                                  allowDistinctVariants={ei === 0}
                                />
                              </div>
                              {chain.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => removeEntry(ei)}
                                  style={{ border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11 }}
                                >
                                  ✕
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                        <button
                          type="button"
                          onClick={addEntry}
                          style={{ marginTop: 6, padding: '2px 8px', border: '1px dashed #946200', background: 'white', color: '#946200', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                        >
                          + 条件を追加（OR）
                        </button>
                      </div>
                    );
                  })()}
                  {/* AND時: 各グループが自分の枚数を持つ（加算されるので各グループ末尾に表示） */}
                  {!isOrGroups && (
                  <div style={{ marginTop: 6 }}>
                    <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>枚数（省略時は1枚）</label>
                    <input
                      type="number"
                      min={1}
                      value={g.count === undefined ? '' : String(g.count)}
                      onChange={(e) => {
                        const v = e.target.value;
                        updateGroup(gi, { count: v === '' ? undefined : Number(v) });
                      }}
                      placeholder="例: 1"
                      style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 80 }}
                    />
                  </div>
                  )}
                </div>
              ))}
              {/* OR時: 全グループ共有の枚数欄を1つだけ、グループ一覧の一番最後（「＋グループを追加」の直前）に表示する。
                  データはグループ1のcountに保存する（ruleTranslator.tsのfirst?.countと対応） */}
              {isOrGroups && (
                <div style={{ marginTop: 6, marginBottom: 6 }}>
                  <label style={{ display: 'block', fontSize: 11, marginBottom: 2 }}>枚数（OR全体の合計・省略時は1枚）</label>
                  <input
                    type="number"
                    min={1}
                    value={groupList[0]?.count === undefined ? '' : String(groupList[0].count)}
                    onChange={(e) => {
                      const v = e.target.value;
                      updateGroup(0, { count: v === '' ? undefined : Number(v) });
                    }}
                    placeholder="例: 1"
                    style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 80 }}
                  />
                </div>
              )}
              <button
                type="button"
                onClick={addGroup}
                style={{ padding: '3px 9px', border: '1px dashed #f0d9a8', background: 'white', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
              >
                ＋ グループを追加（別の条件＋枚数を追加）
              </button>
            </div>
          );
        })()}
      </div>
    </div>
  );
}

// === ハイブリッド条件エディタ ===
// チェックボックス（よく使う条件・hardcoded）+ プルダウン（その他の条件・dict 由来）の併用。
// トリガー条件 / 発動条件 の両方で使う。
interface ConditionsHybridEditorProps {
  conditions: ConditionPair[];
  onChange: (next: ConditionPair[]) => void;
  dict: DictAPI;
  title: string;
  hint: string;
  theme: 'trigger' | 'action';
  defaultSubject?: string;  // チェックボックス追加時の既定 subject（'' or 'self' 等）
  showSubjectSelector?: boolean; // 主体プルダウンを各行に出すか
  // 「対象と同じ」チェックボックス用: アクションの対象から変換した条件対象コード（targetBaseToCondSubject）。
  // 指定時のみチェックボックスを表示し、ONにすると各行のsubjectをこの値に固定してプルダウンをグレーアウトする
  sameAsTargetSubject?: string;
  // true のとき cond_type 等を複数選択(カンマ区切り値)で入力可能にする。
  // step.filter (ターゲットフィルタ) は type_in 配列を受け付けるためOK判定できるが、
  // trigger_conditions/発動条件側の cond_type は単一値exact-matchのみ対応のため、
  // それらの用途では誤動作を避けるため false のままにすること。
  supportsMultiValue?: boolean;
  // true のとき、DPの「最も高い/最も低い（アタック対象専用）」バリアントを選べるようにする。
  // これはbs._lastAttackTargetを見る条件で、【アタック時】【アタック終了時】以外では意味を成さない
  attackContextActive?: boolean;
  // 'full'(既定) = よく使う条件ボタン+詳細パネルを1つの枠にまとめて表示（従来通り）。
  // 'buttons' / 'panels' = ボタン列と詳細パネルを別々の場所（例: 対象ボックスと対象数ボックス）
  // に分けて配置したいときに使う。この場合、otherOpen状態を呼び出し側で共有する必要がある
  part?: 'full' | 'buttons' | 'panels';
  otherOpen?: boolean;
  onOtherOpenChange?: (v: boolean) => void;
  // true のときのみ「コスト増減」カテゴリを表示する。アクションが登場/進化/消滅のときだけ
  // 意味を持つ（コストしきい値そのものを+/-する機能のため）。既定は非表示
  showCostMod?: boolean;
  // true のとき「タイプ」カテゴリを対象の条件（supportsMultiValue）でも表示する。
  // 通常は対象ボタン側（自分→デジモン/テイマー等）で種別が既に決まるため重複を避けて隠すが、
  // 進化/登場アクション（対象=このカード）のように対象ボタンが取得元カードの種別を
  // 決めていないケースでは、「クロノモンの記述がある【何の】カードか」を明示するために必要
  showTypeInTargetFilter?: boolean;
  // タイプ（cond_type）だけ複数選択＋「デジタマ以外」を使えるようにする（コスト対象の絞り込み。
  // 条件文字列 cond_type:デジモン,テイマー,オプション をエンジンの checkConditions がOR判定する）
  multiType?: boolean;
  // Lv に「同じ」（選ぶカード同士のLvがそろう。cond_lv_same）を出す（コスト対象の絞り込み。
  // 「このデジモンの進化元からLvの同じカード2枚を破棄することで」）
  allowSameLv?: boolean;
  // 複数条件の結合方法をAND/ORで選べるようにする（未指定時は常にAND・従来通りの固定表記）。
  // 呼び出し元が保持するデータ（block.conditionsOp / cost.conditionsOp 等）と結び付けるため
  // 両方セットで渡す。現状は発動条件・コスト対象の絞り込みでのみ有効化している
  conditionsOp?: 'and' | 'or';
  onConditionsOpChange?: (op: 'and' | 'or') => void;
  // true（既定）のとき、名前/Lv/記述/色カテゴリのバリアントボタンに「異なる」を追加する。
  // 「異なる」は単体カードの判定ではなく、複数枚選ぶ際に選んだカード同士がその属性で
  // 異なる必要があるという集合レベルの制約（例:「名称の異なるカードN枚」）を表す
  // プレースホルダー。ユーザー指定によりデフォルトで全ての条件パネルに表示する
  allowDistinctVariants?: boolean;
  // 呼び出し元の「対象」(L1/L2)選択から渡すtarget種別。進化元/重ねられているカードカテゴリは
  // 対象があって初めて意味を持つため、'digimon'/'tamer'のときだけ該当カテゴリを表示する
  // （'evo_source'はdigimonのみ、'stacked'はdigimon/tamer両方＝テイマー下として流用）。
  // 未指定時は従来通り常時表示（トリガー条件等、対象概念が無い文脈向けの後方互換）
  targetL2?: 'digimon' | 'tamer' | 'card' | '';
  // true のとき、「参照」カテゴリのゾーン選択に「直前の効果」を追加する（bs._lastActionCountを
  // 比較する cond_last_action_ge/le/eq/gt/lt）。効果1には「直前」が存在しないため、
  // 効果2以降（代替アクション）を編集中のときだけ呼び出し元がtrueを渡すこと
  showLastActionRef?: boolean;
}
// 「異なる」バリアント（名前/Lv/記述/色）。値は不要で、あくまで複数枚選択時の
// 「互いにこの属性が異なる」という制約を表すプレースホルダー
const DISTINCT_VARIANT_BY_CATEGORY: Partial<Record<CondCategory, { value: string; label: string }>> = {
  name: { value: 'cond_name_distinct', label: '異なる' },
  lv: { value: 'cond_lv_distinct', label: '異なる' },
  color: { value: 'cond_color_distinct', label: '異なる' },
};
// DP以下/以上（cond_dp_le/cond_dp_ge）の「参照」機能: 固定値の代わりに、
// このデジモン/自分/相手/他のデジモンの"現在のDP"と動的に比較したい場合に使う
// （例:「このデジモンのDP以下の相手のデジモン」）。値は 'self'/'own'/'opp'/'other' の
// マーカー文字列として保存する（数値と混同しない特別な値。エンジン側の動的参照評価は
// 未実装のため、保存はできるが現状は動作しない）
const DP_REF_SUBJECTS: { code: string; label: string }[] = [
  { code: 'self', label: 'このデジモン' },
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'other', label: '他' },
  { code: 'last_action', label: '直前の効果で処理したカード' },
  { code: 'cost_card', label: 'コストで処理したカード' },
];
// DP参照（自分/相手/他）に「属性で絞り込む」（色/Lv/コスト/特徴）を添付する際のマーカー
// （DP_REF_FILTER_MARKER）は recipe.ts からimport（buildFilterObjectWithDpRefFilterと
// 同じ定義を共有し、二重定義によるズレを防ぐ）。RefExistsAttributeFilterPanelを
// DP参照専用にも使い回すため、バトルエリア参照用（REF_EXISTS_FILTER_MARKER）とは
// 別のマーカー文字列にして混在時も互いに干渉しないようにしている
// DP参照の「任意で選ぶ」（複数該当する場合にプレイヤーが実際に1体選ぶ）は、
// 値の末尾に _pick を付けて区別する（例: 'own' の自動選択 ⇔ 'own_pick' の任意選択）。
// ⚠ エンジン未実装（保存はできるが、選択UI自体が無いため動作しない）
function dpRefBaseOf(value: string): string { return value.replace(/_pick$/, ''); }
function dpRefIsPick(value: string): boolean { return /_pick$/.test(value); }
const DP_REF_CODES = new Set([
  ...DP_REF_SUBJECTS.map((s) => s.code),
  ...DP_REF_SUBJECTS.map((s) => s.code + '_pick'),
]);

// 値入力が不要な条件（チェック的な意味だけを持つ cond_xxx）。UIでプレースホルダを変える程度に使用
const NO_VALUE_CONDS = new Set([
  'cond_name_same_self', 'cond_lv_same',
  'cond_attack_target_player', 'cond_attack_target_digimon', 'cond_no_evo',
  'cond_jogress', 'cond_in_battle', 'cond_during_own_turn', 'cond_during_opp_turn',
  'cond_during_any_turn', 'cond_self_active', 'cond_self_rest', 'cond_self_attacking', 'cond_self_security_checking', 'cond_opp_no_attack_this_turn',
  'cond_evolved_this_turn', 'cond_no_tamer_evo', 'cond_not_own_effect', 'cond_has_evo_digimon',
  'cond_attack_target_highest_dp', 'cond_attack_target_lowest_dp',
  'cond_dp_highest', 'cond_dp_lowest', 'cond_cost_highest', 'cond_cost_lowest',
  'cond_lv_highest', 'cond_lv_lowest', 'cond_evo_highest', 'cond_evo_lowest', 'cond_lv_same_as_prev',
  'cond_face_down', 'cond_face_up', 'cond_designated_name',
  'cond_name_distinct', 'cond_lv_distinct', 'cond_description_distinct', 'cond_color_distinct',
  'cond_target_stack', 'cond_target_evo_source',
]);

// === 条件の「種別」を大分類(カテゴリ)+詳細(バリアント)の2段構成にする ===
// 色/タイプ/特徴/場所は 1カテゴリ=1コードの直接対応。
// Lv/DP/名前は複数コードがあるため、カテゴリ選択後に「以上/以下」等の
// バリアントプルダウンが追加で現れる。その他はカテゴリに無い全条件を選べる逃し弁。
type CondCategory = 'color' | 'type' | 'feature' | 'lv' | 'dp' | 'cost' | 'cost_mod' | 'memory' | 'name' | 'keyword' | 'state' | 'zone' | 'ref' | 'decrease' | 'cause' | 'designated' | 'evo_source' | 'evo_count' | 'stacked' | 'other' | '';

const CATEGORY_OPTIONS: { value: string; label: string }[] = [
  { value: 'color', label: '色' },
  { value: 'type', label: 'タイプ' },
  { value: 'feature', label: '特徴' },
  { value: 'lv', label: 'Lv' },
  { value: 'dp', label: 'DP' },
  { value: 'cost', label: 'コスト' },
  { value: 'cost_mod', label: 'コスト増減' },
  { value: 'memory', label: 'メモリー' },
  { value: 'name', label: '名前/記述' },
  // 【ブロッカー】等のキーワードを持つカード（対象の条件・取得元カードの条件・デッキオープンの条件。filter.keyword）
  { value: 'keyword', label: 'キーワード' },
  // レスト状態/アクティブ状態（対象の条件ではstep.filter.suspended=true/falseとして出力。
  // 例:「レスト状態の相手のデジモン全て」「最もDPの低いアクティブ状態の相手のデジモン」）
  { value: 'state', label: '状態' },
  { value: 'zone', label: '場所' },
  { value: 'ref', label: '参照' },
  { value: 'decrease', label: '減少' },
  // 原因: トリガーが起きた原因（バトルで/効果で/〜以外で＋原因の対象）。発動条件・トリガー条件だけ。
  // 例:「効果で登場していたなら、加えて〜」。保存は cond_trigger_cause:<原因>@<原因の対象>
  { value: 'cause', label: '原因' },
  { value: 'designated', label: '指定' },
  // 進化元の枚数: 以上/以下/完全一致（filter.evo_source_ge/le/eq。エンジン対応済み）、最も少ない／多い（「最も進化元枚数が少ない相手のデジモン1体」AD1-013。filter.evo_extreme）
  { value: 'evo_count', label: '進化元の枚数' },
  // 進化元/重ねられているカードは「対象の条件」パネルではなく、対象欄（デジモン選択後の
  // サブ選択肢）側に移設済み（cond_target_evo_source/cond_target_stackのデータ形式は
  // そのまま流用。書き込み元UIのみ変更）。カテゴリボタンとしてはここには出さない
  { value: 'other', label: 'その他' },
];
// 「指定」: キーワードの「対象」欄で組み立てた絞り込み条件一式を参照するプレースホルダー
// (cond_designated_name)。キーワードのレシピテンプレート内でのみ意味を持ち、そのキーワードを
// 実際のカードで選んだ際に、この条件を含むstepの条件一式が「対象」欄の内容で丸ごと
// 置き換えられる（保存時にblocksToRecipe側で実施）
const DESIGNATED_NAME_COND = 'cond_designated_name';
// 「原因」カテゴリ: トリガーの原因（value=CauseToggleの値、subject=原因の対象 self/own/opp）
const TRIGGER_CAUSE_COND = 'cond_trigger_cause';

// 「効果で」(cond_effect、辞書の「その他条件」で選択): 「以外」はvalue:'not'、
// 自分/相手/互いはsubjectで表現する（別コードを増やさない）。専用のカテゴリボタンは
// 設けず、「その他条件」でこの条件を選んだ行にだけ専用UIを重ねて表示する。
// 旧cond_own_effect/cond_not_own_effect（自分固定・別コード）も同様に扱い、
// 操作すると cond_effect + value/subject の形に正規化される
function isByEffectCond(base: string): boolean {
  return base === 'cond_effect' || base === 'cond_own_effect' || base === 'cond_not_own_effect';
}
const BY_EFFECT_SUBJECT_OPTIONS: { code: string; label: string }[] = [
  { code: 'own', label: '自分' },
  { code: 'opp', label: '相手' },
  { code: 'both', label: '互い' },
];
function byEffectIsNot(c: ConditionPair): boolean {
  return c.base === 'cond_not_own_effect' || (c.base === 'cond_effect' && c.value === 'not');
}
function byEffectSubject(c: ConditionPair): string {
  if (c.base === 'cond_own_effect' || c.base === 'cond_not_own_effect') return 'own';
  return c.subject || 'own';
}

// 「参照」: 手札/トラッシュ/セキュリティ/進化元(テイマーの下含む)/バトルエリアの枚数・
// 裏表状態を条件にする（例:「手札が6枚以上」「進化元が裏向き」）。
// ゾーン×以上/以下/完全一致の3軸をコードの組合せで表現するため、専用の相互変換テーブルを持つ
const REF_ZONE_OPTIONS: { code: string; label: string }[] = [
  { code: 'hand', label: '手札' },
  { code: 'trash', label: 'トラッシュ' },
  { code: 'security', label: 'セキュリティ' },
  { code: 'evo_source', label: '進化元／テイマーの下' },
  { code: 'linked', label: 'リンクカード' },
  { code: 'battle_area', label: 'バトルエリア' },
  // DP/Lv:「DP13000以上のデジモンがいるなら」。値は枚数ではなく DP/Lv の数値。保存は cond_exists ＋ cond_dp_ge 等（recipe.ts expandDpExistsRows）
  { code: 'dp', label: 'DP' },
  { code: 'lv', label: 'Lv' },
  // 「対数（枚数/体数）」ではなく「表示形式（レスト/アクティブ）が参照対象と一致するか」を
  // 見る特殊ゾーン。他ゾーンのge/le/eq等の量的比較とは別軸のため、専用コード(cond_same_state)+
  // 専用UIで扱う（DP参照(cond_dp_le/ge:self等)と同じ「参照」の考え方を状態一致に適用したもの）
  { code: 'state', label: '表示形式' },
  // 直前の効果（同じ効果ブロック内・代替アクションの直前ステップ）が処理した枚数
  // （bs._lastActionCount、security_trash_top/bottom/select・deck_trash_top・destroyのみ対応）。
  // 効果1には「直前」が存在しないため、呼び出し元がshowLastActionRef=trueのときだけ
  // （効果2以降を編集中のときだけ）出す。ConditionsHybridEditor側でフィルタする
  { code: 'last_action', label: '直前の効果' },
];
// バトルエリア（デジモン体数）は枚数ではなく体数で数えるゾーン
const REF_ZONE_UNIT_COUNT = new Set(['battle_area']);
const REF_ZONE_QUANT_TO_CODE: Record<string, string> = {
  'hand:ge': 'cond_hand_ge', 'hand:le': 'cond_hand_le', 'hand:eq': 'cond_hand_eq', 'hand:gt': 'cond_hand_gt', 'hand:lt': 'cond_hand_lt',
  'trash:ge': 'cond_trash_ge', 'trash:le': 'cond_trash_le', 'trash:eq': 'cond_trash_eq', 'trash:gt': 'cond_trash_gt', 'trash:lt': 'cond_trash_lt',
  'security:ge': 'cond_security_ge', 'security:le': 'cond_security_le', 'security:eq': 'cond_security_eq', 'security:gt': 'cond_security_gt', 'security:lt': 'cond_security_lt',
  // 「セキュリティ」ゾーン+裏表トグル（refSecurityFaceOf/REF_SECURITY_FACE_OPTIONS）専用の
  // 内部参照キー。ゾーンボタンとしては出さない（REF_ZONE_OPTIONSには含めない）
  'security_faceup:ge': 'cond_security_faceup_ge', 'security_faceup:le': 'cond_security_faceup_le', 'security_faceup:eq': 'cond_security_faceup_eq', 'security_faceup:gt': 'cond_security_faceup_gt', 'security_faceup:lt': 'cond_security_faceup_lt',
  'security_facedown:ge': 'cond_security_facedown_ge', 'security_facedown:le': 'cond_security_facedown_le', 'security_facedown:eq': 'cond_security_facedown_eq', 'security_facedown:gt': 'cond_security_facedown_gt', 'security_facedown:lt': 'cond_security_facedown_lt',
  'evo_source:ge': 'cond_has_evo', 'evo_source:le': 'cond_has_evo_le', 'evo_source:eq': 'cond_has_evo_eq', 'evo_source:gt': 'cond_has_evo_gt', 'evo_source:lt': 'cond_has_evo_lt',
  // 「進化元」ゾーン+数え方トグル（「Lvが同じカード」）専用の内部参照キー。ゾーンボタンとしては出さない
  'evo_source_same_lv:ge': 'cond_has_evo_same_lv', 'evo_source_same_lv:le': 'cond_has_evo_same_lv_le', 'evo_source_same_lv:eq': 'cond_has_evo_same_lv_eq', 'evo_source_same_lv:gt': 'cond_has_evo_same_lv_gt', 'evo_source_same_lv:lt': 'cond_has_evo_same_lv_lt',
  // 数え方トグル「色の種類」（重なっている/そのゾーンのカードの色の種類の数。「進化元の色が4色以上なら」）専用の内部参照キー
  'evo_source_colors:ge': 'cond_evo_colors_ge',
  'evo_source_colors:le': 'cond_evo_colors_le',
  'evo_source_colors:eq': 'cond_evo_colors_eq',
  'evo_source_colors:gt': 'cond_evo_colors_gt',
  'evo_source_colors:lt': 'cond_evo_colors_lt',
  'hand_colors:ge': 'cond_hand_colors_ge',
  'hand_colors:le': 'cond_hand_colors_le',
  'hand_colors:eq': 'cond_hand_colors_eq',
  'hand_colors:gt': 'cond_hand_colors_gt',
  'hand_colors:lt': 'cond_hand_colors_lt',
  'trash_colors:ge': 'cond_trash_colors_ge',
  'trash_colors:le': 'cond_trash_colors_le',
  'trash_colors:eq': 'cond_trash_colors_eq',
  'trash_colors:gt': 'cond_trash_colors_gt',
  'trash_colors:lt': 'cond_trash_colors_lt',
  'battle_area_colors:ge': 'cond_battle_area_colors_ge',
  'battle_area_colors:le': 'cond_battle_area_colors_le',
  'battle_area_colors:eq': 'cond_battle_area_colors_eq',
  'battle_area_colors:gt': 'cond_battle_area_colors_gt',
  'battle_area_colors:lt': 'cond_battle_area_colors_lt',
  'linked:ge': 'cond_linked_ge', 'linked:le': 'cond_linked_le', 'linked:eq': 'cond_linked_eq', 'linked:gt': 'cond_linked_gt', 'linked:lt': 'cond_linked_lt',
  'battle_area:ge': 'cond_battle_area_ge', 'battle_area:le': 'cond_battle_area_le', 'battle_area:eq': 'cond_battle_area_eq', 'battle_area:gt': 'cond_battle_area_gt', 'battle_area:lt': 'cond_battle_area_lt',
  'state_rest:ge': 'cond_state_rest_ge', 'state_rest:le': 'cond_state_rest_le', 'state_rest:eq': 'cond_state_rest_eq', 'state_rest:gt': 'cond_state_rest_gt', 'state_rest:lt': 'cond_state_rest_lt',
  'state_active:ge': 'cond_state_active_ge', 'state_active:le': 'cond_state_active_le', 'state_active:eq': 'cond_state_active_eq', 'state_active:gt': 'cond_state_active_gt', 'state_active:lt': 'cond_state_active_lt',
  'dp:ge': 'cond_ref_dp_ge', 'dp:le': 'cond_ref_dp_le', 'dp:eq': 'cond_ref_dp_eq',
  'lv:ge': 'cond_ref_lv_ge', 'lv:le': 'cond_ref_lv_le', 'lv:eq': 'cond_ref_lv_eq',
  'last_action:ge': 'cond_last_action_ge', 'last_action:le': 'cond_last_action_le', 'last_action:eq': 'cond_last_action_eq', 'last_action:gt': 'cond_last_action_gt', 'last_action:lt': 'cond_last_action_lt',
};
type RefQuant = 'ge' | 'le' | 'eq' | 'gt' | 'lt' | 'face_down' | 'face_up';
const REF_QUANT_NO_VALUE = new Set<RefQuant>(['face_down', 'face_up']);
// 裏向き/表向き（cond_face_down/cond_face_up）はカード自体の裏表状態を見るだけでゾーンを
// 問わない判定だが、「どのゾーンについて聞いているか」の表示が消えると分かりにくいため、
// ゾーンは c.value 側に保持する（値としては使わない・表示専用）。
// セキュリティはこの「個別カード1枚の裏表」判定ではなく、常に「ゾーン全体で表向き/裏向きが
// 何枚あるか」という集計（cond_security_faceup_*/cond_security_facedown_*、上のREF_ZONE_OPTIONS
// 参照）が欲しいケースしか無いため、ここには含めない（進化元/テイマーの下は積まれたカードを
// 1枚ずつ選ぶ場面＝CostStepの取得元フィルタ等で個別カード判定が必要なため維持する）
const REF_FACE_ZONES = new Set(['evo_source']);
const REF_CODE_TO_ZONE_QUANT: Record<string, { zone: string; quant: RefQuant }> = {
  cond_hand_ge: { zone: 'hand', quant: 'ge' }, cond_hand_le: { zone: 'hand', quant: 'le' }, cond_hand_eq: { zone: 'hand', quant: 'eq' }, cond_hand_gt: { zone: 'hand', quant: 'gt' }, cond_hand_lt: { zone: 'hand', quant: 'lt' },
  cond_trash_ge: { zone: 'trash', quant: 'ge' }, cond_trash_le: { zone: 'trash', quant: 'le' }, cond_trash_eq: { zone: 'trash', quant: 'eq' }, cond_trash_gt: { zone: 'trash', quant: 'gt' }, cond_trash_lt: { zone: 'trash', quant: 'lt' },
  cond_security_ge: { zone: 'security', quant: 'ge' }, cond_security_le: { zone: 'security', quant: 'le' }, cond_security_eq: { zone: 'security', quant: 'eq' }, cond_security_gt: { zone: 'security', quant: 'gt' }, cond_security_lt: { zone: 'security', quant: 'lt' },
  // 裏表トグルが付いていても「セキュリティ」ゾーン自体は変わらない（refSecurityFaceOfが
  // c.baseからトグルの状態を別途判定する）
  cond_security_faceup_ge: { zone: 'security', quant: 'ge' }, cond_security_faceup_le: { zone: 'security', quant: 'le' }, cond_security_faceup_eq: { zone: 'security', quant: 'eq' }, cond_security_faceup_gt: { zone: 'security', quant: 'gt' }, cond_security_faceup_lt: { zone: 'security', quant: 'lt' },
  cond_security_facedown_ge: { zone: 'security', quant: 'ge' }, cond_security_facedown_le: { zone: 'security', quant: 'le' }, cond_security_facedown_eq: { zone: 'security', quant: 'eq' }, cond_security_facedown_gt: { zone: 'security', quant: 'gt' }, cond_security_facedown_lt: { zone: 'security', quant: 'lt' },
  cond_has_evo: { zone: 'evo_source', quant: 'ge' }, cond_has_evo_le: { zone: 'evo_source', quant: 'le' }, cond_has_evo_eq: { zone: 'evo_source', quant: 'eq' }, cond_has_evo_gt: { zone: 'evo_source', quant: 'gt' }, cond_has_evo_lt: { zone: 'evo_source', quant: 'lt' },
  // 数え方トグル「Lvが同じカード」が付いていても「進化元」ゾーン自体は変わらない（refEvoCountModeOf参照）
  cond_has_evo_same_lv: { zone: 'evo_source', quant: 'ge' }, cond_has_evo_same_lv_le: { zone: 'evo_source', quant: 'le' }, cond_has_evo_same_lv_eq: { zone: 'evo_source', quant: 'eq' }, cond_has_evo_same_lv_gt: { zone: 'evo_source', quant: 'gt' }, cond_has_evo_same_lv_lt: { zone: 'evo_source', quant: 'lt' },
  // 数え方トグル「色の種類」が付いていてもゾーン自体は変わらない（refEvoCountModeOf参照）
  cond_evo_colors_ge: { zone: 'evo_source', quant: 'ge' },
  cond_evo_colors_le: { zone: 'evo_source', quant: 'le' },
  cond_evo_colors_eq: { zone: 'evo_source', quant: 'eq' },
  cond_evo_colors_gt: { zone: 'evo_source', quant: 'gt' },
  cond_evo_colors_lt: { zone: 'evo_source', quant: 'lt' },
  cond_hand_colors_ge: { zone: 'hand', quant: 'ge' },
  cond_hand_colors_le: { zone: 'hand', quant: 'le' },
  cond_hand_colors_eq: { zone: 'hand', quant: 'eq' },
  cond_hand_colors_gt: { zone: 'hand', quant: 'gt' },
  cond_hand_colors_lt: { zone: 'hand', quant: 'lt' },
  cond_trash_colors_ge: { zone: 'trash', quant: 'ge' },
  cond_trash_colors_le: { zone: 'trash', quant: 'le' },
  cond_trash_colors_eq: { zone: 'trash', quant: 'eq' },
  cond_trash_colors_gt: { zone: 'trash', quant: 'gt' },
  cond_trash_colors_lt: { zone: 'trash', quant: 'lt' },
  cond_battle_area_colors_ge: { zone: 'battle_area', quant: 'ge' },
  cond_battle_area_colors_le: { zone: 'battle_area', quant: 'le' },
  cond_battle_area_colors_eq: { zone: 'battle_area', quant: 'eq' },
  cond_battle_area_colors_gt: { zone: 'battle_area', quant: 'gt' },
  cond_battle_area_colors_lt: { zone: 'battle_area', quant: 'lt' },
  cond_linked_ge: { zone: 'linked', quant: 'ge' }, cond_linked_le: { zone: 'linked', quant: 'le' }, cond_linked_eq: { zone: 'linked', quant: 'eq' }, cond_linked_gt: { zone: 'linked', quant: 'gt' }, cond_linked_lt: { zone: 'linked', quant: 'lt' },
  cond_battle_area_ge: { zone: 'battle_area', quant: 'ge' }, cond_battle_area_le: { zone: 'battle_area', quant: 'le' }, cond_battle_area_eq: { zone: 'battle_area', quant: 'eq' }, cond_battle_area_gt: { zone: 'battle_area', quant: 'gt' }, cond_battle_area_lt: { zone: 'battle_area', quant: 'lt' },
  cond_state_rest_ge: { zone: 'state_rest', quant: 'ge' }, cond_state_rest_le: { zone: 'state_rest', quant: 'le' }, cond_state_rest_eq: { zone: 'state_rest', quant: 'eq' }, cond_state_rest_gt: { zone: 'state_rest', quant: 'gt' }, cond_state_rest_lt: { zone: 'state_rest', quant: 'lt' },
  cond_state_active_ge: { zone: 'state_active', quant: 'ge' }, cond_state_active_le: { zone: 'state_active', quant: 'le' }, cond_state_active_eq: { zone: 'state_active', quant: 'eq' }, cond_state_active_gt: { zone: 'state_active', quant: 'gt' }, cond_state_active_lt: { zone: 'state_active', quant: 'lt' },
  cond_ref_dp_ge: { zone: 'dp', quant: 'ge' }, cond_ref_dp_le: { zone: 'dp', quant: 'le' }, cond_ref_dp_eq: { zone: 'dp', quant: 'eq' },
  cond_ref_lv_ge: { zone: 'lv', quant: 'ge' }, cond_ref_lv_le: { zone: 'lv', quant: 'le' }, cond_ref_lv_eq: { zone: 'lv', quant: 'eq' },
  cond_last_action_ge: { zone: 'last_action', quant: 'ge' }, cond_last_action_le: { zone: 'last_action', quant: 'le' }, cond_last_action_eq: { zone: 'last_action', quant: 'eq' }, cond_last_action_gt: { zone: 'last_action', quant: 'gt' }, cond_last_action_lt: { zone: 'last_action', quant: 'lt' },
};
// 「参照」で数値の代わりに比べる先（'opp'=相手のこのゾーン / 'self_card'=このカード / own_*=自分のデジモン等）
const REF_COMPARE_VALUES = new Set(['opp', 'self_card', 'own_digimon', 'own_tamer', 'own_card']);
function isRefCompareValue(v: string | undefined): boolean { return !!v && REF_COMPARE_VALUES.has(v); }
const REF_OWN_LABEL: Record<string, string> = { own_digimon: 'デジモン', own_tamer: 'テイマー', own_card: 'カード' };
const REF_ZONE_LABEL_BY_CODE: Record<string, string> = { hand: '手札', trash: 'トラッシュ', security: 'セキュリティ', evo_source: '進化元', linked: 'リンクカード', battle_area: 'バトルエリア' };
function isRefFaceCond(base: string): boolean {
  return base === 'cond_face_down' || base === 'cond_face_up';
}
// 発動ターン（「発動ターン」欄・setTimingが書き込む）を表す条件かどうか。
// トリガー条件チェーン（ユーザーが編集するOR条件）とは別枠で常に保持する必要があるため、
// チェーンのlegacyPairs/onChainChangeの両方でこれらだけ除外・保護する
// トリガー条件のうち、条件欄ではなく専用のボタンで設定するもの（発動ターン・レスト/アクティブ・アタック対象・裏/表）
const TRIGGER_DEDICATED_CONDS = new Set(['cond_during_own_turn', 'cond_during_opp_turn', 'cond_rest', 'cond_self_active',
  'cond_attack_target_player', 'cond_attack_target_digimon', 'cond_face_down', 'cond_face_up']);
function isTriggerTimingCond(base: string): boolean {
  return base === 'cond_during_own_turn' || base === 'cond_during_opp_turn';
}
// 現在の行が指すゾーン（裏向き/表向きのときは c.value に保持したゾーンを見る）。
// レスト状態/アクティブ状態はバトルエリアの体数条件に「状態」フィルタを重ねたものなので、
// ゾーンボタン上は常に「バトルエリア」として表示する（フィルタの有無は対象欄の
// チェックボックスで別途表現する）
function refZoneOf(c: ConditionPair): string {
  if (c.base === 'cond_same_state') return 'state';
  if (isRefFaceCond(c.base)) return (c.value && REF_FACE_ZONES.has(c.value)) ? c.value : 'evo_source';
  const zone = REF_CODE_TO_ZONE_QUANT[c.base]?.zone || 'hand';
  return (zone === 'state_rest' || zone === 'state_active') ? 'battle_area' : zone;
}
// 現在の行の「値」バリアント（以上/以下/完全一致/裏向き/表向き）
function refQuantOf(c: ConditionPair): RefQuant {
  if (c.base === 'cond_face_down') return 'face_down';
  if (c.base === 'cond_face_up') return 'face_up';
  return REF_CODE_TO_ZONE_QUANT[c.base]?.quant || 'ge';
}
// セキュリティゾーン専用: 枚数(ge/le/eq/gt/lt)と独立した「裏表」トグル
// （手札+枚数+以上/以下と同じ形に、裏向き/表向きだけを追加で絞り込む軸として重ねる）。
// cond_security_faceup_*/cond_security_facedown_* を使っていれば該当する裏表、
// それ以外（cond_security_*、または他ゾーン）は「指定なし」
const REF_SECURITY_FACE_OPTIONS: { code: '' | 'down' | 'up'; label: string }[] = [
  { code: '', label: '指定なし' }, { code: 'down', label: '裏向きのみ' }, { code: 'up', label: '表向きのみ' },
];
function refSecurityFaceOf(base: string): '' | 'down' | 'up' {
  if (base.startsWith('cond_security_facedown_')) return 'down';
  if (base.startsWith('cond_security_faceup_')) return 'up';
  return '';
}
function refSecurityZoneKey(face: '' | 'down' | 'up'): string {
  return face === 'down' ? 'security_facedown' : face === 'up' ? 'security_faceup' : 'security';
}
// 進化元ゾーン専用: 枚数(ge/le/eq/gt/lt)と独立した「数え方」トグル。
// 「Lvが同じカード」= 重なっているカードをLvごとに数え、最も多いLvの枚数で比較する
// （例:「このデジモンにLv.の同じカードが2枚以上重ねられているなら」）
// 「色の種類」= そのゾーンのカードの色の種類の数で比較する（多色カードはそれぞれの色を数える。
// 例:「このデジモンの進化元の色が4色以上なら」）。進化元・手札・トラッシュ・バトルエリアで選べる
type RefCountMode = '' | 'same_lv' | 'colors';
const REF_EVO_COUNT_MODE_OPTIONS: { code: RefCountMode; label: string }[] = [
  { code: '', label: '全部' }, { code: 'same_lv', label: 'Lvが同じカード' }, { code: 'colors', label: '色の種類' },
];
const REF_COLOR_COUNT_ZONES = new Set(['evo_source', 'hand', 'trash', 'battle_area']);
const REF_ZONE_COUNT_MODE_OPTIONS: { code: RefCountMode; label: string }[] = [
  { code: '', label: '全部' }, { code: 'colors', label: '色の種類' },
];
function refEvoCountModeOf(base: string): RefCountMode {
  if (/_colors_(ge|le|eq|gt|lt)$/.test(base)) return 'colors';
  return base.startsWith('cond_has_evo_same_lv') ? 'same_lv' : '';
}
function refCountModeKey(zone: string, mode: RefCountMode): string {
  if (mode === 'colors' && REF_COLOR_COUNT_ZONES.has(zone)) return zone + '_colors';
  if (mode === 'same_lv' && zone === 'evo_source') return 'evo_source_same_lv';
  return zone;
}
// ゾーンを変更する（値バリアントは可能な限り維持。裏向き/表向きは対応ゾーンでのみ維持できる）
function refApplyZone(zone: string, quant: RefQuant, value: string | undefined): { base: string; value?: string } {
  if (zone === 'state') return { base: 'cond_same_state', value: DP_REF_CODES.has(value || '') ? value : 'self' };
  if (quant === 'face_down' || quant === 'face_up') {
    if (REF_FACE_ZONES.has(zone)) return { base: quant === 'face_down' ? 'cond_face_down' : 'cond_face_up', value: zone };
    return { base: REF_ZONE_QUANT_TO_CODE[zone + ':ge'], value: undefined };
  }
  // ゾーンを切り替えたら裏表トグルは「指定なし」にリセットする
  return { base: REF_ZONE_QUANT_TO_CODE[zone + ':' + quant] };
}
// 値バリアントを変更する（裏向き/表向きは現在のゾーンをそのまま value として保持する。
// 以上/以下/完全一致の切替では、入力済みの枚数や「参照」(value:'opp')はそのまま維持する
// ―― 以上/以下ボタンの切替のたびに「参照」選択が数値入力に巻き戻る不具合があったため）。
// securityFace: セキュリティゾーンの裏表トグルの現在値を、切替後も保持するために渡す
function refApplyQuant(zone: string, quant: RefQuant, currentValue?: string, securityFace?: '' | 'down' | 'up', evoCountMode?: RefCountMode): { base: string; value?: string } {
  if (quant === 'face_down' || quant === 'face_up') {
    return { base: quant === 'face_down' ? 'cond_face_down' : 'cond_face_up', value: zone };
  }
  const key = (zone === 'security' && securityFace) ? refSecurityZoneKey(securityFace)
    : refCountModeKey(zone, evoCountMode || '');
  return { base: REF_ZONE_QUANT_TO_CODE[key + ':' + quant], value: currentValue };
}
// 参照〔DP〕〔Lv〕: そのDP/Lvのデジモンがいるか（以上/以下/完全一致）
const REF_VALUE_ZONES = new Set(['dp', 'lv']);
const REF_QUANT_OPTIONS_BY_ZONE: Record<string, { code: RefQuant; label: string }[]> = {
  dp: [{ code: 'ge', label: '以上' }, { code: 'le', label: '以下' }, { code: 'eq', label: '完全一致' }],
  lv: [{ code: 'ge', label: '以上' }, { code: 'le', label: '以下' }, { code: 'eq', label: '完全一致' }],
  evo_source: [
    { code: 'ge', label: '以上' }, { code: 'le', label: '以下' }, { code: 'eq', label: '完全一致' },
    { code: 'gt', label: 'より多い' }, { code: 'lt', label: 'より少ない' },
    { code: 'face_down', label: '裏向き' }, { code: 'face_up', label: '表向き' },
  ],
  // セキュリティは「表向きのセキュリティ」「裏向きのセキュリティ」という独立ゾーンに
  // 枚数集計(ge/le/eq/gt/lt)を持たせたため、ここでは通常のREF_QUANT_OPTIONS_DEFAULT
  // （枚数のみ）に委ねる。個別カード1枚の裏表判定(face_down/face_up)は不要
};
const REF_QUANT_OPTIONS_DEFAULT: { code: RefQuant; label: string }[] = [
  { code: 'ge', label: '以上' }, { code: 'le', label: '以下' }, { code: 'eq', label: '完全一致' },
  { code: 'gt', label: 'より多い' }, { code: 'lt', label: 'より少ない' },
];
// 種別ボタン用（「その他」はトリガー同様、別枠のチェックボックスで扱うため除外）
const CATEGORY_BUTTON_OPTIONS = CATEGORY_OPTIONS.filter((c) => c.value !== 'other')
  .map((c) => ({ code: c.value, label: c.label }));

// カテゴリ選択直後に自動セットされる既定コード（バリアント無しは1つだけ・バリアント有りは先頭）
const CATEGORY_DEFAULT_BASE: Record<string, string> = {
  color: 'cond_color',
  type: 'cond_type',
  feature: 'cond_feature_contains',
  lv: 'cond_lv_ge',
  dp: 'cond_dp_ge',
  cost: 'cond_cost_ge',
  memory: 'cond_memory_ge',
  cost_mod: 'cond_cost_mod',
  name: 'cond_name',
  keyword: 'cond_has_keyword',
  state: 'cond_self_rest',
  zone: 'cond_zone',
  ref: 'cond_hand_ge',
  decrease: 'cond_security_decreased',
  cause: TRIGGER_CAUSE_COND,
  designated: DESIGNATED_NAME_COND,
  evo_source: 'cond_target_evo_source',
  evo_count: 'cond_evo_count_ge',
  stacked: 'cond_target_stack',
};

// バリアント選択が必要なカテゴリのプルダウン候補
const CATEGORY_VARIANTS: Partial<Record<CondCategory, { value: string; label: string }[]>> = {
  color: [
    { value: 'cond_color', label: '含む' },
    { value: 'cond_color_not', label: '以外' },
    // 「〜と同じ色」（cond_color_same。自分/相手のデジモン等・このカード）
    { value: 'cond_color_same', label: '同じ色' },
    // 「1色の〜」: カードの色の数（filter.color_count）
    { value: 'cond_color_count', label: '色の数' },
  ],
  // 「〇〇が減った」: 効果2以降の発動条件に付けて「Aするか、Xが減っているなら代わりにBする」
  // 的な効果を組みたいときに使う汎用条件。原因（バトルで/効果で/指定なし）はc.valueに保存する。
  // ⚠エンジン未対応（on_security_reduced等の減少検知トリガー自体が未実装のため要実装）
  decrease: [
    { value: 'cond_security_decreased', label: 'セキュリティ' },
    { value: 'cond_hand_decreased', label: '手札' },
    { value: 'cond_deck_decreased', label: 'デッキ' },
  ],
  lv: [
    { value: 'cond_lv_ge', label: '以上' },
    { value: 'cond_lv_le', label: '以下' },
    { value: 'cond_lv', label: '完全一致' },
    { value: 'cond_lv_highest', label: '最も高い' },
    { value: 'cond_lv_lowest', label: '最も低い' },
    { value: 'cond_lv_sum_le', label: '合計〜まで' },
  ],
  dp: [
    { value: 'cond_dp_ge', label: '以上' },
    { value: 'cond_dp_le', label: '以下' },
    { value: 'cond_dp', label: '完全一致' },
    { value: 'cond_dp_highest', label: '最も高い' },
    { value: 'cond_dp_lowest', label: '最も低い' },
    // 「DP合計〜まで」: 選ぶ複数対象のDPの合計がN以下（値は数値か「このデジモン」等のDP参照。filter.dp_sum_le）
    { value: 'cond_dp_sum_le', label: '合計〜まで' },
    { value: 'cond_attack_target_highest_dp', label: '最も高い（アタック対象専用）' },
    { value: 'cond_attack_target_lowest_dp', label: '最も低い（アタック対象専用）' },
  ],
  cost: [
    { value: 'cond_cost_ge', label: '以上' },
    { value: 'cond_cost_le', label: '以下' },
    { value: 'cond_cost', label: '完全一致' },
    { value: 'cond_cost_highest', label: '最も高い' },
    { value: 'cond_cost_lowest', label: '最も低い' },
    { value: 'cond_cost_sum_le', label: '合計〜まで' },
  ],
  evo_count: [
    { value: 'cond_evo_count_ge', label: '以上' },
    { value: 'cond_evo_count_le', label: '以下' },
    { value: 'cond_evo_count_eq', label: '完全一致' },
    { value: 'cond_evo_count_gt', label: 'より多い' },
    { value: 'cond_evo_count_lt', label: 'より少ない' },
    { value: 'cond_evo_lowest', label: '最も少ない' },
    { value: 'cond_evo_highest', label: '最も多い' },
  ],
  memory: [
    { value: 'cond_memory_ge', label: '以上' },
    { value: 'cond_memory_le', label: '以下' },
  ],
  feature: [
    { value: 'cond_feature_contains', label: '含む' },
    { value: 'cond_feature', label: '完全一致' },
  ],
  state: [
    { value: 'cond_self_rest', label: 'レスト状態' },
    { value: 'cond_self_active', label: 'アクティブ状態' },
    // 「アタック中なら」（そのデジモンがいまアタックしている。アタック中に進化していても続く）
    { value: 'cond_self_attacking', label: 'アタック中' },
    // 「このデジモンがセキュリティチェックの間」（エンジン未対応）
    { value: 'cond_self_security_checking', label: 'セキュリティチェック中' },
  ],
  name: [
    { value: 'cond_name_contains', label: '含む' },
    { value: 'cond_name', label: '完全一致' },
    { value: 'cond_name_not', label: '完全一致・除外' },
    // 「名称に「〇〇」を含まず」（アルファモン EX13-060）
    { value: 'cond_name_not_contains', label: '含む・除外' },
    { value: 'cond_description_contains', label: '記述' },
  ],
};

// 色〔同じ色〕（cond_color_same）の値: 「このカードと同じ色」= 'self'、「自分のデジモンと同じ色」= 'own_digimon'、
// 種類を複数選ぶとカンマ区切り（'own_digimon,own_tamer'）。種類を選ばない 自分/相手 は 'own' / 'opp'（カードの種類を問わない）。
// 対象の色と、そのカードのどれか1枚の色が1色でも同じなら当てはまる（P-206「エリアの自分のデジモンと同じ色のテイマーカード」）。
// 「育成エリア含む」（「エリアの〜」）は末尾に 'breed' を付ける（'own_digimon,breed'）
const COLOR_SAME_TYPES = [{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }, { code: 'option', label: 'オプション' }];
function ColorSameEditor({ value, onChange, accent }: { value?: string; onChange: (v: string) => void; accent: string }) {
  const all = String(value || '').split(',').map((x) => x.trim()).filter(Boolean);
  const breed = all.includes('breed');
  const parts = all.filter((x) => x !== 'breed');
  const side = parts[0] === 'self' ? 'self' : (parts[0] || '').startsWith('opp') ? 'opp' : parts.length > 0 ? 'own' : '';
  const types = parts.map((x) => x.replace(/^(own|opp)_?/, '')).filter((t) => COLOR_SAME_TYPES.some((o) => o.code === t));
  const build = (sd: string, ts: string[], br: boolean = breed) => {
    const base = sd === 'self' ? 'self' : !sd ? '' : ts.length === 0 ? sd : COLOR_SAME_TYPES.map((o) => o.code).filter((t) => ts.includes(t)).map((t) => sd + '_' + t).join(',');
    return base && br && sd !== 'self' ? base + ',breed' : base;
  };
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <ButtonGroup
        options={[{ code: 'own', label: '自分' }, { code: 'opp', label: '相手' }, { code: 'self', label: 'このカード' }]}
        value={side}
        onChange={(v) => onChange(build(v, side === 'self' ? [] : types))}
        accentColor={accent}
      />
      {(side === 'own' || side === 'opp') && (
        <MultiButtonGroup
          options={COLOR_SAME_TYPES}
          values={types}
          onToggle={(code, on) => onChange(build(side, on ? [...types, code] : types.filter((t) => t !== code)))}
          accentColor={accent}
        />
      )}
      {(side === 'own' || side === 'opp') && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#555' }}>
          <input type="checkbox" checked={breed} onChange={(e) => onChange(build(side, types, e.target.checked))} />
          育成エリア含む（「エリアの〜」）
        </label>
      )}
      <div style={{ fontSize: 10, color: '#666' }}>
        {side === 'self' ? 'このカードと1色でも同じ色' : side ? (breed ? 'エリアの' : '') + (side === 'own' ? '自分' : '相手') + 'の' + (types.length ? types.map((t) => COLOR_SAME_TYPES.find((o) => o.code === t)!.label).join('/') : 'カード') + 'のどれかと1色でも同じ色' : '誰と同じ色か選んでください'}
        <span style={{ color: '#c62828' }}>　⚠ エンジン未対応</span>
      </div>
    </div>
  );
}
// 条件コード → カテゴリ の逆引き（既存レシピ読込時・行の見た目復元用）
// 名称/記述の値を特徴と同じタグ入力（カンマ区切り・OR）にする条件。⚠ カンマ区切りのOR判定はエンジン未対応
const OR_TAG_BASES = new Set(['cond_name', 'cond_name_contains', 'cond_name_not', 'cond_name_not_contains', 'cond_description_contains']);
// options（複数のフラグを持つ配列）のうち、指定したグループのフラグだけを入れ替える
// （以前は options を丸ごと [v] で上書きしており、同じ options に入っている他の設定が消えていた）
const FACE_OPTS = ['face_up', 'face_down'];
function swapOpts(cur: string[] | undefined, group: string[], v: string): string[] {
  return [...(cur || []).filter((o) => !group.includes(o)), ...(v ? [v] : [])];
}
function baseToCategory(base: string): CondCategory {
  if (!base) return '';
  if (base === 'cond_color' || base === 'cond_color_not' || base === 'cond_color_same' || base === 'cond_color_distinct' || base === 'cond_color_count' || base === 'cond_color_count_ge' || base === 'cond_color_count_le') return 'color';
  if (base === 'cond_has_keyword') return 'keyword';
  if (base === 'cond_type') return 'type';
  if (base === 'cond_feature_contains' || base === 'cond_feature') return 'feature';
  if (base === 'cond_lv_ge' || base === 'cond_lv_le' || base === 'cond_lv' || base === 'cond_lv_distinct' || base === 'cond_lv_same'
    || base === 'cond_lv_highest' || base === 'cond_lv_lowest' || base === 'cond_lv_sum_le' || base === 'cond_lv_same_as_prev') return 'lv';
  if (base === 'cond_dp_ge' || base === 'cond_dp_le' || base === 'cond_dp' || base === 'cond_dp_sum_le'
    || base === 'cond_dp_highest' || base === 'cond_dp_lowest'
    || base === 'cond_attack_target_highest_dp' || base === 'cond_attack_target_lowest_dp') return 'dp';
  if (base === 'cond_cost_ge' || base === 'cond_cost_le' || base === 'cond_cost'
    || base === 'cond_cost_highest' || base === 'cond_cost_lowest' || base === 'cond_cost_sum_le') return 'cost';
  if (base === 'cond_memory_ge' || base === 'cond_memory_le') return 'memory';
  if (base === 'cond_cost_mod') return 'cost_mod';
  if (base === 'cond_name' || base === 'cond_name_not' || base === 'cond_name_not_contains' || base === 'cond_name_contains' || base === 'cond_name_distinct' || base === 'cond_name_same_self') return 'name';
  if (base === 'cond_description' || base === 'cond_description_contains' || base === 'cond_description_distinct') return 'name';
  if (base === 'cond_zone') return 'zone';
  if (base === 'cond_self_rest' || base === 'cond_self_active' || base === 'cond_self_attacking' || base === 'cond_self_security_checking') return 'state';
  if (REF_CODE_TO_ZONE_QUANT[base] || isRefFaceCond(base) || base === 'cond_same_state') return 'ref';
  if (base === 'cond_security_decreased' || base === 'cond_hand_decreased' || base === 'cond_deck_decreased') return 'decrease';
  if (base === TRIGGER_CAUSE_COND) return 'cause';
  if (base === DESIGNATED_NAME_COND) return 'designated';
  if (base === 'cond_target_stack') return 'stacked';
  if (base === 'cond_target_evo_source') return 'evo_source';
  if (base === 'cond_evo_lowest' || base === 'cond_evo_highest' || /^cond_evo_count_(ge|le|eq|gt|lt)$/.test(base)) return 'evo_count';
  return 'other';
}

// 「コスト増減」用: value を "符号+数値|N|参照対象" 形式でエンコードして保存する
// （+1 のみ／+1を自分のトラッシュ5枚ごとに、のような「～ごとに」倍率も1行で表現するため）
// ※エンジン未対応のためこの形式はエディタ内でのみ解釈する（保存はできるが動作しない）
function parseCostMod(value: string | undefined): { sign: '+' | '-'; amount: string; perCount: string; perRef: string } {
  const [head, perCount, perRef] = String(value || '').split('|');
  const sign: '+' | '-' = head.trim().startsWith('-') ? '-' : '+';
  const amount = head.replace(/^[+-]/, '').trim();
  return { sign, amount, perCount: perCount || '', perRef: perRef || '' };
}
function formatCostMod(sign: '+' | '-', amount: string, perCount: string, perRef: string): string {
  return `${sign}${amount}|${perCount}|${perRef}`;
}

// 「コスト」カテゴリ専用: 登場/使用/両方でカード種別を絞り込むボタンが書き込む cond_type 行の
// 目印。「タイプ」カテゴリが独自に追加する cond_type とデータ上は同じコードだが、この
// マーカーを付けることで「タイプ」カテゴリ側のボタン点灯/行表示には出さず、コスト行に
// インラインの「登場/使用/両方」ボタンとしてのみ表示する（保存形式・エンジン側はcond_type
// のまま＝recipe.ts変更不要）
const COST_TYPE_SCOPE_SUBJECT = '__cost_type_scope__';

function ConditionsHybridEditor({
  conditions, onChange, dict, title, hint, theme, defaultSubject = '', showSubjectSelector = true,
  sameAsTargetSubject,
  supportsMultiValue = false, attackContextActive = false,
  part = 'full', otherOpen: otherOpenProp, onOtherOpenChange, showCostMod = false,
  showTypeInTargetFilter = false, multiType = false, allowSameLv = false, conditionsOp, onConditionsOpChange, allowDistinctVariants = true,
  targetL2 = '', showLastActionRef = false,
}: ConditionsHybridEditorProps) {
  const colors = theme === 'trigger'
    ? { bg: '#e8f7e8', border: '#93c693', accent: '#1a5a1a', icon: '🔔' }
    : { bg: '#e8f0fe', border: '#93b5e5', accent: '#1a4f8a', icon: '🎯' };
  // DPの「最も高い/最も低い（アタック対象専用）」は、【アタック時】系のブロックでのみ意味を成すため
  // それ以外のときは選択肢から除外する
  const dpVariantOptions = (CATEGORY_VARIANTS.dp || []).filter((v) =>
    attackContextActive || (v.value !== 'cond_attack_target_highest_dp' && v.value !== 'cond_attack_target_lowest_dp')
  );
  // カテゴリごとのバリアント選択肢（以上/以下/完全一致 等）。allowDistinctVariants時のみ、
  // 名前/Lv/記述/色に「異なる」（複数枚選択時の集合レベルの制約）を追加する
  const variantOptionsFor = (catCode: CondCategory): { value: string; label: string }[] | undefined => {
    // 対象の条件（supportsMultiValue）だけ、名前に「このカードと同じ」（このカードと同じ名称の〜）を出す
    const base = catCode === 'dp' ? dpVariantOptions
      : (catCode === 'name' && supportsMultiValue) ? [...(CATEGORY_VARIANTS.name || []), { value: 'cond_name_same_self', label: 'このカードと同じ' }]
      : (catCode === 'lv' && allowSameLv) ? [...(CATEGORY_VARIANTS.lv || []), { value: 'cond_lv_same', label: '同じ（選ぶカード同士）' }]
      // トリガー条件（発火元カードへのフィルタ）だけ「進化前と同じ」（「自分のデジモンが〜を持つ同じLv.のデジモンに進化したとき」。
      // 進化したデジモンのLvと、進化元のいちばん上＝進化前のカードのLvが同じ。cond_lv_same_as_prev。値なし）
      : (catCode === 'lv' && theme === 'trigger') ? [...(CATEGORY_VARIANTS.lv || []), { value: 'cond_lv_same_as_prev', label: '進化前と同じ' }]
      : CATEGORY_VARIANTS[catCode];
    const distinct = allowDistinctVariants ? DISTINCT_VARIANT_BY_CATEGORY[catCode] : undefined;
    if (!base && !distinct) return undefined;
    return distinct ? [...(base || []), distinct] : base;
  };
  // 対象の条件（supportsMultiValue）では「対象」ボタン側にデジモン/カード/テイマー等を
  // 既に選べるため、同じ役割の「タイプ」カテゴリはよく使う条件から除外して重複を避ける。
  // 「コスト増減」は登場/進化/消滅アクション選択時の発動条件でのみ意味を持つため、
  // showCostMod=true のとき以外は非表示にする
  const visibleCategoryOptions = CATEGORY_BUTTON_OPTIONS.filter((c) => {
    if (c.code === 'type' && supportsMultiValue && !showTypeInTargetFilter) return false;
    if (c.code === 'cost_mod' && !showCostMod) return false;
    // 「場所」は対象の条件（対象フィルタ・supportsMultiValue）専用。トリガー条件/発動条件
    // ではエンジンが「どのカードの場所を見るか」を特定できないため意味を持たない
    if (c.code === 'zone' && !supportsMultiValue) return false;
    // 「原因」はトリガーの原因なので、カードを絞り込む条件（対象の条件等）には出さない
    if (c.code === 'cause' && supportsMultiValue) return false;
    // 「キーワード」もカードを絞り込む条件（対象の条件・取得元カードの条件・デッキオープン等のルールの条件）専用。
    // 発動条件の「このデジモンが〜を持つ」は従来どおり「その他」の cond_keyword を使う
    if (c.code === 'keyword' && !supportsMultiValue && showSubjectSelector) return false;
    return true;
  });

  // 「その他」用: 色/タイプ/特徴/Lv/DP/名前として直接選べるコード群を除いた残り
  const CATEGORIZED_CODES = new Set<string>([
    'cond_color', 'cond_color_not', 'cond_type', 'cond_feature_contains', 'cond_feature',
    'cond_lv_ge', 'cond_lv_le', 'cond_lv', 'cond_lv_highest', 'cond_lv_lowest', 'cond_lv_sum_le', 'cond_lv_same', 'cond_lv_same_as_prev',
    'cond_dp_ge', 'cond_dp_le', 'cond_dp', 'cond_dp_sum_le', 'cond_color_count', 'cond_color_count_ge', 'cond_color_count_le', 'cond_has_keyword',
    'cond_dp_highest', 'cond_dp_lowest',
    'cond_attack_target_highest_dp', 'cond_attack_target_lowest_dp',
    'cond_cost_ge', 'cond_cost_le', 'cond_cost', 'cond_cost_mod', 'cond_cost_highest', 'cond_cost_lowest', 'cond_cost_sum_le',
    'cond_memory_ge', 'cond_memory_le',
    'cond_name', 'cond_name_not', 'cond_name_not_contains', 'cond_name_contains', 'cond_description', 'cond_description_contains', 'cond_zone', 'cond_name_same_self',
    'cond_self_rest', 'cond_self_active', 'cond_self_attacking', 'cond_self_security_checking', 'cond_trigger_cause',
    'cond_name_distinct', 'cond_lv_distinct', 'cond_description_distinct', 'cond_color_distinct',
    // トリガーボックス側の専用「アタック対象」ボタンで管理するため、その他の追加候補にも出さない
    'cond_attack_target_player', 'cond_attack_target_digimon',
    // 「参照」カテゴリで扱う手札/トラッシュ/セキュリティ/進化元の枚数条件
    'cond_hand_ge', 'cond_hand_le', 'cond_trash_ge', 'cond_trash_le',
    'cond_security_ge', 'cond_security_le', 'cond_has_evo', 'cond_has_evo_le',
    'cond_has_evo_same_lv', 'cond_has_evo_same_lv_le', 'cond_has_evo_same_lv_eq', 'cond_has_evo_same_lv_gt', 'cond_has_evo_same_lv_lt',
    'cond_evo_colors_ge', 'cond_evo_colors_le', 'cond_evo_colors_eq', 'cond_evo_colors_gt', 'cond_evo_colors_lt', 'cond_hand_colors_ge', 'cond_hand_colors_le', 'cond_hand_colors_eq', 'cond_hand_colors_gt', 'cond_hand_colors_lt', 'cond_trash_colors_ge', 'cond_trash_colors_le', 'cond_trash_colors_eq', 'cond_trash_colors_gt', 'cond_trash_colors_lt', 'cond_battle_area_colors_ge', 'cond_battle_area_colors_le', 'cond_battle_area_colors_eq', 'cond_battle_area_colors_gt', 'cond_battle_area_colors_lt',
    // 「効果で」(cond_effect等)は専用カテゴリボタンを設けず「その他条件」内に留める
    // ため、ここでは除外しない（isByEffectCondでその行だけ専用UIを重ねて表示する）
    // 「指定」カテゴリで扱うプレースホルダー
    'cond_designated_name',
  ]);
  const otherCondOptions = toOpts(dict.conditions.filter((c) => !CATEGORIZED_CODES.has(c.code)));

  const [localOtherOpen, setLocalOtherOpen] = useState(false);
  const otherOpen = otherOpenProp !== undefined ? otherOpenProp : localOtherOpen;
  // 「対象と同じ」チェックボックス: 以前は c.subject===sameAsTargetSubject の値一致で
  // 自動判定していたが、それだと「自分」等を直接選んだだけで（値がたまたま一致するため）
  // 勝手にチェックが付いてしまい紛らわしかった。チェックボックス自身をクリックしたときだけ
  // 明示的にONになる、行インデックス単位の独立したUI状態として管理する
  const [sameAsTargetChecked, setSameAsTargetChecked] = useState<Record<number, boolean>>({});
  const setOtherOpen = onOtherOpenChange || setLocalOtherOpen;


  function updateAt(i: number, patch: Partial<ConditionPair>) {
    const next = conditions.slice();
    next[i] = { ...next[i], ...patch };
    onChange(next);
  }
  function removeAt(i: number) {
    onChange(conditions.filter((_, idx) => idx !== i));
  }
  function addRow(base = '') {
    onChange([...conditions, { base, value: '', subject: defaultSubject || undefined }]);
  }
  // よく使う条件（色/タイプ/特徴/Lv/DP/名前/場所）ボタンのトグル。
  // オフ→オン: そのカテゴリの既定コードで1行追加。オン→オフ: そのカテゴリの行を全て削除
  function toggleCategory(cat: string) {
    if (conditions.some((c) => c.subject !== REF_EXISTS_FILTER_MARKER && c.subject !== DP_REF_FILTER_MARKER && c.subject !== LV_REF_FILTER_MARKER && c.subject !== COST_TYPE_SCOPE_SUBJECT && baseToCategory(c.base) === cat)) {
      onChange(conditions.filter((c) => c.subject === REF_EXISTS_FILTER_MARKER || c.subject === COST_TYPE_SCOPE_SUBJECT || baseToCategory(c.base) !== cat));
    } else {
      addRow(CATEGORY_DEFAULT_BASE[cat] || '');
    }
  }
  // 「コスト」カテゴリ専用: 登場/使用/両方でカード種別を絞り込む（対象の条件=supportsMultiValue時のみ）。
  // 登場=デジモン/テイマー（場に出す）・使用=オプション（使用して手放す）・両方=絞り込みなし
  function getCostTypeScope(): 'summon' | 'use' | 'both' {
    const t = conditions.find((c) => c.base === 'cond_type' && c.subject === COST_TYPE_SCOPE_SUBJECT);
    if (!t) return 'both';
    const vals = String(t.value || '').split(',').map((s) => s.trim());
    if (vals.length === 1 && vals[0] === 'オプション') return 'use';
    if (vals.includes('デジモン')) return 'summon';
    return 'both';
  }
  function setCostTypeScope(mode: 'summon' | 'use' | 'both') {
    const withoutScope = conditions.filter((c) => !(c.base === 'cond_type' && c.subject === COST_TYPE_SCOPE_SUBJECT));
    if (mode === 'both') { onChange(withoutScope); return; }
    const value = mode === 'summon' ? 'デジモン,テイマー' : 'オプション';
    onChange([...withoutScope, { base: 'cond_type', value, subject: COST_TYPE_SCOPE_SUBJECT }]);
  }
  // アタック対象(cond_attack_target_player/digimon)はトリガーボックス側の専用「アタック対象」
  // ボタンで管理するため、その他の条件リストには二重表示しない
  const otherRows = conditions
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => baseToCategory(c.base) === 'other'
      && c.base !== 'cond_attack_target_player' && c.base !== 'cond_attack_target_digimon');

  // buttonsNode/panelsNode に分けているのは、対象の条件（対象ボックスにボタン列・
  // 対象数ボックスに詳細パネル）のように別々の場所へ配置したい呼び出し元がいるため。
  // part='full'（既定）のときは両方まとめて1つの枠に描画する（従来通り）
  const buttonsNode = (
    <>
      <label style={{ fontWeight: 'bold', color: colors.accent }}>
        {colors.icon} {title}
        <span style={{ fontSize: 10, fontWeight: 'normal', color: '#666', marginLeft: 6 }}>{hint}</span>
      </label>
      {onConditionsOpChange && part === 'buttons' ? (
        <div style={{ fontSize: 10, color: '#666', margin: '2px 0 6px' }}>
          複数指定した場合の結合方法（AND/OR）は右側の条件の間で選べます。
        </div>
      ) : onConditionsOpChange ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '2px 0 6px' }}>
          <span style={{ fontSize: 10, color: '#666' }}>複数指定した場合の結合方法:</span>
          <ButtonGroup
            options={[{ code: 'and', label: 'AND（全部満たす）' }, { code: 'or', label: 'OR（いずれか満たす）' }]}
            value={conditionsOp || 'and'}
            onChange={(v) => onConditionsOpChange((v || 'and') as 'and' | 'or')}
            accentColor={colors.accent}
          />
        </div>
      ) : (
        <div style={{ fontSize: 10, color: '#666', margin: '2px 0 6px' }}>
          複数指定した場合はすべて AND（全部を満たしたときだけ発動）。ただし「特徴（完全一致）」と「特徴に〜を含む」の組み合わせは自動で OR になります。
        </div>
      )}

      {/* よく使う条件: ボタンを押すとその場に詳細設定が展開する（よく使うトリガーと同じ操作感） */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {visibleCategoryOptions.map((cat) => {
          const active = conditions.some((c) => c.subject !== REF_EXISTS_FILTER_MARKER && c.subject !== DP_REF_FILTER_MARKER && c.subject !== LV_REF_FILTER_MARKER && c.subject !== COST_TYPE_SCOPE_SUBJECT && baseToCategory(c.base) === cat.code);
          return (
            <button
              key={cat.code}
              type="button"
              onClick={() => toggleCategory(cat.code)}
              style={{
                padding: '3px 9px', borderRadius: 5,
                border: active ? `2px solid ${colors.accent}` : '1px solid #bbb',
                background: active ? colors.accent : '#f5f5f5',
                color: active ? '#fff' : '#333',
                fontWeight: active ? 'bold' : 'normal',
                cursor: 'pointer', fontSize: 11,
              }}
            >
              {cat.label}
            </button>
          );
        })}
      </div>

      <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, marginTop: 8, color: '#666' }}>
        <input
          type="checkbox"
          checked={otherOpen || otherRows.length > 0}
          onChange={(e) => setOtherOpen(e.target.checked)}
        />
        その他の条件
      </label>
    </>
  );

  // part='panels'（対象の条件の右側パネル）では、AND/OR の切替を詳細パネルの「間」に出す
  // （2つ目の条件を選んだときに、1つ目と2つ目の間で AND か OR かを選べるようにする）
  // 条件の間ごとに AND/OR を選べる（各条件の orGroup で表す。同じ番号=AND、番号が変わる所=OR）。
  // パネルは「グループ順→追加順」に並べる。レスト/アクティブのクイック条件は対象外（常にAND）
  const showOpBetweenPanels = part === 'panels' && !!onConditionsOpChange;
  const isQuickGroupBase = (b: string) => b === 'cond_self_rest' || b === 'cond_self_active';
  const groupRowsOf = (code: string) => conditions.map((c, i) => ({ c, i })).filter(({ c }) =>
    c.subject !== REF_EXISTS_FILTER_MARKER && c.subject !== DP_REF_FILTER_MARKER && c.subject !== LV_REF_FILTER_MARKER && c.subject !== COST_TYPE_SCOPE_SUBJECT && !isQuickGroupBase(c.base) && baseToCategory(c.base) === code);
  const maxOrGroup = Math.max(0, ...conditions.map((c) => c.orGroup || 0));
  // 「全ての選択肢に共通（AND）」にした条件（orGroup:-1）。先頭にまとめて並べ、AND/ORの切替は付けない
  const isCommonCat = (code: string) => { const rows = groupRowsOf(code); return rows.length > 0 && rows.every((r) => r.c.orGroup === -1); };
  const catGroupOf = (code: string) => Math.min(...groupRowsOf(code).map((r) => r.c.orGroup ?? maxOrGroup));
  const catFirstIdx = (code: string) => Math.min(...groupRowsOf(code).map((r) => r.i));
  const orderedCategoryOptions = !showOpBetweenPanels ? visibleCategoryOptions : [...visibleCategoryOptions].sort((a, b) => {
    const ra = groupRowsOf(a.code).length > 0, rb = groupRowsOf(b.code).length > 0;
    if (ra !== rb) return ra ? -1 : 1;
    if (!ra) return 0;
    const ca = isCommonCat(a.code), cb = isCommonCat(b.code);
    if (ca !== cb) return ca ? -1 : 1;
    return (catGroupOf(a.code) - catGroupOf(b.code)) || (catFirstIdx(a.code) - catFirstIdx(b.code));
  });
  const groupedCats = orderedCategoryOptions.filter((c) => groupRowsOf(c.code).length > 0 && !isCommonCat(c.code)).map((c) => c.code);
  const activeCatCount = orderedCategoryOptions.filter((c) => groupRowsOf(c.code).length > 0).length;
  const setCatCommon = (code: string, on: boolean) => {
    const next = conditions.slice();
    groupRowsOf(code).forEach((r) => {
      const { orGroup: _og, ...rest } = next[r.i]; void _og;
      // 外したら最後の選択肢に入る（orGroup 未設定＝最後のグループ）
      next[r.i] = on ? { ...rest, orGroup: -1 } : rest;
    });
    onChange(next);
  };
  const gapOps = groupedCats.map((code, k) => (k > 0 && catGroupOf(code) !== catGroupOf(groupedCats[k - 1]) ? 'or' : 'and'));
  const setGapOp = (k: number, op: 'and' | 'or') => {
    const ops = gapOps.slice(); ops[k] = op;
    const next = conditions.slice();
    let g = 0;
    groupedCats.forEach((code, i) => {
      if (i > 0 && ops[i] === 'or') g++;
      groupRowsOf(code).forEach((r) => { next[r.i] = { ...next[r.i], orGroup: g }; });
    });
    // 全部ANDなら番号は付けない（JSONは従来どおりのフラットなAND）。共通（-1）は残す
    onChange(g === 0 ? next.map((c) => { if (c.orGroup === -1) return c; const { orGroup: _og, ...rest } = c; void _og; return rest; }) : next);
  };
  const interleaveOpSep = (nodes: ReactNode[]) => {
    if (!showOpBetweenPanels) return nodes;
    const out: ReactNode[] = [];
    orderedCategoryOptions.forEach((cat, idx) => {
      const n = nodes[idx];
      if (!n) return;
      const k = groupedCats.indexOf(cat.code);
      if (k > 0) out.push(
        <div key={'opsep' + cat.code} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, margin: '4px 0' }}>
          <ButtonGroup
            options={[{ code: 'and', label: 'AND（両方満たす）' }, { code: 'or', label: 'OR（どちらか満たす）' }]}
            value={gapOps[k]}
            onChange={(v) => setGapOp(k, (v || 'and') as 'and' | 'or')}
            accentColor={colors.accent}
          />
        </div>
      );
      out.push(n);
      // 「全ての選択肢に共通（AND）」: 例「（名前グレイモン OR 特徴ME/VB）かつ デジモン」の「デジモン」
      if (activeCatCount >= 2 && groupRowsOf(cat.code).length > 0) {
        const common = isCommonCat(cat.code);
        out.push(
          <label key={'common' + cat.code} style={{ display: 'flex', alignItems: 'center', gap: 4, margin: '2px 0 4px 4px', fontSize: 11, color: '#555', cursor: 'pointer' }}>
            <input type="checkbox" checked={common} onChange={(e) => setCatCommon(cat.code, e.target.checked)} />
            全ての選択肢に共通（AND）
          </label>
        );
      }
    });
    return out;
  };
  const panelsNode = (
    <>
      {/* アクティブなカテゴリごとの詳細設定（値・対象） */}
      {interleaveOpSep(orderedCategoryOptions.map((cat) => {
        const rows = conditions.map((c, i) => ({ c, i })).filter(({ c }) => c.subject !== REF_EXISTS_FILTER_MARKER && c.subject !== DP_REF_FILTER_MARKER && c.subject !== LV_REF_FILTER_MARKER && c.subject !== COST_TYPE_SCOPE_SUBJECT && baseToCategory(c.base) === cat.code);
        if (rows.length === 0) return null;
        // 特徴（含む/完全一致）: 別々の行に分けず、1行に両モードのタグをまとめて表示する
        // （「鳥（含む）」「セイバーズ」のように並べて追加できるようにするため、通常の
        // 行ごとレンダリングとは別の専用UIを使う。データ上はcond_feature_contains/
        // cond_featureの2つのConditionPairのままで、表示だけ統合する）
        if (cat.code === 'feature') {
          const containsRow = rows.find((r) => r.c.base === 'cond_feature_contains');
          const exactRow = rows.find((r) => r.c.base === 'cond_feature');
          const containsTags = containsRow ? (containsRow.c.value || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
          const exactTags = exactRow ? (exactRow.c.value || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
          const combined = [
            ...containsTags.map((v) => ({ v, mode: 'contains' as const })),
            ...exactTags.map((v) => ({ v, mode: 'exact' as const })),
          ];
          const removeTag = (v: string, mode: 'contains' | 'exact') => {
            if (mode === 'contains' && containsRow) {
              const next = containsTags.filter((t) => t !== v);
              if (next.length > 0) updateAt(containsRow.i, { value: next.join(',') });
              else removeAt(containsRow.i);
            } else if (mode === 'exact' && exactRow) {
              const next = exactTags.filter((t) => t !== v);
              if (next.length > 0) updateAt(exactRow.i, { value: next.join(',') });
              else removeAt(exactRow.i);
            }
          };
          const addTag = (v: string, mode: 'contains' | 'exact') => {
            if (!v) return;
            // カテゴリ選択時に作られる値なしの行（もう一方のモード）は、タグが0件で画面に
            // 出ず消せないまま値なし条件としてJSONに残ってしまうため、新しいモードの行へ転用する
            const emptyOther = mode === 'contains'
              ? (exactRow && exactTags.length === 0 ? exactRow : null)
              : (containsRow && containsTags.length === 0 ? containsRow : null);
            if (mode === 'contains') {
              if (containsRow) { if (!containsTags.includes(v)) updateAt(containsRow.i, { value: [...containsTags, v].join(',') }); }
              else if (emptyOther) updateAt(emptyOther.i, { base: 'cond_feature_contains', value: v });
              else onChange([...conditions, { base: 'cond_feature_contains', value: v, subject: (containsRow || exactRow)?.c.subject || defaultSubject || undefined }]);
            } else {
              if (exactRow) { if (!exactTags.includes(v)) updateAt(exactRow.i, { value: [...exactTags, v].join(',') }); }
              else if (emptyOther) updateAt(emptyOther.i, { base: 'cond_feature', value: v });
              else onChange([...conditions, { base: 'cond_feature', value: v, subject: (containsRow || exactRow)?.c.subject || defaultSubject || undefined }]);
            }
          };
          return (
            <div key={cat.code} style={{ marginTop: 6 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start', marginBottom: 6, padding: 6, border: `1px solid ${colors.border}`, borderRadius: 4, background: 'white' }}>
                <div style={{ fontSize: 11, fontWeight: 'bold', color: colors.accent, paddingTop: 6, whiteSpace: 'nowrap' }}>
                  {cat.label}
                </div>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <FeatureTagsCombined combined={combined} onAdd={(v, m) => { if (m !== 'desc') addTag(v, m); }} onRemove={(v, m) => { if (m !== 'desc') removeTag(v, m); }} accentColor={colors.accent} />
                </div>
                {/* 対象（発動条件の「このデジモンが特徴『NSp』を持つなら」等）: 含む/完全一致の行どちらにも同じ対象を付ける */}
                {showSubjectSelector && (() => {
                  const featRows = [containsRow, exactRow].filter(Boolean) as { c: ConditionPair; i: number }[];
                  const curSub = COND_SUBJECT_CODE_TO_L1L2[splitStackSuffix(featRows[0]?.c.subject || '').base] || { l1: '', l2: '' };
                  const setSub = (subject: string | undefined) => onChange(conditions.map((cc, k) => featRows.some((r) => r.i === k) ? { ...cc, subject } : cc));
                  const l2Options = COND_SUBJECT_L2[curSub.l1] || [];
                  return (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>対象</div>
                      <ButtonGroup
                        options={COND_SUBJECT_L1}
                        value={curSub.l1}
                        onChange={(l1) => setSub(l1 ? (COND_SUBJECT_L1L2_TO_CODE[l1 + ':' + (curSub.l1 === l1 && curSub.l2 ? curSub.l2 : 'digimon')] || l1) : undefined)}
                        accentColor={colors.accent}
                      />
                      {l2Options.length > 0 && (
                        <div style={{ marginTop: 4 }}>
                          <ButtonGroup
                            options={l2Options}
                            value={curSub.l2}
                            onChange={(l2) => setSub(COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':' + l2] || curSub.l1)}
                            accentColor={colors.accent}
                          />
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          );
        }
        return (
          <div key={cat.code} style={{ marginTop: 6 }}>
            {rows.map(({ c, i }) => {
              const def = COMMON_CONDS.find((cc) => cc.code === c.base);
              // 「タイプ」カテゴリのみ: 対象(subject)側で既にデジモン/テイマーと確定している場合、
              // このタイプ判定は常に自明(true)になり無意味なため、値ピッカーを出さず注記のみ表示する。
              // 対象=カード(種別問わず)/未設定のときは、オプション等の絞り込みに実用性があるため通常表示する
              const rowSub = COND_SUBJECT_CODE_TO_L1L2[c.subject || ''] || { l1: '', l2: '' };
              const typeRedundant = cat.code === 'type' && (rowSub.l2 === 'digimon' || rowSub.l2 === 'tamer');
              return (
                <div key={i} style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start', marginBottom: 6, padding: 6, border: `1px solid ${colors.border}`, borderRadius: 4, background: 'white' }}>
                  <div style={{ fontSize: 11, fontWeight: 'bold', color: colors.accent, paddingTop: 6, whiteSpace: 'nowrap' }}>
                    {cat.label}
                    {c.base && (
                      isConditionImplemented(c.base)
                        ? <span style={{ color: '#2e7d32', fontSize: 10, marginLeft: 4 }}>✅</span>
                        : <span style={{ color: '#e65100', fontSize: 10, marginLeft: 4 }} title="エンジン未実装">⚠</span>
                    )}
                  </div>
                  {/* 参照: 手札/トラッシュ/セキュリティ/進化元(テイマーの下含む)/バトルエリアの
                      どれを見るか（ゾーン選択）。裏向き/表向き選択中もゾーン表示は消さない
                      （c.value にゾーンを保持しているためそのまま表示を維持できる） */}
                  {cat.code === 'ref' && (
                    <ButtonGroup
                      options={showLastActionRef ? REF_ZONE_OPTIONS : REF_ZONE_OPTIONS.filter((o) => o.code !== 'last_action')}
                      value={refZoneOf(c)}
                      onChange={(zone) => {
                        // DP/Lv は以上/以下/完全一致だけ。数値は枚数とは別物なので空にし、誰のデジモンか未指定なら両方にする
                        if (REF_VALUE_ZONES.has(zone) || REF_VALUE_ZONES.has(refZoneOf(c))) {
                          const q = refQuantOf(c);
                          const quant = q === 'ge' || q === 'le' || q === 'eq' ? q : 'ge';
                          updateAt(i, { base: REF_ZONE_QUANT_TO_CODE[zone + ':' + quant] || REF_ZONE_QUANT_TO_CODE[zone + ':ge'], value: '', ...(REF_VALUE_ZONES.has(zone) && !c.subject ? { subject: 'both' } : {}) });
                          return;
                        }
                        updateAt(i, refApplyZone(zone, refQuantOf(c), c.value));
                      }}
                      accentColor={colors.accent}
                    />
                  )}
                  {/* 参照ゾーン（手札/トラッシュ/セキュリティ/進化元/バトルエリア）が自分/相手
                      どちらのものかを指定する。汎用の「対象」セレクタ（showSubjectSelector、
                      同じc.subjectを書き込む「対象」欄）が表示される発動条件/トリガー条件等の
                      パネルではそちらと二重制御になり競合する（片方の操作でもう片方の選択が
                      巻き戻る）ため出さない。対象の条件（supportsMultiValue）等showSubjectSelector
                      が非表示のパネルでのみ、参照カテゴリの簡易セレクタとして表示する
                      （「状態」「直前の効果」ゾーンは自分/相手の概念が無いため対象外） */}
                  {cat.code === 'ref' && refZoneOf(c) !== 'state' && refZoneOf(c) !== 'last_action' && !showSubjectSelector && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>参照先</div>
                      <ButtonGroup
                        options={[{ code: 'own', label: '自分' }, { code: 'opp', label: '相手' }]}
                        value={c.subject === 'opp' ? 'opp' : 'own'}
                        onChange={(v) => updateAt(i, { subject: v === 'opp' ? 'opp' : undefined })}
                        accentColor={colors.accent}
                      />
                    </div>
                  )}
                  {/* Lv/DP/名前: 「以上/以下/完全一致」等のバリアントボタン（コンテンツ幅のみ使用・空なら詰める） */}
                  {variantOptionsFor(cat.code as CondCategory) && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                      <ButtonGroup
                        options={variantOptionsFor(cat.code as CondCategory)!.map((v) => ({ code: v.value, label: v.label }))}
                        value={/^cond_color_count_(ge|le)$/.test(c.base) ? 'cond_color_count' : c.base}
                        onChange={(v) => { if (v === 'cond_color_count' && /^cond_color_count/.test(c.base)) return; updateAt(i, { base: v }); }}
                        accentColor={colors.accent}
                      />
                      {/* Lv: 「参照」＝数値の代わりに Lv（そのデジモン/このカード）・手札/セキュリティの枚数・直前の効果/コストで処理したカードと比べる */}
                      {cat.code === 'lv' && ['cond_lv', 'cond_lv_le', 'cond_lv_ge'].includes(c.base) && (
                        <MultiButtonGroup
                          options={[{ code: 'ref', label: '参照' }]}
                          values={LV_REF_MARKERS[c.value || ''] ? ['ref'] : []}
                          onToggle={(_, on) => updateAt(i, { value: on ? 'trigger_source_lv' : '' })}
                          accentColor={colors.accent}
                        />
                      )}
                    </div>
                  )}
                  {/* コストのみ: 登場コスト（デジモン/テイマー）・使用コスト（オプション）。両方押す＝両方（指定なし）。
                      ConditionPair.costKind（filter では cost_kind、条件の文字列では cond_play_cost_le 等） */}
                  {/* コスト以上/以下/完全一致: 比べる値を数値の代わりに「このカードの進化元の枚数」にできる
                      （「登場コストがこのデジモンの進化元枚数以下」）。値は COST_REF_MARKERS のマーカー文字列 */}
                  {cat.code === 'cost' && ['cond_cost', 'cond_cost_le', 'cond_cost_ge'].includes(c.base) && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>比べる値</div>
                      <ButtonGroup
                        options={[{ code: '', label: '数値' }, ...Object.entries(COST_REF_MARKERS).map(([code, label]) => ({ code, label }))]}
                        value={COST_REF_MARKERS[c.value || ''] ? (c.value as string) : ''}
                        onChange={(v) => updateAt(i, { value: v || '' })}
                        accentColor={colors.accent}
                      />
                      {COST_REF_MARKERS[c.value || ''] && <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>（右の「値」欄は使いません）</div>}
                    </div>
                  )}
                  {/* Lv「参照」: 参照先（Lv/手札/セキュリティ/直前の効果/コストで処理）→ 自分/相手 等。値は LV_REF_MARKERS のマーカー文字列 */}
                  {cat.code === 'lv' && ['cond_lv', 'cond_lv_le', 'cond_lv_ge'].includes(c.base) && LV_REF_MARKERS[c.value || ''] && (() => {
                    const LV_REF_TREE: { code: string; label: string; subs?: { code: string; label: string; marker: string }[]; marker?: string }[] = [
                      { code: 'lv', label: 'Lv', subs: [{ code: 'trigger', label: 'そのデジモン', marker: 'trigger_source_lv' }, { code: 'self', label: 'このカード', marker: 'self_lv' }] },
                      { code: 'hand', label: '手札', subs: [{ code: 'own', label: '自分', marker: 'own_hand_count' }, { code: 'opp', label: '相手', marker: 'opp_hand_count' }] },
                      { code: 'security', label: 'セキュリティ', subs: [{ code: 'own', label: '自分', marker: 'own_security_count' }, { code: 'opp', label: '相手', marker: 'opp_security_count' }] },
                      { code: 'last_action', label: '直前の効果', marker: 'last_action_lv' },
                      { code: 'cost_card', label: 'コストで処理', marker: 'cost_card_lv' },
                      // 自分/相手のデジモン（どれか1体のLv。「選ぶ」は own_pick_lv / opp_pick_lv）
                      { code: 'digimon', label: 'デジモン', subs: [{ code: 'own', label: '自分', marker: 'own_lv' }, { code: 'opp', label: '相手', marker: 'opp_lv' }] },
                    ];
                    const lvPick = /_pick_lv$/.test(c.value || '');
                    const lvBaseVal = (c.value || '').replace(/_pick_lv$/, '_lv');
                    const lvIsDigi = lvBaseVal === 'own_lv' || lvBaseVal === 'opp_lv';
                    const curGroup = LV_REF_TREE.find((g) => g.marker === lvBaseVal || (g.subs || []).some((x) => x.marker === lvBaseVal));
                    return (
                      <div>
                        <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>参照先</div>
                        <ButtonGroup
                          options={LV_REF_TREE.map((g) => ({ code: g.code, label: g.label }))}
                          value={curGroup?.code || ''}
                          onChange={(v) => { const g = LV_REF_TREE.find((x) => x.code === v); if (g) updateAt(i, { value: g.marker || g.subs![0].marker }); }}
                          accentColor={colors.accent}
                        />
                        {curGroup?.subs && (
                          <div style={{ marginTop: 4, marginLeft: 12 }}>
                            <ButtonGroup
                              options={curGroup.subs.map((x) => ({ code: x.marker, label: x.label }))}
                              value={lvBaseVal}
                              onChange={(v) => updateAt(i, { value: lvIsDigi && lvPick && /^(own|opp)_lv$/.test(v) ? v.replace(/_lv$/, '_pick_lv') : v })}
                              accentColor={colors.accent}
                            />
                          </div>
                        )}
                        {lvIsDigi && (
                          <div style={{ marginTop: 4, marginLeft: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666' }}>
                              <input type="checkbox" checked={lvPick} onChange={(e) => updateAt(i, { value: e.target.checked ? lvBaseVal.replace(/_lv$/, '_pick_lv') : lvBaseVal })} />
                              1体をプレイヤーが選ぶ（「〜のデジモン1体のLv.」。未チェックならどれか1体と比べる）
                            </label>
                            <RefExistsAttributeFilterPanel
                              conditions={conditions}
                              onChange={onChange}
                              marker={LV_REF_FILTER_MARKER}
                              title="属性で絞り込む（比べるデジモン専用。例: 「シードラモン」の記述がある）"
                              warnConflict={false}
                              withNameDesc
                            />
                            <div style={{ fontSize: 10, color: '#c62828' }}>⚠ エンジン未対応</div>
                          </div>
                        )}
                        <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>（右の「値」欄は使いません）</div>
                      </div>
                    );
                  })()}
                  {cat.code === 'cost' && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>コストの種類</div>
                      <MultiButtonGroup
                        options={[{ code: 'play', label: '登場' }, { code: 'use', label: '使用' }]}
                        values={c.costKind ? [c.costKind] : ['play', 'use']}
                        onToggle={(code, on) => {
                          const set = new Set<string>(c.costKind ? [c.costKind] : ['play', 'use']);
                          if (on) set.add(code); else set.delete(code);
                          const next = set.size === 1 ? ([...set][0] as 'play' | 'use') : undefined;
                          updateAt(i, { costKind: next });
                        }}
                        accentColor={colors.accent}
                      />
                    </div>
                  )}
                  <div>
                    <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>値</div>
                    {c.base === 'cond_has_keyword' ? (() => {
                      /* キーワード（複数入れると OR＝どれか1つを持つ）。値はキーワードコードのカンマ区切り */
                      const kws = String(c.value || '').split(',').map((x) => x.trim()).filter(Boolean);
                      const kwLabel = (code: string) => dict.keywords.find((k) => k.code === code)?.label || code;
                      return (
                        <div style={{ minWidth: 220 }}>
                          <MultiTextTags values={kws} onChange={(next) => updateAt(i, { value: next.join(',') })} accentColor={colors.accent} valueLabel={kwLabel} placeholder="下から選ぶ" />
                          <SearchSelect
                            value=""
                            onChange={(v) => { if (v && !kws.includes(v)) updateAt(i, { value: [...kws, v].join(',') }); }}
                            options={dict.keywords.map((k) => ({ value: k.code, label: `${k.label}（${k.code}）` }))}
                            placeholder="--キーワードを追加--"
                          />
                          <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>複数入れると OR（どれか1つを持っていれば OK）</div>
                        </div>
                      );
                    })() : /^cond_color_count(_ge|_le)?$/.test(c.base) ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        {/* 「2色以上の〜」: 完全一致/以上/以下 */}
                        <ButtonGroup
                          options={[{ code: 'cond_color_count', label: '完全一致' }, { code: 'cond_color_count_ge', label: '以上' }, { code: 'cond_color_count_le', label: '以下' }]}
                          value={c.base}
                          onChange={(v) => { if (v) updateAt(i, { base: v }); }}
                          accentColor={colors.accent}
                        />
                        <input
                          type="number"
                          min={1}
                          value={c.value || ''}
                          onChange={(e) => updateAt(i, { value: e.target.value })}
                          style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 60, boxSizing: 'border-box' }}
                        />
                        <span style={{ fontSize: 11, color: '#555' }}>色のカード（例: 1 = 1色、以上で 2 = 2色以上）</span>
                      </div>
                    ) : cat.code === 'ref' && refZoneOf(c) === 'state' ? (
                      /* 状態: 対数（枚数/体数）ではなく「参照対象と表示形式(レスト/アクティブ)が
                         一致するか」を見る。DP参照(cond_dp_le/ge:self等)と同じ考え方で、
                         参照対象(このデジモン/自分/相手/他)を選ぶだけで済むため以上/以下等の
                         quantボタンや数値入力は不要 */
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <ButtonGroup
                          options={DP_REF_SUBJECTS}
                          value={DP_REF_CODES.has(c.value || '') ? (c.value || '') : 'self'}
                          onChange={(v) => updateAt(i, { value: v })}
                          accentColor={colors.accent}
                        />
                        <div style={{ fontSize: 10, color: '#c62828' }}>⚠ 表示形式（レスト/アクティブ）を動的に参照する条件はエンジン未実装です（保存はできますが動作しません）</div>
                      </div>
                    ) : cat.code === 'ref' ? (
                      /* 参照: 以上/以下/完全一致ボタン + 枚数入力。進化元/セキュリティのみ
                         裏向き/表向きも選べ、その場合は値不要のため枚数欄を隠す */
                      (() => {
                        const refZone = refZoneOf(c);
                        const refQuant = refQuantOf(c);
                        const refQuantOptions = REF_QUANT_OPTIONS_BY_ZONE[refZone] || REF_QUANT_OPTIONS_DEFAULT;
                        const refNoValue = REF_QUANT_NO_VALUE.has(refQuant);
                        const refSecurityFace = refSecurityFaceOf(c.base);
                        const refEvoCountMode = refEvoCountModeOf(c.base);
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <ButtonGroup
                              options={refQuantOptions}
                              value={refQuant}
                              onChange={(quant) => updateAt(i, refApplyQuant(
                                refZone,
                                quant as RefQuant,
                                (refQuant === 'face_down' || refQuant === 'face_up') ? undefined : c.value,
                                refSecurityFace,
                                refEvoCountMode,
                              ))}
                              accentColor={colors.accent}
                            />
                            {refNoValue ? (
                              <span style={{ fontSize: 10, color: '#666' }}>（値なし・カードの裏表で判定）</span>
                            ) : isRefCompareValue(c.value) ? (
                              /* 「参照」: 数値の代わりに、別の場所の枚数と比べる */
                              (() => {
                                const cmp = c.value || 'opp';
                                const unit = REF_ZONE_UNIT_COUNT.has(refZone) ? '体数' : '枚数';
                                const zoneLabel = REF_ZONE_LABEL_BY_CODE[refZone] || 'このゾーン';
                                const ownSub = cmp.startsWith('own_') ? cmp : '';
                                return (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                                      <span style={{ fontSize: 10, color: '#555' }}>比べる先:</span>
                                      <ButtonGroup
                                        options={[
                                          { code: 'opp', label: '相手のこのゾーン' },
                                          { code: 'self_card', label: 'このカード' },
                                          { code: 'own', label: '自分' },
                                        ]}
                                        value={ownSub ? 'own' : cmp}
                                        onChange={(v) => updateAt(i, { value: v === 'own' ? (ownSub || 'own_digimon') : v })}
                                        accentColor={colors.accent}
                                      />
                                      <button
                                        type="button"
                                        onClick={() => updateAt(i, { value: '' })}
                                        style={{ padding: '2px 8px', border: '1px solid #bbb', background: '#f5f5f5', color: '#333', borderRadius: 4, cursor: 'pointer', fontSize: 10 }}
                                      >
                                        数値入力に戻す
                                      </button>
                                    </div>
                                    {ownSub && (
                                      <div style={{ marginLeft: 52 }}>
                                        <ButtonGroup
                                          options={[
                                            { code: 'own_digimon', label: 'デジモン' },
                                            { code: 'own_tamer', label: 'テイマー' },
                                            { code: 'own_card', label: 'カード' },
                                          ]}
                                          value={ownSub}
                                          onChange={(v) => updateAt(i, { value: v })}
                                          accentColor={colors.accent}
                                        />
                                      </div>
                                    )}
                                    <span style={{ fontSize: 11, color: colors.accent }}>
                                      {cmp === 'opp' ? '相手のこのゾーンの' + unit
                                        : cmp === 'self_card' ? 'このカードの' + zoneLabel + 'の' + unit
                                        : '自分の' + (REF_OWN_LABEL[cmp] || '') + 'の' + zoneLabel + 'の' + unit}
                                      {cmp !== 'opp' && <span style={{ fontSize: 10, color: '#c62828', marginLeft: 6 }}>⚠ エンジン未実装</span>}
                                    </span>
                                  </div>
                                );
                              })()
                            ) : (
                              <>
                                <input
                                  type="number"
                                  min={0}
                                  value={c.value || ''}
                                  onChange={(e) => updateAt(i, { value: e.target.value })}
                                  placeholder={refZone === 'dp' ? 'DP' : refZone === 'lv' ? 'Lv' : refEvoCountMode === 'colors' ? '色数' : REF_ZONE_UNIT_COUNT.has(refZone) ? '体数' : '枚数'}
                                  style={{ width: refZone === 'dp' ? 80 : 70, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                                />
                                {REF_VALUE_ZONES.has(refZone) ? (
                                  <span style={{ fontSize: 10, color: '#555' }}>のデジモンがいる</span>
                                ) : (<>
                                <span style={{ fontSize: 10, color: '#555' }}>{refEvoCountMode === 'colors' ? '色' : REF_ZONE_UNIT_COUNT.has(refZone) ? '体' : '枚'}</span>
                                <button
                                  type="button"
                                  onClick={() => updateAt(i, { value: 'opp' })}
                                  style={{ padding: '4px 8px', border: '1px solid #bbb', background: '#f5f5f5', color: '#333', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                                  title="数値の代わりに、相手のこのゾーン／このカード／自分のデジモン等の枚数と比べる"
                                >
                                  参照
                                </button>
                                </>)}
                              </>
                            )}
                          </div>
                          {/* セキュリティのみ: 枚数条件に重ねて「裏向きのみ/表向きのみ」に絞り込める
                              （例:「裏向きのセキュリティが2枚以上」）。⚠エンジン未実装
                              （セキュリティカード個々の裏表状態自体をエンジンが未保持） */}
                          {REF_COLOR_COUNT_ZONES.has(refZone) && !refNoValue && (
                            <div>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🔢 数え方</div>
                              <ButtonGroup
                                options={refZone === 'evo_source' ? REF_EVO_COUNT_MODE_OPTIONS : REF_ZONE_COUNT_MODE_OPTIONS}
                                value={refEvoCountMode}
                                onChange={(mode) => updateAt(i, {
                                  base: REF_ZONE_QUANT_TO_CODE[refCountModeKey(refZone, mode as RefCountMode) + ':' + refQuant],
                                })}
                                accentColor={colors.accent}
                              />
                              {refEvoCountMode === 'colors' && (
                                <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>カードの色の種類の数で判定します（多色カードはそれぞれの色を数える。値は「色数」）<span style={{ color: '#c62828', marginLeft: 4 }}>⚠ エンジン未実装</span></div>
                              )}
                              {refEvoCountMode === 'same_lv' && (
                                <div style={{ fontSize: 10, color: '#666', marginTop: 2 }}>重なっているカードをLvごとに数え、一番多いLvの枚数で判定します（Lvの無いカードは数えません）</div>
                              )}
                            </div>
                          )}
                          {refZone === 'security' && (
                            <div>
                              <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>🂠 裏表</div>
                              <ButtonGroup
                                options={REF_SECURITY_FACE_OPTIONS}
                                value={refSecurityFace}
                                onChange={(face) => updateAt(i, {
                                  base: REF_ZONE_QUANT_TO_CODE[refSecurityZoneKey(face as '' | 'down' | 'up') + ':' + refQuant],
                                })}
                                accentColor={colors.accent}
                              />
                            </div>
                          )}
                          </div>
                        );
                      })()
                    ) : cat.code === 'cost_mod' ? (
                      /* コスト増減: 「登場コストX以下」等のしきい値そのものを+/-する。
                         ⚠エンジン未対応（コスト条件のしきい値に per_count 相当の倍率を
                         掛ける処理が無い）。エディタで保存はできるが動作しないプレースホルダー */
                      (() => {
                        const cm = parseCostMod(c.value);
                        const setCm = (patch: Partial<typeof cm>) => {
                          const next = { ...cm, ...patch };
                          updateAt(i, { value: formatCostMod(next.sign, next.amount, next.perCount, next.perRef) });
                        };
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <ButtonGroup
                                options={[{ code: '+', label: '+' }, { code: '-', label: '-' }]}
                                value={cm.sign}
                                onChange={(v) => setCm({ sign: v as '+' | '-' })}
                                accentColor={colors.accent}
                              />
                              <input
                                type="number"
                                value={cm.amount}
                                onChange={(e) => setCm({ amount: e.target.value })}
                                placeholder="コスト"
                                style={{ width: 80, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                              />
                            </div>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 10, color: '#555' }}>（任意）</span>
                              <input
                                type="number"
                                min={1}
                                value={cm.perCount}
                                onChange={(e) => setCm({ perCount: e.target.value })}
                                placeholder="枚数"
                                style={{ width: 60, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                              />
                              <span style={{ fontSize: 10, color: '#555' }}>枚ごとに</span>
                              <div style={{ minWidth: 160 }}>
                                <SearchSelect
                                  value={cm.perRef}
                                  onChange={(v) => setCm({ perRef: v })}
                                  options={toOpts(REF_SUBJECTS)}
                                  placeholder="--対象--"
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })()
                    ) : c.base === TRIGGER_CAUSE_COND ? (
                      /* 原因: トリガーが起きた原因（トリガーの「☑ 原因選択」と同じボタン）。
                         例:「効果で登場していたなら」= 原因〔効果で〕。原因の対象は誰の効果/バトルか */
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>原因（このトリガーが起きた原因）</div>
                          <CauseToggle value={c.value || ''} onChange={(v) => { if (v) updateAt(i, { value: v }); }} accentColor={colors.accent} />
                        </div>
                        <div>
                          <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>原因の対象（誰の効果／バトルで）</div>
                          <ButtonGroup
                            options={[{ code: '', label: '指定なし' }, { code: 'self', label: 'このカード' }, { code: 'own', label: '自分' }, { code: 'opp', label: '相手' }]}
                            value={c.subject || ''}
                            onChange={(v) => updateAt(i, { subject: v || undefined })}
                            accentColor={colors.accent}
                          />
                        </div>
                        {!c.value && <div style={{ fontSize: 10, color: '#c62828' }}>原因を選んでください</div>}
                      </div>
                    ) : (c.base === 'cond_security_decreased' || c.base === 'cond_hand_decreased' || c.base === 'cond_deck_decreased') ? (
                      /* 「〇〇が減った」の原因（バトルで/効果で/指定なし）。指定なし=原因を問わない。
                         ⚠エンジン未対応（減少検知トリガー自体が未実装のため要実装） */
                      <div>
                        <ButtonGroup
                          options={[{ code: '', label: '指定なし' }, { code: 'battle', label: 'バトルで' }, { code: 'effect', label: '効果で' }]}
                          value={c.value || ''}
                          onChange={(v) => updateAt(i, { value: v })}
                          accentColor={colors.accent}
                        />
                        <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>⚠ エンジン未対応（保存はできますが動作しません）</div>
                      </div>
                    ) : typeRedundant ? (
                      <div style={{ fontSize: 11, color: '#888', padding: '4px 6px' }}>
                        （対象で種別を指定済みのため不要）
                      </div>
                    ) : c.base === 'cond_color_same' ? (
                      <ColorSameEditor value={c.value} onChange={(v) => updateAt(i, { value: v })} accent={colors.accent} />
                    ) : c.base === 'cond_same_as_picked'
                      || ((supportsMultiValue || multiType) && c.base === 'cond_type')
                      || c.base === 'cond_color'
                      || c.base === 'cond_color_not'
                      || c.base === 'cond_feature_contains'
                      || c.base === 'cond_feature' ? (
                      /* 「選んだデジモンと同じ」「タイプ(複数可・ターゲットフィルタ限定)」
                         「色(複数可・全箇所共通)」「特徴を含む/特徴が完全一致(複数可・全箇所共通)」:
                         複数選択（カンマ区切りで保存）。
                         カードは同時に複数タイプを持てないため、複数選択=常にOR判定でよい
                         （「紫のデジモンかオプション」はタイプで デジモン,オプション を両方トグルするだけで表現可能）
                         ※ cond_type の複数値は step.filter (type_in配列) でのみ解釈される。
                           トリガー条件/発動条件側は単一値exact-match想定なのでそちらでは使わないこと。
                         ※ cond_feature_contains の複数値（カンマ区切り）は、対象の絞り込み文脈では
                           step.filter (feature_includes配列) として、トリガー条件/発動条件/コスト対象の
                           絞り込み文脈(checkConditions)ではカンマ区切りのOR判定として、どちらも
                           「いずれか1つを含む」の意味で解釈される（全箇所対応済み）
                         ※ cond_feature の複数値（カンマ区切り）は、対象の絞り込み文脈(step.filter.feature
                           配列)でのみ「いずれか1つに完全一致」のOR判定になる。トリガー条件/発動条件側
                           (checkConditions)は単一値の部分一致想定のため、そちらでは複数指定は使わないこと
                         ※ cond_color の複数値（2色以上選択）は現状どの箇所でもエンジン未対応
                           （多色カードは1枚で複数の色を持てるため、type_inと単純に同じ扱いにはできない） */
                      (c.base === 'cond_feature_contains' || c.base === 'cond_feature') ? (() => {
                        const feats = (c.value || '').split(',').map((s) => s.trim()).filter(Boolean);
                        const setFeats = (next: string[]) => updateAt(i, { value: next.join(',') });
                        return (
                          <MultiTextTags
                            values={feats}
                            onChange={setFeats}
                            placeholder="例: サイボーグ型"
                            accentColor={colors.accent}
                            valueLabel={c.base === 'cond_feature_contains' ? (v) => `${v}（含む）` : undefined}
                          />
                        );
                      })() : (() => {
                        const optList = c.base === 'cond_type' ? RULE_TYPE_OPTS.filter((o) => o.value).map((o) => ({ code: o.value, label: o.label }))
                          : (c.base === 'cond_color' || c.base === 'cond_color_not') ? RULE_COLOR_OPTS.filter((o) => o.value).map((o) => ({ code: o.value, label: o.label }))
                          : SAME_AS_PICKED_FIELDS;
                        const sel = (c.value || '').split(',').map((s) => s.trim()).filter(Boolean);
                        // タイプ: 「全カード」＋☑デジタマ以外 = デジモン/テイマー/オプション（type_in）で保存する。
                        // 3つを選んだ状態も同じ意味なので「全カード＋☑デジタマ以外」と表示する
                        const isType = c.base === 'cond_type';
                        const nonEgg = isType && NON_DIGITAMA_TYPES.every((t) => sel.includes(t)) && sel.length === NON_DIGITAMA_TYPES.length;
                        const shownSel = nonEgg ? ['カード'] : sel;
                        const toggleAttr = (code: string, on: boolean) => {
                          if (isType) {
                            // 「全カード」は他のタイプと同時に選ぶ意味が無いので、どちらかを選んだらもう一方を外す
                            if (code === 'カード') { updateAt(i, { value: on ? 'カード' : '' }); return; }
                            const base = nonEgg ? [] : sel.filter((s) => s !== 'カード');
                            const next = on ? Array.from(new Set([...base, code])) : base.filter((s) => s !== code);
                            updateAt(i, { value: next.join(',') });
                            return;
                          }
                          const next = on
                            ? Array.from(new Set([...sel, code]))
                            : sel.filter((s) => s !== code);
                          updateAt(i, { value: next.join(',') });
                        };
                        return (
                          <>
                            <MultiButtonGroup options={optList} values={shownSel} onToggle={toggleAttr} accentColor={colors.accent} />
                            {isType && (
                              <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#555', marginTop: 4 }}>
                                <input
                                  type="checkbox"
                                  checked={nonEgg}
                                  onChange={(e) => updateAt(i, { value: e.target.checked ? NON_DIGITAMA_TYPES.join(',') : 'カード' })}
                                />
                                デジタマ以外（全カードからデジタマカードを除く）
                              </label>
                            )}
                            {c.base === 'cond_color' && sel.length > 1 && (
                              <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>
                                ⚠ 2色以上の選択はエンジン未対応です（保存はできますが動作しません）
                              </div>
                            )}
                          </>
                        );
                      })()
                    ) : /^cond_evo_count_(ge|le|eq|gt|lt)$/.test(c.base) ? (
                      /* 進化元の枚数 以上/以下/完全一致: 比べる値は数値か、このデジモン／相手のデジモン／自分のデジモンの進化元の枚数
                         （「このデジモンの進化元枚数以下の相手のデジモン」= 以下 ＋ このデジモン。値 self_card / opp / own_digimon） */
                      (() => {
                        const v = c.value || '';
                        const mode = v === 'self_card' || v === 'opp' || v === 'own_digimon' || v === 'attacker' ? v : '';
                        return (
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <ButtonGroup
                              options={[
                                { code: '', label: '数値' },
                                { code: 'self_card', label: 'このデジモン' },
                                { code: 'opp', label: '相手' },
                                { code: 'own_digimon', label: '自分' },
                                // アタックの「アタック先の条件」で、アタックするデジモンと比べる（ED01-10）
                                { code: 'attacker', label: 'アタックするデジモン' },
                              ]}
                              value={mode}
                              onChange={(m) => updateAt(i, { value: m || '' })}
                              accentColor={colors.accent}
                            />
                            {mode === '' ? (
                              <>
                                <input
                                  type="number"
                                  min={0}
                                  value={v}
                                  onChange={(e) => updateAt(i, { value: e.target.value })}
                                  placeholder="枚数"
                                  style={{ width: 70, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                                />
                                <span style={{ fontSize: 10, color: '#555' }}>枚</span>
                              </>
                            ) : (
                              <span style={{ fontSize: 11, color: colors.accent }}>
                                {mode === 'self_card' ? 'このデジモンの進化元の枚数' : mode === 'opp' ? '相手のデジモン（どれか1体）の進化元の枚数' : mode === 'attacker' ? 'アタックするデジモンの進化元の枚数（アタック先の条件用）' : '自分のデジモン（どれか1体）の進化元の枚数'}
                              </span>
                            )}
                          </div>
                        );
                      })()
                    ) : (c.base === 'cond_dp_le' || c.base === 'cond_dp_ge' || c.base === 'cond_dp_sum_le') ? (
                      DP_REF_CODES.has(c.value || '') ? (() => {
                        const dpRefBase = dpRefBaseOf(c.value || '');
                        const dpRefPick = dpRefIsPick(c.value || '');
                        // 「このデジモン」「他」は元々1体に定まっているため、属性で絞り込む/
                        // 任意で選ぶは「自分」「相手」（複数該当し得る）のときのみ意味を持つ
                        const dpRefCanFilter = dpRefBase === 'own' || dpRefBase === 'opp';
                        return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <ButtonGroup
                            options={DP_REF_SUBJECTS}
                            value={dpRefBase}
                            onChange={(v) => updateAt(i, { value: v + (dpRefPick && (v === 'own' || v === 'opp') ? '_pick' : '') })}
                            accentColor={colors.accent}
                          />
                          {dpRefCanFilter && (
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#666' }}>
                              <input
                                type="checkbox"
                                checked={dpRefPick}
                                onChange={(e) => updateAt(i, { value: dpRefBase + (e.target.checked ? '_pick' : '') })}
                              />
                              任意でプレイヤーが選ぶ（複数該当する場合。未チェックなら自動選択）
                            </label>
                          )}
                          {dpRefCanFilter && (
                            <RefExistsAttributeFilterPanel
                              conditions={conditions}
                              onChange={onChange}
                              marker={DP_REF_FILTER_MARKER}
                              title="属性で絞り込む（この参照先専用。例: 特徴「TS」を持つデジモンに限定）"
                              warnConflict={false}
                            />
                          )}
                          {dpRefCanFilter && (
                            <div style={{ fontSize: 10, color: '#8a6d00' }}>
                              💡「対象の条件」欄で使うと、絞り込み内容は対象自身の条件とは別に
                              保存されます（「発動条件」欄では保存時に無視されます）
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => updateAt(i, { value: '' })}
                            style={{ alignSelf: 'flex-start', padding: '2px 8px', border: '1px solid #bbb', background: '#f5f5f5', color: '#333', borderRadius: 4, cursor: 'pointer', fontSize: 10 }}
                          >
                            数値入力に戻す
                          </button>
                        </div>
                        );
                      })() : (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            type="number"
                            value={c.value || ''}
                            onChange={(e) => updateAt(i, { value: e.target.value })}
                            style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 100, boxSizing: 'border-box' }}
                          />
                          <button
                            type="button"
                            onClick={() => updateAt(i, { value: 'self' })}
                            style={{ padding: '4px 8px', border: '1px solid #bbb', background: '#f5f5f5', color: '#333', borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
                          >
                            参照
                          </button>
                        </div>
                      )
                    ) : def && def.input === 'select' ? (
                      <ButtonGroup
                        options={(def.options || []).filter((o) => o.value).map((o) => ({ code: o.value, label: o.label }))}
                        value={c.value || ''}
                        onChange={(v) => updateAt(i, { value: v })}
                        accentColor={colors.accent}
                      />
                    ) : def && def.input === 'number' ? (
                      <input
                        type="number"
                        value={c.value || ''}
                        onChange={(e) => updateAt(i, { value: e.target.value })}
                        style={{ padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, width: 100, boxSizing: 'border-box' }}
                      />
                    ) : OR_TAG_BASES.has(c.base) ? (
                      // 名称/記述: 特徴と同じく複数入れられる（カンマ区切りで保存。完全一致・除外以外は OR＝どれか1つ）
                      <div style={{ minWidth: 220 }}>
                        <MultiTextTags
                          values={String(c.value || '').split(',').map((x) => x.trim()).filter(Boolean)}
                          onChange={(next) => updateAt(i, { value: next.join(',') })}
                          placeholder={c.base === 'cond_description_contains' ? '例: ガンマモン' : '例: アグモン'}
                          accentColor={colors.accent}
                        />
                        <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>
                          {(c.base === 'cond_name_not' || c.base === 'cond_name_not_contains') ? '複数入れると、どれにも当てはまらないもの' : '複数入れると OR（どれか1つに当てはまれば OK）'}
                        </div>
                      </div>
                    ) : (
                      <input
                        type="text"
                        value={c.value || ''}
                        onChange={(e) => updateAt(i, { value: e.target.value })}
                        placeholder={NO_VALUE_CONDS.has(c.base) ? '（値不要）' : '（必要なら）'}
                        disabled={NO_VALUE_CONDS.has(c.base)}
                        style={{ width: 160, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                      />
                    )}
                    {c.base === 'cond_lv_same' && (
                      <div style={{ fontSize: 10, color: '#c62828', marginTop: 2 }}>選ぶカードを全て同じLvにする（Lvの同じカード2枚 等。エンジンは進化元の破棄で対応）</div>
                    )}
                  </div>
                  {showSubjectSelector && cat.code !== 'memory' && cat.code !== 'cause' && (
                    <div>
                      <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>対象</div>
                      {/* バトルエリアのときだけ、体数を数える対象を「レスト状態」「アクティブ状態」
                          のどちらかに絞り込めるチェックボックスを出す（互いに排他。どちらも
                          外せば従来通りバトルエリアの全デジモンを数える） */}
                      {cat.code === 'ref' && refZoneOf(c) === 'battle_area' && (() => {
                        const refQuant = refQuantOf(c);
                        const setStateFilter = (stateZone: '' | 'state_rest' | 'state_active') => {
                          const zone = stateZone || 'battle_area';
                          updateAt(i, { base: REF_ZONE_QUANT_TO_CODE[zone + ':' + refQuant] });
                        };
                        return (
                          <div style={{ display: 'flex', gap: 10, marginBottom: 4 }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11 }}>
                              <input
                                type="checkbox"
                                checked={c.base.startsWith('cond_state_rest_')}
                                onChange={(e) => setStateFilter(e.target.checked ? 'state_rest' : '')}
                              />
                              レスト状態のみ
                            </label>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11 }}>
                              <input
                                type="checkbox"
                                checked={c.base.startsWith('cond_state_active_')}
                                onChange={(e) => setStateFilter(e.target.checked ? 'state_active' : '')}
                              />
                              アクティブ状態のみ
                            </label>
                          </div>
                        );
                      })()}
                      {cat.code === 'ref' && refZoneOf(c) === 'battle_area' && (refQuantOf(c) === 'ge' || ((refQuantOf(c) === 'eq' || refQuantOf(c) === 'le') && String(c.value) === '0')) && (
                        <RefExistsAttributeFilterPanel conditions={conditions} onChange={onChange} />
                      )}
                      {/* 参照〔DP〕〔Lv〕: そのデジモンを色・特徴などでさらに絞り込む（保存は同じ cond_exists の兄弟条件） */}
                      {cat.code === 'ref' && REF_VALUE_ZONES.has(refZoneOf(c)) && (
                        <RefExistsAttributeFilterPanel conditions={conditions} onChange={onChange} title="属性で絞り込む（このDP/Lvのデジモンをさらに絞り込む）" />
                      )}
                      {/* 「このデジモンの進化元に『ガルルモン』がある（4枚以上ある）とき」: 参照「進化元」以上N に属性（名称/記述/特徴/色/Lv）を付ける。
                          保存は cond_evo_exists:N ＋兄弟の属性条件（バトルエリアの cond_exists と同じ形）。
                          以上以外（「進化元に『ゴツモン』『X抗体』がない」＝完全一致0 等）は cond_evo_match_{eq|le|gt|lt}:N */}
                      {cat.code === 'ref' && /^cond_has_evo(_(le|eq|gt|lt))?$/.test(c.base) && refZoneOf(c) === 'evo_source' && !conditions.some((x) => x.base.startsWith('cond_battle_area_') && x.subject !== REF_EXISTS_FILTER_MARKER) && (
                        <RefExistsAttributeFilterPanel conditions={conditions} onChange={onChange} forEvo />
                      )}
                      {/* 「自分のトラッシュに名称に『デビモン』を含むデジモンカードが7枚以上あるとき」: 参照「手札/トラッシュ」の枚数に属性（タイプ/名称/特徴/色/Lv/コスト）を付ける。
                          保存は cond_trash_match_ge:7 ＋兄弟の属性条件（バトルエリア・進化元の参照行がある欄では出さない） */}
                      {cat.code === 'ref' && /^cond_(hand|trash|security|security_faceup|security_facedown|last_action)_(ge|le|eq|gt|lt)$/.test(c.base) && !conditions.some((x) => x.subject !== REF_EXISTS_FILTER_MARKER && (x.base.startsWith('cond_battle_area_') || /^cond_has_evo(_(le|eq|gt|lt))?$/.test(x.base))) && (
                        <RefExistsAttributeFilterPanel conditions={conditions} onChange={onChange} forZone title={/^cond_last_action_/.test(c.base) ? '属性で絞り込む（直前の効果で処理したカードのうち、この条件に合う枚数で判定）' : undefined} />
                      )}
                      {sameAsTargetSubject && (
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: '#555', marginBottom: 4 }}>
                          <input
                            type="checkbox"
                            checked={!!sameAsTargetChecked[i]}
                            onChange={(e) => {
                              setSameAsTargetChecked((prev) => ({ ...prev, [i]: e.target.checked }));
                              updateAt(i, { subject: e.target.checked ? sameAsTargetSubject : undefined });
                            }}
                          />
                          対象と同じ
                        </label>
                      )}
                      <div style={sameAsTargetChecked[i] ? { opacity: 0.4, pointerEvents: 'none' } : undefined}>
                      {(() => {
                        const rawSub = splitStackSuffix(c.subject || '');
                        const curSub = COND_SUBJECT_CODE_TO_L1L2[rawSub.base] || { l1: '', l2: '' };
                        const stackPos = rawSub.pos;
                        const showStackPos = curSub.l1 === 'self' || curSub.l2 === 'digimon' || curSub.l2 === 'tamer';
                        // 「コスト」カテゴリは登場/使用コストを持つカードのみが対象になるため、
                        // 「このカード(self)」（参照コストなので自分自身を指すことは通常ない）と、
                        // L2の「ブロッカー」（コストを持たない/対象外）は選択肢から外す
                        const subjectL1Options = cat.code === 'cost'
                          ? COND_SUBJECT_L1.filter((o) => o.code !== 'self')
                          : COND_SUBJECT_L1;
                        const l2Options = (COND_SUBJECT_L2[curSub.l1] || []).filter((o) =>
                          !(cat.code === 'cost' && o.code === 'blocker')
                        );
                        // タイプカテゴリの行で対象がデジモン/テイマーに確定した場合、値ピッカーを隠す
                        // (typeRedundant)のに合わせて値も破棄する。古い値が残っていると
                        // 「対象=デジモンなのに値=テイマー」のような矛盾で常にfalseになってしまうため
                        const clearIfRedundant = (l2: string) => (cat.code === 'type' && (l2 === 'digimon' || l2 === 'tamer')) ? { value: '' } : {};
                        const handleSubL1 = (l1: string) => {
                          if (!l1) { updateAt(i, { subject: undefined }); return; }
                          const l2 = curSub.l1 === l1 && curSub.l2 ? curSub.l2 : 'digimon';
                          updateAt(i, { subject: COND_SUBJECT_L1L2_TO_CODE[l1 + ':' + l2] || l1, ...clearIfRedundant(l2) });
                        };
                        const handleSubL2 = (l2: string) => {
                          updateAt(i, { subject: COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':' + l2], ...clearIfRedundant(l2) });
                        };
                        const setStackPos = (pos: StackPos) => updateAt(i, { subject: joinStackSuffix(rawSub.base, pos) });
                        // 自分+デジモンのときのみ「このカードを含めない」を選べる
                        // （含めない＝他の自分のデジモン。旧 other_own コードをそのまま使う）
                        const showIncludeSelfToggle = curSub.l1 === 'own' && curSub.l2 === 'digimon';
                        const excludeSelf = rawSub.base === 'other_own';
                        // デジモン/テイマーは複数選択可（両方選ぶとcard=「カード」扱いに集約。対象/
                        // 対象の条件と同じ操作感。カード単体ボタンは冗長になるため除外する）
                        const hasDigimonTamerSub = (curSub.l1 === 'own' || curSub.l1 === 'opp' || curSub.l1 === 'other_own' || curSub.l1 === 'both');
                        const subDigimonCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':digimon'];
                        const subTamerCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':tamer'];
                        const subCardCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':card'];
                        const subDigimonChecked = hasDigimonTamerSub && (curSub.l2 === 'digimon' || curSub.l2 === 'card');
                        const subTamerChecked = hasDigimonTamerSub && (curSub.l2 === 'tamer' || curSub.l2 === 'card');
                        const subExclusiveL2Options = l2Options.filter((o) => o.code !== 'digimon' && o.code !== 'tamer' && o.code !== 'card');
                        const applySubDigiTamer = (nextDigimon: boolean, nextTamer: boolean) => {
                          if (nextDigimon && nextTamer) updateAt(i, { subject: subCardCode, ...clearIfRedundant('card') });
                          else if (nextDigimon) updateAt(i, { subject: subDigimonCode, ...clearIfRedundant('digimon') });
                          else if (nextTamer) updateAt(i, { subject: subTamerCode, ...clearIfRedundant('tamer') });
                          else updateAt(i, { subject: curSub.l1 || undefined });
                        };
                        return (
                          <>
                            <ButtonGroup options={subjectL1Options} value={curSub.l1} onChange={handleSubL1} accentColor={colors.accent} />
                            {hasDigimonTamerSub && (
                              <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                <MultiButtonGroup
                                  options={[{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }]}
                                  values={[...(subDigimonChecked ? ['digimon'] : []), ...(subTamerChecked ? ['tamer'] : [])]}
                                  onToggle={(code, on) => applySubDigiTamer(
                                    code === 'digimon' ? on : subDigimonChecked,
                                    code === 'tamer' ? on : subTamerChecked
                                  )}
                                  accentColor={colors.accent}
                                />
                                {subExclusiveL2Options.length > 0 && (
                                  <ButtonGroup
                                    options={subExclusiveL2Options}
                                    value={!subDigimonChecked && !subTamerChecked ? curSub.l2 : ''}
                                    onChange={handleSubL2}
                                    accentColor={colors.accent}
                                  />
                                )}
                              </div>
                            )}
                            {!hasDigimonTamerSub && l2Options.length > 0 && (
                              <div style={{ marginTop: 4 }}>
                                <ButtonGroup options={l2Options} value={curSub.l2} onChange={handleSubL2} accentColor={colors.accent} />
                              </div>
                            )}
                            {showStackPos && (
                              <div style={{ marginTop: 4 }}>
                                <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>位置:</span>
                                <ButtonGroup options={STACK_POS_OPTIONS} value={stackPos} onChange={(v) => setStackPos(v as StackPos)} accentColor={colors.accent} />
                              </div>
                            )}
                            {showIncludeSelfToggle && (
                              <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, marginTop: 4 }}>
                                <input
                                  type="checkbox"
                                  checked={excludeSelf}
                                  onChange={(e) => updateAt(i, { subject: e.target.checked ? 'other_own' : 'own' })}
                                />
                                このカードを含めない
                              </label>
                            )}
                          </>
                        );
                      })()}
                      </div>
                    </div>
                  )}
                  <button
                    onClick={() => removeAt(i)}
                    style={{ padding: '0 8px', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 3, cursor: 'pointer', height: 26, alignSelf: 'flex-end' }}
                  >
                    ✕
                  </button>
                </div>
              );
            })}
            {/* Lv/DP/コスト/名前/記述: 同じカテゴリで複数条件を組み合わせたい場合
                （例:「Lv5以下」+「Lvの異なる」、DPの範囲指定「1000以上」+「5000以下」等）
                に、もう1行追加できるようにする。色/タイプ/特徴/場所等はカンマ区切りの
                複数値入力で足りるため対象外（variantOptionsForが無いカテゴリには出さない） */}
            {variantOptionsFor(cat.code as CondCategory) && (
              <button
                type="button"
                onClick={() => addRow(CATEGORY_DEFAULT_BASE[cat.code] || '')}
                style={{
                  fontSize: 11, padding: '2px 8px', marginTop: 2,
                  border: `1px dashed ${colors.accent}`, color: colors.accent,
                  background: 'white', borderRadius: 4, cursor: 'pointer',
                }}
              >
                + {cat.label}の条件をもう1つ追加
              </button>
            )}
          </div>
        );
      }))}

      {/* その他の条件（トリガー発火元カードへのフィルタ）: チェックボックス自体はbuttonsNode側にあり、
          ここでは実際のピッカー/行のみを表示する */}
      {(otherOpen || otherRows.length > 0) && (
        <div style={{ marginTop: 4 }}>
          {otherRows.map(({ c, i }) => (
            <div key={i} style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start', marginBottom: 6, padding: 6, border: `1px solid ${colors.border}`, borderRadius: 4, background: 'white' }}>
              <div style={{ width: 220 }}>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>条件</div>
                <SearchSelect
                  value={c.base}
                  onChange={(v) => updateAt(i, { base: v })}
                  options={otherCondOptions}
                  allowFreeText
                  placeholder="--条件を選択--"
                />
                {c.base && (
                  isConditionImplemented(c.base)
                    ? <span style={{ color: '#2e7d32', fontSize: 10 }}>✅実装済</span>
                    : <span style={{ color: '#e65100', fontSize: 10 }} title="エンジン未実装">⚠未実装</span>
                )}
              </div>
              <div>
                <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>値</div>
                {isByEffectCond(c.base) ? (
                  /* 「効果で」: 「以外」チェックのみ（数値等は不要） */
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12, height: 26 }}>
                    <input
                      type="checkbox"
                      checked={byEffectIsNot(c)}
                      onChange={(e) => updateAt(i, {
                        base: 'cond_effect',
                        value: e.target.checked ? 'not' : undefined,
                        subject: byEffectSubject(c),
                      })}
                    />
                    以外
                  </label>
                ) : c.base === 'cond_color_same' ? (
                  <ColorSameEditor value={c.value} onChange={(v) => updateAt(i, { value: v })} accent={colors.accent} />
                ) : c.base === 'cond_same_as_picked' ? (
                  /* 「選んだカードと同じ」: どの属性が同じか（名前/色/…）を複数選ぶ（値は 'color' / 'name,color' 等） */
                  (() => {
                    const sel = (c.value || '').split(',').map((s) => s.trim()).filter(Boolean);
                    return (
                      <MultiButtonGroup
                        options={SAME_AS_PICKED_FIELDS}
                        values={sel}
                        onToggle={(code, on) => updateAt(i, { value: (on ? Array.from(new Set([...sel, code])) : sel.filter((x) => x !== code)).join(',') })}
                        accentColor={colors.accent}
                      />
                    );
                  })()
                ) : COMMON_CONDS.find((d) => d.code === c.base && d.input === 'select') ? (
                  /* 選択肢が決まっている条件（「選んだ/オープンしたカードのカテゴリー」→ デジモン/…/宣言したカテゴリー 等）はボタンで選ぶ */
                  <ButtonGroup
                    options={(COMMON_CONDS.find((d) => d.code === c.base)!.options || []).filter((o) => o.value).map((o) => ({ code: o.value, label: o.label }))}
                    value={c.value || ''}
                    onChange={(v) => updateAt(i, { value: v })}
                    accentColor={colors.accent}
                  />
                ) : (
                  <input
                    type="text"
                    value={c.value || ''}
                    onChange={(e) => updateAt(i, { value: e.target.value })}
                    placeholder={NO_VALUE_CONDS.has(c.base) ? '（値不要）' : '（必要なら）'}
                    disabled={NO_VALUE_CONDS.has(c.base)}
                    style={{ width: 160, padding: '4px 6px', border: '1px solid #ccc', borderRadius: 3, fontSize: 12, boxSizing: 'border-box' }}
                  />
                )}
              </div>
              {isByEffectCond(c.base) ? (
                /* 「効果で」: 自分/相手/互い（subjectで指定）。汎用の「対象」セレクタとは
                    別のコード体系のため、こちらのボタンのみ表示する */
                <div>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>自分/相手/互い</div>
                  <ButtonGroup
                    options={BY_EFFECT_SUBJECT_OPTIONS}
                    value={byEffectSubject(c)}
                    onChange={(subject) => updateAt(i, {
                      base: 'cond_effect',
                      value: byEffectIsNot(c) ? 'not' : undefined,
                      subject,
                    })}
                    accentColor={colors.accent}
                  />
                </div>
              ) : showSubjectSelector && c.base !== 'cond_memory_ge' && c.base !== 'cond_memory_le' && (
                <div>
                  <div style={{ fontSize: 10, color: '#555', marginBottom: 2 }}>対象</div>
                  {(() => {
                    const rawSub = splitStackSuffix(c.subject || '');
                    const curSub = COND_SUBJECT_CODE_TO_L1L2[rawSub.base] || { l1: '', l2: '' };
                    const stackPos = rawSub.pos;
                    const showStackPos = curSub.l1 === 'self' || curSub.l2 === 'digimon' || curSub.l2 === 'tamer';
                    const l2Options = COND_SUBJECT_L2[curSub.l1] || [];
                    const handleSubL1 = (l1: string) => {
                      if (!l1) { updateAt(i, { subject: undefined }); return; }
                      const l2 = curSub.l1 === l1 && curSub.l2 ? curSub.l2 : 'digimon';
                      updateAt(i, { subject: COND_SUBJECT_L1L2_TO_CODE[l1 + ':' + l2] || l1 });
                    };
                    const handleSubL2 = (l2: string) => {
                      updateAt(i, { subject: COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':' + l2] });
                    };
                    const setStackPos = (pos: StackPos) => updateAt(i, { subject: joinStackSuffix(rawSub.base, pos) });
                    const showIncludeSelfToggle = curSub.l1 === 'own' && curSub.l2 === 'digimon';
                    const excludeSelf = rawSub.base === 'other_own';
                    // デジモン/テイマーは複数選択可（両方選ぶとcard=「カード」扱いに集約）
                    const hasDigimonTamerSub2 = (curSub.l1 === 'own' || curSub.l1 === 'opp' || curSub.l1 === 'other_own' || curSub.l1 === 'both');
                    const sub2DigimonCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':digimon'];
                    const sub2TamerCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':tamer'];
                    const sub2CardCode = COND_SUBJECT_L1L2_TO_CODE[curSub.l1 + ':card'];
                    const sub2DigimonChecked = hasDigimonTamerSub2 && (curSub.l2 === 'digimon' || curSub.l2 === 'card');
                    const sub2TamerChecked = hasDigimonTamerSub2 && (curSub.l2 === 'tamer' || curSub.l2 === 'card');
                    const sub2ExclusiveL2Options = l2Options.filter((o) => o.code !== 'digimon' && o.code !== 'tamer' && o.code !== 'card');
                    const applySub2DigiTamer = (nextDigimon: boolean, nextTamer: boolean) => {
                      if (nextDigimon && nextTamer) updateAt(i, { subject: sub2CardCode });
                      else if (nextDigimon) updateAt(i, { subject: sub2DigimonCode });
                      else if (nextTamer) updateAt(i, { subject: sub2TamerCode });
                      else updateAt(i, { subject: curSub.l1 || undefined });
                    };
                    return (
                      <>
                        <ButtonGroup options={COND_SUBJECT_L1} value={curSub.l1} onChange={handleSubL1} accentColor={colors.accent} />
                        {hasDigimonTamerSub2 && (
                          <div style={{ marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                            <MultiButtonGroup
                              options={[{ code: 'digimon', label: 'デジモン' }, { code: 'tamer', label: 'テイマー' }]}
                              values={[...(sub2DigimonChecked ? ['digimon'] : []), ...(sub2TamerChecked ? ['tamer'] : [])]}
                              onToggle={(code, on) => applySub2DigiTamer(
                                code === 'digimon' ? on : sub2DigimonChecked,
                                code === 'tamer' ? on : sub2TamerChecked
                              )}
                              accentColor={colors.accent}
                            />
                            {sub2ExclusiveL2Options.length > 0 && (
                              <ButtonGroup
                                options={sub2ExclusiveL2Options}
                                value={!sub2DigimonChecked && !sub2TamerChecked ? curSub.l2 : ''}
                                onChange={handleSubL2}
                                accentColor={colors.accent}
                              />
                            )}
                          </div>
                        )}
                        {!hasDigimonTamerSub2 && l2Options.length > 0 && (
                          <div style={{ marginTop: 4 }}>
                            <ButtonGroup options={l2Options} value={curSub.l2} onChange={handleSubL2} accentColor={colors.accent} />
                          </div>
                        )}
                        {showStackPos && (
                          <div style={{ marginTop: 4 }}>
                            <span style={{ fontSize: 10, color: '#666', marginRight: 4 }}>位置:</span>
                            <ButtonGroup options={STACK_POS_OPTIONS} value={stackPos} onChange={(v) => setStackPos(v as StackPos)} accentColor={colors.accent} />
                          </div>
                        )}
                        {showIncludeSelfToggle && (
                          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, marginTop: 4 }}>
                            <input
                              type="checkbox"
                              checked={excludeSelf}
                              onChange={(e) => updateAt(i, { subject: e.target.checked ? 'other_own' : 'own' })}
                            />
                            このカードを含めない
                          </label>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
              <button
                onClick={() => removeAt(i)}
                style={{ padding: '0 8px', border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 3, cursor: 'pointer', height: 26, alignSelf: 'flex-end' }}
              >
                ✕
              </button>
            </div>
          ))}
          <SearchSelect
            value=""
            onChange={(v) => addRow(v)}
            options={otherCondOptions}
            allowFreeText
            placeholder="＋ 条件を選択して追加"
          />
          <InlineDictAdd kind="conditions" dict={dict} onRegistered={(v) => addRow(v)} />
        </div>
      )}
    </>
  );

  if (part === 'buttons') {
    return <div className="field" style={{ marginBottom: 4 }}>{buttonsNode}</div>;
  }
  if (part === 'panels') {
    return <div className="field">{panelsNode}</div>;
  }
  return (
    <div className="field" style={{ gridColumn: '1 / span 2', background: colors.bg, padding: 8, borderRadius: 4, border: `1px solid ${colors.border}` }}>
      {buttonsNode}
      {panelsNode}
    </div>
  );
}

// 旧flat（pairs+op）データから条件チェーンの初期表示を組み立てる。旧「AND/ORどちらか一方」
// トグルがop==='or'だった場合は各条件を独立セグメント化（従来のOR全展開と同じ見た目）にし、
// それ以外（and/未指定）は1セグメントにまとめる（従来の複数条件AND表示と同じ）
function deriveDefaultConditionChain(pairs: ConditionPair[] | undefined, op: 'and' | 'or' | undefined): ConditionChainEntry[] {
  const list = pairs || [];
  if (op === 'or' && list.length >= 2) {
    return list.map((p, idx) => ({ conditions: [p], op: idx === 0 ? undefined : ('or' as const) }));
  }
  return [{ conditions: list }];
}

// 条件チェーンUI（1条件ずつ追加し、直前条件とのAND/ORを選べる「ANDがORより優先」＝
// OR区切りでAND区間をまとめる積和評価）の共通部品。デッキ検索のグループ条件チェーン・
// コスト対象の絞り込み（アセンブリ）と同じUI/挙動を、他の条件パネルでも使い回す。
// chain が空なら legacyPairs/legacyOp から初期セグメントを1つ導出して表示する
function ConditionChainField({
  chain, legacyPairs, legacyOp, onChainChange, dict, titleBase, theme, accentColor = '#b76e00', extraProps,
  commonConditions, onCommonConditionsChange, commonTitleBase = '共通条件',
}: {
  chain: ConditionChainEntry[] | undefined;
  legacyPairs: ConditionPair[] | undefined;
  legacyOp?: 'and' | 'or';
  onChainChange: (next: ConditionChainEntry[]) => void;
  dict: DictAPI;
  titleBase: string;
  theme: 'trigger' | 'action';
  accentColor?: string;
  extraProps?: Partial<Pick<ConditionsHybridEditorProps,
    'defaultSubject' | 'showSubjectSelector' | 'sameAsTargetSubject' | 'supportsMultiValue' |
    'attackContextActive' | 'allowDistinctVariants' | 'showCostMod' | 'showTypeInTargetFilter' | 'targetL2' |
    'showLastActionRef' | 'multiType' | 'allowSameLv'>>;
  // 共通条件（任意）: 下のOR設定（chain）がある場合、その全選択肢に共通でAND適用される条件。
  // onCommonConditionsChangeを渡した呼び出し元でのみ「共通条件」セクションを表示する
  // （例:「登場コスト12以下」AND（「クロノモンの記述がある」OR「特徴タイタン族」））
  commonConditions?: ConditionPair[];
  onCommonConditionsChange?: (next: ConditionPair[]) => void;
  commonTitleBase?: string;
}) {
  const commonList = (commonConditions || []).filter((p) => p && p.base);
  // OR の条件欄（chain）に実際の条件が入っているか
  const hasRealChain = Array.isArray(chain) && chain.some((e) => (e.conditions || []).some((p) => p && p.base));
  // 「共通条件を設定する」は、OR（2つ以上の選択肢）があるときに全選択肢へ共通で掛ける条件の欄。
  // ユーザーが自分でチェックを入れたときだけ開く
  const [commonOpenState, setCommonOpen] = useState<boolean>(false);
  // 読み込んだレシピの条件は（OR が無ければ）共通条件側に入るが、画面では入力したときと同じく
  // 通常の条件欄（1つ目）に出す。この表示中の編集は共通条件側へそのまま書き戻す（データの持ち方は変えない）
  const virtualFirst = !!onCommonConditionsChange && !hasRealChain && commonList.length > 0 && !commonOpenState;
  // OR がある（chain に条件が入っている）状態で共通条件もあれば、チェックを入れて見せる
  const commonOpen = commonOpenState || (hasRealChain && commonList.length > 0);
  const effectiveChain: ConditionChainEntry[] = virtualFirst
    ? [{ conditions: commonConditions || [] }]
    : (chain && chain.length > 0) ? chain : deriveDefaultConditionChain(legacyPairs, legacyOp);
  // 共通条件のクリアを、親が新しいデータで描き直した後に行う（同じ操作の中で2回続けて親を更新すると、
  // 2回目が古いデータを元にして1回目の変更を上書きしてしまうため、最新の props を参照して後から呼ぶ）
  const latestCommonChange = useRef(onCommonConditionsChange);
  latestCommonChange.current = onCommonConditionsChange;
  const updateEntry = (ei: number, patch: Partial<ConditionChainEntry>) => {
    if (virtualFirst && ei === 0) { onCommonConditionsChange!(patch.conditions || []); return; }
    const next = effectiveChain.slice();
    next[ei] = { ...next[ei], ...patch };
    onChainChange(next);
  };
  const removeEntry = (ei: number) => {
    const next = effectiveChain.filter((_, idx) => idx !== ei);
    onChainChange(next.length > 0 ? next : [{ conditions: [] }]);
  };
  // セグメント内で複数条件を組み合わせたい場合は、各セグメントのConditionsHybridEditor
  // 自体が複数条件（AND）に対応しているため、「＋条件を追加」は常に新しいセグメント（OR）を
  // 追加する（AND/OR選択のボタンは廃止。ANDにしたい場合は既存セグメントに条件を追加すればよい）
  const addEntry = () => {
    if (virtualFirst) {
      // 1つ目に表示していた（共通条件側の）条件を、OR の1つ目の選択肢として移す
      onChainChange([{ conditions: (commonConditions || []).slice() }, { conditions: [], op: 'or' }]);
      setTimeout(() => { try { latestCommonChange.current && latestCommonChange.current([]); } catch (_) {} }, 30);
      return;
    }
    onChainChange([...effectiveChain, { conditions: [], op: 'or' }]);
  };
  return (
    <div>
      {onCommonConditionsChange && (
        <div style={{ marginBottom: 8, paddingBottom: 8, borderBottom: `1px dashed ${accentColor}` }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 11, color: accentColor }}>
            <input
              type="checkbox"
              checked={commonOpen}
              onChange={(e) => {
                const on = e.target.checked;
                setCommonOpen(on);
                if (!on && commonConditions && commonConditions.length > 0) onCommonConditionsChange([]);
              }}
            />
            {commonTitleBase}を設定する（OR設定がある場合、すべての選択肢に共通でAND適用される）
          </label>
          {commonOpen && (
            <div style={{ marginTop: 4 }}>
              <ConditionsHybridEditor
                conditions={commonConditions || []}
                onChange={onCommonConditionsChange}
                dict={dict}
                title={commonTitleBase}
                hint=""
                theme={theme}
                {...extraProps}
              />
            </div>
          )}
        </div>
      )}
      {effectiveChain.map((entry, ei) => (
        <div key={ei} style={{ marginTop: ei === 0 ? 0 : 6 }}>
          {ei > 0 && (
            <div style={{ margin: '4px 0', fontSize: 11, color: accentColor, fontWeight: 'bold' }}>
              {entry.op === 'and' ? 'AND（かつ）' : 'OR（または）'}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4 }}>
            <div style={{ flex: 1 }}>
              <ConditionsHybridEditor
                conditions={entry.conditions}
                onChange={(next) => updateEntry(ei, { conditions: next })}
                dict={dict}
                title={ei === 0 ? titleBase : `${titleBase}${ei + 1}`}
                hint="（複数指定時はAND）"
                theme={theme}
                {...extraProps}
              />
            </div>
            {effectiveChain.length > 1 && (
              <button
                type="button"
                onClick={() => removeEntry(ei)}
                style={{ border: '1px solid #d33', color: '#d33', background: 'white', borderRadius: 4, padding: '1px 7px', cursor: 'pointer', fontSize: 11, marginTop: 18 }}
              >
                ✕
              </button>
            )}
          </div>
        </div>
      ))}
      <button
        type="button"
        onClick={addEntry}
        style={{ marginTop: 6, padding: '2px 8px', border: '1px dashed ' + accentColor, background: 'white', color: accentColor, borderRadius: 4, cursor: 'pointer', fontSize: 11 }}
      >
        + 条件を追加（OR）
      </button>
    </div>
  );
}

function miniBtn(): React.CSSProperties {
  return { padding: '2px 6px', border: '1px solid #888', background: 'white', borderRadius: 3, cursor: 'pointer', fontSize: 10 };
}
function miniLbl(): React.CSSProperties {
  return { fontSize: 10, color: '#555', marginBottom: 2, fontWeight: 'bold' };
}

// （旧 RulePanel/RuleParamInput は MiniStep 方式への移行で削除済）
