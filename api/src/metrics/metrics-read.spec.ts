import 'dotenv/config';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaClient, ProjectKind, SiteEventType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { MetricsService } from './metrics.service';
import { VisitorsService } from './visitors.service';
import { RealtimeService, RECENT_EVENTS } from './realtime.service';
import { FreshnessService } from '../ingestion/freshness.service';
import { EventRollupService } from '../ingestion/event-rollup.service';
import { FactWriterService } from '../ingestion/fact-writer.service';
import { addDays, toUtcDate } from '../ingestion/common/dates';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * The read side against a real Postgres: what matters —distinct visitors,
 * breakdowns summed over a range, the last minutes of events— lives in SQL.
 *
 * Other spec files write to the same database in parallel, so the group-wide
 * reads use days in 2031, which nothing else touches, and real-time checks
 * look at these projects' own entries rather than at global totals.
 */
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
const db = prisma as unknown as PrismaService;
const visitors = new VisitorsService(db);
const metrics = new MetricsService(db, new FreshnessService(db), visitors);
const realtime = new RealtimeService(db, new EventRollupService(db, new FactWriterService(db)));

/**
 * The service returns loosely typed views (`Record<string, unknown>`); the
 * tests read into them freely.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type View = Record<string, any>;

const PREFIX = 'test-metrics-read';
let alpha: { id: string; slug: string };
let beta: { id: string; slug: string };

const RANGE = { from: '2031-05-10', to: '2031-05-12' };

async function metric(projectId: string, date: string, metricKey: string, value: number, dimension = 'total', dimValue = '__total__') {
  await prisma.metricDaily.create({
    data: { projectId, date: toUtcDate(date), metricKey, dimension, dimValue, value },
  });
}

async function seen(projectId: string, date: string, ...visitorIds: string[]) {
  await prisma.visitorDaily.createMany({
    data: visitorIds.map((visitorId) => ({ projectId, date: toUtcDate(date), visitorId })),
  });
}

beforeAll(async () => {
  await prisma.project.deleteMany({ where: { slug: { startsWith: PREFIX } } });
  const create = (suffix: string, sortOrder: number) =>
    prisma.project.create({
      data: {
        slug: `${PREFIX}-${suffix}`,
        name: `Read ${suffix}`,
        domain: `${PREFIX}-${suffix}.invalid`,
        kind: ProjectKind.OWN,
        sortOrder,
      },
      select: { id: true, slug: true },
    });
  alpha = await create('alpha', 9001);
  beta = await create('beta', 9002);
});

beforeEach(async () => {
  for (const p of [alpha, beta]) {
    await prisma.metricDaily.deleteMany({ where: { projectId: p.id } });
    await prisma.visitorDaily.deleteMany({ where: { projectId: p.id } });
    await prisma.siteEvent.deleteMany({ where: { projectId: p.id } });
    await prisma.exclusionRule.deleteMany({ where: { projectId: p.id } });
  }
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { slug: { startsWith: PREFIX } } });
  await prisma.$disconnect();
});

describe('VisitorsService', () => {
  it('tells new from returning visitors within a range', async () => {
    await seen(alpha.id, '2031-05-01', 'visitor-old');
    await seen(alpha.id, '2031-05-10', 'visitor-old', 'visitor-new');
    // Seen twice in the range: still one visitor.
    await seen(alpha.id, '2031-05-11', 'visitor-new');

    const stats = await visitors.stats(RANGE, alpha.id);

    expect(stats).toMatchObject({ unique: 2, new: 1, returning: 1, since: '2031-05-01' });
    expect(stats.daily).toEqual([
      { date: '2031-05-10', value: 2 },
      { date: '2031-05-11', value: 1 },
      // A day without identified visitors is a gap, not a zero.
      { date: '2031-05-12', value: null },
    ]);
  });

  it('counts the same id on two sites as two visitors: each site has its own cookie', async () => {
    await seen(alpha.id, '2031-05-10', 'visitor-shared');
    await seen(beta.id, '2031-05-10', 'visitor-shared');

    expect((await visitors.stats(RANGE)).unique).toBe(2);
    expect((await visitors.stats(RANGE, beta.id)).unique).toBe(1);
  });

  it('says there is no history before a site sends v2', async () => {
    expect(await visitors.stats(RANGE, alpha.id)).toMatchObject({ unique: 0, new: 0, returning: 0, since: null });
  });
});

describe('MetricsService.visitors', () => {
  it('reads one site by slug', async () => {
    await seen(alpha.id, '2031-05-10', 'visitor-a');

    expect((await metrics.visitors(RANGE, alpha.slug)).unique).toBe(1);
  });

  it('rejects an unknown site and a reversed range', async () => {
    await expect(metrics.visitors(RANGE, `${PREFIX}-nope`)).rejects.toThrow(NotFoundException);
    await expect(metrics.visitors({ from: '2031-05-12', to: '2031-05-10' })).rejects.toThrow(BadRequestException);
  });
});

describe('MetricsService.overview', () => {
  beforeEach(async () => {
    await metric(alpha.id, '2031-05-10', 'visits', 10);
    await metric(alpha.id, '2031-05-11', 'visits', 5);
    await metric(beta.id, '2031-05-10', 'visits', 3);
    await metric(alpha.id, '2031-05-10', 'visits', 6, 'country', 'BO');
    await metric(alpha.id, '2031-05-10', 'visits', 4, 'country', '__unknown__');
    await metric(beta.id, '2031-05-10', 'visits', 3, 'country', 'PE');
    await metric(alpha.id, '2031-05-10', 'visits', 10, 'source', 'google.com');
    await metric(beta.id, '2031-05-10', 'visits', 3, 'source', '__other__');
    await metric(alpha.id, '2031-05-10', 'page_views', 7, 'path', '/es');
    await metric(beta.id, '2031-05-10', 'page_views', 9, 'path', '/es');
    await metric(alpha.id, '2031-05-10', 'custom_events', 2, 'event', 'contact_submit');
    await seen(alpha.id, '2031-05-10', 'visitor-a', 'visitor-b');
  });

  it('adds the group breakdowns, counts and per-site series', async () => {
    const view = (await metrics.overview(RANGE, false)) as View;

    expect(view.counts).toEqual({ activeProjects: 2, countries: 2, sources: 1 });
    expect(view.breakdowns.country.map((s: { value: string }) => s.value)).toEqual(['BO', '__unknown__', 'PE']);
    expect(view.breakdowns.event).toEqual([{ value: 'contact_submit', metrics: { custom_events: 2 } }]);
    expect(view.visitors.unique).toBe(2);

    const alphaSeries = view.seriesByProject.find((s: { slug: string }) => s.slug === alpha.slug);
    expect(alphaSeries.points).toEqual([
      { date: '2031-05-10', value: 10 },
      { date: '2031-05-11', value: 5 },
      { date: '2031-05-12', value: null },
    ]);
  });

  it('keeps the most recent day per project for a metric declared LAST', async () => {
    await prisma.metricDefinition.upsert({
      where: { key: 'users_total' },
      update: { aggregation: 'LAST' },
      create: { key: 'users_total', label: 'Usuarios registrados', unit: 'COUNT', aggregation: 'LAST' },
    });
    await metric(alpha.id, '2031-05-10', 'users_total', 10);
    await metric(alpha.id, '2031-05-11', 'users_total', 12);
    await metric(beta.id, '2031-05-10', 'users_total', 40);
    await metric(beta.id, '2031-05-11', 'users_total', 42);

    const view = (await metrics.overview(RANGE, false)) as View;
    const bySlug = Object.fromEntries(view.projects.map((p: { slug: string; metrics: Record<string, number> }) => [p.slug, p.metrics]));

    expect(bySlug[alpha.slug].users_total).toBe(12);
    expect(bySlug[beta.slug].users_total).toBe(42);
  });

  it('lists top pages with their site: the same path on two sites is two pages', async () => {
    const view = (await metrics.overview(RANGE, false)) as View;

    expect(view.topPages).toEqual([
      { project: { slug: beta.slug, name: 'Read beta' }, path: '/es', pageViews: 9 },
      { project: { slug: alpha.slug, name: 'Read alpha' }, path: '/es', pageViews: 7 },
    ]);
  });

  it('compares unique visitors with the previous period', async () => {
    // The previous period of 10–12 May is 7–9 May.
    await seen(alpha.id, '2031-05-08', 'visitor-a');

    const view = (await metrics.overview(RANGE, true)) as View;

    expect(view.comparison.deltas.unique_visitors).toMatchObject({ current: 2, previous: 1, change: 1, improved: true });
  });

  it('compares each site with its own previous period, not with the group', async () => {
    // Alpha had 30 visits on 8 May and has 15 now: it falls while the group
    // (18 now against 30 before) falls less. Beta had nothing before.
    await metric(alpha.id, '2031-05-08', 'visits', 30);

    const view = (await metrics.overview(RANGE, true)) as View;
    const bySlug = Object.fromEntries(view.projects.map((p: { slug: string }) => [p.slug, p]));

    expect(bySlug[alpha.slug].comparison.deltas.visits).toMatchObject({ current: 15, previous: 30, change: -0.5, improved: false });
    expect(bySlug[beta.slug].comparison.deltas.visits).toMatchObject({ current: 3, previous: 0, change: null, improved: null });
    expect(view.comparison.deltas.visits).toMatchObject({ current: 18, previous: 30 });
  });

  it('leaves the sites without a comparison when none is asked for', async () => {
    const view = (await metrics.overview(RANGE, false)) as View;
    expect(view.projects.every((p: { comparison?: unknown }) => p.comparison === undefined)).toBe(true);
  });
});

describe('MetricsService.compareProjects', () => {
  it('refuses to add money in different currencies', async () => {
    await prisma.project.update({ where: { id: alpha.id }, data: { currency: 'USD' } });
    await prisma.project.update({ where: { id: beta.id }, data: { currency: 'BOB' } });
    await prisma.metricDefinition.upsert({
      where: { key: 'revenue' },
      update: {},
      create: { key: 'revenue', label: 'Ingresos', unit: 'CURRENCY' },
    });
    try {
      await expect(metrics.compareProjects([alpha.slug, beta.slug], 'revenue', RANGE)).rejects.toThrow(
        /monedas distintas/,
      );
      // One currency is fine.
      await expect(metrics.compareProjects([alpha.slug], 'revenue', RANGE)).resolves.toBeTruthy();
    } finally {
      await prisma.project.updateMany({ where: { id: { in: [alpha.id, beta.id] } }, data: { currency: null } });
    }
  });

  it('caps how many sites can be compared at once', async () => {
    const many = Array.from({ length: 15 }, (_, i) => `site-${i}`);
    await expect(metrics.compareProjects(many, 'visits', RANGE)).rejects.toThrow(/Como mucho/);
  });
});

describe('MetricsService.project', () => {
  it('returns the v2 breakdowns and the visitors of the site', async () => {
    await metric(alpha.id, '2031-05-10', 'visits', 4);
    await metric(alpha.id, '2031-05-10', 'visits', 3, 'device', 'mobile');
    await metric(alpha.id, '2031-05-10', 'visits', 4, 'acquisition', 'Organic Search | google.com | /es');
    await metric(alpha.id, '2031-05-10', 'custom_events', 5, 'event', 'contact_submit');
    await metric(alpha.id, '2031-05-10', 'conversions', 5, 'event', 'contact_submit');
    await seen(alpha.id, '2031-05-10', 'visitor-a');

    const view = (await metrics.project(alpha.slug, RANGE, true)) as View;

    expect(Object.keys(view.breakdowns).sort()).toEqual(
      [
        'acquisition', 'browser', 'campaign', 'channel', 'city', 'country', 'device', 'element', 'event',
        'exit', 'hour', 'landing', 'language', 'os', 'path', 'region', 'screen', 'source',
      ].sort(),
    );
    expect(view.breakdowns.device).toEqual([{ value: 'mobile', metrics: { visits: 3 } }]);
    expect(view.breakdowns.event).toEqual([
      { value: 'contact_submit', metrics: { custom_events: 5, conversions: 5 } },
    ]);
    expect(view.breakdowns.acquisition[0].value).toBe('Organic Search | google.com | /es');
    expect(view.visitors).toMatchObject({ unique: 1, new: 1 });
    expect(view.comparison.deltas.unique_visitors).toMatchObject({ current: 1, previous: 0, change: null });
  });

  it('rejects an unknown site', async () => {
    await expect(metrics.project(`${PREFIX}-nope`, RANGE, false)).rejects.toThrow(NotFoundException);
  });

  it('keeps the highest day for a metric declared MAX, instead of summing the range', async () => {
    // A position or a peak: three days at 4, 9 and 6 peaked at 9, not 19.
    await prisma.metricDefinition.upsert({
      where: { key: 'peak_concurrent' },
      update: { aggregation: 'MAX' },
      create: { key: 'peak_concurrent', label: 'Pico simultáneo', unit: 'COUNT', aggregation: 'MAX' },
    });
    await metric(alpha.id, '2031-05-10', 'peak_concurrent', 4);
    await metric(alpha.id, '2031-05-11', 'peak_concurrent', 9);
    await metric(alpha.id, '2031-05-12', 'peak_concurrent', 6);

    const view = (await metrics.project(alpha.slug, RANGE, false)) as View;
    expect(view.totals.peak_concurrent).toBe(9);
  });

  it('keeps the most recent day for a metric declared LAST, instead of summing the range', async () => {
    // A snapshot like a project's running user count: summing three days of
    // "10, 12, 15 users" must never read as "37 users".
    await prisma.metricDefinition.upsert({
      where: { key: 'users_total' },
      update: { aggregation: 'LAST' },
      create: { key: 'users_total', label: 'Usuarios registrados', unit: 'COUNT', aggregation: 'LAST' },
    });
    await metric(alpha.id, '2031-05-10', 'users_total', 10);
    await metric(alpha.id, '2031-05-11', 'users_total', 12);
    await metric(alpha.id, '2031-05-12', 'users_total', 15);

    const view = (await metrics.project(alpha.slug, RANGE, false)) as View;
    expect(view.totals.users_total).toBe(15);
  });
});

describe('excluded traffic', () => {
  it('reports what the rules took out, by rule, with its share and a warning past 20 %', async () => {
    const kept = await prisma.exclusionRule.create({ data: { projectId: alpha.id, name: 'Verificación diaria', city: 'Raleigh' } });
    await metric(alpha.id, '2031-05-10', 'visits', 6);
    await metric(alpha.id, '2031-05-11', 'visits', 2);
    await metric(alpha.id, '2031-05-10', 'excluded_visits', 1);
    await metric(alpha.id, '2031-05-11', 'excluded_visits', 3);
    await metric(alpha.id, '2031-05-10', 'excluded_visits', 1, 'exclusion_rule', kept.id);
    await metric(alpha.id, '2031-05-11', 'excluded_visits', 1, 'exclusion_rule', kept.id);
    // A rule deleted after these days could no longer be recomputed.
    await metric(alpha.id, '2031-05-11', 'excluded_visits', 2, 'exclusion_rule', '00000000-0000-4000-8000-000000000000');

    const view = (await metrics.project(alpha.slug, RANGE, false)) as View;

    expect(view.excluded).toEqual({
      total: 4,
      visitsIncludingExcluded: 12,
      byRule: [
        { ruleId: kept.id, name: 'Verificación diaria', visits: 2, share: 2 / 12, warning: false },
        { ruleId: '00000000-0000-4000-8000-000000000000', name: null, visits: 2, share: 2 / 12, warning: false },
      ],
    });
  });

  it('warns about a rule that takes out more than a fifth of what arrived', async () => {
    const rule = await prisma.exclusionRule.create({ data: { projectId: alpha.id, name: 'Ancha', device: 'desktop' } });
    await metric(alpha.id, '2031-05-10', 'visits', 3);
    await metric(alpha.id, '2031-05-10', 'excluded_visits', 1);
    await metric(alpha.id, '2031-05-10', 'excluded_visits', 1, 'exclusion_rule', rule.id);

    const view = (await metrics.project(alpha.slug, RANGE, false)) as View;
    expect(view.excluded.byRule[0]).toMatchObject({ share: 0.25, warning: true });
  });

  it('is null when nothing was excluded, and never counts as a figure of the site', async () => {
    await metric(alpha.id, '2031-05-10', 'visits', 5);
    expect(((await metrics.project(alpha.slug, RANGE, false)) as View).excluded).toBeNull();

    await metric(alpha.id, '2031-05-11', 'excluded_visits', 2);
    const view = (await metrics.project(alpha.slug, RANGE, false)) as View;
    expect(view.totals).not.toHaveProperty('excluded_visits');
    expect(view.series.every((day: View) => !('excluded_visits' in day.metrics))).toBe(true);

    const overview = (await metrics.overview(RANGE, false)) as View;
    expect(overview.totals).not.toHaveProperty('excluded_visits');
    expect(overview.projects.find((p: View) => p.slug === alpha.slug).metrics).not.toHaveProperty('excluded_visits');
    await expect(metrics.compareProjects([alpha.slug], 'excluded_visits', RANGE)).rejects.toThrow(/Métrica desconocida/);
  });
});

describe('RealtimeService', () => {
  async function event(projectId: string, sessionId: string, minutesAgo: number, extra: Record<string, unknown> = {}) {
    await prisma.siteEvent.create({
      data: {
        projectId,
        type: SiteEventType.PAGE_VIEW,
        sessionId,
        path: '/es',
        occurredAt: new Date(Date.now() - minutesAgo * 60_000),
        ...extra,
      },
    });
  }

  it('counts the sessions active in the window, per site', async () => {
    await event(alpha.id, 'session-rt-a1', 1);
    await event(alpha.id, 'session-rt-a1', 2);
    await event(alpha.id, 'session-rt-a2', 3);
    // Outside the five minutes.
    await event(alpha.id, 'session-rt-a3', 20);
    await event(beta.id, 'session-rt-b1', 1);

    const one = await realtime.snapshot(alpha.slug);
    expect(one.minutes).toBe(5);
    expect(one.activeVisitors).toBe(2);
    expect(one.byProject).toEqual([{ slug: alpha.slug, name: 'Read alpha', activeVisitors: 2 }]);

    const group = await realtime.snapshot();
    expect(group.byProject).toEqual(
      expect.arrayContaining([
        { slug: alpha.slug, name: 'Read alpha', activeVisitors: 2 },
        { slug: beta.slug, name: 'Read beta', activeVisitors: 1 },
      ]),
    );
  });

  it('widens the window when asked, within bounds', async () => {
    await event(alpha.id, 'session-rt-a3', 20);

    expect((await realtime.snapshot(alpha.slug, 30)).activeVisitors).toBe(1);
    expect((await realtime.snapshot(alpha.slug, 500)).minutes).toBe(60);
    expect((await realtime.snapshot(alpha.slug, 0)).minutes).toBe(5);
  });

  it('lists the latest events with their site, origin and detail', async () => {
    await event(alpha.id, 'session-rt-a1', 3, { referrer: 'google.com', country: 'BO', city: 'La Paz', device: 'mobile' });
    await event(alpha.id, 'session-rt-a1', 2, {
      type: SiteEventType.CLICK, section: 'hero', label: 'Contacto', referrer: 'ignored.com',
    });
    await event(alpha.id, 'session-rt-a1', 1, { type: SiteEventType.CUSTOM, name: 'contact_submit' });

    const snap = await realtime.snapshot(alpha.slug);

    expect(snap.recent.map((e) => [e.type, e.source, e.detail])).toEqual([
      ['custom', null, 'contact_submit'],
      ['click', null, 'Contacto'],
      ['page_view', 'google.com', null],
    ]);
    expect(snap.recent[2]).toMatchObject({ project: { slug: alpha.slug, name: 'Read alpha' }, country: 'BO', city: 'La Paz', device: 'mobile' });
    expect(snap.lastEventAt).toEqual(snap.recent[0].at);
  });

  it('caps the list of latest events', async () => {
    for (let i = 0; i < RECENT_EVENTS + 5; i++) await event(alpha.id, `session-rt-${i}`, 1 + i / 100);

    expect((await realtime.snapshot(alpha.slug)).recent).toHaveLength(RECENT_EVENTS);
  });

  it('is empty for a quiet site and rejects an unknown one', async () => {
    expect(await realtime.snapshot(beta.slug)).toMatchObject({ activeVisitors: 0, byProject: [], recent: [], lastEventAt: null });
    await expect(realtime.snapshot(`${PREFIX}-nope`)).rejects.toThrow(NotFoundException);
  });
});

describe('dates used by these tests', () => {
  it('keep the previous period inside 2031', () => {
    expect(addDays(RANGE.from, -3)).toBe('2031-05-07');
  });
});

describe('RealtimeService with exclusion rules', () => {
  const RALEIGH = { country: 'US', city: 'Raleigh', device: 'desktop' };

  async function event(projectId: string, sessionId: string, minutesAgo: number, extra: Record<string, unknown> = {}) {
    await prisma.siteEvent.create({
      data: {
        projectId,
        type: SiteEventType.PAGE_VIEW,
        sessionId,
        path: '/privacy',
        occurredAt: new Date(Date.now() - minutesAgo * 60_000),
        ...extra,
      },
    });
  }

  it('hides the visits a rule takes out, from the count and from the latest events', async () => {
    await prisma.exclusionRule.create({
      data: { projectId: alpha.id, name: 'Verificación diaria', city: 'Raleigh', paths: ['/privacy'], onlyPaths: true },
    });
    await event(alpha.id, 'session-rt-bot', 1, RALEIGH);
    // Someone in Raleigh who went on to the home page is a person.
    await event(alpha.id, 'session-rt-reader', 3, RALEIGH);
    await event(alpha.id, 'session-rt-reader', 2, { ...RALEIGH, path: '/' });
    await event(alpha.id, 'session-rt-bo', 1, { country: 'BO', city: 'La Paz', path: '/' });
    // Days ago: a quiet site's latest events are old, and still judged.
    await event(alpha.id, 'session-rt-old-bot', 60 * 24 * 3, RALEIGH);
    await event(beta.id, 'session-rt-beta', 1, RALEIGH);

    const one = await realtime.snapshot(alpha.slug);
    expect(one.activeVisitors).toBe(2);
    expect(one.recent.map((e) => e.path)).toEqual(['/', '/', '/privacy']);
    expect(one.lastEventAt).toEqual(one.recent[0].at);

    // Another site's visits aren't judged by this site's rules.
    const group = await realtime.snapshot();
    expect(group.byProject).toEqual(
      expect.arrayContaining([
        { slug: alpha.slug, name: 'Read alpha', activeVisitors: 2 },
        { slug: beta.slug, name: 'Read beta', activeVisitors: 1 },
      ]),
    );
  });

  it('ignores a paused rule', async () => {
    await prisma.exclusionRule.create({ data: { projectId: alpha.id, name: 'Pausada', city: 'Raleigh', active: false } });
    await event(alpha.id, 'session-rt-bot', 1, RALEIGH);
    expect((await realtime.snapshot(alpha.slug)).activeVisitors).toBe(1);
  });

  it('keeps the list full when hidden visits are among the latest', async () => {
    await prisma.exclusionRule.create({ data: { projectId: alpha.id, name: 'Raleigh', city: 'Raleigh' } });
    for (let i = 0; i < 10; i++) await event(alpha.id, `session-rt-bot-${i}`, 0.5 + i / 100, RALEIGH);
    for (let i = 0; i < RECENT_EVENTS; i++) await event(alpha.id, `session-rt-person-${i}`, 1 + i / 100, { path: '/' });

    const recent = (await realtime.snapshot(alpha.slug)).recent;
    expect(recent).toHaveLength(RECENT_EVENTS);
    expect(recent.every((e) => e.path === '/')).toBe(true);
  });
});

