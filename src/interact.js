// 表情 / 快捷语音的共享定义。收发两端都从这里取 id，避免文案不一致。

export const INTERACT_COOLDOWN_MS = 2000;
export const BUBBLE_MS = 3200;
export const VOICE_COUNT = 5;

export const EMOJIS = [
  { id: 'smirk', char: '😏', label: '得意' },
  { id: 'laugh', char: '😂', label: '笑哭' },
  { id: 'cry', char: '😭', label: '崩溃' },
  { id: 'angry', char: '😡', label: '生气' },
  { id: 'thumb', char: '👍', label: '好牌' },
  { id: 'chicken', char: '🐔', label: '懦夫' },
  { id: 'money', char: '💰', label: '加钱' },
  { id: 'shush', char: '🤫', label: '保密' },
];

export const TAUNTS = [
  { id: 'follow', text: '跟不跟呀？倒是给个话儿啊' },
  { id: 'allin', text: '全下！就问你，敢不敢跟嘛？' },
  { id: 'good', text: '哎哟，这牌可真不错呀' },
  { id: 'fold', text: '听我一句劝，趁早弃了吧' },
  { id: 'thanks', text: '谢谢老板～老板大气！' },
  { id: 'think', text: '慢慢想，我不着急' },
  { id: 'bluff', text: '啧，你诈我呀？' },
  { id: 'pass', text: '过～你们慢慢玩' },
];

const EMOJI_MAP = new Map(EMOJIS.map((e) => [e.id, e]));
const TAUNT_MAP = new Map(TAUNTS.map((t) => [t.id, t]));

export const EMOJI_IDS = new Set(EMOJI_MAP.keys());
export const TAUNT_IDS = new Set(TAUNT_MAP.keys());

export function emojiById(id) {
  return EMOJI_MAP.get(id) || null;
}

export function tauntById(id) {
  return TAUNT_MAP.get(id) || null;
}

/** 每人每 2 秒最多 1 条（表情和语音共用额度）；接收端可放宽一点容忍网络抖动 */
export function canInteract(lastAt, now = Date.now(), cooldown = INTERACT_COOLDOWN_MS) {
  if (!lastAt) return true;
  return now - lastAt >= cooldown;
}

/** 实际座位号 → 当前玩家屏幕上的视觉座位号（自己的座位始终是 0） */
export function visualSeat(seat, mySeat, total = 5) {
  if (!Number.isInteger(seat) || !Number.isInteger(mySeat) || total <= 0) return 0;
  return ((seat - mySeat) % total + total) % total;
}