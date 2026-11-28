import {
  makeDeck, shuffle, describeHand,
  RANKS, SUITS, SUIT_SYMBOL, rankOf, suitOf,
} from './src/cards.js?v=20261128f';
import { Hand } from './src/engine.js?v=20261128f';
import { handStrength, botDecide, botSwap } from './src/ai.js?v=20261128f';
import { OnlineSession } from './src/online.js?v=20261128f';
import { makeRoomCode, inviteLink, ROOM_CODE_RE, randomToken } from './src/net.js?v=20261128f';
import {
  holeDealSteps, dealDurationMs, DEAL_MS, BOARD_MS, BOARD_TAIL_MS,
} from './src/deal.js?v=20261128f';
import {
  unlockSound, soundEnabled, setSoundEnabled, playDeal, playFlip,
} from './src/sound.js?v=20261128f';
import {
  EMOJIS, TAUNTS, EMOJI_IDS, TAUNT_IDS, emojiById, tauntById,
  canInteract, visualSeat, BUBBLE_MS, INTERACT_COOLDOWN_MS,
} from './src/interact.js?v=20261128f';
import {
  unlockVoice, playTaunt, voiceEnabled, setVoiceEnabled,
} from './src/voice.js?v=20261128f';

const SAVE_KEY = 'texas-holdem:v1';
const SEATS = [0, 1, 2, 3, 4];
const BOT_NAMES = ['小林', '阿杰', '大熊', '表姐'];
const STREET_LABEL = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' };
const NAME_RE = /^[一-龥]{1,6}$/;
const DEFAULTS = { startStack: 2000, smallBlind: 10, bigBlind: 20, ante: 0, swapEnabled: true };
const SWAP_MS = 40000;
// 接收端比发送端宽松 400ms：网络抖动不应该把合法的 2 秒间隔压成“刷屏”
const RECEIVE_COOLDOWN_MS = INTERACT_COOLDOWN_MS - 400;

let online = null;

const $ = (id) => document.getElementById(id);
const fmt = (n) => Math.round(n).toLocaleString('zh-CN');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------- 筹码可视化 ----------------

const CHIP_DENOMS = [
  { v: 1000, face: '#34343f', edge: '#d9d9e6' },
  { v: 100, face: '#123f2a', edge: '#63d39a' },
  { v: 25, face: '#6e1520', edge: '#ff8f86' },
  { v: 5, face: '#123a63', edge: '#7cc0ff' },
  { v: 1, face: '#6a5626', edge: '#f2d78d' },
];

function chipsFor(amount, max = 14) {
  let left = Math.round(amount);
  const out = [];
  for (const d of CHIP_DENOMS) {
    const n = Math.floor(left / d.v);
    if (!n) continue;
    left -= n * d.v;
    for (let i = 0; i < Math.min(n, 6) && out.length < max; i++) out.push(d);
  }
  return out;
}

function chipStackHTML(amount, max = 14) {
  const chips = chipsFor(amount, max);
  if (!chips.length) return '';
  const height = 24 + Math.max(0, chips.length - 1) * 4.5;
  const discs = chips.map((d, i) =>
    `<i class="chip" style="--i:${i};--face:${d.face};--edge:${d.edge}"></i>`).join('');
  return `<div class="chip-stack" style="--h:${height}px">${discs}</div>`;
}

// ---------------- 牌面 ----------------

const CARD_SKINS = [
  { id: 'classic', name: '经典蓝', cls: '' },
  { id: 'gold', name: '赤金', cls: 'back-gold' },
  { id: 'bamboo', name: '墨竹', cls: 'back-bamboo' },
  { id: 'night', name: '星夜', cls: 'back-night' },
];
let cardSkin = 'classic';

function syncCardSkin(profile) {
  const id = profile?.skin;
  cardSkin = CARD_SKINS.some((s) => s.id === id) ? id : 'classic';
}

function setCardSkin(game, id) {
  const skin = CARD_SKINS.find((s) => s.id === id);
  if (!skin) return;
  cardSkin = skin.id;
  game.profile.skin = skin.id;
  game.save();
}

function cardHTML(card, extra = '', attrs = '') {
  if (card == null) {
    const cls = CARD_SKINS.find((s) => s.id === cardSkin)?.cls || '';
    return `<div class="card back ${cls} ${extra}" ${attrs}></div>`;
  }
  const red = suitOf(card) === 1 || suitOf(card) === 2;
  const rank = RANKS[rankOf(card)];
  return `<div class="card ${red ? 'red' : ''} ${extra}" ${attrs}>
    <span class="rank${rank.length > 1 ? ' ten' : ''}">${rank}</span>
    <span class="suit">${SUIT_SYMBOL[SUITS[suitOf(card)]]}</span>
  </div>`;
}

// ---------------- 存档 ----------------

function loadSave() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.v !== 1 || !data.game) return null;
    return data;
  } catch {
    return null;
  }
}

// ---------------- 游戏 ----------------

class Game {
  constructor(saved) {
    this.profile = { name: '玩家', ...(saved?.profile || {}) };
    this.settings = { ...DEFAULTS, ...(saved?.settings || {}) };
    this.handNo = saved?.game?.handNo ?? 0;
    this.dealerSeat = saved?.game?.dealerSeat ?? 0;
    this.players = saved?.game?.players?.map((p) => ({ ...p })) || this.freshPlayers();
    this.hand = saved?.game?.hand ? Hand.restore(saved.game.hand) : null;

    this.raising = false;
    this.raiseInfo = null;
    this.raiseAmount = 0;
    this.botTimer = null;
    this._seenHole = new Set();
    this._dealShown = new Map();
    this._dealt = false;
    this._presenting = false;
    this._boardShown = 0;
    this._boardAnimating = false;
    this._dealTimer = null;
    this._boardTimer = null;
    this._presentWaiters = [];
    this._onPresentationDone = null;
    this._resultPending = false;
    this._botPending = false;
    this._dealAnim = null;
    this._boardAnimIndex = -1;
    this._flipAnim = new Set();
    this._swapPick = new Set();
    this._newHole = new Set();
    this._swapTurnSeat = null;
    this._swapStartedAt = 0;
    this._swapTimer = null;
    this._clockTimer = setInterval(() => this.tickSwapClock(), 250);
    this._interactAt = 0;
    this._seatInteractAt = new Map();
    this._bubbles = new Map();
    this.mutedSeats = new Set();
    this.mySeat = 0;
    this.mode = 'solo';
    this.online = null;
  }

  freshPlayers() {
    return SEATS.map((seat) => ({
      seat,
      name: seat === 0 ? this.profile.name : BOT_NAMES[seat - 1],
      stack: this.settings.startStack,
    }));
  }

  // ---------- 存档 ----------

  save() {
    if (this.mode === 'online') return; // 联机进度不写单机存档
    const data = {
      v: 1,
      profile: this.profile,
      settings: this.settings,
      game: {
        handNo: this.handNo,
        dealerSeat: this.dealerSeat,
        players: this.players.map(({ seat, name, stack }) => ({ seat, name, stack })),
        hand: this.hand ? this.hand.snapshot() : null,
        savedAt: Date.now(),
      },
    };
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(data));
    } catch {
      /* 存储不可用时静默降级为不存档 */
    }
  }

  // ---------- 联机退出后恢复单机存档 ----------

  restoreSolo() {
    const data = loadSave();
    this.profile = { name: '玩家', ...(data?.profile || {}) };
    syncCardSkin(this.profile);
    this.settings = { ...DEFAULTS, ...(data?.settings || {}) };
    this.handNo = data?.game?.handNo ?? 0;
    this.dealerSeat = data?.game?.dealerSeat ?? 0;
    this.players = data?.game?.players?.map((p) => ({ ...p })) || this.freshPlayers();
    this.hand = data?.game?.hand ? Hand.restore(data.game.hand) : null;
    this.mySeat = 0;
    this.mode = 'solo';
    this.online = null;
    this.raising = false;
    this.clearInteractions({ mute: true });
    this.resetPresentation();
    clearTimeout(this.botTimer);
    $('raisePanel').hidden = true;
  }

  // ---------- 开局 / 续局 ----------

  newGame() {
    this.handNo = 0;
    this.dealerSeat = 0;
    this.hand = null;
    this.players = this.freshPlayers();
    this.save();
    this.startHand();
  }

  pause() {
    clearTimeout(this.botTimer);
    this.clearPresentationTimers();
    this._presenting = false;
    this._presentWaiters = [];
    this._onPresentationDone = null;
    this._resultPending = false;
    this._botPending = false;
    this._swapPick = new Set();
    this.clearInteractions();
    if (this.hand) {
      this._dealt = true;
      this._dealShown = new Map(this.hand.order.map((seat) => [seat, 2]));
      this._boardShown = this.hand.board.length;
    }
    this.raising = false;
    $('raisePanel').hidden = true;
  }

  resume() {
    if (!this.hand) {
      this.startHand();
      return;
    }
    this.syncStacks();
    this.skipPresentation();
    this.render();
    if (this.hand.complete) this.showResult();
    else this.scheduleBotIfNeeded();
  }

  startHand() {
    if (this.mode === 'online') return;
    const me = this.players.find((p) => p.seat === 0);
    if (me && me.stack <= 0) me.stack = this.settings.startStack; // 单机：输光自动重新买入

    const alive = this.players.filter((p) => p.stack > 0);
    if (alive.length < 2) {
      for (const p of this.players) p.stack = this.settings.startStack;
    }

    this.handNo++;
    this._seenHole = new Set();
    this._swapPick = new Set();
    this.resetPresentation();
    this.raising = false;
    clearTimeout(this.botTimer);

    this.hand = new Hand({
      players: this.players.map((p) => ({ seat: p.seat, name: p.name, stack: p.stack })),
      dealerSeat: this.dealerSeat,
      smallBlind: this.settings.smallBlind,
      bigBlind: this.settings.bigBlind,
      ante: this.settings.ante,
      swapEnabled: this.settings.swapEnabled !== false,
      deck: shuffle(makeDeck()),
    });

    $('overlay').hidden = true;
    this.save();
    this.beginPresentation({
      onDone: () => this.scheduleBotIfNeeded(),
    });
  }

  syncStacks() {
    if (!this.hand) return;
    for (const p of this.hand.players) {
      const mine = this.players.find((x) => x.seat === p.seat);
      if (mine) mine.stack = p.stack;
    }
  }

  nextHand() {
    if (this.online) {
      this.online.nextHand();
      return;
    }
    this.syncStacks();
    const alive = this.players.filter((p) => p.stack > 0);
    if (alive.length >= 2) {
      for (let i = 1; i <= SEATS.length; i++) {
        const s = (this.dealerSeat + i) % SEATS.length;
        if (this.players.find((p) => p.seat === s).stack > 0) {
          this.dealerSeat = s;
          break;
        }
      }
    } else {
      this.dealerSeat = 0;
    }
    this.startHand();
  }

  scheduleBotIfNeeded() {
    clearTimeout(this.botTimer);
    if (this.mode === 'online') return;
    if (this._presenting) {
      this._botPending = true;
      return;
    }
    this._botPending = false;
    const h = this.hand;
    if (!h || h.complete) return;
    const actor = h.actor;
    if (actor == null || actor === this.mySeat) return;
    const swapping = h.phase === 'swap';

    this.botTimer = setTimeout(() => {
      if (this.hand !== h || h.complete || h.actor !== actor || this._presenting) return;
      let action;
      let captured = null;
      const rects = swapping
        ? [0, 1].map((i) => {
          const el = document.querySelector(`.card[data-card="${actor}-${i}"]`);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        })
        : null;
      try {
        if (swapping) {
          action = botSwap(h, actor);
          if (action?.indices?.length) {
            captured = action.indices.map((i, k) => ({
              card: action.discarded[k],
              rect: rects?.[i],
            })).filter((x) => x.card != null && x.rect);
          }
        } else {
          action = botDecide(h, actor);
          h.act(actor, action);
        }
      } catch (err) {
        console.warn('bot action failed', err, action);
        try {
          if (swapping) h.swapPass(actor);
          else h.act(actor, { type: 'fold' });
        } catch { /* ignore */ }
      }
      this.afterChange();
      if (captured?.length) this.animateDiscard(captured);
    }, (swapping ? 850 : 700) + Math.random() * 450);
  }

  afterChange() {
    this.render();
    if (this.hand.complete) {
      this.syncStacks();
      this.save();
      this.showResultWhenReady();
      return;
    }
    this.save();
    this.scheduleBotIfNeeded();
  }

  // ---------- 发牌演出 ----------

  resetPresentation() {
    this.clearPresentationTimers();
    this._seenHole = new Set();
    this._dealShown = new Map();
    this._dealt = false;
    this._presenting = false;
    this._boardShown = 0;
    this._boardAnimating = false;
    this._presentWaiters = [];
    this._onPresentationDone = null;
    this._resultPending = false;
    this._botPending = false;
    this._dealAnim = null;
    this._boardAnimIndex = -1;
    this._flipAnim = new Set();
    this._swapPick = new Set();
    this._newHole = new Set();
    this.clearSwapTimer();
    this.clearInteractions();
  }

  clearPresentationTimers() {
    clearTimeout(this._dealTimer);
    clearTimeout(this._boardTimer);
    this._dealTimer = null;
    this._boardTimer = null;
    this._presentToken = (this._presentToken || 0) + 1;
  }

  clearSwapTimer() {
    clearTimeout(this._swapTimer);
    this._swapTimer = null;
    this._swapTurnSeat = null;
    this._swapStartedAt = 0;
  }

  /** 换牌每人 40 秒；同一个人分步换两次也不重新计时。 */
  syncSwapTimer() {
    const h = this.hand;
    if (!h || h.phase !== 'swap' || h.actor == null || !this._dealt || this._presenting) {
      this.clearSwapTimer();
      return;
    }
    if (h.actor !== this._swapTurnSeat) {
      this._swapTurnSeat = h.actor;
      this._swapStartedAt = Date.now();
      clearTimeout(this._swapTimer);
      this._swapTimer = null;
      if (!this.online && h.actor === this.mySeat) {
        this._swapTimer = setTimeout(() => {
          const cur = this.hand;
          if (!cur || cur.phase !== 'swap' || cur.actor !== this.mySeat) return;
          this._swapPick.clear();
          this.toast('换牌超时，自动停');
          this.swapPass();
        }, SWAP_MS);
      }
    }
  }

  tickSwapClock() {
    if (this.online) return;
    const el = document.getElementById('turnClock');
    if (!el) return;
    const h = this.hand;
    if (!h || h.phase !== 'swap' || h.actor !== this.mySeat || !this._swapStartedAt) {
      el.textContent = '';
      return;
    }
    const left = Math.max(0, Math.ceil((SWAP_MS - (Date.now() - this._swapStartedAt)) / 1000));
    el.textContent = left > 0 ? `${left}s` : '';
  }

  /**
   * 开始一手牌的演出。联机时 dealAt 是本地收到「牌已定型」后统一计算的开始时间，
   * 避免不同手机系统时钟不一致；如果已经来晚了（重连/刷新），直接显示当前状态。
   */
  beginPresentation({ dealAt = 0, onDone = null } = {}) {
    const h = this.hand;
    this.clearPresentationTimers();
    const token = this._presentToken;
    this._presenting = true;
    this._dealt = false;
    this._boardShown = 0;
    this._boardAnimating = false;
    this._resultPending = false;
    this._botPending = false;
    this._dealShown = new Map((h ? h.order : []).map((seat) => [seat, 0]));
    this._dealAnim = null;
    this._boardAnimIndex = -1;
    this._flipAnim = new Set();
    this._seenHole = new Set();
    this._swapPick = new Set();
    this._newHole = new Set();
    this._onPresentationDone = onDone || null;
    this._presentWaiters = [];

    if (!h) {
      this.finishPresentation();
      return;
    }

    const steps = holeDealSteps(h.order, h.dealerSeat);
    const lateBy = dealAt ? Date.now() - dealAt : -1;
    // 整段底牌演出都应该放完了还没开始（晚加入/建牌局太慢）：不重播，直接显示现状
    if (lateBy > dealDurationMs(steps)) {
      this.skipPresentation();
      if (onDone) onDone();
      return;
    }
    const delay = dealAt ? Math.max(0, dealAt - Date.now()) : 0;
    this.render();
    this._dealTimer = setTimeout(() => this._playDeal(steps, token), delay);
  }

  /** 不重播动画，直接显示完整当前状态（续局、重连、从大厅返回） */
  skipPresentation() {
    this.clearPresentationTimers();
    const h = this.hand;
    this._presenting = false;
    this._dealt = true;
    this._boardShown = h ? h.board.length : 0;
    this._boardAnimating = false;
    this._dealAnim = null;
    this._boardAnimIndex = -1;
    this._dealShown = new Map((h ? h.order : []).map((seat) => [seat, 2]));
    this._presentWaiters = [];
    this._onPresentationDone = null;
    this._resultPending = false;
  }

  _playDeal(steps, token) {
    if (token !== this._presentToken || !this.hand) return;
    let i = 0;
    const tick = () => {
      if (token !== this._presentToken || !this.hand) return;
      if (i >= steps.length) {
        this._dealAnim = null;
        this._dealt = true;
        this._boardShown = 0;
        this.render();
        this._playBoard(token);
        return;
      }
      const step = steps[i++];
      const cur = this._dealShown.get(step.seat) || 0;
      if (step.index >= cur) this._dealShown.set(step.seat, step.index + 1);
      this._dealAnim = { seat: step.seat, index: step.index };
      playDeal();
      this.render();
      const cardEl = document.querySelector(`.card[data-card="${step.seat}-${step.index}"]`);
      if (cardEl) this.flyFromDeck(cardEl, 190);
      this._dealAnim = null;
      this._dealTimer = setTimeout(tick, DEAL_MS);
    };
    tick();
  }

  _playBoard(token) {
    if (token !== this._presentToken || !this.hand) return;
    const h = this.hand;
    const target = h.board.length;
    if (this._boardShown >= target) {
      this.finishPresentation();
      return;
    }
    this._boardAnimating = true;
    const step = () => {
      if (token !== this._presentToken || !this.hand) return;
      if (this._boardShown < target) {
        this._boardShown++;
        this._boardAnimIndex = this._boardShown - 1;
        playFlip();
        this.renderCenter(this.hand);
        const boardEl = document.querySelector(`.card[data-board="${this._boardAnimIndex}"]`);
        if (boardEl) this.flyFromDeck(boardEl, 220);
        this._boardAnimIndex = -1;
        this._boardTimer = setTimeout(step, BOARD_MS);
      } else {
        this._boardAnimating = false;
        this._boardAnimIndex = -1;
        this._boardTimer = setTimeout(() => {
          if (token !== this._presentToken) return;
          this.render();
          this.finishPresentation();
        }, BOARD_TAIL_MS);
      }
    };
    step();
  }

  /** 新发了一张公共牌时，把牌面一张一张翻出来 */
  startBoardPresentation() {
    const h = this.hand;
    if (!h || !this._dealt || this._presenting) return;
    if (h.board.length <= this._boardShown) return;
    this._presenting = true;
    const token = ++this._presentToken;
    this.renderBanner(h);
    this.renderActions(h);
    this._boardTimer = setTimeout(() => this._playBoard(token), 0);
  }

  finishPresentation() {
    this._presenting = false;
    this._boardAnimating = false;
    this._dealt = true;
    this._dealAnim = null;
    this._boardAnimIndex = -1;
    const cbs = this._presentWaiters.splice(0);
    const done = this._onPresentationDone;
    this._onPresentationDone = null;
    this.render();
    for (const cb of cbs) {
      try { cb(); } catch (err) { console.warn(err); }
    }
    if (done) {
      try { done(); } catch (err) { console.warn(err); }
    }
    if (this._resultPending) this.showResultWhenReady();
    else this.scheduleBotIfNeeded();
  }

  /** 等演出结束再执行（联机用来推迟行动倒计时） */
  whenPresented(cb) {
    if (!this._presenting) {
      try { cb(); } catch (err) { console.warn(err); }
      return;
    }
    this._presentWaiters.push(cb);
  }

  showResultWhenReady() {
    if (!this.hand) return;
    if (this._presenting || this._boardAnimating) {
      this._resultPending = true;
      return;
    }
    this._resultPending = false;
    this.autoRevealMine();
    this.showResult();
  }

  autoRevealMine() {
    const h = this.hand;
    if (!h || !h.complete) return;
    for (const i of [0, 1]) this._seenHole.add(i);
    this._newHole.clear();
  }

  flipMine(index) {
    const h = this.hand;
    if (!h || !this._dealt) return;
    if (index !== 0 && index !== 1) return;
    if (this._seenHole.has(index)) return;
    this._seenHole.add(index);
    this._newHole.delete(index);
    this._flipAnim.add(index);
    playFlip();
    this.render();
  }

  flipAllMine() {
    const h = this.hand;
    if (!h || !this._dealt) return;
    let changed = false;
    for (const i of [0, 1]) {
      if (!this._seenHole.has(i)) {
        this._seenHole.add(i);
        this._newHole.delete(i);
        this._flipAnim.add(i);
        changed = true;
      }
    }
    if (!changed) return;
    playFlip();
    this.render();
  }

  // ---------- 玩家操作 ----------

  humanAction(action) {
    const h = this.hand;
    if (this._presenting) return;
    if (this.online) {
      if (h && !h.complete && h.actor === this.mySeat) this.online.act(action);
      this.raising = false;
      $('raisePanel').hidden = true;
      return;
    }
    if (!h || h.complete || h.phase !== 'betting' || h.actor !== 0) return;
    try {
      h.act(0, action);
    } catch (err) {
      this.toast(String(err.message || err));
      return;
    }
    this.raising = false;
    $('raisePanel').hidden = true;
    this.afterChange();
  }

  // ---------- 单机换牌操作 ----------

  myHoleSeen() {
    const p = this.hand?.bySeat.get(this.mySeat);
    return !!p && p.hole.length > 0 && p.hole.every((_, i) => this._seenHole.has(i));
  }

  toggleSwapPick(index) {
    const h = this.hand;
    if (!h || h.phase !== 'swap' || h.actor !== this.mySeat) return;
    if (!this.myHoleSeen()) {
      this.toast('先点开两张底牌，再选择要换的牌');
      return;
    }
    const opt = h.swapOptions(this.mySeat);
    if (!opt) return;
    if (index !== 0 && index !== 1) return;

    if (this._swapPick.has(index)) {
      this._swapPick.delete(index);
    } else {
      if (this._swapPick.size >= opt.maxCards) {
        this.toast(`本手最多还能换 ${opt.maxCards} 张`);
        return;
      }
      this._swapPick.add(index);
    }
    this.render();
  }

  swapSelected() {
    const h = this.hand;
    if (!h || h.phase !== 'swap' || h.actor !== this.mySeat) return;
    if (!this.myHoleSeen()) {
      this.toast('先点开两张底牌，再选择要换的牌');
      return;
    }
    const opt = h.swapOptions(this.mySeat);
    if (!opt) return;
    const picks = [...this._swapPick].filter((i) => i === 0 || i === 1).slice(0, opt.maxCards);
    if (!picks.length) {
      this.toast('先点自己的底牌，选 1 或 2 张再确认');
      return;
    }
    this._swapPick.clear();
    if (this.online) {
      this.online.swap(picks);
      return;
    }
    const captured = this.captureSwapCards(this.mySeat, picks);
    try {
      h.swap(this.mySeat, picks);
    } catch (err) {
      this.toast(String(err.message || err));
      return;
    }
    for (const i of picks) {
      this._seenHole.delete(i);
      this._newHole.add(i);
    }
    this.afterChange();
    this.animateDiscard(captured);
    this.flyNewCards(this.mySeat, picks);
  }

  swapPass() {
    const h = this.hand;
    if (!h || h.phase !== 'swap' || h.actor !== this.mySeat) return;
    this._swapPick.clear();
    if (this.online) {
      this.online.swap([]);
      return;
    }
    try {
      h.swapPass(this.mySeat);
    } catch (err) {
      this.toast(String(err.message || err));
      return;
    }
    this.afterChange();
  }

  /** 换牌前记下旧牌的位置和牌面，换完后再飞出，避免 DOM 被重渲染打断。 */
  captureSwapCards(seat, indices) {
    const out = [];
    const p = this.hand?.bySeat.get(seat);
    if (!p) return out;
    for (const i of indices) {
      const el = document.querySelector(`.card[data-card="${seat}-${i}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      out.push({ card: p.hole[i], rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
    }
    return out;
  }

  animateDiscard(captured) {
    if (!captured?.length) return;
    const app = $('app');
    const appRect = app.getBoundingClientRect();
    const dest = $('discardPile').getBoundingClientRect();
    for (const item of captured) {
      const ghost = document.createElement('div');
      ghost.className = 'card flying-card';
      ghost.innerHTML = `<span class="rank${RANKS[rankOf(item.card)].length > 1 ? ' ten' : ''}">${RANKS[rankOf(item.card)]}</span><span class="suit">${SUIT_SYMBOL[SUITS[suitOf(item.card)]]}</span>`;
      if (suitOf(item.card) === 1 || suitOf(item.card) === 2) ghost.classList.add('red');
      ghost.style.left = `${item.rect.left - appRect.left}px`;
      ghost.style.top = `${item.rect.top - appRect.top}px`;
      ghost.style.width = `${item.rect.width}px`;
      ghost.style.height = `${item.rect.height}px`;
      app.appendChild(ghost);
      const dx = dest.left + dest.width / 2 - (item.rect.left + item.rect.width / 2);
      const dy = dest.top + dest.height / 2 - (item.rect.top + item.rect.height / 2);
      const anim = ghost.animate([
        { transform: 'translate(0, 0) scale(1) rotate(0deg)', opacity: 1, offset: 0 },
        { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 16}px) scale(.82) rotate(${dx > 0 ? 10 : -10}deg)`, opacity: 1, offset: 0.55 },
        { transform: `translate(${dx}px, ${dy}px) scale(.58) rotate(${dx > 0 ? 18 : -18}deg)`, opacity: 0, offset: 1 },
      ], { duration: 360, easing: 'cubic-bezier(.3,.75,.35,1)' });
      anim.finished.catch(() => {}).finally(() => ghost.remove());
    }
    setTimeout(() => {
      const pile = $('discardPile');
      if (!pile) return;
      pile.classList.remove('landing');
      void pile.offsetWidth;
      pile.classList.add('landing');
    }, 300);
  }

  /** 新换来的牌先背面落到座位，等玩家自己点开；这里只负责从牌堆飞过去。 */
  flyNewCards(seat, indices) {
    for (const i of indices) {
      const el = document.querySelector(`.card[data-card="${seat}-${i}"]`);
      if (el) this.flyFromDeck(el, 300);
    }
  }

  flyFromDeck(el, duration = 190) {
    const deck = $('deckPile');
    if (!el || !deck) return;
    el.classList.remove('deal');
    const from = deck.getBoundingClientRect();
    const to = el.getBoundingClientRect();
    if (!from.width || !to.width) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    el.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(.66) rotate(-12deg)`, opacity: 0.15, offset: 0 },
      { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 10}px) scale(.78) rotate(-5deg)`, opacity: 1, offset: 0.45 },
      { transform: 'translate(0, 0) scale(1) rotate(0deg)', opacity: 1, offset: 1 },
    ], { duration, easing: 'cubic-bezier(.2,.8,.3,1)' });
    deck.classList.remove('drawing');
    void deck.offsetWidth;
    deck.classList.add('drawing');
  }

  onAction(act) {
    if (act === 'raise') return this.openRaisePanel();
    if (act === 'fold') return this.humanAction({ type: 'fold' });
    if (act === 'check') return this.humanAction({ type: 'check' });
    if (act === 'call') return this.humanAction({ type: 'call' });
    if (act === 'allin') return this.humanAction({ type: 'allin' });
  }

  openRaisePanel() {
    const h = this.hand;
    if (!h || h.actor !== this.mySeat) return;
    const info = h.legalActions(this.mySeat).find((a) => a.type === 'raise');
    if (!info) return;
    this.raiseInfo = info;
    this.raiseAmount = info.min;
    this.raising = true;

    const range = $('raiseRange');
    range.min = String(info.min);
    range.max = String(info.max);
    range.step = '1';
    range.value = String(info.min);

    $('raisePanel').hidden = false;
    this.updateRaiseUI();
  }

  updateRaiseUI() {
    $('raiseValue').textContent = fmt(this.raiseAmount);
    $('raiseRange').value = String(this.raiseAmount);
  }

  setRaise(amount) {
    if (!this.raiseInfo) return;
    const { min, max } = this.raiseInfo;
    this.raiseAmount = Math.min(max, Math.max(min, Math.round(amount)));
    this.updateRaiseUI();
  }

  // ---------- 渲染 ----------

  render() {
    const h = this.hand;
    if (!h) return;

    if (h.phase !== 'swap' || h.actor !== this.mySeat) this._swapPick.clear();
    if (h.phase === 'swap') {
      this.raising = false;
      $('raisePanel').hidden = true;
    }
    this.syncSwapTimer();

    $('handNo').textContent = `第 ${this.handNo} 手`;
    $('blindInfo').textContent = h.ante > 0
      ? `盲注 ${h.smallBlind} / ${h.bigBlind} · 底注 ${h.ante}`
      : `盲注 ${h.smallBlind} / ${h.bigBlind}`;
    const tag = $('roomTag');
    if (tag) {
      tag.hidden = !this.online;
      tag.textContent = this.online ? `房间 ${this.online.roomId}` : '';
    }

    this.renderSeats(h);
    this.renderBets(h);
    this.renderCenter(h);
    this.renderBanner(h);
    this.renderActions(h);

    if (!this.raising || h.actor !== this.mySeat || h.complete) $('raisePanel').hidden = true;
    if (this._dealt && !this._presenting && h.board.length > this._boardShown) {
      this.startBoardPresentation();
    }
    this._flipAnim = new Set();
  }

  visualOrder() {
    return SEATS.map((v) => (v + (this.online ? this.mySeat : 0)) % SEATS.length);
  }

  renderSeats(h) {
    const order = this.visualOrder();
    $('seats').innerHTML = order.map((seat, v) => this.renderSeat(h, seat, v)).join('');
  }

  renderSeat(h, seat, visual = seat) {
    const p = h.bySeat.get(seat);
    if (!p) return '';
    const isMe = seat === this.mySeat;
    const active = h.actor === seat && !h.complete;
    const out = !h.order.includes(seat);
    const cls = ['seat', isMe ? 'me' : '', active ? 'active' : '',
      p.folded && !out ? 'folded' : '', out ? 'out' : ''].filter(Boolean).join(' ');

    let badge = '';
    if (p.allIn) badge = '<span class="badge allin">全下</span>';
    else if (out) badge = '';
    else if (h.dealerSeat === seat) badge = '<span class="badge">庄</span>';
    else if (h.sbSeat === seat) badge = '<span class="badge blind">小盲</span>';
    else if (h.bbSeat === seat) badge = '<span class="badge blind">大盲</span>';

    const reveal = h.complete && !p.folded && (!this.online || this.online.cardsRevealed(seat));
    const shownCount = this._dealt ? p.hole.length : (this._dealShown.get(seat) || 0);
    const cards = p.hole.length
      ? p.hole.map((c, i) => {
        const cardAttr = `data-card="${seat}-${i}"`;
        if (i >= shownCount) return cardHTML(null, 'sm ghost', cardAttr);
        const anim = this._dealAnim && this._dealAnim.seat === seat && this._dealAnim.index === i ? 'deal' : '';
        return cardHTML(isMe || reveal ? c : null, `sm ${anim}`.trim(), cardAttr);
      }).join('')
      : `${cardHTML(null, 'sm ghost')}${cardHTML(null, 'sm ghost')}`;

    if (isMe) {
      const swapping = h.phase === 'swap';
      const seenCount = [0, 1].filter((i) => this._seenHole.has(i)).length;
      const allSeen = p.hole.length > 0 && p.hole.every((_, i) => this._seenHole.has(i));
      const canPick = swapping && h.actor === this.mySeat && allSeen;
      const mine = p.hole.length
        ? p.hole.map((c, i) => {
          const cardAttr = `data-card="${seat}-${i}"`;
          if (i >= shownCount) return cardHTML(null, 'ghost', cardAttr);
          const anim = this._dealAnim && this._dealAnim.seat === seat && this._dealAnim.index === i ? 'deal' : '';
          const seen = this._seenHole.has(i) || h.complete;
          if (!seen) {
            const attr = this._dealt ? `data-hole="${i}" ${cardAttr}` : cardAttr;
            return cardHTML(null, `peekable ${anim} ${this._newHole.has(i) ? 'new-deal' : ''}`.trim(), attr);
          }
          const flip = this._flipAnim.has(i) ? 'flip' : '';
          const picked = canPick && this._swapPick.has(i);
          const extra = `${anim} ${flip} ${canPick ? 'swapable' : ''} ${picked ? 'swap-pick' : ''}`.trim();
          const attr = canPick ? `data-swaphole="${i}" ${cardAttr}` : cardAttr;
          return cardHTML(c, extra, attr);
        }).join('')
        : `${cardHTML(null, 'ghost')}${cardHTML(null, 'ghost')}`;
      let meBadge = '';
      if (!out) {
        if (h.dealerSeat === seat) meBadge = '<em class="me-badge">庄</em>';
        else if (h.sbSeat === seat) meBadge = '<em class="me-badge blind">小盲</em>';
        else if (h.bbSeat === seat) meBadge = '<em class="me-badge blind">大盲</em>';
      }
      const meSwap = p.swapped > 0
        ? `<em class="swap-tag">换 ${p.swapped} 张</em>`
        : (swapping && active ? '<em class="swap-tag live">换牌中</em>' : '');
      const hint = this._dealt && !h.complete && p.hole.length >= 2 && seenCount < 2
        ? (swapping
          ? '<span class="peek-hint static">先点开两张底牌</span>'
          : `<button class="peek-hint" data-peek="all">${seenCount === 0 ? '点击看牌' : '全部翻开'}</button>`)
        : '';
      return `<div class="${cls}" data-seat="${visual}">
        <div class="box">
          <div class="me-cards-wrap">
            <div class="me-cards">${mine}</div>
            ${hint}
          </div>
          <div class="me-meta">
            <div class="me-name"><span>${esc(p.name)}</span>${meBadge}${meSwap}</div>
            <div class="me-stack">${fmt(p.stack)}</div>
          </div>
          ${p.allIn ? '<span class="badge allin">全下</span>' : ''}
        </div>
      </div>`;
    }

    const muted = this.mutedSeats.has(seat);
    const avatar = this.online
      ? `<button class="avatar${muted ? ' muted' : ''}" data-mute="1"
           aria-label="${muted ? '恢复' : '单独静音'}${esc(p.name)}的快捷语音"
           title="点一下${muted ? '恢复' : '单独静音'}他的快捷语音">${esc(p.name.slice(0, 1))}</button>`
      : `<span class="avatar">${esc(p.name.slice(0, 1))}</span>`;
    const muteTag = muted ? '<span class="mute-tag" aria-label="已单独静音">🔇</span>' : '';
    const swapTag = p.swapped > 0
      ? `<span class="swap-tag">换 ${p.swapped} 张</span>`
      : (h.phase === 'swap' && active ? '<span class="swap-tag live">换牌中</span>' : '');

    return `<div class="${cls}" data-seat="${visual}">
      ${badge}
      <div class="box">
        <div class="seat-top">
          ${avatar}
          <span class="seat-name">${esc(p.name)}</span>
          ${muteTag}
          ${swapTag}
          <span class="seat-stack">${fmt(p.stack)}</span>
        </div>
        <div class="seat-cards">${cards}</div>
      </div>
    </div>`;
  }

  renderBets(h) {
    $('bets').innerHTML = this.visualOrder().map((seat, v) => {
      const p = h.bySeat.get(seat);
      if (!p || p.bet <= 0) return '';
      return `<div class="bet" data-seat="${v}">
        ${chipStackHTML(p.bet)}
        <span class="bet-num">${fmt(p.bet)}</span>
      </div>`;
    }).join('');
  }

  renderCenter(h) {
    $('pot').innerHTML = `<span class="pot-label">底池</span><span class="pot-value">${fmt(h.pot)}</span>`;

    const shown = Math.min(this._boardShown, h.board.length);
    const boardCards = h.board.slice(0, shown).map((c, i) => {
      const anim = this._boardAnimIndex === i ? 'flip' : '';
      return cardHTML(c, anim, `data-board="${i}"`);
    }).join('');
    const slots = '<div class="card slot"></div>'.repeat(5 - shown);
    $('board').innerHTML = boardCards + slots;

    // 牌堆厚度只做示意；数字按「已经离开牌堆的牌」估算，发牌时会一张张减少。
    // 换牌局的 5 张公共牌一开始就锁在牌堆固定位置，补牌也各占一位，所以别重复扣公共牌。
    const shownHoles = this._dealt
      ? h.order.length * 2
      : [...this._dealShown.values()].reduce((a, b) => a + b, 0);
    const leftInDeck = h.swapEnabled
      ? 52 - shownHoles - 5 - h.discarded.length
      : 52 - shownHoles - shown;
    const left = Math.max(0, Math.min(52, leftInDeck));
    const deck = $('deckPile');
    if (deck) {
      deck.innerHTML = '<i></i><i></i><i></i>'
        + `<span class="pile-count">${left}</span>`;
      deck.setAttribute('aria-label', `公用牌堆，剩余约 ${left} 张`);
    }
    const nDiscard = h.discarded.length;
    const discard = $('discardPile');
    if (discard) {
      const backs = Math.min(nDiscard, 5);
      discard.className = `pile discard-pile${nDiscard ? '' : ' empty'}`;
      discard.innerHTML = '<i></i>'.repeat(backs)
        + (nDiscard ? `<span class="pile-count">${nDiscard}</span>` : '');
      discard.setAttribute('aria-label', `弃牌堆，共 ${nDiscard} 张`);
    }

    $('street').textContent = h.complete
      ? '本手结束'
      : (h.phase === 'swap' ? '换牌阶段' : (STREET_LABEL[h.street] || ''));
  }

  renderBanner(h) {
    const el = $('turnBanner');
    if (this._presenting) {
      el.hidden = false;
      el.className = 'turn-banner';
      el.innerHTML = `<span class="dot"></span>${this._dealt ? '发公共牌…' : '发牌中…'}`;
      return;
    }
    if (h.complete || h.actor == null) {
      el.hidden = true;
      return;
    }
    const mine = h.actor === this.mySeat;
    const p = h.bySeat.get(h.actor);
    el.hidden = false;
    el.className = `turn-banner${mine ? ' mine' : ''}`;
    const clock = '<span class="turn-clock" id="turnClock"></span>';
    if (h.phase === 'swap') {
      const used = h.swapUsed[h.actor] || 0;
      const who = mine ? '轮到你换牌' : `${esc(p ? p.name : '')} 正在换牌`;
      el.innerHTML = `<span class="dot"></span>${who} · 换完下注 · 每张 ${fmt(h.swapFee)}${used ? ' · 还可换 1 张' : ' · 最多 2 张'}${clock}`;
    } else {
      el.innerHTML = `<span class="dot"></span>${mine ? '轮到你 · 该你了' : `轮到 ${esc(p ? p.name : '')} 行动`}${clock}`;
    }
    if (this.online) this.online.tickClock();
    else this.tickSwapClock();
  }

  renderActions(h) {
    const el = $('actions');
    el.innerHTML = '';

    if (h.complete) return;

    if (this._presenting) {
      el.innerHTML = `<div class="waiting"><span class="dot"></span>${this._dealt ? '正在翻公共牌…' : '正在发牌…'}</div>`;
      return;
    }

    if (this.online && !h.order.includes(this.mySeat)) {
      el.innerHTML = '<div class="waiting"><span class="dot"></span>你在观战 · 下一手才能上桌</div>';
      return;
    }

    if (this.online && this.online.pending) {
      el.innerHTML = `<div class="waiting"><span class="dot"></span>${this.online.stalled ? '网络等待中…' : '结算中…'}</div>`;
      return;
    }

    if (h.phase === 'swap') {
      this.renderSwapActions(h, el);
      return;
    }

    if (h.actor !== this.mySeat) {
      const p = h.bySeat.get(h.actor);
      el.innerHTML = `<div class="waiting"><span class="dot"></span>${esc(p ? p.name : '')} 正在行动</div>`;
      return;
    }

    const legal = h.legalActions(this.mySeat);
    const call = legal.find((a) => a.type === 'call');
    const raise = legal.find((a) => a.type === 'raise');

    el.innerHTML = `
      <button class="fold" data-act="fold">弃牌</button>
      ${call
        ? `<button class="call" data-act="call">跟注 ${fmt(call.amount)}</button>`
        : `<button class="call" data-act="check">过牌</button>`}
      ${raise
        ? `<button class="raise" data-act="raise">加注</button>`
        : `<button disabled>—</button>`}
      <button class="allin" data-act="allin">全下</button>
    `;

    el.querySelectorAll('button[data-act]').forEach((b) => {
      b.addEventListener('click', () => this.onAction(b.dataset.act));
    });
  }

  renderSwapActions(h, el) {
    if (h.actor !== this.mySeat) {
      const p = h.bySeat.get(h.actor);
      el.innerHTML = `<div class="waiting"><span class="dot"></span>${esc(p ? p.name : '对手')} 正在换牌…</div>`;
      return;
    }

    const opt = h.swapOptions(this.mySeat);
    if (!opt) {
      el.innerHTML = '<div class="waiting"><span class="dot"></span>正在结算换牌…</div>';
      return;
    }

    const picks = [...this._swapPick].filter((i) => i === 0 || i === 1).slice(0, opt.maxCards);
    const fee = picks.length * opt.fee;
    const allSeen = this.myHoleSeen();
    const guide = !allSeen
      ? '先点开自己的两张底牌；看完再选要换的牌。每人 40 秒，超时自动停。'
      : opt.used
        ? '这是最后一次机会：再换最后 1 张，或直接停。新牌会背面发来，点开确认。'
        : '选 1 张是分步换，选 2 张会一次换完并锁定。新牌会背面发来，点开确认。';
    const goLabel = picks.length
      ? `${opt.used ? '再换 1 张' : `换 ${picks.length} 张`} · ${fmt(fee)}`
      : (allSeen ? '请先选牌' : '先看牌');
    const pickline = !allSeen
      ? '先点开两张底牌'
      : (picks.length ? `已选 ${picks.length} 张 · 费用 ${fmt(fee)}` : '点自己的底牌，选择要换掉的牌');

    el.innerHTML = `
      <div class="swap-ui">
        <div class="swap-head">
          <strong>换牌</strong>
          <span>每张 ${fmt(opt.fee)} · 还可换 ${opt.maxCards} 张 · 40 秒</span>
        </div>
        <div class="swap-pickline${picks.length ? ' picked' : ''}">${pickline}</div>
        <div class="swap-guide">${guide}</div>
        <div class="swap-btns">
          <button class="swap-pass" data-swap="pass">${opt.used ? '停' : '不换'}</button>
          <button class="swap-go" data-swap="go"${picks.length && allSeen ? '' : ' disabled'}>${goLabel}</button>
        </div>
      </div>
    `;

    el.querySelector('[data-swap="pass"]')?.addEventListener('click', () => this.swapPass());
    el.querySelector('[data-swap="go"]')?.addEventListener('click', () => this.swapSelected());
  }

  // ---------- 结算 ----------

  showResult() {
    const h = this.hand;
    const res = h?.result;
    if (!res) return;
    if (this._presenting || this._boardAnimating) {
      this._resultPending = true;
      return;
    }
    this.autoRevealMine();
    // 本手结束可能没有经过下注动作（摊牌/掉线），这里补一次桌面渲染，
    // 否则换牌时背面发来的新牌会一直扣着，对手的摊牌牌面也不会亮。
    this.render();
    if (res.type === 'abort') return this.showAbortResult(h, res);

    const evaluated = res.showdown?.evaluated || {};
    const winners = new Set(res.winners);
    const total = Object.values(res.awards).reduce((a, b) => a + b, 0);
    const known = (seat) => !this.online
      || seat === this.mySeat
      || this.online.cardsRevealed(seat);

    const rows = h.players
      .filter((p) => p.hole.length > 0 && !p.folded)
      .map((p) => ({ p, ev: evaluated[p.seat] || null, win: res.awards[p.seat] || 0 }))
      .sort((a, b) => b.win - a.win || ((b.ev?.score || 0) - (a.ev?.score || 0)));

    const names = [...winners]
      .map((s) => h.players.find((p) => p.seat === s)?.name || '')
      .filter(Boolean)
      .join('、');

    const heading = res.type === 'fold'
      ? `${names} 赢下 ${fmt(total)}`
      : `${names} 赢得 ${fmt(total)}`;

    const boardHTML = h.board.length
      ? `<div class="result-board">${h.board.map((c) => cardHTML(c, 'sm')).join('')}</div>`
      : '';
    const swapFees = h.players.reduce((sum, p) => sum + (p.swapPaid || 0), 0);
    const swapNote = swapFees > 0
      ? `<div class="swap-result-note">本手换牌费 ${fmt(swapFees)} 已并入底池</div>`
      : '';

    const rowsHTML = rows.map(({ p, ev, win }) => `
      <div class="result-row ${win > 0 ? 'win' : ''}">
        <div class="result-cards">${p.hole.map((c) => cardHTML(known(p.seat) ? c : null, 'sm')).join('')}</div>
        <div>
          <div class="rname">${esc(p.name)}</div>
          <div class="rhand">${ev ? describeHand(ev) : ''}${p.swapped ? ` · 换 ${p.swapped} 张` : ''}</div>
        </div>
        <div class="rwin">${win > 0 ? `+${fmt(win)}` : ''}</div>
      </div>
    `).join('');

    let foot;
    if (this.online) {
      foot = this.online.isAdmin
        ? `<button class="primary-btn" id="nextHandBtn"${this.online.canNextHand ? '' : ' disabled'}>${this.online.canNextHand ? '下一手' : '等待玩家'}</button>`
        : '<div class="wait-next">等待房主开始下一手…</div>';
    } else {
      foot = '<button class="primary-btn" id="nextHandBtn">下一手</button>';
    }

    const audit = this.online
      ? `<div class="audit-line${this.online.auditOk === false ? ' bad' : this.online.auditOk ? ' ok' : ''}" id="auditLine">${esc(this.online.auditText || '正在公开种子，校验本手洗牌…')}</div>`
      : '';

    const o = $('overlay');
    o.hidden = false;
    o.innerHTML = `
      <div class="sheet result-sheet">
        <div class="sheet-head">
          <h2>${esc(heading)}</h2>
          <span class="sub">${res.type === 'showdown' ? '摊牌' : '本手结束'}</span>
        </div>
        <div class="sheet-body">
          ${boardHTML}
          ${swapNote}
          <div class="result-rows">${rowsHTML}</div>
          ${audit}
        </div>
        <div class="sheet-foot">${foot}</div>
      </div>
    `;

    const nextBtn = $('nextHandBtn');
    if (nextBtn && !nextBtn.disabled) {
      nextBtn.addEventListener('click', () => this.nextHand());
    }
  }

  showAbortResult(h) {
    const o = $('overlay');
    o.hidden = false;
    const offline = new Set(
      this.online ? this.online.seats.filter((s) => s.clientId && !s.online).map((s) => s.seat) : [],
    );
    const rows = h.players
      .filter((p) => p.stack > 0 || p.hole.length > 0)
      .map((p) => `<div class="result-row">
        <div class="rname">${esc(p.name)}${offline.has(p.seat) ? '<em class="off-tag">离线</em>' : ''}</div>
        <div class="rwin">${fmt(p.stack)}</div>
      </div>`).join('');

    let foot;
    if (this.online) {
      foot = this.online.isAdmin
        ? `<button class="primary-btn" id="nextHandBtn"${this.online.canNextHand ? '' : ' disabled'}>${this.online.canNextHand ? '开下一手' : '等待玩家'}</button>`
        : '<div class="wait-next">等待房主重新开局…</div>';
    } else {
      foot = '<button class="primary-btn" id="nextHandBtn">下一手</button>';
    }

    o.innerHTML = `
      <div class="sheet result-sheet">
        <div class="sheet-head">
          <h2>本手作废</h2>
          <span class="sub">有人掉线 · 筹码已退回</span>
        </div>
        <div class="sheet-body">
          <p class="abort-note">本手的盲注、底注和跟注已原样退回。等大家连回来再开下一手。</p>
          <div class="result-rows abort-rows">${rows}</div>
        </div>
        <div class="sheet-foot">${foot}</div>
      </div>
    `;

    const nextBtn = $('nextHandBtn');
    if (nextBtn && !nextBtn.disabled) {
      nextBtn.addEventListener('click', () => this.nextHand());
    }
  }

  // ---------- 表情 / 快捷语音 ----------

  /** 自己发一条互动。返回 false 表示没发出去（限频/无效/不在牌局中）。 */
  interact(kind, id) {
    const h = this.hand;
    if (!h || h.complete) {
      this.toast('牌局开始后才能互动');
      return false;
    }
    if (kind === 'emote' ? !EMOJI_IDS.has(id) : kind === 'taunt' ? !TAUNT_IDS.has(id) : true) {
      return false;
    }
    const now = Date.now();
    if (!canInteract(this._interactAt, now)) {
      const wait = Math.max(1, Math.ceil((INTERACT_COOLDOWN_MS - (now - this._interactAt)) / 1000));
      this.toast(`慢一点，${wait} 秒后可再发`);
      return false;
    }
    this._interactAt = now;
    this.showInteraction(this.mySeat, kind, id);
    if (this.online) this.online.sendInteraction(kind, id);
    return true;
  }

  /** 在说话人的座位旁浮一个气泡；远程消息会先做一次宽松限频。 */
  showInteraction(seat, kind, id, { remote = false } = {}) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= SEATS.length) return false;
    const info = kind === 'emote' ? emojiById(id) : kind === 'taunt' ? tauntById(id) : null;
    if (!info) return false;

    const now = Date.now();
    if (remote) {
      const last = this._seatInteractAt.get(seat) || 0;
      if (!canInteract(last, now, RECEIVE_COOLDOWN_MS)) return false;
      this._seatInteractAt.set(seat, now);
    }

    const layer = $('interactions');
    if (layer) {
      const prev = this._bubbles.get(seat);
      if (prev) {
        clearTimeout(prev.timer);
        prev.el.remove();
      }

      const el = document.createElement('div');
      el.className = `bubble bubble-${kind}`;
      el.dataset.seat = String(visualSeat(seat, this.mySeat));
      el.setAttribute('role', 'status');
      el.innerHTML = kind === 'emote'
        ? `<span class="b-emoji">${esc(info.char)}</span>`
        : `<span class="b-mic">🎙</span><span class="b-text">${esc(info.text)}</span>`;
      layer.appendChild(el);

      const timer = setTimeout(() => {
        el.classList.add('out');
        setTimeout(() => el.remove(), 220);
        if (this._bubbles.get(seat)?.el === el) this._bubbles.delete(seat);
      }, BUBBLE_MS);
      this._bubbles.set(seat, { el, timer });
    }

    if (kind === 'taunt' && (seat === this.mySeat || !this.mutedSeats.has(seat))) {
      playTaunt(id, seat).catch(() => { /* 没解锁或被浏览器拦截时只留文字气泡 */ });
    }
    return true;
  }

  toggleMute(seat) {
    if (!this.online || seat === this.mySeat) return false;
    if (seat == null) return false;
    const p = this.hand?.bySeat.get(seat);
    const name = p?.name || this.online.seats.find((s) => s.seat === seat)?.name || `座位 ${seat + 1}`;
    if (this.mutedSeats.has(seat)) {
      this.mutedSeats.delete(seat);
      this.toast(`已恢复 ${name} 的语音`);
    } else {
      this.mutedSeats.add(seat);
      this.toast(`已单独静音 ${name} · 表情气泡照常显示`);
    }
    this.render();
    return true;
  }

  /** 清空气泡和限频记录；mute=true 时连个人静音一起清掉（换房间/回单机）。 */
  clearInteractions({ mute = false } = {}) {
    for (const { el, timer } of this._bubbles.values()) {
      clearTimeout(timer);
      el.remove();
    }
    this._bubbles.clear();
    this._seatInteractAt.clear();
    this._interactAt = 0;
    if (mute) this.mutedSeats.clear();
  }

  toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.hidden = true; }, 1800);
  }
}

// ---------------- 大厅 / 房间 / 商店 ----------------

const ICON = {
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3.1"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.36a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.64 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.64h.09A1.7 1.7 0 0 0 10.12 3.08V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.36 9v.09a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03z"/></svg>',
  shop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M6.2 8h11.6l1.1 12.2H5.1L6.2 8Z"/><path d="M9 8V6.2a3 3 0 0 1 6 0V8"/></svg>',
};

function showLobby(game) {
  $('overlay').hidden = true;
  $('roomTag').hidden = true;

  const h = game.hand;
  const pot = h ? h.pot : 0;
  const name = game.profile.name || '玩家';
  const sub = h
    ? (h.complete ? `第 ${game.handNo} 手 · 已结算` : `第 ${game.handNo} 手 · ${h.phase === 'swap' ? '换牌阶段' : STREET_LABEL[h.street]} · 底池 ${fmt(pot)}`)
    : '';

  const lobby = $('lobby');
  lobby.hidden = false;
  lobby.innerHTML = `
    <div class="lobby-inner">
      <div class="lobby-left">
        <div class="card-fan">
          ${cardHTML(23, 'fan f1')}
          ${cardHTML(51, 'fan f2')}
          ${cardHTML(37, 'fan f3')}
        </div>
        <h1>德扑</h1>
        <div class="brand-sub">五 人 桌</div>
        <div class="brand-line">和 室 友 开 一 桌</div>
      </div>
      <div class="lobby-right">
        <button class="lobby-profile" id="lobbyProfile">
          <span class="avatar lg">${esc(name.slice(0, 1))}</span>
          <span class="lp-text"><strong>${esc(name)}</strong><small>点击修改昵称</small></span>
          <span class="lp-arrow">›</span>
        </button>
        ${h ? `<button class="lobby-btn primary" id="lobbyContinue">
          <span>继续上局</span><small>${esc(sub)}</small>
        </button>` : ''}
        <div class="lobby-btn-row">
          <button class="lobby-btn primary" id="lobbyRoom">
            <span>开房间</span><small>联机 · 邀请室友</small>
          </button>
          <button class="lobby-btn" id="lobbyJoin">
            <span>加入房间</span><small>输入房间码</small>
          </button>
        </div>
        <div class="lobby-tiles">
          <button class="lobby-tile" id="lobbySettings">${ICON.gear}<span>设置</span></button>
          <button class="lobby-tile" id="lobbyShop">${ICON.shop}<span>商店</span></button>
        </div>
        <button class="lobby-link" id="lobbySolo">单机练习 · 和 AI 打</button>
        <div class="lobby-note">最多 5 人 · 房间码就是邀请 · 同一 WiFi 更稳</div>
      </div>
    </div>
  `;

  $('lobbyProfile').addEventListener('click', () => showSettings(game, { from: 'lobby' }));
  $('lobbyRoom').addEventListener('click', () => showCreateRoom(game));
  $('lobbyJoin').addEventListener('click', () => showJoinRoom(game, ''));
  $('lobbySolo').addEventListener('click', () => showRoomSetup(game));
  $('lobbySettings').addEventListener('click', () => showSettings(game, { from: 'lobby' }));
  $('lobbyShop').addEventListener('click', () => showShop(game));
  if (h) $('lobbyContinue').addEventListener('click', () => enterTable(game));
}

function enterTable(game) {
  $('lobby').hidden = true;
  $('overlay').hidden = true;
  game.resume();
}

// ---------------- 联机：创建 / 加入 / 等待室 ----------------

function clientIdFor(roomId) {
  const key = `texas-holdem:client:${roomId}`;
  try {
    let id = localStorage.getItem(key);
    if (!id) {
      id = randomToken(10);
      localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return randomToken(10);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function startOnline({ roomId, name, isCreator, settings }) {
  if (online) return;
  game.mode = 'online';
  game.pause();
  game.clearInteractions({ mute: true });
  clearTimeout(game.botTimer);
  $('raisePanel').hidden = true;
  const clientId = clientIdFor(roomId);
  online = new OnlineSession({
    game,
    roomId,
    clientId,
    name,
    isCreator,
    settings,
    onChange: () => syncOnlineUI(),
    toast: (msg) => game.toast(msg),
    onAudit: (text, ok) => {
      if (!online) return;
      online.auditText = text;
      online.auditOk = ok;
      const el = $('auditLine');
      if (el) {
        el.textContent = text;
        el.classList.toggle('bad', ok === false);
        el.classList.toggle('ok', ok === true);
      }
    },
    onClosed: (reason) => {
      // 被房主解散 / 被拒绝加入时，清掉联机会话回到大厅；
      // 自己主动退出时 exitOnline 已先把 online 置空，这里不会重复处理。
      if (online) {
        online = null;
        game.restoreSolo();
        showLobby(game);
      }
      if (reason) game.toast(reason);
    },
  });
  syncOnlineUI();
}

function syncOnlineUI() {
  if (!online) return;
  const phase = online.phase;
  if (phase === 'closed') return;

  if (phase === 'connecting' || phase === 'waiting') {
    showWaitingRoom(online);
    return;
  }

  $('lobby').hidden = true;

  if (phase === 'dealing' && !online.hand) {
    showDealingSheet();
    return;
  }

  if (phase === 'intermission') {
    if (online.hand && online.hand.complete) {
      // 有人掉线/重连后，结算面板上的「离线」标记和开下一手按钮要跟着更新
      const sig = online.seats.filter((s) => s.clientId)
        .map((s) => `${s.seat}:${s.online ? 1 : 0}:${s.name}`).join('|');
      const changed = online.resultSig != null && online.resultSig !== sig;
      online.resultSig = sig;
      if (changed || $('overlay').hidden) game.showResult();
      return;
    }
    showIntermissionSheet(online);
    return;
  }

  $('overlay').hidden = true;
  game.render();
}

function showWaitingRoom(sess) {
  const lobby = $('lobby');
  lobby.hidden = false;
  $('overlay').hidden = true;

  const link = inviteLink(sess.roomId);
  const seatHTML = sess.seats.map((s) => {
    const mine = s.seat === sess.mySeat;
    const isAdminSeat = s.seat === sess.adminSeat;
    if (!s.clientId) {
      return `<div class="wseat empty"><span class="avatar">＋</span><span class="wname">空位</span></div>`;
    }
    return `<div class="wseat${s.online ? '' : ' off'}${mine ? ' mine' : ''}">
      <span class="avatar">${esc((s.name || '?').slice(0, 1))}</span>
      <span class="wname">${esc(s.name || '')}</span>
      <span class="wtags">${mine ? '<em class="you">你</em>' : ''}${isAdminSeat ? '<em>房主</em>' : ''}${s.online ? '' : '<em class="off">离线</em>'}</span>
    </div>`;
  }).join('');

  const canStart = sess.isAdmin && sess.phase === 'waiting' && sess.onlineCount >= 2;
  const canDisband = sess.isAdmin && sess.onlineCount > 1;
  const waited = Math.max(0, Math.round((Date.now() - (sess.connectStartedAt || Date.now())) / 1000));
  const status = sess.phase === 'connecting'
    ? (sess.mySeat == null ? `正在连接房主… ${waited}s` : `正在进入房间… ${waited}s`)
    : `${sess.onlineCount} / 5 在线${sess.isAdmin ? ' · 你是房主' : ''}`;
  const connecting = sess.phase === 'connecting' && !sess.isCreator;
  clearInterval(sess._statusTicker);
  if (connecting) {
    const started = sess.connectStartedAt || Date.now();
    sess._statusTicker = setInterval(() => {
      const el = document.getElementById('waitStatusText');
      if (!el || online !== sess || sess.phase !== 'connecting') {
        clearInterval(sess._statusTicker);
        return;
      }
      const sec = Math.max(0, Math.round((Date.now() - started) / 1000));
      el.textContent = sess.mySeat == null ? `正在连接房主… ${sec}s` : `正在进入房间… ${sec}s`;
    }, 1000);
  }

  lobby.innerHTML = `
    <div class="room-wait">
      <div class="waiting-left">
        <div class="waiting-kicker">联机 · 五人桌</div>
        <div class="waiting-code">${esc(sess.roomId)}</div>
        <div class="waiting-share">
          <input id="inviteUrl" readonly value="${esc(link)}" aria-label="邀请链接">
          <button class="ghost-btn" id="copyInvite">复制</button>
        </div>
        <div class="waiting-hint">把邀请链接发给室友，点开就能进。最多 5 人，同一 WiFi 更稳；微信内置浏览器偶尔会限制 P2P，连不上可改用系统浏览器。房主点「退出」只会转交房主，点「解散」才会让所有人回到大厅。</div>
      </div>
      <div class="waiting-right">
        <div class="waiting-seats">${seatHTML}</div>
        <div class="waiting-actions">
          <button class="ghost-btn" id="leaveRoom">退出</button>
          ${canDisband ? '<button class="danger-btn" id="disbandRoom">解散</button>' : ''}
          ${connecting ? '<button class="ghost-btn" id="retryRoom">重新连接</button>' : ''}
          ${sess.phase === 'waiting' && sess.isAdmin
            ? `<button class="primary-btn" id="startRoom"${canStart ? '' : ' disabled'}>${canStart ? '开始游戏' : '至少 2 人'}</button>`
            : `<div class="waiting-wait">${sess.mySeat == null ? '等待房主安排座位…' : '等待房主开始…'}</div>`}
        </div>
        <div class="waiting-status"><span class="dot"></span><span id="waitStatusText">${esc(status)}</span></div>
      </div>
    </div>
  `;

  $('copyInvite').addEventListener('click', async () => {
    const ok = await copyText(link);
    if (ok) {
      game.toast('邀请链接已复制');
    } else {
      const input = $('inviteUrl');
      input.focus();
      input.select();
      game.toast('长按链接复制发给室友');
    }
  });

  if ($('startRoom')) {
    $('startRoom').addEventListener('click', () => sess.startGame());
  }
  if ($('retryRoom')) {
    $('retryRoom').addEventListener('click', () => retryOnline());
  }

  let disbandArmed = false;
  if ($('disbandRoom')) {
    $('disbandRoom').addEventListener('click', () => {
      if (!disbandArmed) {
        disbandArmed = true;
        $('disbandRoom').textContent = '再点解散';
        return;
      }
      sess.disband();
    });
  }

  let armed = false;
  $('leaveRoom').addEventListener('click', () => {
    if (!armed) {
      armed = true;
      $('leaveRoom').textContent = '再点一次退出';
      return;
    }
    exitOnline();
  });
}

function showDealingSheet() {
  const o = $('overlay');
  o.hidden = false;
  o.innerHTML = `
    <div class="sheet dealing-sheet">
      <div class="deal-spin"></div>
      <h2>正在多人洗牌</h2>
      <p>每人贡献一道随机置换，牌面由所有人共同决定<br>连你也不知道别人的底牌</p>
    </div>
  `;
}

function showIntermissionSheet(sess) {
  const o = $('overlay');
  o.hidden = false;
  const can = sess.canNextHand;
  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>本手作废</h2>
        <span class="sub">有人掉线 · 已退回投入</span>
      </div>
      <div class="sheet-body">
        <p class="abort-note">本手的盲注、底注和跟注已原样退回。等所有人连回来，或者直接少人开下一手。</p>
        <div class="waiting-mini">${sess.seats.filter((s) => s.clientId).map((s) => `
          <span class="mini-seat ${s.online ? '' : 'off'}">${esc(s.name)}${s.online ? '' : ' · 离线'}</span>
        `).join('')}</div>
      </div>
      <div class="sheet-foot">
        ${sess.isAdmin
          ? `<button class="primary-btn" id="interNext"${can ? '' : ' disabled'}>${can ? '开下一手' : '等待玩家'}</button>`
          : '<div class="wait-next">等待房主重新开局…</div>'}
      </div>
    </div>
  `;
  if ($('interNext') && !$('interNext').disabled) {
    $('interNext').addEventListener('click', () => sess.nextHand());
  }
}

function retryOnline() {
  if (!online || online.isCreator) return;
  const { roomId, name } = online;
  const old = online;
  online = null;
  try { old.close(); } catch { /* ignore */ }
  startOnline({ roomId, name, isCreator: false, settings: {} });
  game.toast('正在重新连接房间…');
}

function exitOnline() {
  const sess = online;
  online = null;
  if (sess) {
    try { sess.close(); } catch { /* ignore */ }
  }
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
  game.restoreSolo();
  showLobby(game);
}

function showOnlineMenu(sess) {
  const o = $('overlay');
  o.hidden = false;
  const rows = sess.seats.filter((s) => s.clientId).map((s) => {
    const tags = [];
    if (s.seat === sess.adminSeat) tags.push('房主');
    if (s.seat === sess.mySeat) tags.push('你');
    if (!s.online) tags.push('离线');
    return `<div class="menu-line">
      <span class="mini-name">${esc(s.name || '')}</span>
      <span class="mini-tags">${tags.join(' · ')}</span>
      <span class="mini-stack">${fmt(sess.stacks[s.seat] ?? 0)}</span>
    </div>`;
  }).join('');

  const active = sess.hand && !sess.hand.complete;
  const canDisband = sess.isAdmin && sess.onlineCount > 1;

  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>房间 ${esc(sess.roomId)}</h2>
        <span class="sub">${sess.onlineCount} 人在线 · 第 ${sess.handNo} 手</span>
      </div>
      <div class="sheet-body">
        <div class="menu-lines">${rows}</div>
        <div class="hint">联机进度不会存进单机存档；退出后回到大厅，可以继续原来的单机牌局。${canDisband ? ' 房主点「退出」只离开自己并转交房主，点「解散」才会让所有人回到大厅。' : ''}</div>
      </div>
      <div class="sheet-foot">
        <div class="form-actions">
          <button class="ghost-btn" id="omBack">返回</button>
          ${active && sess.isAdmin ? '<button class="ghost-btn" id="omAbort">本手作废</button>' : ''}
          ${!active && sess.canNextHand ? '<button class="primary-btn" id="omNext">开下一手</button>' : ''}
          <button class="${canDisband ? 'ghost-btn' : 'danger-btn'}" id="omLeave">退出</button>
          ${canDisband ? '<button class="danger-btn" id="omDisband">解散</button>' : ''}
        </div>
      </div>
    </div>
  `;

  $('omBack').addEventListener('click', () => {
    o.hidden = true;
    if (sess.phase === 'intermission' && sess.hand && sess.hand.complete) game.showResult();
    else game.render();
  });

  if ($('omNext')) {
    $('omNext').addEventListener('click', () => {
      o.hidden = true;
      sess.nextHand();
    });
  }

  if ($('omAbort')) {
    $('omAbort').addEventListener('click', () => {
      o.hidden = true;
      sess.abort('manual');
    });
  }

  let armed = false;
  const leaveBtn = $('omLeave');
  leaveBtn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      leaveBtn.textContent = active ? '再点一次退出（本手作废）' : '再点一次退出';
      return;
    }
    exitOnline();
  });

  let disbandArmed = false;
  if ($('omDisband')) {
    $('omDisband').addEventListener('click', () => {
      if (!disbandArmed) {
        disbandArmed = true;
        $('omDisband').textContent = '再点解散';
        return;
      }
      sess.disband();
    });
  }
}

function showCreateRoom(game) {
  const o = $('overlay');
  o.hidden = false;
  const s = game.settings;

  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>开房间</h2>
        <span class="sub">联机 · 最多 5 人</span>
      </div>
      <div class="sheet-body">
        <div class="field-row">
          <div class="field">
            <label>你的昵称</label>
            <input id="crName" maxlength="6" autocomplete="off" placeholder="中文，最多 6 个字" value="${esc(game.profile.name)}">
            <div class="hint" id="crNameHint">只能使用中文，最多 6 个字</div>
          </div>
          <div class="field">
            <label>每人初始筹码</label>
            <input id="crStack" type="number" inputmode="numeric" min="100" step="100" value="${s.startStack}">
            <div class="hint">输光的人下一手先观战</div>
          </div>
        </div>
        <div class="field-row three">
          <div class="field">
            <label>小盲</label>
            <input id="crSb" type="number" inputmode="numeric" min="1" step="1" value="${s.smallBlind}">
          </div>
          <div class="field">
            <label>大盲</label>
            <input id="crBb" type="number" inputmode="numeric" min="1" step="1" value="${s.bigBlind}">
          </div>
          <div class="field">
            <label>底注</label>
            <input id="crAnte" type="number" inputmode="numeric" min="0" step="1" value="${s.ante}">
          </div>
        </div>
        <div class="blind-presets">
          <button type="button" data-sb="5" data-bb="10" data-ante="0">休闲 5/10</button>
          <button type="button" data-sb="10" data-bb="20" data-ante="0">标准 10/20</button>
          <button type="button" data-sb="25" data-bb="50" data-ante="0">快速 25/50</button>
          <button type="button" data-sb="10" data-bb="20" data-ante="5">底注局 10/20+5</button>
        </div>
        <div class="hint" id="crHint">创建后会生成房间码，把邀请链接发给室友即可进入。</div>
      </div>
      <div class="sheet-foot">
        <div class="form-actions">
          <button class="ghost-btn" id="crSolo">单机练习</button>
          <button class="ghost-btn" id="crCancel">取消</button>
          <button class="primary-btn" id="crCreate">创建房间</button>
        </div>
      </div>
    </div>
  `;

  const nameEl = $('crName');
  const stackEl = $('crStack');
  const sbEl = $('crSb');
  const bbEl = $('crBb');
  const anteEl = $('crAnte');
  const nameHint = $('crNameHint');
  const hint = $('crHint');
  const createBtn = $('crCreate');

  const read = () => ({
    name: nameEl.value.trim(),
    stack: parseInt(stackEl.value, 10),
    sb: parseInt(sbEl.value, 10),
    bb: parseInt(bbEl.value, 10),
    ante: parseInt(anteEl.value, 10),
  });

  const check = () => {
    const { name, stack, sb, bb, ante } = read();
    const nameOk = NAME_RE.test(name);
    nameHint.classList.toggle('bad', !nameOk);
    nameHint.textContent = nameOk ? '只能使用中文，最多 6 个字' : '昵称必须是 1–6 个汉字';

    let msg = '创建后会生成房间码，把邀请链接发给室友即可进入。';
    let bad = false;
    if (!Number.isFinite(sb) || sb < 1) { msg = '小盲至少是 1'; bad = true; }
    else if (!Number.isFinite(bb) || bb < sb) { msg = '大盲不能小于小盲'; bad = true; }
    else if (!Number.isFinite(ante) || ante < 0) { msg = '底注不能是负数'; bad = true; }
    else if (!Number.isFinite(stack) || stack < bb * 2) { msg = `初始筹码至少要够两个大盲（${bb * 2}）`; bad = true; }
    else if (ante > bb) msg = '底注比大盲还高，会很刺激';
    hint.classList.toggle('bad', bad);
    hint.textContent = msg;
    createBtn.disabled = !(nameOk && !bad);
    return nameOk && !bad;
  };

  [nameEl, stackEl, sbEl, bbEl, anteEl].forEach((el) => el.addEventListener('input', check));
  o.querySelectorAll('.blind-presets button').forEach((btn) => {
    btn.addEventListener('click', () => {
      sbEl.value = btn.dataset.sb;
      bbEl.value = btn.dataset.bb;
      anteEl.value = btn.dataset.ante;
      check();
    });
  });

  $('crCancel').addEventListener('click', () => showLobby(game));
  $('crSolo').addEventListener('click', () => showRoomSetup(game));

  createBtn.addEventListener('click', () => {
    if (!check()) return;
    const { name, stack, sb, bb, ante } = read();
    const settings = { startStack: stack, smallBlind: sb, bigBlind: bb, ante };
    game.profile.name = name;
    Object.assign(game.settings, settings);
    game.save();
    const code = makeRoomCode();
    try { history.replaceState(null, '', `#r=${code}`); } catch { /* ignore */ }
    $('overlay').hidden = true;
    startOnline({ roomId: code, name, isCreator: true, settings });
    game.toast(`房间 ${code} 已创建，把链接发给室友`);
  });

  check();
}

function showJoinRoom(game, code = '') {
  const o = $('overlay');
  o.hidden = false;

  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>加入房间</h2>
        <span class="sub">输入室友发来的房间码</span>
      </div>
      <div class="sheet-body">
        <div class="field-row">
          <div class="field">
            <label>房间码</label>
            <input id="joinCode" maxlength="5" autocomplete="off" spellcheck="false" placeholder="例如 A7K2Q" value="${esc(code)}">
            <div class="hint" id="joinHint">5 位字母/数字，不区分大小写</div>
          </div>
          <div class="field">
            <label>你的昵称</label>
            <input id="joinName" maxlength="6" autocomplete="off" value="${esc(game.profile.name)}">
            <div class="hint">牌桌上显示的名字</div>
          </div>
        </div>
        <div class="hint" id="joinError"></div>
      </div>
      <div class="sheet-foot">
        <div class="form-actions">
          <button class="ghost-btn" id="joinCancel">取消</button>
          <button class="primary-btn" id="joinGo">进入房间</button>
        </div>
      </div>
    </div>
  `;

  const codeEl = $('joinCode');
  const nameEl = $('joinName');
  const err = $('joinError');
  const go = $('joinGo');

  const check = () => {
    const c = codeEl.value.trim().toUpperCase();
    codeEl.value = c;
    const codeOk = ROOM_CODE_RE.test(c);
    const nameOk = NAME_RE.test(nameEl.value.trim());
    let msg = '';
    if (!codeOk && c.length > 0) msg = '房间码是 5 位字母/数字';
    else if (!nameOk && nameEl.value.trim().length > 0) msg = '昵称必须是 1–6 个汉字';
    err.textContent = msg;
    err.classList.toggle('bad', !!msg);
    go.disabled = !(codeOk && nameOk);
    return codeOk && nameOk;
  };

  codeEl.addEventListener('input', check);
  nameEl.addEventListener('input', check);

  const cancel = () => {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
    showLobby(game);
  };
  $('joinCancel').addEventListener('click', cancel);

  const submit = () => {
    if (!check()) return;
    const c = codeEl.value.trim().toUpperCase();
    const name = nameEl.value.trim();
    game.profile.name = name;
    try { history.replaceState(null, '', `#r=${c}`); } catch { /* ignore */ }
    $('overlay').hidden = true;
    startOnline({ roomId: c, name, isCreator: false, settings: {} });
    game.toast(`正在连接房间 ${c}…`);
  };
  go.addEventListener('click', submit);
  codeEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  check();
  (code ? nameEl : codeEl).focus?.();
}

function showRoomSetup(game) {
  const o = $('overlay');
  o.hidden = false;
  const s = game.settings;
  const dirty = !!(game.hand && !game.hand.complete);

  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>开房间</h2>
        <span class="sub">5 人桌 · ${dirty ? '将覆盖当前未完成的牌局' : '单机练习'}</span>
      </div>
      <div class="sheet-body">
        <div class="field-row">
          <div class="field">
            <label>你的昵称</label>
            <input id="roomName" maxlength="6" autocomplete="off" placeholder="中文，最多 6 个字" value="${esc(game.profile.name)}">
            <div class="hint" id="roomNameHint">只能使用中文，最多 6 个字</div>
          </div>
          <div class="field">
            <label>每人初始筹码</label>
            <input id="roomStack" type="number" inputmode="numeric" min="100" step="100" value="${s.startStack}">
            <div class="hint">开局时每人带多少筹码</div>
          </div>
        </div>
        <div class="field-row three">
          <div class="field">
            <label>小盲</label>
            <input id="roomSb" type="number" inputmode="numeric" min="1" step="1" value="${s.smallBlind}">
          </div>
          <div class="field">
            <label>大盲</label>
            <input id="roomBb" type="number" inputmode="numeric" min="1" step="1" value="${s.bigBlind}">
          </div>
          <div class="field">
            <label>底注</label>
            <input id="roomAnte" type="number" inputmode="numeric" min="0" step="1" value="${s.ante}">
          </div>
        </div>
        <div class="blind-presets">
          <button type="button" data-sb="5" data-bb="10" data-ante="0">休闲 5/10</button>
          <button type="button" data-sb="10" data-bb="20" data-ante="0">标准 10/20</button>
          <button type="button" data-sb="25" data-bb="50" data-ante="0">快速 25/50</button>
          <button type="button" data-sb="10" data-bb="20" data-ante="5">底注局 10/20+5</button>
        </div>
        <div class="pref-grid single">
          <div class="pref-row">
            <div class="pref-text"><strong>换牌模式</strong><small>看完两张底牌先换，再进入翻牌前下注；每张 1 个大盲，最多 2 张</small></div>
            <button class="switch${s.swapEnabled !== false ? ' on' : ''}" id="roomSwap" role="switch" aria-checked="${s.swapEnabled !== false}" aria-label="换牌模式开关"><span></span></button>
          </div>
        </div>
        <div class="hint" id="roomHint">底注每人每手先投，不参与下注轮；填 0 表示不设底注。</div>
      </div>
      <div class="sheet-foot">
        <div class="form-actions">
          <button class="ghost-btn" id="roomCancel">取消</button>
          <button class="primary-btn" id="roomStart">开桌</button>
        </div>
      </div>
    </div>
  `;

  const nameEl = $('roomName');
  const stackEl = $('roomStack');
  const sbEl = $('roomSb');
  const bbEl = $('roomBb');
  const anteEl = $('roomAnte');
  const nameHint = $('roomNameHint');
  const hint = $('roomHint');
  const startBtn = $('roomStart');
  const swapBtn = $('roomSwap');
  let swapEnabled = s.swapEnabled !== false;

  swapBtn.addEventListener('click', () => {
    swapEnabled = !swapEnabled;
    swapBtn.classList.toggle('on', swapEnabled);
    swapBtn.setAttribute('aria-checked', String(swapEnabled));
  });

  const read = () => ({
    name: nameEl.value.trim(),
    stack: parseInt(stackEl.value, 10),
    sb: parseInt(sbEl.value, 10),
    bb: parseInt(bbEl.value, 10),
    ante: parseInt(anteEl.value, 10),
  });

  const check = () => {
    const { name, stack, sb, bb, ante } = read();
    const nameOk = NAME_RE.test(name);
    nameHint.classList.toggle('bad', !nameOk);
    nameHint.textContent = nameOk ? '只能使用中文，最多 6 个字' : '昵称必须是 1–6 个汉字';

    let msg = '底注每人每手先投，不参与下注轮；填 0 表示不设底注。';
    let bad = false;
    if (!Number.isFinite(sb) || sb < 1) { msg = '小盲至少是 1'; bad = true; }
    else if (!Number.isFinite(bb) || bb < sb) { msg = '大盲不能小于小盲'; bad = true; }
    else if (!Number.isFinite(ante) || ante < 0) { msg = '底注不能是负数'; bad = true; }
    else if (!Number.isFinite(stack) || stack < bb * 2) { msg = `初始筹码至少要够两个大盲（${bb * 2}）`; bad = true; }
    else if (ante > bb) msg = '底注比大盲还高，会很刺激';
    hint.classList.toggle('bad', bad);
    hint.textContent = msg;

    const ok = nameOk && !bad;
    startBtn.disabled = !ok;
    return ok;
  };

  [nameEl, stackEl, sbEl, bbEl, anteEl].forEach((el) => el.addEventListener('input', check));

  o.querySelectorAll('.blind-presets button').forEach((btn) => {
    btn.addEventListener('click', () => {
      sbEl.value = btn.dataset.sb;
      bbEl.value = btn.dataset.bb;
      anteEl.value = btn.dataset.ante;
      check();
    });
  });

  $('roomCancel').addEventListener('click', () => showLobby(game));

  let armed = false;
  startBtn.addEventListener('click', () => {
    if (!check()) return;
    if (dirty && !armed) {
      armed = true;
      startBtn.textContent = '再点一次：覆盖并开新局';
      return;
    }
    const { name, stack, sb, bb, ante } = read();
    game.profile.name = name;
    Object.assign(game.settings, { startStack: stack, smallBlind: sb, bigBlind: bb, ante, swapEnabled });
    $('lobby').hidden = true;
    $('overlay').hidden = true;
    game.newGame();
    game.toast(`开桌 ${sb}/${bb}${ante > 0 ? ` · 底注 ${ante}` : ''} · ${swapEnabled ? '换牌模式' : '标准德州'} · 每人 ${fmt(stack)}`);
  });

  check();
}

function showShop(game) {
  const o = $('overlay');
  o.hidden = false;
  const current = cardSkin;

  o.innerHTML = `
    <div class="sheet shop-sheet">
      <div class="sheet-head">
        <h2>商店</h2>
        <span class="sub">外观 · 互动 · 全部免费</span>
      </div>
      <div class="sheet-body">
        <div class="shop-cols">
        <div class="shop-section">
          <div class="shop-head"><h3>牌背</h3><span>点一下立即换上</span></div>
          <div class="shop-grid">
            ${CARD_SKINS.map((b) => {
              const on = b.id === current;
              return `<button class="shop-item${on ? ' selected' : ''}" data-skin="${b.id}"
                aria-pressed="${on}" aria-label="使用${b.name}牌背">
                <div class="card back sm ${b.cls}"></div>
                <div class="sinfo">
                  <div class="sname">${b.name}</div>
                  <div class="sstate">${on ? '使用中' : '点击使用'}</div>
                </div>
                ${on ? '<span class="check">✓</span>' : ''}
              </button>`;
            }).join('')}
          </div>
          <div class="skin-note">只改你手机上看到的牌背，联机时不影响别人。</div>
        </div>
        <div class="shop-section">
          <div class="shop-head"><h3>互动</h3><span>联机对局里用</span></div>
          <div class="shop-lines">
            <div class="shop-line">
              <span class="ico">😏</span>
              <div><strong>互动表情包</strong><small>牌桌左上角点笑脸，8 个表情随手发</small></div>
              <em class="ready">可用</em>
            </div>
            <div class="shop-line">
              <span class="ico">🎙</span>
              <div><strong>快捷语音</strong><small>“跟不跟？”“全下！”5 种真人声线，听声辨人</small></div>
              <em class="ready">可用</em>
            </div>
            <div class="shop-line">
              <span class="ico">🏆</span>
              <div><strong>牌局战绩</strong><small>胜率、最大底池、连胜记录</small></div>
              <em>规划中</em>
            </div>
          </div>
        </div>
        </div>
      </div>
      <div class="sheet-foot">
        <button class="primary-btn" id="shopClose">完成</button>
      </div>
    </div>
  `;

  o.querySelectorAll('[data-skin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.skin;
      if (id === cardSkin) return;
      setCardSkin(game, id);
      const name = CARD_SKINS.find((s) => s.id === id)?.name || '';
      game.toast(`已换上「${name}」牌背`);
      showShop(game);
    });
  });
  $('shopClose').addEventListener('click', () => showLobby(game));
}

function showInteractPanel(game) {
  const h = game.hand;
  if (!h || h.complete) {
    game.toast('牌局开始后才能互动');
    return;
  }
  const o = $('overlay');
  o.hidden = false;
  o.innerHTML = `
    <div class="sheet interact-sheet">
      <div class="sheet-head">
        <h2>互动</h2>
        <span class="sub">表情和快捷语音 · 每 2 秒 1 条</span>
      </div>
      <div class="sheet-body interact-body">
        <div class="interact-block">
          <div class="interact-label"><span>表情</span><small>从你的座位浮出来</small></div>
          <div class="emoji-grid">
            ${EMOJIS.map((e) => `<button class="emoji-btn" data-emote="${e.id}" aria-label="${e.label}">
              <span>${e.char}</span><small>${e.label}</small>
            </button>`).join('')}
          </div>
        </div>
        <div class="interact-block">
          <div class="interact-label"><span>快捷语音</span><small>每个座位声音不同，点一下直接播</small></div>
          <div class="taunt-grid">
            ${TAUNTS.map((t) => `<button class="taunt-btn" data-taunt="${t.id}" aria-label="发送语音：${t.text}">
              <span class="t-ico">🎙</span>${t.text}
            </button>`).join('')}
          </div>
        </div>
        <div class="interact-note">点对手头像可以只静音他的语音；表情和文字气泡仍然会显示。</div>
      </div>
      <div class="sheet-foot">
        <button class="ghost-btn interact-close" id="interactClose">关闭</button>
      </div>
    </div>
  `;

  const close = () => { o.hidden = true; };
  o.querySelectorAll('[data-emote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (game.interact('emote', btn.dataset.emote)) close();
    });
  });
  o.querySelectorAll('[data-taunt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (game.interact('taunt', btn.dataset.taunt)) close();
    });
  });
  $('interactClose').addEventListener('click', close);
}

function showSettings(game, opts = {}) {
  const fromLobby = opts.from === 'lobby';
  const o = $('overlay');
  o.hidden = false;
  const s = game.settings;
  let swapEnabled = s.swapEnabled !== false;

  o.innerHTML = `
    <div class="sheet">
      <div class="sheet-head">
        <h2>设置</h2>
        <span class="sub">改完点「保存」生效</span>
      </div>
      <div class="sheet-body">
        <div class="field-row">
          <div class="field">
            <label>你的昵称</label>
            <input id="setName" maxlength="6" autocomplete="off" value="${esc(game.profile.name)}">
            <div class="hint" id="setNameHint">只能使用中文，最多 6 个字</div>
          </div>
          <div class="field">
            <label>初始筹码（新开一局时生效）</label>
            <input id="setStack" type="number" inputmode="numeric" min="100" step="100" value="${s.startStack}">
            <div class="hint">当前牌局的筹码不受影响</div>
          </div>
        </div>
        <div class="field-row three">
          <div class="field">
            <label>小盲</label>
            <input id="setSb" type="number" inputmode="numeric" min="1" step="1" value="${s.smallBlind}">
          </div>
          <div class="field">
            <label>大盲</label>
            <input id="setBb" type="number" inputmode="numeric" min="1" step="1" value="${s.bigBlind}">
          </div>
          <div class="field">
            <label>底注</label>
            <input id="setAnte" type="number" inputmode="numeric" min="0" step="1" value="${s.ante}">
          </div>
        </div>
        <div class="hint" id="setBlindHint">盲注和底注从下一手开始生效；底注填 0 表示不设底注。</div>
        <div class="pref-grid">
          <div class="pref-row">
            <div class="pref-text"><strong>音效</strong><small>发牌、翻牌的声音</small></div>
            <button class="switch${soundEnabled() ? ' on' : ''}" id="setSound" role="switch" aria-checked="${soundEnabled()}" aria-label="音效开关"><span></span></button>
          </div>
          <div class="pref-row">
            <div class="pref-text"><strong>快捷语音</strong><small>别人发语音时出声</small></div>
            <button class="switch${voiceEnabled() ? ' on' : ''}" id="setVoice" role="switch" aria-checked="${voiceEnabled()}" aria-label="快捷语音开关"><span></span></button>
          </div>
          <div class="pref-row">
            <div class="pref-text"><strong>换牌模式</strong><small>下一手起生效：看牌后先换牌，换完再进入翻牌前下注</small></div>
            <button class="switch${swapEnabled ? ' on' : ''}" id="setSwap" role="switch" aria-checked="${swapEnabled}" aria-label="换牌模式开关"><span></span></button>
          </div>
        </div>
        <div class="pref-note">开关立即生效。联机时点对手头像，可以只静音他一个人的语音；5 个座位各有自己的声线。换牌模式只影响单机下一手。</div>
        <div class="danger-zone">
          <div class="danger-actions">
            <button class="ghost-btn" id="setRestart">按当前设置重开一局</button>
            <button class="danger-btn" id="setEnd">结束游戏并删除存档</button>
          </div>
        </div>
      </div>
      <div class="sheet-foot">
        <div class="form-actions">
          ${fromLobby ? '' : '<button class="ghost-btn" id="setLobby">大厅</button>'}
          <button class="ghost-btn" id="setClose">关闭</button>
          <button class="primary-btn" id="setSave">保存</button>
        </div>
      </div>
    </div>
  `;

  const nameEl = $('setName');
  const hint = $('setNameHint');
  const blindHint = $('setBlindHint');

  const validate = () => {
    const ok = NAME_RE.test(nameEl.value.trim());
    hint.classList.toggle('bad', !ok);
    hint.textContent = ok ? '只能使用中文，最多 6 个字' : '昵称必须是 1–6 个汉字';
    return ok;
  };
  nameEl.addEventListener('input', validate);

  const read = () => ({
    name: nameEl.value.trim(),
    stack: Math.max(100, Math.round(Number($('setStack').value) || DEFAULTS.startStack)),
    sb: parseInt($('setSb').value, 10),
    bb: parseInt($('setBb').value, 10),
    ante: parseInt($('setAnte').value, 10),
  });

  const checkBlinds = () => {
    const { stack, sb, bb, ante } = read();
    let msg = '盲注和底注从下一手开始生效；底注填 0 表示不设底注。';
    let bad = false;
    if (!Number.isFinite(sb) || sb < 1) { msg = '小盲至少是 1'; bad = true; }
    else if (!Number.isFinite(bb) || bb < sb) { msg = '大盲不能小于小盲'; bad = true; }
    else if (!Number.isFinite(ante) || ante < 0) { msg = '底注不能是负数'; bad = true; }
    else if (stack < bb * 2) { msg = `初始筹码至少要够两个大盲（${bb * 2}）`; bad = true; }
    blindHint.classList.toggle('bad', bad);
    blindHint.textContent = msg;
    return !bad;
  };
  ['setStack', 'setSb', 'setBb', 'setAnte'].forEach((id) => $(id).addEventListener('input', checkBlinds));

  const soundBtn = $('setSound');
  soundBtn.addEventListener('click', () => {
    const on = setSoundEnabled(!soundEnabled());
    soundBtn.classList.toggle('on', on);
    soundBtn.setAttribute('aria-checked', String(on));
  });

  const voiceBtn = $('setVoice');
  voiceBtn.addEventListener('click', () => {
    const on = setVoiceEnabled(!voiceEnabled());
    voiceBtn.classList.toggle('on', on);
    voiceBtn.setAttribute('aria-checked', String(on));
  });

  const swapBtn = $('setSwap');
  swapBtn.addEventListener('click', () => {
    swapEnabled = !swapEnabled;
    swapBtn.classList.toggle('on', swapEnabled);
    swapBtn.setAttribute('aria-checked', String(swapEnabled));
  });

  const apply = () => {
    if (!validate() || !checkBlinds()) return false;
    const { name, stack, sb, bb, ante } = read();
    game.profile.name = name;
    Object.assign(game.settings, { startStack: stack, smallBlind: sb, bigBlind: bb, ante, swapEnabled });
    for (const p of game.players) if (p.seat === 0) p.name = name;
    if (game.hand) {
      const hp = game.hand.bySeat.get(0);
      if (hp) hp.name = name;
    }
    game.save();
    return true;
  };

  $('setClose').addEventListener('click', () => {
    if (fromLobby) { showLobby(game); return; }
    o.hidden = true;
    if (game.hand?.complete) game.showResult();
    else game.render();
  });

  if (!fromLobby) {
    $('setLobby').addEventListener('click', () => { game.pause(); showLobby(game); });
  }

  $('setSave').addEventListener('click', () => {
    if (!apply()) return;
    game.render();
    if (fromLobby) { showLobby(game); return; }
    o.hidden = true;
    game.toast('已保存');
  });

  let armed = false;
  const endBtn = $('setEnd');
  endBtn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      endBtn.textContent = '再点一次确认删除（不可恢复）';
      endBtn.style.background = 'rgba(224,87,76,.28)';
      return;
    }
    try { localStorage.removeItem(SAVE_KEY); } catch { /* ignore */ }
    location.reload();
  });

  let restartArmed = false;
  const restartBtn = $('setRestart');
  restartBtn.addEventListener('click', () => {
    if (!validate() || !checkBlinds()) return;
    if (!restartArmed) {
      restartArmed = true;
      restartBtn.textContent = '再点一次确认重开';
      restartBtn.style.color = 'var(--gold)';
      restartBtn.style.borderColor = 'var(--gold-dim)';
      return;
    }
    const { name, stack, sb, bb, ante } = read();
    game.profile.name = name;
    Object.assign(game.settings, { startStack: stack, smallBlind: sb, bigBlind: bb, ante, swapEnabled });
    o.hidden = true;
    $('lobby').hidden = true;
    game.newGame();
    game.toast(`新的一局：${sb}/${bb}${ante > 0 ? ` · 底注 ${ante}` : ''}${swapEnabled ? ' · 换牌模式' : ''}`);
  });

  checkBlinds();
}

// ---------------- 启动 ----------------

const saved = loadSave();
const game = new Game(saved);
syncCardSkin(game.profile);

// 浏览器要求先有一次用户手势才允许出声；捕获阶段保证第一次点击就解锁。
document.addEventListener('pointerdown', () => {
  unlockSound();
  unlockVoice(Number.isInteger(game.mySeat) ? game.mySeat : 0);
}, { capture: true, passive: true });

// 自己座位的底牌：点一张翻一张，点提示一次翻开两张。
$('seats').addEventListener('click', (e) => {
  const seatEl = e.target.closest('.seat');
  const avatar = e.target.closest('.avatar[data-mute]');
  if (avatar && seatEl) {
    const visual = Number(seatEl.dataset.seat);
    const base = game.online ? game.mySeat : 0;
    game.toggleMute((visual + base) % SEATS.length);
    return;
  }
  const hole = e.target.closest('.me-cards .card[data-hole]');
  if (hole) {
    game.flipMine(Number(hole.dataset.hole));
    return;
  }
  const swapHole = e.target.closest('.me-cards .card[data-swaphole]');
  if (swapHole) {
    game.toggleSwapPick(Number(swapHole.dataset.swaphole));
    return;
  }
  if (e.target.closest('.peek-hint')) game.flipAllMine();
});

$('menuBtn').addEventListener('click', () => {
  if (online) showOnlineMenu(online);
  else showSettings(game, { from: 'table' });
});

$('interactBtn').addEventListener('click', () => showInteractPanel(game));

$('raiseRange').addEventListener('input', (e) => game.setRaise(Number(e.target.value)));

$('raisePanel').querySelectorAll('button[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const info = game.raiseInfo;
    const h = game.hand;
    if (!info || !h) return;
    const preset = btn.dataset.preset;
    if (preset === 'min') game.setRaise(info.min);
    else if (preset === 'half') game.setRaise(h.currentBet + h.pot * 0.5);
    else if (preset === 'pot') game.setRaise(h.currentBet + h.pot);
    else game.setRaise(info.max);
  });
});

$('raiseCancel').addEventListener('click', () => {
  game.raising = false;
  $('raisePanel').hidden = true;
});

$('raiseConfirm').addEventListener('click', () => {
  const amount = game.raiseAmount;
  game.raising = false;
  $('raisePanel').hidden = true;
  game.humanAction({ type: 'raise', amount });
});

const bootCode = (() => {
  const m = /[#&]r=([A-Z2-9]{5})/i.exec(location.hash || '');
  return m ? m[1].toUpperCase() : '';
})();

if (bootCode) {
  showJoinRoom(game, bootCode);
} else {
  showLobby(game);
}
