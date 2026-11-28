// 联机对局控制器
//
// 职责：
//   - 用 Trystero 房间做信令与消息总线（net.js）
//   - 房主（在线座位号最小的人）分配座位、发牌、推进手数
//   - 每手牌用多方洗牌（shuffle.js）发底牌和公共牌，摊牌时各自公开底牌
//   - 所有客户端跑同一份 engine.js；任何非法动作都会被本地规则拒绝
//
// 断线策略：一手牌里只要有人掉线，就由新房主宣布本手作废、筹码退回，
// 等大家回到大厅状态后再开下一手。这样不会出现"少一个人的洗牌链"。

import { Hand } from './engine.js?v=20261128f';
import {
  ShuffleNode, cardPlanForOrder, commitmentOf, verifyDeal,
  bytesToHex, hexToBytes,
} from './shuffle.js?v=20261128f';
import { sha256Hex } from './sha256.js?v=20261128f';
import { openRoom, randomToken } from './net.js?v=20261128f';
import { EMOJI_IDS, TAUNT_IDS } from './interact.js?v=20261128f';

export const SEATS = [0, 1, 2, 3, 4];
export const TURN_MS = 45000;
export const SWAP_MS = 40000;
// 开局前等所有人两两直连（P2P 网状连接）建好，避免三/五人桌有人漏收洗牌消息。
// 连接通常在 1 秒内建好；超时就让房主重试，而不是卡在“正在多人洗牌”。
export const PREPARE_MS = 15000;
// 收到「牌已定型」后统一等这么久再开始发牌演出，给各客户端留出建牌局的时间。
// 用「本地收到消息后再加固定延迟」而不是绝对时间戳，避免手机之间系统时钟偏差。
export const DEAL_DELAY_MS = 600;

const DEFAULT_SETTINGS = { startStack: 2000, smallBlind: 10, bigBlind: 20, ante: 0, swapEnabled: true };

function log(...args) {
  if (typeof console !== 'undefined') console.debug('[online]', ...args);
}

export class OnlineSession {
  constructor({
    game, roomId, clientId, name, settings = {}, isCreator = false,
    onChange, toast, onAudit, onClosed,
  }) {
    this.game = game;
    this.roomId = roomId;
    this.clientId = clientId;
    this.name = name;
    this.isCreator = isCreator;
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.onChange = onChange || (() => {});
    this.toast = toast || (() => {});
    this.onAudit = onAudit || (() => {});
    this.onClosed = onClosed || (() => {});

    this.phase = 'connecting';
    this.connectStartedAt = Date.now();
    this.seats = SEATS.map((seat) => ({ seat, clientId: null, name: '', online: false }));
    this.mySeat = null;
    this.adminSeat = null;
    this.stacks = {};
    this.handNo = 0;
    this.dealerSeat = null;
    this.hand = null;
    this.handId = null;
    this.activeSeats = [];
    this.participants = [];
    this.node = null;
    this.prepare = null;            // 开局前的「全员网络就绪」握手
    this.pending = null;
    this.actQueue = new Map();
    this.actionSeq = 0;
    this.shufBacklog = new Map();   // handNo -> 还没建好洗牌节点时收到的 shuf 消息
    this.earlyMsgs = [];            // 本手牌建立前收到的动作/摊牌/种子
    this.preDeal = null;            // 盲注直接全下时的特殊发牌流程
    this.lastSettled = null;        // 协调者确认「这批牌已定型」的标记
    this.dealStartAt = 0;           // 本地计算的发牌演出开始时间，不是跨设备时间戳
    this.revealEntries = new Map();
    this.revealPositions = new Map();
    this.revealedSeats = new Set();
    this.myRevealSent = false;
    this.revealAsked = new Set();
    this.swapState = new Map();
    this.swapPlan = new Map();
    this.swapAuditEntries = new Map();
    this.swapRevealSeen = new Set();
    this.mySwapRevealSent = false;
    this.swapTurnSeat = null;
    this.swapTurnEndsAt = 0;
    this.seeds = new Map();
    this.auditDone = false;
    this.turnEndsAt = 0;
    this.turnTimer = null;
    this.clockTimer = null;
    this.stallTimer = null;
    this.leaveAbortTimer = null;
    this.disbandTimer = null;
    this.stalled = false;
    this.cheat = null;
    this.peerInfo = new Map();
    this.seatPeer = new Map();
    this.closed = false;

    if (isCreator) {
      this.seats[0] = { seat: 0, clientId, name, online: true };
      this.mySeat = 0;
      this.adminSeat = 0;
      this.phase = 'waiting';
      for (const s of this.seats) this.stacks[s.seat] = this.settings.startStack;
    }

    this.net = openRoom({
      code: roomId,
      onJoin: (peerId) => this.onPeerJoin(peerId),
      onLeave: (peerId) => this.onPeerLeave(peerId),
      onMessage: (msg, peerId) => this.onMessage(msg, peerId),
    });

    this.clockTimer = setInterval(() => this.tickClock(), 500);
    this.onChange();
  }

  // ---------- 基础状态 ----------

  get isAdmin() {
    return this.mySeat != null && this.mySeat === this.adminSeat;
  }

  get isCoordinator() {
    return this.participants.length > 0 && Math.min(...this.participants) === this.mySeat;
  }

  get onlineCount() {
    return this.seats.filter((s) => s.online).length;
  }

  get canNextHand() {
    return this.isAdmin && this.phase === 'intermission'
      && this.seats.filter((s) => s.online && s.clientId && (this.stacks[s.seat] ?? 0) > 0).length >= 2;
  }

  myName() {
    return this.seats[this.mySeat]?.name || this.name;
  }

  cardsRevealed(seat) {
    return this.revealedSeats.has(seat);
  }

  broadcast(msg) {
    if (this.closed) return;
    this.net.send(msg);
  }

  sendTo(msg, peerId) {
    if (this.closed) return;
    this.net.send(msg, [peerId]);
  }

  onChangeNow() {
    try { this.onChange(); } catch (err) { console.warn(err); }
  }

  // ---------- 连接 ----------

  onPeerJoin(peerId) {
    // 互相打招呼；房主收到 hello 后负责分配座位并广播大厅
    this.net.send({ t: 'hello', v: 1, clientId: this.clientId, name: this.myName() }, [peerId]);
  }

  onPeerLeave(peerId) {
    const info = this.peerInfo.get(peerId);
    this.peerInfo.delete(peerId);
    let leftSeat = null;
    for (const [seat, id] of this.seatPeer) {
      if (id === peerId) {
        this.seatPeer.delete(seat);
        leftSeat = seat;
        break;
      }
    }
    // 非房主加入时可能先收到对方的 hello、后收到 lobby，此时还没有
    // seatPeer 映射。用 hello 里的 clientId 补一次查找，否则房主掉线
    // 会被永远当成在线，房间看起来就“还在”。
    if (leftSeat == null && info?.clientId) {
      const known = this.seats.find((s) => s.clientId === info.clientId);
      if (known) leftSeat = known.seat;
    }
    if (leftSeat != null) {
      const s = this.seats[leftSeat];
      if (s) s.online = false;
    }
    this.recomputeAdmin();

    const active = this.hand && !this.hand.complete;
    if (active || this.phase === 'dealing') {
      // 等一拍再作废：如果是房主掉线，新房主会接手广播
      clearTimeout(this.leaveAbortTimer);
      this.leaveAbortTimer = setTimeout(() => {
        if (this.isAdmin && (this.phase === 'playing' || this.phase === 'dealing')) {
          this.abort('disconnect');
        }
      }, 900);
    }
    if (this.isAdmin) this.broadcastLobby();
    this.onChangeNow();
  }

  recomputeAdmin() {
    const online = this.seats.filter((s) => s.clientId && s.online).map((s) => s.seat);
    const next = online.length ? Math.min(...online) : null;
    if (next !== this.adminSeat) {
      this.adminSeat = next;
      if (this.isAdmin) this.broadcastLobby();
    }
  }

  onHello(msg, peerId) {
    if (!msg.clientId) return;
    this.peerInfo.set(peerId, { clientId: msg.clientId, name: msg.name });

    const known = this.seats.find((s) => s.clientId === msg.clientId);
    if (known) {
      known.online = true;
      if (msg.name) known.name = msg.name;
      this.seatPeer.set(known.seat, peerId);
      if (this.mySeat == null && msg.clientId === this.clientId) this.mySeat = known.seat;
      if (this.isAdmin) this.broadcastLobby();
      this.onChangeNow();
      return;
    }

    if (msg.clientId === this.clientId) return;

    // 只有房主负责安排座位；还没入座的玩家收到别人的 hello 时什么也不做，
    // 否则会把「连接中」误判成「牌局进行中」而把房主踢掉。
    if (!this.isAdmin) return;
    if (this.phase !== 'waiting') {
      this.sendTo({ t: 'reject', reason: '牌局进行中，无法加入' }, peerId);
      return;
    }

    const free = this.seats.find((s) => !s.clientId);
    if (!free) {
      this.sendTo({ t: 'reject', reason: '房间满了（最多 5 人）' }, peerId);
      return;
    }
    free.clientId = msg.clientId;
    free.name = msg.name || `玩家${free.seat + 1}`;
    free.online = true;
    this.stacks[free.seat] = this.settings.startStack;
    this.seatPeer.set(free.seat, peerId);
    this.broadcastLobby();
    // 对方可能在入座前就收到过我们的 hello、但因为还不知道座位而忽略了。
    // 入座后再发一次，让它能建立 peerId ↔ clientId ↔ 座位 的对应。
    this.sendTo({ t: 'hello', v: 1, clientId: this.clientId, name: this.myName() }, peerId);
    this.onChangeNow();
  }

  broadcastLobby() {
    if (!this.isAdmin) return;
    this.broadcast({
      t: 'lobby',
      seats: this.seats.map(({ seat, clientId, name, online }) => ({ seat, clientId, name, online })),
      settings: this.settings,
      phase: this.phase,
      handNo: this.handNo,
      stacks: this.stacks,
      adminSeat: this.adminSeat,
    });
  }

  applyLobby(msg) {
    if (!Array.isArray(msg.seats)) return;
    this.seats = SEATS.map((seat) => {
      const s = msg.seats.find((x) => x.seat === seat);
      return s ? { seat, clientId: s.clientId, name: s.name, online: !!s.online } : { seat, clientId: null, name: '', online: false };
    });
    if (msg.settings) this.settings = { ...this.settings, ...msg.settings };
    if (msg.stacks) this.stacks = { ...msg.stacks };
    if (typeof msg.adminSeat === 'number') this.adminSeat = msg.adminSeat;

    const mine = this.seats.find((s) => s.clientId === this.clientId);
    if (mine) this.mySeat = mine.seat;

    if (msg.phase === 'waiting' && !this.hand) this.phase = 'waiting';
    else if (msg.phase === 'intermission' && (!this.hand || this.hand.complete)) this.phase = 'intermission';
    else if ((msg.phase === 'playing' || msg.phase === 'dealing') && !this.hand) {
      // 中途重连：本手已经不在自己手里了，等下一手；start/handStart 到了会覆盖
      this.phase = 'intermission';
    }

    for (const s of this.seats) {
      if (!s.clientId) continue;
      if (this.stacks[s.seat] == null) this.stacks[s.seat] = this.settings.startStack;
    }
    this.onChangeNow();
  }

  onReject(msg) {
    this.close(String(msg.reason || '无法加入房间'));
  }

  // ---------- 消息分发 ----------

  onMessage(msg, peerId) {
    if (!msg || typeof msg.t !== 'string') return;

    // 洗牌消息可能比 handStart 先到（不同 peer 的连接独立排序），先按手号存着
    if (msg.t === 'shuf') {
      if (!this.node || msg.handNo !== this.handNo) {
        const list = this.shufBacklog.get(msg.handNo) || [];
        if (list.length < 400) list.push({ from: msg.from, msg: msg.msg });
        this.shufBacklog.set(msg.handNo, list);
        return;
      }
      this.node.onMessage(msg.from, msg.msg);
      this.finishDeal();
      this.advancePending();
      this.tryFinishPreDeal();
      return;
    }

    // hand 建好之前的动作/摊牌/种子也要等一等，不能直接丢
    if (!this.hand && msg.handNo === this.handNo
      && ['act', 'reveal', 'holeReveal', 'seed'].includes(msg.t)) {
      if (this.earlyMsgs.length < 200) this.earlyMsgs.push(msg);
      return;
    }

    switch (msg.t) {
      case 'hello': return this.onHello(msg, peerId);
      case 'lobby': return this.applyLobby(msg);
      case 'start': return this.onStart(msg);
      case 'prepare': return this.onPrepareMsg(msg);
      case 'ready': return this.onReadyMsg(msg);
      case 'prepareAbort': return this.onPrepareAbort(msg);
      case 'handStart': return this.onHandStart(msg);
      case 'holeReady': return this.onHoleReadyMsg(msg);
      case 'dealSettled': return this.onDealSettled(msg);
      case 'act': return this.onActMsg(msg);
      case 'swap': return this.onActMsg(msg);
      case 'swapReveal': return this.onSwapReveal(msg);
      case 'reveal': return this.onRevealMsg(msg);
      case 'holeReveal': return this.onHoleReveal(msg);
      case 'seed': return this.onSeed(msg);
      case 'abort': return this.onAbortMsg(msg);
      case 'roomClosed': return this.onRoomClosed(msg);
      case 'reject': return this.onReject(msg);
      case 'emote':
      case 'taunt': return this.onInteractionMsg(msg, peerId);
      default: return;
    }
  }

  // ---------- 表情 / 快捷语音 ----------

  sendInteraction(kind, id) {
    if (this.closed || this.mySeat == null) return false;
    const ids = kind === 'emote' ? EMOJI_IDS : kind === 'taunt' ? TAUNT_IDS : null;
    if (!ids || !ids.has(id)) return false;
    this.broadcast({
      t: kind, handNo: this.handNo, seat: this.mySeat, id,
    });
    return true;
  }

  onInteractionMsg(msg, peerId) {
    // 只接受当前这手牌、当前房间成员发的消息；座位必须和 hello 里的 clientId 对得上。
    if (this.closed || !this.hand || msg.handNo !== this.handNo) return;
    const seat = msg.seat;
    if (!Number.isInteger(seat) || seat < 0 || seat >= SEATS.length) return;
    if (seat === this.mySeat) return;
    const ids = msg.t === 'emote' ? EMOJI_IDS : TAUNT_IDS;
    if (typeof msg.id !== 'string' || !ids.has(msg.id)) return;
    const info = this.peerInfo.get(peerId);
    const s = this.seats[seat];
    if (!info || !s || !s.clientId || s.clientId !== info.clientId) return;
    this.game.showInteraction(seat, msg.t, msg.id, { remote: true });
  }

  // ---------- 开局 / 发牌 ----------

  startGame() {
    if (!this.isAdmin || this.phase !== 'waiting') return;
    const online = this.seats.filter((s) => s.clientId && s.online);
    if (online.length < 2) {
      this.toast('至少需要 2 名在线玩家');
      return;
    }
    this.phase = 'dealing';
    this.handNo = 0;
    this.dealerSeat = null;
    this.broadcast({ t: 'start', settings: this.settings, adminSeat: this.adminSeat });
    this.broadcastLobby();
    this.onChangeNow();
    this.beginHand();
  }

  onStart(msg) {
    if (!['waiting', 'connecting', 'intermission'].includes(this.phase)) return;
    if (msg.settings) this.settings = { ...this.settings, ...msg.settings };
    this.phase = 'dealing';
    this.handNo = 0;
    this.game.mode = 'online';
    this.game.online = this;
    this.game.mySeat = this.mySeat ?? 0;
    this.onChangeNow();
  }

  nextDealer(active) {
    if (this.dealerSeat == null) return Math.min(...active);
    for (let i = 1; i <= 5; i++) {
      const s = (this.dealerSeat + i) % 5;
      if (active.includes(s)) return s;
    }
    return Math.min(...active);
  }

  beginHand() {
    if (!this.isAdmin) return;
    const active = this.seats
      .filter((s) => s.clientId && s.online && (this.stacks[s.seat] ?? 0) > 0)
      .map((s) => s.seat);
    if (active.length < 2) {
      this.phase = 'waiting';
      this.toast('至少需要 2 名有筹码的在线玩家');
      this.onChangeNow();
      return;
    }
    const participants = this.seats.filter((s) => s.clientId && s.online).map((s) => s.seat);
    const dealerSeat = this.nextDealer(active);
    const msg = {
      t: 'handStart',
      handNo: this.handNo + 1,
      handId: randomToken(16),
      dealerSeat,
      active,
      participants,
      stacks: { ...this.stacks },
      settings: { ...this.settings },
    };
    // 不直接发 handStart：先让每个人确认自己和所有参与者都已直连，
    // 否则洗牌置换的某一步消息会在连接建好前丢掉，牌桌永远停在“正在多人洗牌”。
    this.startPrepare(msg);
  }

  // ---------- 开局前的网络就绪握手 ----------

  clearPrepare() {
    if (!this.prepare) return;
    clearTimeout(this.prepare.poll);
    clearTimeout(this.prepare.timer);
    this.prepare = null;
  }

  startPrepare(msg) {
    this.clearPrepare();
    this.prepare = {
      msg,
      handNo: msg.handNo,
      handId: msg.handId,
      participants: [...new Set(msg.participants)].sort((a, b) => a - b),
      ready: new Set(),
      sentReady: false,
      started: false,
      startedAt: Date.now(),
      poll: null,
      timer: null,
    };
    this.broadcast({
      t: 'prepare',
      handNo: msg.handNo,
      handId: msg.handId,
      participants: this.prepare.participants,
    });
    this.checkPrepare();
  }

  onPrepareMsg(msg) {
    if (this.closed || this.mySeat == null) return;
    if (!Number.isInteger(msg.handNo) || typeof msg.handId !== 'string') return;
    if (!Array.isArray(msg.participants)) return;
    const participants = [...new Set(msg.participants)];
    if (!participants.length || participants.some((s) => !Number.isInteger(s) || s < 0 || s >= SEATS.length)) return;
    if (!participants.includes(this.mySeat)) return;

    // 同一手重复收到 prepare：把就绪回执再补发一次，防止上一份丢失。
    if (this.prepare && this.prepare.handId === msg.handId) {
      if (this.prepare.sentReady) {
        this.broadcast({ t: 'ready', handNo: this.prepare.handNo, handId: this.prepare.handId, seat: this.mySeat });
        if (this.isAdmin) this.onReadyMsg({ handNo: this.prepare.handNo, handId: this.prepare.handId, seat: this.mySeat });
      }
      return;
    }
    if (msg.handNo <= this.handNo) return;
    if (this.hand && !this.hand.complete) return;

    this.clearPrepare();
    this.prepare = {
      msg: null,
      handNo: msg.handNo,
      handId: msg.handId,
      participants: participants.sort((a, b) => a - b),
      ready: new Set(),
      sentReady: false,
      started: false,
      startedAt: Date.now(),
      poll: null,
      timer: null,
    };
    if (this.isAdmin) {
      const p = this.prepare;
      p.timer = setTimeout(() => {
        if (this.prepare === p && !p.started) this.failPrepare('网络连接不完整，请重试开局');
      }, PREPARE_MS);
    }
    this.checkPrepare();
  }

  checkPrepare() {
    const p = this.prepare;
    if (!p || p.started || this.closed) return;
    const need = p.participants.length - 1;
    if (this.net.peers().length >= need) {
      if (!p.sentReady) {
        p.sentReady = true;
        this.broadcast({ t: 'ready', handNo: p.handNo, handId: p.handId, seat: this.mySeat });
        if (this.isAdmin) this.onReadyMsg({ handNo: p.handNo, handId: p.handId, seat: this.mySeat });
      }
      return;
    }
    if (Date.now() - p.startedAt < PREPARE_MS) {
      p.poll = setTimeout(() => this.checkPrepare(), 150);
    } else if (this.isAdmin) {
      this.failPrepare('网络连接不完整，请重试开局');
    } else {
      this.toast('网络连接不完整，等待房主重试');
    }
  }

  onReadyMsg(msg) {
    if (!this.isAdmin) return;
    const p = this.prepare;
    if (!p || msg.handId !== p.handId || msg.handNo !== p.handNo) return;
    if (!p.participants.includes(msg.seat)) return;
    p.ready.add(msg.seat);
    if (!p.participants.every((s) => p.ready.has(s))) return;

    p.started = true;
    clearTimeout(p.poll);
    clearTimeout(p.timer);
    const handMsg = p.msg;
    this.prepare = null;
    if (!handMsg) return;
    this.handNo = handMsg.handNo;
    this.dealerSeat = handMsg.dealerSeat;
    this.broadcast(handMsg);
    this.onHandStart(handMsg);
  }

  failPrepare(reason) {
    const p = this.prepare;
    if (!p) return;
    this.broadcast({ t: 'prepareAbort', handNo: p.handNo, handId: p.handId, reason });
    this.clearPrepare();
    this.phase = this.handNo > 0 ? 'intermission' : 'waiting';
    this.toast(reason);
    this.onChangeNow();
  }

  onPrepareAbort(msg) {
    const p = this.prepare;
    if (!p || msg.handId !== p.handId) return;
    this.clearPrepare();
    this.phase = this.handNo > 0 ? 'intermission' : 'waiting';
    this.toast(String(msg.reason || '开局失败，请重试'));
    this.onChangeNow();
  }

  onHandStart(msg) {
    if (this.handId === msg.handId) return;
    if (this.hand && !this.hand.complete) return;
    if (msg.handNo < this.handNo) return;
    if (this.mySeat == null) return;
    this.clearPrepare();

    this.handNo = msg.handNo;
    this.handId = msg.handId;
    this.dealerSeat = msg.dealerSeat;
    this.activeSeats = [...msg.active].sort((a, b) => a - b);
    this.participants = [...(msg.participants || msg.active)].sort((a, b) => a - b);
    this.settings = { ...this.settings, ...msg.settings };
    if (msg.stacks) this.stacks = { ...msg.stacks };
    this.hand = null;
    this.pending = null;
    this.actQueue.clear();
    this.actionSeq = 0;
    this.earlyMsgs = [];
    this.preDeal = null;
    this.lastSettled = null;
    this.dealStartAt = 0;
    this.revealEntries.clear();
    this.revealPositions.clear();
    this.revealedSeats.clear();
    this.myRevealSent = false;
    this.revealAsked.clear();
    this.swapState.clear();
    this.swapPlan.clear();
    this.swapAuditEntries.clear();
    this.swapRevealSeen.clear();
    this.mySwapRevealSent = false;
    this.swapTurnSeat = null;
    this.swapTurnEndsAt = 0;
    this.seeds.clear();
    this.auditDone = false;
    this.resultSig = null;
    this.cheat = null;
    this.stalled = false;
    this.phase = 'dealing';
    this.game.mode = 'online';
    this.game.online = this;
    this.game.mySeat = this.mySeat;
    this.game.clearInteractions();
    this.turnEndsAt = 0;
    clearTimeout(this.turnTimer);

    const active = this.activeSeats;
    const order = [...active];
    const dIdx = order.indexOf(this.dealerSeat);
    const n = order.length;
    const holeOrder = Array.from({ length: n }, (_, k) => order[(dIdx + 1 + k) % n]);
    const useSwap = this.settings.swapEnabled !== false;
    this.plan = cardPlanForOrder(holeOrder, { swapSlots: useSwap ? 2 : 0 });
    this.holePositions = this.plan.filter((p) => p.owner != null && p.kind === 'hole').map((p) => p.pos);
    this.boardBase = 2 * n;

    // 换牌补位：每个座位两个固定牌堆位置，换第 1/2 张时按顺序请求。
    // 所有客户端从同一份 plan 推导，不依赖房主临时分配。
    for (const seat of holeOrder) {
      const positions = this.plan
        .filter((p) => p.owner === seat && p.kind === 'swap')
        .map((p) => p.pos)
        .sort((a, b) => a - b);
      this.swapPlan.set(seat, positions);
      const holes = this.plan
        .filter((p) => p.owner === seat && p.kind === 'hole')
        .map((p) => p.pos)
        .sort((a, b) => a - b);
      this.swapState.set(seat, {
        slots: holes.slice(0, 2),
        next: 0,
        lineage: [],
        swaps: [],
      });
    }

    this.node = new ShuffleNode({
      seat: this.mySeat,
      seats: this.participants,
      handId: this.handId,
      coordinatorSeat: Math.min(...this.participants),
      plan: this.plan,
      bus: {
        broadcast: (from, m) => this.broadcast({ t: 'shuf', handNo: this.handNo, from, msg: m }),
      },
    });
    this.node.onReady = () => this.node.requestAll(this.holePositions);
    this.node.onSettled = () => {
      // 先宣布这批牌已经定型（包括重复牌重发），客户端收到后才把牌写进引擎
      this.lastSettled = { rounds: Object.fromEntries(this.node.rounds) };
      this.dealStartAt = Date.now() + DEAL_DELAY_MS;
      this.broadcast({
        t: 'dealSettled', handNo: this.handNo, rounds: this.lastSettled.rounds, dealInMs: DEAL_DELAY_MS,
      });
      this.broadcast({ t: 'holeReady', handNo: this.handNo, dealInMs: DEAL_DELAY_MS });
      this.finishDeal();
      // 房主自己的洗牌消息不会经过网络回调，必须在这里主动推进
      // 换牌/公共牌的等待，否则会一直停在「结算中」。
      // 放到微任务里，避免在 request() 的调用栈内重入 advancePending。
      queueMicrotask(() => {
        if (this.closed) return;
        this.advancePending();
        this.tryFinishPreDeal();
      });
    };

    // 补上在 handStart 之前就收到的洗牌消息（承诺、发牌指令等）
    const backlog = this.shufBacklog.get(this.handNo);
    if (backlog) {
      this.shufBacklog.delete(this.handNo);
      for (const item of backlog) this.node.onMessage(item.from, item.msg);
    }

    this.onChangeNow();
    this.game.toast('正在多人洗牌…');
    this.node.start();
  }

  onHoleReadyMsg(msg) {
    if (msg.handNo !== this.handNo) return;
    if (!this.dealStartAt) this.dealStartAt = Date.now() + this.dealDelayFrom(msg);
    if (this.hand) return;
    this.finishDeal();
  }

  /** 对手发来的「延迟多久开始发牌」；异常值兜底成默认 600ms */
  dealDelayFrom(msg) {
    const n = Number(msg && msg.dealInMs);
    if (!Number.isFinite(n)) return DEAL_DELAY_MS;
    return Math.min(3000, Math.max(0, n));
  }

  onDealSettled(msg) {
    if (msg.handNo !== this.handNo) return;
    if (!this.dealStartAt) this.dealStartAt = Date.now() + this.dealDelayFrom(msg);
    if (msg.rounds && typeof msg.rounds === 'object') {
      this.lastSettled = { rounds: { ...msg.rounds } };
    }
    this.finishDeal();
    this.tryFinishPreDeal();
    this.advancePending();
  }

  /** 这批牌是否已经由协调者确认定型（防止把重发前的旧牌写进引擎） */
  boardSettled(positions) {
    if (!this.lastSettled) return false;
    // 必须同时满足：协调者的最新标记确实覆盖这些位置，且本地已经收到对应轮次。
    // 只比 == 不够：旧标记里没有的 pos 会和「本地没记录」的 undefined 相等。
    const ok = positions.every(
      (pos) => Object.prototype.hasOwnProperty.call(this.lastSettled.rounds, pos)
        && this.lastSettled.rounds[pos] === (this.node.rounds.get(pos) ?? 0),
    );
    return ok;
  }

  finishDeal() {
    if (this.hand || this.preDeal || !this.node) return;

    // 等所有人完成承诺、重复牌重发也结束；自己的底牌必须全部到手，
    // 否则会把占位牌当成真牌打进引擎。换牌补位不在这一步，等换牌时再要。
    if (!this.holePositions || !this.boardSettled(this.holePositions)) return;
    const ownHoles = this.plan
      .filter((p) => p.owner === this.mySeat && p.kind === 'hole')
      .map((p) => p.pos);
    if (!ownHoles.every((pos) => this.node.myCards.has(pos))) return;

    const deck = new Array(52).fill(0);
    for (const [pos, card] of this.node.myCards) deck[pos] = card;

    const players = this.seats
      .filter((s) => s.clientId)
      .map((s) => ({
        seat: s.seat,
        name: s.name || `玩家${s.seat + 1}`,
        stack: this.stacks[s.seat] ?? 0,
        sittingOut: !this.activeSeats.includes(s.seat),
      }));
    if (!players.some((p) => p.seat === this.mySeat)) return;

    // 盲注/底注直接把所有人打成全下时，引擎会在构造阶段就自动发完公共牌并摊牌。
    // 这时必须先把公共牌和所有人的底牌凑齐，否则摊牌用的是一堆占位牌。
    let probe = null;
    try {
      probe = new Hand({
        players,
        dealerSeat: this.dealerSeat,
        smallBlind: this.settings.smallBlind,
        bigBlind: this.settings.bigBlind,
        ante: this.settings.ante,
        swapEnabled: this.settings.swapEnabled !== false,
        deck: new Array(52).fill(0),
      });
    } catch (err) {
      console.error(err);
      this.toast('发牌失败，请重新开局');
      return;
    }

    if (probe.board.length > 0) {
      this.startPreDeal(players);
      return;
    }

    this.buildHand(players, deck);
  }

  /** 全员盲注全下：先要齐 5 张公共牌和所有底牌，再构造真正的牌局 */
  startPreDeal(players) {
    if (this.preDeal || this.hand) return;
    this.preDeal = { players };
    this.phase = 'dealing';

    if (this.isCoordinator) {
      for (let k = 0; k < 5; k++) {
        const pos = this.boardBase + k;
        if (!this.node.board.has(pos) && !this.node.expected.has(pos)) this.node.request(pos);
      }
      this.broadcast({ t: 'reveal', handNo: this.handNo, seats: this.activeSeats });
    }
    for (const seat of this.activeSeats) this.revealAsked.add(seat);
    this.sendHoleReveal();
    this.tryFinishPreDeal();
    this.onChangeNow();
  }

  tryFinishPreDeal() {
    const pd = this.preDeal;
    if (!pd || this.hand || !this.node) return;

    const boardPositions = Array.from({ length: 5 }, (_, k) => this.boardBase + k);
    const boardReady = boardPositions.every((pos) => this.node.board.has(pos));
    const missing = this.activeSeats.filter(
      (seat) => seat !== this.mySeat && !this.revealEntries.has(seat),
    );
    if (!boardReady || missing.length || !this.boardSettled(boardPositions)) {
      this.armStall();
      return;
    }
    this.clearStall();

    const deck = new Array(52).fill(0);
    for (const [pos, card] of this.node.myCards) deck[pos] = card;
    for (const pos of boardPositions) deck[pos] = this.node.board.get(pos);
    for (const [seat, cards] of this.revealEntries) {
      const positions = this.revealPositions.get(seat) || this.plan
        .filter((p) => p.owner === seat && p.kind === 'hole')
        .map((p) => p.pos)
        .sort((a, b) => a - b);
      positions.forEach((pos, i) => { if (cards[i] != null) deck[pos] = cards[i]; });
    }

    this.preDeal = null;
    this.revealedSeats = new Set(this.activeSeats);
    this.buildHand(pd.players, deck);
  }

  buildHand(players, deck) {
    let hand;
    try {
      hand = new Hand({
        players,
        dealerSeat: this.dealerSeat,
        smallBlind: this.settings.smallBlind,
        bigBlind: this.settings.bigBlind,
        ante: this.settings.ante,
        swapEnabled: this.settings.swapEnabled !== false,
        swapDrawPositions: Object.fromEntries([...this.swapPlan].map(([seat, pos]) => [seat, pos.slice()])),
        deck,
      });
    } catch (err) {
      console.error(err);
      this.toast('发牌失败，请重新开局');
      return;
    }

    this.hand = hand;
    this.phase = 'playing';
    this.game.hand = hand;
    this.game.handNo = this.handNo;
    this.game.players = players;
    this.game.mySeat = this.mySeat;
    this.game.mode = 'online';
    this.game.online = this;
    this.game.settings = { ...this.game.settings, ...this.settings };
    if (!this.dealStartAt) this.dealStartAt = Date.now() + DEAL_DELAY_MS;

    // 先启动演出，再补早期动作：这样早期动作里的 scheduleTurn 会排到演出结束之后。
    this.game.beginPresentation({
      dealAt: this.dealStartAt,
      onDone: () => this.scheduleTurn(),
    });

    // 补上牌局建好之前收到的动作/摊牌/种子
    const early = this.earlyMsgs;
    this.earlyMsgs = [];
    for (const m of early) this.onMessage(m, null);

    if (hand.complete) {
      // 构造阶段就直接摊牌（全员盲注全下）的情况，这里补一次结算
      if (this.phase !== 'intermission') {
        this.phase = 'intermission';
        this.syncStacks();
        this.sendSwapReveal();
        this.sendSeed();
        this.game.showResult();
        if (this.isAdmin) this.broadcastLobby();
        this.onChangeNow();
      }
      return;
    }

    this.onChangeNow();
  }

  // ---------- 动作 ----------

  simulate(seat, action) {
    const copy = Hand.restore(this.hand.snapshot());
    copy.act(seat, action);
    return copy;
  }

  act(action) {
    const h = this.hand;
    if (!h || h.complete || this.pending) return;
    if (h.phase !== 'betting' || h.actor !== this.mySeat) return;
    const seq = this.actionSeq + 1;
    const msg = { t: 'act', handNo: this.handNo, seq, seat: this.mySeat, action };
    this.broadcast(msg);
    this.acceptAction(msg, true);
  }

  swap(indices) {
    const h = this.hand;
    if (!h || h.complete || this.pending) return;
    if (h.phase !== 'swap' || h.actor !== this.mySeat) return;
    if (!Array.isArray(indices)) return;
    const sorted = indices.map(Number).sort((a, b) => a - b);
    if (new Set(sorted).size !== sorted.length) return;
    const seq = this.actionSeq + 1;
    const msg = { t: 'swap', handNo: this.handNo, seq, seat: this.mySeat, indices: sorted };
    this.broadcast(msg);
    this.acceptAction(msg, true);
  }

  onActMsg(msg) {
    if (!this.hand || msg.handNo !== this.handNo) return;
    if (this.hand.complete) return;
    if (msg.seq <= this.actionSeq) return;
    if (this.pending || msg.seq > this.actionSeq + 1) {
      this.actQueue.set(msg.seq, msg);
      // 前一条还没到，最多等 6 秒
      clearTimeout(this.queueTimer);
      this.queueTimer = setTimeout(() => {
        if (this.actQueue.size) {
          this.toast('动作顺序不同步，正在等待…');
          this.tryDrainQueue(true);
        }
      }, 6000);
      return;
    }
    this.acceptAction(msg, false);
  }

  tryDrainQueue(force = false) {
    if (this.pending) return;
    const next = this.actQueue.get(this.actionSeq + 1);
    if (next) {
      this.actQueue.delete(next.seq);
      this.acceptAction(next, false);
    } else if (force) {
      const first = [...this.actQueue.values()].sort((a, b) => a.seq - b.seq)[0];
      if (first && first.seq === this.actionSeq + 1) {
        this.actQueue.delete(first.seq);
        this.acceptAction(first, false);
      }
    }
  }

  acceptAction(msg, mine) {
    if (msg.t === 'swap') return this.acceptSwap(msg, mine);
    return this.acceptAct(msg, mine);
  }

  acceptAct(msg, mine) {
    const h = this.hand;
    if (!h || h.complete || this.pending) return;
    if (msg.seat !== h.actor) {
      log('ignored act from wrong seat', msg.seat, h.actor);
      return;
    }
    let sim;
    try {
      sim = this.simulate(msg.seat, msg.action);
    } catch (err) {
      if (mine) this.toast(String(err.message || err));
      else log('invalid remote action', err);
      return;
    }

    const needBoard = [];
    if (sim.board.length > h.board.length) {
      for (let k = h.board.length; k < sim.board.length; k++) needBoard.push(this.boardBase + k);
    }
    const needReveal = [];
    if (sim.complete && sim.result.type === 'showdown') {
      for (const p of sim.players) {
        if (!p.folded && this.activeSeats.includes(p.seat)) needReveal.push(p.seat);
      }
    }

    this.pending = {
      kind: 'act',
      seq: msg.seq,
      seat: msg.seat,
      action: msg.action,
      needBoard,
      needReveal,
      boardApplied: false,
      revealRequested: false,
    };
    this.advancePending();
  }

  /** 联机换牌：先确定要用哪两个预留牌位，再等这几位洗牌结算。 */
  acceptSwap(msg, mine) {
    const h = this.hand;
    if (!h || h.complete || this.pending) return;
    if (h.phase !== 'swap') {
      log('ignored swap outside swap phase');
      return;
    }
    if (msg.seat !== h.actor) {
      log('ignored swap from wrong seat', msg.seat, h.actor);
      return;
    }
    if (!this.activeSeats.includes(msg.seat)) return;
    if (!Array.isArray(msg.indices) || msg.indices.length > 2) return;
    const indices = [...new Set(msg.indices.map(Number))].sort((a, b) => a - b);
    if (indices.length !== msg.indices.length) return;
    if (indices.some((i) => i !== 0 && i !== 1)) return;

    const opt = h.swapOptions(msg.seat);
    if (!opt) return;
    if (indices.length > opt.maxCards) {
      if (mine) this.toast(`本手最多还能换 ${opt.maxCards} 张`);
      return;
    }

    const st = this.swapState.get(msg.seat);
    const plan = this.swapPlan.get(msg.seat) || [];
    if (indices.length && (!st || st.next + indices.length > plan.length)) {
      if (mine) this.toast('换牌发牌位不足，本手作废');
      return;
    }
    const needSwap = indices.length ? plan.slice(st.next, st.next + indices.length) : [];
    if (needSwap.length !== indices.length) return;

    this.pending = {
      kind: 'swap',
      seq: msg.seq,
      seat: msg.seat,
      indices,
      needSwap,
      swapDeckSet: false,
    };
    if (this.game) this.game.render();
    this.advancePending();
  }

  noteSwap(seat, indices, positions) {
    const st = this.swapState.get(seat);
    if (!st) return;
    const sorted = [...indices].sort((a, b) => a - b);
    for (let k = 0; k < sorted.length; k++) {
      const index = sorted[k];
      const from = st.slots[index];
      const to = positions[k];
      st.lineage.push(from);
      st.slots[index] = to;
      st.swaps.push({ index, from, to });
    }
    st.next += sorted.length;
  }

  advancePending() {
    const p = this.pending;
    if (!p || !this.hand || !this.node) return;

    if (p.kind === 'swap') {
      const missing = p.needSwap.filter((pos) => (
        p.seat === this.mySeat ? !this.node.myCards.has(pos) : !this.node.hashes.has(pos)
      ));
      if (missing.length) {
        if (this.isCoordinator) {
          for (const pos of missing) {
            if (!this.node.expected.has(pos)) this.node.request(pos);
          }
        }
        this.armStall();
        return;
      }
      // 补牌位也可能和已经发出的牌重复，被协调者重发。必须等这批牌
      // 定型后再写进引擎，否则引擎会拿到重发前的旧牌。
      if (!this.boardSettled(p.needSwap)) {
        this.armStall();
        return;
      }
      if (!p.swapDeckSet) {
        for (const pos of p.needSwap) {
          if (this.node.myCards.has(pos)) this.hand.setDeckCard(pos, this.node.myCards.get(pos));
        }
        p.swapDeckSet = true;
      }

      const captured = p.seat === this.mySeat
        ? this.game?.captureSwapCards(p.seat, p.indices) || null
        : null;
      try {
        this.hand.swap(p.seat, p.indices);
      } catch (err) {
        console.warn('apply swap failed', err);
        this.pending = null;
        this.toast('换牌同步失败');
        return;
      }
      this.noteSwap(p.seat, p.indices, p.needSwap);
      if (p.seat === this.mySeat) {
        for (const i of p.indices) {
          this.game?._seenHole.delete(i);
          this.game?._newHole.add(i);
        }
        this.game?._swapPick.clear();
      }
      this.actionSeq = p.seq;
      this.pending = null;
      this.clearStall();
      this.afterApply();
      if (captured?.length) {
        this.game?.animateDiscard(captured);
        this.game?.flyNewCards(p.seat, p.indices);
      }
      this.tryDrainQueue();
      return;
    }

    if (p.needBoard.length) {
      const missing = p.needBoard.filter((pos) => !this.node.board.has(pos));
      if (missing.length) {
        if (this.isCoordinator) {
          for (const pos of missing) {
            if (!this.node.expected.has(pos)) this.node.request(pos);
          }
        }
        this.armStall();
        return;
      }
      if (!this.boardSettled(p.needBoard)) {
        this.armStall();
        return;
      }
      if (!p.boardApplied) {
        for (const pos of p.needBoard) this.hand.setDeckCard(pos, this.node.board.get(pos));
        p.boardApplied = true;
      }
    }

    if (p.needReveal.length) {
      if (this.isCoordinator && !p.revealRequested) {
        p.revealRequested = true;
        for (const seat of p.needReveal) this.revealAsked.add(seat);
        this.broadcast({ t: 'reveal', handNo: this.handNo, seats: p.needReveal });
      }
      if (p.needReveal.includes(this.mySeat)) this.sendHoleReveal();
      const missing = p.needReveal.filter(
        (seat) => seat !== this.mySeat && !this.revealEntries.has(seat),
      );
      if (missing.length) {
        this.armStall();
        return;
      }
    }

    this.clearStall();
    this.revealedSeats = new Set(p.needReveal);
    for (const [seat, cards] of this.revealEntries) this.hand.setHole(seat, cards);

    try {
      this.hand.act(p.seat, p.action);
    } catch (err) {
      console.warn('apply action failed', err);
      this.pending = null;
      this.toast('动作同步失败');
      return;
    }
    this.actionSeq = p.seq;
    this.pending = null;
    this.afterApply();
    this.tryDrainQueue();
  }

  onRevealMsg(msg) {
    if (msg.handNo !== this.handNo) return;
    if (Array.isArray(msg.seats)) for (const s of msg.seats) this.revealAsked.add(s);
    if (this.revealAsked.has(this.mySeat)) this.sendHoleReveal();
    this.tryFinishPreDeal();
    this.advancePending();
  }

  sendHoleReveal() {
    if (this.myRevealSent || !this.node) return;
    if (!this.revealAsked.has(this.mySeat)) return;
    const st = this.swapState.get(this.mySeat);
    const mine = this.hand?.bySeat.get(this.mySeat);
    const entries = [];
    for (let index = 0; index < 2; index++) {
      const pos = st?.slots?.[index];
      if (pos == null) continue;
      const card = this.node.myCards.get(pos) ?? mine?.hole?.[index];
      if (card == null) continue;
      entries.push({ index, pos, card });
    }
    if (entries.length !== 2) return;
    this.myRevealSent = true;
    this.broadcast({ t: 'holeReveal', handNo: this.handNo, seat: this.mySeat, entries });
  }

  onHoleReveal(msg) {
    if (msg.handNo !== this.handNo || !this.node) return;
    if (this.revealEntries.has(msg.seat)) return;
    if (!Array.isArray(msg.entries)) return;
    const owner = this.node.plan.filter((p) => p.owner === msg.seat);
    const byPos = new Map(owner.map((p) => [p.pos, p]));
    const cards = [null, null];
    const positions = [null, null];
    for (const e of msg.entries) {
      if (!byPos.has(e.pos)) return this.flagCheat(msg.seat, '摊牌位置不符');
      if (e.index !== 0 && e.index !== 1) return this.flagCheat(msg.seat, '摊牌位置重复');
      if (cards[e.index] != null) return this.flagCheat(msg.seat, '摊牌位置重复');
      if (!Number.isInteger(e.card) || e.card < 0 || e.card >= 52) return this.flagCheat(msg.seat, '摊牌牌面非法');
      const hash = this.node.hashes.get(e.pos);
      const want = commitmentOf(this.handId, e.card);
      if (!hash || hash !== want) return this.flagCheat(msg.seat, '摊牌与承诺不符');
      cards[e.index] = e.card;
      positions[e.index] = e.pos;
    }
    if (cards.some((c) => c == null) || positions.some((p) => p == null)) {
      return this.flagCheat(msg.seat, '摊牌数量不对');
    }
    // 换过牌的人必须亮当前底牌所在的牌位，不能拿换掉的旧牌来充数
    const expected = this.swapState.get(msg.seat)?.slots;
    if (expected && (positions[0] !== expected[0] || positions[1] !== expected[1])) {
      return this.flagCheat(msg.seat, '摊牌位置与换牌记录不符');
    }
    this.revealEntries.set(msg.seat, cards);
    this.revealPositions.set(msg.seat, positions);
    this.tryFinishPreDeal();
    this.advancePending();
  }

  /** 换牌涉及的牌位（原底牌、被换掉的中间牌、当前补牌）在结算时公开，供全员审计 */
  sendSwapReveal() {
    if (this.mySwapRevealSent || !this.node) return;
    const st = this.swapState.get(this.mySeat);
    const seen = new Set();
    const entries = [];
    for (const sw of st?.swaps || []) {
      for (const pos of [sw.from, sw.to]) {
        if (pos == null || seen.has(pos)) continue;
        seen.add(pos);
        const card = this.node.myCards.get(pos);
        if (!Number.isInteger(card)) return; // 还有牌没拿到，等下一次结算回调再发
        entries.push({ pos, card });
      }
    }
    entries.sort((a, b) => a.pos - b.pos);
    this.mySwapRevealSent = true;
    this.swapRevealSeen.add(this.mySeat);
    this.recordSwapAudit(this.mySeat, entries);
    this.broadcast({ t: 'swapReveal', handNo: this.handNo, seat: this.mySeat, entries });
    this.checkAudit();
  }

  onSwapReveal(msg) {
    if (msg.handNo !== this.handNo || !this.node) return;
    if (!this.participants.includes(msg.seat) || this.swapRevealSeen.has(msg.seat)) return;
    if (!Array.isArray(msg.entries)) return;
    const st = this.swapState.get(msg.seat);
    const expected = new Set();
    for (const sw of st?.swaps || []) {
      expected.add(sw.from);
      expected.add(sw.to);
    }
    if (msg.entries.length !== expected.size) return this.flagCheat(msg.seat, '换牌公开数量不符');
    const got = new Set();
    for (const e of msg.entries) {
      if (!e || !Number.isInteger(e.pos) || !expected.has(e.pos)) {
        return this.flagCheat(msg.seat, '换牌发牌位不符');
      }
      if (got.has(e.pos)) return this.flagCheat(msg.seat, '换牌发牌位重复');
      if (!Number.isInteger(e.card) || e.card < 0 || e.card >= 52) {
        return this.flagCheat(msg.seat, '换牌牌面非法');
      }
      got.add(e.pos);
      const hash = this.node.hashes.get(e.pos);
      if (!hash || hash !== commitmentOf(this.handId, e.card)) {
        return this.flagCheat(msg.seat, '换牌与承诺不符');
      }
    }
    this.swapRevealSeen.add(msg.seat);
    this.recordSwapAudit(msg.seat, msg.entries);
    this.checkAudit();
  }

  recordSwapAudit(seat, entries) {
    const merged = new Map((this.swapAuditEntries.get(seat) || []).map((e) => [e.pos, e.card]));
    for (const e of entries) merged.set(e.pos, e.card);
    const list = [...merged].map(([pos, card]) => ({ pos, card })).sort((a, b) => a.pos - b.pos);
    this.swapAuditEntries.set(seat, list);
  }

  flagCheat(seat, why) {
    this.cheat = `座位 ${seat} 校验失败：${why}`;
    this.toast('检测到异常牌面，本手结果不可信');
    this.onChangeNow();
  }

  afterApply() {
    const h = this.hand;
    if (!h) return;
    if (h.complete) {
      this.phase = 'intermission';
      this.syncStacks();
      this.stopTurnClock();
      this.sendSwapReveal();
      this.sendSeed();
      this.game.showResult();
      this.game.toast(h.result?.type === 'abort' ? '本手作废，筹码已退回' : '本手结束');
      if (this.isAdmin) this.broadcastLobby();
      this.onChangeNow();
    } else {
      this.game.render();
      // 公共牌正在逐张翻、或者底牌还在发时，先别开始行动倒计时
      this.game.whenPresented(() => this.scheduleTurn());
    }
  }

  syncStacks() {
    if (!this.hand) return;
    for (const p of this.hand.players) this.stacks[p.seat] = p.stack;
    for (const s of this.seats) {
      if (this.stacks[s.seat] == null) this.stacks[s.seat] = 0;
    }
  }

  // ---------- 计时 ----------

  scheduleTurn() {
    clearTimeout(this.turnTimer);
    const h = this.hand;
    if (!h || h.complete || this.pending) {
      this.turnEndsAt = 0;
      return;
    }
    const swapping = h.phase === 'swap';
    if (swapping) {
      // 每人 40 秒；同一个人分步换两次不重新计时。
      if (this.swapTurnSeat !== h.actor) {
        this.swapTurnSeat = h.actor;
        this.swapTurnEndsAt = Date.now() + SWAP_MS;
      }
      this.turnEndsAt = this.swapTurnEndsAt;
    } else {
      this.swapTurnSeat = null;
      this.swapTurnEndsAt = 0;
      this.turnEndsAt = Date.now() + TURN_MS;
    }
    if (h.actor === this.mySeat) {
      const delay = Math.max(0, this.turnEndsAt - Date.now());
      this.turnTimer = setTimeout(() => {
        const cur = this.hand;
        if (!cur || cur.complete || cur.actor !== this.mySeat || this.pending) return;
        if (cur.phase === 'swap') {
          this.toast('换牌超时，自动停');
          this.swap([]);
          return;
        }
        const legal = cur.legalActions(this.mySeat);
        const action = legal.some((a) => a.type === 'check')
          ? { type: 'check' }
          : { type: 'fold' };
        this.game.toast(action.type === 'check' ? '超时，自动过牌' : '超时，自动弃牌');
        this.act(action);
      }, delay);
    }
  }

  tickClock() {
    if (this.closed) return;
    const el = document.getElementById('turnClock');
    if (!el) return;
    const h = this.hand;
    if (!h || h.complete || !this.turnEndsAt) {
      el.textContent = '';
      return;
    }
    const left = Math.max(0, Math.ceil((this.turnEndsAt - Date.now()) / 1000));
    el.textContent = left > 0 ? `${left}s` : '';
  }

  stopTurnClock() {
    clearTimeout(this.turnTimer);
    this.turnTimer = null;
    this.turnEndsAt = 0;
    this.swapTurnSeat = null;
    this.swapTurnEndsAt = 0;
    const el = document.getElementById('turnClock');
    if (el) el.textContent = '';
  }

  armStall() {
    if (this.stallTimer) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (!this.pending) return;
      this.stalled = true;
      this.toast('等待其他玩家发牌/摊牌…');
      this.onChangeNow();
    }, 8000);
  }

  clearStall() {
    clearTimeout(this.stallTimer);
    this.stallTimer = null;
    this.stalled = false;
  }

  // ---------- 结算 / 洗牌审计 ----------

  sendSeed() {
    if (!this.node) return;
    const hex = bytesToHex(this.node.seed);
    this.seeds.set(this.mySeat, hex);
    this.broadcast({ t: 'seed', handNo: this.handNo, seat: this.mySeat, seed: hex });
    this.checkAudit();
  }

  onSeed(msg) {
    if (msg.handNo !== this.handNo || !this.node) return;
    if (typeof msg.seed !== 'string' || msg.seed.length !== 64) return;
    this.seeds.set(msg.seat, msg.seed);
    this.checkAudit();
  }

  checkAudit() {
    if (this.auditDone || !this.hand || !this.hand.complete || !this.node) return;
    const needed = this.participants;
    if (!needed.every((seat) => this.seeds.has(seat))) {
      this.onAudit('正在公开种子，校验本手洗牌…', null);
      return;
    }
    // 换过牌的人要公开所有碰过的牌位（原牌、补牌）；没公开齐就先等
    const swappers = needed.filter((seat) => (this.swapState.get(seat)?.swaps?.length || 0) > 0);
    if (!swappers.every((seat) => this.swapRevealSeen.has(seat))) {
      this.onAudit('正在公开换牌牌位，校验补牌…', null);
      return;
    }
    this.auditDone = true;

    for (const seat of needed) {
      const seed = hexToBytes(this.seeds.get(seat));
      const want = this.node.commitments.get(seat);
      if (sha256Hex(this.handId, seat, seed) !== want) {
        this.onAudit(`洗牌校验失败：座位 ${seat} 的种子和承诺不符`, false);
        return;
      }
    }

    const slotsOf = (seat) => this.swapState.get(seat)?.slots
      || this.plan
        .filter((p) => p.owner === seat && p.kind === 'hole')
        .map((p) => p.pos)
        .sort((a, b) => a - b);

    const cards = {};
    if (this.mySeat != null) {
      const mine = this.hand.bySeat.get(this.mySeat);
      if (mine) slotsOf(this.mySeat).forEach((pos, i) => { if (mine.hole[i] != null) cards[pos] = mine.hole[i]; });
    }
    this.hand.board.forEach((card, k) => { cards[this.boardBase + k] = card; });
    for (const seat of this.revealedSeats) {
      const p = this.hand.bySeat.get(seat);
      if (!p) continue;
      const positions = this.revealPositions.get(seat) || slotsOf(seat);
      positions.forEach((pos, i) => { if (p.hole[i] != null) cards[pos] = p.hole[i]; });
    }
    // 换牌碰过的牌位必须逐张对上承诺，篡改补牌会在这里露馅
    for (const seat of swappers) {
      for (const e of this.swapAuditEntries.get(seat) || []) cards[e.pos] = e.card;
    }

    const plan = this.plan.filter((p) => cards[p.pos] != null);
    const audit = verifyDeal({
      handId: this.handId,
      seats: this.participants,
      plan,
      rounds: Object.fromEntries(this.node.rounds),
      cards,
      seeds: Object.fromEntries([...this.seeds].map(([seat, hex]) => [seat, hexToBytes(hex)])),
    });
    if (!audit.ok) {
      this.onAudit(`洗牌校验失败：${audit.errors[0]}`, false);
      return;
    }
    this.onAudit(`洗牌校验通过 · ${needed.length} 人签名`, true);
  }

  // ---------- 解散房间 ----------

  /** 房主主动解散：通知所有人回到大厅。普通「退出」只会转交房主。 */
  disband() {
    if (this.closed || !this.isAdmin) return false;
    this.broadcast({ t: 'roomClosed', handNo: this.handNo, by: this.mySeat });
    // 给数据通道一点时间把最后一条消息发出去，再关闭本地房间
    clearTimeout(this.disbandTimer);
    this.disbandTimer = setTimeout(() => this.close('房主已解散房间'), 200);
    return true;
  }

  onRoomClosed(msg) {
    if (this.closed) return;
    // 不要求 msg.by 仍等于本地 adminSeat：房主断开后本地可能已经把房主
    // 转交给别人，这条消息会晚到。只校验它来自本房间的一个有效座位。
    if (!Number.isInteger(msg.by) || !this.seats[msg.by]?.clientId) return;
    this.close('房主已解散房间');
  }

  // ---------- 中断 ----------

  abort(reason = 'disconnect') {
    if (this.closed) return;
    this.broadcast({ t: 'abort', handNo: this.handNo, reason });
    this.applyAbort(reason);
  }

  onAbortMsg(msg) {
    if (msg.handNo !== this.handNo && this.hand) return;
    this.applyAbort(msg.reason);
  }

  applyAbort(reason) {
    clearTimeout(this.turnTimer);
    clearTimeout(this.leaveAbortTimer);
    this.clearPrepare();
    this.clearStall();
    // 掉线不继续演发牌/翻牌，直接显示作废和退款
    if (this.game) this.game.skipPresentation();
    this.pending = null;
    this.actQueue.clear();
    this.preDeal = null;
    this.earlyMsgs = [];
    if (this.hand && !this.hand.complete) {
      this.hand.abortRefund(reason);
      this.syncStacks();
      this.phase = 'intermission';
      this.game.showResult();
      this.onChangeNow();
      if (this.isAdmin) this.broadcastLobby();
      return;
    }
    if (this.phase === 'dealing' || this.phase === 'playing') {
      this.phase = 'intermission';
      this.game.hand = null;
      this.game.toast('有人掉线，本手作废');
      this.onChangeNow();
      if (this.isAdmin) this.broadcastLobby();
    }
  }

  nextHand() {
    if (!this.canNextHand) return;
    this.phase = 'dealing';
    this.broadcastLobby();
    this.beginHand();
  }

  // ---------- 退出 ----------

  close(reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.clearPrepare();
    clearTimeout(this.turnTimer);
    clearTimeout(this.leaveAbortTimer);
    clearTimeout(this.disbandTimer);
    clearTimeout(this.stallTimer);
    clearInterval(this.clockTimer);
    try { this.net.leave(); } catch { /* ignore */ }
    this.phase = 'closed';
    this.onClosed(reason);
    this.onChangeNow();
  }
}