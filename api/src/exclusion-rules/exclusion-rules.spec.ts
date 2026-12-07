import 'dotenv/config';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaClient, ProjectKind, Role, SiteEventType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ExclusionRulesService, MAX_RULES_PER_PROJECT } from './exclusion-rules.service';
import { ExclusionCriteriaDto, ExclusionRuleDto } from './dto/exclusion-rule.dto';
import { EventRollupService } from '../ingestion/event-rollup.service';
import { FactWriterService } from '../ingestion/fact-writer.service';
import { addDays, todayIn, toUtcDate } from '../ingestion/common/dates';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Against a real Postgres: a rule is judged on the visits the rollup reads in
 * SQL, and saving one re-rolls the project. The days are relative to today,
 * because that's what the preview and the recalculation are.
 */
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
const db = prisma as unknown as PrismaService;
const rollup = new EventRollupService(db, new FactWriterService(db));
const rules = new ExclusionRulesService(db, rollup);

const SLUG = 'test-exclusion-rules';
const PUSHER = 'test-exclusion-pusher';
const TZ = 'America/La_Paz';
const RALEIGH = { country: 'US', region: 'NC', city: 'Raleigh', device: 'desktop', browser: 'Chrome', os: 'Linux' };

let project: { id: string; slug: string; timezone: string };
let userId: string;
const today = todayIn(TZ);

/** Noon in La Paz on a day `ago` days back. */
const noon = (ago: number, minute = 0) => `${addDays(today, -ago)}T16:${String(minute).padStart(2, '0')}:00Z`;

async function seedChecks(days: number): Promise<void> {
  await prisma.siteEvent.createMany({
    data: Array.from({ length: days }, (_, ago) => ({
      projectId: project.id,
      type: SiteEventType.PAGE_VIEW,
      sessionId: `session-check-${ago}`,
      path: '/privacy',
      occurredAt: new Date(noon(ago)),
      ...RALEIGH,
    })),
  });
}

async function seedPerson(ago: number): Promise<void> {
  await prisma.siteEvent.createMany({
    data: [
      { projectId: project.id, type: SiteEventType.PAGE_VIEW, sessionId: `session-person-${ago}`, path: '/', occurredAt: new Date(noon(ago, 30)), country: 'BO', city: 'Santa Cruz', device: 'mobile' },
    ],
  });
}

async function visitsToday(): Promise<number | null> {
  const row = await prisma.metricDaily.findFirst({
    where: { projectId: project.id, metricKey: 'visits', dimension: 'total', date: toUtcDate(today) },
  });
  return row ? Number(row.value) : null;
}

const raleighRule = { name: 'Verificación diaria', city: 'Raleigh', device: 'desktop', paths: ['/privacy'], onlyPaths: true };

beforeAll(async () => {
  await prisma.project.deleteMany({ where: { slug: { in: [SLUG, PUSHER] } } });
  await prisma.hubUser.deleteMany({ where: { email: 'test-exclusion@corpsc.test' } });
  project = await prisma.project.create({
    data: { slug: SLUG, name: 'Exclusion', domain: `${SLUG}.invalid`, kind: ProjectKind.OWN, timezone: TZ },
    select: { id: true, slug: true, timezone: true },
  });
  await prisma.project.create({
    data: { slug: PUSHER, name: 'Pusher', domain: `${PUSHER}.invalid`, kind: ProjectKind.OWN, timezone: TZ },
  });
  const user = await prisma.hubUser.create({
    data: { email: 'test-exclusion@corpsc.test', name: 'Ana Admin', passwordHash: 'x', role: Role.ADMIN },
  });
  userId = user.id;
});

beforeEach(async () => {
  await prisma.exclusionRule.deleteMany({ where: { projectId: project.id } });
  await prisma.siteEvent.deleteMany({ where: { projectId: project.id } });
  await prisma.metricDaily.deleteMany({ where: { projectId: project.id } });
  await prisma.visitorDaily.deleteMany({ where: { projectId: project.id } });
  await prisma.ingestionRun.deleteMany({ where: { projectId: project.id } });
});

afterAll(async () => {
  await prisma.project.deleteMany({ where: { slug: { in: [SLUG, PUSHER] } } });
  await prisma.hubUser.deleteMany({ where: { email: 'test-exclusion@corpsc.test' } });
  await prisma.$disconnect();
});

describe('which projects take rules', () => {
  it('says whether the project sends events, and lists its rules newest first with their author', async () => {
    expect(await rules.list(SLUG)).toEqual({ receivesEvents: false, rules: [] });

    await seedChecks(1);
    await rules.create(SLUG, { ...raleighRule, name: 'Primera' } as ExclusionRuleDto, userId);
    await rules.create(SLUG, { ...raleighRule, name: 'Segunda' } as ExclusionRuleDto, userId);

    const listed = await rules.list(SLUG);
    expect(listed.receivesEvents).toBe(true);
    expect(listed.rules.map((r) => [r.name, r.createdBy?.name])).toEqual([
      ['Segunda', 'Ana Admin'],
      ['Primera', 'Ana Admin'],
    ]);
  });

  it('refuses rules on a project that pushes its aggregates', async () => {
    await expect(rules.preview(PUSHER, { city: 'Raleigh' })).rejects.toThrow(ConflictException);
    await expect(rules.create(PUSHER, raleighRule as ExclusionRuleDto, userId)).rejects.toThrow(
      'las reglas solo se aplican a los sitios que envían eventos',
    );
  });

  it('answers 404 for a project that does not exist', async () => {
    await expect(rules.list('no-such-site')).rejects.toThrow(NotFoundException);
  });
});

describe('preview', () => {
  it('counts what the rule would take out of the last 30 days, newest first, without writing', async () => {
    await seedChecks(35);
    await seedPerson(0);
    // A second check yesterday, earlier in the day: the newest goes first.
    await prisma.siteEvent.create({
      data: { projectId: project.id, type: SiteEventType.PAGE_VIEW, sessionId: 'session-check-early', path: '/privacy', occurredAt: new Date(`${addDays(today, -1)}T13:00:00Z`), ...RALEIGH },
    });
    // The same visitor who reads on: not taken out.
    await prisma.siteEvent.create({
      data: { projectId: project.id, type: SiteEventType.PAGE_VIEW, sessionId: 'session-check-0', path: '/', occurredAt: new Date(noon(0, 5)), ...RALEIGH },
    });

    const preview = await rules.preview(SLUG, { city: 'raleigh', paths: ['/privacy'], onlyPaths: true });

    expect(preview.from).toBe(addDays(today, -29));
    expect(preview.to).toBe(today);
    expect(preview.visits).toBe(30);
    expect(preview.days).toBe(29);
    expect(preview.sample).toHaveLength(10);
    expect(preview.sample[0]).toEqual({
      day: addDays(today, -1),
      hour: 12,
      country: 'US',
      region: 'NC',
      city: 'Raleigh',
      device: 'desktop',
      browser: 'Chrome',
      os: 'Linux',
      paths: ['/privacy'],
    });
    expect(preview.sample[1]).toMatchObject({ day: addDays(today, -1), hour: 9 });
    expect(await prisma.exclusionRule.count({ where: { projectId: project.id } })).toBe(0);
    expect(await prisma.metricDaily.count({ where: { projectId: project.id } })).toBe(0);
  });

  it('refuses a rule with no criterion, or only-these-pages without pages', async () => {
    await seedChecks(1);
    await expect(rules.preview(SLUG, {})).rejects.toThrow(BadRequestException);
    await expect(rules.preview(SLUG, { city: 'Raleigh', onlyPaths: true })).rejects.toThrow(
      'hace falta al menos una página',
    );
  });
});

describe('saving a rule', () => {
  it('stores it with its author and recomputes every day that still has raw events', async () => {
    await seedChecks(3);
    await seedPerson(0);
    await rollup.rollupWindow(project, addDays(today, -2), today);
    expect(await visitsToday()).toBe(2);

    const { rule, recalculated } = await rules.create(SLUG, raleighRule as ExclusionRuleDto, userId);

    expect(rule).toMatchObject({ name: 'Verificación diaria', city: 'Raleigh', active: true, createdBy: { name: 'Ana Admin' } });
    expect(recalculated).toEqual({ from: addDays(today, -89), to: today });
    expect(await visitsToday()).toBe(1);
  });

  it('can be created paused, excluding nothing', async () => {
    await seedChecks(1);
    const { rule } = await rules.create(SLUG, { ...raleighRule, active: false } as ExclusionRuleDto, userId);
    expect(rule.active).toBe(false);
    expect(await visitsToday()).toBe(1);
  });

  it(`stops at ${MAX_RULES_PER_PROJECT} rules per project`, async () => {
    await seedChecks(1);
    await prisma.exclusionRule.createMany({
      data: Array.from({ length: MAX_RULES_PER_PROJECT }, (_, i) => ({ projectId: project.id, name: `r${i}`, city: 'X' })),
    });
    await expect(rules.create(SLUG, raleighRule as ExclusionRuleDto, userId)).rejects.toThrow(ConflictException);
  });
});

describe('changing a rule', () => {
  it('pauses it, bringing the visits back, and resumes it', async () => {
    await seedChecks(1);
    await seedPerson(0);
    const { rule } = await rules.create(SLUG, raleighRule as ExclusionRuleDto, userId);
    expect(await visitsToday()).toBe(1);

    await rules.update(SLUG, rule.id, { active: false });
    expect(await visitsToday()).toBe(2);

    const resumed = await rules.update(SLUG, rule.id, { active: true, name: 'Renombrada' });
    expect(resumed.rule).toMatchObject({ name: 'Renombrada', active: true, city: 'Raleigh' });
    expect(await visitsToday()).toBe(1);
  });

  it('changes a criterion and leaves the others as they were', async () => {
    await seedChecks(1);
    const { rule } = await rules.create(SLUG, raleighRule as ExclusionRuleDto, userId);
    const { rule: changed } = await rules.update(SLUG, rule.id, { device: 'mobile' });
    expect(changed).toMatchObject({ device: 'mobile', city: 'Raleigh', paths: ['/privacy'], onlyPaths: true });
    expect(await visitsToday()).toBe(1);
  });

  it('refuses to clear the last criterion', async () => {
    await seedChecks(1);
    const { rule } = await rules.create(SLUG, { name: 'Solo ciudad', city: 'Raleigh' } as ExclusionRuleDto, userId);
    await expect(rules.update(SLUG, rule.id, { city: null })).rejects.toThrow(BadRequestException);
  });

  it('does not reach a rule of another project', async () => {
    await seedChecks(1);
    await expect(rules.update(SLUG, '00000000-0000-4000-8000-000000000000', { active: false })).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('deleting a rule', () => {
  it('brings its visits back, and is gone', async () => {
    await seedChecks(1);
    const { rule } = await rules.create(SLUG, raleighRule as ExclusionRuleDto, userId);
    expect(await visitsToday()).toBe(0);

    const { recalculated } = await rules.remove(SLUG, rule.id);

    expect(recalculated.to).toBe(today);
    expect(await visitsToday()).toBe(1);
    await expect(rules.remove(SLUG, rule.id)).rejects.toThrow('Esa regla no existe en este proyecto');
  });
});

describe('validation of what the panel sends', () => {
  async function errors(cls: typeof ExclusionCriteriaDto | typeof ExclusionRuleDto, body: object) {
    const found = await validate(plainToInstance(cls, body));
    return found.flatMap((e) => Object.values(e.constraints ?? {}));
  }

  it('takes a rule as the panel writes it, blanks meaning "any"', async () => {
    const dto = plainToInstance(ExclusionRuleDto, { ...raleighRule, name: '  Raleigh  ', country: ' us ', region: '' });
    expect(await validate(dto)).toEqual([]);
    expect(dto).toMatchObject({ name: 'Raleigh', country: 'US', region: null });
  });

  it.each([
    [{ country: 'USA' }, 'El país es un código de dos letras, como US o BO'],
    [{ region: 'X'.repeat(9) }, 'La región es un código de hasta 8 caracteres'],
    [{ city: 'X'.repeat(101) }, 'La ciudad no puede pasar de 100 caracteres'],
    [{ device: 'tv' }, 'El dispositivo es mobile, tablet o desktop'],
    [{ browser: 'X'.repeat(33) }, 'El navegador no puede pasar de 32 caracteres'],
    [{ os: 'X'.repeat(33) }, 'El sistema no puede pasar de 32 caracteres'],
    [{ paths: Array.from({ length: 21 }, (_, i) => `/p${i}`) }, 'Como máximo 20 páginas por regla'],
    [{ paths: ['/a', '/a'] }, 'Hay páginas repetidas'],
    [{ paths: ['privacy'] }, 'Cada página empieza por /'],
    [{ paths: [`/${'x'.repeat(512)}`] }, 'Una página no puede pasar de 512 caracteres'],
  ])('rejects %j', async (body, message) => {
    expect(await errors(ExclusionCriteriaDto, body)).toContain(message);
  });

  it('does not mistake a number for a blank', async () => {
    expect(await errors(ExclusionCriteriaDto, { city: 5 })).toContain('city must be a string');
  });

  it('needs a name of 1 to 80 characters', async () => {
    expect(await errors(ExclusionRuleDto, { ...raleighRule, name: ' ' })).toContain('El nombre tiene entre 1 y 80 caracteres');
    expect(await errors(ExclusionRuleDto, { ...raleighRule, name: 'x'.repeat(81) })).toContain(
      'El nombre tiene entre 1 y 80 caracteres',
    );
  });
});
