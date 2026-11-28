// P2P 传输层：把 Trystero 的房间包装成一副"广播 + 点对点"的简单接口。
//
// Trystero 用公共 BitTorrent tracker 做信令，连上之后牌局数据走 WebRTC
// 直连，不经过任何服务器。房间码就是邀请凭证。

import { joinRoom, selfId } from '../vendor/trystero/torrent.js?v=20261128f';

export const APP_ID = 'texas-holdem-dorm-v1';

// tracker.webtorrent.dev 在当前网络可直连；多写两个做兜底，连不上会自动重试。
export const RELAY_URLS = [
  'wss://tracker.webtorrent.dev',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.files.fm:7073/announce',
];

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$/;

export function makeRoomCode() {
  const n = CODE_CHARS.length;
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_CHARS[b % n]).join('');
}

export function randomToken(n = 16) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function inviteLink(code) {
  return `${location.origin}${location.pathname}#r=${code}`;
}

/**
 * 打开一个房间。
 * handlers: { onJoin(peerId), onLeave(peerId), onMessage(data, peerId) }
 */
export function openRoom({ code, onJoin, onLeave, onMessage }) {
  const room = joinRoom({ appId: APP_ID, relayUrls: RELAY_URLS }, code);
  const [sendRaw, receive] = room.makeAction('m');

  receive((data, peerId) => {
    if (!data || typeof data !== 'object') return;
    try {
      onMessage(data, peerId);
    } catch (err) {
      console.warn('net message failed', err);
    }
  });
  room.onPeerJoin((id) => onJoin?.(id));
  room.onPeerLeave((id) => onLeave?.(id));

  return {
    code,
    selfId,
    peers: () => Object.keys(room.getPeers()),
    send: (msg, targets) => {
      // 发送失败（对端刚掉线）不应该打断牌局
      try {
        return sendRaw(msg, targets);
      } catch {
        return undefined;
      }
    },
    leave: () => room.leave(),
  };
}