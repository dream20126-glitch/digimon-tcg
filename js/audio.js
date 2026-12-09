// ===== ゲームの音楽・効果音（2026-12-09）=====
// 曲も効果音も Web Audio でその場で鳴らす（音声ファイルなし・オリジナル）。
//  - 画面（.screen.active）に合わせて BGM を切り替える: タイトル / メニュー / デッキ作成 / 対戦
//  - 対戦中、どちらかのセキュリティが1枚以下になったら緊迫の曲に（3枚以上に戻ったら通常の曲に）
//  - 効果音は window._sfx('play') のように各演出の頭で呼ぶ
//  - 音量・ミュートは画面の 🔊 ボタンで変えられる（端末に保存）
// ブラウザは操作の前に音を鳴らせないので、最初のタップ／キー入力で鳴り始める。

const STORE_KEY = 'dtcg-audio-v1';
const settings = (() => {
  const d = { bgm: 0.45, sfx: 0.7, muted: false };
  try { return Object.assign(d, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch (_) { return d; }
})();
function saveSettings() { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (_) {} }

let ctx = null, master = null, musicBus = null, sfxBus = null, noiseBuf = null;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

function ensureCtx() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14; comp.ratio.value = 4; comp.attack.value = 0.005; comp.release.value = 0.2;
  master = ctx.createGain(); master.gain.value = settings.muted ? 0 : 1;
  musicBus = ctx.createGain(); musicBus.gain.value = settings.bgm;
  sfxBus = ctx.createGain(); sfxBus.gain.value = settings.sfx;
  musicBus.connect(master); sfxBus.connect(master); master.connect(comp); comp.connect(ctx.destination);
  noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return ctx;
}
function applyVolumes() {
  if (!ctx) return;
  const t = ctx.currentTime;
  master.gain.setTargetAtTime(settings.muted ? 0 : 1, t, 0.05);
  musicBus.gain.setTargetAtTime(settings.bgm, t, 0.05);
  sfxBus.gain.setTargetAtTime(settings.sfx, t, 0.05);
}

// ===== 音源 =====
function envGain(t, peak, a, d, s, hold, r) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + a);
  g.gain.linearRampToValueAtTime(peak * s, t + a + d);
  g.gain.setValueAtTime(peak * s, t + Math.max(a + d, hold));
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
  if (!ctx.createStereoPanner) return null;
  const n = ctx.createStereoPanner(); n.pan.value = p; return n;
}
function chain(nodes, dest) {
  const list = nodes.filter(Boolean);
  for (let i = 0; i < list.length - 1; i++) list[i].connect(list[i + 1]);
  list[list.length - 1].connect(dest);
  return list[0];
}

// 楽器（out＝つなぐ先のゲイン）
const INST = {
  lead(t, m, dur, out, vel = 1) {
    const end = t + dur;
    const g = envGain(t, 0.11 * vel, 0.01, 0.08, 0.7, dur, 0.1);
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 2;
    f.frequency.setValueAtTime(1200, t); f.frequency.linearRampToValueAtTime(3200, t + 0.04); f.frequency.exponentialRampToValueAtTime(1800, t + 0.3);
    const o1 = osc('sawtooth', mtof(m), t, end + 0.1, -6), o2 = osc('square', mtof(m), t, end + 0.1, 7);
    o1.connect(f); o2.connect(f);
    // 長い音には少しビブラート（デジタルなリード）
    if (dur > 0.3) {
      const lfo = ctx.createOscillator(); lfo.frequency.value = 5.5;
      const lg = ctx.createGain(); lg.gain.setValueAtTime(0, t); lg.gain.linearRampToValueAtTime(14, t + 0.35);
      lfo.connect(lg); lg.connect(o1.detune); lg.connect(o2.detune);
      lfo.start(t); lfo.stop(end + 0.15);
    }
    chain([f, g], out);
  },
  pluck(t, m, dur, out, vel = 1, pan = 0) {
    const g = envGain(t, 0.055 * vel, 0.003, 0.12, 0.0001, 0.01, 0.05);
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 4;
    f.frequency.setValueAtTime(3500, t); f.frequency.exponentialRampToValueAtTime(500, t + 0.15);
    osc('square', mtof(m), t, t + 0.2).connect(f);
    chain([f, g, panner(pan)], out);
  },
  bass(t, m, dur, out, vel = 1) {
    const end = t + dur;
    const g = envGain(t, 0.2 * vel, 0.004, 0.08, 0.6, dur * 0.9, 0.05);
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 5;
    f.frequency.setValueAtTime(900, t); f.frequency.exponentialRampToValueAtTime(260, t + 0.12);
    osc('sawtooth', mtof(m), t, end).connect(f);
    const sub = osc('sine', mtof(m), t, end);
    const sg = ctx.createGain(); sg.gain.value = 0.7; sub.connect(sg); sg.connect(g);
    chain([f, g], out);
  },
  pad(t, notes, dur, out, vel = 1) {
    const g = envGain(t, 0.035 * vel, 0.5, 0.2, 0.9, dur, 0.8);
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1100; f.Q.value = 0.7;
    notes.forEach((m) => { osc('sawtooth', mtof(m), t, t + dur + 0.9, -9).connect(f); osc('sawtooth', mtof(m), t, t + dur + 0.9, 9).connect(f); });
    chain([f, g], out);
  },
  bell(t, m, dur, out, vel = 1) {
    const g = envGain(t, 0.09 * vel, 0.003, 0.6, 0.0001, 0.01, 0.6);
    const car = osc('sine', mtof(m), t, t + 1.4);
    const mod = osc('sine', mtof(m) * 3.5, t, t + 1.4);
    const mg = ctx.createGain(); mg.gain.setValueAtTime(mtof(m) * 1.5, t); mg.gain.exponentialRampToValueAtTime(1, t + 0.8);
    mod.connect(mg); mg.connect(car.frequency);
    chain([car, g], out);
  },
  kick(t, out, vel = 1) {
    const o = osc('sine', 150, t, t + 0.3);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    const g = envGain(t, 0.55 * vel, 0.002, 0.25, 0.0001, 0.01, 0.05);
    chain([o, g], out);
  },
  snare(t, out, vel = 1) {
    const n = ctx.createBufferSource(); n.buffer = noiseBuf; n.start(t, Math.random() * 0.5); n.stop(t + 0.2);
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1900; f.Q.value = 0.8;
    const g = envGain(t, 0.22 * vel, 0.001, 0.14, 0.0001, 0.01, 0.03);
    chain([n, f, g], out);
    const o = osc('triangle', 190, t, t + 0.1); o.frequency.exponentialRampToValueAtTime(120, t + 0.08);
    const og = envGain(t, 0.12 * vel, 0.001, 0.07, 0.0001, 0.01, 0.02);
    chain([o, og], out);
  },
  hat(t, out, vel = 1, open = false) {
    const n = ctx.createBufferSource(); n.buffer = noiseBuf; n.start(t, Math.random() * 0.5); n.stop(t + (open ? 0.3 : 0.06));
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7500;
    const g = envGain(t, 0.06 * vel, 0.001, open ? 0.22 : 0.035, 0.0001, 0.01, 0.02);
    chain([n, f, g], out);
  },
  crash(t, out, vel = 1) {
    const n = ctx.createBufferSource(); n.buffer = noiseBuf; n.loop = true; n.start(t); n.stop(t + 1.6);
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 4500;
    const g = envGain(t, 0.09 * vel, 0.002, 1.4, 0.0001, 0.01, 0.1);
    chain([n, f, g], out);
  },
  tom(t, out, vel = 1, base = 200) {
    const o = osc('sine', base, t, t + 0.3); o.frequency.exponentialRampToValueAtTime(base * 0.45, t + 0.2);
    const g = envGain(t, 0.3 * vel, 0.002, 0.22, 0.0001, 0.01, 0.04);
    chain([o, g], out);
  },
};

// ===== 曲 =====
// chords: 1小節ごとの和音（midi）。lead: 小節ごとの [開始16分, midi, 長さ16分]。drums: 16文字（x=鳴らす X=強く）
const C = (...n) => n;
const SONGS = {
  // タイトル: Aマイナー、壮大に始まるデジタル空間
  title: {
    bpm: 118, bars: 8,
    chords: [C(57, 60, 64), C(53, 57, 60), C(60, 64, 67), C(55, 59, 62), C(57, 60, 64), C(53, 57, 60), C(55, 59, 62), C(52, 56, 59)],
    lead: [
      [[0, 69, 4], [4, 72, 4], [8, 76, 6], [14, 74, 2]], [[0, 72, 4], [4, 69, 4], [8, 65, 8]],
      [[0, 67, 4], [4, 72, 4], [8, 76, 4], [12, 79, 4]], [[0, 79, 8], [8, 77, 4], [12, 74, 4]],
      [[0, 81, 6], [6, 79, 2], [8, 76, 4], [12, 72, 4]], [[0, 77, 6], [6, 76, 2], [8, 72, 4], [12, 69, 4]],
      [[0, 71, 4], [4, 74, 4], [8, 79, 4], [12, 83, 4]], [[0, 80, 8], [8, 76, 4], [12, 71, 4]],
    ],
    leadInst: 'lead', arp: [0, 1, 2, 3, 2, 1, 2, 3], arpOct: 12, arpEvery: 2, bassPat: 'x.......x.x.....', pad: true,
    drums: { kick: 'x.........x.....', snare: '........x.......', hat: '..x...x...x...x.' }, crashBar: [0],
  },
  // メニュー: 明るめで落ち着いた電子音
  menu: {
    bpm: 100, bars: 8,
    chords: [C(65, 69, 72, 76), C(67, 71, 74), C(64, 67, 71, 74), C(57, 60, 64, 67), C(62, 65, 69, 72), C(67, 71, 74, 77), C(60, 64, 67, 71), C(60, 64, 67)],
    lead: [
      [[0, 76, 4], [6, 79, 2], [8, 81, 8]], [[0, 79, 6], [6, 74, 2], [8, 71, 8]],
      [[0, 74, 4], [4, 76, 4], [8, 79, 8]], [[0, 76, 12]],
      [[0, 77, 4], [4, 81, 4], [8, 84, 8]], [[0, 83, 6], [6, 79, 2], [8, 74, 8]],
      [[0, 76, 4], [4, 79, 4], [8, 83, 8]], [[0, 84, 12]],
    ],
    leadInst: 'bell', arp: [0, 2, 1, 3], arpOct: 0, arpEvery: 2, bassPat: 'x.....x.x.......', pad: true,
    drums: { kick: 'x.......x.......', snare: '....x.......x...', hat: 'x.x.x.x.x.x.x.x.' }, drumVel: 0.55,
  },
  // デッキ作成: 考えごと用のゆったりした曲
  deck: {
    bpm: 88, bars: 4,
    chords: [C(62, 65, 69, 72), C(67, 71, 74, 77), C(60, 64, 67, 71), C(57, 60, 64, 67)],
    lead: [[[8, 81, 4], [12, 79, 4]], [[0, 77, 8]], [[8, 76, 4], [12, 74, 4]], [[0, 72, 8]]],
    leadInst: 'bell', leadVel: 0.7, arp: [0, 1, 2, 3, 1, 2], arpOct: 0, arpEvery: 2, bassPat: 'x.......x.......', pad: true,
    drums: { kick: 'x.........x.....', snare: '........x.......', hat: '..x...x...x...x.' }, drumVel: 0.45,
  },
  // 対戦: Eマイナーで走る曲
  battle: {
    bpm: 140, bars: 8,
    chords: [C(64, 67, 71), C(60, 64, 67), C(62, 66, 69), C(59, 63, 66), C(64, 67, 71), C(60, 64, 67), C(57, 60, 64), C(59, 63, 66)],
    lead: [
      [[0, 76, 3], [3, 79, 3], [6, 83, 2], [8, 81, 4], [12, 79, 2], [14, 78, 2]], [[0, 76, 6], [6, 72, 2], [8, 76, 2], [10, 79, 2], [12, 84, 4]],
      [[0, 81, 3], [3, 78, 3], [6, 74, 2], [8, 78, 2], [10, 81, 2], [12, 86, 4]], [[0, 83, 8], [8, 87, 4], [12, 86, 2], [14, 83, 2]],
      [[0, 88, 4], [4, 86, 2], [6, 83, 2], [8, 79, 4], [12, 83, 4]], [[0, 84, 4], [4, 83, 2], [6, 79, 2], [8, 76, 4], [12, 79, 4]],
      [[0, 81, 3], [3, 84, 3], [6, 88, 2], [8, 86, 2], [10, 84, 2], [12, 83, 4]], [[0, 83, 4], [4, 78, 4], [8, 75, 4], [12, 71, 4]],
    ],
    leadInst: 'lead', arp: [0, 1, 2, 3, 2, 1, 0, 1], arpOct: 0, arpEvery: 1, bassPat: 'x.x.x.x.x.x.x.x.', bassOct: true, pad: false,
    drums: { kick: 'x...x...x...x...', snare: '....x.......x...', hat: '..x...x...x...x.' },
    fills: { 7: { snare: '....x.......xxxx' } }, crashBar: [0, 4],
  },
  // 対戦・緊迫: 速く・暗く・止まらない
  tense: {
    bpm: 152, bars: 8,
    chords: [C(64, 67, 71), C(65, 69, 72), C(64, 67, 71), C(63, 66, 69), C(60, 64, 67), C(59, 63, 66), C(60, 64, 67), C(59, 63, 66)],
    lead: [
      [[0, 76, 2], [2, 83, 2], [4, 84, 2], [6, 83, 2], [8, 76, 2], [10, 83, 2], [12, 84, 2], [14, 86, 2]],
      [[0, 77, 2], [2, 84, 2], [4, 88, 4], [8, 84, 2], [10, 81, 2], [12, 77, 4]],
      [[0, 76, 2], [2, 83, 2], [4, 84, 2], [6, 83, 2], [8, 76, 2], [10, 83, 2], [12, 84, 2], [14, 86, 2]],
      [[0, 75, 4], [4, 78, 4], [8, 81, 4], [12, 87, 4]],
      [[0, 84, 6], [6, 83, 2], [8, 84, 4], [12, 88, 4]], [[0, 87, 6], [6, 86, 2], [8, 83, 4], [12, 78, 4]],
      [[0, 88, 4], [4, 91, 4], [8, 88, 2], [10, 84, 2], [12, 88, 4]], [[0, 87, 4], [4, 83, 4], [8, 87, 4], [12, 90, 4]],
    ],
    leadInst: 'lead', arp: [0, 3, 1, 3, 2, 3, 1, 3], arpOct: 12, arpEvery: 1, bassPat: 'xxxxxxxxxxxxxxxx', bassOct: false, pad: true,
    drums: { kick: 'x..x..x.x..x..x.', snare: '....x.......x...', hat: 'xxxxxxxxxxxxxxxx' },
    fills: { 3: { tom: '............xxxx' }, 7: { snare: '....x...x.x.xxxx' } }, crashBar: [0, 4],
  },
};

// ===== 曲の再生（先読みスケジューラ） =====
let cur = null;          // { name, song, step, nextTime, gain }
let wantName = null;     // 今流したい曲
let jinglePlaying = false;

function scheduleStep(st, step, t) {
  const song = st.song, out = st.gain;
  const sd = 60 / song.bpm / 4;
  const bar = Math.floor(step / 16), s = step % 16;
  const chord = song.chords[bar % song.chords.length];
  const dv = song.drumVel || 1;
  const fill = (song.fills && song.fills[bar]) || {};
  const pat = (k) => fill[k] || (song.drums && song.drums[k]) || '';
  if (pat('kick')[s] === 'x') INST.kick(t, out, dv);
  if (pat('snare')[s] === 'x') INST.snare(t, out, dv);
  if (pat('hat')[s] === 'x') INST.hat(t, out, dv * (s % 4 === 2 ? 1 : 0.6), s === 14 && bar % 2 === 1);
  if (pat('tom')[s] === 'x') INST.tom(t, out, dv, 220 - (s % 4) * 30);
  if (s === 0 && (song.crashBar || []).includes(bar)) INST.crash(t, out, dv);
  // ベース
  if ((song.bassPat || '')[s] === 'x') {
    let root = chord[0]; while (root > 47) root -= 12;
    const m = song.bassOct && s % 4 === 2 ? root + 12 : root;
    INST.bass(t, m, sd * 1.8, out, s % 4 === 0 ? 1 : 0.8);
  }
  // アルペジオ
  if (song.arp && s % (song.arpEvery || 1) === 0) {
    const idx = song.arp[(s / (song.arpEvery || 1)) % song.arp.length];
    const tones = chord.concat(chord.map((n) => n + 12));
    const m = tones[idx % tones.length] + (song.arpOct || 0);
    INST.pluck(t, m, sd, out, s % 4 === 0 ? 1 : 0.7, (s % 2 ? 0.35 : -0.35));
  }
  // パッド
  if (song.pad && s === 0) INST.pad(t, chord, sd * 15, out);
  // メロディ
  const notes = song.lead && song.lead[bar % song.lead.length];
  if (notes) notes.forEach(([at, m, len]) => { if (at === s) INST[song.leadInst || 'lead'](t, m, sd * len, out, song.leadVel || 1); });
}

let timer = null;
function tick() {
  if (!ctx || !cur) return;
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
  const g = cur.gain, t = ctx.currentTime;
  g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0.0001, t + sec);
  setTimeout(() => { try { g.disconnect(); } catch (_) {} }, sec * 1000 + 300);
  cur = null;
}
function playSong(name) {
  wantName = name;
  if (!ctx || ctx.state !== 'running' || jinglePlaying) return;
  if (cur && cur.name === name) return;
  fadeOutCur(cur && (cur.name === 'battle' || cur.name === 'tense') && (name === 'battle' || name === 'tense') ? 0.4 : 0.6);
  if (!name || !SONGS[name]) return;
  const g = ctx.createGain(); g.connect(musicBus);
  const t = ctx.currentTime;
  g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(1, t + 0.35);
  cur = { name, song: SONGS[name], step: 0, nextTime: t + 0.08, gain: g };
  startTimer();
}

// 勝利・敗北のジングル（曲を止めて鳴らす）
function playJingle(kind) {
  if (!ensureCtx()) return;
  fadeOutCur(0.3);
  jinglePlaying = true;
  const out = ctx.createGain(); out.connect(musicBus); out.gain.value = 1;
  const t0 = ctx.currentTime + 0.1;
  if (kind === 'victory') {
    const sd = 0.11;
    [[0, 72], [1, 76], [2, 79], [3, 84], [5, 79], [6, 84]].forEach(([i, m]) => INST.lead(t0 + i * sd, m, sd * (i === 6 ? 10 : 1.2), out));
    [[8, 88, 10]].forEach(([i, m, l]) => INST.lead(t0 + i * sd, m, sd * l, out));
    INST.pad(t0 + 6 * sd, [60, 64, 67, 72], 1.8, out, 2);
    INST.bass(t0 + 6 * sd, 36, 1.6, out);
    INST.crash(t0 + 6 * sd, out); INST.kick(t0 + 6 * sd, out);
    for (let i = 0; i < 8; i++) INST.pluck(t0 + (8 + i) * sd * 0.5 + 0.6, [84, 88, 91, 96][i % 4], sd, out, 0.8, i % 2 ? 0.4 : -0.4);
  } else {
    const sd = 0.28;
    [[0, 76, 2], [2, 75, 2], [4, 74, 2], [6, 69, 6]].forEach(([i, m, l]) => INST.lead(t0 + i * sd, m, sd * l, out, 0.8));
    INST.pad(t0 + 6 * sd, [57, 60, 64], 2.2, out, 2);
    INST.bass(t0 + 6 * sd, 33, 2, out);
  }
  // 鳴り終わったら、その時の画面の曲に戻す（対戦画面のままなら鳴らさない）
  setTimeout(() => { jinglePlaying = false; try { out.disconnect(); } catch (_) {} wantName = null; refresh(); }, kind === 'victory' ? 4200 : 4600);
}

// ===== 効果音 =====
function noiseHit(t, type, f0, f1, dur, peak, out) {
  const n = ctx.createBufferSource(); n.buffer = noiseBuf; n.loop = true; n.start(t); n.stop(t + dur + 0.05);
  const f = ctx.createBiquadFilter(); f.type = type; f.Q.value = 1.5;
  f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  const g = envGain(t, peak, 0.005, dur, 0.0001, 0.01, 0.03);
  chain([n, f, g], out);
}
function sweep(t, type, f0, f1, dur, peak, out) {
  const o = osc(type, f0, t, t + dur); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
  const g = envGain(t, peak, 0.005, dur, 0.0001, 0.01, 0.03);
  chain([o, g], out);
}
const SFX = {
  click(t, o) { sweep(t, 'square', 1500, 1100, 0.04, 0.035, o); },
  draw(t, o) { sweep(t, 'triangle', 500, 1500, 0.12, 0.12, o); noiseHit(t, 'highpass', 3000, 8000, 0.12, 0.05, o); },
  play(t, o) {
    [72, 76, 79, 84, 88].forEach((m, i) => INST.pluck(t + i * 0.05, m, 0.1, o, 1.6, (i % 2 ? 0.3 : -0.3)));
    noiseHit(t, 'bandpass', 2000, 9000, 0.4, 0.06, o); sweep(t + 0.25, 'sine', 300, 120, 0.25, 0.25, o);
  },
  evolve(t, o) {
    sweep(t, 'sawtooth', 110, 880, 0.9, 0.08, o); noiseHit(t, 'bandpass', 500, 8000, 0.9, 0.07, o);
    [60, 64, 67, 72].forEach((m) => INST.lead(t + 0.9, m + 12, 0.5, o, 0.8));
    INST.kick(t + 0.9, o, 1.2); INST.crash(t + 0.9, o, 1.2);
  },
  option(t, o) { [84, 91, 96].forEach((m, i) => INST.bell(t + i * 0.07, m, 0.6, o, 1.2)); noiseHit(t, 'highpass', 6000, 9000, 0.5, 0.04, o); },
  effect(t, o) { INST.pluck(t, 81, 0.08, o, 1.8); INST.pluck(t + 0.08, 88, 0.12, o, 1.8); sweep(t, 'sine', 600, 1200, 0.18, 0.06, o); },
  attack(t, o) { noiseHit(t, 'bandpass', 600, 4000, 0.28, 0.16, o); sweep(t, 'sawtooth', 220, 880, 0.25, 0.06, o); INST.kick(t + 0.22, o, 0.8); },
  security(t, o) { [0, 0.16].forEach((d) => { sweep(t + d, 'square', 1320, 1320, 0.1, 0.06, o); }); noiseHit(t + 0.3, 'bandpass', 1000, 6000, 0.35, 0.06, o); },
  clash(t, o) { INST.kick(t, o, 1.5); noiseHit(t, 'lowpass', 3000, 200, 0.5, 0.25, o); sweep(t, 'sawtooth', 160, 50, 0.4, 0.1, o); INST.crash(t, o, 0.8); },
  destroy(t, o) {
    // データが崩れて消える（下がるグリッチ）
    for (let i = 0; i < 6; i++) sweep(t + i * 0.045, 'square', 900 - i * 120, 300 - i * 40, 0.05, 0.05, o);
    noiseHit(t + 0.05, 'lowpass', 5000, 200, 0.6, 0.18, o); sweep(t + 0.1, 'sine', 200, 40, 0.5, 0.3, o);
  },
  turn(t, o) { INST.lead(t, 76, 0.12, o, 1.1); INST.lead(t + 0.13, 83, 0.35, o, 1.1); INST.pad(t + 0.13, [64, 71, 76], 0.4, o, 1.5); },
  phase(t, o) { sweep(t, 'sine', 880, 1320, 0.08, 0.05, o); },
  hatch(t, o) { [0, 0.07, 0.14].forEach((d, i) => sweep(t + d, 'sine', 300 + i * 200, 900 + i * 300, 0.08, 0.1, o)); },
  block(t, o) { sweep(t, 'triangle', 1800, 1700, 0.3, 0.09, o); sweep(t, 'square', 2600, 2500, 0.15, 0.03, o); INST.kick(t, o, 0.6); },
  failed(t, o) { sweep(t, 'square', 300, 180, 0.22, 0.06, o); },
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
let battleEnded = false, tense = false, secReady = false, lastTurn = 0, prevScreen = '';
function resetBattleWatch() { battleEnded = false; tense = false; secReady = false; lastTurn = 0; }
function activeScreenId() {
  const el = document.querySelector('.screen.active');
  return el ? el.id : '';
}
function songForScreen() {
  const id = activeScreenId();
  if (!id || id === '管理画面-screen' || /^admin|^tutorial-(flow|scenario)/.test(id)) return null;
  if (id === 'battle-screen') {
    if (battleEnded) return null;
    return tense ? 'tense' : 'battle';
  }
  return SCREEN_SONG[id] || 'menu';
}
function refresh() {
  const id = activeScreenId();
  // 対戦画面に入り直したら新しい対戦として見る
  if (id === 'battle-screen' && prevScreen !== 'battle-screen') resetBattleWatch();
  prevScreen = id;
  playSong(songForScreen()); updateButtonPlace();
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
  // ボタン等を押したときの小さな音
  document.addEventListener('pointerdown', (e) => {
    const el = e.target && e.target.closest && e.target.closest('button, .top-card, .top-card-wide, .menu-btn, .action-btn');
    if (el && el.id !== 'dtcg-audio-btn' && !el.closest('#dtcg-audio-panel')) sfx('click');
  }, true);
  // 画面の切り替え（.screen の active）を見る
  const obs = new MutationObserver(() => refresh());
  const watchScreens = () => document.querySelectorAll('.screen').forEach((s) => { if (!s._dtcgObs) { s._dtcgObs = true; obs.observe(s, { attributes: true, attributeFilter: ['class'] }); } });
  watchScreens();
  // 画面の HTML はあとから読み込まれるので、増えた .screen も見る
  new MutationObserver(() => watchScreens()).observe(document.body, { childList: true, subtree: true });
  setInterval(watchBattle, 700);
  document.addEventListener('visibilitychange', () => {
    if (!ctx) return;
    if (document.hidden) ctx.suspend().catch(() => {});
    else ctx.resume().then(() => { if (cur) cur.nextTime = ctx.currentTime + 0.05; }).catch(() => {});
  });
}

window._sfx = sfx;
// 勝敗が決まったら対戦の曲を止めてジングル
window._audioGameEnd = (type) => { battleEnded = true; playJingle(type === 'victory' ? 'victory' : 'defeat'); };
window._audio = { playSong, sfx, settings, refresh, state: () => ({ ctx: ctx && ctx.state, song: cur && cur.name, tense, battleEnded, jingle: jinglePlaying }) };

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
