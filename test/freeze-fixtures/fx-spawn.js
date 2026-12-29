// One async child on session_start (C2). A child session runs it too, so the
// child phase shows exactly one spawn for the child's own start.
import { execFile } from "node:child_process";

export default function (pi) {
  pi.on("session_start", async () => {
    execFile("true", () => {});
  });
}
