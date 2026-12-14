import type { EventId, OrganizationEvent } from "../domain/organization-event.js";

/** Hands out the organization's recorded events to the program that distributes them. */
export interface EventLog {
  /**
   * Marks the oldest undispatched event as dispatched and returns it, or undefined when none is
   * left. Atomic across processes: an event is handed out at most once.
   */
  takeNextUndispatched(at: Date): Promise<OrganizationEvent | undefined>;
}

/** Issues identifiers for new events. */
export interface EventIdIssuer {
  issue(): EventId;
}
