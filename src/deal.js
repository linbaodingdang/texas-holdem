// 发牌演出用的纯函数：只决定「播放顺序」和「时长」，
// 不改变底层发牌顺序，也不参与洗牌审计。

export const DEAL_MS = 220;        // 每张底牌之间的间隔
export const DEAL_TAIL_MS = 320;   // 最后一张底牌落下后的停顿
export const BOARD_MS = 260;       // 每张公共牌翻开的间隔
export const BOARD_TAIL_MS = 220;  // 最后一张公共牌翻开后的停顿

/**
 * 一个玩家发完两张，再发下一个玩家。
 * 从庄家左手边开始，按座位号顺时针绕一圈。
 * 返回 [{ seat, index }]，index 是这名玩家的第 0/1 张底牌。
 */
export function holeDealSteps(order, dealerSeat) {
  if (!Array.isArray(order) || order.length === 0) return [];
  const seats = [...order].sort((a, b) => a - b);
  const d = seats.indexOf(dealerSeat);
  const start = d >= 0 ? d : -1;
  const steps = [];
  for (let k = 1; k <= seats.length; k++) {
    const seat = seats[(start + k + seats.length) % seats.length];
    steps.push({ seat, index: 0 }, { seat, index: 1 });
  }
  return steps;
}

/** 整段底牌演出需要多久（用于联机判断自己是否已经来晚了） */
export function dealDurationMs(steps, perCard = DEAL_MS, tail = DEAL_TAIL_MS) {
  const n = Array.isArray(steps) ? steps.length : 0;
  return n * perCard + tail;
}

/** 公共牌从 prev 张翻到 next 张需要多久 */
export function boardDurationMs(prev, next, perCard = BOARD_MS, tail = BOARD_TAIL_MS) {
  const n = Math.max(0, (next || 0) - (prev || 0));
  return n * perCard + (n > 0 ? tail : 0);
}