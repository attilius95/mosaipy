// Which pairing this tablet holds, and what an answer from the server means for it.
//
// The server gives every pairing an id and a tag of the account (heartbeat: pairing, owner),
// and when the account removes the screen it names the pairing that ended (unpaired). The
// tablet wipes itself only when the pairing it holds is the one that ended. A server that
// just says "not paired" without naming it does not know this tablet any more (its database
// was brought back from a backup, or lost): nothing is deleted, the tablet asks to be paired
// again, and when the same account does it carries on with everything it had.
//
// No imports here: the rule is tested on its own (test/tablet/pairing.test.mjs).

export type Held = { id: string; owner: string } | null;
export type Answer = { paired: boolean; pairing?: unknown; owner?: unknown; unpaired?: unknown };
/**
 * wipe: the tablet left its account, or another account took it: everything goes.
 * orphan: the server does not know this pairing: keep everything, show the pairing code.
 * hold: remember the pairing the server names (the first one seen, or the same account's new one).
 * none: nothing to do.
 */
export type Step = "wipe" | "orphan" | "hold" | "none";

const isId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{32}$/.test(x);

export function decide(held: Held, locallyPaired: boolean, b: Answer): Step {
  if (!b.paired) {
    if (!locallyPaired) return "none";
    // No pairing held: a server older than the ids (or the update came after the pairing and
    // no heartbeat since). As before the ids: "not paired" means wipe.
    if (!held) return "wipe";
    return b.unpaired === held.id ? "wipe" : "orphan";
  }
  // A server without ids says nothing about the pairing.
  if (!isId(b.pairing) || !isId(b.owner)) return "none";
  if (!held) return "hold";
  if (held.id === b.pairing) return "none";
  // Another pairing than the one held (the screen was removed and paired again while it was
  // off, or paired again after the server lost it): the same account keeps what is here,
  // another one must not get it.
  return held.owner === b.owner ? "hold" : "wipe";
}
