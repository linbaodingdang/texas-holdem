import { evaluateBest } from './cards.js?v=20261128e';
import { settlePots } from './pot.js?v=20261128e';

const STREETS = ['preflop', 'flop', 'turn', 'river'];

/**
 * 一手牌的状态机。纯粹的规则实现，不关心网络与 UI。
 *
 * 用法：
 *   const h = new Hand({ players, dealerSeat, smallBlind, bigBlind, deck });
 *   h.actor                     // 当前该谁行动（null 表示本手结束）
 *   h.legalActions(seat)        // 该座位可执行的动作
 *   h.act(seat, { type, amount })
 *   h.result                    // 结束后结算结果
 */
export class Hand {
  constructor({ players, dealerSeat, smallBlind = 10, bigBlind = 20, ante = 0, deck, swapEnabled = false, swapDrawPositions = null }) {
    if (!Array.isArray(deck) || deck.length < 52) throw new Error('需要 52 张牌的牌堆');

    this.smallBlind = smallBlind;
    this.bigBlind = bigBlind;
    this.ante = Math.max(0, Math.floor(ante));
    // 换牌：发完底牌、看牌后先换，再进入翻牌前下注，每人最多换 2 张，每张 1 个大盲。
    // 默认关闭，保证联机旧协议和已有测试不受影响；单机由房间设置显式打开。
    this.swapEnabled = !!swapEnabled;
    this.swapFee = this.bigBlind;
    this.phase = 'betting'; // betting | swap
    this.swapDone = !this.swapEnabled;
    this.swapUsed = {};
    this.swapQueue = [];
    this.swapIdx = -1;
    this.discarded = [];
    this._boardReserve = null;
    this._boardReserveStart = -1;
    this._boardReservePos = 0;
    // 联机换牌：每个座位预留在牌堆里的两个补牌位置，保证换到的牌也经过多方洗牌。
    // 单机不传，按原来的顺序摸牌。
    this._swapDrawPositions = swapDrawPositions || null;
    this._deck = deck.slice();
    this._deckPos = 0;

    this.board = [];
    this.street = 'preflop';
    this.burned = false;

    this.players = players.map((p) => ({
      seat: p.seat,
      name: p.name ?? `P${p.seat}`,
      stack: p.stack,
      hole: [],
      folded: false,
      allIn: false,
      bet: 0,
      totalContributed: 0,
      swapPaid: 0,
      swapped: 0,
      acted: false,
      sittingOut: !!p.sittingOut,
    }));

    this.bySeat = new Map(this.players.map((p) => [p.seat, p]));

    // 只有还有筹码、且没有坐下观战的人参与本手
    this.order = this.players
      .filter((p) => !p.sittingOut && p.stack > 0)
      .map((p) => p.seat)
      .sort((a, b) => a - b);

    this.complete = false;
    this.actor = null;
    this.result = null;
    this.lastAction = null;

    if (this.order.length < 2) {
      this.complete = true;
      return;
    }

    this.dealerSeat = this.order.includes(dealerSeat) ? dealerSeat : this.order[0];
    const n = this.order.length;
    const dIdx = this._idx(this.dealerSeat);

    if (n === 2) {
      // 单挑：庄家下小盲
      this.sbSeat = this.order[dIdx];
      this.bbSeat = this.order[(dIdx + 1) % n];
    } else {
      this.sbSeat = this.order[(dIdx + 1) % n];
      this.bbSeat = this.order[(dIdx + 2) % n];
    }

    this._postAntes();
    this._postBlind(this.bySeat.get(this.sbSeat), this.smallBlind);
    this._postBlind(this.bySeat.get(this.bbSeat), this.bigBlind);

    this.currentBet = Math.max(...this.players.map((p) => p.bet));
    this.minRaise = this.bigBlind;

    this._dealHoleCards();

    // 换牌局先把 5 张公共牌锁在牌堆的固定位置，之后补牌从它们后面抽。
    // 这样无论换几张，公共牌都不会被挪动，也为后面的联机审计留好位置。
    if (this.swapEnabled) {
      this._boardReserve = [];
      this._boardReserveStart = this._deckPos;
      for (let i = 0; i < 5; i++) this._boardReserve.push(this._draw());
    }

    // 翻牌前从大盲左手边开始
    const firstToAct = n === 2
      ? this.sbSeat
      : this.order[(this._idx(this.bbSeat) + 1) % n];

    // 换牌局：先看完两张底牌再换，换完后才开始翻牌前下注。
    // 盲注已经计入底池，换牌阶段保留当前下注额，换完后直接开下注轮。
    if (this.swapEnabled) this._beginSwapRound();
    else this._resolveFrom(firstToAct, true);
  }

  // ---------- 查询 ----------

  get pot() {
    return this.players.reduce((s, p) => s + p.totalContributed + p.swapPaid, 0);
  }

  _idx(seat) {
    return this.order.indexOf(seat);
  }

  livePlayers() {
    return this.players.filter((p) => !p.folded);
  }

  ableToAct() {
    return this.players.filter((p) => !p.folded && !p.allIn);
  }

  _needsAction(p) {
    if (p.folded || p.allIn) return false;
    return !p.acted || p.bet < this.currentBet;
  }

  legalActions(seat) {
    const p = this.bySeat.get(seat);
    if (!p || this.complete || this.phase !== 'betting' || this.actor !== seat) return [];
    const out = [{ type: 'fold' }];
    if (p.bet === this.currentBet) {
      out.push({ type: 'check' });
    } else {
      out.push({ type: 'call', amount: Math.min(this.currentBet - p.bet, p.stack) });
    }
    const maxTo = p.bet + p.stack;
    if (maxTo > this.currentBet) {
      out.push({ type: 'raise', min: Math.min(this.currentBet + this.minRaise, maxTo), max: maxTo });
    }
    out.push({ type: 'allin', amount: maxTo });
    return out;
  }

  // ---------- 动作 ----------

  act(seat, action) {
    if (this.complete) throw new Error('本手已结束');
    if (this.phase !== 'betting') throw new Error('现在是换牌阶段');
    if (seat !== this.actor) throw new Error('还没轮到该玩家');
    const p = this.bySeat.get(seat);
    if (!p || p.folded || p.allIn) throw new Error('该玩家无法行动');

    switch (action.type) {
      case 'fold':
        p.folded = true;
        p.acted = true;
        this.lastAction = { seat, type: 'fold' };
        break;

      case 'check':
        if (p.bet !== this.currentBet) throw new Error('当前不能过牌');
        p.acted = true;
        this.lastAction = { seat, type: 'check' };
        break;

      case 'call': {
        const need = Math.min(this.currentBet - p.bet, p.stack);
        if (need <= 0) throw new Error('没有需要跟注的金额');
        this._putIn(p, need);
        p.acted = true;
        this.lastAction = { seat, type: 'call', amount: need };
        break;
      }

      case 'raise': {
        const to = action.amount;
        if (!Number.isFinite(to)) throw new Error('加注金额无效');
        const maxTo = p.bet + p.stack;
        if (to > maxTo) throw new Error('加注超过筹码量');
        if (to <= this.currentBet) throw new Error('加注必须高于当前下注');
        const minTo = this.currentBet + this.minRaise;
        if (to < minTo && to !== maxTo) {
          throw new Error(`加注至少要到 ${minTo}`);
        }
        this._putIn(p, to - p.bet);
        const raiseSize = to - this.currentBet;
        if (raiseSize >= this.minRaise) this.minRaise = raiseSize;
        this.currentBet = to;
        this._reopen(p);
        p.acted = true;
        this.lastAction = { seat, type: 'raise', amount: to };
        break;
      }

      case 'allin': {
        const to = p.bet + p.stack;
        if (p.stack <= 0) throw new Error('没有筹码');
        this._putIn(p, p.stack);
        if (to > this.currentBet) {
          const raiseSize = to - this.currentBet;
          // 全下不足最小加注时，按常见家庭规则简化处理：仍然重新打开下注
          if (raiseSize >= this.minRaise) this.minRaise = raiseSize;
          this.currentBet = to;
          this._reopen(p);
        }
        p.acted = true;
        this.lastAction = { seat, type: 'allin', amount: to };
        break;
      }

      default:
        throw new Error(`未知动作 ${action.type}`);
    }

    this._resolveFrom(seat, false);
  }

  // ---------- 换牌 ----------

  /** 当前换牌人可选的张数；不是换牌人时返回 null */
  swapOptions(seat) {
    if (this.complete || this.phase !== 'swap' || this.actor !== seat) return null;
    const p = this.bySeat.get(seat);
    if (!p || p.folded || p.allIn) return null;
    const used = this.swapUsed[seat] || 0;
    const remaining = Math.max(0, 2 - used);
    const maxCards = Math.min(remaining, Math.floor(p.stack / this.swapFee), p.hole.length);
    return {
      used,
      remaining,
      maxCards,
      fee: this.swapFee,
      canPass: true,
      canSwap1: maxCards >= 1,
      canSwap2: maxCards >= 2,
    };
  }

  /**
   * 换牌。indices 传 [] 表示停/不换。
   * 第一次换 1 张后仍然轮到自己，可以再换 1 张或停；
   * 一次换 2 张，或累计换满 2 张后立即锁定。
   */
  swap(seat, indices) {
    if (this.complete) throw new Error('本手已结束');
    if (!this.swapEnabled) throw new Error('本局没有开启换牌');
    if (this.phase !== 'swap') throw new Error('现在不是换牌阶段');
    if (seat !== this.actor) throw new Error('还没轮到该玩家换牌');
    const p = this.bySeat.get(seat);
    if (!p || p.folded || p.allIn) throw new Error('该玩家不能换牌');
    if (!Array.isArray(indices)) throw new Error('换牌张数无效');

    const list = indices.map(Number);
    if (new Set(list).size !== list.length) throw new Error('不能重复选择同一张牌');
    if (list.length > 2) throw new Error('一次最多换两张');

    const used = this.swapUsed[seat] || 0;
    if (used + list.length > 2) throw new Error('每人最多换两张');

    if (list.length === 0) {
      this.lastAction = { seat, type: 'swap-pass' };
      this._advanceSwap();
      return { count: 0, fee: 0, discarded: [] };
    }

    for (const i of list) {
      if (!Number.isInteger(i) || i < 0 || i >= p.hole.length) throw new Error('要换的底牌不存在');
    }

    const fee = list.length * this.swapFee;
    if (p.stack < fee) throw new Error(`换牌需要 ${fee} 筹码`);

    p.stack -= fee;
    p.swapPaid += fee;
    if (p.stack === 0) {
      p.allIn = true;
      p.acted = true;
    }

    const sorted = [...list].sort((a, b) => a - b);
    const discarded = [];
    for (let k = 0; k < sorted.length; k++) {
      const i = sorted[k];
      discarded.push(p.hole[i]);
      const fixed = this._swapDrawPositions && this._swapDrawPositions[seat];
      const pos = fixed ? fixed[used + k] : null;
      if (pos != null) {
        if (!Number.isInteger(pos) || pos < 0 || pos >= this._deck.length) {
          throw new Error('换牌发牌位置无效');
        }
        p.hole[i] = this._deck[pos];
      } else {
        p.hole[i] = this._draw();
      }
    }
    this.discarded.push(...discarded);
    p.swapped += sorted.length;
    this.swapUsed[seat] = used + sorted.length;
    this.lastAction = { seat, type: 'swap', count: sorted.length, fee, cards: sorted };

    if (this.swapUsed[seat] >= 2 || p.allIn || p.stack < this.swapFee) {
      this._advanceSwap();
    } else {
      this.actor = seat;
    }
    return { count: sorted.length, fee, discarded, indices: sorted };
  }

  /** 停手/超时：不换或结束第二次换牌机会 */
  swapPass(seat) {
    return this.swap(seat, []);
  }

  swapTimeout(seat) {
    return this.swapPass(seat);
  }

  _preflopFirstToAct() {
    const n = this.order.length;
    return n === 2
      ? this.sbSeat
      : this.order[(this._idx(this.bbSeat) + 1) % n];
  }

  _beginSwapRound() {
    this.phase = 'swap';
    // 这里不能重置下注圈：盲注已经下了，换完后翻牌前下注要从当前大盲额继续。

    const n = this.order.length;
    const dIdx = this._idx(this.dealerSeat);
    this.swapQueue = [];
    for (let k = 1; k <= n; k++) {
      const seat = this.order[(dIdx + k) % n];
      const p = this.bySeat.get(seat);
      if (!p || p.folded || p.allIn) continue;
      if (p.stack < this.swapFee) continue;
      this.swapQueue.push(seat);
    }
    this.swapIdx = -1;
    this.actor = null;

    if (!this.swapQueue.length) {
      this._finishSwapRound();
      return;
    }
    this._advanceSwap();
  }

  _advanceSwap() {
    for (let i = this.swapIdx + 1; i < this.swapQueue.length; i++) {
      const seat = this.swapQueue[i];
      const p = this.bySeat.get(seat);
      if (!p || p.folded || p.allIn) continue;
      if ((this.swapUsed[seat] || 0) >= 2) continue;
      if (p.stack < this.swapFee) continue;
      this.swapIdx = i;
      this.actor = seat;
      return;
    }
    this.actor = null;
    this._finishSwapRound();
  }

  _finishSwapRound() {
    this.phase = 'betting';
    this.swapDone = true;
    this.actor = null;

    // 换牌在翻牌前下注之前，换完接回正常翻前下注，下注结束后才发翻牌。
    this._resolveFrom(this._preflopFirstToAct(), true);
  }

  _reopen(raiser) {
    for (const q of this.players) {
      if (q === raiser || q.folded || q.allIn) continue;
      q.acted = false;
    }
  }

  _putIn(p, amount) {
    const amt = Math.min(amount, p.stack);
    p.stack -= amt;
    p.bet += amt;
    p.totalContributed += amt;
    if (p.stack === 0) {
      p.allIn = true;
      p.acted = true;
    }
    return amt;
  }

  _postAntes() {
    if (!this.ante) return;
    for (const seat of this.order) {
      const p = this.bySeat.get(seat);
      const amt = Math.min(this.ante, p.stack);
      if (amt <= 0) continue;
      p.stack -= amt;
      p.totalContributed += amt;
      if (p.stack === 0) {
        p.allIn = true;
        p.acted = true;
      }
    }
  }

  _postBlind(p, amount) {
    this._putIn(p, amount);
    this.lastAction = null;
  }

  // ---------- 推进 ----------

  _resolveFrom(fromSeat, inclusive) {
    for (;;) {
      if (this.complete) return;

      if (this.livePlayers().length === 1) {
        this._finishByFold(this.livePlayers()[0]);
        return;
      }

      const next = this._findNextActor(fromSeat, inclusive);
      if (next !== null) {
        this.actor = next;
        return;
      }

      // 换牌已经在发牌后、翻牌前下注前完成；这里只推进下注和公共牌。
      if (this.street === 'river') {
        this._showdown();
        return;
      }

      this._dealNextStreet();

      if (this.ableToAct().length <= 1) {
        while (this.street !== 'river') this._dealNextStreet();
        this._showdown();
        return;
      }

      this._resetStreet();
      fromSeat = this.order[(this._idx(this.dealerSeat) + 1) % this.order.length];
      inclusive = true;
    }
  }

  _findNextActor(fromSeat, inclusive) {
    const n = this.order.length;
    if (n === 0) return null;
    let start = this._idx(fromSeat);
    if (start < 0) start = 0;
    for (let k = inclusive ? 0 : 1; k <= n; k++) {
      const seat = this.order[(start + k) % n];
      if (this._needsAction(this.bySeat.get(seat))) return seat;
    }
    return null;
  }

  _resetStreet() {
    for (const p of this.players) {
      p.bet = 0;
      p.acted = false;
    }
    this.currentBet = 0;
    this.minRaise = this.bigBlind;
  }

  _dealNextStreet() {
    const i = STREETS.indexOf(this.street);
    this.street = STREETS[i + 1];
    if (this.street === 'flop') {
      this.board.push(this._drawBoard(), this._drawBoard(), this._drawBoard());
    } else {
      this.board.push(this._drawBoard());
    }
  }

  _drawBoard() {
    if (this._boardReserve) {
      const c = this._boardReserve[this._boardReservePos++];
      if (c == null) throw new Error('预留公共牌已用完');
      return c;
    }
    return this._draw();
  }

  _draw() {
    const c = this._deck[this._deckPos++];
    if (c == null) throw new Error('牌堆已空');
    return c;
  }

  _dealHoleCards() {
    const n = this.order.length;
    const dIdx = this._idx(this.dealerSeat);
    for (let round = 0; round < 2; round++) {
      for (let i = 1; i <= n; i++) {
        const seat = this.order[(dIdx + i) % n];
        this.bySeat.get(seat).hole.push(this._draw());
      }
    }
  }

  // ---------- 结算 ----------

  _finishByFold(winner) {
    const contributions = this.players.map((p) => ({
      seat: p.seat,
      totalContributed: p.totalContributed,
      folded: p.folded,
    }));

    const awards = new Map();
    // 逐层退还：每个层级只归最后一个未弃牌的人
    const levels = [...new Set(contributions.filter((c) => c.totalContributed > 0).map((c) => c.totalContributed))]
      .sort((a, b) => a - b);
    let prev = 0;
    for (const level of levels) {
      const payers = contributions.filter((c) => c.totalContributed >= level).length;
      const amount = (level - prev) * payers;
      prev = level;
      if (amount > 0) awards.set(winner.seat, (awards.get(winner.seat) || 0) + amount);
    }

    const fees = this._swapFeeTotal();
    if (fees > 0) awards.set(winner.seat, (awards.get(winner.seat) || 0) + fees);

    this._applyAwards(awards);
    this.complete = true;
    this.actor = null;
    this.result = {
      type: 'fold',
      winners: [winner.seat],
      awards: Object.fromEntries(awards),
      pots: fees > 0 ? [{ amount: fees, eligible: [winner.seat], winners: [winner.seat], kind: 'swap' }] : [],
      showdown: null,
    };
  }

  _showdown() {
    const contributions = this.players.map((p) => ({
      seat: p.seat,
      totalContributed: p.totalContributed,
      folded: p.folded,
    }));

    const evaluated = new Map();
    for (const p of this.players) {
      if (p.folded) continue;
      const ev = evaluateBest([...p.hole, ...this.board]);
      evaluated.set(p.seat, ev);
    }

    // 按投入层级拆分边池
    const scoreOf = (seat) => {
      const ev = evaluated.get(seat);
      return ev ? ev.score : null;
    };

    const { pots, awards } = settlePots(contributions, this.dealerSeat, scoreOf);

    // 换牌费是死钱：全部并入主池，由主池赢家拿走，不会因为没人跟注而退回。
    const fees = this._swapFeeTotal();
    if (fees > 0) {
      const mainWinners = pots[0]?.winners?.length
        ? pots[0].winners
        : this.livePlayers().map((p) => p.seat);
      if (mainWinners.length) {
        const feeAwards = new Map();
        this._splitAwards(fees, mainWinners, feeAwards);
        for (const [seat, amount] of feeAwards) {
          awards.set(seat, (awards.get(seat) || 0) + amount);
        }
        pots.push({
          amount: fees,
          eligible: mainWinners.slice(),
          winners: mainWinners.slice(),
          kind: 'swap',
        });
      }
    }

    this._applyAwards(awards);

    this.complete = true;
    this.actor = null;
    this.result = {
      type: 'showdown',
      winners: pots.flatMap((p) => p.winners),
      awards: Object.fromEntries(awards),
      pots,
      showdown: {
        evaluated: Object.fromEntries(
          [...evaluated.entries()].map(([seat, ev]) => [seat, {
            score: ev.score,
            cat: ev.cat,
            kickers: ev.kickers,
            best: ev.best,
          }]),
        ),
        board: this.board.slice(),
      },
    };
  }

  _swapFeeTotal() {
    return this.players.reduce((s, p) => s + (p.swapPaid || 0), 0);
  }

  _splitAwards(amount, winners, awards) {
    const allSeats = this.players.map((p) => p.seat).sort((a, b) => a - b);
    const order = (seat) => {
      const i = allSeats.indexOf(seat);
      const d = allSeats.indexOf(this.dealerSeat);
      if (i < 0 || d < 0) return Number.MAX_SAFE_INTEGER;
      return (i - d - 1 + allSeats.length) % allSeats.length;
    };
    const ordered = [...winners].sort((a, b) => order(a) - order(b));
    const base = Math.floor(amount / ordered.length);
    let remainder = amount - base * ordered.length;
    for (const seat of ordered) {
      let gain = base;
      if (remainder > 0) { gain += 1; remainder -= 1; }
      awards.set(seat, (awards.get(seat) || 0) + gain);
    }
  }

  _applyAwards(awards) {
    for (const [seat, amount] of awards) {
      const p = this.bySeat.get(seat);
      if (p) p.stack += amount;
    }
  }

  /** 联机中断：本手作废，所有人本手投入原样退回 */
  abortRefund(reason = 'disconnect') {
    if (this.complete) return false;
    for (const p of this.players) {
      p.stack += p.totalContributed + p.swapPaid;
      p.totalContributed = 0;
      p.swapPaid = 0;
      p.swapped = 0;
      p.bet = 0;
      p.acted = true;
    }
    this.currentBet = 0;
    this.phase = 'betting';
    this.swapDone = true;
    this.swapQueue = [];
    this.swapIdx = -1;
    this.complete = true;
    this.actor = null;
    this.result = { type: 'abort', winners: [], awards: {}, pots: [], showdown: null, reason };
    return true;
  }

  /** 联机发牌：把某一张牌写进牌堆的指定位置（公共牌在发街前填入） */
  setDeckCard(pos, card) {
    if (pos >= 0 && pos < this._deck.length) this._deck[pos] = card;
    // 换牌局在构造时已经把 5 张公共牌锁进预留区；联机在发街前才拿到真实牌面，
    // 因此必须同步更新预留区，否则翻牌会翻出占位牌。
    if (this._boardReserve && this._boardReserveStart >= 0) {
      const i = pos - this._boardReserveStart;
      if (i >= 0 && i < this._boardReserve.length) this._boardReserve[i] = card;
    }
  }

  /** 联机摊牌：写入某座位公开的底牌 */
  setHole(seat, cards) {
    const p = this.bySeat.get(seat);
    if (p) p.hole = cards.slice();
  }

  // ---------- 存档 ----------

  /** 序列化到可 JSON 存储的普通对象（用于中途存档） */
  snapshot() {
    return {
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      ante: this.ante,
      swapEnabled: this.swapEnabled,
      swapFee: this.swapFee,
      phase: this.phase,
      swapDone: this.swapDone,
      swapUsed: { ...this.swapUsed },
      swapQueue: this.swapQueue.slice(),
      swapIdx: this.swapIdx,
      discarded: this.discarded.slice(),
      boardReserve: this._boardReserve ? this._boardReserve.slice() : null,
      boardReserveStart: this._boardReserveStart,
      boardReservePos: this._boardReservePos,
      swapDrawPositions: this._swapDrawPositions
        ? Object.fromEntries(Object.entries(this._swapDrawPositions).map(([k, v]) => [k, v.slice()]))
        : null,
      deck: this._deck.slice(),
      deckPos: this._deckPos,
      board: this.board.slice(),
      street: this.street,
      players: this.players.map((p) => ({ ...p, hole: p.hole.slice() })),
      order: this.order.slice(),
      dealerSeat: this.dealerSeat,
      sbSeat: this.sbSeat,
      bbSeat: this.bbSeat,
      currentBet: this.currentBet,
      minRaise: this.minRaise,
      complete: this.complete,
      actor: this.actor,
      result: this.result,
      lastAction: this.lastAction,
    };
  }

  /** 从 snapshot() 的结果恢复，状态与存档时完全一致 */
  static restore(snap) {
    const h = Object.create(Hand.prototype);
    h.smallBlind = snap.smallBlind;
    h.bigBlind = snap.bigBlind;
    h.ante = snap.ante ?? 0;
    h.swapEnabled = !!snap.swapEnabled;
    h.swapFee = snap.swapFee ?? h.bigBlind;
    h.phase = snap.phase || 'betting';
    h.swapDone = snap.swapDone ?? !h.swapEnabled;
    h.swapUsed = { ...(snap.swapUsed || {}) };
    h.swapQueue = (snap.swapQueue || []).slice();
    h.swapIdx = snap.swapIdx ?? -1;
    h.discarded = (snap.discarded || []).slice();
    h._boardReserve = snap.boardReserve ? snap.boardReserve.slice() : null;
    h._boardReserveStart = snap.boardReserveStart ?? -1;
    h._boardReservePos = snap.boardReservePos ?? 0;
    h._swapDrawPositions = snap.swapDrawPositions
      ? Object.fromEntries(Object.entries(snap.swapDrawPositions).map(([k, v]) => [k, v.slice()]))
      : null;
    h._deck = snap.deck.slice();
    h._deckPos = snap.deckPos;
    h.board = snap.board.slice();
    h.street = snap.street;
    h.burned = false;
    h.players = snap.players.map((p) => ({
      ...p,
      hole: p.hole.slice(),
      swapPaid: p.swapPaid ?? 0,
      swapped: p.swapped ?? 0,
    }));
    h.bySeat = new Map(h.players.map((p) => [p.seat, p]));
    h.order = snap.order.slice();
    h.dealerSeat = snap.dealerSeat;
    h.sbSeat = snap.sbSeat;
    h.bbSeat = snap.bbSeat;
    h.currentBet = snap.currentBet;
    h.minRaise = snap.minRaise;
    h.complete = snap.complete;
    h.actor = snap.actor;
    h.result = snap.result;
    h.lastAction = snap.lastAction;
    return h;
  }
}