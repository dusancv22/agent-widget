import { EventEmitter } from 'node:events';
import type { AgentSession } from '../shared/types';
import { deriveActivity, setStatus } from './session';

/** A closed session stays visible this long, then disappears on its own. */
const ENDED_TTL_MS = 2 * 60 * 1000;
/** A finished session nobody touched for this long is dropped. */
const IDLE_TTL_MS = 12 * 60 * 60 * 1000;
/** A "working" session with no events for this long is assumed to have stopped without telling us. */
const SILENT_WORKING_MS = 3 * 60 * 60 * 1000;

export interface StoreEvents {
  /** A session was added or changed. */
  session: [session: AgentSession];
  /** A session was removed from the hub. */
  removed: [id: string];
}

/**
 * In-memory list of agent sessions. This is the hub's single source of truth: provider
 * adapters write to it, and screens are told about every change.
 */
export class SessionStore extends EventEmitter<StoreEvents> {
  private readonly sessions = new Map<string, AgentSession>();

  get(id: string): AgentSession | undefined {
    return this.sessions.get(id);
  }

  /** Every session the store holds, including dismissed ones. Used for saving to disk. */
  all(): AgentSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Puts back a session that was saved before a restart. A session that already exists
   * is left alone, because whatever is in the store now is newer than the saved copy.
   */
  restore(session: AgentSession): boolean {
    if (this.sessions.has(session.id)) return false;
    this.sessions.set(session.id, session);
    if (!session.dismissed) this.emit('session', session);
    return true;
  }

  /** Sessions the user has not dismissed, most recently started last. */
  visible(): AgentSession[] {
    return [...this.sessions.values()].filter((s) => !s.dismissed).sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Updates one session through a function that receives the current value and returns the
   * new one. Returning undefined leaves the store unchanged.
   */
  mutate(id: string, update: (prev: AgentSession | undefined) => AgentSession | undefined): AgentSession | undefined {
    const next = update(this.sessions.get(id));
    if (!next) return undefined;
    this.sessions.set(id, next);
    this.emit('session', next);
    return next;
  }

  /** Hides a session until it becomes active again. Returns false when the id is unknown. */
  dismiss(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.status === 'ended') {
      this.remove(id);
      return true;
    }
    this.sessions.set(id, { ...session, dismissed: true });
    this.emit('removed', id);
    return true;
  }

  /** Records that the user has looked at a finished session. Returns false when the id is unknown. */
  markSeen(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.unread) {
      const seen = { ...session, unread: false };
      this.sessions.set(id, seen);
      this.emit('session', seen);
    }
    return true;
  }

  /** True when the store still holds this session, visible or dismissed. */
  has(id: string): boolean {
    return this.sessions.has(id);
  }

  remove(id: string): void {
    if (this.sessions.delete(id)) this.emit('removed', id);
  }

  /** Drops sessions that are over their time limits. Called on a timer by the hub. */
  sweep(now: number): void {
    for (const session of [...this.sessions.values()]) {
      const quietFor = now - session.updatedAt;
      if (session.status === 'ended' && now - session.statusSince > ENDED_TTL_MS) {
        this.remove(session.id);
      } else if (session.status === 'idle' && quietFor > IDLE_TTL_MS) {
        this.remove(session.id);
      } else if (session.status === 'working' && quietFor > SILENT_WORKING_MS) {
        // Only a silent "working" session is assumed to have stopped. A session blocked on
        // a prompt is silent by nature and stays as it is, however long the user is away.
        const stale = structuredClone(session);
        setStatus(stale, 'idle', now);
        stale.activity = deriveActivity(stale);
        this.sessions.set(stale.id, stale);
        this.emit('session', stale);
      }
    }
  }
}
