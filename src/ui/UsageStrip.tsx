import type { ReactElement } from 'react';
import type { ProviderUsage } from '../shared/types';
import { freshness, limitView, providerName } from './usage';

/**
 * Plan limits at the bottom of the widget: one block per provider, one line per limit,
 * with a bar, the share used and when the window starts over.
 *
 * The bars are neutral and turn coral close to the limit. They never use marigold, mint or
 * working blue, which mean agent states (docs/DESIGN.md).
 */
export function UsageStrip({ usage, now }: { usage: ProviderUsage[]; now: number }): ReactElement | null {
  if (usage.length === 0) return null;
  return (
    <section className="usage" aria-label="Plan usage">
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
