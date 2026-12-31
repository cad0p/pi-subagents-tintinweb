// The worker's half of cost.ts: it reads every agent's ledger once, then again each time a commit changes one.
import { BACKGROUND_CONTEXT, type FacetHost, type PiRoamPrincipal, reportWarning, type StoreSelf } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId } from "@earendil-works/pi-roam/v1/harness";
import { admitBySessionAccess, UsageDoc } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { type AgentCosts, AgentCostsHere, AgentsCost, type Cost } from "./contract.ts";
import { costOf, costsBelow, none } from "./cost.ts";
import { readRows, RowsDoc } from "./engine.js";

/** Several agents answer at once: their commits make one count. */
const TOGETHER_MS = 250;
/** After a count that failed: a chat in which nothing happens has no commit to bring the next one. */
const AGAIN_MS = 30_000;

/** Serves the page the sum below one conversation. */
export function serveCosts(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(AgentCostsHere, (_params, self) => {
    const now = self.writable<AgentCosts>({ counted: false, below: [] });
    return {
      counted: self.derive([now], ([{ counted }]) => counted),
      below: self.derive([now], ([{ below }]) => [...below]),
      tell: async (next) => {
        if (JSON.stringify(next) !== JSON.stringify(now.value)) now.set(next);
        return null;
      },
    };
  });
  host.serve(
    AgentsCost,
    ({ conversation }, _principal, _admitted, self) => {
      const { counted, below } = self.get(AgentCostsHere, {});
      return {
        counted: () => self.derive([counted], ([value]) => value),
        cost: () => self.derive([below], ([value]) => value.find((one) => one.conversation === conversation)?.cost ?? none()),
      };
    },
    { admit: admitBySessionAccess(AgentsCost) },
  );
}

/** Keeps the sums at what the ledgers say, from `self`'s start to its end. */
export function followCosts(self: StoreSelf<PiRoamPrincipal>): void {
  const { tell } = self.get(AgentCostsHere, {});
  const harness = self.registry(SessionHarness);
  type Durable = NonNullable<typeof harness.value>["durable"];
  let durable: Durable | undefined;
  let observation: { detach(): void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let counting = false;
  let again = false;
  let failed = false;
  /** What each agent cost by itself, and those whose ledger changed since it was read. */
  const costs = new Map<string, Cost>();
  const changed = new Set<string>();
  /** The agents of the last rows read. */
  let agents: ReadonlySet<string> = new Set();

  const count = async (): Promise<void> => {
    again = true;
    if (counting) return;
    counting = true;
    try {
      while (again && durable !== undefined) {
        again = false;
        const from: Durable = durable;
        const rows = await readRows(from as never, BACKGROUND_CONTEXT);
        agents = new Set(Object.keys(rows));
        for (const id of agents) {
          // Taken off the list before the read: a change during it is read again.
          if (!changed.delete(id) && costs.has(id)) continue;
          const cost = costOf(await from.snapshot(UsageDoc, conversationId(id as ConversationKey), BACKGROUND_CONTEXT));
          if (from !== durable) break;
          costs.set(id, cost);
        }
        if (from === durable) await tell({ counted: true, below: costsBelow(rows, costs) }, BACKGROUND_CONTEXT);
      }
    } finally {
      counting = false;
    }
  };
  const soon = (ms = TOGETHER_MS) => {
    timer ??= setTimeout(() => {
      timer = undefined;
      count().catch((error: unknown) => {
        // The next count reads them all again.
        costs.clear();
        // A chat that closes ends the read.
        if (durable === undefined) return;
        soon(AGAIN_MS);
        // The log has it once.
        if (failed) return;
        failed = true;
        reportWarning("pc.subagents: what the agents cost could not be read — " + (error instanceof Error ? error.message : String(error)), BACKGROUND_CONTEXT);
      });
    }, ms);
  };
  const attach = () => {
    const now = harness.value?.durable;
    if (now === durable) return;
    observation?.detach();
    observation = undefined;
    durable = now;
    costs.clear();
    changed.clear();
    if (now === undefined) return;
    // Before the first read, so no change falls between the two.
    observation = now.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type !== "document" || change.kind !== "change") continue;
          if (change.record.kind === RowsDoc.definition.kind) soon();
          if (change.record.kind !== UsageDoc.definition.kind || change.conversationId === undefined) continue;
          const id = String(change.conversationId);
          // The chat itself, or one whose row comes with a later commit, which brings the count.
          if (!agents.has(id)) continue;
          changed.add(id);
          soon();
        }
      },
      end: () => {},
    });
    soon();
  };
  attach();
  self.on(harness, attach);
  self.open(
    async () => undefined,
    () => {
      observation?.detach();
      durable = undefined;
      clearTimeout(timer);
    },
  );
}
