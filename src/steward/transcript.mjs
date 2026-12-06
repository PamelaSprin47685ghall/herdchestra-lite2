const NATIVE_BOUNDARY = "steward:native-boundary";

/** End scoped guidance without removing any receipt already in the prompt prefix. */
export function nativeStewardBoundary(messages) {
  const prior = messages.findLast(message => message?.herdSkill === true);
  if (!prior || prior.capSig === NATIVE_BOUNDARY) return null;
  return {
    role: "user",
    content: [{ type: "text", text: "mode: NATIVE\nEarlier Lite2 receipts describe completed work, not the current mode. Use the normal host tools; no scope is open. Start a todo only if this request needs one." }],
    attribution: "agent",
    timestamp: Date.now(),
    herdSkill: true,
    capSig: NATIVE_BOUNDARY,
    capKeys: [],
  };
}

// Exclude a suppressed Goal completion from the provider, not the audit history.
// Drop only its matched tool pair. Never send an orphan tool call/result.
export function withoutParkedGoal(messages, knownIds = new Set()) {
  const ids = new Set(knownIds);
  for (const msg of messages) {
    if (msg?.role === "toolResult" && msg.details?.stewardPark === true && msg.toolCallId) ids.add(msg.toolCallId);
  }
  if (ids.size === 0) return messages;

  return messages.flatMap(msg => {
    if (msg?.role === "toolResult" && ids.has(msg.toolCallId)) return [];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [msg];
    const blocks = msg.content.filter(part => part?.type !== "toolCall" || !ids.has(part.id));
    if (blocks.length === msg.content.length) return [msg];
    // An empty assistant message, or one containing only thinking left by the
    // suppressed control request, is not a valid new provider turn.
    return blocks.some(part => part?.type === "text" || part?.type === "toolCall")
      ? [{ ...msg, content: blocks }]
      : [];
  });
}
