'use client';

import { useState, useTransition } from 'react';
import { formatFullDate, labelDimension } from '@/lib/format';
import { deleteRule, setRuleActive } from './actions';
import type { ActionResult, ExclusionRule } from '@/lib/types';

/** A rule's criteria as short chips: "Raleigh", "Escritorio", "solo /privacy". */
export function ruleChips(rule: ExclusionRule): string[] {
  const pages = rule.paths.length ? `${rule.onlyPaths ? 'solo ' : ''}${rule.paths.join(', ')}` : null;
  return [
    rule.country ? labelDimension(rule.country) : null,
    rule.region ? `región ${rule.region}` : null,
    rule.city,
    rule.device ? labelDimension(rule.device) : null,
    rule.browser,
    rule.os,
    pages,
  ].filter((chip): chip is string => !!chip);
}

interface Props {
  slug: string;
  rules: ExclusionRule[];
}

/**
 * The site's rules, with pause and delete. Deleting asks once, on the row
 * itself, as the tables do; both say which days were recalculated.
 */
export function RuleList({ slug, rules }: Props) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<ActionResult>) {
    startTransition(async () => {
      setNotice(await action());
      setConfirming(null);
    });
  }

  if (rules.length === 0) {
    return (
      <p className="card px-4 py-3 text-[13px] text-fg-muted">
        Este sitio no tiene reglas: cuenta todas las visitas salvo las de robots que se anuncian y navegadores
        automatizados.
      </p>
    );
  }

  return (
    <section className="card" aria-label="Reglas del sitio">
      <ul className="divide-y divide-line">
        {rules.map((rule) => (
          <li key={rule.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[13px]">
            <span className={`font-medium ${rule.active ? 'text-fg' : 'text-fg-faint'}`}>{rule.name}</span>
            <span className="flex flex-wrap gap-1">
              {ruleChips(rule).map((chip) => (
                <span key={chip} className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-muted">
                  {chip}
                </span>
              ))}
            </span>
            <span className="text-[11px] text-fg-faint">
              {rule.active ? '● activa' : '○ pausada'} · {rule.createdBy?.name ?? 'alguien'},{' '}
              {formatFullDate(rule.createdAt.slice(0, 10))}
            </span>

            <span className="ml-auto flex items-center gap-2 text-[12px]">
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => setRuleActive(slug, rule.id, !rule.active))}
                className="rounded-full border border-line px-3 py-1 font-medium text-fg hover:border-line-strong disabled:opacity-60"
              >
                {rule.active ? 'Pausar' : 'Activar'}
              </button>
              {confirming === rule.id ? (
                <>
                  <span className="text-fg-muted">¿Borrar?</span>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => run(() => deleteRule(slug, rule.id))}
                    className="font-semibold text-[var(--negative)] disabled:opacity-60"
                  >
                    Sí, borrar
                  </button>
                  <button type="button" onClick={() => setConfirming(null)} className="text-fg-muted">
                    No
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirming(rule.id)}
                  className="rounded-full border border-line px-3 py-1 font-medium text-[var(--negative)] hover:border-line-strong"
                >
                  Borrar
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
      {notice?.error ? (
        <p role="alert" className="border-t border-line px-4 py-2 text-[12px] text-[var(--negative)]">
          {notice.error}
        </p>
      ) : null}
      {notice?.ok ? (
        <p role="status" className="border-t border-line px-4 py-2 text-[12px] text-[var(--positive)]">
          {notice.ok}
        </p>
      ) : null}
    </section>
  );
}
