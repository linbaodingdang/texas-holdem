// 8 条内置中文快捷语音 × 5 个座位声线（约 635KB），每个座位固定一条嗓音。
// 播放走已经由用户第一次点击解锁的同一个 AudioContext，避免 iPhone 拦截。

import { getAudioContext } from './sound.js?v=20261128c';
import { TAUNTS, VOICE_COUNT } from './interact.js?v=20261128c';

const VOICE_KEY = 'texas-holdem:voice';
// 音频文件名固定，换新录音后用版本参数让手机绕过旧缓存。
const VOICE_ASSET_VERSION = '20261128c';

let enabled = loadEnabled();
let gainNode = null;
let preloadTimer = null;
const buffers = new Map();
const loading = new Map();
const active = new Set();

/** 每个实际座位固定一条声线，听声就能辨人；非法座位回落到 0。 */
function voiceOf(seat) {
  if (!Number.isInteger(seat)) return 0;
  return ((seat % VOICE_COUNT) + VOICE_COUNT) % VOICE_COUNT;
}

function loadEnabled() {
  try {
    const raw = localStorage.getItem(VOICE_KEY);
    return raw == null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function voiceEnabled() {
  return enabled;
}

export function setVoiceEnabled(on) {
  enabled = !!on;
  try { localStorage.setItem(VOICE_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
  if (enabled) unlockVoice();
  else {
    for (const src of active) {
      try { src.stop(); } catch { /* 已经播完 */ }
    }
    active.clear();
  }
  return enabled;
}

function audioUrl(seat, id) {
  return `${new URL(`../assets/voice/v${seat}/${id}.mp3`, import.meta.url).href}?v=${VOICE_ASSET_VERSION}`;
}

function ensureGain(ctx) {
  if (gainNode) return gainNode;
  gainNode = ctx.createGain();
  gainNode.gain.value = 0.9;
  gainNode.connect(ctx.destination);
  return gainNode;
}

function decode(ctx, data) {
  return new Promise((resolve, reject) => {
    let ret;
    try {
      ret = ctx.decodeAudioData(data, resolve, reject);
    } catch (err) {
      reject(err);
      return;
    }
    if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
  });
}

function loadTaunt(ctx, seat, id) {
  const key = `${seat}:${id}`;
  if (buffers.has(key)) return Promise.resolve(buffers.get(key));
  if (loading.has(key)) return loading.get(key);
  const job = fetch(audioUrl(seat, id))
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    })
    .then((data) => decode(ctx, data))
    .then((buf) => {
      buffers.set(key, buf);
      return buf;
    })
    .catch((err) => {
      console.warn('voice load failed', key, err);
      return null;
    })
    .finally(() => loading.delete(key));
  loading.set(key, job);
  return job;
}

function loadSeat(ctx, seat) {
  for (const t of TAUNTS) loadTaunt(ctx, seat, t.id);
}

export function unlockVoice(seat = 0) {
  if (!enabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  ensureGain(ctx);
  const mine = voiceOf(seat);
  loadSeat(ctx, mine);
  // 其余座位在后台慢慢预取，第一次听到别人的语音时就不用等下载
  clearTimeout(preloadTimer);
  preloadTimer = setTimeout(() => {
    if (!enabled) return;
    for (let v = 0; v < VOICE_COUNT; v++) if (v !== mine) loadSeat(ctx, v);
  }, 1200);
}

export async function playTaunt(id, seat = 0) {
  if (!enabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    try { await ctx.resume(); } catch { /* 仍会显示文字气泡 */ }
  }
  const buf = await loadTaunt(ctx, voiceOf(seat), id);
  if (!buf || !enabled) return;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const gain = ctx.createGain();
  gain.gain.value = 1;
  src.connect(gain);
  gain.connect(ensureGain(ctx));
  active.add(src);
  src.onended = () => active.delete(src);
  src.start();
}

/** 测试/预热用：返回某个座位 8 条语音的时长（秒），未加载则等加载完成 */
export async function voiceDurations(seat = 0) {
  const ctx = getAudioContext();
  if (!ctx) return {};
  const out = {};
  for (const t of TAUNTS) {
    const buf = await loadTaunt(ctx, voiceOf(seat), t.id);
    out[t.id] = buf ? Math.round(buf.duration * 100) / 100 : null;
  }
  return out;
}