/**
 * Client for the Speed Duel matchmaking server (server/duel-server.ts).
 * One connection per duel: join the queue, get matched, pay when told to,
 * stream progress, first finish wins. main.ts owns the flow; this module
 * only speaks the wire protocol.
 */

export interface DuelEvents {
  queued(): void;
  matched(passage: string, seat: number): void;
  /** Your turn to pay the entry (payments are sequenced server-side). */
  pay(): void;
  /** The opponent is paying their entry right now. */
  opponentPaying(): void;
  start(inMs: number): void;
  opponentProgress(chars: number): void;
  result(winnerSeat: number, ms: number, wpm: number): void;
  opponentLeft(): void;
  cancelled(reason: string): void;
  /** Socket-level failure (server down, proxy missing, dropped mid-duel). */
  error(message: string): void;
}

export interface DuelHandle {
  paid(): void;
  progress(chars: number): void;
  finish(ms: number): void;
  close(): void;
}

const DUEL_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/duel`;

export function openDuel(events: DuelEvents): DuelHandle {
  const ws = new WebSocket(DUEL_URL);
  let closedByUs = false;

  const send = (msg: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  ws.addEventListener("open", () => send({ t: "join" }));
  ws.addEventListener("error", () => {
    if (!closedByUs) events.error("Could not reach the duel server — is it running? (pnpm --filter speed-duel dev:server)");
  });
  ws.addEventListener("close", () => {
    if (!closedByUs) events.error("Connection to the duel server was lost.");
  });

  ws.addEventListener("message", (e: MessageEvent) => {
    let msg: {
      t?: string; passage?: string; seat?: number; inMs?: number;
      chars?: number; winnerSeat?: number; ms?: number; wpm?: number; reason?: string;
    };
    try {
      msg = JSON.parse(String(e.data)) as typeof msg;
    } catch {
      return;
    }
    switch (msg.t) {
      case "queued": return events.queued();
      case "matched": return events.matched(msg.passage ?? "", msg.seat ?? 0);
      case "pay": return events.pay();
      case "opponentPaying": return events.opponentPaying();
      case "start": return events.start(msg.inMs ?? 3000);
      case "progress": return events.opponentProgress(msg.chars ?? 0);
      case "result": return events.result(msg.winnerSeat ?? -1, msg.ms ?? 0, msg.wpm ?? 0);
      case "opponentLeft": return events.opponentLeft();
      case "cancelled": return events.cancelled(msg.reason ?? "duel cancelled");
    }
  });

  return {
    paid: () => send({ t: "paid" }),
    progress: (chars) => send({ t: "progress", chars }),
    finish: (ms) => send({ t: "finish", ms }),
    close() {
      closedByUs = true;
      ws.close();
    },
  };
}
