/**
 * Speed Duel - the typing race. Pure game logic + arena DOM; every round is
 * bought with a real Fiber payment before it starts (see main.ts).
 *
 * Two ways to race over the same arena:
 * - play(passage): solo, against a "ghost" advancing at TARGET_WPM.
 * - playLive(passage, onProgress) + setOpponentProgress(): multiplayer, the
 *   second bar is a real opponent relayed by the matchmaking server
 *   (server/duel-server.ts); main.ts owns the socket, the arena stays dumb.
 */

// A real but beatable pace. The solo ghost types the passage at exactly this speed.
const TARGET_WPM = 40;

// Short, lowercase, no punctuation - keeps prefix-matching trivial and the
// per-character highlight jitter-free (paired with a monospace font in CSS).
// Keep in sync with server/duel-server.ts PASSAGES.
const PASSAGES: string[] = [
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

let lastPassage = "";

/** Pick a passage, avoiding an immediate repeat of the previous one. */
export function pickPassage(): string {
  if (PASSAGES.length === 1) return PASSAGES[0];
  let next = lastPassage;
  while (next === lastPassage) {
    next = PASSAGES[Math.floor(Math.random() * PASSAGES.length)];
  }
  lastPassage = next;
  return next;
}

export type RoundResult =
  | { kind: "win"; wpm: number; margin: number; ms: number } // margin = wpm - TARGET_WPM
  | { kind: "loss"; wpm: number }; // the ghost reached the end first

export interface LiveRun {
  /** Resolves when the local player completes the passage. Never resolves after stop(). */
  done: Promise<{ ms: number; wpm: number }>;
  /** Abort the run (opponent already won, duel cancelled, ...). */
  stop(): void;
}

export interface Arena {
  element: HTMLElement;
  /** Run one (already paid-for) solo round against the ghost over `passage`. */
  play(passage: string): Promise<RoundResult>;
  setIdle(text: string): void;
  /** Matchmaking/payment phase status (idle visuals, custom copy). */
  setStatus(text: string, sub?: string): void;
  /** Show the passage and count down before a live race arms. */
  countdown(seconds: number, passage: string): Promise<void>;
  /** Arm a live (multiplayer) run; opponent bar is driven externally. */
  playLive(passage: string, onProgress: (chars: number) => void): LiveRun;
  /** 0..1 fill for the second bar (the live opponent). */
  setOpponentProgress(fraction: number): void;
  /** Terminal state for a live duel (win/loss visuals + copy). */
  showOutcome(win: boolean, headline: string, sub: string): void;
}

export function createArena(): Arena {
  const arena = document.createElement("div");
  arena.className = "sd-arena sd-arena--idle";

  // The passage, rendered per-character so we can color typed-correct vs pending.
  const passageEl = document.createElement("div");
  passageEl.className = "sd-passage";
  passageEl.textContent = "Pay 0.05 CKB to start a duel";

  // A real text input drives keystroke capture (free IME/mobile handling).
  const input = document.createElement("input");
  input.className = "sd-input";
  input.type = "text";
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "type the passage");

  // Two racing fill bars: the player and the ghost/opponent.
  const race = document.createElement("div");
  race.className = "sd-race";
  const ghostTrack = document.createElement("div");
  ghostTrack.className = "sd-track";
  const ghostFill = document.createElement("div");
  ghostFill.className = "sd-fill sd-fill-ghost";
  ghostTrack.append(ghostFill);
  const playerTrack = document.createElement("div");
  playerTrack.className = "sd-track";
  const playerFill = document.createElement("div");
  playerFill.className = "sd-fill sd-fill-player";
  playerTrack.append(playerFill);
  race.append(ghostTrack, playerTrack);

  const timer = document.createElement("div");
  timer.className = "sd-timer";

  const sub = document.createElement("div");
  sub.className = "sd-sub";

  arena.append(passageEl, input, race, timer, sub);

  const setState = (state: string) => {
    arena.className = `sd-arena sd-arena--${state}`;
  };

  const renderPassage = (passage: string, correctLen: number) => {
    passageEl.replaceChildren();
    const hit = document.createElement("span");
    hit.className = "sd-hit";
    hit.textContent = passage.slice(0, correctLen);
    const pending = document.createElement("span");
    pending.className = "sd-pending";
    pending.textContent = passage.slice(correctLen);
    passageEl.append(hit, pending);
  };

  /**
   * The shared typing engine: strict prefix-match, snap back + red flash on a
   * typo, per-char highlight, player fill. Calls back on each correct-length
   * change and on full completion. Returns a cleanup function.
   */
  const startTyping = (
    passage: string,
    onProgress: (chars: number) => void,
    onComplete: (ms: number) => void,
  ): (() => void) => {
    const startedAt = performance.now();
    let done = false;

    const stop = () => {
      if (done) return;
      done = true;
      input.removeEventListener("input", onInput);
      input.removeEventListener("blur", onBlur);
      input.disabled = true;
      input.blur();
    };

    const onBlur = () => {
      // Keep focus while the round is live so keystrokes never escape.
      if (!done) input.focus();
    };

    const onInput = () => {
      const value = input.value;
      if (passage.startsWith(value)) {
        // On track: advance the correct-length and the player fill.
        renderPassage(passage, value.length);
        playerFill.style.width = `${(value.length / passage.length) * 100}%`;
        onProgress(value.length);
        if (value === passage) {
          const ms = performance.now() - startedAt;
          stop();
          onComplete(ms);
        }
      } else {
        // Typo: snap back to the last correct prefix, flash red briefly.
        let correct = 0;
        while (correct < value.length && value[correct] === passage[correct]) correct++;
        input.value = passage.slice(0, correct);
        renderPassage(passage, correct);
        playerFill.style.width = `${(correct / passage.length) * 100}%`;
        arena.classList.add("sd-arena--error");
        setTimeout(() => arena.classList.remove("sd-arena--error"), 150);
      }
    };

    setState("armed");
    renderPassage(passage, 0);
    playerFill.style.width = "0%";
    input.value = "";
    input.disabled = false;
    input.addEventListener("input", onInput);
    input.addEventListener("blur", onBlur);
    input.focus();
    return stop;
  };

  const wpmOf = (passage: string, ms: number) =>
    Math.round((passage.length / 5) / (ms / 1000 / 60));

  const resetBars = () => {
    ghostFill.style.width = "0%";
    playerFill.style.width = "0%";
  };

  return {
    element: arena,

    setIdle(text) {
      setState("idle");
      passageEl.textContent = text;
      input.value = "";
      input.disabled = true;
      resetBars();
      timer.textContent = "";
      sub.textContent = "";
    },

    setStatus(text, subText = "") {
      setState("idle");
      passageEl.textContent = text;
      input.disabled = true;
      timer.textContent = "";
      sub.textContent = subText;
    },

    play(passage: string) {
      return new Promise<RoundResult>((resolve) => {
        // The ghost types `passage.length/5` words at TARGET_WPM.
        const ghostTotalMs = ((passage.length / 5) / TARGET_WPM) * 60_000;
        const startedAt = performance.now();
        let raf = 0;
        let stopTyping: (() => void) | undefined;

        const tick = () => {
          const elapsed = performance.now() - startedAt;
          const ghostProgress = Math.min(1, elapsed / ghostTotalMs);
          ghostFill.style.width = `${ghostProgress * 100}%`;
          const remaining = Math.max(0, ghostTotalMs - elapsed);
          timer.textContent = `Ghost: ${(remaining / 1000).toFixed(1)}s left`;
          if (ghostProgress >= 1) {
            // Ghost finished the passage before the player did.
            stopTyping?.();
            const wpm = wpmOf(passage.slice(0, input.value.length) || "x", elapsed);
            setState("loss");
            sub.textContent = "The ghost got there first — round still counted.";
            resolve({ kind: "loss", wpm });
            return;
          }
          raf = requestAnimationFrame(tick);
        };

        resetBars();
        stopTyping = startTyping(
          passage,
          () => {},
          (ms) => {
            cancelAnimationFrame(raf);
            const wpm = wpmOf(passage, ms);
            const margin = wpm - TARGET_WPM;
            setState("win");
            sub.textContent =
              margin > 0
                ? `You beat the ghost by ${margin} WPM.`
                : "Photo finish — you edged the ghost.";
            resolve({ kind: "win", wpm, margin, ms });
          },
        );
        raf = requestAnimationFrame(tick);
      });
    },

    countdown(seconds: number, passage: string) {
      return new Promise<void>((resolve) => {
        setState("armed");
        renderPassage(passage, 0);
        resetBars();
        input.value = "";
        input.disabled = true;
        sub.textContent = "Read the line — the race starts for both of you at zero.";
        let left = seconds;
        timer.textContent = `Starting in ${left}...`;
        const iv = setInterval(() => {
          left -= 1;
          if (left <= 0) {
            clearInterval(iv);
            timer.textContent = "GO!";
            sub.textContent = "";
            resolve();
          } else {
            timer.textContent = `Starting in ${left}...`;
          }
        }, 1000);
      });
    },

    playLive(passage: string, onProgress: (chars: number) => void): LiveRun {
      let stopTyping: (() => void) | undefined;
      let elapsedIv: ReturnType<typeof setInterval> | undefined;
      const startedAt = performance.now();

      const done = new Promise<{ ms: number; wpm: number }>((resolve) => {
        stopTyping = startTyping(passage, onProgress, (ms) => {
          clearInterval(elapsedIv);
          resolve({ ms, wpm: wpmOf(passage, ms) });
        });
      });
      elapsedIv = setInterval(() => {
        timer.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
      }, 100);

      return {
        done,
        stop() {
          clearInterval(elapsedIv);
          stopTyping?.();
        },
      };
    },

    setOpponentProgress(fraction: number) {
      ghostFill.style.width = `${Math.min(1, Math.max(0, fraction)) * 100}%`;
    },

    showOutcome(win: boolean, headline: string, subText: string) {
      setState(win ? "win" : "loss");
      passageEl.textContent = headline;
      input.disabled = true;
      timer.textContent = "";
      sub.textContent = subText;
    },
  };
}
