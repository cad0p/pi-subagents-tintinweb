// The server's half of the field "Additional instructions" (instructions-part.tsx): the one AGENTS.md the pi CLI and Pi Roam both
// read for everything the person does here, and the one a project's folder brings. The person's own is the slice's approvals
// plugin's to read and write (root's door, as for the agent files); a project's is written where the project is.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { InstructionsAt, InstructionsHere } from "./contract.ts";
import { asBefore, shownText } from "./instructions-text.ts";
import { AGENT_FILE, MOST_TEXT, type OwnersFiles, type Reached, type Saved } from "./profile-files.ts";
import type { PersonEnv } from "./profile-rules.js";
import { type FileEnv, type PutAnswer, putFile } from "./project-file.ts";

/** The names of which pi reads the first one it finds in a folder. */
const NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;
const GLOBAL = "~/.pi/agent/AGENTS.md";
const NOTHING = "Nothing was changed.";
const TOO_LONG = "it is too long to be shown here";
const NO_TEXT = "it has characters that can't be read here";

type Place = "global" | "project";
/** One file as it is on the disk. `why`: it isn't this page's to change. */
type Found = { readonly file: string; readonly text?: string; readonly why?: string };
type Hook = Required<Pick<OwnersFiles, "instructions" | "saveInstructions">>;

function hook(): Hook | undefined {
  const files = (globalThis as Record<symbol, unknown>)[AGENT_FILE] as OwnersFiles | undefined;
  return files?.instructions === undefined || files.saveInstructions === undefined ? undefined : (files as Hook);
}

/** Whether the field can be drawn here. */
export const hasInstructions = (): boolean => hook() !== undefined;

const whyNot = (text: string) => (text.length > MOST_TEXT ? TOO_LONG : text.includes("\uFFFD") ? NO_TEXT : undefined);
const readAs = (file: string, text: string): Found => {
  const why = whyNot(text);
  return why === undefined ? { file, text } : { file, why };
};

async function globalNow(files: Hook, by: string): Promise<Found> {
  const { text, held } = await files.instructions({ by });
  if (held !== undefined) return { file: GLOBAL, why: held };
  return text === undefined ? { file: GLOBAL } : readAs(GLOBAL, text);
}

const missing = ({ code }: { readonly code: string }) => code === "not_found" || code === "not_directory";
const below = (folder: string, path: string) => path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** The file of `folder` (its real path) that counts there; the first one is made as AGENTS.md. */
async function projectNow(env: PersonEnv, folder: string, context: unknown): Promise<Found> {
  for (const file of NAMES) {
    const path = join(folder, file);
    const read = await env.readTextFile(path, context);
    if (!read.ok) {
      // A link that leads nowhere is no file to pi either.
      if (missing(read.error)) continue;
      return { file, why: "it can't be read now" };
    }
    const real = await env.canonicalPath(path, context);
    if (!real.ok || !below(folder, real.value)) return { file, why: "it is a link to a file outside of this project" };
    return readAs(file, read.value);
  }
  return { file: "AGENTS.md" };
}

async function realOf(there: Reached | undefined, folder: string, context: unknown): Promise<string | undefined> {
  const real = await there?.env.canonicalPath(folder, context);
  return real?.ok ? real.value : undefined;
}

const heldWords = ({ file, why }: Found) => `${file} can't be changed here: ${why}.`;
const hereOf = (found: Found): InstructionsAt => ({
  file: found.file,
  ...(found.text === undefined ? {} : { text: shownText(found.text) }),
  ...(found.why === undefined ? {} : { held: heldWords(found) }),
});

/** Pi Roam reads the person's file under this name; on a piercloud it is that one file, bound when Pi Roam started. */
function stillOld(text: string): boolean {
  try {
    return readFileSync(join(homedir(), ".config", "pi", "AGENTS.md"), "utf8") !== text;
  } catch {
    return text !== "";
  }
}

export async function instructionsOf(there: Reached | undefined, folder: string, by: string, context: unknown): Promise<InstructionsHere> {
  const files = hook();
  if (files === undefined) throw new Error("Your instructions can't be read now. Try again in a moment.");
  const own = async (): Promise<InstructionsAt> => {
    const found = await globalNow(files, by);
    return { ...hereOf(found), ...(found.why === undefined && stillOld(found.text ?? "") ? { late: true } : {}) };
  };
  const theirs = async (): Promise<InstructionsAt> => {
    const real = await realOf(there, folder, context);
    return there === undefined || real === undefined ? { file: "AGENTS.md", held: "This project's folder can't be read now." } : hereOf(await projectNow(there.env, real, context));
  };
  const [global, project] = await Promise.all([own(), folder === "" ? undefined : theirs()]);
  return { global, ...(project === undefined ? {} : { project }) };
}

export type InstructionsAsked = {
  readonly place: Place;
  /** What the page showed; none: it showed no file. */
  readonly was?: string;
  readonly text: string;
};

/** Writes the whole text over the file it was read from, and nothing where somebody changed that one meanwhile. */
export async function saveInstructions(there: Reached | undefined, folder: string, { place, was, text }: InstructionsAsked, by: string, context: unknown): Promise<Saved> {
  const files = hook();
  if (files === undefined) return { refusal: `This piercloud can't write your instructions now. ${NOTHING}` };
  const real = place === "project" && folder !== "" ? await realOf(there, folder, context) : undefined;
  if (place === "project" && (there === undefined || real === undefined)) return { refusal: `This project's folder can't be reached now. ${NOTHING}` };
  const found = there === undefined || real === undefined ? await globalNow(files, by) : await projectNow(there.env, real, context);
  if (found.why !== undefined) return { refusal: `${heldWords(found)} ${NOTHING}` };
  if ((found.text === undefined ? undefined : shownText(found.text)) !== was) return { changed: true };
  // No file stays no file until there is something to say.
  const next = asBefore(found.text ?? "", shownText(text));
  if (next === (found.text ?? "")) return {};
  if (next.length > MOST_TEXT) return { refusal: `This text is too long. ${NOTHING}` };
  const over = found.text === undefined ? {} : { was: found.text };
  if (there === undefined || real === undefined) return files.saveInstructions({ by, text: next, ...over });
  // `inside` is the folder's parent: putFile looks at the folder above the file's too, and projectNow saw the file lead nowhere else.
  return savedOf(await putFile(there.env as PersonEnv & FileEnv, join(real, found.file), { text: next, ...over, inside: join(real, "..") }, context), found.file);
}

function savedOf(answer: PutAnswer, file: string): Saved {
  switch (answer.is) {
    case "done":
      return answer.unconfirmed ? { refusal: `${file} is saved, but the disk hasn't confirmed it. After a power cut the old text could be back.` } : {};
    case "changed":
    case "exists":
      return { changed: true };
    case "outside":
      return { refusal: `This project's folder is kept outside of where it seems to be, so ${file} can't be changed here. ${NOTHING}` };
    case "failed":
      return { refusal: `${file} couldn't be written: ${answer.why}. ${NOTHING}` };
    case "unsure":
      return { refusal: "I don't know whether that was saved: the answer did not come. Open this page again before you change it." };
  }
}
