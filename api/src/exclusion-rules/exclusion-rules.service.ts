import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EventRollupService, RETENTION_DAYS, type RollupProject } from '../ingestion/event-rollup.service';
import { addDays, fromUtcDate, todayIn, type IsoDate } from '../ingestion/common/dates';
import { hasAnyCriterion, matches, type ExclusionCriteria } from '../ingestion/exclusion/match';
import type { ExclusionCriteriaDto, ExclusionRuleDto, UpdateExclusionRuleDto } from './dto/exclusion-rule.dto';

/** More than this and something else is wrong: a rule per visitor isn't a rule. */
export const MAX_RULES_PER_PROJECT = 50;
/** How far back the preview looks: long enough to see a daily pattern. */
export const PREVIEW_DAYS = 30;
const PREVIEW_SAMPLE = 10;

const RULE_FIELDS = {
  id: true,
  name: true,
  country: true,
  region: true,
  city: true,
  device: true,
  browser: true,
  os: true,
  paths: true,
  onlyPaths: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: { name: true } },
} as const;

/** The days a change of rule rewrote: every one that still has raw events. */
export interface Recalculated {
  from: IsoDate;
  to: IsoDate;
}

/**
 * Exclusion rules: the visits a project doesn't count.
 *
 * A rule never deletes anything. Saving, changing or removing one re-rolls
 * every day that still has raw events, and the rollup applies the active rules
 * as it counts: that's what makes a rule reach back 90 days and what makes
 * switching it off bring the visits back.
 */
@Injectable()
export class ExclusionRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rollup: EventRollupService,
  ) {}

  /**
   * The project's rules, newest first, and whether rules apply to it at all:
   * a project that pushes its aggregates has no visits to judge.
   */
  async list(slug: string) {
    const project = await this.projectOf(slug);
    const [rules, receivesEvents] = await Promise.all([
      this.prisma.exclusionRule.findMany({
        where: { projectId: project.id },
        orderBy: { createdAt: 'desc' },
        select: RULE_FIELDS,
      }),
      this.receivesEvents(project),
    ]);
    return { receivesEvents, rules };
  }

  /**
   * What a rule would take out of the last 30 days, judged exactly as the
   * rollup will judge it. Writes nothing.
   */
  async preview(slug: string, criteria: ExclusionCriteriaDto) {
    const project = await this.eventProjectOf(slug);
    this.checkCriteria(criteria);

    const to = todayIn(project.timezone);
    const from = addDays(to, -(PREVIEW_DAYS - 1));
    const hits = (await this.rollup.visitStarts(project, from, to))
      .filter((visit) => matches(visit, criteria))
      .sort((a, b) => b.day.getTime() - a.day.getTime() || b.hour - a.hour);

    return {
      from,
      to,
      visits: hits.length,
      days: new Set(hits.map((visit) => fromUtcDate(visit.day))).size,
      sample: hits.slice(0, PREVIEW_SAMPLE).map((visit) => ({
        day: fromUtcDate(visit.day),
        hour: visit.hour,
        country: visit.country,
        region: visit.region,
        city: visit.city,
        device: visit.device,
        browser: visit.browser,
        os: visit.os,
        paths: visit.paths,
      })),
    };
  }

  async create(slug: string, dto: ExclusionRuleDto, userId: string) {
    const project = await this.eventProjectOf(slug);
    this.checkCriteria(dto);

    const count = await this.prisma.exclusionRule.count({ where: { projectId: project.id } });
    if (count >= MAX_RULES_PER_PROJECT) {
      throw new ConflictException(`Un proyecto no puede tener más de ${MAX_RULES_PER_PROJECT} reglas`);
    }

    const rule = await this.prisma.exclusionRule.create({
      data: { ...this.fields(dto), name: dto.name, active: dto.active ?? true, projectId: project.id, createdById: userId },
      select: RULE_FIELDS,
    });
    return { rule, recalculated: await this.recalculate(project) };
  }

  async update(slug: string, id: string, dto: UpdateExclusionRuleDto) {
    const project = await this.eventProjectOf(slug);
    const current = await this.ruleOf(project, id);
    // The rule as it will be, not only the fields that change: clearing the
    // last criterion must not leave a rule that would exclude everything.
    this.checkCriteria({ ...current, ...this.fields(dto) });

    const rule = await this.prisma.exclusionRule.update({
      where: { id },
      data: {
        ...this.fields(dto),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
      },
      select: RULE_FIELDS,
    });
    return { rule, recalculated: await this.recalculate(project) };
  }

  async remove(slug: string, id: string) {
    const project = await this.eventProjectOf(slug);
    await this.ruleOf(project, id);
    await this.prisma.exclusionRule.delete({ where: { id } });
    return { recalculated: await this.recalculate(project) };
  }

  // ─────────────────────────── Internals ───────────────────────────

  /** Only the criteria the request carries: an update leaves the rest alone. */
  private fields(dto: ExclusionCriteriaDto) {
    const fields: Partial<Record<keyof ExclusionCriteriaDto, unknown>> = {};
    for (const key of ['country', 'region', 'city', 'device', 'browser', 'os', 'paths', 'onlyPaths'] as const) {
      if (dto[key] !== undefined) fields[key] = dto[key];
    }
    return fields as ExclusionCriteria;
  }

  private checkCriteria(criteria: ExclusionCriteria): void {
    if (!hasAnyCriterion(criteria)) {
      throw new BadRequestException('La regla necesita al menos un rasgo: un lugar, un dispositivo o una página');
    }
    if (criteria.onlyPaths && !(criteria.paths?.length ?? 0)) {
      throw new BadRequestException('Para «solo estas páginas» hace falta al menos una página');
    }
  }

  /**
   * Re-rolls every day that can still be recomputed. Older days keep the
   * figures they had: their raw events are gone, and the panel says so.
   * Goes through the rollup's per-project lock, like the live rollup.
   */
  private async recalculate(project: RollupProject): Promise<Recalculated> {
    const to = todayIn(project.timezone);
    const from = addDays(to, -(RETENTION_DAYS - 1));
    await this.rollup.rollupWindow(project, from, to);
    return { from, to };
  }

  private async projectOf(slug: string): Promise<RollupProject> {
    const project = await this.prisma.project.findUnique({
      where: { slug },
      select: { id: true, slug: true, timezone: true },
    });
    if (!project) throw new NotFoundException(`No existe el proyecto "${slug}"`);
    return project;
  }

  /** A project that pushes its aggregates sends no visits to judge. */
  private async eventProjectOf(slug: string): Promise<RollupProject> {
    const project = await this.projectOf(slug);
    if (!(await this.receivesEvents(project))) {
      throw new ConflictException(
        'Este proyecto envía sus agregados; las reglas solo se aplican a los sitios que envían eventos',
      );
    }
    return project;
  }

  private async receivesEvents(project: RollupProject): Promise<boolean> {
    const event = await this.prisma.siteEvent.findFirst({ where: { projectId: project.id }, select: { id: true } });
    return event !== null;
  }

  private async ruleOf(project: RollupProject, id: string) {
    const rule = await this.prisma.exclusionRule.findFirst({ where: { id, projectId: project.id } });
    if (!rule) throw new NotFoundException('Esa regla no existe en este proyecto');
    return rule;
  }
}
