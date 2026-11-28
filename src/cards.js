// 牌的表示：0..51
// rank = card % 13  (0=2, 1=3, ..., 9=J? no: 0='2' ... 12='A')
// suit = (card / 13) | 0  (0=♣, 1=♦, 2=♥, 3=♠)

export const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
export const SUITS = ['c', 'd', 'h', 's'];
export const SUIT_SYMBOL = { c: '♣', d: '♦', h: '♥', s: '♠' };
export const RED_SUITS = new Set(['d', 'h']);

export const rankOf = (c) => c % 13;
export const suitOf = (c) => (c / 13) | 0;
export const suitName = (c) => SUITS[suitOf(c)];
export const cardName = (c) => RANKS[rankOf(c)] + SUIT_SYMBOL[SUITS[suitOf(c)]];

export const makeDeck = () => Array.from({ length: 52 }, (_, i) => i);

// 洗牌（仅本地测试 / 单机模式使用；联机模式走多方洗牌协议）
export function shuffle(deck, rand = Math.random) {
  const a = deck.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const CATEGORY_NAMES = [
  '高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺',
];
export const categoryName = (cat) => CATEGORY_NAMES[cat];

function pack(cat, kickers) {
  const k = [0, 0, 0, 0, 0];
  for (let i = 0; i < Math.min(5, kickers.length); i++) k[i] = kickers[i];
  let score = cat;
  for (const x of k) score = score * 13 + x;
  return { cat, kickers: k, score };
}

function straightHighDesc(uniqDesc) {
  if (uniqDesc.length !== 5) return -1;
  if (uniqDesc[0] - uniqDesc[4] === 4) return uniqDesc[0];
  // A-5-4-3-2 轮子顺，A 当 1 用，最高牌是 5（rank 3）
  if (uniqDesc[0] === 12 && uniqDesc[1] === 3) return 3;
  return -1;
}

/** 评估恰好 5 张牌 */
export function evaluate5(cards) {
  const ranks = cards.map(rankOf);
  const suits = cards.map(suitOf);
  const flush = suits.every((s) => s === suits[0]);

  const uniqDesc = [...new Set(ranks)].sort((a, b) => b - a);
  const sh = straightHighDesc(uniqDesc);
  if (flush && sh >= 0) return pack(8, [sh]);

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const top = groups[0];

  if (top[1] === 4) return pack(7, [top[0], groups[1][0]]);
  if (top[1] === 3 && groups[1] && groups[1][1] === 2) return pack(6, [top[0], groups[1][0]]);
  if (flush) return pack(5, [...ranks].sort((a, b) => b - a));
  if (sh >= 0) return pack(4, [sh]);
  if (top[1] === 3) return pack(3, [top[0], ...groups.slice(1).map((g) => g[0])]);
  if (top[1] === 2 && groups[1] && groups[1][1] === 2) {
    const pairRanks = [groups[0][0], groups[1][0]].sort((a, b) => b - a);
    return pack(2, [pairRanks[0], pairRanks[1], groups[2][0]]);
  }
  if (top[1] === 2) return pack(1, [top[0], ...groups.slice(1).map((g) => g[0])]);
  return pack(0, [...ranks].sort((a, b) => b - a));
}

const COMBOS_5_OF_7 = (() => {
  const out = [];
  for (let a = 0; a < 3; a++)
    for (let b = a + 1; b < 4; b++)
      for (let c = b + 1; c < 5; c++)
        for (let d = c + 1; d < 6; d++)
          for (let e = d + 1; e < 7; e++) out.push([a, b, c, d, e]);
  return out;
})();

/** 从 5~7 张牌中取最优 5 张 */
export function evaluateBest(cards) {
  if (cards.length < 5) throw new Error('至少需要 5 张牌');
  if (cards.length === 5) {
    const r = evaluate5(cards);
    return { ...r, best: cards.slice() };
  }
  if (cards.length === 6) {
    // 6 选 5
    let best = null;
    for (let skip = 0; skip < 6; skip++) {
      const hand = cards.filter((_, i) => i !== skip);
      const r = evaluate5(hand);
      if (!best || r.score > best.score) best = { ...r, best: hand };
    }
    return best;
  }
  if (cards.length === 7) {
    let best = null;
    for (const combo of COMBOS_5_OF_7) {
      const hand = combo.map((i) => cards[i]);
      const r = evaluate5(hand);
      if (!best || r.score > best.score) best = { ...r, best: hand };
    }
    return best;
  }
  throw new Error('最多支持 7 张牌');
}

/** 人类可读描述，例如 "葫芦 K 带 3" */
export function describeHand(evaluated) {
  const k = evaluated.kickers;
  const R = RANKS;
  switch (evaluated.cat) {
    case 8: return `同花顺 ${R[k[0]]} 高`;
    case 7: return `四条 ${R[k[0]]}`;
    case 6: return `葫芦 ${R[k[0]]} 带 ${R[k[1]]}`;
    case 5: return `同花 ${R[k[0]]} 高`;
    case 4: return `顺子 ${R[k[0]]} 高`;
    case 3: return `三条 ${R[k[0]]}`;
    case 2: return `两对 ${R[k[0]]} 和 ${R[k[1]]}`;
    case 1: return `一对 ${R[k[0]]}`;
    default: return `高牌 ${R[k[0]]}`;
  }
}