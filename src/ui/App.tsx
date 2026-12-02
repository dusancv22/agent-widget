import { type ReactElement, useEffect, useRef, useState } from 'react';
import { type AgentSession, isYourTurn, needsAttention } from '../shared/types';
import { useAppearance } from './appearance';
import { STAGE_PADDING, clampPanelWidth, usePanelResize, usePanelWidth, useWindowDrag } from './drag';
import { useHub, useStoredFlag, useStoredNumber, useTick } from './hub';
import { Icon } from './icons';
import { SessionDetail } from './SessionDetail';
import { type PromptActions, SessionRow } from './SessionRow';
import { Solid } from './Solid';
import { playAttention, playDone } from './sounds';
import { UsageStrip } from './UsageStrip';
import { PairScreen, PairingBanner, usePairState } from './Pairing';
import { NewChat } from './NewChat';
import { Notifications } from './Notifications';
import { checkPush, closeSettledNotifications, pushSupport, registerWorker, usePushState } from './push';

/** The phone page checks its notifications again when it comes back to the front, at most this often. */
const PUSH_CHECK_MS = 60_000;

function summary(sessions: AgentSession[]): string {
  if (sessions.length === 0) return 'No agents';
  return sessions.length === 1 ? '1 agent' : `${sessions.length} agents`;
}

/**
 * The page. A phone that reached the hub through the phone door but is not paired yet sees the
 * pairing screen instead. Screens on the computer go straight to the widget.
 */
export function App(): ReactElement | null {
  const pair = usePairState();
  if (pair === 'checking') return null;
  return pair === 'unpaired' ? <PairScreen /> : <Widget />;
}

/** The whole widget: a header, then either the list of agents or one agent's details. */
function Widget(): ReactElement {
  // `?open=<session id>` starts on that agent's details and `?view=strip` starts collapsed.
  // Used for screenshots today, and for links from notifications later.
  const query = useRef(new URLSearchParams(window.location.search)).current;
  const [soundOn, setSoundOn] = useStoredFlag('aw.sound', true);
  const [usageOn, setUsageOn] = useStoredFlag('aw.usage', true);
  const [storedCollapsed, setCollapsed] = useStoredFlag('aw.collapsed', false);
  const [viewOverride, setViewOverride] = useState(query.get('view') === 'strip' ? 'strip' : query.has('open') || query.get('view') === 'new' || query.get('view') === 'notifications' ? 'list' : (query.get('view') ?? undefined));
  const collapsed = viewOverride ? viewOverride === 'strip' : storedCollapsed;
  const [selectedId, setSelectedId] = useState<string | undefined>(query.get('open') ?? undefined);
  /** The "New chat" view is open (`?view=new` starts on it). */
  const [creating, setCreating] = useState(query.get('view') === 'new');
  /** The phone's notification settings are open (`?view=notifications` starts on them). */
  const [settingUp, setSettingUp] = useState(query.get('view') === 'notifications');
  /** A chat just started from here, to be opened as soon as the hub reports it. */
  const [awaitingId, setAwaitingId] = useState<string | undefined>(undefined);
  /** Height the user gave the panel by dragging its bottom edge. Null means "fit the content". */
  const [panelHeight, setPanelHeight] = useStoredNumber('aw.height');
  /** Width the user gave the panel by dragging its left edge. Null means the normal width. */
  const [panelWidth, setPanelWidth] = useStoredNumber('aw.width');
  const soundRef = useRef(soundOn);
  soundRef.current = soundOn;

  const hub = useHub(({ from, to }) => {
    if (!soundRef.current) return;
    if (to === 'needs_permission' || to === 'asking') playAttention();
    else if (to === 'idle' && from !== undefined && from !== 'ended') playDone();
  });
  /** Each chat's character: the colour is its project's, the shape tells chats of one project apart. */
  const lookOf = useAppearance(hub.sessions);
  const now = useTick(20_000);
  const panel = useRef<HTMLElement>(null);
  const drag = useWindowDrag();
  const resize = usePanelResize(panel, setPanelHeight);
  const widen = usePanelWidth(panel, setPanelWidth);
  const inDesktop = Boolean(window.agentWidget);
  const sized = inDesktop && !collapsed && panelHeight !== null;
  // A width set on a large screen may not fit on a smaller one, so it is limited when shown.
  const width = inDesktop && panelWidth !== null ? clampPanelWidth(panelWidth, window.screen.availWidth - STAGE_PADDING * 2) : undefined;

  // Keep the desktop window exactly as large as the panel.
  useEffect(() => {
    const element = panel.current;
    const bridge = window.agentWidget;
    if (!element || !bridge) return;
    const fit = (): void => {
      const box = element.getBoundingClientRect();
      bridge.resize(Math.ceil(box.width) + STAGE_PADDING * 2, Math.ceil(box.height) + STAGE_PADDING * 2);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => observer.disconnect();
    // The collapsed strip and the full panel are different elements, so observe again on change.
  }, [collapsed]);

  const selected = hub.sessions.find((s) => s.id === selectedId);
  // When the agent being viewed leaves the list, go back to the list for good, so its
  // details do not pop open again if the same chat returns later.
  useEffect(() => {
    if (selectedId && !selected && hub.connected) setSelectedId(undefined);
  }, [selectedId, selected, hub.connected]);
  // A chat started here opens as soon as it is on the list. The hub reports it a moment after
  // answering the start request.
  useEffect(() => {
    if (!awaitingId) return;
    if (hub.sessions.some((s) => s.id === awaitingId)) {
      setSelectedId(awaitingId);
      setAwaitingId(undefined);
      return;
    }
    const timer = setTimeout(() => setAwaitingId(undefined), 15_000);
    return () => clearTimeout(timer);
  }, [awaitingId, hub.sessions]);

  const onPhone = hub.screen === 'phone';
  // The phone page registers the service worker (it shows notifications and makes the page
  // installable) and checks that notifications still reach it: when it opens, and when it comes
  // back to the front, since an app on the home screen may stay open for days. A subscription the
  // browser renewed or the push service ended is replaced; if that needs a tap, a notice says so.
  const pushState = usePushState();
  useEffect(() => {
    if (!onPhone || pushSupport() !== 'ok') return;
    void registerWorker();
    let checkedAt = 0;
    const checkAgain = (): void => {
      if (document.visibilityState !== 'visible' || Date.now() - checkedAt < PUSH_CHECK_MS) return;
      checkedAt = Date.now();
      void checkPush();
    };
    checkAgain();
    document.addEventListener('visibilitychange', checkAgain);
    return () => document.removeEventListener('visibilitychange', checkAgain);
  }, [onPhone]);
  // A tapped notification on an open page switches to its chat (sw.js sends the message).
  const openRef = useRef<(id: string) => void>(() => undefined);
  openRef.current = (id) => {
    hub.markSeen(id);
    setCreating(false);
    setSettingUp(false);
    setSelectedId(id);
  };
  useEffect(() => {
    if (!onPhone || !('serviceWorker' in navigator)) return;
    const listener = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; sessionId?: unknown } | null;
      if (data?.type === 'open' && typeof data.sessionId === 'string') openRef.current(data.sessionId);
    };
    navigator.serviceWorker.addEventListener('message', listener);
    return () => navigator.serviceWorker.removeEventListener('message', listener);
  }, [onPhone]);
  // Opening the phone page from a notification's link counts as looking at that chat. On the
  // computer `?open=` is used for screenshots, which must not change anything.
  const linkSeen = useRef(false);
  useEffect(() => {
    if (!onPhone || linkSeen.current || !selected || query.get('open') !== selected.id) return;
    linkSeen.current = true;
    hub.markSeen(selected.id);
  }, [onPhone, selected, query, hub]);
  // Notifications about prompts answered elsewhere, or chats already looked at, are taken away.
  const states = hub.sessions.map((s) => `${s.id}:${s.status}:${s.unread ? 1 : 0}`).join(',');
  useEffect(() => {
    if (onPhone && hub.connected) void closeSettledNotifications(hub.sessions);
    // `states` stands for the parts of the sessions that matter here.
  }, [onPhone, hub.connected, states]);

  const waiting = hub.sessions.filter(needsAttention).length;
  const finished = hub.sessions.filter(isYourTurn).length;
  const collapse = (value: boolean): void => {
    setViewOverride(undefined);
    setCollapsed(value);
  };
  const select = (session: AgentSession): void => {
    // Looking at an agent's details counts as having seen its result.
    hub.markSeen(session.id);
    setCreating(false);
    setSettingUp(false);
    setSelectedId(session.id);
  };
  const newChat = (): void => {
    setSelectedId(undefined);
    setSettingUp(false);
    setCreating(true);
  };
  const notifications = (): void => {
    setSelectedId(undefined);
    setCreating(false);
    setSettingUp(true);
  };
  const open = (session: AgentSession): void => {
    hub.markSeen(session.id);
    window.agentWidget?.openSession({ provider: session.provider, host: session.host, id: session.id, cwd: session.cwd });
  };
  const promptFor = (session: AgentSession): PromptActions => ({
    enabled: hub.settings.answerPrompts,
    onPhone: hub.screen === 'phone',
    enable: () => hub.setAnswerPrompts(true),
    answer: (decision) => hub.answer(session.id, session.permission?.requestId ?? '', decision),
    answerQuestion: (replies) => hub.answerQuestion(session.id, session.question?.requestId ?? '', replies),
  });
  const dismiss = (session: AgentSession): void => {
    if (selectedId === session.id) setSelectedId(undefined);
    hub.dismiss(session.id);
  };

  if (collapsed) {
    const tone = waiting > 0 ? ' panel--waiting' : finished > 0 ? ' panel--finished' : '';
    return (
      <div className="stage">
        <section ref={panel} className={`panel panel--pill${tone}`} aria-label="Agent Widget">
          <div className="pill" {...drag} title="Drag to move">
            {hub.sessions.length === 0 && <span className="pill__empty">No agents</span>}
            {hub.sessions.map((session) => (
              <button
                key={session.id}
                type="button"
                className="pill__agent"
                title={`${session.title} (${session.project}): ${session.activity}`}
                aria-label={`${session.title}, ${session.project}`}
                onClick={() => {
                  select(session);
                  collapse(false);
                }}
              >
                <Solid look={lookOf(session)} status={session.status} yourTurn={isYourTurn(session)} size={24} />
              </button>
            ))}
            <button type="button" className="tool" onClick={() => collapse(false)} title="Show the list" aria-label="Show the list">
              <Icon name="expand" />
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="stage">
      {inDesktop && (
        <div
          className="sidegrip"
          role="separator"
          aria-orientation="vertical"
          aria-label="Change the widget's width"
          title="Drag to change the width. Double-click for the normal width."
          {...widen}
        />
      )}
      <section
        ref={panel}
        className={`panel${sized ? ' panel--sized' : ''}`}
        style={{ height: sized ? panelHeight : undefined, width }}
        aria-label="Agent Widget"
      >
        <header className="bar" {...drag} title={inDesktop ? 'Drag to move' : undefined}>
          <span className={`bar__dot${hub.connected ? '' : ' bar__dot--down'}`} title={hub.connected ? 'Connected' : 'Reconnecting'} />
          <h1 className="bar__title">{summary(hub.sessions)}</h1>
          {waiting > 0 && <span className="bar__chip bar__chip--waiting">{waiting === 1 ? '1 needs you' : `${waiting} need you`}</span>}
          {finished > 0 && <span className="bar__chip bar__chip--finished">{finished} finished</span>}
          <span className="bar__tools">
            <button type="button" className="tool" onClick={newChat} title="New chat in one of your projects" aria-label="New chat" aria-pressed={creating}>
              <Icon name="plus" />
            </button>
            {onPhone && (
              <button type="button" className="tool" onClick={notifications} title="Notifications on this phone" aria-label="Notifications" aria-pressed={settingUp}>
                <Icon name="bell" />
              </button>
            )}
            <button
              type="button"
              className="tool"
              onClick={() => setSoundOn(!soundOn)}
              title={soundOn ? 'Turn sounds off' : 'Turn sounds on'}
              aria-label={soundOn ? 'Turn sounds off' : 'Turn sounds on'}
              aria-pressed={soundOn}
            >
              <Icon name={soundOn ? 'soundOn' : 'soundOff'} />
            </button>
            <button type="button" className="tool tool--collapse" onClick={() => collapse(true)} title="Shrink to a strip" aria-label="Shrink to a strip">
              <Icon name="collapse" />
            </button>
            {inDesktop && (
              <button type="button" className="tool" onClick={() => window.agentWidget?.hide()} title="Hide (stays in the tray)" aria-label="Hide the widget">
                <Icon name="close" />
              </button>
            )}
          </span>
        </header>

        <div className="panel__body">
          {!hub.connected && <p className="notice">Lost contact with the hub. Reconnecting.</p>}
          {onPhone && pushState === 'stopped' && !settingUp && (
            <p className="notice">
              Notifications stopped reaching this phone.{' '}
              <button type="button" className="linkbtn linkbtn--notice" onClick={notifications}>
                Turn them on again
              </button>
            </p>
          )}
          <PairingBanner pairing={hub.pairing} refuse={hub.refusePairing} />

          {settingUp && onPhone ? (
            <Notifications onBack={() => setSettingUp(false)} />
          ) : creating ? (
            <NewChat
              onPhone={hub.screen === 'phone'}
              onCancel={() => setCreating(false)}
              onStarted={(id) => {
                setCreating(false);
                setAwaitingId(id);
              }}
              blockedBecause={hub.screen === 'phone' && !hub.settings.answerPrompts ? 'Answering from screens is off. Turn it on in the widget on your computer.' : undefined}
            />
          ) : selected ? (
            <SessionDetail
              session={selected}
              look={lookOf(selected)}
              prompt={promptFor(selected)}
              now={now}
              onBack={() => setSelectedId(undefined)}
              onOpen={() => open(selected)}
              onDismiss={() => dismiss(selected)}
            />
          ) : hub.sessions.length === 0 ? (
            hub.connected && (
              <p className="empty">
                Nothing running. Start a chat in VS Code, the Claude app or Codex and it appears here, or{' '}
                <button type="button" className="linkbtn" onClick={newChat}>
                  start one from here
                </button>
                .
              </p>
            )
          ) : (
            <ul className="rows">
              {hub.sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  look={lookOf(session)}
                  prompt={promptFor(session)}
                  now={now}
                  onSelect={() => select(session)}
                  onOpen={() => open(session)}
                  onDismiss={() => dismiss(session)}
                />
              ))}
            </ul>
          )}
        </div>

        {/* Shown or hidden from the tray menu ("Show plan usage"). Folding it stays per screen. */}
        {hub.settings.showUsage !== false && <UsageStrip usage={hub.usage} now={now} expanded={usageOn} onToggle={() => setUsageOn(!usageOn)} />}

        {inDesktop && (
          <div
            className="grip"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize the widget"
            title="Drag to change the height. Double-click to fit the content."
            {...resize}
          />
        )}
      </section>
    </div>
  );
}
