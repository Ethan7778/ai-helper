import { uploadChatGptImages } from "./image-upload";
/**
 * ChatGPT unofficial session client (sentinel + conversation).
 * PoW algorithm adapted from lanqian528/chat2api / pi-gpt (MIT-licensed ports).
 */
import { sha3_512 } from "js-sha3";
import { buildFollowUpPrompt } from "../core/prompt";
import { createLogger } from "../core/log";
import { parseConversationSseText } from "../core/sse-parse";
import { cleanChatGptText } from "../core/text-clean";
import type { AskFollowUpRequest, AskFollowUpResponse } from "../core/types";

const log = createLogger("chatgpt-session");
const REQUIREMENTS_URL =
  "https://chatgpt.com/backend-api/sentinel/chat-requirements";
const CONVERSATION_URLS = [
  "https://chatgpt.com/backend-api/f/conversation",
  "https://chatgpt.com/backend-api/conversation",
];

export interface SessionCredentials {
  accessToken: string;
  userAgent: string;
}

export interface CompleteResult {
  reply: string;
  conversationId: string;
  parentMessageId: string;
  model: string;
}

function uuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function bytesFromHex(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function compact(arr: unknown[], start = 0, end = arr.length): string {
  return JSON.stringify(arr.slice(start, end)).slice(1, -1);
}

function browserLanguage(): string {
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}

/** PoW fingerprint from the real browser (screen, local time zone, locale, cores). */
function buildConfig(userAgent: string): unknown[] {
  const perf =
    typeof performance !== "undefined" && performance.now
      ? performance.now()
      : Math.random() * 1000;
  const screenSum =
    typeof screen !== "undefined" && screen.width
      ? screen.width + screen.height
      : 1920 + 1080;
  const language = browserLanguage();
  const languages =
    typeof navigator !== "undefined" && navigator.languages?.length
      ? navigator.languages.join(",")
      : language;
  const cores =
    (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 8;
  return [
    screenSum,
    new Date().toString(),
    4294705152,
    0,
    userAgent,
    "",
    "",
    language,
    languages,
    0,
    "webdriver−false",
    "location",
    "window",
    perf,
    uuid(),
    "",
    cores,
    Date.now() - perf,
  ];
}

function generateAnswer(
  seed: string,
  diff: string,
  config: unknown[]
): [string, boolean] {
  const target = bytesFromHex(diff);
  const seedEncoded = utf8(seed);
  const part1 = utf8(`[${compact(config, 0, 3)},`);
  const part2 = utf8(`,${compact(config, 4, 9)},`);
  const part3 = utf8(`,${compact(config, 10)}]`);

  for (let i = 0; i < 500_000; i++) {
    const finalBytes = concatBytes(
      part1,
      utf8(String(i)),
      part2,
      utf8(String(i >> 1)),
      part3
    );
    const baseEncoded = toBase64(finalBytes);
    const digest = new Uint8Array(
      sha3_512.array(concatBytes(seedEncoded, utf8(baseEncoded)))
    );
    if (compareBytes(digest.subarray(0, target.length), target) <= 0) {
      return [baseEncoded, true];
    }
  }

  const fallback =
    "wQ8Lk5FbGpA2NcR9dShT6gYjU7VxZ4D" + toBase64(utf8(`"${seed}"`));
  return [fallback, false];
}

function solvePow(seed: string, difficulty: string, userAgent: string): string {
  const config = buildConfig(userAgent);
  const [answer] = generateAnswer(seed, difficulty, config);
  return `gAAAAAB${answer}`;
}

function getRequirementsToken(userAgent: string): string {
  const config = buildConfig(userAgent);
  const [require] = generateAnswer(String(Math.random()), "0fffff", config);
  return `gAAAAAC${require}`;
}

async function fetchSentinelTokens(
  accessToken: string,
  userAgent: string
): Promise<{ chatRequirements: string; proof?: string }> {
  const p = getRequirementsToken(userAgent);
  const res = await fetch(REQUIREMENTS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "*/*",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({ p }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    log.error(
      `chat-requirements failed: HTTP ${res.status}`,
      body.slice(0, 300)
    );
    throw new Error(
      `ChatGPT session gate failed (chat-requirements HTTP ${res.status}). Reload chatgpt.com and try again.`
    );
  }

  const data = (await res.json()) as {
    token?: string;
    proofofwork?: { required?: boolean; seed?: string; difficulty?: string };
  };

  if (!data.token) {
    log.error(`chat-requirements response missing token`);
    throw new Error("ChatGPT session gate returned no token.");
  }

  const out: { chatRequirements: string; proof?: string } = {
    chatRequirements: data.token,
  };

  const pow = data.proofofwork;
  if (pow?.required) {
    if (!pow.seed || !pow.difficulty) {
      throw new Error("ChatGPT proof-of-work challenge missing seed/difficulty.");
    }
    out.proof = solvePow(pow.seed, pow.difficulty, userAgent);
  }

  return out;
}

async function getChatGptWebSocketUrl(
  accessToken: string,
  userAgent: string
): Promise<string> {
  const res = await fetch("https://chatgpt.com/backend-api/celsius/ws/user", {
    credentials: "include",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "*/*",
      "User-Agent": userAgent,
    },
  });
  if (!res.ok) {
    throw new Error(`celsius/ws/user HTTP ${res.status}`);
  }
  const data = (await res.json()) as { websocket_url?: string };
  if (!data.websocket_url) {
    throw new Error("celsius/ws/user returned no websocket_url");
  }
  return data.websocket_url;
}

function collectEncodedSseFromWsFrame(frame: unknown): string[] {
  const out: string[] = [];
  if (!frame || typeof frame !== "object") return out;
  const f = frame as Record<string, unknown>;

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.encoded_item === "string" && obj.encoded_item) {
      out.push(obj.encoded_item);
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") walk(value);
    }
  };

  // Walk catchups only once; replaying append deltas duplicates answer text.
  walk(f);
  return out;
}

/**
 * Subscribe to the turn topic over ChatGPT's user WebSocket and reassemble
 * the assistant reply from encoded SSE items.
 */
export async function recoverViaWebSocket(
  accessToken: string,
  userAgent: string,
  topicId: string,
  onPartial?: (text: string) => void,
  timeoutMs = 90_000,
  initialSse = ""
): Promise<{ reply: string; messageId?: string; conversationId?: string }> {
  const wsUrl = await getChatGptWebSocketUrl(accessToken, userAgent);
  let host = wsUrl;
  try {
    host = new URL(wsUrl).host;
  } catch {
    // keep raw
  }
  log.debug(
    `Opening handoff WebSocket host=${host} topic=${topicId}`
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let reply = "";
    let messageId: string | undefined;
    let conversationId: string | undefined;
    // A resumed stream may contain only append deltas for the HTTP prefix.
    let sseBuffer = initialSse + "\n";
    const prefix = parseConversationSseText(initialSse);
    let sawResumedText = false;
    let cmdId = 4;
    let framesSeen = 0;
    let encodedSeen = 0;
    let timer: ReturnType<typeof setTimeout>;

    const emit = (text: string) => {
      if (!text.trim()) return;
      onPartial?.(cleanChatGptText(text));
    };

    const finish = (ok: boolean, err?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (ok && reply.trim()) {
        log.debug(
          `WebSocket recovered reply (${reply.length} chars, frames=${framesSeen}, encoded=${encodedSeen})`
        );
        resolve({ reply, messageId, conversationId });
      } else {
        reject(
          new Error(
            err ||
              `WebSocket handoff produced no reply (frames=${framesSeen}, encoded=${encodedSeen})`
          )
        );
      }
    };

    const ws = new WebSocket(wsUrl);
    const incomplete = "ChatGPT's reply was interrupted before it finished. Please try again.";
    const resetIdleTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(false, incomplete), timeoutMs);
    };
    // Allow long answers while text is still arriving, with a finite ceiling.
    const hardTimer = setTimeout(() => finish(false, incomplete), 5 * 60_000);
    resetIdleTimer();

    ws.onopen = () => {
      log.debug(`WebSocket open — subscribing to ${topicId}`);
      ws.send(
        JSON.stringify([
          {
            id: 1,
            command: {
              type: "connect",
              presence: { type: "presence", state: "background" },
            },
          },
          { id: 2, command: { type: "subscribe", topic_id: "calpico-chatgpt" } },
          { id: 3, command: { type: "subscribe", topic_id: "conversations" } },
          {
            id: ++cmdId,
            command: { type: "subscribe", topic_id: topicId, offset: "0" },
          },
        ])
      );
    };

    ws.onerror = () => {
      log.warn(`WebSocket error event`);
      finish(false, "WebSocket handoff connection error");
    };

    ws.onclose = (ev) => {
      log.debug(
        `WebSocket closed code=${ev.code} reason=${ev.reason || "none"} frames=${framesSeen} encoded=${encodedSeen}`
      );
      if (!settled) {
        finish(false, incomplete);
      }
    };

    ws.onmessage = (ev) => {
      if (settled) return;
      let frames: unknown[] = [];
      try {
        const parsed = JSON.parse(String(ev.data));
        frames = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        log.warn(
          `WebSocket non-JSON frame len=${String(ev.data).length}`
        );
        return;
      }

      let complete = false;
      for (const frame of frames) {
        const topic = (frame as { topic_id?: unknown } | null)?.topic_id;
        if (typeof topic === "string" && topic !== topicId) continue;
        framesSeen += 1;
        const fType =
          frame && typeof frame === "object"
            ? String((frame as { type?: unknown }).type || "unknown")
            : typeof frame;
        if (framesSeen <= 10) {
          log.debug(`WS frame#${framesSeen} type=${fType}`);
        }

        const encodedChunks = collectEncodedSseFromWsFrame(frame);
        if (encodedChunks.length) {
          encodedSeen += encodedChunks.length;
          // Catchups can replay HTTP markers before delivering more deltas.
          // Parse the whole batch before deciding whether the turn has ended.
          const encoded = encodedChunks.join("\n");
          sseBuffer += encoded + "\n";
          const parsed = parseConversationSseText(sseBuffer);
          if (parsed.conversationId) conversationId = parsed.conversationId;
          if (parsed.messageId) messageId = parsed.messageId;
          if (parsed.reply && parsed.reply !== reply) {
            if (parsed.reply !== prefix.reply) sawResumedText = true;
            resetIdleTimer();
            reply = parsed.reply;
            emit(reply);
          }
          const done = /(?:^|\n)data:\s*\[DONE\]\s*(?:\n|$)/.test(encoded);
          complete = (parsed.finished && (!prefix.finished || sawResumedText)) ||
            (done && sawResumedText);
          continue;
        }

        const direct = extractAssistantFromUnknownFrame(frame);
        if (direct) {
          if (!direct.text && direct.messageId && messageId && direct.messageId !== messageId) continue;
          complete = !!direct.finished;
          if (direct.text && (direct.finished || direct.text.length >= reply.length)) {
            if (direct.text !== reply) resetIdleTimer();
            reply = direct.text;
            if (reply !== prefix.reply) sawResumedText = true;
            // Subsequent encoded append deltas can continue a direct snapshot.
            sseBuffer += `\ndata: ${JSON.stringify({ message: {
              id: direct.messageId,
              author: { role: "assistant" },
              content: { parts: [reply] },
              status: direct.finished ? "finished_successfully" : "in_progress",
            } })}\n`;
            emit(reply);
          }
          if (direct.messageId) messageId = direct.messageId;
        }
      }
      if (complete && reply.trim()) finish(true);
    };
  });
}

function extractAssistantFromUnknownFrame(
  frame: unknown
): { text: string; messageId?: string; finished?: boolean } | null {
  if (!frame || typeof frame !== "object") return null;
  const stack: unknown[] = [frame];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      stack.push(...cur);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj.message && typeof obj.message === "object") {
      const msg = obj.message as {
        id?: string;
        author?: { role?: string };
        status?: string;
        content?: unknown;
        channel?: string;
      };
      if (msg.author?.role === "assistant" && msg.channel !== "analysis" && msg.channel !== "commentary") {
        const text = (() => {
          const content = msg.content;
          if (!content || typeof content !== "object") return "";
          const parts = (content as { parts?: unknown }).parts;
          if (!Array.isArray(parts)) return "";
          return parts
            .filter((p): p is string => typeof p === "string")
            .join("");
        })();
        if (text.trim() || msg.status === "finished_successfully") {
          return {
            text,
            messageId: msg.id,
            finished: msg.status === "finished_successfully",
          };
        }
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return null;
}

export async function parseConversationStream(
  res: Response,
  accessToken: string,
  userAgent: string,
  onPartial?: (text: string) => void
): Promise<{ reply: string; conversationId?: string; messageId?: string }> {
  const contentType = res.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    const data = await res.json();
    log.error(`Unexpected JSON response (not SSE)`, data);
    throw new Error(
      typeof data?.detail === "string"
        ? data.detail
        : "ChatGPT returned JSON instead of a stream. Session may be blocked."
    );
  }

  const emit = (text: string) => {
    if (!text.trim()) return;
    onPartial?.(cleanChatGptText(text));
  };

  let text = "";
  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let lastEmitted = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const live = parseConversationSseText(text);
      if (live.reply && live.reply !== lastEmitted) {
        lastEmitted = live.reply;
        emit(live.reply);
      }
    }
    text += decoder.decode();
  } else {
    text = await res.text();
  }

  const parsed = parseConversationSseText(text);

  log.debug(
    `SSE events=[${parsed.eventTypes.join(",") || "none"}] ` +
      `handedOff=${parsed.handedOff} replyLen=${parsed.reply.length} ` +
      `conversationId=${parsed.conversationId || "none"} ` +
      `topicId=${parsed.topicId || "none"}`
  );

  // Buffering handoff: ChatGPT often ships a short partial in the HTTP SSE,
  // then finishes the turn on the WebSocket topic. Treat any handoff/topic as
  // incomplete until WS recovery — returning early here truncates mid-sentence.
  if (parsed.handedOff || parsed.topicId) {
    if (!parsed.topicId) {
      // A completed inline answer needs no WebSocket subscription, even if
      // the server also sent handoff metadata without a topic. Keep strict
      // completion checking so an interrupted partial is never saved as final.
      if (parsed.finished && parsed.reply.trim()) {
        log.warn("Handoff omitted topic id, but the inline answer finished");
        emit(parsed.reply);
        return {
          reply: parsed.reply,
          conversationId: parsed.conversationId,
          messageId: parsed.messageId,
        };
      }
      log.error(
        `Handoff with no topic to resume; events=[${parsed.eventTypes.join(",")}] ` +
        `partialLen=${parsed.reply.length} finished=${parsed.finished}`
      );
      throw new Error(
        "ChatGPT handed off the stream without a topic id. Reload and try again."
      );
    }

    if (parsed.reply.trim()) {
      emit(parsed.reply);
      log.debug(
        `Buffered SSE partial (${parsed.reply.length} chars); recovering rest via websocket`
      );
    } else {
      log.debug("Recovering handoff via websocket");
    }

    try {
      const recovered = await recoverViaWebSocket(
        accessToken,
        userAgent,
        parsed.topicId,
        onPartial,
        90_000,
        text
      );
      const reply = recovered.reply;
      log.debug(
        `Handoff recovered via websocket (sse=${parsed.reply.length}, ws=${recovered.reply.length}, using=${reply.length})`
      );
      emit(reply);
      return {
        reply,
        conversationId: recovered.conversationId || parsed.conversationId,
        messageId: recovered.messageId || parsed.messageId,
      };
    } catch (err) {
      throw new Error(
        `Handoff recovery failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (parsed.reply.trim()) {
    if (!parsed.finished) {
      throw new Error("ChatGPT's reply was interrupted before it finished. Please try again.");
    }
    emit(parsed.reply);
    return {
      reply: parsed.reply,
      conversationId: parsed.conversationId,
      messageId: parsed.messageId,
    };
  }

  log.error(`Empty SSE with no handoff; head=${text.slice(0, 400)}`);
  throw new Error(
    "ChatGPT returned an empty reply. Reload and try again."
  );
}

async function postConversation(
  accessToken: string,
  userAgent: string,
  sentinel: { chatRequirements: string; proof?: string },
  prompt: string,
  model: string,
  sideConversationId?: string,
  sideParentMessageId?: string,
  onPartial?: (text: string) => void,
  uploaded?: { parts: unknown[]; attachments: unknown[] }
): Promise<CompleteResult> {
  const messageId = uuid();
  const parentMessageId =
    (sideParentMessageId && sideParentMessageId.trim()) ||
    "client-created-root";

  const body: Record<string, unknown> = {
    action: "next",
    messages: [
      {
        id: messageId,
        author: { role: "user" },
        create_time: Date.now() / 1000,
        content: { content_type: uploaded?.parts.length ? "multimodal_text" : "text", parts: [...(uploaded?.parts || []), prompt] },
        metadata: uploaded?.attachments.length ? { attachments: uploaded.attachments } : {},
      },
    ],
    parent_message_id: parentMessageId,
    model,
    timezone_offset_min: new Date().getTimezoneOffset(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    conversation_mode: { kind: "primary_assistant" },
    // Temporary so helper turns do NOT appear in ChatGPT's main history
    // (users were opening those and adding highlights to the wrong chat).
    // Handoff recovery uses the WebSocket topic; polling often cannot see temps.
    history_and_training_disabled: true,
    force_paragen: false,
    force_rate_limit: false,
    // Prefer inline streaming. Keep recovery for servers that hand off anyway.
    supports_buffering: false,
    supported_encodings: ["v1"],
    client_contextual_info: {
      app_name: "chatgpt.com",
    },
  };

  if (sideConversationId) {
    body.conversation_id = sideConversationId;
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": userAgent,
    "OAI-Language": browserLanguage(),
    "Openai-Sentinel-Chat-Requirements-Token": sentinel.chatRequirements,
  };
  if (sentinel.proof) {
    headers["Openai-Sentinel-Proof-Token"] = sentinel.proof;
  }

  let lastError = "ChatGPT conversation request failed.";

  for (const url of CONVERSATION_URLS) {
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      log.error(`conversation POST ${url} → HTTP ${res.status}`);
      if (res.status === 401) {
        throw new Error("ChatGPT sign-in expired (HTTP 401). Sign in again, then retry.");
      }
      if (res.status === 403) {
        const data = await res.json().catch(() => null);
        const code = data?.detail?.code ?? data?.error?.code ?? data?.code;
        if (sideConversationId && ["conversation_not_found", "conversation_expired", "conversation_inaccessible"].includes(code)) {
          throw new Error("ChatGPT can’t access this earlier conversation (HTTP 403). Start a new thread and reattach any pictures.");
        }
        if (["model_not_found", "model_not_available", "model_access_denied"].includes(code)) {
          throw new Error("ChatGPT denied access to the requested model (HTTP 403). Check model availability in ChatGPT.");
        }
        throw new Error("ChatGPT declined this request (HTTP 403). Try a message in the main chat and complete any sign-in prompts, then retry here.");
      }
      lastError = `ChatGPT conversation failed (HTTP ${res.status}). Reload and re-login if needed.`;
      continue;
    }

    const parsed = await parseConversationStream(
      res,
      accessToken,
      userAgent,
      onPartial
    );
    return {
      reply: parsed.reply,
      conversationId: parsed.conversationId || sideConversationId || "",
      // Next turn's parent must be the assistant leaf — never the user message we just sent.
      parentMessageId: parsed.messageId || sideParentMessageId || "",
      model,
    };
  }

  throw new Error(lastError);
}

/**
 * Ask ChatGPT via the logged-in session. Streams partial text via onPartial when provided.
 */
export async function completeViaChatGptSession(
  creds: SessionCredentials,
  req: AskFollowUpRequest,
  onPartial?: (text: string) => void
): Promise<AskFollowUpResponse> {
  try {
    if (req.hasPriorImages && (!req.sideConversationId || !req.sideParentMessageId) && !req.images?.length) {
      throw new Error("This side chat lost access to its earlier pictures. Start a new thread and attach them again.");
    }
    const prompt = buildFollowUpPrompt({
      quotedText: req.quotedText,
      surroundingContext: req.surroundingContext,
      conversationExcerpt: req.conversationExcerpt,
      question: req.question,
      answerLength: req.answerLength,
      summaryEnabled: req.summaryEnabled,
    });

    const uploaded = req.images?.length ? await uploadChatGptImages(req.images, creds.accessToken) : undefined;
    const sentinel = await fetchSentinelTokens(
      creds.accessToken,
      creds.userAgent
    );
    // The first listed model is not necessarily available to this account.
    const model = "auto";
    const result = await postConversation(
      creds.accessToken,
      creds.userAgent,
      sentinel,
      prompt,
      model,
      req.sideConversationId,
      req.sideParentMessageId,
      onPartial,
      uploaded
    );

    if (!result.conversationId) {
      log.warn(
        `Reply ok but conversation_id missing; follow-ups in this thread may start a new side chat.`
      );
    }

    return {
      ok: true,
      reply: cleanChatGptText(result.reply),
      sideConversationId: result.conversationId || undefined,
      sideParentMessageId: result.parentMessageId || undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(`complete failed:`, message);
    return { ok: false, error: message };
  }
}
