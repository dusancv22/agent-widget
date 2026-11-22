import { type ReactElement, useEffect, useState } from 'react';
import type { PendingPairing } from '../shared/types';

/** How the page stands with the hub: still asking, allowed in, or a phone that must pair first. */
export type PairState = 'checking' | 'paired' | 'unpaired';

/**
 * Asks the hub whether this screen may see the agents. Screens on the computer always may.
 * A phone through the phone door may once it has been paired. When the hub cannot be reached,
 * the page is shown anyway: it reconnects by itself and shows that it lost contact.
 */
export function usePairState(): PairState {
  const [state, setState] = useState<PairState>('checking');
  useEffect(() => {
    let cancelled = false;
    fetch('/api/pair/status')
      .then(async (response) => {
        const body = (await response.json().catch(() => ({}))) as { paired?: unknown };
        if (!cancelled) setState(response.ok && body.paired === false ? 'unpaired' : 'paired');
      })
      .catch(() => {
        if (!cancelled) setState('paired');
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/**
 * Shown on a phone that has signed in at the tunnel's login but is not paired yet. The user
 * asks to pair, the widget on the computer shows a code, and the user types that code here.
 * Only someone who can see the computer's screen can finish.
 */
export function PairScreen(): ReactElement {
  const [asked, setAsked] = useState(false);
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // While asking, notice when the request was refused on the computer or ran out.
  useEffect(() => {
    if (!asked) return;
    const timer = setInterval(() => {
      fetch('/api/pair/status')
        .then((response) => response.json() as Promise<{ paired?: boolean; waiting?: boolean; refused?: boolean }>)
        .then((body) => {
          if (body.paired) window.location.reload();
          else if (body.refused) {
            setAsked(false);
            setProblem('The request was refused on the computer.');
          } else if (!body.waiting) {
            setAsked(false);
            setProblem('The request ran out after five minutes. Ask again.');
          }
        })
        .catch(() => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [asked]);

  const start = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch('/api/pair/start', { method: 'POST' });
      const body = (await response.json().catch(() => ({}))) as { paired?: boolean; waiting?: boolean; error?: string };
      if (body.paired) window.location.reload();
      else if (response.ok && body.waiting) {
        setCode('');
        setAsked(true);
      } else setProblem(body.error ?? 'Could not ask the computer. Try again.');
    } catch {
      setProblem('Could not reach the computer. Check that it is on and try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch('/api/pair/confirm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
      const body = (await response.json().catch(() => ({}))) as { paired?: boolean; wrong?: boolean; triesLeft?: number; refused?: boolean };
      if (body.paired) {
        window.location.reload();
        return;
      }
      if (body.wrong) {
        setCode('');
        setProblem(`That is not the code on the computer. ${body.triesLeft === 1 ? 'One try left.' : `${body.triesLeft ?? 0} tries left.`}`);
      } else {
        setAsked(false);
        setProblem(body.refused ? 'The request was refused on the computer.' : 'That request has ended. Ask again.');
      }
    } catch {
      setProblem('Could not reach the computer. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const digits = code.replace(/\D/g, '');

  return (
    <div className="stage">
      <section className="panel pair" aria-label="Pair this phone">
        <h1 className="pair__title">Pair this phone</h1>
        {asked ? (
          <form
            className="pair__form"
            onSubmit={(event) => {
              event.preventDefault();
              if (digits.length === 6 && !busy) void confirm();
            }}
          >
            <p className="pair__text">The widget on your computer now shows a six-digit code. Type it here.</p>
            <input
              className="typed pair__code-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={7}
              placeholder="000 000"
              aria-label="Code shown on the computer"
              value={code}
              disabled={busy}
              onChange={(event) => setCode(event.target.value.replace(/[^\d ]/g, ''))}
            />
            <button type="submit" className="btn btn--signal pair__button" disabled={busy || digits.length !== 6}>
              {busy ? 'Checking…' : 'Pair'}
            </button>
          </form>
        ) : (
          <>
            <p className="pair__text">You are signed in, but this phone has not been paired with the computer yet. Pairing is needed once per phone, and you will need to see the computer's screen.</p>
            <button type="button" className="btn btn--signal pair__button" disabled={busy} onClick={() => void start()}>
              {busy ? 'Asking…' : 'Ask the computer for a code'}
            </button>
          </>
        )}
        {problem && (
          <p className="ask__problem" role="status">
            {problem}
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * On the computer: a phone asks to be paired. The code is shown here only; the phone pairs by
 * typing it. There is no Approve button to click by mistake, only Refuse. Only screens on the
 * computer receive these requests.
 */
export function PairingBanner({ pairing, refuse }: { pairing: PendingPairing[]; refuse: (id: string) => Promise<void> }): ReactElement | null {
  const [busy, setBusy] = useState<string | null>(null);
  if (pairing.length === 0) return null;
  return (
    <div className="pairing" role="status">
      {pairing.map((request) => (
        <div className="pairing__item" key={request.id}>
          <p className="pairing__text">
            A phone asks to connect: <strong>{request.device}</strong>, signed in as {request.email}
          </p>
          <p className="pairing__code">
            To pair it, type <strong>{request.code}</strong> on the phone.
          </p>
          <p className="pairing__note">Not you? Refuse it, and check who can sign in at your Cloudflare login.</p>
          <div className="ask__actions">
            <button
              type="button"
              className="btn"
              disabled={busy !== null}
              onClick={() => {
                setBusy(request.id);
                void refuse(request.id).finally(() => setBusy(null));
              }}
            >
              Refuse
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
