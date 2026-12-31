// The name last seen at each message box, in this browser: the button stands there from the first paint, before the chat
// could be asked. `null`: this person had none there.
const KEY = "pc.subagents.last-names";
/** What stands where nothing was kept, so it isn't kept either. */
export const USUAL = "default";
const MOST = 200;

type Kept = readonly (readonly [at: string, name: string | null])[];

function read(): Kept {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return kept.filter((each) => Array.isArray(each) && typeof each[0] === "string" && (each[1] === null || typeof each[1] === "string"));
  } catch {
    return [];
  }
}

export const lastName = (at: string): string | null | undefined => read().find(([key]) => key === at)?.[1];

export function keepName(at: string, name: string | null): void {
  const kept = read();
  const before = kept.find(([key]) => key === at)?.[1];
  if (before === (name === USUAL ? undefined : name)) return;
  const others = kept.filter(([key]) => key !== at);
  try {
    localStorage.setItem(KEY, JSON.stringify(name === USUAL ? others : [...others, [at, name]].slice(-MOST)));
  } catch {
    // A browser that keeps nothing: the usual name stands there first.
  }
}
