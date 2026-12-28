import type {
  AskFollowUpRequest,
  AskFollowUpResponse,
  HighlightStyle,
  Thread,
  UiAppearance,
  AnswerLength,
  ImageAttachment,
} from "./types";
import { DEFAULT_UI_APPEARANCE, DEFAULT_ANSWER_LENGTH, normalizeAnswerLength } from "./types";
import { prepareImage, MAX_IMAGES } from "./images";
import { DEFAULT_TEXT_SIZE, TEXT_SIZE_OPTIONS, normalizeTextSize } from "./types";
import { loadTextSize, saveTextSize, TEXT_SIZE_KEY } from "./storage";
import { formatReplyHtml } from "./text-clean";
import { fetchAccessTokenFromPage } from "./chatgpt-auth";
import { completeViaChatGptSession } from "../background/chatgpt-session";
import { completeViaClaudeSession } from "../background/claude-session";
import { completeViaGeminiSession } from "../background/gemini-session";
import { setHtml } from "./html";
import {
  SIDEBAR_HOST_ID,
  SIDEBAR_KEY_EVENT,
} from "./input-guard";
import { rafThrottle } from "./dom";
import {
  Dock,
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
} from "./dock";
import { loadSidebarWidth, saveSidebarWidth } from "./storage";
import { StreamSmoother } from "./stream-smoother";
import { createLogger } from "./log";
import { hexToRgba } from "./anchor";
import { SUMMARY_MIN_WORDS } from "./summary";

const log = createLogger("sidebar");

export const HOST_ID = SIDEBAR_HOST_ID;
const COMPOSER_MAX_HEIGHT = 200;
/** Within this many px of the bottom counts as "following" the conversation. */
const STICK_TO_BOTTOM_PX = 48;
const FONT_STACK = `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`;
const MONO_STACK = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
const HIGHLIGHT_COLOR_PRESETS = [
  "#c9a227",
  "#eab308",
  "#22c55e",
  "#3b82f6",
  "#ec4899",
  "#f97316",
] as const;

const GEAR_ICON = `<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3h5l.6 2.6 1.3.8 2.6-.8 2.5 4.3-2 1.8v1.6l2 1.8-2.5 4.3-2.6-.8-1.3.8-.6 2.6h-5l-.6-2.6-1.3-.8-2.6.8L2.5 15l2-1.8v-1.6l-2-1.8L5 5.5l2.6.8 1.3-.8Z"/><circle cx="12" cy="12.3" r="3.1"/></svg>`;

const ANSWER_LENGTH_OPTIONS: { value: AnswerLength; label: string; description: string }[] = [
  { value: "short", label: "Short", description: "Clear and specific. Just the answer and essential steps." },
  { value: "medium", label: "Medium", description: "A balanced explanation with key steps and a useful example." },
  { value: "detailed", label: "Detailed", description: "More depth, step-by-step reasoning, and helpful examples." },
];

export interface SidebarCallbacks {
  onFocusThread: (threadId: string) => void;
  onDeleteThread: (threadId: string) => void | Promise<void>;
  onSend: (
    thread: Thread,
    question: string,
    onPartial?: (text: string) => void,
    images?: ImageAttachment[]
  ) => Promise<{ ok: boolean; reply?: string; error?: string }>;
  onAppearanceChange: (appearance: UiAppearance) => void | Promise<void>;
  onAnswerLengthChange: (length: AnswerLength) => void | Promise<void>;
  onSummaryChange: (enabled: boolean) => void | Promise<void>;
}

export interface SidebarOptions {
  /** Extra page CSS so a site's fixed chrome respects the docked panel. */
  dockFixups?: readonly string[];
}

const SEND_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const BACK_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const TRASH_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg>`;

const STYLES = `
.msg { min-width: 0; flex-shrink: 0; }
.body { min-width: 0; }
.body h1, .body h2, .body h3, .body h4, .body h5, .body h6 { line-height: 1.35; margin: 1em 0 .5em; font-size: 1.15em; }
.body table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: .75em 0; }
.body th, .body td { border: 1px solid var(--border-strong); padding: .5em .7em; min-width: 70px; text-align: start; }
.body th { background: var(--bg-muted); font-weight: 650; }
.body a { color: var(--accent); text-decoration: underline; }
.body hr { border: 0; border-top: 1px solid var(--border); margin: 1em 0; }
.body blockquote { padding: .6em .8em; background: var(--bg-muted); border-radius: 6px; }
.body input[type=checkbox] { pointer-events: none; }
.hljs-keyword, .hljs-selector-tag, .hljs-literal { color: #c792ea; }
.hljs-string, .hljs-attr, .hljs-addition { color: #c3e88d; }
.hljs-number, .hljs-symbol, .hljs-bullet { color: #f78c6c; }
.hljs-comment, .hljs-quote { color: #a0a9bb; font-style: italic; }
.hljs-title, .hljs-function, .hljs-built_in { color: #82aaff; }
.hljs-type, .hljs-variable, .hljs-attribute { color: #ffcb6b; }
.hljs-meta, .hljs-name, .hljs-tag { color: #89ddff; }
.code-block { min-width: 0; max-width: 100%; }
.view.file-hover::after {
  content: "Drop pictures here";
  position: absolute; inset: 8px; z-index: 10; pointer-events: none;
  display: grid; place-items: center; border-radius: 14px;
  border: 2px dashed var(--accent); color: var(--text);
  background: color-mix(in srgb, var(--bg-elevated) 94%, transparent);
  font-size: 16px; font-weight: 600;
}
.image-previews { display: flex; gap: 8px; flex-wrap: wrap; }
.image-preview { position: relative; margin: 4px 0; }
.image-preview img { width: 64px; height: 64px; object-fit: contain; border-radius: 8px; background: var(--bg-muted); }
.image-preview button { position: absolute; top: 0; right: 0; background: var(--bg-elevated); color: var(--text); border: 1px solid var(--border-strong); border-radius: 50%; cursor: pointer; }
.sent-picture { display: block; max-width: min(200px, 100%); margin-top: 8px; border-radius: 8px; }
.attach-picture { flex: 0 0 auto; border: 0; background: transparent; color: var(--text); font: 24px/1 ${FONT_STACK}; cursor: pointer; padding: 6px; }
.attach-picture:disabled { opacity: .4; cursor: default; }
.text-size-preview { font-size: var(--reply-text-size, 15px); }
/* Seven native range stops; visual ticks never intercept dragging. */
.text-size-scale, .text-size-endpoints { display:flex; justify-content:space-between; align-items:baseline; color:var(--text-muted); }
.text-size-scale { padding: 8px 12px 0; }
.text-size-scale span:nth-child(1) { font-size:12px; }
.text-size-scale span:nth-child(2) { font-size:18px; }
.text-size-scale span:nth-child(3) { font-size:26px; }
.text-size-track { position:relative; margin: 0 0 4px; height:34px; }
.text-size-ticks { position:absolute; inset:12px 12px auto; display:flex; justify-content:space-between; pointer-events:none; }
.text-size-ticks span { width:2px; height:10px; background:var(--border-strong); }
.text-size-ticks .default-tick { background:var(--accent); }
#sidebar-text-size { appearance:none; -webkit-appearance:none; position:absolute; inset:0; margin:0; width:100%; height:34px; background:transparent; cursor:pointer; }
#sidebar-text-size::-webkit-slider-runnable-track { height:3px; background:linear-gradient(to right,var(--accent) var(--range-progress),var(--border-strong) var(--range-progress)); border-radius:3px; }
#sidebar-text-size::-webkit-slider-thumb { appearance:none; -webkit-appearance:none; width:24px; height:24px; margin-top:-10px; background:var(--bg-elevated); border:2px solid var(--accent); border-radius:50%; box-shadow:0 2px 5px var(--shadow); }
#sidebar-text-size:focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:6px; }
.text-size-endpoints { padding:0 10px; font-size:11px; }
.text-size-settings output { display:block; text-align:center; font-size:12px; color:var(--text-secondary); margin-top:8px; }
.writing-card { max-width:100%; min-width:0; background:var(--bg-muted); border:1px solid var(--border-strong); border-radius:14px; margin:12px 0; overflow:hidden; }
.writing-title { color:var(--text-muted); font-size:.85em; padding:12px 14px 8px; }
.writing-content { padding:4px 14px 14px; }
.writing-content > :first-child { margin-top:0; }
.writing-content > :last-child { margin-bottom:0; }


:host {
  all: initial;
  --bg: #f7f7f5;
  --bg-elevated: #ffffff;
  --bg-muted: #ecece8;
  --bg-hover: #f3f3f0;
  --text: #1a1a1a;
  --text-secondary: #333333;
  --text-muted: #777777;
  --border: #e6e6e1;
  --border-strong: #d6d6d0;
  --accent: #3b82f6;
  --accent-soft: #93b9fc;
  --accent-ring: rgba(59, 130, 246, 0.2);
  --quote-bg: #e4eeff;
  --danger: #a33;
  --danger-bg: #f5eaea;
  --fab-bg: #0d0d0d;
  --fab-bg-hover: #2f2f2f;
  --fab-fg: #ffffff;
  --fab-border: rgba(255,255,255,0.18);
  --send-bg: #1a1a1a;
  --send-fg: #ffffff;
  --shadow: rgba(0,0,0,0.08);
  --code-inline-bg: #ecece8;
  --stream-dot: #1a1a1a;
  --live: #9a7b12;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #1c1c1e;
    --bg-elevated: #2a2a2c;
    --bg-muted: #3a3a3c;
    --bg-hover: #323234;
    --text: #f2f2f2;
    --text-secondary: #d8d8d8;
    --text-muted: #9a9a9a;
    --border: #3a3a3c;
    --border-strong: #4a4a4c;
    --quote-bg: rgba(59, 130, 246, 0.14);
    --danger: #f07178;
    --danger-bg: rgba(240, 113, 120, 0.14);
    --fab-bg: #2a2a2c;
    --fab-bg-hover: #3a3a3c;
    --fab-fg: #f2f2f2;
    --fab-border: rgba(255,255,255,0.12);
    --send-bg: #f2f2f2;
    --send-fg: #1a1a1a;
    --shadow: rgba(0,0,0,0.45);
    --code-inline-bg: #3a3a3c;
    --stream-dot: #f2f2f2;
    --live: #93b9fc;
  }
}
* {
  box-sizing: border-box;
}
.fab {
  position: fixed;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 2147483647;
  width: 28px;
  height: 72px;
  padding: 0;
  border: 1px solid var(--fab-border);
  border-radius: 999px;
  background: var(--fab-bg);
  color: var(--fab-fg);
  font: 600 11px/1 ${FONT_STACK};
  cursor: pointer;
  box-shadow: 0 4px 14px var(--shadow);
  writing-mode: vertical-rl;
  text-orientation: mixed;
  letter-spacing: 0.04em;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: right 0.2s ease;
}
.fab:hover {
  background: var(--fab-bg-hover);
}
.fab.dragging {
  transition: none;
}
.panel {
  position: fixed;
  top: 0;
  right: 0;
  height: 100vh;
  width: ${SIDEBAR_DEFAULT_WIDTH}px;
  max-width: 100vw;
  background: var(--bg);
  color: var(--text);
  font-family: ${FONT_STACK};
  font-size: var(--reply-text-size, 15px);
  line-height: 1.55;
  border-left: 1px solid var(--border);
  box-shadow: -4px 0 24px var(--shadow);
  display: flex;
  flex-direction: column;
  z-index: 2147483646;
  transform: translateX(0);
  transition: transform 0.2s ease;
  pointer-events: auto;
}
.panel.docked {
  box-shadow: none;
}
.panel.collapsed {
  transform: translateX(100%);
  box-shadow: none;
  pointer-events: none;
}
.panel.dragging {
  transition: none;
  user-select: none;
}
.resizer {
  position: absolute;
  top: 0;
  left: -4px;
  width: 8px;
  height: 100%;
  cursor: col-resize;
  z-index: 3;
  touch-action: none;
}
.resizer::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 2px;
  background: transparent;
  transition: background 0.15s ease;
}
.resizer:hover::after,
.panel.dragging .resizer::after {
  background: var(--accent);
}
.view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.header {
  flex-shrink: 0;
  height: 52px;
  padding: 0 10px 0 16px;
  border-bottom: 1px solid var(--border);
  font-weight: 600;
  font-size: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.header .title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.header.thread {
  padding-left: 6px;
}
.count {
  font-weight: 500;
  font-size: 11px;
  color: var(--text-muted);
  background: var(--bg-muted);
  border-radius: 999px;
  padding: 1px 8px;
}
.icon-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  line-height: 0;
}
.icon-btn svg {
  display: block;
  flex-shrink: 0;
}
.icon-btn:hover {
  background: var(--bg-muted);
}
.list,
.settings {
  flex: 1;
  overflow-y: auto;
  padding: 10px;
}
.empty {
  color: var(--text-muted);
  padding: 28px 16px;
  text-align: center;
}
.row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 10px 6px 10px 12px;
  margin-bottom: 6px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-elevated);
  cursor: pointer;
  user-select: none;
}
.row:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}
.row.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent-ring);
}
.row-main {
  flex: 1;
  min-width: 0;
}
.quote {
  font-style: italic;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  border-left: 3px solid var(--accent-soft);
  padding-left: 8px;
}
.preview {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.preview .live {
  color: var(--live);
}
.delete-thread:hover {
  color: var(--danger);
  background: var(--danger-bg);
}
.delete-confirmation {
  width: min(360px, calc(100vw - 32px));
  padding: 22px;
  border: 1px solid var(--border-strong);
  border-radius: 14px;
  background: var(--bg-elevated);
  color: var(--text);
  font: 14px/1.5 ${FONT_STACK};
  box-shadow: 0 12px 40px var(--shadow);
}
.delete-confirmation::backdrop {
  background: rgba(0, 0, 0, 0.4);
}
.delete-confirmation h2 {
  margin: 0 0 8px;
  font-size: 18px;
}
.delete-confirmation p {
  margin: 0;
  color: var(--text-secondary);
}
.delete-confirmation-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}
.delete-confirmation button {
  padding: 8px 14px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--bg-muted);
  color: var(--text);
  font: 600 13px/1.4 ${FONT_STACK};
  cursor: pointer;
}
.delete-confirmation button:hover {
  background: var(--bg-hover);
}
.delete-confirmation button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.delete-confirmation .confirm-delete {
  background: var(--danger-bg);
  color: var(--danger);
  border-color: var(--danger);
}
.reply-summary {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 0.95em;
}
.summary-title { font-weight: 600; margin: 0 0 6px; }
.reply-summary ul { margin: 0; padding-left: 18px; }
.reply-summary li + li { margin-top: 5px; }
.summary-control { margin-top: 18px; }
.quote-block {
  flex-shrink: 0;
  margin: 12px 14px 0;
  padding: 8px 10px 8px 12px;
  border-left: 3px solid var(--accent-soft);
  background: var(--quote-bg);
  border-radius: 0 8px 8px 0;
  color: var(--text-secondary);
  font-style: italic;
  cursor: pointer;
  max-height: 30vh;
  overflow-y: auto;
}
.quote-block .quote-text {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.quote-block.open .quote-text {
  display: block;
}
.messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 14px 8px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.hint {
  margin: auto 0;
  text-align: center;
  color: var(--text-muted);
}
.msg {
  flex-shrink: 0;
  min-width: 0;
  max-width: 100%;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.msg.user {
  align-self: flex-end;
  max-width: 85%;
  background: var(--bg-muted);
  border-radius: 18px;
  padding: 8px 14px;
  white-space: pre-wrap;
}
.msg.assistant {
  align-self: stretch;
}
.body > :first-child {
  margin-top: 0;
}
.body > :last-child {
  margin-bottom: 0;
}
.body p {
  margin: 0 0 8px;
}
.body p.h {
  font-weight: 650;
  font-size: 14px;
  margin-top: 12px;
}
.body ul,
.body ol {
  margin: 0 0 8px;
  padding-left: 20px;
}
.body li {
  margin: 2px 0;
}
.body strong {
  font-weight: 650;
}
.body em {
  font-style: italic;
}
.body blockquote {
  margin: 0 0 8px;
  padding-left: 10px;
  border-left: 3px solid var(--border-strong);
  color: var(--text-muted);
}
.body code {
  font-family: ${MONO_STACK};
  font-size: 0.9em;
  background: var(--code-inline-bg);
  border-radius: 4px;
  padding: 1px 4px;
}
.code-block {
  margin: 0 0 8px;
  border-radius: 8px;
  overflow: hidden;
  background: #1e1e1e;
}
.code-lang {
  font: 500 11px/1 ${FONT_STACK};
  color: #b8b8b8;
  background: #2b2b2b;
  padding: 6px 10px;
}
.code-block pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.math-display {
  display: block;
  overflow-x: auto;
  padding: 8px 0;
  max-width: 100%;
}
.math-inline, .math-display {
  overflow-wrap: normal;
  word-break: normal;
}
.code-block code {
  background: none;
  padding: 0;
  color: #f2f2f2;
  font-size: 0.9em;
  line-height: 1.5;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
}
.msg.streaming .body > p:last-child::after,
.msg.streaming .body > ul:last-child li:last-child::after,
.msg.streaming .body > ol:last-child li:last-child::after {
  content: "";
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-left: 4px;
  border-radius: 50%;
  background: var(--stream-dot);
  vertical-align: middle;
  animation: pulse 1s ease-in-out infinite;
}
.typing {
  display: inline-flex;
  gap: 4px;
  padding: 6px 0;
}
.typing span {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  animation: bounce 1.2s ease-in-out infinite;
}
.typing span:nth-child(2) { animation-delay: 0.15s; }
.typing span:nth-child(3) { animation-delay: 0.3s; }
@keyframes pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.35; transform: scale(0.8); }
}
@keyframes bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.5; }
  30% { transform: translateY(-4px); opacity: 1; }
}
.footer {
  flex-shrink: 0;
  padding: 8px 12px 12px;
}
.status {
  font-size: 11.5px;
  color: var(--danger);
  margin: 0 4px 6px;
}
.status:empty {
  display: none;
}
.status.waiting {
  color: var(--text-muted);
}
.composer {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  padding: 6px 6px 6px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 18px;
  background: var(--bg-elevated);
  box-shadow: 0 1px 4px var(--shadow);
}
.composer:focus-within {
  border-color: var(--accent);
}
.composer textarea {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  padding: 6px 0;
  font: inherit;
  line-height: 1.45;
  background: transparent;
  color: var(--text);
  resize: none;
  overflow-y: hidden;
  max-height: ${COMPOSER_MAX_HEIGHT}px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.send {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 50%;
  background: var(--send-bg);
  color: var(--send-fg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.send.idle {
  opacity: 0.35;
}
.send:disabled {
  cursor: default;
}
.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, var(--send-fg) 35%, transparent);
  border-top-color: var(--send-fg);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.settings-section {
  margin-bottom: 18px;
}
.settings-heading {
  font-size: 14px;
  font-weight: 650;
  color: var(--text);
  margin: 0 0 14px;
}
.settings-divider {
  height: 1px;
  background: var(--border);
  margin: 22px 0;
}
.settings-hint.answer-description {
  min-height: 36px;
  margin: 10px 0 6px;
  color: var(--text-secondary);
}
.settings-hint.answer-status {
  min-height: 18px;
  margin: 0;
}
.answer-status.error { color: var(--danger); }
.style-btn:disabled { opacity: 0.65; cursor: default; }
.style-btn:not(.active):not(:disabled):hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}
.style-btn:focus-visible, .icon-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.settings-label {
  display: block;
  font-weight: 600;
  font-size: 12px;
  margin-bottom: 8px;
  color: var(--text-secondary);
}
.settings-hint {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0 0 10px;
}
.color-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.color-swatches {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.swatch {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  border: 2px solid transparent;
  cursor: pointer;
  padding: 0;
}
.swatch.active {
  border-color: var(--text);
  box-shadow: 0 0 0 2px var(--bg);
}
.color-picker {
  width: 36px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-elevated);
  cursor: pointer;
}
.style-toggle {
  display: flex;
  gap: 6px;
}
.style-btn {
  flex: 1;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text);
  border-radius: 10px;
  padding: 10px 8px;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.style-btn.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent-ring);
  background: var(--quote-bg);
}
.preview-mark {
  display: inline;
  border-radius: 2px;
  cursor: default;
}
.preview-mark.classic {
  background: var(--preview-fill, rgba(59, 130, 246, 0.45));
}
.preview-mark.underline {
  background-color: transparent;
  background-image: linear-gradient(var(--accent), var(--accent));
  background-repeat: no-repeat;
  background-size: 100% 2px;
  background-position: 0 calc(100% - 1px);
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
  padding: 0;
  text-decoration: none;
}
@media (prefers-reduced-motion: reduce) {
  .panel, .fab, .resizer::after { transition: none; }
  .typing span, .spinner, .msg.streaming .body > *::after { animation: none; }
}
`;

/** Plain one-line preview of a reply for the thread list. */
function previewText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " [code] ")
    .replace(/^ {0,3}:::writing[^\n]*(?:\n|$)/gm, "")
    .replace(/^ {0,3}:::[ \t]*$/gm, "")
    .replace(/[`*#>_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export class Sidebar {
  private host: HTMLElement;
  private shadow: ShadowRoot;
  private panel!: HTMLElement;
  private fab!: HTMLButtonElement;
  private viewEl!: HTMLElement;
  private threads: Thread[] = [];
  /** Thread shown in the full-height chat view; null shows the list. */
  private openId: string | null = null;
  /** Unsent composer text per thread, so re-renders don't wipe it. */
  private imageDrafts = new Map<string, ImageAttachment[]>();
  private readingImages = false;
  private textSize: number = DEFAULT_TEXT_SIZE;
  private textSizeError = "";
  private textSizeSaving = 0;
  private textSizeSave: Promise<void> = Promise.resolve();
  private drafts = new Map<string, string>();
  /** Thread ids currently waiting on a reply. */
  private sending = new Set<string>();
  /** When each in-flight send started; its stored reply stays hidden until the reveal finishes. */
  private sendStarted = new Map<string, number>();
  /** Last send error per thread, cleared on the next successful attempt. */
  private errors = new Map<string, string>();
  /** Streamed text currently on screen, so it survives a full rebuild. */
  private partials = new Map<string, string>();
  private openQuote = false;
  private activeId: string | null = null;
  /** Settings screen can be opened from the list or current thread. */
  private settingsOpen = false;
  private answerLength: AnswerLength = DEFAULT_ANSWER_LENGTH;
  private answerLengthSaving = false;
  private answerLengthError = "";
  private summaryEnabled = false;
  private summarySaving = false;
  private summaryError = "";
  private dismissDeleteConfirmation: (() => void) | null = null;
  private composerFocusRequest = 0;
  private readonly cancelComposerFocus = () => { this.composerFocusRequest++; };
  private readonly onResize = () => this.applyLayout();
  private readonly onEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing || this.collapsed) return;
    event.preventDefault();
    if (this.dismissDeleteConfirmation) {
      event.stopImmediatePropagation();
      this.dismissDeleteConfirmation();
      return;
    }
    this.setCollapsed(true);
    this.fab.focus({ preventScroll: true });
  };
  private appearance: UiAppearance = { ...DEFAULT_UI_APPEARANCE };
  /** Start collapsed so we don't cover the site's chrome until needed. */
  private collapsed = true;
  /** Width the user chose; the applied width is this clamped to the viewport. */
  private preferredWidth = SIDEBAR_DEFAULT_WIDTH;
  private width = SIDEBAR_DEFAULT_WIDTH;
  private dock: Dock;
  private callbacks: SidebarCallbacks;

  constructor(callbacks: SidebarCallbacks, options: SidebarOptions = {}) {
    this.callbacks = callbacks;
    this.dock = new Dock(options.dockFixups ?? []);

    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
    }
    // Lives on <html>, not <body>: a docked <body> contains fixed descendants.
    document.documentElement.appendChild(host);
    this.host = host;
    this.shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    for (const type of [
      "pointerdown",
      "pointerup",
      "mousedown",
      "mouseup",
      "click",
      "beforeinput",
      "input",
      "paste",
      "cut",
      "copy",
      "compositionstart",
      "compositionend",
    ] as const) {
      this.shadow.addEventListener(type, (event) => event.stopPropagation());
    }
    this.renderShell();
    void loadTextSize().then(size => this.setTextSize(size));
    chrome.storage?.onChanged?.addListener(this.onTextSizeChanged);
    this.applyAppearanceVars();
    this.applyLayout();

    void loadSidebarWidth().then((saved) => {
      if (saved == null) return;
      this.preferredWidth = saved;
      this.applyLayout();
    });
    window.addEventListener("resize", this.onResize);
    // The window input guard forwards textarea keys through SIDEBAR_KEY_EVENT.
    window.addEventListener("keydown", this.onEscape, true);
    window.addEventListener("pointerdown", this.cancelComposerFocus, true);
  }

  /** Re-append the host if the page's own rendering removed it. */
  ensureMounted(): void {
    this.dock.reassert();
    if (this.host.isConnected) return;
    log.debug("Sidebar host was removed by the page; re-attaching");
    document.documentElement.appendChild(this.host);
  }

  isMounted(): boolean {
    return this.host.isConnected;
  }

  destroy(): void {
    chrome.storage?.onChanged?.removeListener(this.onTextSizeChanged);

    this.cancelComposerFocus();
    window.removeEventListener("pointerdown", this.cancelComposerFocus, true);
    this.dismissDeleteConfirmation?.();
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("keydown", this.onEscape, true);
    this.dock.apply(false, this.width);
    this.host.remove();
  }

  describe(): Record<string, unknown> {
    return {
      collapsed: this.collapsed,
      view: this.settingsOpen ? "settings" : this.openId ? "thread" : "list",
      preferredWidth: this.preferredWidth,
      appearance: this.appearance,
      answerLength: this.answerLength,
      summaryEnabled: this.summaryEnabled,
      textSize: this.textSize,
      hostParent: this.host.parentElement?.tagName.toLowerCase() ?? null,
      panelRect: this.panel.getBoundingClientRect().toJSON(),
      ...this.dock.describe(),
    };
  }

  setAppearance(appearance: UiAppearance): void {
    this.appearance = { ...appearance };
    this.applyAppearanceVars();
    if (this.settingsOpen) this.render();
  }

  setAnswerLength(length: AnswerLength): void {
    this.answerLength = normalizeAnswerLength(length);
    if (this.settingsOpen) this.render();
  }

  setSummaryEnabled(enabled: boolean): void {
    this.summaryEnabled = enabled === true;
    if (this.settingsOpen) this.render();
  }

  private focusComposer(): void {
    const id = this.openId;
    const request = ++this.composerFocusRequest;
    const focus = () => {
      if (request !== this.composerFocusRequest || !this.host.isConnected ||
          this.collapsed || this.settingsOpen || this.dismissDeleteConfirmation ||
          this.openId !== id || !id) return;
      const input = this.composerFor(id);
      if (input && !input.readOnly && this.shadow.activeElement !== input) {
        input.focus({ preventScroll: true });
      }
    };
    focus();
    requestAnimationFrame(focus);
    // Host click handlers and the panel's 200ms opening animation can take
    // focus back after the first frame. Recheck once each has settled, unless
    // the user has clicked somewhere else or opened a confirmation dialog.
    window.setTimeout(focus, 0);
    window.setTimeout(focus, 250);
  }

  private applyAppearanceVars(): void {
    const color = this.appearance.highlightColor;
    this.host.style.setProperty("--accent", color);
    this.host.style.setProperty("--accent-soft", hexToRgba(color, 0.75));
    this.host.style.setProperty("--accent-ring", hexToRgba(color, 0.22));
    this.host.style.setProperty("--preview-fill", hexToRgba(color, 0.45));
    this.host.style.setProperty("--live", color);
    // Quote tint tracks the chosen highlight color in both themes.
    this.host.style.setProperty("--quote-bg", hexToRgba(color, 0.14));
  }

  setThreads(threads: Thread[]): void {
    this.threads = threads;
    for (const id of this.imageDrafts.keys()) {
      if (!threads.some(thread => thread.id === id) && !this.sending.has(id)) this.imageDrafts.delete(id);
    }
    if (this.openId && !threads.some((t) => t.id === this.openId)) {
      this.openId = null;
    }
    this.render();
  }

  focusThread(threadId: string): void {
    this.settingsOpen = false;
    if (this.openId && this.openId !== threadId) {
      this.discardOpenDraftIfEmpty();
    }
    if (this.openId !== threadId) this.openQuote = false;
    this.openId = threadId;
    this.activeId = threadId;
    this.setCollapsed(false);
    this.render();
    this.focusComposer();
  }

  private openThread(threadId: string): void {
    this.settingsOpen = false;
    if (this.openId && this.openId !== threadId) {
      this.discardOpenDraftIfEmpty();
    }
    this.openQuote = false;
    this.openId = threadId;
    this.activeId = threadId;
    this.callbacks.onFocusThread(threadId);
    this.render();
    this.focusComposer();
  }

  private showList(): void {
    this.discardOpenDraftIfEmpty();
    this.settingsOpen = false;
    this.openId = null;
    this.render();
  }

  private openSettings(): void {
    this.settingsOpen = true;
    this.setCollapsed(false);
    this.render();
  }

  private closeSettings(): void {
    this.settingsOpen = false;
    this.render();
    this.focusComposer();
  }

  private async updateAnswerLength(length: AnswerLength): Promise<void> {
    if (this.answerLengthSaving || length === this.answerLength) return;
    const previous = this.answerLength;
    this.answerLength = length;
    this.answerLengthSaving = true;
    this.answerLengthError = "";
    this.render();
    try {
      await this.callbacks.onAnswerLengthChange(length);
    } catch (err) {
      this.answerLength = previous;
      this.answerLengthError = "Could not save. Please try again.";
      log.warn("could not save answer length:", err);
    } finally {
      this.answerLengthSaving = false;
      this.render();
      if (this.settingsOpen) {
        this.viewEl.querySelector<HTMLButtonElement>(`[data-answer-length="${length}"]`)?.focus({ preventScroll: true });
      }
    }
  }

  private buildSettingsButton(): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "icon-btn";
    button.title = "Settings";
    button.setAttribute("aria-label", "Settings");
    setHtml(button, GEAR_ICON);
    button.addEventListener("click", () => this.openSettings());
    return button;
  }

  private async updateSummary(enabled: boolean): Promise<void> {
    if (this.summarySaving || enabled === this.summaryEnabled) return;
    const previous = this.summaryEnabled;
    this.summaryEnabled = enabled;
    this.summarySaving = true;
    this.summaryError = "";
    this.render();
    try {
      await this.callbacks.onSummaryChange(enabled);
    } catch (err) {
      this.summaryEnabled = previous;
      this.summaryError = "Could not save. Please try again.";
      log.warn("could not save summary preference:", err);
    } finally {
      this.summarySaving = false;
      this.render();
      if (this.settingsOpen) this.viewEl.querySelector<HTMLButtonElement>(`[data-summary-enabled="${enabled}"]`)?.focus({ preventScroll: true });
    }
  }

  private updateAppearance(partial: Partial<UiAppearance>): void {
    this.appearance = { ...this.appearance, ...partial };
    this.applyAppearanceVars();
    this.render();
    void this.callbacks.onAppearanceChange(this.appearance);
  }

  /**
   * Unsent highlight drafts are never persisted. Drop them as soon as the
   * user leaves the thread (back to list or opening another thread).
   */
  private discardOpenDraftIfEmpty(): void {
    const id = this.openId;
    if (!id || this.sending.has(id)) return;
    const thread = this.threads.find((t) => t.id === id);
    if (!thread || thread.replies.length > 0) return;

    this.drafts.delete(id);
    this.imageDrafts.delete(id);
    this.errors.delete(id);
    this.partials.delete(id);
    this.sendStarted.delete(id);
    if (this.activeId === id) this.activeId = null;
    this.openId = null;
    void this.callbacks.onDeleteThread(id);
  }

  private composerFor(threadId: string): HTMLTextAreaElement | null {
    return this.shadow.querySelector(
      `[data-thread-id="${CSS.escape(threadId)}"] textarea`
    ) as HTMLTextAreaElement | null;
  }

  private messagesFor(threadId: string): HTMLElement | null {
    return this.shadow.querySelector(
      `.view[data-thread-id="${CSS.escape(threadId)}"] .messages`
    ) as HTMLElement | null;
  }

  /** Update the in-flight assistant message without rebuilding the view. */
  patchAssistantReply(threadId: string, text: string): void {
    this.partials.set(threadId, text);
    const messages = this.messagesFor(threadId);
    if (!messages) return;
    const follow = isNearBottom(messages);

    let live = messages.querySelector(".msg.assistant.streaming") as HTMLElement | null;
    if (!live) {
      live = document.createElement("div");
      live.className = "msg assistant streaming";
      setHtml(live, `<div class="body"></div>`);
      messages.appendChild(live);
    }
    const body = live.querySelector(".body");
    if (body) {
      const html = text ? formatReplyHtml(text) : "";
      setHtml(
        body,
        html || `<div class="typing" aria-label="Assistant is typing"><span></span><span></span><span></span></div>`
      );
    }
    if (follow) messages.scrollTop = messages.scrollHeight;
  }

  private setCollapsed(collapsed: boolean): void {
    // Closing is temporary: retain even an unsent highlighted draft for reopening.
    if (collapsed) (this.shadow.activeElement as HTMLElement | null)?.blur();
    this.collapsed = collapsed;
    this.panel.classList.toggle("collapsed", collapsed);
    this.fab.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = collapsed ? "Open highlight threads" : "Close highlight threads";
    this.fab.title = label;
    this.fab.setAttribute("aria-label", label);
    this.applyLayout();
    if (!collapsed) this.focusComposer();
  }

  /** Sync panel width, toggle position, and page docking with current state. */
  private applyLayout(): void {
    this.width = clampSidebarWidth(this.preferredWidth);
    this.panel.style.width = `${this.width}px`;
    const docked = this.dock.apply(!this.collapsed, this.width);
    this.panel.classList.toggle("docked", docked);
    this.fab.style.right = this.collapsed
      ? "10px"
      : `${Math.min(this.width, window.innerWidth) + 10}px`;
  }

  private renderShell(): void {
    this.shadow.replaceChildren();
    const style = document.createElement("style");
    style.textContent = STYLES;
    this.shadow.appendChild(style);

    this.fab = document.createElement("button");
    this.fab.type = "button";
    this.fab.className = "fab";
    this.fab.title = "Open highlight threads";
    this.fab.setAttribute("aria-label", "Open highlight threads");
    this.fab.setAttribute("aria-expanded", "false");
    this.fab.textContent = "Threads";
    this.fab.addEventListener("click", () => this.setCollapsed(!this.collapsed));
    this.shadow.appendChild(this.fab);

    this.panel = document.createElement("div");
    this.panel.className = "panel collapsed";
    this.panel.appendChild(this.buildResizer());
    this.viewEl = document.createElement("div");
    this.viewEl.className = "view";
    this.panel.appendChild(this.viewEl);
    this.shadow.appendChild(this.panel);

  }

  private buildResizer(): HTMLElement {
    const handle = document.createElement("div");
    handle.className = "resizer";
    handle.title = "Drag to resize (double-click to reset)";
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", "Resize highlight threads panel");

    const resizeTo = rafThrottle((clientX: number) => {
      this.preferredWidth = clampSidebarWidth(window.innerWidth - clientX);
      this.applyLayout();
    });
    let dragging = false;
    const stopDrag = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      resizeTo.cancel();
      this.preferredWidth = clampSidebarWidth(window.innerWidth - e.clientX);
      this.applyLayout();
      this.panel.classList.remove("dragging");
      this.fab.classList.remove("dragging");
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      saveSidebarWidth(this.preferredWidth);
    };

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // Pointer already gone (e.g. released before the handler ran).
      }
      this.panel.classList.add("dragging");
      this.fab.classList.add("dragging");
    });
    handle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      e.stopPropagation();
      resizeTo(e.clientX);
    });
    handle.addEventListener("pointerup", stopDrag);
    handle.addEventListener("pointercancel", stopDrag);
    handle.addEventListener("dblclick", () => {
      this.preferredWidth = SIDEBAR_DEFAULT_WIDTH;
      this.applyLayout();
      saveSidebarWidth(this.preferredWidth);
    });
    return handle;
  }

  private render(): void {
    const focused = this.shadow.activeElement;
    const focusState =
      focused instanceof HTMLTextAreaElement
        ? {
            id: focused.closest("[data-thread-id]")?.getAttribute("data-thread-id") ?? undefined,
            start: focused.selectionStart,
            end: focused.selectionEnd,
          }
        : null;

    const thread =
      !this.settingsOpen && this.openId
        ? this.threads.find((t) => t.id === this.openId)
        : undefined;

    const prevMessages = this.viewEl.querySelector(".messages") as HTMLElement | null;
    const prevThreadId = this.viewEl.getAttribute("data-thread-id");
    const scrollState =
      prevMessages && prevThreadId === (thread?.id ?? null)
        ? { follow: isNearBottom(prevMessages), top: prevMessages.scrollTop }
        : null;
    const prevList = this.viewEl.querySelector(".list") as HTMLElement | null;
    const listScroll = !thread && !this.settingsOpen && prevList ? prevList.scrollTop : 0;

    const view = this.settingsOpen
      ? this.buildSettingsView()
      : thread
        ? this.buildThreadView(thread)
        : this.buildListView();
    this.viewEl.replaceWith(view);
    this.viewEl = view;

    if (thread) {
      const partial = this.partials.get(thread.id);
      if (this.sending.has(thread.id) || partial !== undefined) {
        this.patchAssistantReply(thread.id, partial ?? "");
      }
      const messages = view.querySelector(".messages") as HTMLElement | null;
      if (messages) {
        messages.scrollTop =
          !scrollState || scrollState.follow ? messages.scrollHeight : scrollState.top;
      }
    } else if (!this.settingsOpen) {
      const list = view.querySelector(".list") as HTMLElement | null;
      if (list) list.scrollTop = listScroll;
    }

    if (focusState?.id && !this.collapsed && !this.settingsOpen) {
      const input = this.composerFor(focusState.id);
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(focusState.start, focusState.end);
    }
  }

  private buildListView(): HTMLElement {
    const view = document.createElement("div");
    view.className = "view";

    const header = document.createElement("div");
    header.className = "header";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Highlight threads";
    header.appendChild(title);
    if (this.threads.length) {
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = String(this.threads.length);
      header.appendChild(count);
    }
    header.appendChild(this.buildSettingsButton());
    view.appendChild(header);

    const list = document.createElement("div");
    list.className = "list";
    view.appendChild(list);

    if (this.threads.length === 0) {
      setHtml(
        list,
        `<div class="empty">Highlight text in a reply and click “Ask about this” to start a thread.</div>`
      );
      return view;
    }

    for (const thread of this.threads) list.appendChild(this.buildRow(thread));
    return view;
  }

  private buildSettingsView(): HTMLElement {
    const view = document.createElement("div");
    view.className = "view";

    const header = document.createElement("div");
    header.className = "header thread";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "icon-btn";
    back.title = this.openId ? "Back to thread" : "Back to threads";
    back.setAttribute("aria-label", back.title);
    setHtml(back, BACK_ICON);
    back.addEventListener("click", () => this.closeSettings());
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Settings";
    header.appendChild(back);
    header.appendChild(title);
    view.appendChild(header);

    const body = document.createElement("div");
    body.className = "settings";

    const sizeSection = document.createElement("section"); sizeSection.className = "settings-section text-size-settings";
    const label = document.createElement("label"); label.textContent = "Text size"; label.htmlFor = "sidebar-text-size"; label.className = "settings-label";
    const scale = document.createElement("div"); scale.className = "text-size-scale";
    setHtml(scale, '<span>A</span><span>A</span><span>A</span>'); scale.setAttribute("aria-hidden", "true");
    const track = document.createElement("div"); track.className = "text-size-track";
    const sizes = document.createElement("input"); sizes.type = "range"; sizes.id = "sidebar-text-size";
    sizes.min = "0"; sizes.max = "6"; sizes.step = "1";
    sizes.value = String(this.textSize - TEXT_SIZE_OPTIONS[0]);
    const ticks = document.createElement("div"); ticks.className = "text-size-ticks"; ticks.setAttribute("aria-hidden", "true");
    for (const size of TEXT_SIZE_OPTIONS) {
      const tick = document.createElement("span"); if (size === DEFAULT_TEXT_SIZE) tick.className = "default-tick";
      ticks.appendChild(tick);
    }
    const output = document.createElement("output"); output.htmlFor = sizes.id;
    const sync = () => {
      const value = TEXT_SIZE_OPTIONS[Number(sizes.value)];
      output.textContent = `${value} px${value === DEFAULT_TEXT_SIZE ? " · Default" : ""}`;
      sizes.setAttribute("aria-valuetext", output.textContent);
      sizes.style.setProperty("--range-progress", `${Number(sizes.value) / 6 * 100}%`);
    };
    sync();
    sizes.addEventListener("input", () => { sync(); this.setTextSize(TEXT_SIZE_OPTIONS[Number(sizes.value)], false); });
    sizes.addEventListener("change", () => {
      const next = TEXT_SIZE_OPTIONS[Number(sizes.value)];
      this.setTextSize(next, false); sync();
      this.textSizeSaving++;
      this.textSizeSave = this.textSizeSave.catch(() => {}).then(() => saveTextSize(next));
      void this.textSizeSave.then(() => { this.textSizeError = ""; }, () => {
        this.textSizeError = "Could not save text size. Try again.";
      }).finally(() => {
        this.textSizeSaving--;
        sizeStatus.textContent = this.textSizeError || "Applies immediately. Saved automatically.";
      });
    });
    const endpoints = document.createElement("div"); endpoints.className = "text-size-endpoints";
    setHtml(endpoints, '<span>Smaller</span><span>Default</span><span>Larger</span>'); endpoints.setAttribute("aria-hidden", "true");
    const sample = document.createElement("p"); sample.className = "text-size-preview";
    sample.textContent = "A comfortable size for your sidebar replies.";
    const sizeStatus = document.createElement("p"); sizeStatus.className = "settings-hint"; sizeStatus.setAttribute("role", "status");
    sizeStatus.textContent = this.textSizeError || "Applies immediately. Saved automatically.";
    track.append(ticks, sizes);
    sizeSection.append(label, scale, track, endpoints, output, sample, sizeStatus);
    const answers = document.createElement("section");
    answers.className = "settings-section";
    setHtml(answers,
      `<h2 class="settings-heading">Answers</h2>
       <div class="settings-label" id="answer-length-label">Answer length</div>
       <p class="settings-hint">Choose how much detail you want in sidebar replies.</p>`);
    const lengths = document.createElement("div");
    lengths.className = "style-toggle";
    lengths.setAttribute("role", "group");
    lengths.setAttribute("aria-labelledby", "answer-length-label");
    for (const option of ANSWER_LENGTH_OPTIONS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "style-btn";
      button.dataset.answerLength = option.value;
      button.textContent = option.label;
      button.title = option.description;
      button.setAttribute("aria-pressed", String(option.value === this.answerLength));
      button.setAttribute("aria-describedby", "answer-length-description");
      button.disabled = this.answerLengthSaving;
      if (option.value === this.answerLength) button.classList.add("active");
      button.addEventListener("click", () => void this.updateAnswerLength(option.value));
      lengths.appendChild(button);
    }
    answers.appendChild(lengths);
    const description = document.createElement("p");
    description.id = "answer-length-description";
    description.className = "settings-hint answer-description";
    description.textContent = ANSWER_LENGTH_OPTIONS.find(option => option.value === this.answerLength)!.description;
    answers.appendChild(description);
    const status = document.createElement("p");
    status.className = `settings-hint answer-status${this.answerLengthError ? " error" : ""}`;
    status.setAttribute("role", "status");
    status.textContent = this.answerLengthError || (this.answerLengthSaving ? "Saving…" : "Applies to your next reply. Saved automatically.");
    answers.appendChild(status);
    const summarySection = document.createElement("div");
    summarySection.className = "summary-control";
    const summaryLabel = document.createElement("div");
    summaryLabel.id = "summary-label";
    summaryLabel.className = "settings-label";
    summaryLabel.textContent = "Summary";
    summarySection.appendChild(summaryLabel);
    const summaryHint = document.createElement("p");
    summaryHint.id = "summary-hint";
    summaryHint.className = "settings-hint";
    summaryHint.textContent = `Optionally add up to 3 short takeaways to answers of at least ${SUMMARY_MIN_WORDS} words.`;
    summarySection.appendChild(summaryHint);
    const summaryToggle = document.createElement("div");
    summaryToggle.className = "style-toggle";
    summaryToggle.setAttribute("role", "group");
    summaryToggle.setAttribute("aria-labelledby", "summary-label");
    summaryToggle.setAttribute("aria-describedby", "summary-hint");
    for (const option of [{ value: false, label: "Off" }, { value: true, label: "On" }]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "style-btn";
      button.textContent = option.label;
      button.dataset.summaryEnabled = String(option.value);
      button.setAttribute("aria-pressed", String(this.summaryEnabled === option.value));
      button.disabled = this.summarySaving;
      if (this.summaryEnabled === option.value) button.classList.add("active");
      button.addEventListener("click", () => void this.updateSummary(option.value));
      summaryToggle.appendChild(button);
    }
    summarySection.appendChild(summaryToggle);
    const summaryStatus = document.createElement("p");
    summaryStatus.className = `settings-hint${this.summaryError ? " answer-status error" : ""}`;
    summaryStatus.setAttribute("role", "status");
    summaryStatus.textContent = this.summaryError || (this.summarySaving ? "Saving…" : "Saved automatically. Applies to your next reply.");
    summarySection.appendChild(summaryStatus);
    answers.appendChild(summarySection);
    body.appendChild(answers);
    const divider = document.createElement("div");
    divider.className = "settings-divider";
    body.appendChild(divider);
    const appearanceHeading = document.createElement("h2");
    appearanceHeading.className = "settings-heading";
    appearanceHeading.textContent = "Appearance";
    body.append(appearanceHeading, sizeSection);

    const colorSection = document.createElement("div");
    colorSection.className = "settings-section";
    setHtml(
      colorSection,
      `<div class="settings-label">Highlight color</div>
       <p class="settings-hint">Used for marks in the chat and accents in this panel.</p>`
    );
    const colorRow = document.createElement("div");
    colorRow.className = "color-row";
    const swatches = document.createElement("div");
    swatches.className = "color-swatches";
    for (const preset of HIGHLIGHT_COLOR_PRESETS) {
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = "swatch";
      if (preset === this.appearance.highlightColor) swatch.classList.add("active");
      swatch.style.background = preset;
      swatch.title = preset;
      swatch.setAttribute("aria-label", `Highlight color ${preset}`);
      swatch.addEventListener("click", () =>
        this.updateAppearance({ highlightColor: preset })
      );
      swatches.appendChild(swatch);
    }
    colorRow.appendChild(swatches);
    const picker = document.createElement("input");
    picker.type = "color";
    picker.className = "color-picker";
    picker.value = this.appearance.highlightColor;
    picker.title = "Custom highlight color";
    picker.setAttribute("aria-label", "Custom highlight color");
    picker.addEventListener("input", () => {
      const value = picker.value.toLowerCase();
      if (/^#[0-9a-f]{6}$/.test(value)) {
        this.updateAppearance({ highlightColor: value });
      }
    });
    colorRow.appendChild(picker);
    colorSection.appendChild(colorRow);
    body.appendChild(colorSection);

    const styleSection = document.createElement("div");
    styleSection.className = "settings-section";
    setHtml(
      styleSection,
      `<div class="settings-label">Highlight style</div>
       <p class="settings-hint">Classic fills the text; underline only draws a line under it.</p>`
    );
    const toggle = document.createElement("div");
    toggle.className = "style-toggle";
    toggle.appendChild(
      this.styleOptionButton("classic", "Classic", this.appearance.highlightStyle)
    );
    toggle.appendChild(
      this.styleOptionButton("underline", "Underline", this.appearance.highlightStyle)
    );
    styleSection.appendChild(toggle);
    body.appendChild(styleSection);

    const previewSection = document.createElement("div");
    previewSection.className = "settings-section";
    setHtml(previewSection, `<div class="settings-label">Preview</div>`);
    const preview = document.createElement("p");
    preview.className = "settings-hint";
    const mark = document.createElement("span");
    mark.className = `preview-mark ${this.appearance.highlightStyle}`;
    mark.textContent = "highlighted text";
    preview.append("Looks like ", mark, " in the chat.");
    previewSection.appendChild(preview);
    body.appendChild(previewSection);

    view.appendChild(body);
    return view;
  }

  private styleOptionButton(
    style: HighlightStyle,
    label: string,
    current: HighlightStyle
  ): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "style-btn";
    if (style === current) btn.classList.add("active");
    btn.textContent = label;
    btn.addEventListener("click", () =>
      this.updateAppearance({ highlightStyle: style })
    );
    return btn;
  }

  private buildRow(thread: Thread): HTMLElement {
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.threadId = thread.id;
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    if (this.activeId === thread.id) row.classList.add("active");

    const main = document.createElement("div");
    main.className = "row-main";
    const last = thread.replies[thread.replies.length - 1];
    let preview: string;
    if (this.sending.has(thread.id)) {
      preview = `<span class="live">Replying…</span>`;
    } else if (last) {
      const who = last.role === "user" ? "You: " : "";
      const n = thread.replies.length;
      preview = `${escapeHtml(who + previewText(last.text))}`;
      if (n > 1) preview = `${n} messages · ${preview}`;
    } else {
      preview = "No messages yet";
    }
    setHtml(
      main,
      `<div class="quote">${escapeHtml(thread.quotedText)}</div><div class="preview">${preview}</div>`
    );
    row.appendChild(main);
    row.appendChild(this.buildDeleteButton(thread));

    row.addEventListener("click", (e) => {
      if ((e.target as Element | null)?.closest(".delete-thread")) return;
      this.openThread(thread.id);
    });
    row.addEventListener("keydown", (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.openThread(thread.id);
      }
    });
    return row;
  }

  private buildDeleteButton(thread: Thread): HTMLButtonElement {
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "icon-btn delete-thread";
    deleteBtn.title = "Delete thread";
    deleteBtn.setAttribute("aria-label", "Delete thread");
    deleteBtn.setAttribute("aria-haspopup", "dialog");
    setHtml(deleteBtn, TRASH_ICON);
    deleteBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.confirmDeleteThread(thread, deleteBtn);
    });
    return deleteBtn;
  }

  private confirmDeleteThread(thread: Thread, trigger: HTMLButtonElement): void {
    if (this.dismissDeleteConfirmation) return;
    this.cancelComposerFocus();
    const dialog = document.createElement("dialog");
    dialog.className = "delete-confirmation";
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-labelledby", "delete-confirmation-title");
    dialog.setAttribute("aria-describedby", "delete-confirmation-description");
    setHtml(dialog, `
      <h2 id="delete-confirmation-title">Delete thread?</h2>
      <p id="delete-confirmation-description">Are you sure you want to delete this thread and its highlight? This can't be undone.</p>
      <div class="delete-confirmation-actions">
        <button type="button" class="cancel-delete" autofocus>Cancel</button>
        <button type="button" class="confirm-delete">Delete thread</button>
      </div>
    `);

    const finish = (confirmed: boolean) => {
      if (!this.dismissDeleteConfirmation) return;
      this.dismissDeleteConfirmation = null;
      dialog.close();
      dialog.remove();
      if (confirmed && this.threads.some(t => t.id === thread.id)) {
        this.drafts.delete(thread.id);
        this.errors.delete(thread.id);
        this.partials.delete(thread.id);
        this.sending.delete(thread.id);
        this.sendStarted.delete(thread.id);
        if (this.activeId === thread.id) this.activeId = null;
        if (this.openId === thread.id) this.openId = null;
        void this.callbacks.onDeleteThread(thread.id);
      }
      // A streamed reply may have rebuilt the view while the dialog was open.
      const focusTarget = !confirmed && trigger.isConnected
        ? trigger
        : !confirmed
          ? this.shadow.querySelector<HTMLButtonElement>(`[data-thread-id="${CSS.escape(thread.id)}"] .delete-thread`)
          : this.viewEl.querySelector<HTMLElement>(".row, .icon-btn");
      (focusTarget ?? this.fab).focus({ preventScroll: true });
    };
    this.dismissDeleteConfirmation = () => finish(false);
    dialog.querySelector(".cancel-delete")!.addEventListener("click", () => finish(false));
    dialog.querySelector(".confirm-delete")!.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      finish(false);
    });
    this.shadow.appendChild(dialog);
    dialog.showModal();
  }

  private buildThreadView(thread: Thread): HTMLElement {
    const view = document.createElement("div");
    view.className = "view";
    view.dataset.threadId = thread.id;
    // Capture file drops across the thread before the host chat handles them.
    const handleFiles = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      if (!transfer || (!transfer.types.includes("Files") && !transfer.files.length)) return;
      event.preventDefault();
      event.stopPropagation();
      const busy = this.readingImages || this.sending.has(thread.id);
      if (event.type === "drop") {
        view.classList.remove("file-hover");
        if (!busy && transfer.files.length) void this.addPictures(thread.id, Array.from(transfer.files));
      } else {
        transfer.dropEffect = busy ? "none" : "copy";
        view.classList.toggle("file-hover", !busy);
      }
    };
    for (const type of ["dragenter", "dragover", "drop"] as const) {
      view.addEventListener(type, handleFiles, true);
    }
    view.addEventListener("dragleave", event => {
      if (!(event.relatedTarget instanceof Node && view.contains(event.relatedTarget))) {
        view.classList.remove("file-hover");
      }
    });

    const header = document.createElement("div");
    header.className = "header thread";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "icon-btn";
    back.title = "Back to threads";
    back.setAttribute("aria-label", "Back to threads");
    setHtml(back, BACK_ICON);
    back.addEventListener("click", () => this.showList());
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Thread";
    header.appendChild(back);
    header.appendChild(title);
    header.appendChild(this.buildSettingsButton());
    header.appendChild(this.buildDeleteButton(thread));
    view.appendChild(header);

    const quote = document.createElement("div");
    quote.className = "quote-block";
    if (this.openQuote) quote.classList.add("open");
    quote.title = "Expand and show in chat";
    setHtml(quote, `<div class="quote-text">${escapeHtml(thread.quotedText)}</div>`);
    quote.addEventListener("click", () => {
      this.openQuote = !this.openQuote;
      quote.classList.toggle("open", this.openQuote);
      this.callbacks.onFocusThread(thread.id);
      this.focusComposer();
    });
    view.appendChild(quote);

    const messages = document.createElement("div");
    messages.className = "messages";
    messages.setAttribute("aria-live", "polite");
    const started = this.sendStarted.get(thread.id);
    const visible = thread.replies.filter(
      (r) => !(started !== undefined && r.role === "assistant" && r.ts >= started)
    );
    if (visible.length === 0 && !this.sending.has(thread.id)) {
      setHtml(messages, `<div class="hint">Ask anything about this highlight.</div>`);
    }
    for (const r of visible) {
      const div = document.createElement("div");
      div.className = `msg ${r.role}`;
      if (r.role === "assistant") {
        setHtml(div, `<div class="body">${formatReplyHtml(r.text)}</div>`);
        if (r.summary?.length) {
          const summary = document.createElement("section");
          summary.className = "reply-summary";
          summary.setAttribute("aria-label", "Summary");
          const heading = document.createElement("div");
          heading.className = "summary-title";
          heading.textContent = "Summary";
          const bullets = document.createElement("ul");
          for (const sentence of r.summary.slice(0, 3)) {
            const item = document.createElement("li");
            item.textContent = sentence;
            bullets.appendChild(item);
          }
          summary.append(heading, bullets);
          div.appendChild(summary);
        }
      } else {
        div.textContent = r.text;
        for (const image of r.images || []) {
          // Only previews created by our canvas encoder; never host-provided URLs.
          if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image.previewDataUrl)) continue;
          const picture = document.createElement("img"); picture.className = "sent-picture";
          picture.src = image.previewDataUrl; picture.alt = image.name; div.appendChild(picture);
        }
      }
      messages.appendChild(div);
    }
    view.appendChild(messages);

    view.appendChild(this.buildFooter(thread));
    return view;
  }

  private readonly onTextSizeChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "local" && !this.textSizeSaving && changes[TEXT_SIZE_KEY]) this.setTextSize(changes[TEXT_SIZE_KEY].newValue);
  };
  setTextSize(size: unknown, rerender = true): void {
    this.textSize = normalizeTextSize(size);
    this.host.style.setProperty("--reply-text-size", `${this.textSize}px`);
    if (rerender && this.settingsOpen) this.render();
  }
  private async addPictures(threadId: string, files: File[]): Promise<void> {
    if (this.readingImages || this.sending.has(threadId)) return;
    const existing = this.imageDrafts.get(threadId) || [];
    if (existing.length + files.length > MAX_IMAGES) {
      this.errors.set(threadId, `Attach up to ${MAX_IMAGES} pictures per message.`); this.render(); return;
    }
    this.readingImages = true;
    this.errors.delete(threadId);
    this.render();
    try {
      const images = await Promise.all(files.map(prepareImage));
      if (this.threads.some(t => t.id === threadId)) this.imageDrafts.set(threadId, [...existing, ...images]);
    } catch (err) { this.errors.set(threadId, err instanceof Error ? err.message : String(err)); }
    finally { this.readingImages = false; this.render(); this.focusComposer(); }
  }

  private buildFooter(thread: Thread): HTMLElement {
    const footer = document.createElement("div");
    footer.className = "footer";
    const isSending = this.sending.has(thread.id);
    const images = this.imageDrafts.get(thread.id) || [];

    const status = document.createElement("div");
    status.className = "status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const error = this.errors.get(thread.id);
    if (isSending) {
      status.classList.add("waiting");
      status.textContent = "Waiting for a reply…";
    } else {
      status.textContent = this.readingImages ? "Preparing pictures…" : error ?? "";
    }

    const previews = document.createElement("div");
    previews.className = "image-previews";
    for (const image of images) {
      const item = document.createElement("div"); item.className = "image-preview";
      const picture = document.createElement("img"); picture.src = image.previewDataUrl; picture.alt = image.name;
      const remove = document.createElement("button"); remove.type = "button";
      remove.textContent = "×"; remove.setAttribute("aria-label", `Remove ${image.name}`); remove.disabled = isSending || this.readingImages;
      remove.addEventListener("click", () => {
        this.imageDrafts.set(thread.id, images.filter(i => i.id !== image.id)); this.render(); this.focusComposer();
      });
      item.append(picture, remove); previews.appendChild(item);
    }
    const picker = document.createElement("input"); picker.type = "file"; picker.accept = "image/png,image/jpeg,image/webp,image/gif"; picker.multiple = true; picker.hidden = true;
    picker.addEventListener("change", () => { void this.addPictures(thread.id, Array.from(picker.files || [])); });
    const attach = document.createElement("button"); attach.type = "button"; attach.className = "attach-picture";
    attach.textContent = "+"; attach.title = "Attach pictures"; attach.setAttribute("aria-label", "Attach pictures");
    attach.disabled = isSending || this.readingImages || images.length >= MAX_IMAGES;
    attach.addEventListener("click", () => picker.click());
    const composer = document.createElement("div");
    composer.className = "composer";
    const input = document.createElement("textarea");
    input.rows = 1;
    input.placeholder = "Ask about this snippet…";
    input.setAttribute("aria-label", "Ask about this snippet");
    input.readOnly = isSending;
    input.addEventListener("paste", e => {
      const pictures = Array.from(e.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
      if (pictures.length) { e.preventDefault(); e.stopPropagation(); void this.addPictures(thread.id, pictures); }
    });
    input.value = this.drafts.get(thread.id) ?? "";

    const send = document.createElement("button");
    send.type = "button";
    send.className = "send";
    send.disabled = isSending || this.readingImages;
    send.title = isSending ? "Waiting for a reply" : "Send";
    send.setAttribute("aria-label", send.title);
    setHtml(send, isSending ? `<span class="spinner"></span>` : SEND_ICON);
    const syncIdle = () => {
      send.classList.toggle("idle", !isSending && !input.value.trim() && !images.length);
    };
    syncIdle();

    const autoGrow = () => {
      input.style.overflowY = "hidden";
      input.style.height = "auto";
      const borders = input.offsetHeight - input.clientHeight;
      const wanted = input.scrollHeight + borders;
      input.style.height = `${Math.min(wanted, COMPOSER_MAX_HEIGHT)}px`;
      if (wanted > COMPOSER_MAX_HEIGHT) input.style.overflowY = "auto";
    };
    input.addEventListener("input", () => {
      this.drafts.set(thread.id, input.value);
      autoGrow();
      syncIdle();
    });
    if (input.value) requestAnimationFrame(autoGrow);

    const doSend = async () => {
      const question = input.value.trim() || (images.length ? "Please explain this picture." : "");
      if (!question || this.readingImages || this.sending.has(thread.id)) return;
      this.sending.add(thread.id);
      this.sendStarted.set(thread.id, Date.now());
      this.errors.delete(thread.id);
      // Clear the composer while waiting so the draft isn't stuck on screen.
      this.drafts.delete(thread.id);
      this.imageDrafts.delete(thread.id);
      this.partials.set(thread.id, "");
      this.render();
      const messages = this.messagesFor(thread.id);
      if (messages) messages.scrollTop = messages.scrollHeight;

      const smoother = new StreamSmoother((visible) =>
        this.patchAssistantReply(thread.id, visible)
      );
      try {
        const result = await this.callbacks.onSend(thread, question, (text) =>
          smoother.push(text), images
        );
        if (result.ok) {
          if (result.reply) smoother.push(result.reply);
          await smoother.finish();
        } else {
          this.errors.set(thread.id, result.error || "Request failed");
          // Restore the draft so a failed send isn't lost.
          this.drafts.set(thread.id, question);
          this.imageDrafts.set(thread.id, images);
        }
      } catch (err) {
        this.errors.set(
          thread.id,
          err instanceof Error ? err.message : String(err)
        );
        this.drafts.set(thread.id, question);
        this.imageDrafts.set(thread.id, images);
      } finally {
        smoother.cancel();
        this.sending.delete(thread.id);
        this.sendStarted.delete(thread.id);
        this.partials.delete(thread.id);
        this.render();
      }
    };

    send.addEventListener("click", () => void doSend());
    const onKeyDown = (e: KeyboardEvent) => {
      this.cancelComposerFocus();
      if (e.key === "Escape") { this.onEscape(e); return; }
      // Shift+Enter inserts a newline; Enter during IME composition confirms text.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void doSend();
      }
    };
    input.addEventListener("keydown", onKeyDown);
    input.addEventListener(SIDEBAR_KEY_EVENT, (event) => {
      onKeyDown((event as CustomEvent<KeyboardEvent>).detail);
    });

    composer.append(attach, picker);
    composer.appendChild(input);
    composer.appendChild(send);
    footer.appendChild(status);
    footer.appendChild(previews);
    footer.appendChild(composer);
    return footer;
  }
}

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

type SessionCompleter = (
  req: AskFollowUpRequest,
  onPartial?: (text: string) => void
) => Promise<AskFollowUpResponse>;

/** Sites whose follow-ups run in-page through the user's logged-in session. */
const SESSION_COMPLETERS: Record<string, SessionCompleter> = {
  chatgpt: async (req, onPartial) =>
    completeViaChatGptSession(await fetchAccessTokenFromPage(), req, onPartial),
  claude: completeViaClaudeSession,
  gemini: completeViaGeminiSession,
};

/**
 * Ask a follow-up about a highlight.
 *
 * Session-backed sites run entirely in the content script (no CS↔SW↔CS nested
 * messaging): that pattern closes the message channel before long streams
 * finish, and page cookies are only same-origin from here.
 */
export async function sendAskFollowUp(
  payload: Omit<AskFollowUpRequest, "type">,
  onPartial?: (text: string) => void
): Promise<AskFollowUpResponse> {
  const message: AskFollowUpRequest = { type: "ask-follow-up", ...payload };

  const complete = SESSION_COMPLETERS[payload.siteId];
  if (complete) {
    try {
      log.debug(`Completing ${payload.siteId} follow-up in page`);
      return await complete(message, onPartial);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error("Follow-up failed:", error);
      return { ok: false, error };
    }
  }

  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response: AskFollowUpResponse) => {
      if (chrome.runtime.lastError) {
        resolve({
          ok: false,
          error: chrome.runtime.lastError.message,
        });
        return;
      }
      resolve(response ?? { ok: false, error: "Empty response" });
    });
  });
}
