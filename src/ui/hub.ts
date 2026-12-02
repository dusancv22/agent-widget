import { useCallback, useEffect, useRef, useState } from 'react';
import { type AgentSession, type HubEvent, type HubSettings, type PendingPairing, type PromptDecision, type ProviderUsage, type QuestionReply, type SessionStatus, isYourTurn, needsAttention } from '../shared/types';

/**
 * Result of answering a held prompt or question: sent, already settled elsewhere, answers
 * that do not fit the question (it stays open), or failed to send.
 */
export type AnswerResult = 'ok' | 'gone' | 'invalid' | 'refused' | 'error';

/** A status change the UI may want to react to, for example with a sound. */
export interface Transition {
  session: AgentSession;
  from: SessionStatus | undefined;
  to: SessionStatus;
}

export interface HubView {
  sessions: AgentSession[];
  /** False while the event stream is down. It reconnects by itself. */
  connected: boolean;
  /** Hides a session until it becomes active again. */
  dismiss: (id: string) => void;
  /** Tells the hub the user has looked at a finished session. */
  markSeen: (id: string) => void;
  /** The user's settings, as kept by the hub. */
  settings: HubSettings;
  /** Plan usage of Claude and Codex, for the providers whose numbers are known. */
  usage: ProviderUsage[];
  /** Phones asking to be paired. Only screens on the computer receive these. */
  pairing: PendingPairing[];
  /** Refuses a phone's pairing request. A phone pairs by typing the code, so there is nothing to approve. */
  refusePairing: (id: string) => Promise<void>;
  /** Whether this page runs on the computer or on a phone through the phone door. */
  screen: 'computer' | 'phone';
  /** Answers a permission prompt the hub is holding. */
  answer: (sessionId: string, requestId: string, decision: PromptDecision) => Promise<AnswerResult>;
  /** Answers a question the hub is holding: one reply per question, in order. */
  answerQuestion: (sessionId: string, requestId: string, replies: QuestionReply[]) => Promise<AnswerResult>;
  /** Turns answering prompts from screens on or off. */
  setAnswerPrompts: (on: boolean) => void;
}

/** Wait before opening a new stream after the browser gave up on the old one. */
const RECONNECT_MS = 3000;

/**
 * Subscribes to the hub's live event stream and keeps the list of sessions up to date.
 *
 * @param onTransition called when a session's status changes after the first snapshot
 */
export function useHub(onTransition: (transition: Transition) => void): HubView {
  const [sessions, setSessions] = useState<Map<string, AgentSession>>(new Map());
  const [connected, setConnected] = useState(false);
  const [settings, setSettings] = useState<HubSettings>({ answerPrompts: false, showUsage: true });
  const [usage, setUsage] = useState<ProviderUsage[]>([]);
  const [pairing, setPairing] = useState<PendingPairing[]>([]);
  const [screen, setScreen] = useState<'computer' | 'phone'>('computer');
  const statuses = useRef(new Map<string, SessionStatus>());
  const notify = useRef(onTransition);
  notify.current = onTransition;

  useEffect(() => {
    let stream: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const handle = (event: HubEvent): void => {
      if (event.type === 'snapshot') {
        statuses.current = new Map(event.state.sessions.map((s) => [s.id, s.status]));
        setSessions(new Map(event.state.sessions.map((s) => [s.id, s])));
        if (event.state.settings) setSettings(event.state.settings);
        setUsage(Array.isArray(event.state.usage) ? event.state.usage : []);
        setPairing(Array.isArray(event.state.pairing) ? event.state.pairing : []);
        setScreen(event.state.screen === 'phone' ? 'phone' : 'computer');
      } else if (event.type === 'settings') {
        setSettings(event.settings);
      } else if (event.type === 'usage') {
        setUsage(Array.isArray(event.usage) ? event.usage : []);
      } else if (event.type === 'pairing') {
        setPairing(Array.isArray(event.pairing) ? event.pairing : []);
      } else if (event.type === 'session') {
        const { session } = event;
        const from = statuses.current.get(session.id);
        statuses.current.set(session.id, session.status);
        if (from !== session.status) notify.current({ session, from, to: session.status });
        setSessions((prev) => new Map(prev).set(session.id, session));
      } else {
        statuses.current.delete(event.id);
        setSessions((prev) => {
          const next = new Map(prev);
          next.delete(event.id);
          return next;
        });
      }
    };

    const connect = (): void => {
      stream = new EventSource('/api/events');
      stream.onopen = () => setConnected(true);
      stream.onmessage = (message) => {
        try {
          handle(JSON.parse(String(message.data)) as HubEvent);
        } catch {
          // Ignore a message that is not valid JSON.
        }
      };
      stream.onerror = () => {
        setConnected(false);
        // The browser retries by itself after a dropped connection, but gives up for good
        // after an error response (for example while the hub restarts). Then start again.
        if (stream?.readyState === EventSource.CLOSED && !closed) {
          retry = setTimeout(connect, RECONNECT_MS);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      stream?.close();
    };
  }, []);

  const dismiss = useCallback((id: string) => {
    // Remove it straight away. The hub confirms with a `removed` event.
    setSessions((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    void fetch(`/api/sessions/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }).catch(() => undefined);
  }, []);

  const markSeen = useCallback((id: string) => {
    setSessions((prev) => {
      const session = prev.get(id);
      if (!session?.unread) return prev;
      return new Map(prev).set(id, { ...session, unread: false });
    });
    void fetch(`/api/sessions/${encodeURIComponent(id)}/seen`, { method: 'POST' }).catch(() => undefined);
  }, []);

  const answer = useCallback(async (sessionId: string, requestId: string, decision: PromptDecision): Promise<AnswerResult> => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/permission`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, decision }),
      });
      if (response.ok) return 'ok';
      if (response.status === 403) return 'refused';
      return response.status === 409 ? 'gone' : 'error';
    } catch {
      return 'error';
    }
  }, []);

  const answerQuestion = useCallback(async (sessionId: string, requestId: string, replies: QuestionReply[]): Promise<AnswerResult> => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/question`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, answers: replies }),
      });
      if (response.ok) return 'ok';
      if (response.status === 409) return 'gone';
      if (response.status === 403) return 'refused';
      return response.status === 400 ? 'invalid' : 'error';
    } catch {
      return 'error';
    }
  }, []);

  const refusePairing = useCallback(async (id: string): Promise<void> => {
    await fetch(`/api/pairing/${encodeURIComponent(id)}/refuse`, { method: 'POST' }).catch(() => undefined);
  }, []);

  const setAnswerPrompts = useCallback((on: boolean) => {
    setSettings((prev) => ({ ...prev, answerPrompts: on }));
    void fetch('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answerPrompts: on }) }).catch(() => undefined);
  }, []);

  return { sessions: orderSessions([...sessions.values()]), connected, dismiss, markSeen, settings, usage, pairing, refusePairing, screen, answer, answerQuestion, setAnswerPrompts };
}

/**
 * Display order. Agents that need the user come first:
 * 1. blocked in the middle of a turn (permission or question), longest wait at the top
 * 2. finished and not looked at yet, most recently finished at the top
 *
 * Everything else keeps the order it was started in, so rows do not jump around while
 * agents work. Moving to the top is itself the signal.
 */
export function orderSessions(sessions: AgentSession[]): AgentSession[] {
  const rank = (s: AgentSession): number => (needsAttention(s) ? 0 : isYourTurn(s) ? 1 : 2);
  return [...sessions].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0) return a.statusSince - b.statusSince;
    if (ra === 1) return b.statusSince - a.statusSince;
    return a.startedAt - b.startedAt;
  });
}

/** Re-renders the caller every `ms` milliseconds, for "waiting 3 min" style labels. */
export function useTick(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable. The setting then lasts until the page reloads.
  }
}

/** A boolean setting remembered in this browser, such as "sound on". */
export function useStoredFlag(key: string, initial: boolean): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => {
    const stored = readStored(key);
    return stored === null ? initial : stored === '1';
  });
  const update = useCallback(
    (next: boolean) => {
      setValue(next);
      writeStored(key, next ? '1' : '0');
    },
    [key],
  );
  return [value, update];
}

/**
 * A number remembered in this browser, or null when it has not been set.
 * `set(value, false)` changes it for now, `set(value, true)` also remembers it.
 */
export function useStoredNumber(key: string): [number | null, (value: number | null, remember: boolean) => void] {
  const [value, setValue] = useState<number | null>(() => {
    const stored = Number(readStored(key));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  });
  const update = useCallback(
    (next: number | null, remember: boolean) => {
      setValue(next);
      if (remember) writeStored(key, next === null ? null : String(Math.round(next)));
    },
    [key],
  );
  return [value, update];
}
