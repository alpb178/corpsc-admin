import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  apiWrite: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('@/lib/dal', () => ({ requireRole: mocks.requireRole }));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  apiWrite: mocks.apiWrite,
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));

import { ApiError } from '@/lib/api';
import { createRule, deleteRule, previewRule, setRuleActive } from './actions';

const WINDOW = { from: '2026-09-09', to: '2026-12-07' };
const RULE = { name: 'Verificación diaria', city: 'Raleigh', device: 'desktop' as const, paths: ['/privacy'], onlyPaths: true };

beforeEach(() => {
  mocks.requireRole.mockReset().mockResolvedValue({ role: 'ADMIN' });
  mocks.apiWrite.mockReset();
  mocks.revalidatePath.mockReset();
});

describe('every exclusion action', () => {
  it.each([
    ['previewRule', () => previewRule('line-hot', { city: 'Raleigh' })],
    ['createRule', () => createRule('line-hot', RULE)],
    ['setRuleActive', () => setRuleActive('line-hot', 'r1', false)],
    ['deleteRule', () => deleteRule('line-hot', 'r1')],
  ])('%s checks for an admin before touching the API', async (_, run) => {
    mocks.requireRole.mockRejectedValueOnce(new Error('NEXT_REDIRECT /'));
    await expect(run()).rejects.toThrow('NEXT_REDIRECT');
    expect(mocks.requireRole).toHaveBeenCalledWith('ADMIN');
    expect(mocks.apiWrite).not.toHaveBeenCalled();
  });
});

describe('previewRule', () => {
  it('returns what the rule would take out', async () => {
    const preview = { from: '2026-11-08', to: '2026-12-07', visits: 30, days: 30, sample: [] };
    mocks.apiWrite.mockResolvedValue(preview);

    await expect(previewRule('line-hot', { city: 'Raleigh' })).resolves.toEqual({ preview });
    expect(mocks.apiWrite).toHaveBeenCalledWith('/projects/line-hot/exclusion-rules/preview', 'POST', { city: 'Raleigh' });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it('passes the API message on, or a fallback', async () => {
    mocks.apiWrite.mockRejectedValueOnce(new ApiError(400, 'La regla necesita al menos un rasgo'));
    await expect(previewRule('line-hot', {})).resolves.toEqual({ error: 'La regla necesita al menos un rasgo' });
    mocks.apiWrite.mockRejectedValueOnce(new Error('network'));
    await expect(previewRule('line-hot', {})).resolves.toEqual({ error: 'No se pudo comprobar la regla.' });
  });
});

describe('createRule', () => {
  it('saves the rule and says which days were recalculated', async () => {
    mocks.apiWrite.mockResolvedValue({ rule: { name: 'Verificación diaria' }, recalculated: WINDOW });

    const result = await createRule('line-hot', RULE);

    expect(mocks.apiWrite).toHaveBeenCalledWith('/projects/line-hot/exclusion-rules', 'POST', RULE);
    expect(result.ok).toMatch(/^Regla «Verificación diaria» guardada\. Recalculados los días del .+ al .+\. Los anteriores no cambian\.$/);
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/settings/projects/line-hot/exclusions');
  });

  it('passes the API refusal on', async () => {
    mocks.apiWrite.mockRejectedValueOnce(new ApiError(409, 'Este proyecto envía sus agregados'));
    await expect(createRule('take', RULE)).resolves.toEqual({ error: 'Este proyecto envía sus agregados' });
    mocks.apiWrite.mockRejectedValueOnce(new Error('network'));
    await expect(createRule('take', RULE)).resolves.toEqual({ error: 'No se pudo guardar la regla.' });
  });
});

describe('setRuleActive', () => {
  it('pauses and resumes', async () => {
    mocks.apiWrite.mockResolvedValue({ rule: {}, recalculated: WINDOW });

    expect((await setRuleActive('line-hot', 'r 1', false)).ok).toMatch(/^Regla pausada\./);
    expect(mocks.apiWrite).toHaveBeenCalledWith('/projects/line-hot/exclusion-rules/r%201', 'PATCH', { active: false });
    expect((await setRuleActive('line-hot', 'r1', true)).ok).toMatch(/^Regla activada\./);
  });

  it('passes errors on', async () => {
    mocks.apiWrite.mockRejectedValueOnce(new Error('network'));
    await expect(setRuleActive('line-hot', 'r1', true)).resolves.toEqual({ error: 'No se pudo cambiar la regla.' });
  });
});

describe('deleteRule', () => {
  it('deletes and says the older days stay', async () => {
    mocks.apiWrite.mockResolvedValue({ recalculated: WINDOW });
    expect((await deleteRule('line-hot', 'r1')).ok).toMatch(/^Regla borrada\. .*Los anteriores no cambian\.$/);
    expect(mocks.apiWrite).toHaveBeenCalledWith('/projects/line-hot/exclusion-rules/r1', 'DELETE');
  });

  it('passes errors on', async () => {
    mocks.apiWrite.mockRejectedValueOnce(new ApiError(404, 'Esa regla no existe en este proyecto'));
    await expect(deleteRule('line-hot', 'r1')).resolves.toEqual({ error: 'Esa regla no existe en este proyecto' });
    mocks.apiWrite.mockRejectedValueOnce(new Error('network'));
    await expect(deleteRule('line-hot', 'r1')).resolves.toEqual({ error: 'No se pudo borrar la regla.' });
  });
});
