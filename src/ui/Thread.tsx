import { type ReactElement, useEffect, useRef, useState } from 'react';
import type { AgentSession } from '../shared/types';
import { useConversation } from './chat';
import { Markdown } from './Markdown';

/** Messages shown before "Show earlier messages": more for a chat run from here, where the thread is the main view. */
const SHOWN_PRIMARY = 12;
const SHOWN_OTHER = 3;

export interface ThreadProps {
  session: AgentSession;
  /** The thread is the main content (a chat Agent Widget runs), rather than extra detail. */
  primary: boolean;
}

/**
 * A chat's latest messages: what the user wrote and what Claude answered in words. Read by the
 * hub from the chat's transcript and fetched again when the chat changes. Where there is no
 * thread (Codex), the last reply is shown as before.
 */
export function Thread({ session, primary }: ThreadProps): ReactElement | null {
  const conversation = useConversation(session.id, session.updatedAt);
  const [all, setAll] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const count = conversation?.entries.length ?? 0;
  const last = conversation?.entries[count - 1];
  /** Changes with every new message, also once the thread is at its 60-message limit. */
  const latest = `${count}:${last?.at ?? ''}:${last?.text.length ?? 0}`;

  // A new message in a chat run from here scrolls the thread to it. Only the details' own
  // scrolling box moves: scrollIntoView could also shift the page inside the desktop window.
  useEffect(() => {
    if (!primary || count === 0) return;
    const box = end.current?.closest('.detail__body');
    if (box) box.scrollTop = box.scrollHeight;
  }, [primary, latest]);

  if (conversation === null) {
    if (session.status !== 'idle' || !session.lastMessage) return null;
    return (
      <section>
        <h3 className="detail__label">Last reply</h3>
        {/* May be the hub's own note about an error, so it is shown exactly as it is. */}
        <p className="detail__reply">{session.lastMessage}</p>
      </section>
    );
  }
  if (conversation === undefined) {
    return primary ? (
      <section>
        <p className="thread__empty">Loading the chat…</p>
      </section>
    ) : null;
  }
  if (count === 0) {
    return primary ? (
      <section>
        <p className="thread__empty">{session.status === 'working' ? 'Claude is reading your instruction…' : 'No messages yet.'}</p>
      </section>
    ) : null;
  }

  const limit = primary ? SHOWN_PRIMARY : SHOWN_OTHER;
  const shown = all ? conversation.entries : conversation.entries.slice(-limit);
  const hidden = conversation.entries.length - shown.length;

  return (
    <section className="thread">
      <h3 className="detail__label">
        Chat
        {(hidden > 0 || (all && conversation.truncated)) && (
          <button type="button" className="linkbtn" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show ${hidden} earlier`}
          </button>
        )}
      </h3>
      {all && conversation.truncated && <p className="thread__note">Older messages of this chat are not shown here.</p>}
      <ol className="thread__list">
        {shown.map((entry, index) => (
          <li key={`${conversation.entries.length - shown.length + index}`} className={`msg msg--${entry.role}`}>
            {/* Claude often writes several messages in a row: the name is shown once, above the first. */}
            {shown[index - 1]?.role !== entry.role && <span className="msg__who">{entry.role === 'user' ? 'You' : 'Claude'}</span>}
            {/* The user's own words stay exactly as typed. Claude writes Markdown. */}
            {entry.text &&
              (entry.role === 'user' ? (
                <p className="msg__text">{entry.text}</p>
              ) : (
                <div className="msg__reply">
                  <Markdown text={entry.text} />
                </div>
              ))}
            {entry.images ? <span className="msg__pictures">{entry.images === 1 ? '1 picture' : `${entry.images} pictures`}</span> : null}
          </li>
        ))}
      </ol>
      <div ref={end} />
    </section>
  );
}
