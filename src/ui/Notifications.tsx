import { type ReactElement, useEffect, useState } from 'react';
import type { PushStatus } from '../shared/types';
import { Icon } from './icons';
import { type PushCheck, blockedText, checkPush, fetchPushStatus, isInstalled, pushSupport, saveOptions, sendTest, turnOff, turnOn, useInstallPrompt } from './push';

type Loaded = PushCheck;

/** Why nothing arrives any more, with the time the push service ended the subscription when known. */
function stoppedText(status: PushStatus): string {
  if (!status.ended) return 'Notifications stopped reaching this phone.';
  const at = new Date(status.ended.at);
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const when = at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`;
  return `Notifications stopped reaching this phone at ${when}.`;
}

/** One option as a check box: a tick in chalk white when on. Status colours are kept for agents. */
function Option({ checked, label, note, disabled, onChange }: { checked: boolean; label: string; note?: string; disabled?: boolean; onChange: (value: boolean) => void }): ReactElement {
  return (
    <button type="button" role="checkbox" aria-checked={checked} className={`pushset__option${checked ? ' pushset__option--on' : ''}`} disabled={disabled} onClick={() => onChange(!checked)}>
      <span className="pushset__box" aria-hidden="true" />
      <span className="pushset__text">
        <span className="pushset__label">{label}</span>
        {note && <span className="pushset__note">{note}</span>}
      </span>
    </button>
  );
}

/**
 * The phone's notification settings: turn them on or off, choose when they come, send a test,
 * and add the page to the home screen. Shown on the phone only.
 */
export function Notifications({ onBack }: { onBack: () => void }): ReactElement {
  const support = pushSupport();
  const install = useInstallPrompt();
  const [loaded, setLoaded] = useState<Loaded | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [tested, setTested] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Also repairs: a subscription the browser renewed or the push service ended is replaced here.
    void checkPush().then((result) => {
      if (!cancelled) setLoaded(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const act = async (work: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    setTested(false);
    const error = await work();
    setBusy(false);
    if (error) setProblem(error);
  };

  /**
   * Sends a test notification. When the hub answers that this phone's subscription is gone (the
   * browser may still hold one the push service ended), the page checks again, which replaces it
   * while the browser allows notifications, and tries once more. Otherwise the view shows that
   * notifications stopped, instead of offering a test that cannot arrive.
   */
  const testAndRepair = async (): Promise<string | null> => {
    const first = await sendTest();
    if (!first.error) {
      setTested(true);
      return null;
    }
    if (!first.off) return first.error;
    const checked = await checkPush();
    if (checked) setLoaded(checked);
    if (checked?.state !== 'on') return null;
    const second = await sendTest();
    if (!second.error) {
      setTested(true);
      return null;
    }
    if (second.off) {
      const status = await fetchPushStatus();
      if (status) setLoaded({ status, state: 'stopped' });
    }
    return second.error;
  };

  const switchOn = (): Promise<void> =>
    act(async () => {
      if (!loaded) return 'Could not reach the hub.';
      const result = await turnOn(loaded.status, { finished: loaded.status.finished, atComputer: loaded.status.atComputer });
      if (typeof result === 'string') return result;
      setLoaded({ status: result, state: 'on' });
      // A first notification proves the whole way works, from the hub to this phone's lock screen.
      return testAndRepair();
    });

  const switchOff = (): Promise<void> =>
    act(async () => {
      const error = await turnOff();
      if (!error && loaded) setLoaded({ status: { ...loaded.status, on: false, ended: undefined }, state: 'off' });
      return error;
    });

  const change = (options: { finished?: boolean; atComputer?: boolean }): Promise<void> =>
    act(async () => {
      const result = await saveOptions(options);
      if (typeof result === 'string') return result;
      setLoaded({ status: result, state: 'on' });
      return null;
    });

  const test = (): Promise<void> => act(testAndRepair);

  const blocked = support === 'ok' && Notification.permission === 'denied';

  return (
    <div className="newchat pushset">
      <div className="detail__head">
        <button type="button" className="tool" onClick={onBack} title="Back to all agents" aria-label="Back to all agents">
          <Icon name="back" />
        </button>
        <h2 className="detail__title">Notifications</h2>
      </div>

      <div className="newchat__body pushset__body">
        <p className="pushset__lead">Get a notification on this phone when an agent needs you or has finished, even with this page closed.</p>

        {support === 'install-first' && <p className="pushset__hint">On iPhone and iPad, add this page to the home screen first (Share › Add to Home Screen), then open it from there.</p>}
        {support === 'unsupported' && <p className="pushset__hint">This browser cannot receive notifications. Chrome on Android can.</p>}
        {support === 'ok' && loaded === undefined && <p className="pushset__hint">Checking…</p>}
        {support === 'ok' && loaded === null && <p className="pushset__hint">Could not reach the hub. Try again in a moment.</p>}

        {support === 'ok' && loaded && loaded.state !== 'on' && (
          <>
            {loaded.state === 'stopped' && <p className="pushset__stopped">{stoppedText(loaded.status)} Turn them on again, or leave them off.</p>}
            <div className="pushset__switch">
              <button type="button" className="btn btn--send" disabled={busy || blocked} onClick={() => void switchOn()}>
                {busy ? 'Turning on…' : 'Turn on notifications'}
              </button>
              {loaded.state === 'stopped' && (
                <button type="button" className="linkbtn" disabled={busy} onClick={() => void switchOff()}>
                  Leave them off
                </button>
              )}
              {blocked && <p className="pushset__hint">{blockedText()}</p>}
            </div>
          </>
        )}

        {support === 'ok' && loaded?.state === 'on' && (
          <>
            <div className="pushset__state">
              <span>On for this phone.</span>
              <button type="button" className="linkbtn" disabled={busy} onClick={() => void switchOff()}>
                Turn off
              </button>
            </div>
            <h3 className="detail__label">When</h3>
            <div className="pushset__options">
              <Option checked disabled label="An agent needs you" note="A permission prompt or a question is waiting." onChange={() => undefined} />
              <Option checked={loaded.status.finished} disabled={busy} label="An agent has finished" note="It ended its turn and it is yours." onChange={(finished) => void change({ finished })} />
              <Option
                checked={loaded.status.atComputer}
                disabled={busy}
                label="Even while I use the computer"
                note="Otherwise this phone stays quiet while you use the computer, and speaks up after two minutes away or when you lock it."
                onChange={(atComputer) => void change({ atComputer })}
              />
            </div>
            <div className="pushset__switch">
              <button type="button" className="btn" disabled={busy} onClick={() => void test()}>
                Send a test
              </button>
              {tested && <span className="pushset__hint">Sent. It should arrive in a few seconds.</span>}
            </div>
          </>
        )}

        {problem && (
          <p className="pushset__problem" role="alert">
            {problem}
          </p>
        )}

        <h3 className="detail__label">Home screen</h3>
        {isInstalled() ? (
          <p className="pushset__hint">Opened as an app from the home screen.</p>
        ) : install ? (
          <div className="pushset__switch">
            <button type="button" className="btn" onClick={() => void install()}>
              Add to home screen
            </button>
            <span className="pushset__hint">Opens full screen, like an app.</span>
          </div>
        ) : (
          <p className="pushset__hint">In Chrome's menu (⋮), choose Add to home screen, then Install. It opens full screen, like an app.</p>
        )}
      </div>
    </div>
  );
}
