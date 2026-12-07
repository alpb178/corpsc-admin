/**
 * Whether a visit matches an exclusion rule.
 *
 * One pure function, shared by the rollup, the rule preview and the live view,
 * so the three decide exactly alike: what the preview says a rule takes out is
 * what the rollup takes out.
 *
 * The visit is judged as `visitStarts` counts it: location, device, browser
 * and system from its first event of the day, and the set of pages it viewed
 * that day. A rule matches when EVERY non-empty criterion does.
 */

export interface ExclusionCriteria {
  country?: string | null;
  region?: string | null;
  city?: string | null;
  device?: string | null;
  browser?: string | null;
  os?: string | null;
  paths?: string[];
  onlyPaths?: boolean;
}

export interface ExclusionRuleCriteria extends ExclusionCriteria {
  id: string;
}

export interface ExcludableVisit {
  country: string | null;
  region: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  /** Pages it viewed that day; empty if it only clicked. */
  paths: string[];
}

/** A rule with no criterion would take out the whole project: never valid. */
export function hasAnyCriterion(criteria: ExclusionCriteria): boolean {
  return (
    [criteria.country, criteria.region, criteria.city, criteria.device, criteria.browser, criteria.os].some(
      (value) => !!value,
    ) || (criteria.paths?.length ?? 0) > 0
  );
}

/** The first rule the visit matches, or null if it counts. */
export function matchingRule<R extends ExclusionRuleCriteria>(visit: ExcludableVisit, rules: R[]): R | null {
  return rules.find((rule) => matches(visit, rule)) ?? null;
}

export function matches(visit: ExcludableVisit, rule: ExclusionCriteria): boolean {
  if (!hasAnyCriterion(rule)) return false;

  return (
    same(visit.country, rule.country, upper) &&
    same(visit.region, rule.region, upper) &&
    same(visit.city, rule.city, lower) &&
    same(visit.device, rule.device, lower) &&
    same(visit.browser, rule.browser, lower) &&
    same(visit.os, rule.os, lower) &&
    pathsMatch(visit.paths, rule.paths ?? [], rule.onlyPaths ?? false)
  );
}

const upper = (value: string) => value.trim().toUpperCase();
const lower = (value: string) => value.trim().toLowerCase();

/** An empty criterion matches anything; a set one needs the visit to carry the same value. */
function same(actual: string | null, expected: string | null | undefined, norm: (v: string) => string): boolean {
  if (!expected) return true;
  return actual !== null && norm(actual) === norm(expected);
}

/**
 * With `onlyPaths`, the visit viewed something and nothing outside the list:
 * a person who reads the policy and moves on to the home page still counts.
 * Without it, viewing any of them is enough.
 */
function pathsMatch(viewed: string[], paths: string[], onlyPaths: boolean): boolean {
  if (paths.length === 0) return true;
  const allowed = new Set(paths);
  if (onlyPaths) return viewed.length > 0 && viewed.every((path) => allowed.has(path));
  return viewed.some((path) => allowed.has(path));
}
