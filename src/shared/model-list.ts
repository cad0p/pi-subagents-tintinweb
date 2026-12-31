/**
 * model-list.ts — the list of models an agent goes on with (`scoped_models` of its file, `enabledModels` of pi's
 * settings) as a person changes it on a page: rows of a model on one provider's accounts, and back into the same words.
 *
 * WHICH MODELS A PATTERN MEANS IS PI'S OWN RESOLVER'S TO SAY (`resolvePatterns` in model-scope.ts), never this file's. It
 * only reads how a pattern is written, and one it can't write back letter for letter stays the text it is.
 */
import { isLevel } from "./model-choice.js";

/** A list as its file has it: one of its own, the person's settings', or none. */
export type ModelList = { kind: "settings" | "none" } | { kind: "own"; patterns: string[] };

/** One row of a list a person changes. */
export type ModelRow =
  /** One model on all accounts of the provider `base`, or on `accounts` one after the other. */
  | { base: string; all: boolean; accounts: string[]; model: string; level?: string }
  /** A pattern that says something else. */
  | { text: string };

/** What a pattern of a provider and a model says: `mistral*`, `deepseek`, `max`. */
type Written = { provider: string; all: boolean; model: string; level?: string };

const GLOB = /[*?[\]{}!()]/;

function written(pattern: string): Written | undefined {
  const colon = pattern.lastIndexOf(":");
  const level = colon === -1 ? "" : pattern.slice(colon + 1);
  const name = isLevel(level) ? pattern.slice(0, colon) : pattern;
  const slash = name.indexOf("/");
  const all = name[slash - 1] === "*";
  const provider = name.slice(0, all ? slash - 1 : slash);
  const model = name.slice(slash + 1);
  if (slash < 1 || provider === "" || model === "" || GLOB.test(provider) || GLOB.test(model) || /[\s,]/.test(name)) return undefined;
  return { provider, all, model, ...(name === pattern ? {} : { level }) };
}

const words = ({ provider, all, model, level }: Written) => `${provider}${all ? "*" : ""}/${model}${level === undefined ? "" : `:${level}`}`;

/**
 * The rows `patterns` are shown as. Accounts of one provider that stand one after the other with the same model and level
 * are one row. `baseOf`: the provider an account belongs to; undefined for a name that is no account's.
 */
export function modelRows(patterns: readonly string[], baseOf: (account: string) => string | undefined): ModelRow[] {
  const rows: ModelRow[] = [];
  for (const pattern of patterns) {
    const one = written(pattern);
    const base = one && baseOf(one.provider);
    // A star after anything but a provider's own name ("open*", "mistral-2*") is not "all accounts of it".
    if (one === undefined || base === undefined || (one.all && base !== one.provider)) {
      rows.push({ text: pattern });
      continue;
    }
    const { all, model, level } = one;
    const last = rows.at(-1);
    if (!all && last !== undefined && "base" in last && !last.all && last.base === base && last.model === model && last.level === level && !last.accounts.includes(one.provider)) {
      last.accounts.push(one.provider);
    } else rows.push({ base, all, accounts: all ? [] : [one.provider], model, ...(level === undefined ? {} : { level }) });
  }
  return rows;
}

/** The patterns `rows` are written as, in their order. */
export const rowPatterns = (rows: readonly ModelRow[]): string[] =>
  rows.flatMap((row) => {
    if ("text" in row) return row.text.trim() === "" ? [] : [row.text.trim()];
    const { base, all, accounts, ...rest } = row;
    return (all ? [base] : accounts).map((provider) => words({ provider, all, ...rest }));
  });

/** The provider an account belongs to by its name alone, where nobody wrote the accounts down: "mistral-2" is mistral's. */
export const baseOfName = (account: string): string => account.replace(/-\d+$/, "");
