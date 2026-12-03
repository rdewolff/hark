import type {
  GatewayCallState,
  HubEvent as WireHubEvent,
  ThreadCard as WireThreadCard,
} from "@hark/core/wire";

import type { CallState } from "./call.ts";
import type { ThreadCard } from "./state.ts";

/** Events pushed to clients over `GET /v1/events`, as defined in `@hark/core/wire`. */
export type HubEvent = WireHubEvent;

// The gateway's own types must match the wire exactly.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const wireMatches: {
  cards: Same<ThreadCard, WireThreadCard>;
  call: Same<CallState, GatewayCallState>;
} = { cards: true, call: true };
void wireMatches;

export class Hub {
  private readonly listeners = new Set<(event: HubEvent) => void>();

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: HubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // a broken client stream must not stop the others
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
