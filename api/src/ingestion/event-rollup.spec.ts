import 'dotenv/config';
import { PrismaClient, ProjectKind, SiteEventType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  EventRollupService,
  LIVE_DAYS,
  VISITOR_RETENTION_DAYS,
  acquisitionKey,
  cityValue,
  conversionRows,
  elementKey,
  regionValue,
} from './event-rollup.service';
import { FactWriterService } from './fact-writer.service';
import { addDays, todayIn, toUtcDate } from './common/dates';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Tests against a real Postgres: what's being tested —cutting the day in the
 * project's zone and counting distinct sessions— lives in SQL, so with a mock
 * nothing would actually be tested.
 */
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const service = new EventRollupService(
  prisma as unknown as PrismaService,
  new FactWriterService(prisma as unknown as PrismaService),
);

const SLUG = 'test-event-rollup';
/** La Paz is UTC−4: an event at 01:00 UTC still belongs to the previous day. */
const TZ = 'America/La_Paz';
const FROM = '2026-03-01';
const TO = '2026-03-02';

let project: { id: string; slug: string; timezone: string };

interface EventSeed {
  type: SiteEventType;
  sessionId: string;
  at: string;
  path?: string;
  target?: string;
  linkType?: string;
  section?: string;
  label?: string;
  country?: string;
  referrer?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  visitorId?: string;
  name?: string;
  region?: string;
  city?: string;
  device?: string;
  browser?: string;
  os?: string;
  language?: string;
  screen?: string;
}

async function seedEvents(events: EventSeed[]): Promise<void> {
  await prisma.siteEvent.createMany({
    data: events.map((e) => ({
      projectId: project.id,
      type: e.type,
      sessionId: e.sessionId,
      path: e.path ?? '/es',
      target: e.target ?? null,
      linkType: e.linkType ?? null,
      section: e.section ?? null,
      label: e.label ?? null,
      country: e.country ?? null,
      referrer: e.referrer ?? null,
      utmSource: e.utmSource ?? null,
      utmMedium: e.utmMedium ?? null,
      utmCampaign: e.utmCampaign ?? null,
      visitorId: e.visitorId ?? null,
      name: e.name ?? null,
      region: e.region ?? null,
      city: e.city ?? null,
      device: e.device ?? null,
      browser: e.browser ?? null,
      os: e.os ?? null,
      language: e.language ?? null,
      screen: e.screen ?? null,
      occurredAt: new Date(e.at),
    })),
  });
}

function stored() {
  return prisma.metricDaily.findMany({
    where: { projectId: project.id },
    orderBy: [{ date: 'asc' }, { metricKey: 'asc' }, { dimValue: 'asc' }],
    select: { date: true, metricKey: true, dimension: true, dimValue: true, value: true },
  });
}

/** `dimension` disambiguates values several breakdowns share, like `__unknown__`. */
async function valueOf(metricKey: string, dimValue = '__total__', dimension?: string): Promise<number | null> {
  const row = (await stored()).find(
    (r) => r.metricKey === metricKey && r.dimValue === dimValue && (!dimension || r.dimension === dimension),
  );
  return row ? Number(row.value) : null;
}

beforeAll(async () => {
  await prisma.project.deleteMany({ where: { slug: SLUG } });
  project = await prisma.project.create({
    data: { slug: SLUG, name: 'Test events', domain: `${SLUG}.invalid`, kind: ProjectKind.OWN, timezone: TZ },
    select: { id: true, slug: true, timezone: true },
  });
});

beforeEach(async () => {
  await prisma.siteEvent.deleteMany({ where: { projectId: project.id } });
  await prisma.metricDaily.deleteMany({ where: { projectId: project.id } });
  await prisma.ingestionRun.deleteMany({ where: { projectId: project.id } });
  await prisma.visitorDaily.deleteMany({ where: { projectId: project.id } });
  await prisma.conversionGoal.deleteMany({ where: { projectId: project.id } });
  await prisma.exclusionRule.deleteMany({ where: { projectId: project.id } });
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { slug: SLUG } });
  await prisma.$disconnect();
});

describe('event rollup', () => {
  it('counts one visit per session, not per page view', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:02:00Z' },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:05:00Z' },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-two-bbb', at: '2026-03-01T18:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits')).toBe(2);
    expect(await valueOf('page_views')).toBe(4);
  });

  it('cuts the day in the project timezone, not in UTC', async () => {
    await seedEvents([
      // 01:00 UTC on the 2nd is 21:00 on the 1st in La Paz.
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-late-aa', at: '2026-03-02T01:00:00Z' },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-morn-bb', at: '2026-03-02T14:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    // Only the aggregate row: the path breakdown carries the same figures again.
    const rows = (await stored()).filter(
      (r) => r.metricKey === 'page_views' && r.dimension === 'total',
    );
    expect(rows.map((r) => [r.date.toISOString().slice(0, 10), Number(r.value)])).toEqual([
      ['2026-03-01', 1],
      ['2026-03-02', 1],
    ]);
  });

  it('breaks down clicks by target project and by link type', async () => {
    await seedEvents([
      { type: SiteEventType.SITE_CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', target: 'take', linkType: 'web' },
      { type: SiteEventType.SITE_CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:01:00Z', target: 'take', linkType: 'web' },
      { type: SiteEventType.SITE_CLICK, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', target: 'iris-natural', linkType: 'android' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('site_clicks')).toBe(3);
    expect(await valueOf('site_clicks', 'take')).toBe(2);
    expect(await valueOf('site_clicks', 'iris-natural')).toBe(1);
    expect(await valueOf('site_clicks', 'android')).toBe(1);
    expect(await valueOf('site_clicks', 'web')).toBe(2);
  });

  it('re-rolling the same window neither duplicates nor leaves traces of the previous one', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
    ]);
    await service.rollupWindow(project, FROM, TO);

    // A late event arrives and the same day is rolled up again.
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z' },
    ]);
    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('page_views')).toBe(2);
    expect((await stored()).filter((r) => r.metricKey === 'page_views' && r.dimension === 'total')).toHaveLength(1);
  });

  it('does not touch metrics it does not own', async () => {
    // A project that also pushes its orders: the rollup only owns visits,
    // pages and clicks.
    await prisma.metricDaily.create({
      data: {
        projectId: project.id,
        date: toUtcDate(FROM),
        metricKey: 'orders',
        dimension: 'total',
        dimValue: '__total__',
        value: 7,
      },
    });
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('orders')).toBe(7);
  });

  it('keeps what was rolled up for days whose raw events were already pruned', async () => {
    // The 1st was rolled up long ago; its raw events are gone.
    await prisma.metricDaily.create({
      data: {
        projectId: project.id,
        date: toUtcDate(FROM),
        metricKey: 'visits',
        dimension: 'total',
        dimValue: '__total__',
        value: 42,
      },
    });
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-02T15:00:00Z' },
    ]);

    // A manual rollup over a window that reaches back past the retention.
    await service.rollupWindow(project, FROM, TO);

    const visits = (await stored())
      .filter((r) => r.metricKey === 'visits' && r.dimension === 'total')
      .map((r) => [r.date.toISOString().slice(0, 10), Number(r.value)]);
    expect(visits).toEqual([
      ['2026-03-01', 42],
      ['2026-03-02', 1],
    ]);
  });

  it('writes nothing without events: silence is not a zero', async () => {
    const result = await service.rollupWindow(project, FROM, TO);

    expect(result).toBeNull();
    expect(await stored()).toHaveLength(0);
    expect(await prisma.ingestionRun.count({ where: { projectId: project.id } })).toBe(0);
  });
});

describe('in-page clicks', () => {
  it('counts clicks by page and by element, including outbound ones', async () => {
    await seedEvents([
      { type: SiteEventType.CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', path: '/es', section: 'hero', label: 'Ver proyectos' },
      { type: SiteEventType.CLICK, sessionId: 'session-two-bbb', at: '2026-03-01T15:10:00Z', path: '/es', section: 'hero', label: 'Ver proyectos' },
      { type: SiteEventType.CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:20:00Z', path: '/es/contacto', section: 'footer', label: 'Email' },
      { type: SiteEventType.SITE_CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:30:00Z', path: '/es', section: 'projects', label: 'Take', target: 'take', linkType: 'web' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('clicks')).toBe(4);
    expect(await valueOf('site_clicks')).toBe(1);
    expect(await valueOf('clicks', '/es')).toBe(3);
    expect(await valueOf('clicks', '/es | hero | Ver proyectos')).toBe(2);
    expect(await valueOf('clicks', '/es | projects | Take')).toBe(1);
    expect(await valueOf('clicks', '/es/contacto | footer | Email')).toBe(1);
  });

  it('a site click without a section counts in the total but not in the breakdown', async () => {
    await seedEvents([
      { type: SiteEventType.SITE_CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', target: 'take', linkType: 'web' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('clicks')).toBe(1);
    const elements = (await stored()).filter((r) => r.dimension === 'element');
    expect(elements).toHaveLength(0);
  });

  it('strips the pipe from the parts so the value can be split back', () => {
    expect(elementKey('/es', 'nav | top', 'A|B')).toBe('/es | nav / top | A/B');
  });
});

describe('where and when visits come from', () => {
  const PV = SiteEventType.PAGE_VIEW;

  it('takes country, source and hour from the first event of each visit', async () => {
    await seedEvents([
      // 14:00 UTC is 10:00 in La Paz.
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:00:00Z', country: 'BO', referrer: 'google.com' },
      // The second page of the same visit carries no origin: it doesn't count again.
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:05:00Z', country: 'BO' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T22:30:00Z', country: 'AR',
        utmSource: 'instagram', utmMedium: 'social', utmCampaign: 'autumn' },
      { type: PV, sessionId: 'session-three-c', at: '2026-03-01T22:40:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits')).toBe(3);
    expect(await valueOf('visits', 'BO')).toBe(1);
    expect(await valueOf('visits', 'AR')).toBe(1);
    expect(await valueOf('visits', '__unknown__', 'country')).toBe(1);
    expect(await valueOf('visits', 'Organic Search')).toBe(1);
    expect(await valueOf('visits', 'Organic Social')).toBe(1);
    expect(await valueOf('visits', 'Direct')).toBe(1);
    expect(await valueOf('visits', 'google.com')).toBe(1);
    expect(await valueOf('visits', 'instagram')).toBe(1);
    expect(await valueOf('visits', '__direct__')).toBe(1);
    expect(await valueOf('visits', 'autumn')).toBe(1);
    expect(await valueOf('visits', '10')).toBe(1);
    expect(await valueOf('visits', '18')).toBe(2);
    expect(await valueOf('page_views', '10')).toBe(2);
  });

  it('every visits breakdown adds up to the total', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:00:00Z', country: 'BO', referrer: 'google.com' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T15:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    const rows = await stored();
    const sum = (dimension: string) =>
      rows
        .filter((r) => r.metricKey === 'visits' && r.dimension === dimension)
        .reduce((acc, r) => acc + Number(r.value), 0);
    for (const dimension of ['country', 'channel', 'source', 'hour']) {
      expect(sum(dimension), dimension).toBe(2);
    }
  });
});

describe('live rollup', () => {
  const runs = () => prisma.ingestionRun.findMany({ where: { projectId: project.id } });

  it('reuses the run for its window instead of leaving one per visit', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
    ]);
    await service.rollupWindow(project, FROM, TO, { live: true });

    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z' },
    ]);
    await service.rollupWindow(project, FROM, TO, { live: true });

    expect(await runs()).toHaveLength(1);
    expect(await valueOf('visits')).toBe(2);
  });

  it('the nightly one still leaves its own run', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
    ]);
    await service.rollupWindow(project, FROM, TO, { live: true });
    await service.rollupWindow(project, FROM, TO);

    expect(await runs()).toHaveLength(2);
  });

  it('groups a burst of submissions into a single rollup', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(service, 'rollupWindow').mockResolvedValue(null);
    try {
      service.scheduleLive(project);
      service.scheduleLive(project);
      service.scheduleLive(project);
      expect(spy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('anything arriving during a rollup schedules another one afterwards', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const spy = vi
      .spyOn(service, 'rollupWindow')
      .mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(null))))
      .mockResolvedValue(null);
    try {
      service.scheduleLive(project);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spy).toHaveBeenCalledTimes(1);

      // An event arrives while the first one is still running.
      service.scheduleLive(project);
      release();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('contract v2 breakdowns', () => {
  const PV = SiteEventType.PAGE_VIEW;

  /** Sum of a breakdown of `visits`, to check it rebuilds the total. */
  async function visitsBy(dimension: string): Promise<number> {
    return (await stored())
      .filter((r) => r.metricKey === 'visits' && r.dimension === dimension)
      .reduce((acc, r) => acc + Number(r.value), 0);
  }

  it('breaks visits down by device, browser, os, language and screen, from their first event', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z',
        device: 'mobile', browser: 'Chrome', os: 'Android', language: 'es', screen: 'sm' },
      // A later event of the same visit doesn't count it twice.
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:05:00Z', device: 'desktop' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z',
        device: 'desktop', browser: 'Safari', os: 'macOS', language: 'pt', screen: 'xl' },
      // A v1 beacon carries none of it.
      { type: PV, sessionId: 'session-three-c', at: '2026-03-01T17:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits', 'mobile', 'device')).toBe(1);
    expect(await valueOf('visits', 'desktop', 'device')).toBe(1);
    expect(await valueOf('visits', '__unknown__', 'device')).toBe(1);
    expect(await valueOf('visits', 'Chrome', 'browser')).toBe(1);
    expect(await valueOf('visits', 'macOS', 'os')).toBe(1);
    expect(await valueOf('visits', 'pt', 'language')).toBe(1);
    expect(await valueOf('visits', 'sm', 'screen')).toBe(1);
  });

  it('writes region and city together with their country', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', country: 'BO', region: 'L', city: 'La Paz' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', country: 'PE', region: 'LIM', city: 'Lima' },
      { type: PV, sessionId: 'session-three-c', at: '2026-03-01T17:00:00Z', country: 'BO' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits', 'BO-L', 'region')).toBe(1);
    expect(await valueOf('visits', 'PE-LIM', 'region')).toBe(1);
    expect(await valueOf('visits', 'La Paz, BO', 'city')).toBe(1);
    expect(await valueOf('visits', '__unknown__', 'city')).toBe(1);
  });

  it('takes landing and exit from the first and last page view, and ties source to landing', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', path: '/es/servicios', referrer: 'google.com' },
      { type: SiteEventType.CLICK, sessionId: 'session-one-aaa', at: '2026-03-01T15:01:00Z',
        path: '/es/servicios', section: 'hero', label: 'Contacto' },
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:02:00Z', path: '/es/contacto' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', path: '/es', utmSource: 'facebook', utmMedium: 'social' },
      // A visit of which only a late click arrived that day: no landing, no exit.
      { type: SiteEventType.CLICK, sessionId: 'session-three-c', at: '2026-03-01T17:00:00Z',
        path: '/es', section: 'footer', label: 'Email' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits', '/es/servicios', 'landing')).toBe(1);
    expect(await valueOf('visits', '/es/contacto', 'exit')).toBe(1);
    expect(await valueOf('visits', '__unknown__', 'landing')).toBe(1);
    expect(await valueOf('visits', 'Organic Search | google.com | /es/servicios', 'acquisition')).toBe(1);
    expect(await valueOf('visits', 'Organic Social | facebook | /es', 'acquisition')).toBe(1);
    expect(await valueOf('visits', 'Direct | __direct__ | __unknown__', 'acquisition')).toBe(1);
  });

  it('every new visits breakdown adds up to the total', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', country: 'BO', region: 'L', device: 'mobile' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z' },
      { type: SiteEventType.CLICK, sessionId: 'session-three-c', at: '2026-03-01T17:00:00Z',
        section: 'footer', label: 'Email' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('visits')).toBe(3);
    for (const dimension of ['region', 'city', 'device', 'browser', 'os', 'language', 'screen', 'landing', 'exit', 'acquisition']) {
      expect(await visitsBy(dimension), dimension).toBe(3);
    }
  });
});

describe('custom events and conversions', () => {
  const CUSTOM = SiteEventType.CUSTOM;

  it('counts custom events by name', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T15:01:00Z', name: 'contact_submit' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T15:02:00Z', name: 'contact_submit' },
      { type: CUSTOM, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', name: 'whatsapp_click' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('custom_events')).toBe(3);
    expect(await valueOf('custom_events', 'contact_submit', 'event')).toBe(2);
    expect(await valueOf('custom_events', 'whatsapp_click', 'event')).toBe(1);
    // A custom event is neither a page view nor a click.
    expect(await valueOf('page_views')).toBe(1);
    expect(await valueOf('clicks')).toBe(0);
  });

  it('counts as conversions only the events marked as goals', async () => {
    await prisma.conversionGoal.create({
      data: { projectId: project.id, eventName: 'contact_submit', label: 'Formulario de contacto' },
    });
    await prisma.conversionGoal.create({
      data: { projectId: project.id, eventName: 'newsletter', label: 'Boletín', active: false },
    });
    await seedEvents([
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T15:01:00Z', name: 'contact_submit' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T15:02:00Z', name: 'whatsapp_click' },
      { type: CUSTOM, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', name: 'newsletter' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('conversions')).toBe(1);
    expect(await valueOf('conversions', 'contact_submit', 'event')).toBe(1);
    expect(await valueOf('conversions', 'newsletter', 'event')).toBeNull();
  });

  it('writes a zero for a day without conversions once the project has goals', async () => {
    await prisma.conversionGoal.create({
      data: { projectId: project.id, eventName: 'contact_submit', label: 'Formulario de contacto' },
    });
    await seedEvents([{ type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' }]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('conversions')).toBe(0);
  });

  it("writes neither metric for a site that doesn't measure them", async () => {
    await seedEvents([{ type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' }]);

    await service.rollupWindow(project, FROM, TO);

    const keys = new Set((await stored()).map((r) => r.metricKey));
    expect(keys.has('custom_events')).toBe(false);
    expect(keys.has('conversions')).toBe(false);
  });
});

describe('conversions by where the visit came from', () => {
  const PV = SiteEventType.PAGE_VIEW;
  const CUSTOM = SiteEventType.CUSTOM;

  async function withGoal() {
    await prisma.conversionGoal.create({
      data: { projectId: project.id, eventName: 'order_placed', label: 'Pedido realizado' },
    });
  }

  it("attributes a conversion to its visit's landing channel and source", async () => {
    await withGoal();
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:00:00Z', utmSource: 'instagram', utmMedium: 'social' },
      // The page where the order happens carries no origin: the landing's counts.
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:05:00Z', path: '/checkout' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T14:06:00Z', name: 'order_placed' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T14:30:00Z', name: 'order_placed' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T15:00:00Z', referrer: 'google.com' },
      { type: CUSTOM, sessionId: 'session-two-bbb', at: '2026-03-01T15:10:00Z', name: 'order_placed' },
      // Not a goal: it never counts.
      { type: CUSTOM, sessionId: 'session-two-bbb', at: '2026-03-01T15:11:00Z', name: 'whatsapp_click' },
      { type: PV, sessionId: 'session-three-c', at: '2026-03-01T16:00:00Z' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('conversions', 'Organic Social', 'channel')).toBe(2);
    expect(await valueOf('conversions', 'instagram', 'source')).toBe(2);
    expect(await valueOf('conversions', 'Organic Search', 'channel')).toBe(1);
    expect(await valueOf('conversions', 'google.com', 'source')).toBe(1);
    // A channel with visits but no conversions has no conversions row.
    expect(await valueOf('conversions', 'Direct', 'channel')).toBeNull();
    // The visits rows of the same dimension are untouched.
    expect(await valueOf('visits', 'Organic Social', 'channel')).toBe(1);
    expect(await valueOf('visits', 'Direct', 'channel')).toBe(1);
    expect(await valueOf('visits', 'google.com', 'source')).toBe(1);
  });

  it('takes the origin from the day before when the visit crosses midnight', async () => {
    await withGoal();
    await seedEvents([
      // 03:50 UTC on the 2nd is 23:50 on the 1st in La Paz.
      { type: PV, sessionId: 'session-late-aa', at: '2026-03-02T03:50:00Z', referrer: 'facebook.com' },
      // 00:05 and 00:10 on the 2nd, local time.
      { type: PV, sessionId: 'session-late-aa', at: '2026-03-02T04:05:00Z', path: '/checkout' },
      { type: CUSTOM, sessionId: 'session-late-aa', at: '2026-03-02T04:10:00Z', name: 'order_placed' },
    ]);

    await service.rollupWindow(project, '2026-03-02', TO);

    const rows = (await stored()).filter((r) => r.metricKey === 'conversions' && r.dimension === 'channel');
    expect(rows.map((r) => [r.date.toISOString().slice(0, 10), r.dimValue, Number(r.value)])).toEqual([
      ['2026-03-02', 'Organic Social', 1],
    ]);
    expect(await valueOf('conversions', 'facebook.com', 'source')).toBe(1);
    // The day before is only read, never written: it's outside the window.
    expect((await stored()).some((r) => r.date.toISOString().startsWith('2026-03-01'))).toBe(false);
  });

  it('every conversions breakdown adds up to the day total', async () => {
    await withGoal();
    await prisma.conversionGoal.create({
      data: { projectId: project.id, eventName: 'contact_submit', label: 'Contacto' },
    });
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:00:00Z', referrer: 'google.com' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T14:01:00Z', name: 'order_placed' },
      { type: CUSTOM, sessionId: 'session-two-bbb', at: '2026-03-01T15:00:00Z', name: 'contact_submit' },
      { type: PV, sessionId: 'session-three-c', at: '2026-03-02T15:00:00Z', utmSource: 'newsletter', utmMedium: 'email' },
      { type: CUSTOM, sessionId: 'session-three-c', at: '2026-03-02T15:01:00Z', name: 'order_placed' },
      { type: CUSTOM, sessionId: 'session-three-c', at: '2026-03-02T15:02:00Z', name: 'contact_submit' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    const rows = (await stored()).filter((r) => r.metricKey === 'conversions');
    for (const day of ['2026-03-01', '2026-03-02']) {
      const ofDay = rows.filter((r) => r.date.toISOString().startsWith(day));
      const sum = (dimension: string) =>
        ofDay.filter((r) => r.dimension === dimension).reduce((acc, r) => acc + Number(r.value), 0);
      const total = sum('total');
      expect(total, day).toBe(2);
      for (const dimension of ['channel', 'source', 'event']) expect(sum(dimension), `${day} ${dimension}`).toBe(total);
    }
  });

  it('writes no conversions breakdown for a project without goals', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T14:00:00Z', referrer: 'google.com' },
      { type: CUSTOM, sessionId: 'session-one-aaa', at: '2026-03-01T14:01:00Z', name: 'order_placed' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    expect((await stored()).filter((r) => r.metricKey === 'conversions')).toEqual([]);
    expect(await valueOf('visits', 'Organic Search', 'channel')).toBe(1);
  });

  it('sends a goal event whose visit has no start to __unknown__, and sums visits of the same origin', () => {
    const day = new Date('2026-03-01T00:00:00Z');
    const start = {
      day,
      session_id: 'session-one-aaa',
      hour: 10,
      country: null,
      region: null,
      city: null,
      device: null,
      browser: null,
      os: null,
      language: null,
      screen: null,
      referrer: 'google.com',
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      landing: '/es',
      exit: '/es',
      paths: ['/es'],
    };

    const rows = conversionRows(
      [
        { day, session_id: 'session-one-aaa', total: 1n },
        { day, session_id: 'session-two-bbb', total: 1n },
        // It arrived between reading the starts and reading the goal events.
        { day, session_id: 'session-ghost-z', total: 3n },
      ],
      [start, { ...start, session_id: 'session-two-bbb' }],
    );

    expect(rows.map((r) => [r.dimension, r.dimValue, r.value])).toEqual([
      ['channel', '__unknown__', 3],
      ['channel', 'Organic Search', 2],
      ['source', '__unknown__', 3],
      ['source', 'google.com', 2],
    ]);
    expect(rows.every((r) => r.metricKey === 'conversions' && r.date === '2026-03-01')).toBe(true);
  });
});

describe('visitors', () => {
  const PV = SiteEventType.PAGE_VIEW;
  const visitorDays = () =>
    prisma.visitorDaily.findMany({
      where: { projectId: project.id },
      orderBy: [{ date: 'asc' }, { visitorId: 'asc' }],
      select: { date: true, visitorId: true },
    });

  it('keeps one row per visitor and day, in the project timezone', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', visitorId: 'visitor-aaaa' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T20:00:00Z', visitorId: 'visitor-aaaa' },
      // 01:00 UTC on the 2nd is still the 1st in La Paz.
      { type: PV, sessionId: 'session-three-c', at: '2026-03-02T01:00:00Z', visitorId: 'visitor-bbbb' },
      { type: PV, sessionId: 'session-four-dd', at: '2026-03-02T15:00:00Z', visitorId: 'visitor-aaaa' },
    ]);

    await service.rollupWindow(project, FROM, TO);
    await service.rollupWindow(project, FROM, TO);

    expect((await visitorDays()).map((v) => [v.date.toISOString().slice(0, 10), v.visitorId])).toEqual([
      ['2026-03-01', 'visitor-aaaa'],
      ['2026-03-01', 'visitor-bbbb'],
      ['2026-03-02', 'visitor-aaaa'],
    ]);
  });

  it('counts a visitor as new only on the first day it is seen', async () => {
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', visitorId: 'visitor-aaaa' },
      { type: PV, sessionId: 'session-two-bbb', at: '2026-03-01T16:00:00Z', visitorId: 'visitor-bbbb' },
      { type: PV, sessionId: 'session-three-c', at: '2026-03-02T15:00:00Z', visitorId: 'visitor-aaaa' },
      { type: PV, sessionId: 'session-four-dd', at: '2026-03-02T16:00:00Z', visitorId: 'visitor-cccc' },
    ]);

    await service.rollupWindow(project, FROM, TO);

    const newVisitors = (await stored())
      .filter((r) => r.metricKey === 'new_visitors')
      .map((r) => [r.date.toISOString().slice(0, 10), Number(r.value)]);
    expect(newVisitors).toEqual([
      ['2026-03-01', 2],
      ['2026-03-02', 1],
    ]);
  });

  it('remembers visitors from days whose raw events are gone', async () => {
    // Seen weeks ago; those events were pruned, only the visitor-day remains.
    await prisma.visitorDaily.create({
      data: { projectId: project.id, date: toUtcDate('2026-02-01'), visitorId: 'visitor-aaaa' },
    });
    await seedEvents([
      { type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z', visitorId: 'visitor-aaaa' },
    ]);

    await service.rollupWindow(project, '2026-02-01', TO);

    const newVisitors = (await stored()).filter((r) => r.metricKey === 'new_visitors');
    // Returning on the 1st; and the 1st of February, without raw events, isn't rewritten.
    expect(newVisitors.map((r) => [r.date.toISOString().slice(0, 10), Number(r.value)])).toEqual([['2026-03-01', 0]]);
    expect(await visitorDays()).toHaveLength(2);
  });

  it('writes no new visitors for a day of v1 beacons: unknown is not zero', async () => {
    await seedEvents([{ type: PV, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' }]);

    await service.rollupWindow(project, FROM, TO);

    expect(await valueOf('new_visitors')).toBeNull();
    expect(await visitorDays()).toHaveLength(0);
  });

  it('prunes visitor-days only past their own, longer retention', async () => {
    const today = todayIn('UTC');
    await prisma.visitorDaily.createMany({
      data: [
        { projectId: project.id, date: toUtcDate(addDays(today, -(VISITOR_RETENTION_DAYS + 5))), visitorId: 'visitor-old' },
        { projectId: project.id, date: toUtcDate(addDays(today, -200)), visitorId: 'visitor-kept' },
      ],
    });

    await service.prune();

    expect((await visitorDays()).map((v) => v.visitorId)).toEqual(['visitor-kept']);
  });
});

describe('dimension values', () => {
  it('writes a region as ISO 3166-2 when the country is known', () => {
    expect(regionValue('BO', 'L')).toBe('BO-L');
    expect(regionValue(null, 'L')).toBe('L');
    expect(regionValue('BO', null)).toBe('__unknown__');
  });

  it('writes a city with its country', () => {
    expect(cityValue('AR', 'Córdoba')).toBe('Córdoba, AR');
    expect(cityValue(null, 'Córdoba')).toBe('Córdoba');
    expect(cityValue('AR', null)).toBe('__unknown__');
  });

  it('keeps the acquisition value splittable', () => {
    expect(acquisitionKey('Referral', 'a|b.com', '/x')).toBe('Referral | a/b.com | /x');
  });
});

describe('live window', () => {
  it('redoes only today and yesterday', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(service, 'rollupWindow').mockResolvedValue(null);
    try {
      service.scheduleLive(project);
      await vi.advanceTimersByTimeAsync(10_000);

      const today = todayIn(project.timezone);
      expect(LIVE_DAYS).toBe(2);
      expect(spy).toHaveBeenCalledWith(project, addDays(today, -1), today, { live: true });
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('nightly rollup', () => {
  it('rolls up every active project, and one failing leaves the others alone', async () => {
    const other = { id: 'missing-project', slug: 'test-event-rollup-broken', timezone: TZ };
    const findMany = vi.spyOn(prisma.project, 'findMany').mockResolvedValueOnce([project, other] as never);
    const rollup = vi
      .spyOn(service, 'rollup')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ rowsWritten: 3, rowsDeleted: 0 });
    try {
      await service.rollupAll();
      expect(rollup.mock.calls.map(([p]) => p.slug)).toEqual([project.slug, other.slug]);
    } finally {
      findMany.mockRestore();
      rollup.mockRestore();
    }
  });

  it("rolls up the project's last days", async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-now-aaa', at: new Date().toISOString() },
    ]);

    const result = await service.rollup(project);

    expect(result?.rowsWritten).toBeGreaterThan(0);
    expect(await valueOf('visits')).toBe(1);
  });
});

describe('exclusion rules', () => {
  /** The daily check of the privacy page from a data center in Raleigh. */
  const RALEIGH = { country: 'US', region: 'NC', city: 'Raleigh', device: 'desktop', browser: 'Chrome', os: 'Linux' };

  function privacyRule(extra: Record<string, unknown> = {}) {
    return prisma.exclusionRule.create({
      data: {
        projectId: project.id,
        name: 'Daily privacy check',
        city: 'Raleigh',
        device: 'desktop',
        paths: ['/privacy'],
        onlyPaths: true,
        ...extra,
      },
    });
  }

  async function on(date: string, metricKey: string, dimension = 'total', dimValue = '__total__') {
    const row = (await stored()).find(
      (r) =>
        r.date.toISOString().startsWith(date) &&
        r.metricKey === metricKey &&
        r.dimension === dimension &&
        r.dimValue === dimValue,
    );
    return row ? Number(row.value) : null;
  }

  /** Every visit breakdown must still add up to the day's total. */
  async function breakdownsAddUp(date: string) {
    const rows = (await stored()).filter((r) => r.date.toISOString().startsWith(date) && r.metricKey === 'visits');
    const total = Number(rows.find((r) => r.dimension === 'total')?.value ?? 0);
    for (const dimension of ['country', 'city', 'device', 'landing', 'exit', 'acquisition', 'hour']) {
      const sum = rows.filter((r) => r.dimension === dimension).reduce((acc, r) => acc + Number(r.value), 0);
      expect([dimension, sum]).toEqual([dimension, total]);
    }
  }

  async function seedDay() {
    await seedEvents([
      // The check: one page, the privacy policy, and nothing else.
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bot-aaa', at: '2026-03-01T10:00:00Z', path: '/privacy', visitorId: 'visitor-bot-1', ...RALEIGH },
      { type: SiteEventType.CLICK, sessionId: 'session-bot-aaa', at: '2026-03-01T10:00:05Z', path: '/privacy', section: 'main', label: 'Contacto', ...RALEIGH },
      // A person in Raleigh who reads the policy and keeps going.
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-reader-b', at: '2026-03-01T15:00:00Z', path: '/privacy', visitorId: 'visitor-reader', ...RALEIGH },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-reader-b', at: '2026-03-01T15:02:00Z', path: '/', ...RALEIGH },
      // Someone in Bolivia.
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bolivia-c', at: '2026-03-01T16:00:00Z', path: '/', country: 'BO', city: 'Santa Cruz', device: 'mobile', visitorId: 'visitor-bo' },
    ]);
  }

  it('takes the matching visit out of every metric and breakdown, and nothing else', async () => {
    await seedDay();
    await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'visits')).toBe(2);
    expect(await on('2026-03-01', 'page_views')).toBe(3);
    expect(await on('2026-03-01', 'clicks')).toBe(0);
    expect(await on('2026-03-01', 'page_views', 'path', '/privacy')).toBe(1);
    expect(await on('2026-03-01', 'visits', 'city', 'Raleigh, US')).toBe(1);
    expect(await on('2026-03-01', 'visits', 'device', 'desktop')).toBe(1);
    expect(await on('2026-03-01', 'visits', 'landing', '/privacy')).toBe(1);
    expect(await on('2026-03-01', 'clicks', 'path', '/privacy')).toBeNull();
    await breakdownsAddUp('2026-03-01');
  });

  it('counts the person who read the policy and moved on', async () => {
    await seedDay();
    await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'visits', 'exit', '/')).toBe(2);
  });

  it('writes the receipt: excluded visits by day and by rule', async () => {
    await seedDay();
    const rule = await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'excluded_visits')).toBe(1);
    expect(await on('2026-03-01', 'excluded_visits', 'exclusion_rule', rule.id)).toBe(1);
  });

  it('writes no receipt when nothing was excluded', async () => {
    await seedDay();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'visits')).toBe(3);
    expect(await on('2026-03-01', 'excluded_visits')).toBeNull();
  });

  it('rewrites to zero a day whose only visit was excluded, instead of keeping its old rows', async () => {
    await seedEvents([
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bot-aaa', at: '2026-03-02T10:00:00Z', path: '/privacy', ...RALEIGH },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bolivia-c', at: '2026-03-01T16:00:00Z', path: '/', country: 'BO' },
    ]);
    await service.rollupWindow(project, FROM, TO);
    expect(await on('2026-03-02', 'visits')).toBe(1);

    await privacyRule();
    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-02', 'visits')).toBe(0);
    expect(await on('2026-03-02', 'page_views')).toBe(0);
    expect(await on('2026-03-02', 'visits', 'city', 'Raleigh, US')).toBeNull();
    expect(await on('2026-03-02', 'excluded_visits')).toBe(1);
    expect(await on('2026-03-01', 'visits')).toBe(1);
  });

  it('keeps an excluded visit out of the visitors, so it is neither new nor unique', async () => {
    await seedDay();
    await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    const visitors = await prisma.visitorDaily.findMany({ where: { projectId: project.id }, select: { visitorId: true } });
    expect(visitors.map((v) => v.visitorId).sort()).toEqual(['visitor-bo', 'visitor-reader']);
    expect(await on('2026-03-01', 'new_visitors')).toBe(2);
  });

  it('keeps its custom events and conversions out too', async () => {
    await prisma.conversionGoal.create({ data: { projectId: project.id, eventName: 'contact_submit', label: 'Contacto' } });
    await seedDay();
    await seedEvents([
      { type: SiteEventType.CUSTOM, sessionId: 'session-bot-aaa', at: '2026-03-01T10:00:10Z', path: '/privacy', name: 'contact_submit', ...RALEIGH },
      { type: SiteEventType.CUSTOM, sessionId: 'session-bolivia-c', at: '2026-03-01T16:01:00Z', path: '/', name: 'contact_submit', country: 'BO' },
    ]);
    await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'custom_events')).toBe(1);
    expect(await on('2026-03-01', 'conversions')).toBe(1);
    expect(await on('2026-03-01', 'custom_events', 'event', 'contact_submit')).toBe(1);
    expect(await on('2026-03-01', 'conversions', 'channel', 'Direct')).toBe(1);
  });

  it('brings the visits back when the rule is switched off', async () => {
    await seedDay();
    const rule = await privacyRule();
    await service.rollupWindow(project, FROM, TO);
    expect(await on('2026-03-01', 'visits')).toBe(2);

    await prisma.exclusionRule.update({ where: { id: rule.id }, data: { active: false } });
    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'visits')).toBe(3);
    expect(await on('2026-03-01', 'excluded_visits')).toBeNull();
    await breakdownsAddUp('2026-03-01');
  });

  it('leaves out every day of a session it excludes, across midnight', async () => {
    await seedEvents([
      // 23:59 and 00:01 in La Paz: one visit, two days.
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bot-aaa', at: '2026-03-02T03:59:00Z', path: '/privacy', ...RALEIGH },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bot-aaa', at: '2026-03-02T04:01:00Z', path: '/', ...RALEIGH },
      { type: SiteEventType.PAGE_VIEW, sessionId: 'session-bolivia-c', at: '2026-03-02T16:00:00Z', path: '/', country: 'BO' },
    ]);
    // On the 1st it only saw the policy; on the 2nd it saw the home page.
    await privacyRule();

    await service.rollupWindow(project, FROM, TO);

    expect(await on('2026-03-01', 'visits')).toBe(0);
    expect(await on('2026-03-02', 'visits')).toBe(1);
    expect(await on('2026-03-01', 'excluded_visits')).toBe(1);
  });

  it('judges a rule on the visit as it started, and on any of its pages without onlyPaths', async () => {
    await seedDay();
    await privacyRule({ onlyPaths: false, device: null });

    await service.rollupWindow(project, FROM, TO);

    // Both Raleigh visits viewed the policy.
    expect(await on('2026-03-01', 'visits')).toBe(1);
    expect(await on('2026-03-01', 'excluded_visits')).toBe(2);
  });
});

describe('concurrent rollups of one project', () => {
  it('run one after the other, the last one launched writing last', async () => {
    await seedEvents([{ type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' }]);

    const order: string[] = [];
    const write = FactWriterService.prototype.write;
    const spy = vi.spyOn(FactWriterService.prototype, 'write').mockImplementation(async function (
      this: FactWriterService,
      ...args: Parameters<FactWriterService['write']>
    ) {
      order.push(`start ${args[0].from}`);
      // Long enough for the other one to overlap if nothing held it back.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const result = await write.apply(this, args);
      order.push(`end ${args[0].from}`);
      return result;
    });

    await Promise.all([
      service.rollupWindow(project, '2026-02-28', TO),
      service.rollupWindow(project, FROM, TO),
    ]);
    spy.mockRestore();

    expect(order).toEqual(['start 2026-02-28', 'end 2026-02-28', `start ${FROM}`, `end ${FROM}`]);
  });

  it('keeps going after a window fails', async () => {
    await seedEvents([{ type: SiteEventType.PAGE_VIEW, sessionId: 'session-one-aaa', at: '2026-03-01T15:00:00Z' }]);
    const spy = vi.spyOn(FactWriterService.prototype, 'write').mockRejectedValueOnce(new Error('boom'));

    const results = await Promise.allSettled([
      service.rollupWindow(project, FROM, TO),
      service.rollupWindow(project, FROM, TO),
    ]);
    spy.mockRestore();

    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect(await valueOf('visits')).toBe(1);
  });
});

