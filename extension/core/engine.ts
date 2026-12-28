import {
  applyHighlightsToElement,
  attachSelectionHandler,
  getPlainText,
  locateQuotedText,
  styleHighlightMark,
  hexToRgba,
  type SelectionAnchor,
} from "./anchor";
import { registerDiagnostics } from "./diagnostics";
import { createLogger } from "./log";
import { Sidebar, sendAskFollowUp } from "./sidebar";
import {
  EXTENSION_RELOAD_MSG,
  isExtensionAlive,
  loadThreads,
  loadUiAppearance,
  loadAnswerLength,
  migrateThreads,
  removeLegacyKeys,
  saveThreads,
  saveUiAppearance,
  saveAnswerLength,
  ANSWER_LENGTH_KEY,
  loadSummaryEnabled,
  saveSummaryEnabled,
  SUMMARY_ENABLED_KEY,
} from "./storage";
import type { SiteAdapter, Thread, UiAppearance, AnswerLength } from "./types";
import { normalizeAnswerLength } from "./types";
import { splitSummaryReply } from "./summary";
import { installUnderlineLayer, scheduleUnderlineLayout } from "./underline";

const log = createLogger("engine");

const EXCERPT_MAX_CHARS = 4000;
const TICK_MS = 1000;
/** Give up waiting for a streaming message after this long (e.g. a stuck stop button). */
const READY_TIMEOUT_MS = 10 * 60_000;

function createId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Boots the highlight-to-thread engine for a given site adapter:
 * loads persisted threads, attaches selection UI, renders marks, and
 * keeps the Shadow DOM sidebar in sync.
 */
export async function bootEngine(adapter: SiteAdapter): Promise<() => void> {
  let conversationId = adapter.getConversationId();
  /** Only threads with at least one sent message are written to storage. */
  const withReplies = (list: Thread[]): Thread[] =>
    list.filter((t) => t.replies.length > 0);
  const loadedAtBoot = await loadThreads(adapter.siteId, conversationId);
  let threads: Thread[] = withReplies(loadedAtBoot);
  let appearance: UiAppearance = await loadUiAppearance();
  let answerLength: AnswerLength = await loadAnswerLength();
  let summaryEnabled = await loadSummaryEnabled();
  const disposeUnderlines = installUnderlineLayer();
  const messageEls = new Map<string, HTMLElement>();
  /** Messages still streaming; highlights are applied once they complete. */
  const pendingReady = new Map<HTMLElement, { messageId: string; since: number }>();
  let loadToken = 0;
  let dead = false;

  const markDead = (err?: unknown) => {
    if (dead) return;
    dead = true;
    const msg =
      err instanceof Error && /reload this/i.test(err.message)
        ? err.message
        : EXTENSION_RELOAD_MSG;
    log.warn(msg, err instanceof Error ? err.message : err ?? "");
  };

  const pendingReplies = new WeakSet<object>();
  const persist = async () => {
    if (!isExtensionAlive()) {
      markDead();
      throw new Error(EXTENSION_RELOAD_MSG);
    }
    try {
      // Draft highlights (no replies yet) stay in memory only.
      const committed = threads.map(t => ({
        ...t, replies: t.replies.filter(reply => !pendingReplies.has(reply)),
      }));
      await saveThreads(adapter.siteId, conversationId, withReplies(committed));
    } catch (err) {
      markDead(err);
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  // Drop empty threads saved by older builds that persisted on highlight.
  if (threads.length !== loadedAtBoot.length) {
    void persist().catch((err) => {
      log.warn(
        "could not prune empty threads:",
        err instanceof Error ? err.message : err
      );
    });
  }

  const surroundingContext = (thread: Thread): string => {
    const el = messageEls.get(thread.messageId);
    if (!el) return thread.quotedText;
    const raw = el.dataset.aiHelperRaw || getPlainText(el);
    const pad = 200;
    const start = Math.max(0, thread.anchorStart - pad);
    const end = Math.min(raw.length, thread.anchorEnd + pad);
    return raw.slice(start, end);
  };

  const conversationExcerpt = (): string => {
    if (typeof adapter.getConversationExcerpt === "function") {
      return adapter.getConversationExcerpt(EXCERPT_MAX_CHARS);
    }
    return "";
  };

  const bindMarkClicks = (el: HTMLElement) => {
    el.querySelectorAll<HTMLElement>("mark[data-thread-id]").forEach((mark) => {
      if (mark.dataset.aiHelperBound) return;
      mark.dataset.aiHelperBound = "1";
      mark.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = mark.dataset.threadId;
        if (id) sidebar.focusThread(id);
      });
    });
  };

  const applyToMessage = (el: HTMLElement, messageId: string): boolean => {
    const forMessage = threads.filter((t) => t.messageId === messageId);
    const resolved = applyHighlightsToElement(el, forMessage, appearance);
    let changed = false;
    for (const next of resolved) {
      const i = threads.findIndex((t) => t.id === next.id);
      if (i < 0) continue;
      if (
        threads[i].anchorStart !== next.anchorStart ||
        threads[i].anchorEnd !== next.anchorEnd
      ) {
        threads[i] = { ...threads[i], ...next };
        changed = true;
      }
    }
    bindMarkClicks(el);
    return changed;
  };

  const refreshHighlights = () => {
    for (const [messageId, el] of messageEls) {
      if (!el.isConnected || !adapter.isMessageComplete(el)) continue;
      applyToMessage(el, messageId);
    }
  };

  const rematchOrphanThreads = (live: HTMLElement[]): boolean => {
    let changed = false;
    const liveById = new Map(
      live.map((el) => [adapter.getMessageId(el), el] as const)
    );

    threads = threads.map((thread) => {
      const current = liveById.get(thread.messageId);
      if (current?.isConnected) return thread;

      const hits: { el: HTMLElement; start: number; end: number }[] = [];
      for (const el of live) {
        const found = locateQuotedText(el, thread.quotedText, thread.anchorStart);
        if (found) hits.push({ el, ...found });
      }
      if (hits.length !== 1) return thread;

      const hit = hits[0]!;
      const nextId = adapter.getMessageId(hit.el);
      if (
        nextId === thread.messageId &&
        hit.start === thread.anchorStart &&
        hit.end === thread.anchorEnd
      ) {
        return thread;
      }
      changed = true;
      log.debug(
        `Rematched thread ${thread.id} to message ${nextId} at ${hit.start}-${hit.end}`
      );
      return {
        ...thread,
        messageId: nextId,
        anchorStart: hit.start,
        anchorEnd: hit.end,
      };
    });
    return changed;
  };

  const messageNeedsMarks = (el: HTMLElement, messageId: string): boolean => {
    const forMessage = threads.filter(
      (t) => t.messageId === messageId && t.anchorEnd > t.anchorStart
    );
    if (forMessage.length === 0) return false;
    return forMessage.some(
      (t) =>
        !el.querySelector(`mark[data-thread-id="${CSS.escape(t.id)}"]`)
    );
  };

  const pulseThreadMarks = (threadId: string) => {
    const marks = document.querySelectorAll<HTMLElement>(
      `mark[data-thread-id="${CSS.escape(threadId)}"]`
    );
    if (marks.length === 0) return;
    marks[0]!.scrollIntoView({ behavior: "smooth", block: "center" });
    for (const mark of marks) {
      if (appearance.highlightStyle === "underline") {
        mark.style.setProperty("--ai-helper-underline-width", "3.5");
      } else {
        mark.style.background = hexToRgba(appearance.highlightColor, 0.7);
      }
    }
    scheduleUnderlineLayout();
    window.setTimeout(() => {
      for (const mark of marks) {
        if (!mark.isConnected) continue;
        styleHighlightMark(mark, appearance);
      }
    }, 900);
  };

  const sidebar = new Sidebar({
    onSummaryChange: async (next) => {
      await saveSummaryEnabled(next);
      summaryEnabled = next;
    },
    onAnswerLengthChange: async (next) => {
      await saveAnswerLength(next);
      answerLength = next;
    },
    onFocusThread: (threadId) => {
      const thread = threads.find((t) => t.id === threadId);
      if (thread) {
        const el = messageEls.get(thread.messageId);
        const hasMark = el?.querySelector(
          `mark[data-thread-id="${CSS.escape(threadId)}"]`
        );
        if (!el?.isConnected || !hasMark) {
          if (syncLiveMessages()) {
            sidebar.setThreads(threads);
            void persist().catch((err) => {
              log.warn(
                "could not save rematched threads:",
                err instanceof Error ? err.message : err
              );
            });
          }
        }
      }
      pulseThreadMarks(threadId);
    },
    onAppearanceChange: async (next) => {
      appearance = next;
      try {
        await saveUiAppearance(next);
      } catch (err) {
        log.warn(
          "could not save appearance:",
          err instanceof Error ? err.message : err
        );
      }
      refreshHighlights();
    },
    onDeleteThread: async (threadId) => {
      if (!isExtensionAlive()) {
        markDead();
        return;
      }
      const previous = threads;
      const removed = previous.find((t) => t.id === threadId);
      if (!removed) return;
      threads = previous.filter((t) => t.id !== threadId);
      sidebar.setThreads(threads);
      refreshHighlights();
      // Unsent drafts were never written to storage — nothing to update.
      if (removed.replies.length === 0) return;
      try {
        await persist();
      } catch (err) {
        threads = previous;
        sidebar.setThreads(threads);
        refreshHighlights();
        log.warn(
          "could not delete thread:",
          err instanceof Error ? err.message : err
        );
      }
    },
    onSend: async (thread, question, onPartial, images) => {
      if (!isExtensionAlive()) {
        markDead();
        return { ok: false, error: EXTENSION_RELOAD_MSG };
      }
      const idx = threads.findIndex((t) => t.id === thread.id);
      if (idx < 0) return { ok: false, error: "Thread not found" };

      const current = threads[idx];
      const includeSummary = summaryEnabled;
      const pending = {
        role: "user" as const, text: question, ts: Date.now(),
        images: images?.map(({ id, name, previewDataUrl }) => ({ id, name, previewDataUrl })),
      };
      pendingReplies.add(pending);
      threads[idx] = { ...current, replies: [...current.replies, pending] };
      // Show immediately, but only save the turn once the provider answers.
      sidebar.setThreads(threads);
      sidebar.focusThread(thread.id);

      const result = await sendAskFollowUp(
        {
          siteId: adapter.siteId,
          quotedText: current.quotedText,
          surroundingContext: surroundingContext(current),
          conversationExcerpt: conversationExcerpt(),
          question,
          images,
          hasPriorImages: current.replies.some(reply => !!reply.images?.length),
          answerLength,
          summaryEnabled: includeSummary,
          messageId: current.messageId,
          threadId: current.id,
          sideConversationId: current.sideConversationId,
          sideParentMessageId: current.sideParentMessageId,
          sideMeta: current.sideMeta,
          priorTurns: current.replies.map(({ role, text }) => ({ role, text })),
        },
        text => onPartial?.(splitSummaryReply(text, includeSummary).text)
      );

      if (!result.ok || !result.reply) {
        const live = threads.find(t => t.id === thread.id);
        if (live?.replies.includes(pending)) {
          live.replies = live.replies.filter(reply => reply !== pending);
          sidebar.setThreads(threads);
        }
        return { ok: false, error: result.error || "No reply received. Try again." };
      }
      pendingReplies.delete(pending);
      const answer = result.reply ? splitSummaryReply(result.reply, includeSummary) : undefined;
      if (answer) result.reply = answer.text;

      if (result.ok && result.reply) {
        const i = threads.findIndex((t) => t.id === thread.id);
        if (i >= 0) {
          threads[i] = {
            ...threads[i],
            sideConversationId:
              result.sideConversationId ?? threads[i].sideConversationId,
            sideParentMessageId:
              result.sideParentMessageId ?? threads[i].sideParentMessageId,
            sideMeta: result.sideMeta ?? threads[i].sideMeta,
            replies: [
              ...threads[i].replies,
              { role: "assistant", text: result.reply, summary: answer?.summary, ts: Date.now() },
            ],
          };
          try {
            await persist();
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
          sidebar.setThreads(threads);
        }
      }
      return result;
    },
  }, { dockFixups: adapter.dockFixups });

  sidebar.setAppearance(appearance);
  sidebar.setAnswerLength(answerLength);
  sidebar.setSummaryEnabled(summaryEnabled);
  sidebar.setThreads(threads);
  const onPreferencesChanged = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName !== "local") return;
    if (changes[ANSWER_LENGTH_KEY]) {
      answerLength = normalizeAnswerLength(changes[ANSWER_LENGTH_KEY].newValue);
      sidebar.setAnswerLength(answerLength);
    }
    if (changes[SUMMARY_ENABLED_KEY]) {
      summaryEnabled = changes[SUMMARY_ENABLED_KEY].newValue === true;
      sidebar.setSummaryEnabled(summaryEnabled);
    }
  };
  chrome.storage.onChanged.addListener(onPreferencesChanged);

  const registerMessage = (el: HTMLElement) => {
    const messageId = adapter.getMessageId(el);
    messageEls.set(messageId, el);
    if (adapter.isMessageComplete(el)) {
      pendingReady.delete(el);
      applyToMessage(el, messageId);
    } else if (!pendingReady.has(el)) {
      pendingReady.set(el, { messageId, since: Date.now() });
    }
  };

  const syncLiveMessages = (): boolean => {
    const live = adapter.getMessageContainers();
    for (const [id, el] of [...messageEls]) {
      if (!el.isConnected || !live.includes(el)) messageEls.delete(id);
    }
    let changed = rematchOrphanThreads(live);
    for (const el of live) {
      const messageId = adapter.getMessageId(el);
      const prev = messageEls.get(messageId);
      messageEls.set(messageId, el);
      if (!adapter.isMessageComplete(el)) {
        if (!pendingReady.has(el)) {
          pendingReady.set(el, { messageId, since: Date.now() });
        }
        continue;
      }
      pendingReady.delete(el);
      if (prev !== el || messageNeedsMarks(el, messageId)) {
        if (applyToMessage(el, messageId)) changed = true;
      }
    }
    return changed;
  };

  const processPendingReady = () => {
    const now = Date.now();
    for (const [el, { messageId, since }] of pendingReady) {
      if (!el.isConnected) {
        pendingReady.delete(el);
      } else if (adapter.isMessageComplete(el)) {
        pendingReady.delete(el);
        applyToMessage(el, messageId);
      } else if (now - since > READY_TIMEOUT_MS) {
        pendingReady.delete(el);
        log.warn(
          `Message ${messageId} still looks like it is streaming after ${
            READY_TIMEOUT_MS / 60_000
          } min; skipping highlight restore for it.`
        );
      }
    }
  };

  const onAsk = async (anchor: SelectionAnchor) => {
    if (!isExtensionAlive()) {
      markDead();
      log.warn(EXTENSION_RELOAD_MSG);
      return;
    }
    const messageId = adapter.getMessageId(anchor.messageRoot);
    messageEls.set(messageId, anchor.messageRoot);

    if (!anchor.messageRoot.dataset.aiHelperRaw) {
      anchor.messageRoot.dataset.aiHelperRaw = getPlainText(
        anchor.messageRoot
      );
    }

    const overlapping = threads.find(
      (t) =>
        t.messageId === messageId &&
        !(anchor.end <= t.anchorStart || anchor.start >= t.anchorEnd)
    );
    if (overlapping) {
      sidebar.focusThread(overlapping.id);
      return;
    }

    const thread: Thread = {
      id: createId(),
      messageId,
      anchorStart: anchor.start,
      anchorEnd: anchor.end,
      quotedText: anchor.quotedText,
      replies: [],
    };
    // Keep the draft in memory + UI only; persist happens on first send.
    threads = [...threads, thread];
    sidebar.setThreads(threads);
    sidebar.focusThread(thread.id);
    refreshHighlights();
  };

  const detachSelection = attachSelectionHandler(
    () => adapter.getMessageContainers(),
    (anchor) => {
      void onAsk(anchor);
    },
    adapter.getMessageRootForNode?.bind(adapter),
    adapter.selectionStrategy ?? "native"
  );

  const stopObserving = adapter.onNewMessage((el) => registerMessage(el));
  void removeLegacyKeys(adapter.siteId);

  const onConversationChange = async (next: string) => {
    log.debug(`Conversation changed: "${conversationId}" -> "${next}"`);
    const previous = conversationId;
    const drafts = threads.filter((t) => t.replies.length === 0);
    conversationId = next;
    const token = ++loadToken;
    const presentMessageIds = new Set(
      adapter.getMessageContainers().map((el) => adapter.getMessageId(el))
    );
    // A brand-new chat starts on "/" and gets its /c/<id> URL mid-reply; carry
    // over highlights made before that, but only for messages still on screen.
    const anonToReal = previous.startsWith("anon-") && !next.startsWith("anon-");
    const loaded =
      anonToReal
        ? await migrateThreads(
            adapter.siteId,
            previous,
            next,
            presentMessageIds
          ).catch((err) => {
            log.warn(
              "Could not move new-chat highlights:",
              err instanceof Error ? err.message : err
            );
            return loadThreads(adapter.siteId, next);
          })
        : await loadThreads(adapter.siteId, next);
    if (token !== loadToken || dead) return;
    const persisted = withReplies(loaded);
    // Unsent drafts aren't in storage; keep them across the anon→real URL
    // handoff when their message is still on screen. Drop them on any other
    // conversation switch.
    const keepDrafts = anonToReal
      ? drafts.filter((t) => presentMessageIds.has(t.messageId))
      : [];
    const known = new Set(persisted.map((t) => t.id));
    threads = [
      ...persisted,
      ...keepDrafts.filter((t) => !known.has(t.id)),
    ];
    messageEls.clear();
    pendingReady.clear();
    sidebar.setThreads(threads);
    for (const el of adapter.getMessageContainers()) {
      registerMessage(el);
    }
  };

  // Single watcher for SPA navigation and host re-renders (no History API hooks
  // are available from the isolated world, so a cheap tick is the reliable option).
  const tick = setInterval(() => {
    if (dead || !isExtensionAlive()) {
      markDead();
      clearInterval(tick);
      return;
    }
    adapter.reconcile?.();
    sidebar.ensureMounted();
    const next = adapter.getConversationId();
    if (next !== conversationId) {
      void onConversationChange(next);
    } else {
      const changed = syncLiveMessages();
      if (changed) {
        sidebar.setThreads(threads);
        void persist().catch((err) => {
          log.warn(
            "could not save rematched threads:",
            err instanceof Error ? err.message : err
          );
        });
      }
    }
    if (pendingReady.size) processPendingReady();
  }, TICK_MS);

  const unregisterDiagnostics = registerDiagnostics({
    adapter,
    getConversationId: () => conversationId,
    getThreadCount: () => threads.length,
    getRegisteredMessageCount: () => messageEls.size,
    getPendingCount: () => pendingReady.size,
    isSidebarMounted: () => sidebar.isMounted(),
    describeSidebar: () => sidebar.describe(),
    isDead: () => dead,
  });

  log.info(
    `Engine started for site="${adapter.siteId}" conversation="${conversationId}" (${threads.length} threads loaded)`
  );

  return () => {
    detachSelection();
    stopObserving();
    clearInterval(tick);
    unregisterDiagnostics();
    disposeUnderlines();
    sidebar.destroy();
    chrome.storage.onChanged.removeListener(onPreferencesChanged);
  };
}
