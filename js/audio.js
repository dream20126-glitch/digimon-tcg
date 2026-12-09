// ===== ゲームの音楽・効果音（2026-12-09）=====
// 曲も効果音も Web Audio でその場で鳴らす（音声ファイルなし・オリジナル）。
//  - 画面（.screen.active）に合わせて BGM を切り替える: タイトル / メニュー / デッキ作成 / 対戦
//  - 対戦中、どちらかのセキュリティが1枚以下になったら緊迫の曲に（3枚以上に戻ったら通常の曲に）
//  - 効果音は window._sfx('play') のように各演出の頭で呼ぶ
//  - 音量・ミュートは画面の 🔊 ボタンで変えられる（端末に保存）
// ブラウザは操作の前に音を鳴らせないので、最初のタップ／キー入力で鳴り始める。
// 12/9 2回目: ボタンの音は無し。タイトル＝デジタル空間、メニュー＝カードバトル、対戦＝白熱。残響（リバーブ）と
// 厚い音（スーパーソウ）を足し、進化・登場・消滅等の効果音を作り直し、ドローに「シュッ」を付けた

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
  // メニュー: 参考（MusMus「dear Dragon」: 144BPM前後・Gマイナー・4つ打ち・少し明るめ・だんだん盛り上がる）の雰囲気で書き下ろし
  // Aメロ8（ベルのモチーフ・アルペジオ。後半から手拍子）→ サビ8（勇ましいリード・クラッシュ）
  menu: {
    bpm: 144, bars: 16,
    chords: [[43, [55, 58, 62]], [39, [55, 58, 63]], [34, [58, 62, 65]], [41, [57, 60, 65]], [43, [55, 58, 62]], [39, [55, 58, 63]], [36, [55, 60, 63]], [38, [54, 57, 62]],
             [43, [55, 58, 62]], [39, [55, 58, 63]], [34, [58, 62, 65]], [41, [57, 60, 65]], [43, [55, 58, 62]], [39, [55, 58, 63]], [36, [55, 60, 63]], [38, [54, 57, 62]]],
    lead: [
      [[0, 79, 4], [6, 82, 2], [8, 86, 8]], [[0, 84, 8], [8, 82, 8]], [[0, 82, 4], [6, 86, 2], [8, 89, 8]], [[0, 84, 16]],
      [[0, 79, 4], [6, 82, 2], [8, 86, 8]], [[0, 87, 8], [8, 86, 8]], [[0, 84, 4], [4, 82, 4], [8, 79, 8]], [[0, 78, 16]],
      [[0, 74, 8], [8, 79, 8]], [[0, 82, 8], [8, 79, 4], [12, 77, 4]], [[0, 77, 6], [6, 74, 2], [8, 70, 8]], [[0, 72, 8], [8, 74, 4], [12, 77, 4]],
      [[0, 79, 8], [8, 82, 4], [12, 84, 4]], [[0, 86, 8], [8, 84, 4], [12, 82, 4]], [[0, 84, 6], [6, 82, 2], [8, 79, 8]], [[0, 78, 8], [8, 81, 4], [12, 74, 4]],
    ],
    pad: true,
    sections: [
      { from: 0, to: 7, leadInst: 'bell', leadVel: 1.1,
        arp: { pat: [0, 1, 2, 3, 2, 1, 3, 2], every: 1, oct: 12, inst: 'pluck', vel: 1.1 },
        bass: { pat: 'x...x...x...x...', inst: 'bass', len: 3 },
        drums: { kick: 'x...x...x...x...', hat: '..x...x...x...x.' } },
      { from: 8, to: 15, leadInst: 'lead', leadVel: 1.1,
        arp: { pat: [0, 1, 2, 3, 2, 1, 3, 2], every: 1, oct: 12, inst: 'pluck', vel: 1.2 },
        stab: { pat: 'x..x..x...x..x..', vel: 0.7, f0: 4500, f1: 1200 },
        bass: { pat: 'x.o.x.o.x.o.x.o.', inst: 'bass' },
        drums: { kick: 'x...x...x...x...', clap: '....x.......x...', hat: 'x.x.x.x.x.x.x.x.', ohat: '..x...x...x...x.' } },
    ],
    fills: { 4: { clap: '....x.......x...' }, 5: { clap: '....x.......x...' }, 6: { clap: '....x.......x...' }, 7: { clap: '....x...x.x.x.xx' }, 15: { snare: '........x.x.xxxx' } },
    crashBar: [8, 12], riserBar: [7, 15], subBar: [8], drumVel: 0.85, bassVel: 0.3, kickVel: 0.45, subVel: 0.35, padVel: 0.8, toneOct: 12, level: 1.35,
  },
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
  // 対戦: 白熱のバトルロック（参考: 232BPM前後・Gマイナー付近・ひずんだギターの壁・走るベース。メロディと和音はオリジナル）
  // 24小節＝Aメロ8（刻み）→ サビ8（伸ばすコード・高いメロディ）→ 間奏8（ハーフテンポ・デジタルなアルペジオ・最後に盛り上げ）
  battle: {
    bpm: 232, bars: 24,
    chords: [[43, [55, 58, 62]], [43, [55, 58, 62]], [39, [55, 58, 63]], [41, [57, 60, 65]], [43, [55, 58, 62]], [43, [55, 58, 62]], [39, [55, 58, 63]], [38, [54, 57, 62]],
             [39, [55, 58, 63]], [41, [57, 60, 65]], [38, [54, 57, 62]], [43, [55, 58, 62]], [39, [55, 58, 63]], [41, [57, 60, 65]], [36, [55, 60, 63]], [38, [54, 57, 62]],
             [43, [55, 58, 62]], [43, [55, 58, 62]], [39, [55, 58, 63]], [39, [55, 58, 63]], [36, [55, 60, 63]], [36, [55, 60, 63]], [38, [54, 57, 62]], [38, [54, 57, 62]]],
    lead: [
      [[0, 74, 4], [4, 72, 2], [6, 70, 2], [8, 74, 6], [14, 77, 2]], [[0, 79, 6], [6, 77, 2], [8, 74, 8]],
      [[0, 75, 4], [4, 74, 2], [6, 72, 2], [8, 70, 4], [12, 72, 4]], [[0, 72, 8], [8, 74, 4], [12, 77, 4]],
      [[0, 74, 4], [4, 72, 2], [6, 70, 2], [8, 74, 6], [14, 79, 2]], [[0, 82, 6], [6, 81, 2], [8, 79, 8]],
      [[0, 79, 4], [4, 77, 2], [6, 75, 2], [8, 74, 4], [12, 72, 4]], [[0, 74, 8], [8, 78, 4], [12, 81, 4]],
      [[0, 82, 8], [8, 79, 4], [12, 82, 4]], [[0, 84, 8], [8, 81, 4], [12, 77, 4]],
      [[0, 81, 6], [6, 78, 2], [8, 74, 8]], [[0, 79, 12], [12, 82, 4]],
      [[0, 86, 8], [8, 84, 4], [12, 82, 4]], [[0, 84, 8], [8, 81, 4], [12, 84, 4]],
      [[0, 87, 6], [6, 86, 2], [8, 84, 4], [12, 82, 4]], [[0, 81, 8], [8, 78, 8]],
      [], [], [], [], [[0, 79, 8], [8, 75, 8]], [[0, 84, 8], [8, 82, 8]], [[0, 81, 16]], [[0, 86, 8], [8, 90, 8]],
    ],
    leadInst: 'lead', leadVel: 1.1, bassVel: 0.42, kickVel: 0.7, subVel: 0.45, guitarLevel: 0.5,
    sections: [
      { from: 0, to: 7, guitar: { pat: 'X.x.x.x.x.x.x.x.', len: 2 }, bass: { pat: 'x.x.x.x.x.x.x.x.', inst: 'bass' },
        drums: { kick: 'x.....x.x.....x.', snare: '....x.......x...', hat: 'x.x.x.x.x.x.x.x.' } },
      { from: 8, to: 15, guitar: { pat: 'X.......X.....x.', len: 7 }, bass: { pat: 'x.x.x.x.x.x.x.x.', inst: 'bass' },
        arp: { pat: [0, 1, 2, 3], every: 2, oct: 24, inst: 'glass', vel: 0.8 },
        drums: { kick: 'x...x...x...x...', snare: '....x.......x...', ohat: 'x.x.x.x.x.x.x.x.' } },
      { from: 16, to: 23, guitar: { pat: 'X...............', len: 15 }, bass: { pat: 'x.......x.......', inst: 'bass', len: 6 },
        arp: { pat: [0, 2, 1, 3, 2, 0, 3, 1], every: 1, oct: 24, inst: 'glass', vel: 1 },
        drums: { kick: 'x.........x.....', snare: '........x.......', hat: 'x...x...x...x...' } },
    ],
    fills: { 7: { snare: '....x.....xxxxxx' }, 15: { snare: '....x...x.x.xxxx', tom: '' }, 22: { tom: '........x.x.x.x.' }, 23: { snare: 'x.x.x.x.xxxxxxxx' } },
    crashBar: [0, 8, 10, 12, 14, 16], riserBar: [23], subBar: [0, 8, 16],
  },
  // 対戦・緊迫: 同じロックで、暗く速く（刻みとツーバスが止まらない）
  tense: {
    bpm: 240, bars: 8,
    chords: [[43, [55, 58, 62]], [44, [56, 60, 63]], [43, [55, 58, 62]], [42, [54, 57, 60]],
             [39, [55, 58, 63]], [38, [54, 57, 62]], [39, [55, 58, 63]], [38, [54, 57, 62]]],
    lead: [
      [[0, 67, 2], [2, 74, 2], [4, 75, 2], [6, 74, 2], [8, 67, 2], [10, 74, 2], [12, 75, 2], [14, 77, 2]],
      [[0, 68, 2], [2, 75, 2], [4, 79, 4], [8, 75, 2], [10, 72, 2], [12, 68, 4]],
      [[0, 67, 2], [2, 74, 2], [4, 75, 2], [6, 74, 2], [8, 67, 2], [10, 74, 2], [12, 75, 2], [14, 77, 2]],
      [[0, 66, 4], [4, 69, 4], [8, 72, 4], [12, 78, 4]],
      [[0, 75, 6], [6, 74, 2], [8, 75, 4], [12, 79, 4]], [[0, 78, 6], [6, 74, 2], [8, 69, 4], [12, 66, 4]],
      [[0, 79, 4], [4, 82, 4], [8, 79, 2], [10, 75, 2], [12, 79, 4]], [[0, 78, 4], [4, 74, 4], [8, 78, 4], [12, 81, 4]],
    ],
    leadInst: 'lead', leadVel: 1.1, bassVel: 0.42, kickVel: 0.7, subVel: 0.45, guitarLevel: 0.5,
    guitar: { pat: 'X.x.x.x.x.x.x.x.', len: 2 },
    bass: { pat: 'x.x.x.x.x.x.x.x.', inst: 'bass' },
    arp: { pat: [0, 3, 1, 3, 2, 3, 1, 3], every: 1, oct: 24, inst: 'glass', vel: 0.7 },
    pad: true,
    drums: { kick: 'x.x.x.x.x.x.x.x.', snare: '....x.......x...', ohat: 'x...x...x...x...' },
    fills: { 3: { tom: '........x.x.xxxx' }, 7: { snare: '....x...x.x.xxxx' } },
    crashBar: [0, 2, 4, 6], riserBar: [7], subBar: [0, 4],
  },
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
  const el = new Audio(); el.src = url; el.loop = true; el.preload = 'auto'; el.crossOrigin = 'anonymous';
  el.setAttribute('playsinline', '');
  const node = ctx.createMediaElementSource(el);
  const g = ctx.createGain(); node.connect(g);
  _fileEls[url] = { el, g };
  return _fileEls[url];
}
function playSong(name) {
  if (!ctx || ctx.state !== 'running' || jinglePlaying) return;
  if (cur && cur.name === name) return;
  const battleSwap = cur && (cur.name === 'battle' || cur.name === 'tense') && (name === 'battle' || name === 'tense');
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
    try { ft.el.currentTime = 0; } catch (_) {}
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
const SFX = {
  // カードを引く「シュッ」
  draw(t, o) {
    nz(t, 'bandpass', 700, 4800, 0.09, 0.7, o, 1.2, -0.3);
    nz(t + 0.07, 'bandpass', 4800, 1800, 0.11, 0.45, o, 1.2, 0.3);
    nz(t + 0.17, 'highpass', 5000, 5000, 0.025, 0.15, o);
  },
  // 登場: データが集まって実体化する
  play(t, o) {
    charge(t, 0.35, [64, 71], o, 0.6);
    [76, 79, 83, 88, 91].forEach((m, i) => INST.glass(t + 0.05 + i * 0.05, m, 0.1, o, 1.6, i % 2 ? 0.4 : -0.4));
    impact(t + 0.35, [52, 59, 64], o, 0.55);
  },
  // 進化: ためて、一気に決める
  evolve(t, o) {
    charge(t, 0.95, [64, 71, 76], o, 1.1);
    for (let i = 0; i < 8; i++) INST.glass(t + 0.3 + i * 0.08, 72 + i * 3, 0.08, o, 0.9 + i * 0.1, i % 2 ? 0.5 : -0.5);
    impact(t + 0.95, [40, 52, 59, 64, 71], o, 1.1);
    [88, 91, 95, 100].forEach((m, i) => INST.bell(t + 1.0 + i * 0.06, m, 0.5, o, 0.9));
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
  clash(t, o) { impact(t, [40, 47, 52], o, 1); },
  // 消滅: データが崩れて消える
  destroy(t, o) {
    for (let i = 0; i < 9; i++) INST.blip(t + i * 0.035, 1600 - i * 150 + Math.random() * 200, o, 2.2, Math.random() * 1.2 - 0.6);
    nz(t + 0.05, 'lowpass', 7000, 150, 0.7, 0.22, o, 1);
    const s = osc('sawtooth', 420, t, t + 0.6); s.frequency.exponentialRampToValueAtTime(40, t + 0.55);
    chain([s, lp(t, 3000, 200, 0.5, 4), envGain(t, 0.08, 0.005, 0.55, 0.0001, 0.01, 0.05)], o);
    INST.sub(t + 0.05, 31, 0.6, o, 1);
  },
  turn(t, o) {
    INST.supersaw(t, [64, 71, 76], 0.14, o, 1.3, { f0: 6000, f1: 2500 });
    INST.supersaw(t + 0.16, [66, 73, 78], 0.5, o, 1.4, { f0: 7000, f1: 1800, sustain: 0.6, release: 0.4 });
    INST.kick(t + 0.16, o, 0.7);
  },
  // デジタルゲートオープン: ためて、開く
  gate(t, o) {
    charge(t, 0.7, [62, 69, 74], o, 0.9);
    impact(t + 0.7, [38, 50, 57, 62, 69], o, 0.9);
    for (let i = 0; i < 10; i++) INST.glass(t + 0.75 + i * 0.06, [86, 90, 93, 98][i % 4], 0.1, o, 1.3, i % 2 ? 0.6 : -0.6);
  },
  phase(t, o) { sweep(t, 'sine', 880, 1320, 0.08, 0.05, o); },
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
  if (gateBattle && id !== 'battle-screen') return 'battle';
  if (!id || id === '管理画面-screen' || /^admin|^tutorial-(flow|scenario)/.test(id)) return null;
  if (id === 'battle-screen') {
    if (battleEnded) return null;
    return tense ? 'tense' : 'battle';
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
  if (duck && ctx) duck.gain.setTargetAtTime((name === 'battle' || name === 'tense') ? BATTLE_DUCK : 1, ctx.currentTime, 0.3);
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
  if (!tense && low <= 1) { tense = true; refresh(); }
  else if (tense && low >= 3) { tense = false; refresh(); }
}

// ===== 音量ボタン =====
let btn = null, panel = null;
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
    <div class="row"><button type="button" id="dtcg-mute"></button><button type="button" id="dtcg-close">閉じる</button></div>`;
  panel.addEventListener('click', (e) => e.stopPropagation());
  document.body.appendChild(btn); document.body.appendChild(panel);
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
function unlock() {
  if (!ensureCtx()) return;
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
  setTimeout(() => { gateBattle = false; }, 30000);
  refresh(); sfx('gate');
};
window._audioGameEnd = (type) => {
  battleEnded = true;
  // 勝敗のジングルは下げずに鳴らす
  if (duck && ctx) duck.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
  playJingle(type === 'victory' ? 'victory' : 'defeat');
};
window._audio = { playSong, sfx, settings, refresh, renderOffline, state: () => ({ ctx: ctx && ctx.state, song: cur && cur.name, tense, battleEnded, jingle: jinglePlaying, duck: duck ? Math.round(duck.gain.value * 100) / 100 : null }) };

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
