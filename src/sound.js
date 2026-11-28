// 用 Web Audio 合成的短音效：不引入外部音频文件，也不依赖网络。
// 浏览器要求第一次用户点击后才能出声，app.js 会在全局 pointerdown 时解锁。

const SOUND_KEY = 'texas-holdem:sound';

let enabled = loadEnabled();
let ctx = null;
let master = null;

function loadEnabled() {
  try {
    const raw = localStorage.getItem(SOUND_KEY);
    return raw == null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function soundEnabled() {
  return enabled;
}

export function setSoundEnabled(on) {
  enabled = !!on;
  try { localStorage.setItem(SOUND_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
  if (enabled) unlockSound();
  return enabled;
}

export function unlockSound() {
  if (typeof window === 'undefined') return;
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.7;
      master.connect(ctx.destination);
    } catch {
      ctx = null;
      return;
    }
  }
  if (ctx.state === 'suspended') {
    try { ctx.resume(); } catch { /* ignore */ }
  }
}

/** 给语音模块复用同一个 AudioContext（仍由第一次点击解锁） */
export function getAudioContext() {
  unlockSound();
  return ctx;
}

function ready() {
  if (!enabled) return false;
  unlockSound();
  return !!(ctx && master && ctx.state !== 'suspended');
}

function noiseBurst({ dur = 0.045, vol = 0.05, freq = 1400, q = 0.9, when = 0 } = {}) {
  if (!ready()) return;
  const t = ctx.currentTime + when;
  const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
  const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < len; i++) {
    const env = 1 - i / len;
    data[i] = (Math.random() * 2 - 1) * env * env;
  }
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = freq;
  filter.Q.value = q;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(vol, t);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  src.start(t);
  src.stop(t + dur + 0.01);
}

function tone({ from = 440, to = 330, dur = 0.06, vol = 0.035, when = 0, type = 'sine' } = {}) {
  if (!ready()) return;
  const t = ctx.currentTime + when;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), t + dur);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(vol, t + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain);
  gain.connect(master);
  osc.start(t);
  osc.stop(t + dur + 0.01);
}

/** 发一张牌：短促的纸张摩擦声 + 很轻的落桌声 */
export function playDeal() {
  noiseBurst({ dur: 0.05, vol: 0.055, freq: 1600 + Math.random() * 500, q: 0.75 });
  tone({ from: 190, to: 120, dur: 0.055, vol: 0.025, when: 0.012 });
}

/** 翻一张牌：比发牌更轻、更高一点的“啪” */
export function playFlip() {
  noiseBurst({ dur: 0.032, vol: 0.04, freq: 2400 + Math.random() * 500, q: 1.1 });
  tone({ from: 520, to: 260, dur: 0.045, vol: 0.022, type: 'triangle' });
}