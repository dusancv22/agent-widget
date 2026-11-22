import type { ReactElement } from 'react';
import type { ProviderUsage } from '../shared/types';
import { Icon } from './icons';
import { freshness, limitView, providerName } from './usage';

export interface UsageStripProps {
  usage: ProviderUsage[];
  now: number;
  /** Every limit on its own line, or one summary line. */
  expanded: boolean;
  onToggle: () => void;
}

/**
 * Plan limits at the bottom of the widget. Opened, it shows one block per provider and one
 * line per limit, with a bar, the share used and when the window starts over. Folded, it is
 * one line with each provider's fullest limit, so the key numbers stay in view.
 *
 * The bars are neutral and turn coral close to the limit. They never use marigold, mint or
 * working blue, which mean agent states (docs/DESIGN.md).
 */
export function UsageStrip({ usage, now, expanded, onToggle }: UsageStripProps): ReactElement | null {
  if (usage.length === 0) return null;

  if (!expanded) {
    return (
      <section className="usage usage--folded" aria-label="Plan usage">
        <button type="button" className="usage__summary" onClick={onToggle} title="Show plan usage" aria-expanded={false}>
          {usage.map((provider) => {
            // The fullest limit is the one that matters most.
            const views = provider.limits.map((limit) => limitView(limit, now));
            const top = views.reduce<(typeof views)[number] | undefined>((best, view) => (!best || view.percent > best.percent ? view : best), undefined);
            return (
              <span className={`usage__brief usage__limit--${top?.tone ?? 'normal'}`} key={provider.provider} title={top?.title}>
                <span className="usage__name">{providerName(provider)}</span>
                <span className="usage__bar usage__bar--mini">
                  <span className="usage__fill" style={{ width: `${top?.fill ?? 0}%` }} />
                </span>
                <span className="usage__pct">{top ? `${top.percent}%` : '–'}</span>
              </span>
            );
          })}
          <span className="usage__chevron" aria-hidden="true">
            <Icon name="collapse" />
          </span>
        </button>
      </section>
    );
  }

  return (
    <section className="usage" aria-label="Plan usage">
      <button type="button" className="usage__fold" onClick={onToggle} title="Fold plan usage into one line" aria-label="Fold plan usage into one line" aria-expanded>
        <Icon name="expand" />
      </button>
      {usage.map((provider) => {
        const note = freshness(provider, now);
        return (
          <div className="usage__provider" key={provider.provider}>
            <p className="usage__head">
              <span className="usage__name">{providerName(provider)}</span>
              {provider.plan && <span className="usage__plan">{provider.plan}</span>}
              {note && <span className="usage__note">{note}</span>}
            </p>
            {provider.limits.length === 0 && <p className="usage__empty">No limits reported right now</p>}
            {provider.limits.map((limit) => {
              const view = limitView(limit, now);
              return (
                <div className={`usage__limit usage__limit--${view.tone}`} key={`${limit.kind}:${limit.label}`} title={view.title}>
                  <span className="usage__label">{view.label}</span>
                  <span
                    className="usage__bar"
                    role="meter"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={view.fill}
                    aria-label={`${providerName(provider)}, ${view.label}`}
                  >
                    <span className="usage__fill" style={{ width: `${view.fill}%` }} />
                  </span>
                  <span className="usage__pct">{view.percent}%</span>
                  <span className="usage__reset">{view.reset}</span>
                </div>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}
