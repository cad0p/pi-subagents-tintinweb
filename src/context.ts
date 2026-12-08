/**
 * context.ts — text extraction for the conversation viewer and the result formatter.
 *
 * A parent conversation now reaches an `inherit_context` child as a real fork of its session
 * (#267), so there is no flattened transcript to build: the child's own session file holds the
 * parent's messages, tool calls and tool results.
 */

/** Extract text from a message content block array. */
export function extractText(content: unknown[]): string {
  return content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text ?? "")
    .join("\n");
}
