// 多方洗牌协议 v1
//
// 思路：
//   1. 每人生成一个随机种子 seed，广播 H(handId|seat|seed) 作为承诺
//   2. 发第 pos 张牌时，由"链条"上的 5 个人依次用自己的置换函数作用一次
//      链条 = 其他 4 人（按座位序）+ 持牌人自己
//      所以只有最后一步（持牌人）能得到牌面
//   3. 每张牌的置换相互独立（由 seed + handId + pos + round 派生）
//   4. 因为各张牌独立抽取，可能出现重复牌。持牌人广播 H(card)，所有人比对
//      承诺即可发现重复（且不泄露牌面），重复的那张用 round+1 重发
//   5. 一手结束所有人公开 seed，任何人可重放验证
//
// 信任模型：作弊只能发生在"我拿到牌后谎报"，且必然在审计阶段暴露。
// 这是室友局的合理强度，远好于"房主说了算"。

import { sha256Bytes, sha256Hex, toBytes, bytesToHex } from './sha256.js?v=20261128e';

export const DECK_SIZE = 52;

export function randomBytes(n) {
  const b = new Uint8Array(n);
  if (!globalThis.crypto?.getRandomValues) throw new Error('当前环境不支持安全随机数');
  globalThis.crypto.getRandomValues(b);
  return b;
}

function concatBytes(...chunks) {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function makeRng(seed, tag) {
  const tagBytes = toBytes([tag]);
  const counter = new Uint8Array(4);
  const dv = new DataView(counter.buffer);
  let pool = new Uint8Array(0);
  let p = 0;
  let n = 0;
  return () => {
    if (p + 4 > pool.length) {
      dv.setUint32(0, n++, false);
      pool = sha256Bytes(concatBytes(seed, tagBytes, counter));
      p = 0;
    }
    const v = ((pool[p] << 24) | (pool[p + 1] << 16) | (pool[p + 2] << 8) | pool[p + 3]) >>> 0;
    p += 4;
    return v;
  };
}

/** 由 seed 派生第 pos 张牌所用的置换（round 用于重复牌重发） */
export function derivePermutation(seed, handId, pos, round = 0) {
  const rng = makeRng(seed, `${handId}|${pos}|${round}`);
  const a = new Uint8Array(DECK_SIZE);
  for (let i = 0; i < DECK_SIZE; i++) a[i] = i;
  for (let i = DECK_SIZE - 1; i > 0; i--) {
    const j = rng() % (i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/**
 * 本手的发牌计划：
 *   pos 0..9   座位两两分配（每人 2 张底牌）
 *   pos 10..14 公共牌（翻牌 3、转牌 1、河牌 1）
 */
export function cardPlan(seats) {
  const sorted = [...seats].sort((a, b) => a - b);
  const plan = [];
  sorted.forEach((seat, i) => {
    plan.push({ pos: 2 * i, owner: seat });
    plan.push({ pos: 2 * i + 1, owner: seat });
  });
  for (let k = 0; k < 5; k++) plan.push({ pos: 10 + k, owner: null });
  return plan;
}

export function chainFor(pos, owner, seats) {
  const sorted = [...seats].sort((a, b) => a - b);
  if (owner == null) return sorted;
  return [...sorted.filter((s) => s !== owner), owner];
}

/**
 * 按引擎实际抽牌顺序生成发牌计划（联机用）。
 *   order: 从庄家左手边开始、引擎抽底牌的顺序，长度 n
 *   pos 0..n-1    第一轮底牌
 *   pos n..2n-1   第二轮底牌
 *   pos 2n..2n+4  公共牌：翻牌 3 张、转牌 1 张、河牌 1 张
 *   swapSlots>0 时，每名玩家再预留 2 个补牌位，位于公共牌预留区之后。
 * 这样 pos 就是牌堆下标，引擎按顺序 _draw() 时正好拿到对应牌；
 * 换牌补位则由引擎按座位和已换张数显式取牌，未用到的位置不会被翻开。
 */
export function cardPlanForOrder(orderSeats, { swapSlots = 0 } = {}) {
  const order = [...orderSeats];
  const n = order.length;
  const plan = [];
  order.forEach((seat, i) => {
    plan.push({ pos: i, owner: seat, kind: 'hole' });
    plan.push({ pos: n + i, owner: seat, kind: 'hole' });
  });
  for (let k = 0; k < 5; k++) plan.push({ pos: 2 * n + k, owner: null, kind: 'board' });
  let pos = 2 * n + 5;
  if (swapSlots > 0) {
    for (const seat of order) {
      for (let k = 0; k < swapSlots; k++) {
        plan.push({ pos: pos++, owner: seat, kind: 'swap' });
      }
    }
  }
  return plan;
}

export { bytesToHex };

export const hexToBytes = (hex) => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

export const commitmentOf = (handId, card) => sha256Hex(handId, 'card', card);

/**
 * 单个玩家的洗牌节点。与网络解耦：只需要一个 bus，把消息送到其他节点。
 * bus.broadcast(from, msg)
 */
export class ShuffleNode {
  constructor({ seat, seats, handId, coordinatorSeat = null, bus, plan = null }) {
    this.seat = seat;
    this.seats = [...seats].sort((a, b) => a - b);
    this.handId = handId;
    this.coordinatorSeat = coordinatorSeat;
    this.bus = bus;

    this.seed = randomBytes(32);
    this.plan = plan
      ? plan.map((p) => ({ pos: p.pos, owner: p.owner }))
      : cardPlan(this.seats);
    this.planByPos = new Map(this.plan.map((p) => [p.pos, p]));

    this.commitments = new Map();   // seat -> hex
    this.rounds = new Map();        // pos -> round
    this.hashes = new Map();        // pos -> 牌的承诺
    this.myCards = new Map();       // pos -> 自己的底牌
    this.board = new Map();         // pos -> 公共牌
    this.myPositions = new Set(
      this.plan.filter((p) => p.owner === this.seat).map((p) => p.pos),
    );

    this.started = false;
    this.expected = new Set();      // 协调者：尚未结算的 pos
    this.batch = new Set();         // 协调者：这一轮新请求、还没有定型的 pos
    this.redealPasses = 0;
    this._resolving = false;
    this.errors = [];
  }

  get isCoordinator() {
    return this.coordinatorSeat != null && this.seat === this.coordinatorSeat;
  }

  // ---------- 启动 ----------

  start() {
    this.commitments.set(this.seat, sha256Hex(this.handId, this.seat, this.seed));
    this.bus.broadcast(this.seat, {
      t: 'commit',
      seat: this.seat,
      hash: sha256Hex(this.handId, this.seat, this.seed),
    });
    // 其他承诺可能比 handStart 先到；如果就差自己的承诺，这里补一次检查
    if (this.isCoordinator && !this.started && this.commitments.size === this.seats.length) {
      this.started = true;
      this.onReady?.();
    }
  }

  // 协调者发起某张牌的发放
  request(pos) {
    const round = this.rounds.get(pos) ?? 0;
    this.rounds.set(pos, round);
    this.batch.add(pos);
    this.expected.add(pos);
    this.hashes.delete(pos);
    this.myCards.delete(pos);
    this.board.delete(pos);
    this.bus.broadcast(this.seat, { t: 'dealStart', pos, round });
    if (this._chain(pos)[0] === this.seat) this._apply(pos, round, 0, pos);
  }

  requestAll(positions) {
    for (const pos of positions) this.request(pos);
  }

  // ---------- 收消息 ----------

  onMessage(from, msg) {
    switch (msg.t) {
      case 'commit': {
        this.commitments.set(msg.seat, msg.hash);
        if (this.isCoordinator && !this.started && this.commitments.size === this.seats.length) {
          this.started = true;
          this.onReady?.();
        }
        return;
      }
      case 'dealStart': {
        if (!this._acceptRound(msg.pos, msg.round)) return;
        this.myCards.delete(msg.pos);
        this.board.delete(msg.pos);
        this.hashes.delete(msg.pos);
        const chain = this._chain(msg.pos);
        if (chain[0] === this.seat) this._apply(msg.pos, msg.round, 0, msg.pos);
        return;
      }
      case 'step': {
        if (!this._acceptRound(msg.pos, msg.round)) return;
        const chain = this._chain(msg.pos);
        if (chain[msg.step] !== this.seat) return;
        this._apply(msg.pos, msg.round, msg.step, msg.value);
        return;
      }
      case 'hole': {
        if (!this._acceptRound(msg.pos, msg.round)) return;
        this.hashes.set(msg.pos, msg.hash);
        this._resolved(msg.pos);
        return;
      }
      case 'board': {
        if (!this._acceptRound(msg.pos, msg.round)) return;
        this.board.set(msg.pos, msg.card);
        this.hashes.set(msg.pos, commitmentOf(this.handId, msg.card));
        this._resolved(msg.pos);
        return;
      }
      default:
        return;
    }
  }

  _acceptRound(pos, round) {
    const cur = this.rounds.get(pos) ?? 0;
    if (round < cur) return false;
    if (round > cur) this.rounds.set(pos, round);
    return true;
  }

  _chain(pos) {
    const entry = this.planByPos.get(pos);
    return chainFor(pos, entry.owner, this.seats);
  }

  _apply(pos, round, step, value) {
    const perm = derivePermutation(this.seed, this.handId, pos, round);
    const out = perm[value];
    const chain = this._chain(pos);

    if (step + 1 < chain.length) {
      this.bus.broadcast(this.seat, { t: 'step', pos, round, step: step + 1, value: out });
      return;
    }

    // 我是链条最后一环
    const entry = this.planByPos.get(pos);
    if (entry.owner == null) {
      this.board.set(pos, out);
      const hash = commitmentOf(this.handId, out);
      this.hashes.set(pos, hash);
      this.bus.broadcast(this.seat, { t: 'board', pos, round, card: out });
      this._resolved(pos);
    } else {
      const hash = commitmentOf(this.handId, out);
      this.myCards.set(pos, out);
      this.hashes.set(pos, hash);
      this.bus.broadcast(this.seat, { t: 'hole', pos, round, hash });
      this._resolved(pos);
    }
  }

  _resolved(pos) {
    if (!this.isCoordinator) return;
    if (!this.expected.has(pos)) return;
    this.expected.delete(pos);
    if (this.expected.size === 0) this._resolveCollisions();
  }

  // ---------- 重复牌处理（仅协调者） ----------

  _resolveCollisions() {
    if (this._resolving) return;
    this._resolving = true;

    let redeal = [];
    try {
      this.redealPasses++;
      if (this.redealPasses > 200) {
        this.errors.push('重复牌重发次数过多，可能有人作恶');
        return;
      }

      const byHash = new Map();
      for (const [pos, hash] of this.hashes) {
        if (!byHash.has(hash)) byHash.set(hash, []);
        byHash.get(hash).push(pos);
      }

      for (const positions of byHash.values()) {
        if (positions.length < 2) continue;
        positions.sort((a, b) => a - b);
        // 只有这一轮刚请求、还没交付的牌位可以重发。已经发到玩家手里的
        // 牌绝不能事后改掉：引擎已经用旧牌开局，客户端再收到新牌就会出现
        // “公共牌和底牌是同一张”的重复。
        const fresh = positions.filter((pos) => this.batch.has(pos));
        if (!fresh.length) {
          this.errors.push(`已定型的牌位出现重复：${positions.join(', ')}`);
          continue;
        }
        const old = positions.filter((pos) => !this.batch.has(pos));
        redeal.push(...(old.length ? fresh : fresh.slice(1)));
      }

      if (redeal.length === 0) {
        this.batch.clear();
        this.onSettled?.();
        return;
      }

      redeal.sort((a, b) => a - b);
      this.batch = new Set(redeal);
      for (const pos of redeal) {
        const round = (this.rounds.get(pos) ?? 0) + 1;
        this.rounds.set(pos, round);
        this.hashes.delete(pos);
        this.myCards.delete(pos);
        this.board.delete(pos);
        this.expected.add(pos);
        this.bus.broadcast(this.seat, { t: 'dealStart', pos, round });
        if (this._chain(pos)[0] === this.seat) this._apply(pos, round, 0, pos);
      }
    } finally {
      this._resolving = false;
    }

    if (this.expected.size === 0 && redeal.length > 0) this._resolveCollisions();
  }

  // ---------- 对外读取 ----------

  /** 本节点已知的牌：自己的底牌 + 公共牌 */
  knownCards() {
    return {
      mine: [...this.myCards.entries()].sort((a, b) => a[0] - b[0]),
      board: [...this.board.entries()].sort((a, b) => a[0] - b[0]),
    };
  }

  revealSeed() {
    return { seat: this.seat, seed: this.seed };
  }
}

/**
 * 审计：给定所有人公开的 seed，重放整手牌，验证每张牌确实来自承诺的置换链。
 * 返回 { ok, errors }
 */
export function verifyDeal({ handId, seats, plan, rounds, cards, seeds }) {
  const errors = [];
  const seedBySeat = new Map(Object.entries(seeds).map(([k, v]) => [Number(k), v]));
  for (const entry of plan) {
    const { pos, owner } = entry;
    const round = rounds[pos] ?? 0;
    const chain = chainFor(pos, owner, seats);
    let v = pos;
    for (const seat of chain) {
      const seed = seedBySeat.get(seat);
      if (!seed) { errors.push(`缺少座位 ${seat} 的 seed`); continue; }
      v = derivePermutation(seed, handId, pos, round)[v];
    }
    if (cards[pos] !== v) errors.push(`pos ${pos} 期望 ${cards[pos]}，重放得到 ${v}`);
  }
  return { ok: errors.length === 0, errors };
}