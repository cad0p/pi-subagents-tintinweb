// The text of an AGENTS.md on its way through a text field and back (instructions.ts).

/** As a text field has it: no mark in front, and every line ends with "\n". */
export const shownText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** `text` of the field as the file has its lines: those that stayed keep their own ends, a new one gets the file's first. */
export function asBefore(was: string, text: string): string {
  if (shownText(was) === text) return was;
  if (text === "") return "";
  const mark = was.startsWith("\uFEFF") ? "\uFEFF" : "";
  const ends = was.match(/\r\n|\r|\n/g) ?? [];
  const old = shownText(was).split("\n");
  const now = text.split("\n");
  const most = Math.min(old.length, now.length);
  let head = 0;
  while (head < most && old[head] === now[head]) head++;
  let tail = 0;
  while (tail < most - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const endOf = (line: number) => (line < head ? ends[line] : line >= now.length - tail ? ends[line - now.length + old.length] : undefined) ?? ends[0] ?? "\n";
  return mark + now.map((line, at) => (at === now.length - 1 ? line : line + endOf(at))).join("");
}
