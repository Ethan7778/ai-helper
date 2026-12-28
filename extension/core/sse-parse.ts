/**
 * Pure ChatGPT SSE / conversation helpers (no Chrome APIs).
 * Unit-tested against handoff fixtures.
 */

export interface SseParseResult {
  reply: string;
  conversationId?: string;
  messageId?: string;
  /** Present when ChatGPT hands the turn off to WS / resume SSE. */
  topicId?: string;
  resumeToken?: string;
  /** True when ChatGPT handed the turn off to WS / resume SSE (may still have a buffered partial). */
  handedOff: boolean;
  /** The answer message or stream explicitly finished, rather than just closing. */
  finished: boolean;
  eventTypes: string[];
}

export function extractTextFromMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (!content || typeof content !== "object") return "";
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return "";
  return parts.filter((p): p is string => typeof p === "string").join("");
}

/**
 * Parse ChatGPT conversation SSE: classic envelopes, delta v1 patches,
 * and stream-handoff metadata (resume_conversation_token / stream_handoff).
 */
export function parseConversationSseText(text: string): SseParseResult {
  let reply = "";
  let conversationId: string | undefined;
  let messageId: string | undefined;
  let topicId: string | undefined;
  let resumeToken: string | undefined;
  let lastPath = "";
  let lastOp = "append";
  let handedOff = false;
  let finished = false;
  let acceptsText = true;
  const eventTypes: string[] = [];

  const applyAssistantMessage = (msg: {
    id?: string;
    author?: { role?: string };
    content?: { parts?: unknown[] };
    status?: string;
    channel?: string;
  }) => {
    acceptsText = msg?.author?.role === "assistant" && msg.channel !== "analysis" && msg.channel !== "commentary";
    if (!acceptsText) return;
    if (msg.id && msg.id !== messageId) {
      finished = false;
      reply = "";
      lastPath = "";
      lastOp = "append";
    }
    const chunk = extractTextFromMessage(msg);
    if (chunk) reply = chunk;
    if (msg.id) messageId = msg.id;
    if (msg.status) finished = msg.status === "finished_successfully";
  };

  // Compact v1 deltas omit unchanged fields. A batch is a container, not
  // a new text operation; metadata inside it must not erase the text cursor.
  const applyDelta = (event: Record<string, unknown>) => {
    const { v } = event;
    const path = typeof event.p === "string" ? event.p : lastPath;
    const op = typeof event.o === "string" ? event.o : lastOp;
    const compactPatch = event.o === undefined && event.p === undefined &&
      Array.isArray(v) && v.some(item => item && typeof item === "object" && ("p" in item || "o" in item));
    if (Array.isArray(v) && (op === "patch" || compactPatch)) {
      for (const item of v) {
        if (item && typeof item === "object") applyDelta(item as Record<string, unknown>);
      }
      return;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested = v as Record<string, unknown>;
      if (typeof nested.conversation_id === "string") conversationId = nested.conversation_id;
      const msg = nested.message ?? (path === "/message" ? nested : undefined);
      if (msg && typeof msg === "object") {
        applyAssistantMessage(msg as Parameters<typeof applyAssistantMessage>[0]);
        return;
      }
    }
    if (!acceptsText) return;
    if (path === "/message/status" && typeof v === "string") {
      finished = v === "finished_successfully";
      return;
    }
    if (path === "/message/content/parts" && Array.isArray(v)) {
      const text = v.filter(part => typeof part === "string").join("");
      if (op === "append") reply += text;
      else if (op === "replace" || op === "add") reply = text;
      lastPath = "/message/content/parts/0";
      lastOp = "append";
      return;
    }
    if (path && !/^\/message\/content\/parts\/(?:\d+|-)$/.test(path)) return;
    if (typeof v !== "string") return;
    lastPath = path;
    lastOp = op;
    if (op === "append" || (op === "add" && path.endsWith("/-"))) reply += v;
    else if (op === "replace" || op === "add") reply = v;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "v1") continue;
    if (payload === "[DONE]") {
      // During handoff [DONE] ends only the HTTP transport, not the answer.
      if (!handedOff) finished = true;
      continue;
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!event || typeof event !== "object") continue;
    if (typeof event.type === "string") {
      eventTypes.push(event.type);
      if (event.type === "message_stream_complete" && acceptsText &&
          (!event.message_id || !messageId || event.message_id === messageId)) finished = true;
    }

    if (typeof event.conversation_id === "string") {
      conversationId = event.conversation_id;
    }

    // Modern ChatGPT: answer streams elsewhere; SSE only hands off a token.
    if (
      event.type === "resume_conversation_token" ||
      event.type === "stream_handoff"
    ) {
      handedOff = true;
      if (typeof event.conversation_id === "string") {
        conversationId = event.conversation_id;
      }
      if (event.type === "resume_conversation_token") {
        if (typeof event.token === "string") {
          resumeToken = event.token;
          const fromJwt = topicIdFromJwt(event.token);
          if (fromJwt) topicId = fromJwt;
        }
      }
      if (event.type === "stream_handoff") {
        if (Array.isArray(event.options)) {
          for (const opt of event.options) {
            if (!opt || typeof opt !== "object") continue;
            const o = opt as { type?: string; topic_id?: string };
            if (
              (o.type === "subscribe_ws_topic" ||
                o.type === "resume_sse_endpoint") &&
              typeof o.topic_id === "string"
            ) {
              topicId = o.topic_id;
              break;
            }
          }
        }
        // Some handoffs identify the turn but omit the options array. The
        // topic for that same turn follows the conversation-turn-<id> form.
        if (!topicId && typeof event.turn_exchange_id === "string" &&
            /^[a-f0-9-]{36}$/i.test(event.turn_exchange_id)) {
          topicId = `conversation-turn-${event.turn_exchange_id}`;
        }
      }
      continue;
    }

    if (event.type && event.type !== "delta" && event.type !== "message") continue;
    if (event.message && typeof event.message === "object") {
      applyAssistantMessage(event.message as Parameters<typeof applyAssistantMessage>[0]);
    }
    applyDelta(event);
  }

  // Fallback: scrape conversation_id / topic_id from anywhere in the stream.
  if (!conversationId) {
    const match = text.match(/"conversation_id"\s*:\s*"([a-f0-9-]{10,})"/i);
    if (match?.[1]) conversationId = match[1];
  }
  if (!topicId) {
    const match = text.match(
      /"topic_id"\s*:\s*"(conversation-turn-[a-f0-9-]+)"/i
    );
    if (match?.[1]) topicId = match[1];
  }

  return {
    reply,
    conversationId,
    messageId,
    topicId,
    resumeToken,
    // True whenever ChatGPT handed the turn off — even if a buffered partial
    // already arrived inline. Callers must recover via the topic when set.
    handedOff,
    finished,
    eventTypes,
  };
}

function topicIdFromJwt(token: string): string | undefined {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return undefined;
    const json = atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"));
    const payload = JSON.parse(json) as {
      turn_topic_id?: string;
      topic_id?: string;
    };
    const topic = payload.turn_topic_id ?? payload.topic_id;
    return typeof topic === "string" && topic.startsWith("conversation-turn-")
      ? topic
      : undefined;
  } catch {
    return undefined;
  }
}

/** Pull the latest finished assistant turn from a conversation detail JSON. */
export function extractLatestAssistantFromConversation(data: unknown): {
  text: string;
  messageId?: string;
  status?: string;
} | null {
  if (!data || typeof data !== "object") return null;
  const mapping = (data as { mapping?: Record<string, unknown> }).mapping;
  if (!mapping || typeof mapping !== "object") return null;

  let best: {
    text: string;
    messageId?: string;
    status?: string;
    time: number;
  } | null = null;

  for (const node of Object.values(mapping)) {
    if (!node || typeof node !== "object") continue;
    const msg = (node as { message?: unknown }).message;
    if (!msg || typeof msg !== "object") continue;
    const message = msg as {
      id?: string;
      author?: { role?: string };
      status?: string;
      create_time?: number;
      content?: unknown;
    };
    if (message.author?.role !== "assistant") continue;
    const text = extractTextFromMessage(message);
    if (!text.trim()) continue;
    const time =
      typeof message.create_time === "number" ? message.create_time : 0;
    if (!best || time >= best.time) {
      best = {
        text,
        messageId: message.id,
        status: message.status,
        time,
      };
    }
  }

  return best
    ? { text: best.text, messageId: best.messageId, status: best.status }
    : null;
}
