'use server';

import { revalidatePath } from 'next/cache';
import { apiWrite, ApiError } from '@/lib/api';
import { requireRole } from '@/lib/dal';
import { formatFullDate } from '@/lib/format';
import type {
  ActionResult,
  ExclusionCriteria,
  ExclusionPreview,
  ExclusionRule,
  ExclusionRuleInput,
  PreviewResult,
  RecalculatedWindow,
} from '@/lib/types';

/**
 * Deciding which visits a site doesn't count changes every one of its
 * figures: admins only. Checked here before the API, which has the last word:
 * a Server Function runs as a POST against its own route, and without this it
 * would be open to anyone with a session.
 */
async function requireAdmin(): Promise<void> {
  await requireRole('ADMIN');
}

function readable(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function rulesPath(slug: string): string {
  return `/projects/${encodeURIComponent(slug)}/exclusion-rules`;
}

/** Every figure of the site may have moved: its pages and the dashboard. */
function refresh(slug: string): void {
  revalidatePath(`/settings/projects/${slug}/exclusions`);
  revalidatePath('/', 'layout');
}

/** How a recalculation went, in words: older days don't change, and that has to be said. */
function recalculated(what: string, window: RecalculatedWindow): string {
  return `${what} Recalculados los días del ${formatFullDate(window.from)} al ${formatFullDate(window.to)}. Los anteriores no cambian.`;
}

/** What a rule would take out of the last 30 days. Writes nothing. */
export async function previewRule(slug: string, criteria: ExclusionCriteria): Promise<PreviewResult> {
  await requireAdmin();
  try {
    return { preview: await apiWrite<ExclusionPreview>(`${rulesPath(slug)}/preview`, 'POST', criteria) };
  } catch (error) {
    return { error: readable(error, 'No se pudo comprobar la regla.') };
  }
}

export async function createRule(slug: string, input: ExclusionRuleInput): Promise<ActionResult> {
  await requireAdmin();
  try {
    const result = await apiWrite<{ rule: ExclusionRule; recalculated: RecalculatedWindow }>(rulesPath(slug), 'POST', input);
    refresh(slug);
    return { ok: recalculated(`Regla «${result.rule.name}» guardada.`, result.recalculated) };
  } catch (error) {
    return { error: readable(error, 'No se pudo guardar la regla.') };
  }
}

/** Pauses or resumes a rule: a paused one is kept but excludes nothing. */
export async function setRuleActive(slug: string, id: string, active: boolean): Promise<ActionResult> {
  await requireAdmin();
  try {
    const result = await apiWrite<{ rule: ExclusionRule; recalculated: RecalculatedWindow }>(
      `${rulesPath(slug)}/${encodeURIComponent(id)}`,
      'PATCH',
      { active },
    );
    refresh(slug);
    return { ok: recalculated(active ? 'Regla activada.' : 'Regla pausada.', result.recalculated) };
  } catch (error) {
    return { error: readable(error, 'No se pudo cambiar la regla.') };
  }
}

export async function deleteRule(slug: string, id: string): Promise<ActionResult> {
  await requireAdmin();
  try {
    const result = await apiWrite<{ recalculated: RecalculatedWindow }>(
      `${rulesPath(slug)}/${encodeURIComponent(id)}`,
      'DELETE',
    );
    refresh(slug);
    return { ok: recalculated('Regla borrada.', result.recalculated) };
  } catch (error) {
    return { error: readable(error, 'No se pudo borrar la regla.') };
  }
}
