// A plain .ts extension: its evaluation is a C7 moduleEvals event, and a
// second evaluation in the same process would be a moduleReEvals (never
// acceptable for a same-cwd child).
export default function (pi: {
  on: (event: string, fn: () => Promise<void>) => void;
}) {
  pi.on("session_start", async () => {});
}
