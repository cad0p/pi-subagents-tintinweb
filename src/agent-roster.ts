/**
 * agent-roster.ts — the `ListAgents` tool: what is running, who owns it, and
 * what it said last. One factory for both surfaces, so the roster a subagent
 * reads and the roster the main session reads are the same tool by construction.
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { ownerRef } from "./agent-access.js";
import { LIST_AGENTS_TOOL, SUBAGENT_TOOL_NAMES } from "./agent-tools-text.js";
import { type PeerRef, type PeerRoster, peerName } from "./peer-protocol.js";
import { formatMs } from "./shared/report.js";
import { MAX_REPORT_LINE, rosterLine } from "./shared/roster.js";
import { safeTruncate, toSingleLine } from "./shared/text-safety.js";
import type { AgentRecord } from "./types.js";

export { lastReportLine } from "./shared/roster.js";

/** The whole roster: one line per record, newest first as `listAgents()` returns them. */
export function renderRoster(records: readonly AgentRecord[]): string {
  if (records.length === 0) return "No agents in this process.";
  return records.map((record) => rosterLine({ ...record, owner: ownerRef(record, records) }, Date.now())).join("\n");
}

/**
 * A peer's display value: another process wrote it, so it is untrusted text like a
 * child's report. `pi` only strips CR/LF from a session name, so a name or a cwd can
 * carry an escape sequence or a newline that would forge a roster line or leak a
 * control sequence into this session's tool row.
 */
function peerField(value: string | undefined): string {
  return value === undefined ? "-" : safeTruncate(toSingleLine(value), MAX_REPORT_LINE);
}

/**
 * One peer's line. The id is the prefix that is unique among the addressable
 * peers, never a fixed eight: a session id's first characters are a time bucket.
 * A row that cannot answer — a shadowed endpoint, a metadata file that never
 * parsed — carries no name.
 */
function peerLine(peer: PeerRef): string {
  // The id is validated where the row is built; reducing it here as well keeps this surface safe on its own.
  const id = peerField(peer.short);
  if (peer.metadataUnreadable === true) {
    return `Session: ${id} | Metadata unreadable; address it as session:${id}.`;
  }
  if (peer.supersededBy !== undefined) return `Session: ${id} | Superseded by pid ${peer.supersededBy}.`;
  return [
    `Name: ${peerName(peer) || "-"}`,
    `Session: ${id}`,
    `Cwd: ${peerField(peer.cwd)}`,
    `Started: ${peer.startedAt === undefined ? "-" : `${formatMs(Date.now() - peer.startedAt)} ago`}`,
  ].join(" | ");
}

/**
 * The peers block a roster ends with, or the one line that says why it has none.
 * The address to copy is a name or `session:<id>`; the prefix is a convenience.
 */
export function renderPeerBlock(roster: PeerRoster): string {
  if (roster.kind === "off") return "Peer messaging is off in this session (peerMessaging).";
  if (roster.kind === "idle") return "This pi session is not listening for cross-session messages yet.";
  if (roster.kind === "unsupported") return "Peer messaging is unsupported on this platform.";
  if (roster.kind === "error") return `Peer messaging could not start: ${roster.reason}.`;
  if (roster.peers.length === 0) return "No other pi session is reachable on this machine.";
  const address = `session:${peerField(roster.peers[0].short)}`;
  const first = roster.peers[0];
  // The example carries the same sanitized value the row prints, never the raw metadata.
  const firstName = peerName(first);
  const example = firstName.length === 0 ? `SendMessage({ to: "${address}" })` : `SendMessage({ to: "${firstName}" })`;
  return [
    `Other pi sessions (message one: ${example} or { to: "${address}" }):`,
    ...roster.peers.map(peerLine),
  ].join("\n");
}

/**
 * The `ListAgents` tool. `list` is read per call, so the roster reflects the
 * manager at the moment the model asks — after a spawn, before a settle, and
 * after an eviction alike. `peers` is the transport's provider: the factory takes
 * it instead of importing the transport, so roster tests need no filesystem.
 */
export function createListAgentsTool(
  list: () => AgentRecord[],
  peers?: () => PeerRoster | Promise<PeerRoster>,
): ToolDefinition {
  return defineTool({
    name: SUBAGENT_TOOL_NAMES.LIST_AGENTS,
    label: "List Agents",
    description: LIST_AGENTS_TOOL.description,
    promptSnippet: LIST_AGENTS_TOOL.snippet,
    parameters: Type.Object({}),
    execute: async () => {
      const records = list();
      const roster = peers === undefined ? undefined : await peers();
      const text = roster === undefined ? renderRoster(records) : [renderRoster(records), renderPeerBlock(roster)].join("\n\n");
      return { content: [{ type: "text" as const, text }], details: undefined };
    },
  });
}
