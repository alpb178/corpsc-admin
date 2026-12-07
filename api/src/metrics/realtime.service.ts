import { Injectable, NotFoundException } from '@nestjs/common';
import { SiteEventType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EventRollupService } from '../ingestion/event-rollup.service';
import { todayIn } from '../ingestion/common/dates';
import { matchingRule } from '../ingestion/exclusion/match';

/** "Right now" means the last five minutes, as in most analytics tools. */
export const DEFAULT_REALTIME_MINUTES = 5;
export const MAX_REALTIME_MINUTES = 60;
/** How many of the latest events the panel lists. */
export const RECENT_EVENTS = 20;

const TYPE_NAMES: Record<SiteEventType, string> = {
  PAGE_VIEW: 'page_view',
  CLICK: 'click',
  SITE_CLICK: 'site_click',
  CUSTOM: 'custom',
};

export interface RecentEvent {
  /** The raw event's id, as text: BigInt doesn't survive JSON. It lets the panel delete one. */
  id: string;
  at: Date;
  project: { slug: string; name: string };
  type: string;
  path: string;
  country: string | null;
  city: string | null;
  device: string | null;
  /** Where the visit came from: the campaign's source, else the referring domain. Page views only. */
  source: string | null;
  /** On clicks, what was clicked; on custom events, their name. */
  detail: string | null;
}

export interface RealtimeSnapshot {
  minutes: number;
  /** Different sessions with an event in the window. */
  activeVisitors: number;
  /** Per project, for the group view. Only projects with someone active. */
  byProject: Array<{ slug: string; name: string; activeVisitors: number }>;
  recent: RecentEvent[];
  lastEventAt: Date | null;
}

/**
 * What is happening now, read straight from the raw events.
 *
 * It's the one view that doesn't go through `metric_daily`: the rollup runs
 * seconds later and cuts by day, and "who's on the site now" is minutes. A
 * range of minutes over `site_event` is cheap —the `occurred_at` index— and
 * the panel polls it every few seconds instead of keeping a socket open.
 */
@Injectable()
export class RealtimeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rollup: EventRollupService,
  ) {}

  async snapshot(slug?: string, minutes = DEFAULT_REALTIME_MINUTES): Promise<RealtimeSnapshot> {
    const window = Math.min(Math.max(Math.trunc(minutes) || DEFAULT_REALTIME_MINUTES, 1), MAX_REALTIME_MINUTES);
    const since = new Date(Date.now() - window * 60_000);

    let projectId: string | undefined;
    if (slug) {
      const project = await this.prisma.project.findUnique({ where: { slug }, select: { id: true } });
      if (!project) throw new NotFoundException(`No existe el proyecto "${slug}"`);
      projectId = project.id;
    }

    const [active, recentAll] = await Promise.all([
      this.prisma.siteEvent.groupBy({
        by: ['projectId', 'sessionId'],
        where: { occurredAt: { gte: since }, ...(projectId ? { projectId } : {}) },
        _min: { occurredAt: true },
      }),
      this.prisma.siteEvent.findMany({
        where: projectId ? { projectId } : {},
        orderBy: { occurredAt: 'desc' },
        // Room for the visits an exclusion rule hides, so the list stays full.
        take: RECENT_EVENTS * 3,
        select: {
          id: true,
          projectId: true,
          sessionId: true,
          occurredAt: true,
          type: true,
          path: true,
          country: true,
          city: true,
          device: true,
          referrer: true,
          utmSource: true,
          label: true,
          name: true,
          project: { select: { slug: true, name: true } },
        },
      }),
    ]);

    const hidden = await this.excludedSessions([
      // A group exists because it has events: its minimum is never null.
      ...active.map((row) => ({ projectId: row.projectId, sessionId: row.sessionId, at: row._min.occurredAt as Date })),
      ...recentAll.map((e) => ({ projectId: e.projectId, sessionId: e.sessionId, at: e.occurredAt })),
    ]);
    const counted = active.filter((row) => !hidden.has(`${row.projectId}\u0000${row.sessionId}`));
    const recent = recentAll
      .filter((e) => !hidden.has(`${e.projectId}\u0000${e.sessionId}`))
      .slice(0, RECENT_EVENTS);

    const perProject = new Map<string, number>();
    for (const row of counted) perProject.set(row.projectId, (perProject.get(row.projectId) ?? 0) + 1);

    const projects = perProject.size
      ? await this.prisma.project.findMany({
          where: { id: { in: [...perProject.keys()] } },
          select: { id: true, slug: true, name: true },
        })
      : [];

    return {
      minutes: window,
      activeVisitors: counted.length,
      byProject: projects
        .map((p) => ({ slug: p.slug, name: p.name, activeVisitors: perProject.get(p.id) ?? 0 }))
        .sort((a, b) => b.activeVisitors - a.activeVisitors),
      recent: recent.map((e) => ({
        id: String(e.id),
        at: e.occurredAt,
        project: e.project,
        type: TYPE_NAMES[e.type],
        path: e.path,
        country: e.country,
        city: e.city,
        device: e.device,
        source: e.type === SiteEventType.PAGE_VIEW ? (e.utmSource ?? e.referrer) : null,
        detail: e.type === SiteEventType.CUSTOM ? e.name : e.label,
      })),
      lastEventAt: recent[0]?.occurredAt ?? null,
    };
  }

  /**
   * The visits among these that an active exclusion rule takes out, as
   * "projectId\u0000sessionId". Judged exactly like the rollup: on the visit's
   * first event of each day and the pages it viewed that day, through the same
   * matcher. Without rules, no query at all.
   *
   * A rule limited to some pages is judged on what the visit has viewed so
   * far: someone who just opened the privacy page is hidden until they open
   * another one.
   */
  private async excludedSessions(
    events: Array<{ projectId: string; sessionId: string; at: Date }>,
  ): Promise<Set<string>> {
    const hidden = new Set<string>();
    const rules = await this.prisma.exclusionRule.findMany({
      where: { active: true, projectId: { in: [...new Set(events.map((e) => e.projectId))] } },
      orderBy: { createdAt: 'asc' },
    });
    if (rules.length === 0) return hidden;

    const projects = await this.prisma.project.findMany({
      where: { id: { in: [...new Set(rules.map((rule) => rule.projectId))] } },
      select: { id: true, slug: true, timezone: true },
    });

    for (const project of projects) {
      const own = events.filter((e) => e.projectId === project.id);
      // From the oldest of these visits' days to today, in the project's zone:
      // a quiet site's latest events can be days old.
      const oldest = new Date(Math.min(...own.map((e) => e.at.getTime())));
      const starts = await this.rollup.visitStarts(
        project,
        todayIn(project.timezone, oldest),
        todayIn(project.timezone),
        [...new Set(own.map((e) => e.sessionId))],
      );
      const projectRules = rules.filter((rule) => rule.projectId === project.id);
      for (const start of starts) {
        if (matchingRule(start, projectRules)) hidden.add(`${project.id}\u0000${start.session_id}`);
      }
    }
    return hidden;
  }
}

