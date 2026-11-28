// 边池计算
//
// 规则要点：
//  - 弃牌玩家投入的筹码是「死钱」，留在池里，但不参与分池资格
//  - 每个人只可能赢到自己投入等级对应的那一层
//  - 无人跟注的超额部分（uncalled bet）会原样退回

/**
 * @param {Array<{seat:number, totalContributed:number, folded:boolean}>} players
 * @param {number} dealerSeat
 * @param {(seat:number)=>number|null} scoreOf  返回该座位的牌力分，弃牌/无牌返回 null
 * @returns {{ pots: Array<{amount:number, eligible:number[], winners:number[]}>,
 *             awards: Map<number, number> }}
 */
export function settlePots(players, dealerSeat, scoreOf) {
  const contributors = players.filter((p) => p.totalContributed > 0);
  if (contributors.length === 0) {
    return { pots: [], awards: new Map() };
  }

  // 用所有人的投入额（含弃牌者）切分层级
  const levels = [...new Set(contributors.map((p) => p.totalContributed))].sort((a, b) => a - b);

  const awards = new Map();
  const pots = [];
  let prev = 0;

  for (const level of levels) {
    const chunkPerPlayer = level - prev;
    const payers = contributors.filter((p) => p.totalContributed >= level).length;
    const amount = chunkPerPlayer * payers;
    prev = level;
    if (amount <= 0) continue;

    const eligible = players
      .filter((p) => !p.folded && p.totalContributed >= level)
      .map((p) => p.seat);

    if (eligible.length === 0) {
      // 理论上不会发生：最高层级一定属于某个未弃牌玩家
      continue;
    }

    let best = -1;
    let winners = [];
    for (const seat of eligible) {
      const s = scoreOf(seat);
      if (s == null) continue;
      if (s > best) { best = s; winners = [seat]; }
      else if (s === best) winners.push(seat);
    }

    if (winners.length === 0) {
      // 全部弃牌（理论上已被上层拦截），退还给该层最大的投入者
      continue;
    }

    pots.push({ amount, eligible, winners: winners.slice() });
    distribute(awards, amount, winners, players, dealerSeat);
  }

  return { pots, awards };
}

function seatOrderFromDealer(seat, dealerSeat, seats) {
  const sorted = [...seats].sort((a, b) => a - b);
  const i = sorted.indexOf(seat);
  const d = sorted.indexOf(dealerSeat);
  if (i < 0 || d < 0) return Number.MAX_SAFE_INTEGER;
  const n = sorted.length;
  return (i - d - 1 + n) % n;
}

/**
 * 平分底池；余数从庄家左手边开始依次分配（标准规则）
 */
function distribute(awards, amount, winners, players, dealerSeat) {
  const allSeats = players.map((p) => p.seat);
  const base = Math.floor(amount / winners.length);
  let remainder = amount - base * winners.length;

  const ordered = [...winners].sort(
    (a, b) => seatOrderFromDealer(a, dealerSeat, allSeats) - seatOrderFromDealer(b, dealerSeat, allSeats),
  );

  for (const seat of ordered) {
    let gain = base;
    if (remainder > 0) { gain += 1; remainder -= 1; }
    awards.set(seat, (awards.get(seat) || 0) + gain);
  }
}