import { evaluateBest, rankOf, suitOf } from './cards.js?v=20261128f';

// ---------------- 简易 AI ----------------

export function handStrength(p, board) {
  if (!p.hole || p.hole.length < 2) return 0;
  if (board.length === 0) {
    const r1 = rankOf(p.hole[0]);
    const r2 = rankOf(p.hole[1]);
    const hi = Math.max(r1, r2);
    const lo = Math.min(r1, r2);
    let s;
    if (r1 === r2) {
      s = 0.66 + (r1 / 12) * 0.32;
    } else {
      s = ((hi * 13 + lo) / (12 * 13 + 11)) * 0.62;
      if (suitOf(p.hole[0]) === suitOf(p.hole[1])) s += 0.07;
      if (hi - lo <= 2) s += 0.05;
      if (hi >= 10) s += 0.07;
    }
    return Math.min(0.98, s);
  }
  const ev = evaluateBest([...p.hole, ...board]);
  return Math.min(0.98, 0.12 + ev.cat * 0.105 + ev.kickers[0] / 70);
}

export function raiseTarget(hand, info) {
  const want = hand.currentBet + Math.max(hand.minRaise, Math.round(hand.pot * 0.6));
  return Math.min(info.max, Math.max(info.min, want));
}

export function botDecide(hand, seat) {
  const p = hand.bySeat.get(seat);
  const legal = hand.legalActions(seat);
  const canCheck = legal.some((a) => a.type === 'check');
  const call = legal.find((a) => a.type === 'call');
  const raise = legal.find((a) => a.type === 'raise');

  const noisy = Math.max(0, Math.min(1, handStrength(p, hand.board) + (Math.random() - 0.5) * 0.16));
  const potOdds = call ? call.amount / (hand.pot + call.amount) : 0;

  if (canCheck) {
    if (raise && noisy > 0.66 && Math.random() < 0.55) {
      return { type: 'raise', amount: raiseTarget(hand, raise) };
    }
    return { type: 'check' };
  }

  if (noisy < 0.28 + potOdds * 0.6) return { type: 'fold' };
  if (raise && noisy > 0.86 && Math.random() < 0.6) {
    return { type: 'raise', amount: raiseTarget(hand, raise) };
  }
  return call ? { type: 'call' } : { type: 'fold' };
}

/** AI 换牌：弱牌换 2 张、中等牌换 1 张、强牌不换；总是先弃掉小的那张。 */
export function botSwap(hand, seat) {
  const p = hand.bySeat.get(seat);
  const opt = hand.swapOptions(seat);
  if (!p) return { count: 0, fee: 0 };
  if (!opt || !opt.canSwap1) {
    if (hand.actor === seat) hand.swapPass(seat);
    return { count: 0, fee: 0 };
  }

  const strength = handStrength(p, []);
  let want = 0;
  if (strength < 0.34) want = 2;
  else if (strength < 0.5) want = 1;
  else if (strength < 0.57 && Math.random() < 0.22) want = 1;
  want = Math.min(want, opt.maxCards);

  if (want <= 0) {
    hand.swapPass(seat);
    return { count: 0, fee: 0 };
  }

  // 同点数的对子不拆；其它情况先换点数小的，换 2 张就两张都换。
  const r1 = rankOf(p.hole[0]);
  const r2 = rankOf(p.hole[1]);
  if (r1 === r2) {
    hand.swapPass(seat);
    return { count: 0, fee: 0 };
  }
  const low = r1 <= r2 ? 0 : 1;
  const indices = want === 1 ? [low] : [0, 1];
  return hand.swap(seat, indices);
}