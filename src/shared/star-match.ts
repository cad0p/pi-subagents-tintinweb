/**
 * star-match.ts — a pattern in which "*" stands for any text ("mistral*"), matched piece by piece. A project's file can
 * bring both sides, and a regular expression takes hours over a few dozen stars and a name that almost fits.
 */
export function matchesStars(pattern: string, name: string): boolean {
  const pieces = pattern.split("*");
  const first = pieces.shift() ?? "";
  const last = pieces.pop();
  if (last === undefined) return first === name;
  const end = name.length - last.length;
  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  // The earliest place of each piece leaves the most room for the next ones, so no other place has to be tried.
  let at = first.length;
  for (const piece of pieces) {
    const found = name.indexOf(piece, at);
    if (found === -1 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}
