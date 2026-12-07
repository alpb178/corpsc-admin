import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Aggregation, MetricUnit, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { FreshnessService } from '../ingestion/freshness.service';
import { compare, isImprovement, withDerived, type Delta, type MetricMeta, type MetricTotals } from './derived';
import { addDays, daysBetween, isIsoDate, toUtcDate, type IsoDate } from '../ingestion/common/dates';
import { OTHER, TOTAL_DIMENSION } from '../ingestion/common/metric-row';
import { EXCLUSION_RULE_DIMENSION, UNKNOWN } from '../ingestion/event-rollup.service';
import { VisitorsService } from './visitors.service';

/**
 * Metrics written to `metric_daily` that are not figures of the site: the
 * receipt of what exclusion rules took out. They're read on their own
 * (`excluded`) and never show up as a KPI, a series or a comparison —an
 * "Excluded visits" tile next to "Visits" would read as traffic—.
 */
export const INTERNAL_METRIC_KEYS = ['excluded_visits'];

/** Past this share of a site's incoming visits, a rule is worth a second look. */
export const EXCLUSION_WARNING_SHARE = 0.2;

export interface ExcludedTraffic {
  total: number;
  /** Visits plus excluded ones: what arrived before the rules. */
  visitsIncludingExcluded: number;
  byRule: Array<{ ruleId: string; name: string | null; visits: number; share: number; warning: boolean }>;
}

export interface Range {
  from: IsoDate;
  to: IsoDate;
}

export interface ProjectSummary {
  slug: string;
  name: string;
  kind: string;
  domain: string;
  metrics: MetricTotals;
  /** Each site against its own previous period. Only with `compare=true`. */
  comparison?: { deltas: Record<string, Delta & { improved: boolean | null }> };
}

@Injectable()
export class MetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly freshness: FreshnessService,
    private readonly visitorStats: VisitorsService,
  ) {}

  // ─────────────────────────── Group view ───────────────────────────

  async overview(range: Range, withComparison: boolean) {
    this.assertRange(range);
    const definitions = await this.definitions();

    const [totals, byProject, series, seriesByProject, visitors, country, channel, source, device, event, topPages] =
      await Promise.all([
        this.sumTotals(range, definitions),
        this.sumTotalsByProject(range, definitions),
        this.dailySeries(range),
        this.seriesByProject(range, 'visits'),
        this.visitorStats.stats(range),
        // Across the group: the same breakdowns every site has, summed.
        this.breakdown(range, undefined, 'country', 'visits', ALL),
        this.breakdown(range, undefined, 'channel', 'visits'),
        this.breakdown(range, undefined, 'source', 'visits', ALL),
        this.breakdown(range, undefined, 'device', 'visits'),
        this.breakdown(range, undefined, 'event', 'custom_events'),
        this.topPages(range),
      ]);

    const current = withDerived(totals, definitions);
    const projects = await this.decorateProjects(byProject, definitions);

    // Own versus client: it's the business question that separates "how is
    // the product doing" from "how is the service doing".
    const split = { own: {} as MetricTotals, client: {} as MetricTotals };
    for (const p of projects) {
      const bucket = p.kind === 'OWN' ? split.own : split.client;
      for (const [key, value] of Object.entries(p.metrics)) {
        if (definitions.find((d) => d.key === key)?.derivedFrom) continue; // ratios aren't summed
        bucket[key] = (bucket[key] ?? 0) + value;
      }
    }

    const result: Record<string, unknown> = {
      range,
      totals: current,
      split: { own: withDerived(split.own, definitions), client: withDerived(split.client, definitions) },
      series,
      seriesByProject,
      projects,
      visitors,
      counts: {
        // A site is active in the period if it had at least one visit.
        activeProjects: projects.filter((p) => (p.metrics.visits ?? 0) > 0).length,
        countries: named(country).length,
        sources: named(source).length,
      },
      breakdowns: { country: country.slice(0, LIMIT), channel, source: source.slice(0, LIMIT), device, event },
      topPages,
    };

    if (withComparison) {
      const previous = this.previousRange(range);
      const [previousTotals, previousVisitors, previousByProject] = await Promise.all([
        this.sumTotals(previous, definitions),
        this.visitorStats.stats(previous),
        this.sumTotalsByProject(previous, definitions),
      ]);
      result.comparison = {
        range: previous,
        deltas: judged(
          compare(
            { ...current, unique_visitors: visitors.unique },
            { ...withDerived(previousTotals, definitions), unique_visitors: previousVisitors.unique },
          ),
        ),
      };

      // Each site against ITS OWN previous period: the group can grow while
      // one site falls, and the dashboard has to show the fall on that site's
      // card, not hide it inside the group's green arrow.
      const before = new Map(
        (await this.decorateProjects(previousByProject, definitions)).map((p) => [p.slug, p.metrics]),
      );
      result.projects = projects.map((p) => ({
        ...p,
        comparison: { deltas: judged(compare(p.metrics, before.get(p.slug) ?? {})) },
      }));
    }

    return result;
  }

  // ─────────────────────────── Site detail ───────────────────────────

  async project(slug: string, range: Range, withComparison: boolean) {
    this.assertRange(range);

    const project = await this.prisma.project.findUnique({ where: { slug } });
    if (!project) throw new NotFoundException(`No existe el proyecto "${slug}"`);

    const definitions = await this.definitions();

    const [
      totals, series, visitors, country, device, paths, elements, channel, source, campaign, hour,
      region, city, browser, os, language, screen, landing, exit, acquisition, event,
    ] = await Promise.all([
      this.sumTotals(range, definitions, project.id),
      this.dailySeries(range, project.id),
      this.visitorStats.stats(range, project.id),
      this.breakdown(range, project.id, 'country', 'visits'),
      this.breakdown(range, project.id, 'device', 'visits'),
      // Pages also carry their clicks: they share the `path` dimension.
      this.breakdown(range, project.id, 'path', 'page_views', 50),
      // Where clicks happen: "path | section | label", already sorted by clicks.
      this.breakdown(range, project.id, 'element', 'clicks', 100),
      this.breakdown(range, project.id, 'channel', 'visits'),
      this.breakdown(range, project.id, 'source', 'visits'),
      this.breakdown(range, project.id, 'campaign', 'visits'),
      // All 24 hours, with visits and page views; the panel sorts them.
      this.breakdown(range, project.id, 'hour', 'visits', 24),
      this.breakdown(range, project.id, 'region', 'visits'),
      this.breakdown(range, project.id, 'city', 'visits'),
      this.breakdown(range, project.id, 'browser', 'visits'),
      this.breakdown(range, project.id, 'os', 'visits'),
      this.breakdown(range, project.id, 'language', 'visits'),
      this.breakdown(range, project.id, 'screen', 'visits'),
      this.breakdown(range, project.id, 'landing', 'visits', 50),
      this.breakdown(range, project.id, 'exit', 'visits', 50),
      // "channel | source | landing": how people arrive, and where.
      this.breakdown(range, project.id, 'acquisition', 'visits', 50),
      // Custom events with their conversions on the same row.
      this.breakdown(range, project.id, 'event', 'custom_events', 50),
    ]);

    const current = withDerived(totals, definitions);
    const excluded = await this.excluded(range, project.id, current.visits ?? 0);

    const result: Record<string, unknown> = {
      project: {
        slug: project.slug,
        name: project.name,
        domain: project.domain,
        kind: project.kind,
        timezone: project.timezone,
        lastPushAt: project.lastPushAt,
        // Classified on the server: the browser's clock may be wrong.
        ...this.freshness.classify(project.lastPushAt),
      },
      range,
      totals: current,
      excluded,
      series,
      visitors,
      breakdowns: {
        country, device, path: paths, element: elements, channel, source, campaign, hour,
        region, city, browser, os, language, screen, landing, exit, acquisition, event,
      },
    };

    if (withComparison) {
      const previous = this.previousRange(range);
      const deltas = compare(
        { ...current, unique_visitors: visitors.unique },
        {
          ...withDerived(await this.sumTotals(previous, definitions, project.id), definitions),
          unique_visitors: (await this.visitorStats.stats(previous, project.id)).unique,
        },
      );
      result.comparison = { range: previous, deltas: judged(deltas) };
    }

    return result;
  }

  /**
   * What the exclusion rules took out of a site in the range, by rule. Null
   * when nothing was: the panel shows nothing rather than "0 excluded".
   * The share is computed here, at read time, and never stored.
   */
  private async excluded(range: Range, projectId: string, visits: number): Promise<ExcludedTraffic | null> {
    const rows = await this.prisma.metricDaily.groupBy({
      by: ['dimension', 'dimValue'],
      where: {
        projectId,
        metricKey: 'excluded_visits',
        dimension: { in: [TOTAL_DIMENSION, EXCLUSION_RULE_DIMENSION] },
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
    });

    const total = num(rows.find((r) => r.dimension === TOTAL_DIMENSION)?._sum.value ?? null);
    if (total === 0) return null;

    const perRule = rows.filter((r) => r.dimension === EXCLUSION_RULE_DIMENSION);
    // A deleted rule leaves its id on the days it can no longer recompute.
    const names = new Map(
      (
        await this.prisma.exclusionRule.findMany({
          where: { id: { in: perRule.map((r) => r.dimValue) } },
          select: { id: true, name: true },
        })
      ).map((rule) => [rule.id, rule.name]),
    );

    const incoming = visits + total;
    return {
      total,
      visitsIncludingExcluded: incoming,
      byRule: perRule
        .map((r) => {
          const excludedVisits = num(r._sum.value);
          const share = excludedVisits / incoming;
          return {
            ruleId: r.dimValue,
            name: names.get(r.dimValue) ?? null,
            visits: excludedVisits,
            share,
            warning: share > EXCLUSION_WARNING_SHARE,
          };
        })
        // Most first; on a tie, a rule that still exists before a deleted one.
        .sort((a, b) => b.visits - a.visits || Number(a.name === null) - Number(b.name === null)),
    };
  }

  // ─────────────────────────── Visitors ───────────────────────────

  async visitors(range: Range, slug?: string) {
    this.assertRange(range);
    if (!slug) return this.visitorStats.stats(range);

    const project = await this.prisma.project.findUnique({ where: { slug }, select: { id: true } });
    if (!project) throw new NotFoundException(`No existe el proyecto "${slug}"`);
    return this.visitorStats.stats(range, project.id);
  }

  // ─────────────────────────── Comparison ───────────────────────────

  async compareProjects(slugs: string[], metricKey: string, range: Range) {
    this.assertRange(range);
    if (slugs.length === 0) throw new BadRequestException('Indica al menos un sitio');
    if (slugs.length > 14) throw new BadRequestException('Como mucho 14 sitios');

    const definition = INTERNAL_METRIC_KEYS.includes(metricKey)
      ? null
      : await this.prisma.metricDefinition.findUnique({ where: { key: metricKey } });
    if (!definition) throw new BadRequestException(`Métrica desconocida: "${metricKey}"`);
    if (definition.derivedFrom) {
      throw new BadRequestException(
        `"${metricKey}" es una métrica derivada y no tiene serie propia. ` +
          'Compara sus componentes o usa la ficha del proyecto.',
      );
    }

    const projects = await this.prisma.project.findMany({ where: { slug: { in: slugs } } });
    const missing = slugs.filter((s) => !projects.some((p) => p.slug === s));
    if (missing.length) throw new NotFoundException(`No existen: ${missing.join(', ')}`);

    this.assertSingleCurrency(definition.unit, projects);

    const rows = await this.prisma.metricDaily.groupBy({
      by: ['projectId', 'date'],
      where: {
        projectId: { in: projects.map((p) => p.id) },
        metricKey,
        dimension: TOTAL_DIMENSION,
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
      orderBy: { date: 'asc' },
    });

    return {
      range,
      metric: { key: definition.key, label: definition.label, unit: definition.unit },
      series: projects.map((p) => ({
        slug: p.slug,
        name: p.name,
        points: rows
          .filter((r) => r.projectId === p.id)
          .map((r) => ({ date: iso(r.date), value: num(r._sum.value) })),
      })),
    };
  }


  // ─────────────────────────── Base queries ───────────────────────────

  /**
   * One total per metric for the range, honoring each metric's aggregation.
   *
   * Most metrics are daily counts and get summed — `orders: 12` on Monday and
   * `orders: 8` on Tuesday is 20 orders that week. A metric declared `LAST`
   * is a snapshot, not a daily amount — CONTRATO.md's example is a project's
   * total registered users: summing seven days of "500 users" would claim
   * 3500 users. For those, the range's answer is the most recent day's value.
   */
  private async sumTotals(range: Range, definitions: MetricMeta[], projectId?: string): Promise<MetricTotals> {
    const rows = await this.prisma.metricDaily.groupBy({
      by: ['metricKey', 'date'],
      where: {
        ...(projectId ? { projectId } : {}),
        metricKey: { notIn: INTERNAL_METRIC_KEYS },
        dimension: TOTAL_DIMENSION,
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
    });

    const byMetric = new Map<string, Array<{ date: Date; value: number }>>();
    for (const row of rows) {
      const points = byMetric.get(row.metricKey) ?? [];
      points.push({ date: row.date, value: num(row._sum.value) });
      byMetric.set(row.metricKey, points);
    }

    const aggregationOf = new Map(definitions.map((d) => [d.key, d.aggregation]));
    return Object.fromEntries(
      [...byMetric.entries()].map(([metricKey, points]) => [
        metricKey,
        reduceAggregated(points, aggregationOf.get(metricKey) ?? Aggregation.SUM),
      ]),
    );
  }

  private async sumTotalsByProject(range: Range, definitions: MetricMeta[]) {
    const rows = await this.prisma.metricDaily.groupBy({
      by: ['projectId', 'metricKey', 'date'],
      where: {
        metricKey: { notIn: INTERNAL_METRIC_KEYS },
        dimension: TOTAL_DIMENSION,
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
    });

    const byGroup = new Map<string, { projectId: string; metricKey: string; points: Array<{ date: Date; value: number }> }>();
    for (const row of rows) {
      const groupKey = `${row.projectId}\u0000${row.metricKey}`;
      const group = byGroup.get(groupKey) ?? { projectId: row.projectId, metricKey: row.metricKey, points: [] };
      group.points.push({ date: row.date, value: num(row._sum.value) });
      byGroup.set(groupKey, group);
    }

    const aggregationOf = new Map(definitions.map((d) => [d.key, d.aggregation]));
    return [...byGroup.values()].map((g) => ({
      projectId: g.projectId,
      metricKey: g.metricKey,
      value: reduceAggregated(g.points, aggregationOf.get(g.metricKey) ?? Aggregation.SUM),
    }));
  }

  /** Daily series for a project, or for the whole group if none is given. */
  private async dailySeries(range: Range, projectId?: string) {
    const rows = await this.prisma.metricDaily.groupBy({
      by: ['date', 'metricKey'],
      where: {
        ...(projectId ? { projectId } : {}),
        metricKey: { notIn: INTERNAL_METRIC_KEYS },
        dimension: TOTAL_DIMENSION,
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
      orderBy: { date: 'asc' },
    });

    const byDate = new Map<string, MetricTotals>();
    for (const row of rows) {
      const date = iso(row.date);
      const bucket = byDate.get(date) ?? {};
      bucket[row.metricKey] = num(row._sum.value);
      byDate.set(date, bucket);
    }

    // Days without data are filled with an explicit gap: a chart that joins
    // day 3 to day 7 with a straight line suggests a trend that never
    // happened.
    const out: Array<{ date: string; metrics: MetricTotals }> = [];
    for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
      out.push({ date: d, metrics: byDate.get(d) ?? {} });
    }
    return out;
  }

  /** A dimension summed over the range, for one project or, without one, the whole group. */
  private async breakdown(
    range: Range,
    projectId: string | undefined,
    dimension: string,
    rankBy: string,
    limit = LIMIT,
  ) {
    const rows = await this.prisma.metricDaily.groupBy({
      by: ['dimValue', 'metricKey'],
      where: {
        ...(projectId ? { projectId } : {}),
        dimension,
        date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
      },
      _sum: { value: true },
    });

    const byValue = new Map<string, MetricTotals>();
    for (const row of rows) {
      const bucket = byValue.get(row.dimValue) ?? {};
      bucket[row.metricKey] = num(row._sum.value);
      byValue.set(row.dimValue, bucket);
    }

    const definitions = await this.definitions();

    return [...byValue.entries()]
      .map(([value, metrics]) => ({ value, metrics: withDerived(metrics, definitions) }))
      .sort((a, b) => (b.metrics[rankBy] ?? 0) - (a.metrics[rankBy] ?? 0))
      .slice(0, limit);
  }

  /**
   * One metric's daily series per site: traffic by project in one chart.
   * Days without data are gaps, as in `dailySeries`.
   */
  private async seriesByProject(range: Range, metricKey: string) {
    const [rows, projects] = await Promise.all([
      this.prisma.metricDaily.groupBy({
        by: ['projectId', 'date'],
        where: {
          metricKey,
          dimension: TOTAL_DIMENSION,
          date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
        },
        _sum: { value: true },
      }),
      this.prisma.project.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }] }),
    ]);

    return projects
      .filter((p) => rows.some((r) => r.projectId === p.id))
      .map((p) => {
        const byDate = new Map(
          rows.filter((r) => r.projectId === p.id).map((r) => [iso(r.date), num(r._sum.value)]),
        );
        const points: Array<{ date: string; value: number | null }> = [];
        for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
          points.push({ date: d, value: byDate.get(d) ?? null });
        }
        return { slug: p.slug, name: p.name, points };
      });
  }

  /**
   * The group's most viewed pages. Each carries its site: `/es` on the
   * corporate site and `/es` on Take are different pages, and summing them
   * would say nothing about either.
   */
  private async topPages(range: Range, limit = LIMIT) {
    const [rows, projects] = await Promise.all([
      this.prisma.metricDaily.groupBy({
        by: ['projectId', 'dimValue'],
        where: {
          metricKey: 'page_views',
          dimension: 'path',
          dimValue: { not: OTHER },
          date: { gte: toUtcDate(range.from), lte: toUtcDate(range.to) },
        },
        _sum: { value: true },
      }),
      this.prisma.project.findMany({ select: { id: true, slug: true, name: true } }),
    ]);
    const byId = new Map(projects.map((p) => [p.id, p]));

    return rows
      .map((r) => ({
        project: { slug: byId.get(r.projectId)?.slug ?? '', name: byId.get(r.projectId)?.name ?? '' },
        path: r.dimValue,
        pageViews: num(r._sum.value),
      }))
      .sort((a, b) => b.pageViews - a.pageViews)
      .slice(0, limit);
  }

  private async decorateProjects(
    rows: Array<{ projectId: string; metricKey: string; value: number }>,
    definitions: MetricMeta[],
  ): Promise<ProjectSummary[]> {
    const projects = await this.prisma.project.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: 'asc' }],
    });

    return projects.map((p) => {
      const totals: MetricTotals = {};
      for (const row of rows) {
        if (row.projectId === p.id) totals[row.metricKey] = row.value;
      }
      return {
        slug: p.slug,
        name: p.name,
        kind: p.kind,
        domain: p.domain,
        metrics: withDerived(totals, definitions),
      };
    });
  }

  private async definitions(): Promise<MetricMeta[]> {
    const rows = await this.prisma.metricDefinition.findMany({ orderBy: { sortOrder: 'asc' } });
    return rows.map((r) => ({
      key: r.key,
      label: r.label,
      unit: r.unit,
      aggregation: r.aggregation,
      derivedFrom: r.derivedFrom as MetricMeta['derivedFrom'],
    }));
  }

  // ─────────────────────────── Safeguards ───────────────────────────

  private assertRange(range: Range): void {
    if (!isIsoDate(range.from) || !isIsoDate(range.to)) {
      throw new BadRequestException('Las fechas deben existir en el calendario');
    }
    if (range.from > range.to) {
      throw new BadRequestException('`from` no puede ser posterior a `to`');
    }
  }

  /**
   * Prevents summing money in different currencies.
   *
   * Take bills in USD and CUP, Iris in BOB, Invoices in EUR/USD. A
   * `SUM(revenue)` across those projects gives a meaningless number that
   * would end up on a slide. Better to fail here than to produce it.
   */
  private assertSingleCurrency(unit: MetricUnit, projects: Array<{ currency: string | null }>): void {
    if (unit !== MetricUnit.CURRENCY) return;

    const currencies = new Set(projects.map((p) => p.currency).filter(Boolean));
    if (currencies.size > 1) {
      throw new BadRequestException(
        `No se pueden agregar importes en monedas distintas (${[...currencies].join(', ')}). ` +
          'Compara los sitios por separado: la conversión de divisa está fuera de alcance.',
      );
    }
  }

  /** Previous period of the same length, right before the current one. */
  previousRange(range: Range): Range {
    const span = daysBetween(range.from, range.to) + 1;
    return { from: addDays(range.from, -span), to: addDays(range.from, -1) };
  }
}

/** Adds to each delta whether it is good news: fewer cancellations is a rise. */
function judged(deltas: Record<string, Delta>): Record<string, Delta & { improved: boolean | null }> {
  return Object.fromEntries(
    Object.entries(deltas).map(([key, d]) => [key, { ...d, improved: isImprovement(key, d.change) }]),
  );
}

/** How many values a breakdown returns by default. */
const LIMIT = 20;
/** No limit: for breakdowns that are also counted (how many countries). */
const ALL = Number.MAX_SAFE_INTEGER;

/** The real values of a breakdown: without the unknown and the rest-of-top buckets. */
function named<T extends { value: string }>(slices: T[]): T[] {
  return slices.filter((s) => s.value !== UNKNOWN && s.value !== OTHER);
}

/** Prisma returns Decimals as objects; the JSON must carry numbers. */
function num(value: Prisma.Decimal | null): number {
  return value ? Number(value) : 0;
}

/**
 * Reduces a metric's daily points to the range's single answer, per its
 * declared aggregation. `SUM` (the default) adds every day; `LAST` keeps
 * only the most recent day, for snapshots like a running user count; `MAX`
 * keeps the highest day, for things like a position that shouldn't be added.
 */
function reduceAggregated(points: Array<{ date: Date; value: number }>, aggregation: Aggregation): number {
  if (aggregation === Aggregation.LAST) {
    return points.reduce((latest, p) => (p.date > latest.date ? p : latest)).value;
  }
  if (aggregation === Aggregation.MAX) {
    return Math.max(...points.map((p) => p.value));
  }
  return points.reduce((sum, p) => sum + p.value, 0);
}

function iso(date: Date): IsoDate {
  return date.toISOString().slice(0, 10);
}
