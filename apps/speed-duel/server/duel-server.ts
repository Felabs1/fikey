/**
 * Speed Duel matchmaking + race relay. A small WebSocket service that pairs
 * two players, gates the race on both entry payments, relays live typing
 * progress, and declares the first finisher the winner.
 *
 * This is GAME infrastructure (the receiving side) - it never touches keys,
 * wallets, or channels. Players pay their 0.05 CKB entry through their own
 * Fikey session in the browser, exactly like a solo round.
 *
 * Design notes:
 * - Entry payments are sequenced one player at a time ("pay" is sent to seat
 *   0, then to seat 1 after seat 0 confirms). Two tabs sharing one wallet
 *   would otherwise fire concurrent payments on the same channel, which can
 *   collide at the TLC layer (see docs/RESEARCH.md "Back-to-back payments
 *   collide") - serialization is load-bearing, not a nicety.
 * - "paid" is client-reported and trusted, and the winner is the first
 *   "finish" message to arrive - fine for a demo, but a production deployment
 *   would verify invoice settlement against the receiver node and add basic
 *   progress plausibility checks.
 * - A player who pays and then loses their opponent (disconnect/payment
 *   failure) has burned the entry fee; payouts back to players are a designed
 *   extension of Fikey, not built (docs/INTEGRATION.md section 8).
 *
 * Run: pnpm --filter speed-duel dev:server   (listens on :8791)
 */
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT ?? 8791);
const HOST = process.env.HOST; // set 127.0.0.1 behind a reverse proxy
const PAY_TIMEOUT_MS = 60_000; // per payer; a duel dies if an entry stalls
const COUNTDOWN_MS = 3_000;

// Keep in sync with src/game.ts PASSAGES (duplicated: the server is plain
// node and doesn't share the vite client's module graph).
const PASSAGES = [
  "the quick brown fox jumps over",
  "type fast and keep your cool",
  "ckb settles in a single second",
  "beat the ghost to the finish line",
  "every keystroke is a real payment",
  "no popups just pure typing speed",
  "the channel stays open all session",
  "steady hands win the close races",
  "one cap approved keys never leave",
  "fiber moves money at light speed",
  "read the whole line before you race",
  "small mistakes cost precious time",
  "the vault enforces your spending limit",
  "practice makes the ghost look slow",
];

type Phase = "paying" | "racing" | "done";

interface Room {
  players: [WebSocket, WebSocket];
  passage: string;
  phase: Phase;
  payingSeat: number;
  payTimer?: ReturnType<typeof setTimeout>;
}

const rooms = new Map<WebSocket, Room>();
let waiting: WebSocket | null = null;

function send(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function other(room: Room, ws: WebSocket): WebSocket {
  return room.players[0] === ws ? room.players[1] : room.players[0];
}

function seatOf(room: Room, ws: WebSocket): number {
  return room.players[0] === ws ? 0 : 1;
}

function endRoom(room: Room): void {
  clearTimeout(room.payTimer);
  room.phase = "done";
  for (const p of room.players) rooms.delete(p);
}

function askToPay(room: Room, seat: number): void {
  room.payingSeat = seat;
  send(room.players[seat], { t: "pay" });
  send(room.players[1 - seat], { t: "opponentPaying" });
  clearTimeout(room.payTimer);
  room.payTimer = setTimeout(() => {
    for (const p of room.players) send(p, { t: "cancelled", reason: "entry payment timed out" });
    endRoom(room);
  }, PAY_TIMEOUT_MS);
}

function matchUp(a: WebSocket, b: WebSocket): void {
  const passage = PASSAGES[Math.floor(Math.random() * PASSAGES.length)];
  const room: Room = { players: [a, b], passage, phase: "paying", payingSeat: 0 };
  rooms.set(a, room);
  rooms.set(b, room);
  send(a, { t: "matched", passage, seat: 0 });
  send(b, { t: "matched", passage, seat: 1 });
  askToPay(room, 0);
}

function onMessage(ws: WebSocket, raw: unknown): void {
  let msg: { t?: string; chars?: number; ms?: number };
  try {
    msg = JSON.parse(String(raw)) as typeof msg;
  } catch {
    return;
  }
  const room = rooms.get(ws);

  switch (msg.t) {
    case "join": {
      if (room || waiting === ws) return; // already queued or racing
      if (waiting && waiting.readyState === WebSocket.OPEN) {
        const peer = waiting;
        waiting = null;
        matchUp(peer, ws);
      } else {
        waiting = ws;
        send(ws, { t: "queued" });
      }
      return;
    }
    case "paid": {
      if (!room || room.phase !== "paying" || seatOf(room, ws) !== room.payingSeat) return;
      if (room.payingSeat === 0) {
        askToPay(room, 1);
      } else {
        clearTimeout(room.payTimer);
        room.phase = "racing";
        for (const p of room.players) send(p, { t: "start", inMs: COUNTDOWN_MS });
      }
      return;
    }
    case "progress": {
      if (!room || room.phase !== "racing" || typeof msg.chars !== "number") return;
      send(other(room, ws), { t: "progress", chars: msg.chars });
      return;
    }
    case "finish": {
      if (!room || room.phase !== "racing" || typeof msg.ms !== "number") return;
      // First finish message wins (server-order authoritative).
      const ms = Math.max(1, Math.round(msg.ms));
      const wpm = Math.round((room.passage.length / 5) / (ms / 1000 / 60));
      const winnerSeat = seatOf(room, ws);
      for (const p of room.players) send(p, { t: "result", winnerSeat, ms, wpm });
      endRoom(room);
      return;
    }
  }
}

function onClose(ws: WebSocket): void {
  if (waiting === ws) waiting = null;
  const room = rooms.get(ws);
  if (!room || room.phase === "done") return;
  send(other(room, ws), { t: "opponentLeft" });
  endRoom(room);
}

const wss = new WebSocketServer({ port: PORT, host: HOST });

wss.on("connection", (ws) => {
  ws.on("message", (raw) => onMessage(ws, raw));
  ws.on("close", () => onClose(ws));
  ws.on("error", () => ws.close());
});

// Reap dead connections so a vanished opponent forfeits promptly.
const alive = new WeakMap<WebSocket, boolean>();
wss.on("connection", (ws) => {
  alive.set(ws, true);
  ws.on("pong", () => alive.set(ws, true));
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (alive.get(ws) === false) {
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
}, 15_000);

console.log(`speed-duel matchmaking server listening on ws://127.0.0.1:${PORT}`);
