// What a conversation's agents cost, at every depth: the figure under its message box counts them in, as the CLI's footer
// does. Read from the ledger Pi Roam keeps of each conversation, never written into the chat's own: whoever sums a
// session's ledgers would count that money twice, and a chat from before this would stay wrong.
import type { Cost } from "./contract.ts";

/** A conversation's ledger (pi-durable's `UsageState`), as far as its cost is read. */
type Ledger = { readonly models: Readonly<Record<string, { readonly cost: Cost }>>; readonly tools: Readonly<Record<string, { readonly cost: Cost }>> };

export const none = (): Cost => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function add(to: Cost, { input, output, cacheRead, cacheWrite, total }: Cost): void {
  to.input += input;
  to.output += output;
  to.cacheRead += cacheRead;
  to.cacheWrite += cacheWrite;
  to.total += total;
}

/** What one conversation cost by itself; one without a ledger yet cost nothing. */
export function costOf(ledger: Ledger | undefined): Cost {
  const sum = none();
  if (ledger !== undefined) for (const bucket of [ledger.models, ledger.tools]) for (const { cost } of Object.values(bucket)) add(sum, cost);
  return sum;
}

/** For every conversation that started agents, what all of those below it cost: each agent once for each one above it. */
export function costsBelow(rows: Readonly<Record<string, { readonly parent: string }>>, costs: ReadonlyMap<string, Cost>): { conversation: string; cost: Cost }[] {
  const below = new Map<string, Cost>();
  for (const id of Object.keys(rows)) {
    const own = costs.get(id);
    if (own === undefined) continue;
    const seen = new Set([id]);
    for (let above = rows[id]?.parent; above !== undefined && !seen.has(above); above = rows[above]?.parent) {
      seen.add(above);
      const sum = below.get(above) ?? none();
      add(sum, own);
      below.set(above, sum);
    }
  }
  return [...below].map(([conversation, cost]) => ({ conversation, cost }));
}
