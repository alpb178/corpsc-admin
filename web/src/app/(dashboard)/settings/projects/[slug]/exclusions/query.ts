import type { RuleDraft } from './ExclusionRuleForm';

export type Query = Partial<Record<'city' | 'country' | 'region' | 'device' | 'browser' | 'os' | 'path', string>>;

/** "Excluir visitas así" arrives with the visit's traits in the query. */
export function draftFromQuery(query: Query): Partial<RuleDraft> {
  const draft: Partial<RuleDraft> = {};
  for (const field of ['city', 'country', 'region', 'device', 'browser', 'os'] as const) {
    if (query[field]) draft[field] = query[field];
  }
  if (query.path) {
    draft.paths = query.path;
    // Coming from one visit to one page, the useful rule is "only that page".
    draft.onlyPaths = true;
  }
  return draft;
}
