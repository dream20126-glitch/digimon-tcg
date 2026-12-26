// ===== ゲームの音楽・効果音（2026-12-09）=====
// タイトル（電子音）・デッキ作成の曲と効果音は Web Audio でその場で鳴らす（オリジナル）。
// メニュー・対戦の準備・対戦・対戦（緊迫）は MusMus の曲（audio/ の mp3。SONGS の file）。
//  - 画面（.screen.active）に合わせて BGM を切り替える。「デジタルゲートオープン」の頭から対戦曲
//  - 対戦中、どちらかのセキュリティが2枚以下になったら緊迫の曲に（どちらも3枚以上に戻ったら通常の曲に）
//  - 対戦の曲は半分の音量にする（効果音が聞こえるように。ユーザーの音量設定とは別）
//  - 効果音は window._sfx('draw') のように各演出の頭で呼ぶ（ボタン・フェイズの音は無し。登場/進化は特別演出だけ）
//  - 音量・ミュートは画面の 🔊 ボタンで変えられる（端末に保存）。MusMus のクレジットはその中とログイン/トップ画面の右下
// ブラウザは操作の前に音を鳴らせないので、最初のタップ／キー入力で鳴り始める。

const STORE_KEY = 'dtcg-audio-v1';
const settings = (() => {
  const d = { bgm: 0.45, sfx: 0.7, muted: false };
  try { return Object.assign(d, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch (_) { return d; }
})();
function saveSettings() { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (_) {} }

let ctx = null, master = null, musicBus = null, sfxBus = null, noiseBuf = null, reverb = null, duck = null;
// 対戦中は曲を下げて効果音を聞こえやすくする（ユーザーの音量設定とは別に掛ける）
const BATTLE_DUCK = 0.5;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

// 残響の元（減衰するノイズ）
function makeImpulse(sec, decay) {
  const len = Math.floor(ctx.sampleRate * sec);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}
function ensureCtx() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  buildGraph(settings.muted ? 0 : 1);
  return ctx;
}
// 音の通り道（ctx に対して作る。確認用の書き出し renderOffline でも使う）
function buildGraph(masterLevel) {
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -16; comp.ratio.value = 4; comp.attack.value = 0.004; comp.release.value = 0.18;
  master = ctx.createGain(); master.gain.value = masterLevel;
  musicBus = ctx.createGain(); musicBus.gain.value = settings.bgm;
  sfxBus = ctx.createGain(); sfxBus.gain.value = settings.sfx;
  reverb = ctx.createConvolver(); reverb.buffer = makeImpulse(2.4, 2.6);
  const revOut = ctx.createGain(); revOut.gain.value = 1;
  const musicRev = ctx.createGain(); musicRev.gain.value = 0.22;
  const sfxRev = ctx.createGain(); sfxRev.gain.value = 0.32;
  duck = ctx.createGain(); duck.gain.value = 1;
  musicBus.connect(duck); duck.connect(master); sfxBus.connect(master);
  duck.connect(musicRev); sfxBus.connect(sfxRev); musicRev.connect(reverb); sfxRev.connect(reverb);
  reverb.connect(revOut); revOut.connect(master);
  // 最後に音割れ止め（リミッター）
  const lim = ctx.createDynamicsCompressor();
  lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.001; lim.release.value = 0.08;
  const outLevel = ctx.createGain(); outLevel.gain.value = 0.85;
  master.connect(comp); comp.connect(lim); lim.connect(outLevel); outLevel.connect(ctx.destination);
  noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
}
function applyVolumes() {
  if (!ctx) return;
  const t = ctx.currentTime;
  master.gain.setTargetAtTime(settings.muted ? 0 : 1, t, 0.05);
  musicBus.gain.setTargetAtTime(settings.bgm, t, 0.05);
  sfxBus.gain.setTargetAtTime(settings.sfx, t, 0.05);
}

// ===== 音の部品 =====
function envGain(t, peak, a, d, s, hold, r) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + a);
  g.gain.linearRampToValueAtTime(Math.max(0.0001, peak * s), t + a + d);
  g.gain.setValueAtTime(Math.max(0.0001, peak * s), t + Math.max(a + d, hold));
  g.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(a + d, hold) + r);
  return g;
}
function osc(type, freq, t, end, detune) {
  const o = ctx.createOscillator();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (detune) o.detune.value = detune;
  o.start(t); o.stop(end + 0.05);
  return o;
}
function panner(p) {
  if (!p || !ctx.createStereoPanner) return null;
  const n = ctx.createStereoPanner(); n.pan.value = p; return n;
}
function chain(nodes, dest) {
  const list = nodes.filter(Boolean);
  for (let i = 0; i < list.length - 1; i++) list[i].connect(list[i + 1]);
  list[list.length - 1].connect(dest);
  return list[0];
}
function lp(t, f0, f1, dur, q) {
  const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = q || 1;
  f.frequency.setValueAtTime(f0, t);
  if (f1 && f1 !== f0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  return f;
}
function noiseSrc(t, dur) {
  const n = ctx.createBufferSource(); n.buffer = noiseBuf; n.loop = true;
  n.start(t, Math.random() * 0.5); n.stop(t + dur + 0.05);
  return n;
}

// ===== 楽器（out＝つなぐ先） =====
const INST = {
  // デジタルなリード（ノコギリ波2本＋ビブラート）
  lead(t, m, dur, out, vel = 1) {
    const end = t + dur;
    const g = envGain(t, 0.1 * vel, 0.01, 0.08, 0.75, dur, 0.12);
    const f = lp(t, 1400, 0, 0, 2); f.frequency.linearRampToValueAtTime(3600, t + 0.03); f.frequency.exponentialRampToValueAtTime(2200, t + 0.3);
    const o1 = osc('sawtooth', mtof(m), t, end + 0.15, -7), o2 = osc('sawtooth', mtof(m), t, end + 0.15, 7), o3 = osc('square', mtof(m - 12), t, end + 0.15);
    const g3 = ctx.createGain(); g3.gain.value = 0.35; o3.connect(g3); g3.connect(f);
    o1.connect(f); o2.connect(f);
    if (dur > 0.25) {
      const lfo = ctx.createOscillator(); lfo.frequency.value = 5.8;
      const lg = ctx.createGain(); lg.gain.setValueAtTime(0, t); lg.gain.linearRampToValueAtTime(16, t + 0.3);
      lfo.connect(lg); lg.connect(o1.detune); lg.connect(o2.detune); lfo.start(t); lfo.stop(end + 0.2);
    }
    chain([f, g], out);
  },
  pluck(t, m, dur, out, vel = 1, pan = 0) {
    const g = envGain(t, 0.05 * vel, 0.002, 0.13, 0.0001, 0.01, 0.05);
    const f = lp(t, 4200, 600, 0.16, 5);
    osc('square', mtof(m), t, t + 0.22).connect(f);
    chain([f, g, panner(pan)], out);
  },
  // データの流れのような澄んだ音（タイトル用）
  glass(t, m, dur, out, vel = 1, pan = 0) {
    const g = envGain(t, 0.05 * vel, 0.003, 0.35, 0.0001, 0.01, 0.2);
    osc('triangle', mtof(m), t, t + 0.6).connect(g);
    const g2 = envGain(t, 0.015 * vel, 0.002, 0.15, 0.0001, 0.01, 0.1);
    osc('sine', mtof(m + 19), t, t + 0.3).connect(g2);
    const p = panner(pan); g.connect(p || out); g2.connect(p || out); if (p) p.connect(out);
  },
  bass(t, m, dur, out, vel = 1) {
    const end = t + dur;
    const g = envGain(t, 0.19 * vel, 0.003, 0.07, 0.65, dur * 0.9, 0.05);
    const f = lp(t, 1400, 280, 0.12, 6);
    osc('sawtooth', mtof(m), t, end).connect(f);
    osc('square', mtof(m), t, end, 8).connect(f);
    const sub = osc('sine', mtof(m), t, end);
    const sg = ctx.createGain(); sg.gain.value = 0.8; sub.connect(sg); sg.connect(g);
    chain([f, g], out);
  },
  sub(t, m, dur, out, vel = 1) {
    const g = envGain(t, 0.3 * vel, 0.01, dur, 0.0001, 0.01, 0.1);
    chain([osc('sine', mtof(m), t, t + dur + 0.2), g], out);
  },
  // 厚い和音（ノコギリ波3本ずつ）。stab＝短く、pad＝長く
  supersaw(t, notes, dur, out, vel = 1, opt = {}) {
    const a = opt.attack != null ? opt.attack : 0.005, r = opt.release != null ? opt.release : 0.12;
    const g = envGain(t, (opt.peak || 0.035) * vel, a, opt.decay || 0.1, opt.sustain != null ? opt.sustain : 0.6, dur, r);
    const f = lp(t, opt.f0 || 5000, opt.f1 || 900, opt.fdur || 0.25, opt.q || 1.2);
    notes.forEach((m) => [-14, 0, 14].forEach((dt) => osc('sawtooth', mtof(m), t, t + dur + r + 0.1, dt + (Math.random() * 4 - 2)).connect(f)));
    chain([f, g, panner(opt.pan)], out);
  },
  pad(t, notes, dur, out, vel = 1) {
    INST.supersaw(t, notes, dur, out, vel, { attack: 0.6, decay: 0.3, sustain: 0.9, release: 1.0, f0: 1200, f1: 1200, peak: 0.022 });
  },
  bell(t, m, dur, out, vel = 1) {
    const g = envGain(t, 0.08 * vel, 0.003, 0.7, 0.0001, 0.01, 0.6);
    const car = osc('sine', mtof(m), t, t + 1.6);
    const mod = osc('sine', mtof(m) * 3.5, t, t + 1.6);
    const mg = ctx.createGain(); mg.gain.setValueAtTime(mtof(m) * 1.4, t); mg.gain.exponentialRampToValueAtTime(1, t + 0.9);
    mod.connect(mg); mg.connect(car.frequency);
    chain([car, g], out);
  },
  blip(t, f, out, vel = 1, pan = 0) {
    const g = envGain(t, 0.025 * vel, 0.001, 0.03, 0.0001, 0.01, 0.01);
    chain([osc('square', f, t, t + 0.06), g, panner(pan)], out);
  },
  kick(t, out, vel = 1) {
    const o = osc('sine', 160, t, t + 0.35);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.13);
    chain([o, envGain(t, 0.6 * vel, 0.002, 0.28, 0.0001, 0.01, 0.05)], out);
    // アタックのクリック
    chain([noiseSrc(t, 0.02), lp(t, 3000, 0, 0), envGain(t, 0.08 * vel, 0.001, 0.01, 0.0001, 0.01, 0.01)], out);
  },
  snare(t, out, vel = 1) {
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 2000; f.Q.value = 0.7;
    chain([noiseSrc(t, 0.2), f, envGain(t, 0.22 * vel, 0.001, 0.15, 0.0001, 0.01, 0.03)], out);
    const o = osc('triangle', 200, t, t + 0.1); o.frequency.exponentialRampToValueAtTime(130, t + 0.08);
    chain([o, envGain(t, 0.12 * vel, 0.001, 0.07, 0.0001, 0.01, 0.02)], out);
  },
  clap(t, out, vel = 1) {
    [0, 0.011, 0.022].forEach((d, i) => {
      const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1300; f.Q.value = 1.2;
      chain([noiseSrc(t + d, 0.15), f, envGain(t + d, (i === 2 ? 0.26 : 0.16) * vel, 0.001, i === 2 ? 0.16 : 0.012, 0.0001, 0.01, 0.02)], out);
    });
  },
  hat(t, out, vel = 1, open = false) {
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7800;
    chain([noiseSrc(t, open ? 0.3 : 0.06), f, envGain(t, 0.055 * vel, 0.001, open ? 0.22 : 0.03, 0.0001, 0.01, 0.02)], out);
  },
  crash(t, out, vel = 1) {
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 4500;
    chain([noiseSrc(t, 1.8), f, envGain(t, 0.08 * vel, 0.002, 1.6, 0.0001, 0.01, 0.1)], out);
  },
  tom(t, out, vel = 1, base = 200) {
    const o = osc('sine', base, t, t + 0.3); o.frequency.exponentialRampToValueAtTime(base * 0.45, t + 0.2);
    chain([o, envGain(t, 0.3 * vel, 0.002, 0.22, 0.0001, 0.01, 0.04)], out);
  },
  // ひずんだギターのパワーコード（out＝曲ごとのひずみの入口）。mute＝刻み（ブリッジミュート）、それ以外は伸ばす
  gtr(t, root, dur, out, mute, vel = 1) {
    const notes = [root, root + 7, root + 12];
    const g = mute ? envGain(t, 0.32 * vel, 0.002, 0.07, 0.0001, 0.01, 0.03) : envGain(t, 0.3 * vel, 0.003, 0.25, 0.7, dur, 0.12);
    const f = lp(t, mute ? 900 : 3200, mute ? 500 : 2200, mute ? 0.08 : 0.4, 1);
    notes.forEach((m) => [-10, 10].forEach((dt) => osc('sawtooth', mtof(m), t, t + dur + 0.2, dt).connect(f)));
    chain([f, g], out);
  },
  // 盛り上げ（ノイズが上がっていく）
  riser(t, dur, out, vel = 1) {
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 2;
    f.frequency.setValueAtTime(400, t); f.frequency.exponentialRampToValueAtTime(9000, t + dur);
    const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.09 * vel, t + dur); g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.05);
    chain([noiseSrc(t, dur + 0.1), f, g], out);
  },
};

// ===== 曲 =====
// chords: 1小節ごとの [ルート, [和音]]。lead: 小節ごとの [開始16分, midi, 長さ16分]
// 16文字のパターン: x=鳴らす（ベースは o=1オクターブ上）
const SONGS = {
  // タイトル（ログイン画面）: 曲ではなく「電子音が鳴っている」デジタル空間（メロディ・ドラム無し）
  // 低いうなり・左右に散るデータの粒・ときどきコンピュータの「ピロッ」・データの束
  title: {
    bpm: 90, bars: 8,
    chords: [[38, [57, 62, 64, 69]], [38, [57, 62, 64, 69]], [38, [57, 62, 64, 69]], [38, [57, 62, 64, 69]],
             [34, [58, 62, 65, 69]], [34, [58, 62, 65, 69]], [36, [55, 60, 64, 67]], [36, [55, 60, 64, 67]]],
    bass: { pat: 'x...............', inst: 'sub', len: 15 }, bassVel: 0.3, padVel: 0.45, level: 1.8,
    pad: true, glitch: true, delay: { beats: 0.75, fb: 0.5, wet: 0.4 },
    ambient: { density: 0.38, scale: [62, 64, 67, 69, 71, 74, 76, 79, 81, 83, 86, 88], chirpEvery: 2 },
  },
  // ===== MusMus の曲（フリーBGM・音楽素材MusMus https://musmus.main.jp 。作曲 watson）=====
  // 利用規約: BGM として使う・著作権表示をする（サウンド設定とログイン/トップ画面の端に表示）・素材として再配布しない
  // （公開リポジトリに置くことは MusMus に確認済み 2026-12-09）。曲の中身は変えない（ループ・音量・フェードだけ）
  // メニュー: MusMus-BGM-053「dear Dragon」
  menu: { file: 'audio/MusMus-BGM-053.mp3', level: 0.75 },
  // 対戦の準備（オンライン・AI 対戦のデッキ選び等）: MusMus-BGM-067「reflectable」
  prep: { file: 'audio/MusMus-BGM-067.mp3', level: 0.75 },
  // デッキ作成: 考えごと用のゆったりした曲
  deck: {
    bpm: 88, bars: 4,
    chords: [[38, [62, 65, 69, 72]], [43, [65, 67, 71, 74]], [36, [60, 64, 67, 71]], [33, [60, 64, 67, 69]]],
    lead: [[[8, 81, 4], [12, 79, 4]], [[0, 77, 8]], [[8, 76, 4], [12, 74, 4]], [[0, 72, 8]]],
    leadInst: 'bell', leadVel: 0.7,
    arp: { pat: [0, 1, 2, 3, 1, 2], every: 2, oct: 0, inst: 'pluck', vel: 0.8 },
    bass: { pat: 'x.......x.......', inst: 'bass', len: 6 },
    pad: true, delay: { beats: 0.75, fb: 0.3, wet: 0.2 },
    drums: { kick: 'x.........x.....', snare: '........x.......', hat: '..x...x...x...x.' }, drumVel: 0.45,
  },
  // 対戦: MusMus-BGM-045「Edge of the galaxy」（12/9 194 から差し替え。194 は歌入りのため）
  battle: { file: 'audio/MusMus-BGM-045.mp3', level: 0.75, resume: true },
  // AI 対戦の難易度ごと（12/9）: 見習い＝MusMus「ゆっくり急げ！」、ベテラン＝上の battle（045）、マスター＝MusMus「Lightning Brain」。
  // オンライン・チュートリアル等は battle（045）。緊迫（tense）は全部共通
  battleNovice: { file: 'audio/battle-novice.mp3', level: 0.75, resume: true },
  battleMaster: { file: 'audio/battle-master.mp3', level: 0.75, resume: true },
  // 対戦・緊迫（どちらかのセキュリティが2枚以下）: MusMus-BGM-069
  tense: { file: 'audio/MusMus-BGM-069.mp3', level: 0.75 },
};

// ===== 曲の再生（先読みスケジューラ） =====
let cur = null;          // { name, song, step, nextTime, gain }
let jinglePlaying = false;
const hash = (n) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };

function scheduleStep(st, step, t) {
  // 曲の部分（Aメロ・サビ・間奏）ごとの刻み・ドラム等（sections）を、その小節では曲の設定より優先する
  const _sec = (st.song.sections || []).find((x) => Math.floor(step / 16) >= x.from && Math.floor(step / 16) <= x.to);
  const song = _sec ? Object.assign({}, st.song, _sec) : st.song, out = st.gain;
  const sd = 60 / song.bpm / 4;
  const bar = Math.floor(step / 16), s = step % 16;
  const [root, rawTones] = song.chords[bar % song.chords.length];
  // toneOct: 和音（パッド・刻み・アルペジオ）だけ高くする（明るい曲用）
  const tones = song.toneOct ? rawTones.map((n) => n + song.toneOct) : rawTones;
  const dv = song.drumVel || 1;
  const fill = (song.fills && song.fills[bar]) || {};
  const pat = (k) => (fill[k] != null ? fill[k] : (song.drums && song.drums[k])) || '';
  if (pat('kick')[s] === 'x') INST.kick(t, out, dv * (song.kickVel || 1));
  if (pat('snare')[s] === 'x') INST.snare(t, out, dv * (s >= 12 ? 0.6 + (s - 12) * 0.1 : 1));
  if (pat('clap')[s] === 'x') INST.clap(t, out, dv);
  if (pat('hat')[s] === 'x') INST.hat(t, out, dv * (s % 4 === 2 ? 1 : 0.55));
  if (pat('ohat')[s] === 'x') INST.hat(t, out, dv * 0.7, true);
  if (pat('tom')[s] === 'x') INST.tom(t, out, dv, 230 - (s % 4) * 35);
  if (s === 0 && (song.crashBar || []).includes(bar)) INST.crash(t, out, dv);
  if (s === 0 && (song.riserBar || []).includes(bar)) INST.riser(t, sd * 16, out);
  if (s === 0 && (song.subBar || []).includes(bar)) INST.sub(t, root, sd * 8, out, song.subVel || 1);
  // ベース
  const b = song.bass;
  if (b && (b.pat[s] === 'x' || b.pat[s] === 'o')) {
    let r = root; while (r > 47) r -= 12; while (r < 31) r += 12;
    const m = b.pat[s] === 'o' ? r + 12 : r;
    INST[b.inst || 'bass'](t, m, sd * (b.len || 1.8), out, (song.bassVel || 1) * (s % 4 === 0 ? 1 : 0.8));
  }
  // ひずんだギター（x＝刻み、X＝伸ばす）
  const gt = song.guitar;
  if (gt && st.gtr && (gt.pat[s] === 'x' || gt.pat[s] === 'X')) {
    let r = root; while (r > 50) r -= 12; while (r < 40) r += 12;
    const open = gt.pat[s] === 'X';
    INST.gtr(t, r, sd * (open ? (gt.len || 2) : 1), st.gtr, !open, open ? 1 : 0.85);
  }
  // 和音の刻み
  [song.stab, song.stab2].forEach((sb) => {
    if (!sb) return;
    if (sb.fromBar != null && song.stab2 && ((sb === song.stab && bar >= song.stab2.fromBar) || (sb === song.stab2 && bar < sb.fromBar))) return;
    if (sb.pat[s] === 'x') INST.supersaw(t, tones, sd * 1.5, out, sb.vel, { f0: sb.f0, f1: sb.f1, fdur: sd * 2, decay: 0.08, sustain: 0.35, release: 0.08 });
  });
  // アルペジオ
  const a = song.arp;
  if (a && s % (a.every || 1) === 0) {
    const idx = a.pat[(s / (a.every || 1)) % a.pat.length];
    const ts = tones.concat(tones.map((n) => n + 12));
    const m = ts[idx % ts.length] + (a.oct || 0);
    INST[a.inst || 'pluck'](t, m, sd, out, (a.vel || 1) * (s % 4 === 0 ? 1 : 0.75), (s % 2 ? 0.4 : -0.4));
  }
  // 電子音の空間（タイトル）: 左右に散るデータの粒・ときどき「ピロッ」・データの束
  const amb = song.ambient;
  if (amb) {
    if (hash(step * 3 + 1) < amb.density) {
      const m = amb.scale[Math.floor(hash(step * 5 + 2) * amb.scale.length)] + 12;
      INST.glass(t + (hash(step * 11) < 0.5 ? 0 : sd * 0.5), m, sd, out, 1 + hash(step) * 0.9, hash(step * 7) * 1.8 - 0.9);
    }
    if (s === 4 && bar % (amb.chirpEvery || 2) === 1) {
      const o1 = osc('sine', 1800, t, t + 0.25); o1.frequency.exponentialRampToValueAtTime(4200, t + 0.06); o1.frequency.exponentialRampToValueAtTime(1500, t + 0.2);
      chain([o1, envGain(t, 0.05, 0.005, 0.2, 0.0001, 0.01, 0.03), panner(hash(bar) * 1.4 - 0.7)], out);
    }
    if (s === 10 && bar % 4 === 2) for (let i = 0; i < 7; i++) INST.blip(t + i * 0.045, 2200 + Math.floor(hash(bar * 13 + i) * 6) * 400, out, 1.6, (i % 2 ? 0.6 : -0.6));
  }
  // デジタル空間の小さなノイズ
  if (song.glitch && hash(step + 1) > 0.82) INST.blip(t + sd * 0.5, 1800 + Math.floor(hash(step + 7) * 8) * 350, out, 1, hash(step + 3) * 1.6 - 0.8);
  // パッド
  if (song.pad && s === 0) INST.pad(t, tones, sd * 15, out, song.padVel || 1);
  // メロディ
  const notes = song.lead && song.lead[bar % song.lead.length];
  if (notes) notes.forEach(([at, m, len]) => { if (at === s) INST[song.leadInst || 'lead'](t, m, sd * len, out, song.leadVel || 1); });
}

let timer = null;
function tick() {
  if (!ctx || !cur || cur.file) return;
  const sd = 60 / cur.song.bpm / 4;
  // 裏に回っていた等で遅れたら、まとめて鳴らさずに今から続ける
  if (cur.nextTime < ctx.currentTime - 0.05) cur.nextTime = ctx.currentTime + 0.05;
  while (cur.nextTime < ctx.currentTime + 0.15) {
    try { scheduleStep(cur, cur.step, cur.nextTime); } catch (e) { console.warn('[audio]', e); }
    cur.nextTime += sd;
    cur.step = (cur.step + 1) % (cur.song.bars * 16);
  }
}
function startTimer() { if (!timer) timer = setInterval(tick, 25); }

function fadeOutCur(sec = 0.6) {
  if (!cur || !ctx) return;
  const g = cur.out, t = ctx.currentTime;
  g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0.0001, t + sec);
  const ft = cur.file;
  setTimeout(() => { try { g.disconnect(); } catch (_) {} if (ft && !(cur && cur.file === ft)) { try { ft.el.pause(); } catch (_) {} } }, sec * 1000 + (ft ? 100 : 2500));
  cur = null;
}
// 音声ファイルの曲: 1曲ごとに <audio> を1つ作って使い回す（createMediaElementSource は1要素1回まで）
const _fileEls = {};
function fileTrack(url) {
  if (_fileEls[url]) return _fileEls[url];
  const el = new Audio(); el.crossOrigin = 'anonymous'; el.preload = 'metadata'; el.src = url; el.loop = true;
  el.setAttribute('playsinline', '');
  const node = ctx.createMediaElementSource(el);
  const g = ctx.createGain(); node.connect(g);
  _fileEls[url] = { el, g };
  return _fileEls[url];
}
const isBattleSong = (n) => n === 'tense' || /^battle/.test(String(n || ''));
// 今の対戦の通常の曲（AI 対戦は難易度で変える）
function battleSongName() {
  // オンライン対戦は常に通常の曲（AI 対戦の印が残っていても）
  const online = typeof window._isOnlineMode === 'function' && window._isOnlineMode();
  if (window._aiBattleActive && !online) {
    if (window._aiLevel === 'high') return 'battleMaster';
    if (window._aiLevel === 'low') return 'battleNovice';
  }
  return 'battle';
}
function playSong(name) {
  if (!ctx || ctx.state !== 'running' || jinglePlaying) return;
  if (cur && cur.name === name) return;
  const battleSwap = cur && isBattleSong(cur.name) && isBattleSong(name);
  fadeOutCur(battleSwap ? 0.4 : 0.6);
  if (!name || !SONGS[name]) return;
  const song = SONGS[name];
  if (song.file) {
    // ファイルの曲: 最初から（loopStart があればそこから）流してフェードイン
    const ft = fileTrack(song.file);
    const t = ctx.currentTime;
    const outG = ctx.createGain(); outG.connect(musicBus);
    outG.gain.setValueAtTime(0.0001, t); outG.gain.linearRampToValueAtTime(song.level || 1, t + 0.5);
    try { ft.g.disconnect(); } catch (_) {}
    ft.g.connect(outG);
    // resume: 前に止めたところから続ける（緊迫の曲から戻ったとき等。新しい対戦ではゲートオープンで頭に戻す）
    if (!song.resume) { try { ft.el.currentTime = 0; } catch (_) {} }
    const p = ft.el.play(); if (p && p.catch) p.catch((e) => console.warn('[audio] file play', e));
    cur = { name, song, file: ft, out: outG };
    return;
  }
  cur = makeSongState(name, ctx.currentTime);
  startTimer();
}
// 曲を鳴らす準備（曲ごとのゲイン・こだま・ギターのひずみ）
function makeSongState(name, t) {
  const song = SONGS[name];
  // 曲ごとのゲイン（フェード用）→ 必要ならこだま（ディレイ）
  const outG = ctx.createGain(); outG.connect(musicBus);
  outG.gain.setValueAtTime(0.0001, t); outG.gain.linearRampToValueAtTime(1, t + 0.35);
  const g = ctx.createGain(); g.gain.value = song.level || 1; g.connect(outG);
  if (song.delay) {
    const dl = ctx.createDelay(2); dl.delayTime.value = 60 / song.bpm * song.delay.beats;
    const fb = ctx.createGain(); fb.gain.value = song.delay.fb;
    const wet = ctx.createGain(); wet.gain.value = song.delay.wet;
    const dlf = ctx.createBiquadFilter(); dlf.type = 'lowpass'; dlf.frequency.value = 3500;
    g.connect(dl); dl.connect(dlf); dlf.connect(fb); fb.connect(dl); dlf.connect(wet); wet.connect(outG);
  }
  // ギターのひずみ（曲ごとに1本。音ごとに作らない）: 入口 → ひずみ → 箱鳴りのフィルタ → 曲
  let gtrIn = null;
  if (song.guitar || (song.sections || []).some((x) => x.guitar)) {
    gtrIn = ctx.createGain(); gtrIn.gain.value = 1;
    const ws = ctx.createWaveShaper();
    const curve = new Float32Array(1024); for (let i = 0; i < 1024; i++) { const x = i / 511.5 - 1; curve[i] = Math.tanh(x * 9); }
    ws.curve = curve; ws.oversample = '2x';
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 90;
    const pk = ctx.createBiquadFilter(); pk.type = 'peaking'; pk.frequency.value = 1600; pk.gain.value = 4; pk.Q.value = 0.8;
    const cab = ctx.createBiquadFilter(); cab.type = 'lowpass'; cab.frequency.value = 4200; cab.Q.value = 0.7;
    const post = ctx.createGain(); post.gain.value = song.guitarLevel || 0.3;
    chain([gtrIn, ws, hp, pk, cab, post], g);
  }
  return { name, song, step: 0, nextTime: t + 0.08, gain: g, out: outG, gtr: gtrIn };
}
// 確認用: 曲や効果音を音声データに書き出す（ブラウザの自動テストで音量・帯域を調べる。画面では使わない）
async function renderOffline(name, sec, isSfx) {
  const saved = { ctx, master, musicBus, sfxBus, noiseBuf, reverb };
  try {
    ctx = new OfflineAudioContext(2, Math.floor(44100 * sec), 44100);
    buildGraph(1);
    musicBus.gain.value = 1; sfxBus.gain.value = 1;
    if (isSfx) SFX[name](0.05, sfxBus);
    else {
      const st = makeSongState(name, 0); st.out.gain.cancelScheduledValues(0); st.out.gain.value = 1;
      const sd = 60 / st.song.bpm / 4;
      for (let i = 0; i * sd < sec; i++) scheduleStep(st, i % (st.song.bars * 16), 0.05 + i * sd);
    }
    return await ctx.startRendering();
  } finally { ({ ctx, master, musicBus, sfxBus, noiseBuf, reverb } = saved); }
}

// 勝利・敗北のジングル（曲を止めて鳴らす）
function playJingle(kind) {
  if (!ensureCtx() || ctx.state !== 'running') return;
  fadeOutCur(0.3);
  jinglePlaying = true;
  const out = ctx.createGain(); out.connect(musicBus); out.gain.value = 1;
  const t0 = ctx.currentTime + 0.1;
  if (kind === 'victory') {
    const sd = 0.1;
    [[0, 72], [1, 76], [2, 79], [3, 84]].forEach(([i, m]) => INST.supersaw(t0 + i * sd, [m, m - 12], sd * 0.9, out, 1.2, { f0: 6000, f1: 2000 }));
    INST.supersaw(t0 + 5 * sd, [60, 64, 67, 72, 76], 2.2, out, 1.6, { f0: 7000, f1: 1500, fdur: 2, sustain: 0.7, release: 1 });
    INST.lead(t0 + 5 * sd, 84, 1.6, out, 1.2); INST.lead(t0 + 5 * sd, 88, 1.6, out, 0.8);
    INST.sub(t0 + 5 * sd, 36, 1.5, out, 1.2); INST.kick(t0 + 5 * sd, out, 1.3); INST.crash(t0 + 5 * sd, out, 1.3);
    for (let i = 0; i < 12; i++) INST.glass(t0 + 0.9 + i * 0.07, [84, 88, 91, 96][i % 4], 0.1, out, 1.2, i % 2 ? 0.5 : -0.5);
  } else {
    const sd = 0.3;
    [[0, 76, 2], [2, 75, 2], [4, 74, 2], [6, 69, 7]].forEach(([i, m, l]) => INST.lead(t0 + i * sd, m, sd * l, out, 0.8));
    INST.pad(t0 + 6 * sd, [57, 60, 64], 2.4, out, 2);
    INST.sub(t0 + 6 * sd, 33, 2.2, out);
  }
  // 鳴り終わったら、その時の画面の曲に戻す（対戦画面のままなら鳴らさない）
  setTimeout(() => { jinglePlaying = false; try { out.disconnect(); } catch (_) {} refresh(); }, kind === 'victory' ? 4300 : 4800);
}

// ===== 効果音 =====
function nz(t, type, f0, f1, dur, peak, out, q = 1.5, pan) {
  const f = ctx.createBiquadFilter(); f.type = type; f.Q.value = q;
  f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  chain([noiseSrc(t, dur), f, envGain(t, peak, 0.005, dur, 0.0001, 0.01, 0.03), panner(pan)], out);
}
function sweep(t, type, f0, f1, dur, peak, out) {
  const o = osc(type, f0, t, t + dur); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
  chain([o, envGain(t, peak, 0.005, dur, 0.0001, 0.01, 0.03)], out);
}
// 上がっていく「ため」（ノイズ＋和音の音程が上がる）
function charge(t, dur, notes, out, vel = 1) {
  const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.5;
  f.frequency.setValueAtTime(300, t); f.frequency.exponentialRampToValueAtTime(10000, t + dur);
  const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.12 * vel, t + dur); g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.04);
  chain([noiseSrc(t, dur + 0.1), f, g], out);
  const sf = lp(t, 400, 6000, dur, 3);
  const sg = ctx.createGain(); sg.gain.setValueAtTime(0.0001, t); sg.gain.exponentialRampToValueAtTime(0.03 * vel, t + dur); sg.gain.linearRampToValueAtTime(0.0001, t + dur + 0.04);
  notes.forEach((m) => [-12, 12].forEach((dt) => {
    const o = osc('sawtooth', mtof(m - 12), t, t + dur + 0.1, dt);
    o.frequency.exponentialRampToValueAtTime(mtof(m), t + dur);
    o.connect(sf);
  }));
  chain([sf, sg], out);
}
// 「ドン」と決まる音（低い音・クラッシュ・厚い和音）
function impact(t, notes, out, vel = 1) {
  INST.kick(t, out, 1.3 * vel);
  const o = osc('sine', 110, t, t + 0.9); o.frequency.exponentialRampToValueAtTime(32, t + 0.7);
  chain([o, envGain(t, 0.45 * vel, 0.003, 0.8, 0.0001, 0.01, 0.1)], out);
  nz(t, 'lowpass', 6000, 300, 0.5, 0.18 * vel, out, 0.8);
  INST.crash(t, out, 1.2 * vel);
  if (notes) INST.supersaw(t, notes, 0.7, out, 1.4 * vel, { f0: 8000, f1: 700, fdur: 1.0, decay: 0.2, sustain: 0.5, release: 0.6 });
}
// 低い「ドゴッ」（ぶつかる音の芯）: 低い音程が落ちる胴鳴り＋つぶれる中低域＋一瞬のアタック
function thud(t, o, vel = 1) {
  const b = osc('sine', 110, t, t + 0.6); b.frequency.exponentialRampToValueAtTime(38, t + 0.22);
  chain([b, envGain(t, 0.6 * vel, 0.002, 0.42, 0.0001, 0.01, 0.06)], o);
  nz(t, 'lowpass', 1100, 180, 0.16, 0.5 * vel, o, 0.8);
  chain([noiseSrc(t, 0.01), envGain(t, 0.35 * vel, 0.0005, 0.004, 0.0001, 0.01, 0.003)], o);
  const k = ctx.createGain(); k.gain.value = 1;
  [190, 310, 470].forEach((hz) => { const x = osc('triangle', hz, t, t + 0.2); x.frequency.exponentialRampToValueAtTime(hz * 0.8, t + 0.15); x.connect(k); });
  chain([k, envGain(t, 0.05 * vel, 0.002, 0.13, 0.0001, 0.01, 0.03)], o);
}
// 火花: ごく短い（1〜5ms）ノイズの粒を、はじめは密に・だんだんまばらに散らす。高さ・大きさ・左右はばらばら
function crackle(t, dur, n, level, o) {
  for (let i = 0; i < n; i++) {
    const u = Math.pow(Math.random(), 1.8);
    const at = t + u * dur;
    const len = 0.001 + Math.random() * 0.004;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 2500 + Math.random() * 6500; f.Q.value = 0.6 + Math.random();
    const amp = level * (0.3 + Math.random() * 0.7) * (1 - u * 0.6);
    chain([noiseSrc(at, len + 0.01), f, envGain(at, amp, 0.0003, len, 0.0001, 0.001, 0.004), panner(Math.random() * 1.6 - 0.8)], o);
  }
  // 粒の後ろのかすかなジリジリ
  const sf = ctx.createBiquadFilter(); sf.type = 'highpass'; sf.frequency.value = 4500;
  chain([noiseSrc(t, dur), sf, envGain(t, level * 0.08, 0.005, dur * 0.8, 0.0001, 0.01, 0.05)], o);
}
const SFX = {
  // カードを引く「シュッ」
  draw(t, o) {
    nz(t, 'bandpass', 700, 4800, 0.09, 0.7, o, 1.2, -0.3);
    nz(t + 0.07, 'bandpass', 4800, 1800, 0.11, 0.45, o, 1.2, 0.3);
    nz(t + 0.17, 'highpass', 5000, 5000, 0.025, 0.15, o);
  },
  // カードをめくる（短く軽い「シュッ」＋小さな「パチッ」）
  flip(t, o) {
    nz(t, 'bandpass', 1200, 5500, 0.07, 1.3, o, 1.2, 0.2);
    nz(t + 0.055, 'highpass', 5000, 5000, 0.025, 0.35, o);
  },
  option(t, o) {
    [84, 91, 96, 103].forEach((m, i) => INST.bell(t + i * 0.06, m, 0.6, o, 1.1));
    nz(t, 'highpass', 5000, 9000, 0.5, 0.05, o);
    INST.supersaw(t + 0.05, [72, 76, 79], 0.5, o, 0.9, { attack: 0.05, f0: 3000, f1: 1500, release: 0.4 });
  },
  effect(t, o) {
    INST.pluck(t, 81, 0.08, o, 2); INST.pluck(t + 0.07, 88, 0.12, o, 2);
    sweep(t, 'sine', 500, 1500, 0.2, 0.07, o);
    nz(t, 'bandpass', 2000, 8000, 0.2, 0.04, o);
  },
  attack(t, o) {
    nz(t, 'bandpass', 500, 6000, 0.22, 0.2, o, 1.2, -0.3);
    sweep(t, 'sawtooth', 180, 900, 0.22, 0.05, o);
    INST.kick(t + 0.2, o, 1); INST.clap(t + 0.2, o, 0.8);
  },
  security(t, o) {
    [0, 0.15].forEach((d) => { sweep(t + d, 'square', 1480, 1480, 0.09, 0.05, o); sweep(t + d, 'square', 1975, 1975, 0.09, 0.03, o); });
    charge(t + 0.3, 0.25, [71, 76], o, 0.5);
  },
  // 消滅: データが崩れて消える
  destroy(t, o) {
    for (let i = 0; i < 9; i++) INST.blip(t + i * 0.035, 1600 - i * 150 + Math.random() * 200, o, 2.2, Math.random() * 1.2 - 0.6);
    nz(t + 0.05, 'lowpass', 7000, 150, 0.7, 0.22, o, 1);
    const s = osc('sawtooth', 420, t, t + 0.6); s.frequency.exponentialRampToValueAtTime(40, t + 0.55);
    chain([s, lp(t, 3000, 200, 0.5, 4), envGain(t, 0.08, 0.005, 0.55, 0.0001, 0.01, 0.05)], o);
    INST.sub(t + 0.05, 31, 0.6, o, 1);
  },
  // ===== ターン =====
  // 自分のターン開始「さあ、始まり！」: 上がる風切り → 2段の和音のファンファーレ ＋ 光の粒
  turnStart(t, o) {
    nz(t, 'bandpass', 400, 6000, 0.28, 0.35, o, 1.2);
    INST.supersaw(t + 0.24, [62, 66, 69, 74], 0.14, o, 1.4, { f0: 6500, f1: 3000 });
    INST.supersaw(t + 0.42, [67, 71, 74, 79], 0.75, o, 1.6, { f0: 8000, f1: 2200, fdur: 0.8, sustain: 0.65, release: 0.5 });
    INST.lead(t + 0.42, 79, 0.2, o, 1.1); INST.lead(t + 0.62, 86, 0.55, o, 1.1);
    INST.kick(t + 0.42, o, 0.8); INST.crash(t + 0.42, o, 0.7);
    [86, 91, 95, 98, 103].forEach((m, i) => INST.glass(t + 0.5 + i * 0.05, m, 0.1, o, 1.2, i % 2 ? 0.5 : -0.5));
  },
  // 相手のターン開始: 低く身構える（短調の和音・低い音）
  oppTurnStart(t, o) {
    nz(t, 'bandpass', 300, 3000, 0.25, 0.3, o, 1.2);
    INST.supersaw(t + 0.22, [62, 65, 69], 0.14, o, 1.3, { f0: 4000, f1: 1500 });
    INST.supersaw(t + 0.4, [58, 62, 65, 70], 0.8, o, 1.4, { f0: 3500, f1: 900, fdur: 0.8, sustain: 0.6, release: 0.5 });
    INST.sub(t + 0.4, 34, 0.8, o, 1); INST.kick(t + 0.4, o, 0.8);
  },
  // ターン終了「おしまい」: 光の粒が下りていき、やわらかい和音で落ち着く
  turnEnd(t, o) {
    nz(t, 'bandpass', 5000, 500, 0.4, 0.5, o, 1.2);
    [91, 88, 84, 79, 76].forEach((m, i) => INST.glass(t + i * 0.07, m, 0.12, o, 2.4, i % 2 ? 0.4 : -0.4));
    INST.supersaw(t + 0.32, [60, 64, 67, 72], 0.9, o, 1.9, { attack: 0.03, f0: 2500, f1: 500, fdur: 1.0, sustain: 0.5, release: 0.6 });
    INST.bell(t + 0.32, 84, 0.8, o, 1.4);
  },
  // ===== 特別演出（Lv.6以上の登場・進化、アーツ進化、ジョグレス、デジクロス、アプ合体）=====
  // Lv.6以上・アーツの進化: 回って消える間にため（0.7秒）→ 閃光で一気に決める → 勝ちどきの和音と鐘
  megaEvolve(t, o) {
    charge(t, 0.7, [64, 71, 76], o, 1.2);
    for (let i = 0; i < 8; i++) INST.glass(t + 0.15 + i * 0.065, 76 + i * 2, 0.08, o, 0.9 + i * 0.1, i % 2 ? 0.5 : -0.5);
    impact(t + 0.7, [40, 52, 59, 64, 71], o, 1.15);
    INST.supersaw(t + 0.82, [64, 68, 71, 76, 80], 1.4, o, 1.3, { attack: 0.08, f0: 6000, f1: 2500, fdur: 1.4, sustain: 0.7, release: 0.8 });
    [88, 92, 95, 100].forEach((m, i) => INST.bell(t + 0.85 + i * 0.07, m, 0.6, o, 0.9));
  },
  // Lv.6以上の登場: 光が集まって実体化 → 堂々とした和音
  megaAppear(t, o) {
    charge(t, 0.4, [64, 71], o, 0.8);
    [76, 79, 83, 88, 91, 95].forEach((m, i) => INST.glass(t + 0.05 + i * 0.05, m, 0.1, o, 1.5, i % 2 ? 0.4 : -0.4));
    impact(t + 0.4, [40, 52, 59, 64], o, 0.9);
    INST.supersaw(t + 0.5, [59, 64, 68, 71, 76], 1.2, o, 1.2, { attack: 0.06, f0: 5000, f1: 2000, fdur: 1.2, sustain: 0.65, release: 0.7 });
  },
  // ジョグレス ① 2体が左右から飛び込む ② 螺旋で近づく（上がっていく音と稲妻）。③④ は collide / reveal で鳴らす
  jogressStart(t, o) {
    nz(t, 'bandpass', 500, 5000, 0.55, 1.1, o, 1.1, -0.8);
    nz(t + 0.1, 'bandpass', 500, 5000, 0.55, 1.1, o, 1.1, 0.8);
    charge(t + 0.8, 1.9, [62, 69, 74], o, 1.9);
    for (let i = 0; i < 9; i++) {
      const z = t + 1.15 + i * 0.17 + Math.random() * 0.06;
      nz(z, 'highpass', 3000 + Math.random() * 3000, 1500, 0.06, 0.6, o, 1, Math.random() * 1.6 - 0.8);
      sweep(z, 'square', 2400 - i * 120, 700, 0.06, 0.07, o);
    }
  },
  // ジョグレス ③ 衝突: 大きな閃光と衝撃
  jogressCollide(t, o) {
    impact(t, [36, 48, 55, 60, 67], o, 1.3);
    INST.sub(t, 28, 1.2, o, 1.3);
    nz(t + 0.05, 'bandpass', 8000, 400, 0.9, 0.25, o, 0.8);
  },
  // 合体の結果が現れる（ジョグレス ④・デジクロス・アプ合体）: 魔法陣の鐘と金色の和音
  fusionReveal(t, o) {
    [76, 79, 83, 88, 91, 95, 100].forEach((m, i) => INST.bell(t + i * 0.06, m, 0.6, o, 0.9));
    INST.supersaw(t + 0.1, [64, 68, 71, 76, 80], 1.8, o, 1.3, { attack: 0.25, f0: 6000, f1: 3000, fdur: 1.8, sustain: 0.8, release: 1.0 });
    INST.sub(t + 0.1, 40, 1.4, o, 0.8);
    nz(t, 'highpass', 6000, 9000, 1.2, 0.06, o);
  },
  // デジクロス ② X字に交差しながら集まる（左右から交差する風切り＋上がる音）
  dxCross(t, o) {
    nz(t, 'bandpass', 600, 6000, 1.1, 0.9, o, 1.1, -0.7);
    nz(t + 0.05, 'bandpass', 600, 6000, 1.1, 0.9, o, 1.1, 0.7);
    charge(t, 1.1, [64, 71], o, 1.7);
  },
  // デジクロス ③ 合体: X に切り裂く音 → 衝撃
  dxBurst(t, o) {
    nz(t, 'highpass', 9000, 1500, 0.12, 0.5, o, 1, -0.6);
    nz(t + 0.06, 'highpass', 9000, 1500, 0.12, 0.5, o, 1, 0.6);
    impact(t + 0.1, [38, 50, 57, 62, 69], o, 1.1);
  },
  // アプ合体: カードが並ぶ（デジタルな「ポン」）→ 回って集まる → 合体
  apCard(t, o) { INST.glass(t, 88, 0.1, o, 3.2); INST.glass(t + 0.04, 95, 0.1, o, 2); INST.blip(t + 0.02, 2600, o, 3); },
  apConverge(t, o) {
    charge(t, 1.3, [62, 69], o, 1.9);
    for (let i = 0; i < 6; i++) nz(t + i * 0.2, 'bandpass', 800, 4000, 0.18, 0.55, o, 1.3, i % 2 ? 0.6 : -0.6);
  },
  apResult(t, o) { impact(t, [38, 50, 57, 62], o, 1); SFX.fusionReveal(t + 0.15, o); },
  // ===== バトルの押し合い（火花） =====
  // 12/9 作り直し: 高い「ガキン」をやめ、低い「ドゴッ」とぶつかる音＋本物に近い火花（ごく短いノイズの粒をばらばらに散らす）
  // ぶつかる（1・2回目）
  clashHit(t, o) { thud(t, o, 1); crackle(t + 0.01, 0.5, 34, 1.5, o); },
  // 3回目の大きな衝突
  clashBig(t, o) {
    thud(t, o, 1.5);
    INST.sub(t, 28, 0.9, o, 1.2);
    nz(t, 'lowpass', 2500, 120, 0.7, 0.35, o, 0.7);
    crackle(t + 0.01, 1.0, 70, 1.8, o);
  },
  // 押し合い: 低いうなり＋バチバチと鳴り続ける火花（約0.7秒。12/26 演出に合わせて短く）
  clashHold(t, o) {
    const d = 0.7;
    const g = envGain(t, 0.35, 0.08, 0.2, 0.75, d - 0.3, 0.3);
    const f = lp(t, 160, 160, 0, 1.5);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 7; const lg = ctx.createGain(); lg.gain.value = 0.12;
    lfo.connect(lg); lg.connect(g.gain); lfo.start(t); lfo.stop(t + d + 0.3);
    chain([noiseSrc(t, d + 0.3), f, g], o);
    // ジリジリ（高い帯域のこすれ）
    const sf = ctx.createBiquadFilter(); sf.type = 'bandpass'; sf.frequency.value = 5200; sf.Q.value = 0.6;
    chain([noiseSrc(t, d + 0.2), sf, envGain(t, 0.12, 0.05, 0.2, 0.7, d - 0.3, 0.25)], o);
    crackle(t, d, 50, 1.4, o);
  },
  // 負けたカードが吹き飛ばされる（発射の「ドン」と風切り）
  blowLaunch(t, o) {
    thud(t, o, 1.1);
    nz(t + 0.05, 'bandpass', 600, 3500, 0.55, 0.5, o, 1.0);
    crackle(t, 0.35, 20, 1.2, o);
  },
  // トラッシュに「スポッ」と入る（吸い込まれる音 → 短く音程が下がる「ポッ」→ 低い「トン」）
  trashIn(t, o) {
    nz(t, 'bandpass', 1500, 400, 0.13, 0.35, o, 1.2);
    const tp = t + 0.12;
    const p = osc('sine', 950, tp, tp + 0.12); p.frequency.exponentialRampToValueAtTime(230, tp + 0.05);
    chain([p, envGain(tp, 0.55, 0.002, 0.08, 0.0001, 0.01, 0.03)], o);
    const b = osc('sine', 120, tp + 0.01, tp + 0.25); b.frequency.exponentialRampToValueAtTime(55, tp + 0.15);
    chain([b, envGain(tp + 0.01, 0.5, 0.003, 0.18, 0.0001, 0.01, 0.04)], o);
  },
  // バトルの結果の表示
  resultWin(t, o) {
    [72, 76, 79, 84].forEach((m, i) => INST.supersaw(t + i * 0.06, [m], 0.1, o, 2.2, { f0: 7000, f1: 3000 }));
    INST.supersaw(t + 0.26, [72, 76, 79, 84], 0.5, o, 2, { f0: 7000, f1: 2500, sustain: 0.6, release: 0.4 });
    [88, 91, 96].forEach((m, i) => INST.glass(t + 0.3 + i * 0.05, m, 0.1, o, 2.2));
  },
  resultLose(t, o) {
    sweep(t, 'sawtooth', 300, 90, 0.5, 0.05, o);
    INST.supersaw(t + 0.05, [57, 60, 64], 0.6, o, 1.1, { attack: 0.02, f0: 1500, f1: 400, fdur: 0.6, sustain: 0.5, release: 0.4 });
    INST.sub(t, 33, 0.6, o, 0.9);
  },
  resultSave(t, o) { [84, 91, 96].forEach((m, i) => INST.bell(t + i * 0.05, m, 0.6, o, 1.9)); nz(t, 'highpass', 5000, 8000, 0.4, 0.16, o); },
  // デジタルゲートオープン: ためて、開く
  gate(t, o) {
    charge(t, 0.7, [62, 69, 74], o, 0.9);
    impact(t + 0.7, [38, 50, 57, 62, 69], o, 0.9);
    for (let i = 0; i < 10; i++) INST.glass(t + 0.75 + i * 0.06, [86, 90, 93, 98][i % 4], 0.1, o, 1.3, i % 2 ? 0.6 : -0.6);
  },
  hatch(t, o) { [0, 0.07, 0.14].forEach((d, i) => sweep(t + d, 'sine', 300 + i * 200, 900 + i * 300, 0.08, 0.1, o)); INST.glass(t + 0.2, 88, 0.2, o, 1.2); },
  block(t, o) { sweep(t, 'triangle', 1800, 1650, 0.35, 0.1, o); sweep(t, 'square', 2600, 2400, 0.15, 0.03, o); INST.kick(t, o, 0.7); nz(t, 'highpass', 4000, 4000, 0.25, 0.06, o); },
  failed(t, o) { sweep(t, 'square', 300, 160, 0.25, 0.06, o); },
};
let _lastSfx = {};
function sfx(name) {
  if (!ctx || ctx.state !== 'running' || !SFX[name]) return;
  // 同じ効果音が一度にいくつも重ならないようにする
  const now = ctx.currentTime;
  if (_lastSfx[name] && now - _lastSfx[name] < 0.06) return;
  _lastSfx[name] = now;
  try { SFX[name](now + 0.01, sfxBus); } catch (e) { console.warn('[sfx]', e); }
}

// ===== 画面ごとの曲 =====
const SCREEN_SONG = {
  'login-screen': 'title',
  'deck-start-screen': 'deck', 'deck-make-screen': 'deck', 'save-settings-screen': 'deck', 'save-finish-screen': 'deck',
  'battle-screen': 'battle',
  // 対戦の準備（オンライン・AI 対戦のデッキ選び・ルーム）
  'battle-mode-screen': 'prep', 'room-entrance-screen': 'prep', 'battle-lobby-screen': 'prep', 'battle-register-screen': 'prep', 'ai-battle-screen': 'prep',
};
// battleEnded: 勝敗が決まった（曲を止めてジングル）。secReady: セキュリティが配られた（配る前は0枚なので緊迫と判定しない）
let battleEnded = false, tense = false, secReady = false, lastTurn = 0, prevScreen = '', gateBattle = false;
function resetBattleWatch() { battleEnded = false; tense = false; secReady = false; lastTurn = 0; }
function activeScreenId() {
  const el = document.querySelector('.screen.active');
  return el ? el.id : '';
}
function songForScreen() {
  const id = activeScreenId();
  if (gateBattle && id !== 'battle-screen') return battleSongName();
  if (!id || id === '管理画面-screen' || /^admin|^tutorial-(flow|scenario)/.test(id)) return null;
  if (id === 'battle-screen') {
    if (battleEnded) return null;
    return tense ? 'tense' : battleSongName();
  }
  return SCREEN_SONG[id] || 'menu';
}
function refresh() {
  const id = activeScreenId();
  // 対戦画面に入り直したら新しい対戦として見る（ゲートオープンから鳴らしている対戦曲はそのまま続ける）
  if (id === 'battle-screen' && prevScreen !== 'battle-screen') { resetBattleWatch(); gateBattle = false; }
  prevScreen = id;
  const name = songForScreen();
  playSong(name);
  // 対戦の曲のときだけ下げる
  if (duck && ctx) duck.gain.setTargetAtTime(isBattleSong(name) ? BATTLE_DUCK : 1, ctx.currentTime, 0.3);
  updateButtonPlace();
}

// 対戦中のセキュリティを見て、緊迫の曲に切り替える
function watchBattle() {
  if (activeScreenId() !== 'battle-screen') return;
  const bs = window.bs || window._lastBattleState;
  if (!bs || !bs.player || !bs.ai) return;
  // ターンが戻った（同じ画面のまま次の対戦が始まった）
  const turn = Number(bs.turn) || 0;
  if (turn < lastTurn) { resetBattleWatch(); refresh(); }
  lastTurn = turn;
  if (battleEnded) return;
  const sp = (bs.player.security || []).length, sa = (bs.ai.security || []).length;
  if (!secReady) { if (sp >= 3 && sa >= 3) secReady = true; else return; }
  const low = Math.min(sp, sa);
  // どちらかのセキュリティが2枚以下で緊迫の曲、どちらも3枚以上に戻ったら通常の曲
  if (!tense && low <= 2) { tense = true; refresh(); }
  else if (tense && low >= 3) { tense = false; refresh(); }
}

// ===== 音量ボタン =====
let btn = null, panel = null, credit = null;
function buildUi() {
  if (btn) return;
  const style = document.createElement('style');
  style.textContent = `
  #dtcg-audio-btn{position:fixed;left:8px;bottom:8px;z-index:60000;width:34px;height:34px;border-radius:50%;border:1px solid #00fbff66;
    background:rgba(0,10,20,.75);color:#00fbff;font-size:16px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;
    box-shadow:0 0 8px rgba(0,251,255,.25);padding:0}
  #dtcg-audio-btn.in-battle{position:static;width:auto;height:auto;border-radius:6px;font-size:10px;padding:4px 10px;margin-left:10px;box-shadow:none;
    display:inline-flex;background:none;border-color:#00fbff55;color:#00fbffbb}
  #dtcg-audio-panel{position:fixed;left:8px;bottom:50px;z-index:60001;background:rgba(0,12,24,.96);border:1px solid #00fbff66;border-radius:10px;
    padding:12px 14px;color:#cfefff;font-size:12px;width:220px;box-shadow:0 0 16px rgba(0,251,255,.25);display:none}
  #dtcg-bgm-credit{position:fixed;right:8px;bottom:6px;z-index:59999;font-size:10px;color:#7fa9b8;opacity:.8;display:none}
  #dtcg-bgm-credit a{color:#7fdfff;text-decoration:none}
  #dtcg-audio-panel label{display:block;margin:6px 0 2px}
  #dtcg-audio-panel input[type=range]{width:100%}
  #dtcg-audio-panel .row{display:flex;gap:8px;margin-top:10px}
  #dtcg-audio-panel button{flex:1;padding:6px;border-radius:6px;border:1px solid #00fbff66;background:#001a26;color:#00fbff;cursor:pointer;font-size:12px}`;
  document.head.appendChild(style);
  btn = document.createElement('button');
  btn.id = 'dtcg-audio-btn'; btn.type = 'button'; btn.title = '音楽・効果音';
  btn.addEventListener('click', (e) => { e.stopPropagation(); togglePanel(); });
  panel = document.createElement('div');
  panel.id = 'dtcg-audio-panel';
  panel.innerHTML = `
    <div style="font-weight:bold;color:#00fbff;margin-bottom:4px">🎵 サウンド設定</div>
    <label>BGM <span id="dtcg-bgm-v"></span></label><input type="range" id="dtcg-bgm" min="0" max="100">
    <label>効果音 <span id="dtcg-sfx-v"></span></label><input type="range" id="dtcg-sfx" min="0" max="100">
    <div class="row"><button type="button" id="dtcg-mute"></button><button type="button" id="dtcg-close">閉じる</button></div>
    <div style="margin-top:10px;font-size:10px;color:#8fb8c8;line-height:1.5">BGM: フリーBGM・音楽素材MusMus<br><a href="https://musmus.main.jp" target="_blank" rel="noopener" style="color:#00fbff">https://musmus.main.jp</a></div>`;
  panel.addEventListener('click', (e) => e.stopPropagation());
  document.body.appendChild(btn); document.body.appendChild(panel);
  credit = document.createElement('div');
  credit.id = 'dtcg-bgm-credit';
  credit.innerHTML = 'BGM: <a href="https://musmus.main.jp" target="_blank" rel="noopener">フリーBGM・音楽素材MusMus</a>';
  document.body.appendChild(credit);
  const bgm = panel.querySelector('#dtcg-bgm'), se = panel.querySelector('#dtcg-sfx');
  bgm.value = Math.round(settings.bgm * 100); se.value = Math.round(settings.sfx * 100);
  bgm.addEventListener('input', () => { settings.bgm = bgm.value / 100; saveSettings(); applyVolumes(); syncUi(); });
  se.addEventListener('input', () => { settings.sfx = se.value / 100; saveSettings(); applyVolumes(); syncUi(); });
  se.addEventListener('change', () => sfx('effect'));
  panel.querySelector('#dtcg-mute').addEventListener('click', () => { settings.muted = !settings.muted; saveSettings(); applyVolumes(); syncUi(); });
  panel.querySelector('#dtcg-close').addEventListener('click', () => togglePanel(false));
  document.addEventListener('click', () => togglePanel(false));
  syncUi(); updateButtonPlace();
}
function syncUi() {
  if (!btn) return;
  const icon = settings.muted ? '🔇' : '🔊';
  btn.textContent = btn.classList.contains('in-battle') ? icon + ' サウンド' : icon;
  panel.querySelector('#dtcg-bgm-v').textContent = Math.round(settings.bgm * 100);
  panel.querySelector('#dtcg-sfx-v').textContent = Math.round(settings.sfx * 100);
  panel.querySelector('#dtcg-mute').textContent = settings.muted ? '🔊 音を出す' : '🔇 ミュート';
}
function togglePanel(force) {
  if (!panel) return;
  const show = force === undefined ? panel.style.display !== 'block' : force;
  panel.style.display = show ? 'block' : 'none';
}
// 対戦画面では下の「投了／ゲートを出る」の並びに置く（盤面に重ならないように）
function updateButtonPlace() {
  if (!btn) return;
  const inBattle = activeScreenId() === 'battle-screen';
  if (credit) credit.style.display = ['login-screen', 'top-menu-screen'].includes(activeScreenId()) ? 'block' : 'none';
  const exitBtn = document.getElementById('exit-gate-btn');
  if (inBattle && exitBtn && exitBtn.parentElement) {
    if (btn.parentElement !== exitBtn.parentElement) exitBtn.parentElement.appendChild(btn);
    btn.classList.add('in-battle');
  } else {
    if (btn.parentElement !== document.body) document.body.insertBefore(btn, panel);
    btn.classList.remove('in-battle');
  }
  syncUi();
}

// ===== 起動 =====
let _primed = false;
function primeFiles() {
  if (_primed || !ctx) return;
  _primed = true;
  Object.values(SONGS).forEach((sg) => {
    if (!sg.file) return;
    const ft = fileTrack(sg.file);
    if (cur && cur.file === ft) return;
    ft.el.muted = true;
    const p = ft.el.play();
    const stop = () => { if (!(cur && cur.file === ft)) { try { ft.el.pause(); } catch (_) {} } ft.el.muted = false; };
    if (p && p.then) p.then(stop, stop); else stop();
  });
}
function unlock() {
  if (!ensureCtx()) return;
  primeFiles();
  if (ctx.state !== 'running') ctx.resume().then(() => refresh()).catch(() => {});
  else refresh();
}
function init() {
  buildUi();
  ['pointerdown', 'touchend', 'keydown'].forEach((ev) => document.addEventListener(ev, unlock, { capture: true, passive: true }));
  // 画面の切り替え（.screen の active）を見る
  const obs = new MutationObserver(() => refresh());
  const watchScreens = () => document.querySelectorAll('.screen').forEach((s) => { if (!s._dtcgObs) { s._dtcgObs = true; obs.observe(s, { attributes: true, attributeFilter: ['class'] }); } });
  watchScreens();
  // 画面の HTML はあとから読み込まれるので、増えた .screen も見る
  new MutationObserver(() => watchScreens()).observe(document.body, { childList: true, subtree: true });
  setInterval(watchBattle, 700);
  document.addEventListener('visibilitychange', () => {
    if (!ctx) return;
    if (document.hidden) { ctx.suspend().catch(() => {}); if (cur && cur.file) { try { cur.file.el.pause(); } catch (_) {} } }
    else ctx.resume().then(() => { if (cur) { cur.nextTime = ctx.currentTime + 0.05; if (cur.file) { const p = cur.file.el.play(); if (p && p.catch) p.catch(() => {}); } } }).catch(() => {});
  });
}

window._sfx = sfx;
// 勝敗が決まったら対戦の曲を止めてジングル
// 「デジタルゲートオープン」の演出の頭で呼ぶ: 対戦曲に切り替え、ゲートの効果音
window._audioBattleStart = () => {
  resetBattleWatch(); gateBattle = true;
  // 新しい対戦は対戦曲の頭から
  ['battle', 'battleNovice', 'battleMaster'].forEach((k) => { const sg = SONGS[k]; if (ctx && sg && sg.file && _fileEls[sg.file]) { try { _fileEls[sg.file].el.currentTime = 0; } catch (_) {} } });
  setTimeout(() => { gateBattle = false; }, 30000);
  refresh(); sfx('gate');
};
window._audioGameEnd = (type) => {
  battleEnded = true;
  // 勝敗のジングルは下げずに鳴らす
  if (duck && ctx) duck.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
  playJingle(type === 'victory' ? 'victory' : 'defeat');
};
window._audio = { playSong, sfx, settings, refresh, renderOffline, state: () => ({ ctx: ctx && ctx.state, song: cur && cur.name, tense, battleEnded, jingle: jinglePlaying, duck: duck ? Math.round(duck.gain.value * 100) / 100 : null, filePos: cur && cur.file ? (cur.file.el.paused ? 'paused' : Math.round(cur.file.el.currentTime * 10) / 10) : null }) };

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
