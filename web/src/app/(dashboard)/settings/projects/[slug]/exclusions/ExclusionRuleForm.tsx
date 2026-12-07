'use client';

import { useId, useState, useTransition } from 'react';
import { formatDay, labelDimension } from '@/lib/format';
import { createRule, previewRule } from './actions';
import type { ActionResult, Device, ExclusionCriteria, ExclusionPreview } from '@/lib/types';

const fieldClass =
  'mt-1 w-full rounded-[6px] border border-line bg-surface px-2.5 py-1.5 text-[13px] text-fg outline-none focus:border-accent';
const labelClass = 'block text-[12px] font-medium text-fg-muted';

/** The form's fields, as text: what the person typed. */
export interface RuleDraft {
  name: string;
  country: string;
  region: string;
  city: string;
  device: string;
  browser: string;
  os: string;
  /** One page per line. */
  paths: string;
  onlyPaths: boolean;
}

export const EMPTY_DRAFT: RuleDraft = {
  name: '',
  country: '',
  region: '',
  city: '',
  device: '',
  browser: '',
  os: '',
  paths: '',
  onlyPaths: false,
};

const DEVICES: Device[] = ['mobile', 'tablet', 'desktop'];

/** Only what was filled in: a blank field means "any". */
export function criteriaOf(draft: RuleDraft): ExclusionCriteria {
  const text = (value: string) => value.trim() || undefined;
  const paths = [...new Set(draft.paths.split('\n').map((p) => p.trim()).filter(Boolean))];
  return {
    country: text(draft.country)?.toUpperCase(),
    region: text(draft.region),
    city: text(draft.city),
    device: text(draft.device) as Device | undefined,
    browser: text(draft.browser),
    os: text(draft.os),
    ...(paths.length ? { paths } : {}),
    ...(draft.onlyPaths ? { onlyPaths: true } : {}),
  };
}

interface Props {
  slug: string;
  /** Prefilled from the visit someone chose to exclude ("Excluir visitas así"). */
  initial?: Partial<RuleDraft>;
}

/**
 * A new rule, checked before it's saved.
 *
 * **Guardar** only works for the criteria that were just checked: a rule
 * changes every figure of the site back 90 days, so nobody saves one without
 * seeing what it takes out. Changing any field asks for a new check.
 */
export function ExclusionRuleForm({ slug, initial }: Props) {
  const id = useId();
  const [draft, setDraft] = useState<RuleDraft>({ ...EMPTY_DRAFT, ...initial });
  const [preview, setPreview] = useState<{ key: string; result: ExclusionPreview } | null>(null);
  const [notice, setNotice] = useState<ActionResult | null>(null);
  const [checking, startCheck] = useTransition();
  const [saving, startSave] = useTransition();

  const criteria = criteriaOf(draft);
  const key = JSON.stringify(criteria);
  const checked = preview !== null && preview.key === key;
  const canSave = checked && draft.name.trim() !== '' && !saving;

  const set = <K extends keyof RuleDraft>(field: K, value: RuleDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setNotice(null);
  };

  function check() {
    startCheck(async () => {
      const result = await previewRule(slug, criteria);
      if (result.error !== undefined) {
        setPreview(null);
        setNotice({ error: result.error });
      } else {
        setPreview({ key, result: result.preview });
        setNotice(null);
      }
    });
  }

  function save() {
    startSave(async () => {
      const result = await createRule(slug, { ...criteria, name: draft.name.trim() });
      setNotice(result);
      if (result.ok) {
        setDraft(EMPTY_DRAFT);
        setPreview(null);
      }
    });
  }

  const text = (field: keyof Omit<RuleDraft, 'onlyPaths' | 'device'>, label: string, extra: object = {}) => (
    <div>
      <label className={labelClass} htmlFor={`${id}-${field}`}>
        {label}
      </label>
      <input
        id={`${id}-${field}`}
        value={draft[field]}
        onChange={(e) => set(field, e.target.value)}
        placeholder="cualquiera"
        className={fieldClass}
        {...extra}
      />
    </div>
  );

  return (
    <section className="card p-4" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="text-[13px] font-semibold text-fg">
        Nueva regla
      </h2>
      <p className="mt-1 max-w-[80ch] text-[12px] text-fg-muted">
        Una visita se excluye si cumple <strong className="font-semibold text-fg">todos</strong> los rasgos que
        rellenes. Lugar, dispositivo, navegador y sistema son los de su primera página del día. Lo que dejes en blanco
        vale para cualquiera.
      </p>

      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <div className="md:col-span-3">{text('name', 'Nombre', { placeholder: 'p. ej. Verificación diaria de la política de privacidad', maxLength: 80 })}</div>
        {text('country', 'País (código)', { maxLength: 2, className: `${fieldClass} uppercase` })}
        {text('region', 'Región (código)', { maxLength: 8 })}
        {text('city', 'Ciudad', { maxLength: 100 })}
        <div>
          <label className={labelClass} htmlFor={`${id}-device`}>
            Dispositivo
          </label>
          <select
            id={`${id}-device`}
            value={draft.device}
            onChange={(e) => set('device', e.target.value)}
            className={fieldClass}
          >
            <option value="">cualquiera</option>
            {DEVICES.map((device) => (
              <option key={device} value={device}>
                {labelDimension(device)}
              </option>
            ))}
          </select>
        </div>
        {text('browser', 'Navegador', { maxLength: 32 })}
        {text('os', 'Sistema', { maxLength: 32 })}
        <div className="md:col-span-3">
          <label className={labelClass} htmlFor={`${id}-paths`}>
            Páginas (una por línea)
          </label>
          <textarea
            id={`${id}-paths`}
            value={draft.paths}
            onChange={(e) => set('paths', e.target.value)}
            rows={2}
            placeholder="/privacy"
            className={`${fieldClass} font-mono`}
          />
          <label className="mt-1.5 flex items-center gap-2 text-[12px] text-fg-muted">
            <input
              type="checkbox"
              checked={draft.onlyPaths}
              onChange={(e) => set('onlyPaths', e.target.checked)}
              className="accent-[var(--accent)]"
            />
            Solo si la visita no ve ninguna otra página
          </label>
          <p className="mt-1 text-[11px] text-fg-faint">
            Así, quien lee la política y sigue navegando sigue contando como persona.
          </p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={check}
          disabled={checking}
          className="rounded-full border border-line px-3.5 py-1.5 text-[12px] font-semibold text-fg hover:border-line-strong disabled:opacity-60"
        >
          {checking ? 'Comprobando…' : 'Comprobar'}
        </button>
        <button
          type="button"
          onClick={save}
          disabled={!canSave}
          className="rounded-full bg-accent px-3.5 py-1.5 text-[12px] font-semibold text-accent-contrast disabled:opacity-60"
        >
          {saving ? 'Guardando y recalculando…' : 'Guardar'}
        </button>
        {!checked ? (
          <span className="text-[11px] text-fg-faint">Comprueba la regla antes de guardarla.</span>
        ) : null}
      </div>

      {notice?.error ? (
        <p role="alert" className="mt-2 text-[12px] text-[var(--negative)]">
          {notice.error}
        </p>
      ) : null}
      {notice?.ok ? (
        <p role="status" className="mt-2 text-[12px] text-[var(--positive)]">
          {notice.ok}
        </p>
      ) : null}

      {checked ? <PreviewResult preview={preview.result} /> : null}
    </section>
  );
}

function PreviewResult({ preview }: { preview: ExclusionPreview }) {
  return (
    <div role="status" className="mt-3 rounded-[6px] border border-line bg-[var(--accent-soft)] p-3 text-[12px]">
      {preview.visits === 0 ? (
        <p className="text-fg">Ninguna visita de los últimos 30 días cumple esta regla.</p>
      ) : (
        <>
          <p className="font-semibold text-fg">
            {preview.visits} {preview.visits === 1 ? 'visita' : 'visitas'} en {preview.days}{' '}
            {preview.days === 1 ? 'día' : 'días'} de los últimos 30
          </p>
          <ul className="mt-2 space-y-0.5 text-fg-muted">
            {preview.sample.map((visit, i) => (
              <li key={`${visit.day}-${visit.hour}-${i}`} className="tabular">
                {[
                  `${formatDay(visit.day)}, ${String(visit.hour).padStart(2, '0')} h`,
                  visit.city ?? (visit.country ? labelDimension(visit.country) : null),
                  visit.device ? labelDimension(visit.device) : null,
                  visit.browser,
                  visit.os,
                  visit.paths.join(', ') || null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
