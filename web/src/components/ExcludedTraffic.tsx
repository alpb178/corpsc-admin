import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import { formatMetric, formatShare } from '@/lib/format';
import type { ExcludedTraffic as Excluded } from '@/lib/types';

interface Props {
  excluded: Excluded | null;
  slug: string;
  /** Admins get the way to the rules. */
  canManage?: boolean;
}

/**
 * What the exclusion rules took out of the period, by rule.
 *
 * Excluding in silence would change the figures without anyone knowing why:
 * this is the receipt. It never adds to the visits above, and a rule that
 * takes out more than a fifth of what arrived says so in words and with an
 * icon —never with colour alone—.
 */
export function ExcludedTraffic({ excluded, slug, canManage = false }: Props) {
  if (!excluded) return null;

  return (
    <section className="mt-3 card p-4" aria-labelledby="excluded-traffic">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="excluded-traffic" className="text-[13px] font-semibold text-fg">
          Tráfico excluido
        </h2>
        <p className="text-[12px] text-fg-muted">
          <span className="tabular font-semibold text-fg">{formatMetric(excluded.total)}</span>{' '}
          {excluded.total === 1 ? 'visita no contada' : 'visitas no contadas'} de{' '}
          <span className="tabular">{formatMetric(excluded.visitsIncludingExcluded)}</span> que llegaron en el periodo
        </p>
        {canManage ? (
          <Link
            href={`/settings/projects/${encodeURIComponent(slug)}/exclusions`}
            className="ml-auto text-[12px] font-medium text-accent hover:underline"
          >
            Gestionar reglas
          </Link>
        ) : null}
      </div>

      <ul className="mt-3 space-y-1.5">
        {excluded.byRule.map((rule) => (
          <li key={rule.ruleId} className="text-[12px]">
            <div className="relative flex items-center gap-3 overflow-hidden rounded-[6px] px-2.5 py-1.5">
              <span
                aria-hidden
                className="absolute inset-y-0 left-0 bg-[var(--accent-soft)]"
                style={{ width: `${Math.min(rule.share, 1) * 100}%` }}
              />
              <span className="relative truncate text-fg">{rule.name ?? 'Regla eliminada'}</span>
              <span className="relative ml-auto tabular text-fg">{formatMetric(rule.visits)}</span>
              <span className="relative tabular w-12 text-right text-fg-muted">{formatShare(rule.share)}</span>
            </div>
            {rule.warning ? (
              <p className="mt-0.5 flex items-center gap-1 pl-2.5 text-[11px] text-[var(--negative)]">
                <TriangleAlert size={12} aria-hidden strokeWidth={2.5} />
                Excluye más del 20 % de las visitas: revisa la regla
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
