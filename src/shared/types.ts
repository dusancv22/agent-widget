/**
 * Types shared by the hub (Node) and every screen (desktop widget today, phone web app later).
 *
 * The hub owns all state. Screens only render `AgentSession` objects and send small commands
 * back, so nothing in this file may depend on Node or on the browser.
 */

/** Which agent product produced the session. Each provider has its own adapter in the hub. */
export type Provider = 'claude-code' | 'codex';

/** Where the session is hosted, which decides whether and how we can jump back to it. */
export type Host =
  | 'vscode' // Claude Code inside the VS Code extension
  | 'desktop' // Claude Code inside the Claude desktop app (Code tab)
  | 'terminal' // Claude Code CLI in a terminal
  | 'sdk' // Claude Code started through the Agent SDK or `claude -p`
  | 'widget' // a chat Agent Widget started itself, from the widget or a phone
  | 'codex-desktop'
  | 'codex-vscode'
  | 'codex-cli'
  | 'unknown';

/**
 * - working: the agent is running a turn
 * - needs_permission: blocked on a permission prompt
 * - asking: blocked on a question for the user
 * - idle: the turn finished and the agent is waiting for the next instruction
 * - ended: the session was closed
 */
export type SessionStatus = 'working' | 'needs_permission' | 'asking' | 'idle' | 'ended';

/** Coarse category of a step, used to pick an icon. */
export type StepKind =
  | 'terminal'
  | 'edit'
  | 'read'
  | 'search'
  | 'web'
  | 'agent'
  | 'mcp'
  | 'question'
  | 'task'
  | 'message'
  | 'other';

/** One thing the agent did (usually one tool call). */
export interface Step {
  id: string;
  kind: StepKind;
  label: string;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
}

/** One entry of the agent's own task list. Drives the "3/5" progress bar. */
export interface TaskItem {
  id: string;
  subject: string;
  /** Present-tense form shown while the task is in progress, such as "Running tests". */
  activeForm?: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** The most recent shell command and the tail of its output. */
export interface TerminalInfo {
  command: string;
  output?: string;
  running: boolean;
  failed?: boolean;
}

/** A permission prompt the agent is currently blocked on. */
export interface PendingPermission {
  toolName: string;
  /** Human-readable description of what is being requested, such as the command line. */
  summary: string;
  requestedAt: number;
  /** Hub-internal fingerprint of the tool call, used to clear the prompt when that call finishes. */
  key?: string;
  /** Hub-internal: the subagent that asked, or undefined for the main agent. */
  agentId?: string;
  /**
   * Present while the hub is holding this prompt open, so a screen can answer it. A screen
   * sends this id back with the answer, which makes a stale click harmless.
   */
  requestId?: string;
  /** What the user answered from a screen. Kept until the agent moves on. */
  answeredWith?: 'allow' | 'deny';
  /**
   * The whole request when the one-line summary cannot show it: the old and new text of an
   * edit, the content of a new file, a long command. Present only when it fits in full, so a
   * screen that shows it shows everything that would be approved.
   */
  detail?: string;
  /**
   * Whether a phone may allow this prompt. False when the phone could not see everything it
   * would approve (a file edit, a command too long to show, an MCP call) or when it touches
   * Claude Code's own settings. A phone can always deny.
   */
  phoneMayAllow?: boolean;
}

/** Settings the user can change from a screen. Kept by the hub. */
export interface HubSettings {
  /**
   * Hold permission prompts and questions from VS Code and Claude app chats so they can be
   * answered from a screen. The prompt in the chat itself keeps working either way.
   */
  answerPrompts: boolean;
  /**
   * Show the plan usage strip. It only shows or hides the strip: whether the hub reads plan
   * usage at all is decided by the `AGENT_WIDGET_PLAN_USAGE` environment variable, never by a screen.
   */
  showUsage: boolean;
}

/** One choice offered in a question. */
export interface QuestionOption {
  label: string;
  /** What choosing it means, when Claude explained it. */
  description?: string;
}

/** One question of an AskUserQuestion call. Claude asks one to four at a time. */
export interface QuestionItem {
  /** Very short topic, such as "Library". */
  header?: string;
  question: string;
  options: QuestionOption[];
  /** More than one option may be chosen. */
  multiSelect: boolean;
}

/** A question the agent is currently asking the user. */
export interface PendingQuestion {
  /** The questions in the order Claude asked them. Always at least one. */
  items: QuestionItem[];
  askedAt: number;
  /**
   * Hub-internal fingerprint of the AskUserQuestion call, used to match a held request to the
   * question on screen. Absent for questions known only from a notification, which carry no
   * options and cannot be answered from a screen.
   */
  key?: string;
  /** Present while the hub is holding the question open, so a screen can answer it. */
  requestId?: string;
  /** True once the user answered from a screen. Kept until the agent moves on. */
  answered?: boolean;
}

/**
 * A screen's answer to one question: the chosen options by position in `options`, and any
 * text the user typed. The hub turns positions into labels using Claude's original question,
 * so the answer always matches it exactly.
 */
export interface QuestionReply {
  choices: number[];
  text?: string;
}

/** Everything a screen needs to draw one agent. */
export interface AgentSession {
  id: string;
  provider: Provider;
  host: Host;
  title: string;
  /** Where the title came from, so a better source can replace a weaker one. */
  titleSource: 'ai' | 'prompt' | 'folder';
  /** Working directory the session started in. Used for the jump-to-tab action. */
  cwd: string;
  /** Folder name of `cwd`, shown as the project label. */
  project: string;
  status: SessionStatus;
  /** One line describing what the agent is doing right now. */
  activity: string;
  tasks: TaskItem[];
  steps: Step[];
  terminal?: TerminalInfo;
  permission?: PendingPermission;
  question?: PendingQuestion;
  /** Number of subagents currently running inside this session. */
  subagents: number;
  /** Short excerpt of the agent's last message, shown when the turn has finished. */
  lastMessage?: string;
  startedAt: number;
  updatedAt: number;
  /** When `status` last changed. Screens use it for "waiting 2 min" and for sounds. */
  statusSince: number;
  /**
   * True from the moment the agent finishes a turn until the user looks at it (clicks its
   * row or opens its chat from the widget) or the agent starts working again. Screens pin
   * such sessions to the top and mark them as "your turn".
   */
  unread: boolean;
  /** Hidden by the user. Any new activity brings the session back. */
  dismissed: boolean;
  transcriptPath?: string;
  /**
   * The model that wrote the agent's latest reply, as the provider names it, such as
   * `claude-opus-5-5` or `gpt-6-astra`. Absent until a reply has been seen. Screens turn it
   * into a friendly name.
   */
  model?: string;
  /** Reasoning effort of that reply, such as `high` or `xhigh`. Absent when it is not recorded. */
  effort?: string;
}

/** One limit of a subscription plan, such as the current five-hour window or week. */
export interface UsageLimit {
  /**
   * What the limit is, for logic: `session` (the five-hour window), `weekly_all`,
   * `weekly_scoped` (one model), or another kind the service reports.
   */
  kind: string;
  /** Short name for the screen, such as "5 hours", "Week" or "Week, Fable". */
  label: string;
  /** Share used, from 0 to 100. It can pass 100 when extra usage is allowed. */
  percent: number;
  /** When the window starts over, in milliseconds since 1970. Absent when not known. */
  resetsAt?: number;
  /** How close to the limit the service considers this: `normal`, `warning` or `critical`. */
  severity?: string;
}

/** Where a provider's usage numbers came from. */
export type UsageSource = 'claude-usage-api' | 'claude-app' | 'codex-sessions';

/** The plan limits of one provider, as last seen by the hub. */
export interface ProviderUsage {
  provider: 'claude' | 'codex';
  /** Plan name, such as "Max 20x" or "Plus". */
  plan?: string;
  limits: UsageLimit[];
  source: UsageSource;
  /** When these numbers were true, in milliseconds since 1970. */
  observedAt: number;
}

/**
 * A phone asking to be paired, waiting for the user to approve it on the computer. Only
 * screens on the computer itself ever see these.
 */
export interface PendingPairing {
  id: string;
  /** Code shown on the computer only. The phone pairs by typing it, proving it can see this screen. */
  code: string;
  /** The account the phone signed in with at the tunnel's login. */
  email: string;
  /** What kind of device it is, such as "Android phone, Chrome". */
  device: string;
  createdAt: number;
}

/** A folder a new chat can be started in. */
export interface ProjectInfo {
  /** Full path, as the hub will pass it to Claude Code. */
  path: string;
  /** Folder name, shown in the list. */
  name: string;
  /** When Claude Code last worked in it, in milliseconds since 1970. Absent when not known. */
  lastUsedAt?: number;
  /**
   * Claude Code was told to trust this folder (or a folder above it) on this computer. A chat in
   * an untrusted folder runs without that project's settings and hooks; a phone cannot start one.
   */
  trusted?: boolean;
}

/** A picture attached to an instruction. Screens shrink photos before sending them. */
export interface ImageAttachment {
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** The image file, base64-encoded. */
  data: string;
}

/** One message of a chat, as shown in the chat's thread on a screen. */
export interface ConversationEntry {
  role: 'user' | 'assistant';
  text: string;
  /** When it was written, in milliseconds since 1970, when known. */
  at?: number;
  /** Number of pictures the user attached to it. */
  images?: number;
}

/** The latest messages of a chat, oldest first. */
export interface Conversation {
  entries: ConversationEntry[];
  /** True when older messages exist that were left out. */
  truncated: boolean;
}

/** What a phone's page is told about its own notifications (`GET /api/push`). */
export interface PushStatus {
  /** The hub's public signing key (base64url), for `pushManager.subscribe`. */
  publicKey: string;
  /** The hub has a subscription for this phone. */
  on: boolean;
  /** Also announce chats that finished, not only those waiting for an answer. */
  finished: boolean;
  /** Also while the user is at the computer. */
  atComputer: boolean;
  /** First 16 hex characters of the SHA-256 of the subscribed address, so the page can tell whether its browser's subscription changed. */
  endpointHash?: string;
  /**
   * Set when the push service ended this phone's subscription (it answered 404 or 410), until the
   * phone turns notifications on again or off: when, and the hash of the subscription that ended,
   * so the page can tell it from a new one. `finished` and `atComputer` then hold its old options.
   */
  ended?: { at: number; endpointHash: string };
}

/** Models a new chat can use. 'default' is whatever Claude Code is set to use. */
export type ChatModel = 'default' | 'opus' | 'sonnet' | 'haiku';

/** Full state sent to a screen when it connects. */
export interface HubState {
  hubVersion: string;
  sessions: AgentSession[];
  settings: HubSettings;
  /** Plan limits of Claude and Codex, for the providers whose numbers are known. */
  usage: ProviderUsage[];
  /** Phones waiting to be paired. Present for screens on the computer only. */
  pairing?: PendingPairing[];
  /** Which kind of screen this state was made for: on the computer, or a phone through the phone door. */
  screen?: 'computer' | 'phone';
}

/** Messages on the live event stream (`GET /api/events`, Server-Sent Events). */
export type HubEvent =
  | { type: 'snapshot'; state: HubState }
  | { type: 'session'; session: AgentSession }
  | { type: 'removed'; id: string }
  | { type: 'settings'; settings: HubSettings }
  | { type: 'usage'; usage: ProviderUsage[] }
  | { type: 'pairing'; pairing: PendingPairing[] };

/** Answer a screen can give to a held permission prompt. */
export type PromptDecision = 'allow' | 'deny';

/**
 * Hosts that show their own permission prompt at the same time as the hub receives it, so
 * the hub may hold the prompt without delaying anything. Tested for the VS Code extension;
 * the Claude app hosts Claude Code the same way. Terminal sessions were not tested.
 */
export function canAnswerFromScreen(host: Host): boolean {
  return host === 'vscode' || host === 'desktop';
}

/** True for chats the hub runs itself, which screens can send instructions to directly. */
export function canInstruct(host: Host): boolean {
  return host === 'widget';
}

/** Counts used by the progress bar. */
export interface TaskProgress {
  done: number;
  total: number;
  /** The task currently in progress, if any. */
  current?: TaskItem;
}

/** Summarises a task list. Pure, so both the hub and the UI can use it. */
export function taskProgress(tasks: TaskItem[]): TaskProgress {
  const done = tasks.filter((t) => t.status === 'completed').length;
  const current = tasks.find((t) => t.status === 'in_progress');
  return { done, total: tasks.length, current };
}

/** True when the session is blocked in the middle of a turn, waiting for the user. */
export function needsAttention(session: AgentSession): boolean {
  return session.status === 'needs_permission' || session.status === 'asking';
}

/** True when the agent has finished its turn and the user has not looked at the result yet. */
export function isYourTurn(session: AgentSession): boolean {
  return session.status === 'idle' && session.unread;
}
