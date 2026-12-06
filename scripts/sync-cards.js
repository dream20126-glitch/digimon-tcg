#!/usr/bin/env node
// スプシ → data/cards.json 同期スクリプト
// 使い方: node scripts/sync-cards.js
// 必要に応じて npm run sync-cards で叩けるように package.json に登録可
//
// GAS API から全カード情報を取得し data/cards.json に書き出す。
// 同時に version (UNIXタイムスタンプ) を埋め込んで、クライアント側で
// cache buster として利用する。

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const GAS_URL = 'https://script.google.com/macros/s/AKfycbxB3kIy-fSGrGfJm65RWaNxGGvpCeF0GqrqGitXT7yBRLZE9LtW-SbpOqydxTLgDKf8/exec';
const OUT_FILE = path.join(__dirname, '..', 'data', 'cards.json');
const VERSION_FILE = path.join(__dirname, '..', 'data', 'cards-version.json');
// カード1枚単位の個別ファイル（バトル開始時等、必要なカードだけをピンポイントで
// 取得できるようにするための分割出力）。ファイル名はカードNo（英数字・-・_のみ）。
const CARDS_DIR = path.join(__dirname, '..', 'data', 'cards');
// カードNoをファイル名として安全に使えるか（想定外の文字が来た場合はスキップし警告）
const SAFE_CARDNO_RE = /^[A-Za-z0-9_-]+$/;

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      // GAS は 302 リダイレクトすることがあるので follow
      if (res.statusCode === 301 || res.statusCode === 302) {
        return resolve(fetchJson(res.headers.location));
      }
      // チャンクは Buffer のまま貯め、最後にまとめて UTF-8 デコードする。
      // 各チャンクを個別に toString() するとマルチバイト文字がチャンク境界で
      // 分断され U+FFFD に化けるため、必ず Buffer.concat してからデコードする。
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('JSON parse error: ' + e.message + '\n' + data.slice(0, 500))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(new Error('timeout')); });
  });
}

// ===== パラレルカード（12/6。js/cards.js と同じ） =====
// 通常カードの行の「パラレル」列に1行に1枚ずつ「P1 画像URL」。「カードNo_P1」のカードを作る（カードNoと画像だけ違う）
const PARALLEL_COL = 'パラレル';
function parseParallelCell(v) {
  const out = [];
  String(v == null ? '' : v).split(/\r?\n/).forEach((line) => {
    const m = line.trim().match(/^[_-]?P\s*(\d+)\s*[:：\s]\s*(\S+)/i);
    if (m && !out.some((x) => x.n === Number(m[1]))) out.push({ n: Number(m[1]), url: m[2] });
  });
  return out;
}
function expandParallelCards(cards) {
  const have = new Set((cards || []).map((c) => String((c && c['カードNo']) || '')));
  const out = [];
  (cards || []).forEach((card) => {
    out.push(card);
    const base = String((card && card['カードNo']) || '').trim();
    if (!base || !card[PARALLEL_COL]) return;
    parseParallelCell(card[PARALLEL_COL]).forEach((p) => {
      const no = base + '_P' + p.n;
      if (have.has(no)) return;
      const c = Object.assign({}, card);
      delete c[PARALLEL_COL];
      c['カードNo'] = no;
      c['ImageURL'] = p.url;
      c._parallelOf = base;
      have.add(no);
      out.push(c);
    });
  });
  return out;
}

async function main() {
  console.log('[sync-cards] GAS からカード情報を取得中...');
  const start = Date.now();
  const url = GAS_URL + '?action=getCards';
  const data = await fetchJson(url);

  if (data.error) {
    console.error('[sync-cards] GAS エラー:', data.error);
    process.exit(1);
  }

  // 「パラレル」列からパラレルのカードを作る（cards.json と個別ファイルの両方に入る）
  const cards = expandParallelCards(data.cards || []);
  const keywords = data.keywords || [];

  if (cards.length === 0) {
    console.error('[sync-cards] カード0件。スプシまたは GAS を確認してください');
    process.exit(1);
  }

  // クライアント側のフィールド正規化を事前に適用しておく（読み込み時の処理を軽くする）
  cards.forEach(card => {
    if (card['レベル'] === undefined && card['Lv'] !== undefined) card['レベル'] = card['Lv'];
    for (const key of Object.keys(card)) {
      const normalized = key.replace(/\n/g, '');
      if (normalized !== key && card[normalized] === undefined) card[normalized] = card[key];
    }
    if (!card['効果'] && card['効果テキスト']) card['効果'] = card['効果テキスト'];
    if (!card['進化元効果'] && card['進化元テキスト']) card['進化元効果'] = card['進化元テキスト'];
    if (!card['セキュリティ効果'] && card['セキュリティテキスト']) card['セキュリティ効果'] = card['セキュリティテキスト'];
    if (card['レシピ'] && typeof card['レシピ'] === 'string') card['レシピ'] = card['レシピ'].replace(/[\x00-\x1F\x7F]/g, '');
    if (card['効果レシピ'] && typeof card['効果レシピ'] === 'string') card['効果レシピ'] = card['効果レシピ'].replace(/[\x00-\x1F\x7F]/g, '');
    if (!card['効果レシピ'] && card['レシピ']) card['効果レシピ'] = card['レシピ'];
    if (!card['効果テキスト'] && card['効果']) card['効果テキスト'] = card['効果'];
    if (!card['進化元テキスト'] && card['進化元効果']) card['進化元テキスト'] = card['進化元効果'];
    if (!card['セキュリティテキスト'] && card['セキュリティ効果']) card['セキュリティテキスト'] = card['セキュリティ効果'];
    if (!card['レシピ'] && card['効果レシピ']) card['レシピ'] = card['効果レシピ'];
  });

  const version = String(Date.now());
  const out = {
    version,
    exportedAt: new Date().toISOString(),
    cardCount: cards.length,
    keywordCount: keywords.length,
    cards,
    keywords,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(out));
  fs.writeFileSync(VERSION_FILE, JSON.stringify({ version, exportedAt: out.exportedAt, cardCount: cards.length }));

  // キーワード効果の説明（スプシ「キーワード効果」シート）→ data/keyword-effects.json（効果ポップアップの説明表示用）
  try {
    const dict = await fetchJson(GAS_URL + '?action=listDict');
    const kwEffects = ((dict && dict.keywords) || []).map((r) => ({
      keyword: String(r['キーワード'] || '').trim(), description: String(r['効果説明'] || '').trim(),
    })).filter((r) => r.keyword && r.description);
    if (kwEffects.length > 0) {
      fs.writeFileSync(path.join(path.dirname(OUT_FILE), 'keyword-effects.json'), JSON.stringify({ exportedAt: out.exportedAt, source: 'スプレッドシート「キーワード効果」シート', keywords: kwEffects }, null, 1));
      console.log('[sync-cards] キーワード効果の説明: ' + kwEffects.length + '件');
    }
  } catch (e) { console.warn('[sync-cards] キーワード効果の説明を取得できませんでした（既存のファイルを残します）:', e.message); }

  // カード個別ファイル（バトル開始時等、デッキに入っているカードだけをピンポイント
  // 取得できるようにするための分割出力）。既存フォルダは一旦クリアしてから書き直す
  // ことで、カードNo変更・削除に伴う古いファイルの残留を防ぐ。
  fs.mkdirSync(CARDS_DIR, { recursive: true });
  for (const f of fs.readdirSync(CARDS_DIR)) {
    if (f.endsWith('.json')) fs.unlinkSync(path.join(CARDS_DIR, f));
  }
  let skipped = 0;
  for (const card of cards) {
    const no = card['カードNo'];
    if (!no || !SAFE_CARDNO_RE.test(no)) { skipped++; continue; }
    fs.writeFileSync(path.join(CARDS_DIR, no + '.json'), JSON.stringify(card));
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const sizeKB = (fs.statSync(OUT_FILE).size / 1024).toFixed(1);
  console.log(`[sync-cards] 完了 ${elapsed}s / ${cards.length} 枚 / ${sizeKB} KB`);
  console.log(`[sync-cards] 個別ファイル: ${cards.length - skipped} 枚 出力（スキップ ${skipped} 枚）`);
  console.log(`[sync-cards] version=${version}`);
  console.log(`[sync-cards] 出力: ${OUT_FILE}`);
  console.log(`[sync-cards] 次の手順: git add data/cards.json data/cards-version.json data/cards && git commit && git push`);
}

main().catch(e => {
  console.error('[sync-cards] エラー:', e);
  process.exit(1);
});
