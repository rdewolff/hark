import type { Turn } from "./state.ts";

/** Gap after which deltas of the same speaker start a new turn. */
export const TURN_GAP_MS = 1_500;

/**
 * Builds conversation turns from transcript deltas. Consecutive deltas of one role with gaps under
 * 1.5 s form a turn; a change of speaker or a longer pause closes it.
 */
export class TurnBuilder {
  private current:
    | { role: Turn["role"]; text: string; lastAt: number; startedAt: number }
    | undefined;

  private readonly onTurn: (turn: Turn) => void;
  private readonly onStart: ((role: Turn["role"], at: number) => void) | undefined;

  constructor(onTurn: (turn: Turn) => void, onStart?: (role: Turn["role"], at: number) => void) {
    this.onTurn = onTurn;
    this.onStart = onStart;
  }

  push(role: Turn["role"], delta: string, at: number): void {
    if (this.current && (this.current.role !== role || at - this.current.lastAt > TURN_GAP_MS))
      this.flush();
    if (!this.current) {
      this.current = { role, text: "", lastAt: at, startedAt: at };
      this.onStart?.(role, at);
    }
    this.current.text += delta;
    this.current.lastAt = at;
  }

  flush(): void {
    const current = this.current;
    this.current = undefined;
    const text = current?.text.replace(/\s+/g, " ").trim();
    if (current && text)
      this.onTurn({ role: current.role, text, at: new Date(current.startedAt).toISOString() });
  }
}
