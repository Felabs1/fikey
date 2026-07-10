/**
 * Quick Draw - the reaction game. Pure game logic + arena DOM; every round
 * is bought with a real Fiber payment before it arms (see main.ts).
 */

export type RoundResult = { kind: "scored"; ms: number } | { kind: "tooSoon" };

export interface Arena {
  element: HTMLElement;
  /** Run one (already paid-for) round: arm after a random delay, measure the click. */
  play(): Promise<RoundResult>;
  setIdle(text: string): void;
}

export function createArena(): Arena {
  const arena = document.createElement("div");
  arena.className = "qd-arena qd-arena--idle";
  const label = document.createElement("div");
  label.className = "qd-label";
  label.textContent = "Pay 0.1 CKB to arm a round";
  const sub = document.createElement("div");
  sub.className = "qd-sub";
  arena.append(label, sub);

  const setState = (state: string, text: string, subText = "") => {
    arena.className = `qd-arena qd-arena--${state}`;
    label.textContent = text;
    sub.textContent = subText;
  };

  return {
    element: arena,
    setIdle(text) {
      setState("idle", text);
    },
    play() {
      return new Promise<RoundResult>((resolve) => {
        let goAt = 0;
        let timer: ReturnType<typeof setTimeout>;

        const finish = (result: RoundResult) => {
          arena.removeEventListener("click", onClick);
          clearTimeout(timer);
          if (result.kind === "scored") {
            setState("result", `${result.ms} ms`, result.ms < 250 ? "Lightning." : "Not bad. Again?");
          } else {
            setState("toosoon", "Too soon!", "The round still counted. Steady...");
          }
          resolve(result);
        };

        const onClick = () => {
          if (goAt === 0) {
            finish({ kind: "tooSoon" });
          } else {
            finish({ kind: "scored", ms: Math.round(performance.now() - goAt) });
          }
        };

        setState("armed", "Wait for it...", "Click the instant this turns green");
        arena.addEventListener("click", onClick);
        timer = setTimeout(() => {
          goAt = performance.now();
          setState("go", "CLICK!");
        }, 1200 + Math.random() * 1800);
      });
    },
  };
}
