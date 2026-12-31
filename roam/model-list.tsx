// A list of models one goes on with, as rows a person changes: a profile's own (scoped_models), and any other list written in
// the same words. What a pattern matches is the server's to say, by the CLI's own resolver; a pattern this can't show as a
// model on accounts stays the text it is.
import { Button } from "@earendil-works/elanor-react";
import { type ModelChoice, THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ActionRow, AddIcon, CheckRow, InputRow, type Owned, PickRow, RowHeading, RowList, RowNote, useAction, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { Models, ModelsMean } from "./contract.ts";
import { type ModelRow, modelRows, rowPatterns } from "./page-rules.js";
import { OrderedRows } from "./ordered-rows.tsx";
import styles from "./profile-editor.module.css";
import { type Place, Setting } from "./settings-tabs.tsx";
import { LIST } from "./words.ts";

type Context = Parameters<Parameters<ReturnType<typeof useAction>["run"]>[0]>[0];
type Means = ModelsMean["means"][number];
type Accounts = ModelsMean["accounts"];
type OnAccounts = Exclude<ModelRow, { text: string }>;

/** A list while it is changed: `rows` once a row was touched, also one that isn't finished yet. */
export type ListValue = Models & { readonly rows?: readonly ModelRow[] };

const NEW: OnAccounts = { base: "", all: true, accounts: [], model: "" };
const unfinished = (row: ModelRow) => ("text" in row ? row.text.trim() === "" : row.model === "" || (!row.all && row.accounts.length === 0));

/** Why `list` can't be saved yet. */
export const listProblem = ({ kind, rows, patterns = [] }: ListValue): string | undefined =>
  kind !== "own" ? undefined : rows?.some(unfinished) ? LIST.unfinished : patterns.length === 0 ? LIST.empty : undefined;

/** The accounts there are, the person's own list, and what each pattern asked about so far matches. */
type Known = { readonly accounts: Accounts; readonly settings: readonly string[]; readonly means: ReadonlyMap<string, Means> };

const ASK_MS = 150;

function useMeans(owned: Owned, ask: (patterns: string[], context: Context) => Promise<ModelsMean>, patterns: readonly string[]): { readonly known?: Known; readonly error?: string } {
  const { overlap, error } = useAction(owned);
  const [known, setKnown] = useState<Known>();
  const key = patterns.join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the patterns change, not the function.
  useEffect(() => {
    let here = true;
    const timer = setTimeout(async () => {
      const answer = await overlap((ctx) => ask([...patterns], ctx));
      if (!here || answer.kind !== "done") return;
      const { accounts, settings, means } = answer.value;
      setKnown((last) => ({ accounts, settings, means: new Map([...(last?.means ?? []), ...patterns.map((pattern, at) => [pattern, means[at]!] as const)]) }));
    }, ASK_MS);
    return () => {
      here = false;
      clearTimeout(timer);
    };
  }, [key, overlap]);
  return { ...(known === undefined ? {} : { known }), ...(error === undefined ? {} : { error }) };
}

type ListProps = {
  readonly value: ListValue;
  readonly onChange: (value: ListValue) => void;
  /** Every provider's models, as the model picker lists them. */
  readonly rows: readonly ProviderRows[];
  readonly owned: Owned;
  readonly ask: (patterns: string[], context: Context) => Promise<ModelsMean>;
  readonly title: string;
  readonly note: ReactNode;
  /** The list is a setting of its own in a tab of `SettingsTabs`: always a list, with Reset in place of the choice between lists. */
  readonly setting?: { readonly set: Readonly<Record<Place, boolean>>; readonly onReset: (place: Place) => void; readonly pending?: boolean };
};

export function ModelListPart({ value, onChange, rows: offered, owned, ask, title, note, setting }: ListProps) {
  const { kind, patterns = [] } = value;
  const { known, error } = useMeans(owned, ask, patterns);
  const [open, setOpen] = useState<number>();
  const labels = useMemo(() => new Map(offered.map(({ provider, name }) => [provider as string, name])), [offered]);
  const accounts = known?.accounts ?? [];
  const baseOf = (name: string) => accounts.find((each) => each.name === name)?.base ?? (accounts.some(({ base }) => base === name) ? name : undefined);
  const rows = value.rows ?? modelRows(patterns, baseOf);
  const put = (next: readonly ModelRow[]) => onChange({ kind, rows: next, patterns: rowPatterns(next) });
  const move = (from: number, to: number) => {
    const next = [...rows];
    next.splice(to, 0, ...next.splice(from, 1));
    put(next);
    // The open one stays open, wherever it is now.
    setOpen(open === undefined ? undefined : open === from ? to : open + Number(open >= to && open < from) - Number(open <= to && open > from));
  };
  const settings = known === undefined ? undefined : known.settings.length === 0 ? LIST.everyModel : known.settings.join(", ");
  // Not before the accounts are known: until then no row says which it is.
  const list = (data: Readonly<Record<string, string>>) =>
    kind !== "own" || known === undefined ? null : (
      <>
        <OrderedRows
          onMove={move}
          rows={rows.map((row, at) => {
            const shown = shownAs(row, { accounts, labels, offered, means: known.means });
            const lines = (place: number) => [
              <ValueRow
                data={{ "data-model-row": String(at), "data-open": open === at ? "" : undefined, ...data }}
                description={shown.line}
                key="row"
                label={`${place + 1}. ${shown.title}`}
                onChoose={() => setOpen(open === at ? undefined : at)}
                value={shown.level}
              />,
              open === at ? (
                <li className={styles.open} data-model-open="" key="open">
                  <RowList>
                    {"text" in row ? (
                      <InputRow label={LIST.pattern} onChange={(text) => put(rows.with(at, { text }))} value={row.text} />
                    ) : (
                      <OnAccountsRows accounts={accounts} labels={labels} means={known.means} offered={offered} onChange={(next) => put(rows.with(at, next))} row={row} />
                    )}
                  </RowList>
                  <div className={styles.buttons}>
                    <Button
                      data-model-remove=""
                      hierarchy="secondary"
                      onClick={() => {
                        put(rows.toSpliced(at, 1));
                        setOpen(undefined);
                      }}
                    >
                      {LIST.remove}
                    </Button>
                  </div>
                </li>
              ) : null,
            ];
            return { name: shown.title, rows: lines };
          })}
          words={LIST.order}
        />
        <ActionRow
          data={{ "data-model-add": "" }}
          Icon={AddIcon}
          label={LIST.add}
          onChoose={() => {
            put([...rows, NEW]);
            setOpen(rows.length);
          }}
        />
      </>
    );
  return (
    <section className={styles.part} data-model-list={kind}>
      <RowHeading>{title}</RowHeading>
      <RowNote>{note}</RowNote>
      <RowList>
        {setting !== undefined ? null : <PickRow
          data={{ "data-model-list-kind": kind }}
          label={LIST.which}
          onPick={(next) => {
            setOpen(undefined);
            onChange({ ...value, kind: next });
          }}
          options={[
            { value: "own", label: LIST.kinds.own },
            { value: "settings", label: LIST.kinds.settings, ...(settings === undefined ? {} : { description: settings }) },
            { value: "none", label: LIST.kinds.none, ...{ description: LIST.noneMeans } },
          ]}
          value={kind}
        />}
        {setting === undefined ? list({}) : <Setting {...setting}>{({ data }) => list(data)}</Setting>}
      </RowList>
      {error === undefined ? null : <RowNote>{error}</RowNote>}
    </section>
  );
}

type Here = {
  readonly accounts: Accounts;
  /** What a person reads for a provider, by Pi Roam's id of it. */
  readonly labels: ReadonlyMap<string, string>;
  readonly offered: readonly ProviderRows[];
  readonly means: ReadonlyMap<string, Means>;
};

const labelOf = (name: string, { accounts, labels }: Here) => labels.get(accounts.find((each) => each.name === name)?.provider ?? "") ?? name;
const titleOf = (model: string, { offered }: Here) => offered.flatMap(({ models }) => models).find((each) => each.model === model)?.name ?? model;

/** The accounts and models a pattern matches now, each account once. */
const matched = (means: Means | undefined, here: Here) => [...new Set(means?.models.map(({ provider }) => here.labels.get(provider) ?? provider))].join(", ");

function shownAs(row: ModelRow, here: Here): { title: string; line: string | undefined; level: string } {
  if ("text" in row) {
    const means = here.means.get(row.text.trim());
    const models = [...new Set(means?.models.map(({ model }) => titleOf(model, here)))];
    return { title: row.text || LIST.pattern, line: means?.warning ?? (models.length === 0 ? undefined : LIST.matches(models.join(", "), matched(means, here))), level: "" };
  }
  if (row.model === "") return { title: LIST.choose, line: undefined, level: "" };
  const warning = rowPatterns([row]).map((pattern) => here.means.get(pattern)?.warning).find((each) => each !== undefined);
  const now = new Set(rowPatterns([row]).flatMap((pattern) => here.means.get(pattern)?.models ?? []).map(({ provider }) => provider)).size;
  const where = row.all ? (now === 0 ? LIST.all(labelOf(row.base, here)) : LIST.allNow(labelOf(row.base, here), now)) : row.accounts.length === 0 ? LIST.noAccount : row.accounts.map((name) => labelOf(name, here)).join(", ");
  return { title: titleOf(row.model, here), line: warning === undefined ? where : `${where}. ${warning}`, level: row.level ?? LIST.ownLevel };
}

type RowsProps = Here & { readonly row: OnAccounts; readonly onChange: (row: OnAccounts) => void };

/** One model, its effort, and the accounts it may use. */
function OnAccountsRows({ row, onChange, ...here }: RowsProps) {
  const { accounts, offered, means } = here;
  const { base, all, model, level } = row;
  const modelsOf = (provider: string) => offered.find((each) => each.provider === provider)?.models ?? [];
  const has = (provider: string) => modelsOf(provider).some((each) => each.model === model);
  const mine = accounts.filter((each) => each.base === base);
  // One row of models for each provider, whatever number of accounts it has.
  const providers = useMemo(() => {
    const firsts = new Map<string, ProviderRows>();
    for (const { base, provider } of accounts) {
      const row = offered.find((each) => each.provider === provider);
      if (row === undefined) continue;
      const first = firsts.get(base);
      firsts.set(base, first === undefined ? row : { ...first, models: [...first.models, ...row.models.filter(({ model }) => !first.models.some((each) => each.model === model))] });
    }
    return [...firsts.values()];
  }, [accounts, offered]);
  const at = mine.find(({ provider }) => providers.some((each) => each.provider === provider));
  const pick = ({ provider, model }: ModelChoice) => {
    const account = accounts.find((each) => each.provider === provider);
    if (account === undefined) return;
    const same = account.base === base;
    onChange({ ...row, base: account.base, model, ...(all || same ? {} : { accounts: [account.name] }) });
  };
  const chosen = model === "" || at === undefined ? null : ({ provider: at.provider, model, thinking: level ?? "medium" } as unknown as ModelChoice);
  const now = matched(means.get(rowPatterns([{ ...row, all: true }])[0] ?? ""), here);
  return (
    <>
      <ModelPicker models={providers} onChange={pick} value={chosen} variant="rows" />
      <PickRow
        data={{ "data-model-level": level ?? "" }}
        description={LIST.levelMeans}
        label={LIST.level}
        onPick={(next) => {
          const { level: _level, ...rest } = row;
          onChange(next === "" ? rest : { ...rest, level: next });
        }}
        options={[{ value: "", label: LIST.ownLevel }, ...THINKING_LEVELS.map((value) => ({ value: value as string, label: value }))]}
        value={level ?? ""}
      />
      {model === "" ? null : (
        <CheckRow
          checked={all}
          data={{ "data-model-all": "" }}
          description={LIST.allMeans(now)}
          label={LIST.all(labelOf(base, here))}
          onChange={(next) => onChange({ ...row, all: next, accounts: next ? [] : mine.filter(({ provider }) => has(provider)).map(({ name }) => name) })}
        />
      )}
      {all || model === ""
        ? null
        : mine.map(({ name, provider }) => (
            <CheckRow
              checked={row.accounts.includes(name)}
              data={{ "data-model-account": name }}
              disabled={!has(provider) && !row.accounts.includes(name)}
              key={name}
              label={labelOf(name, here)}
              onChange={(next) => onChange({ ...row, accounts: next ? [...row.accounts, name] : row.accounts.filter((each) => each !== name) })}
              {...(has(provider) ? {} : { description: LIST.hasNot })}
            />
          ))}
    </>
  );
}
