import { evaluateBest } from './cards.js';
import { settlePots } from './pot.js';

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
  constructor({ players, dealerSeat, smallBlind = 10, bigBlind = 20, ante = 0, deck }) {
    if (!Array.isArray(deck) || deck.length < 52) throw new Error('需要 52 张牌的牌堆');

    this.smallBlind = smallBlind;
    this.bigBlind = bigBlind;
    this.ante = Math.max(0, Math.floor(ante));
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

    // 翻牌前从大盲左手边开始
    const firstToAct = n === 2
      ? this.sbSeat
      : this.order[(this._idx(this.bbSeat) + 1) % n];

    this._resolveFrom(firstToAct, true);
  }

  // ---------- 查询 ----------

  get pot() {
    return this.players.reduce((s, p) => s + p.totalContributed, 0);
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
    if (!p || this.complete || this.actor !== seat) return [];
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

      // 本轮下注结束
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
      this.board.push(this._draw(), this._draw(), this._draw());
    } else {
      this.board.push(this._draw());
    }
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

    this._applyAwards(awards);
    this.complete = true;
    this.actor = null;
    this.result = {
      type: 'fold',
      winners: [winner.seat],
      awards: Object.fromEntries(awards),
      pots: [],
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
      p.stack += p.totalContributed;
      p.totalContributed = 0;
      p.bet = 0;
      p.acted = true;
    }
    this.currentBet = 0;
    this.complete = true;
    this.actor = null;
    this.result = { type: 'abort', winners: [], awards: {}, pots: [], showdown: null, reason };
    return true;
  }

  /** 联机发牌：把某一张牌写进牌堆的指定位置（公共牌在发街前填入） */
  setDeckCard(pos, card) {
    if (pos >= 0 && pos < this._deck.length) this._deck[pos] = card;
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
    h._deck = snap.deck.slice();
    h._deckPos = snap.deckPos;
    h.board = snap.board.slice();
    h.street = snap.street;
    h.burned = false;
    h.players = snap.players.map((p) => ({ ...p, hole: p.hole.slice() }));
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