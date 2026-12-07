import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ previewRule: vi.fn(), createRule: vi.fn() }));
vi.mock('./actions', () => mocks);

import { ExclusionRuleForm, criteriaOf, EMPTY_DRAFT } from './ExclusionRuleForm';

const PREVIEW = {
  from: '2026-11-08',
  to: '2026-12-07',
  visits: 30,
  days: 30,
  sample: [
    { day: '2026-12-07', hour: 6, country: 'US', region: 'NC', city: 'Raleigh', device: 'desktop', browser: 'Chrome', os: 'Linux', paths: ['/privacy'] },
    { day: '2026-12-06', hour: 6, country: 'US', region: null, city: null, device: null, browser: null, os: null, paths: [] },
  ],
};

const save = () => screen.getByRole('button', { name: 'Guardar' });
const check = () => screen.getByRole('button', { name: 'Comprobar' });

async function click(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

beforeEach(() => {
  mocks.previewRule.mockReset().mockResolvedValue({ preview: PREVIEW });
  mocks.createRule.mockReset().mockResolvedValue({ ok: 'Regla «Raleigh» guardada.' });
});

describe('criteriaOf', () => {
  it('keeps only what was filled in, tidied', () => {
    expect(
      criteriaOf({ ...EMPTY_DRAFT, country: ' us ', city: ' Raleigh ', device: 'desktop', paths: '/privacy\n\n /privacy \n/terms', onlyPaths: true }),
    ).toEqual({
      country: 'US',
      region: undefined,
      city: 'Raleigh',
      device: 'desktop',
      browser: undefined,
      os: undefined,
      paths: ['/privacy', '/terms'],
      onlyPaths: true,
    });
    expect(criteriaOf(EMPTY_DRAFT)).not.toHaveProperty('paths');
  });
});

describe('ExclusionRuleForm', () => {
  it('starts from the visit someone chose to exclude', () => {
    render(<ExclusionRuleForm slug="line-hot" initial={{ city: 'Raleigh', device: 'desktop', paths: '/privacy' }} />);
    expect((screen.getByLabelText('Ciudad') as HTMLInputElement).value).toBe('Raleigh');
    expect((screen.getByLabelText('Dispositivo') as HTMLInputElement).value).toBe('desktop');
    expect((screen.getByLabelText('Páginas (una por línea)') as HTMLInputElement).value).toBe('/privacy');
  });

  it('only saves the criteria that were just checked', async () => {
    render(<ExclusionRuleForm slug="line-hot" initial={{ city: 'Raleigh', paths: '/privacy' }} />);
    fireEvent.change(screen.getByLabelText('Nombre'), { target: { value: 'Raleigh' } });
    expect((save() as HTMLButtonElement).disabled).toBe(true);

    await click(check());
    expect(mocks.previewRule).toHaveBeenCalledWith('line-hot', expect.objectContaining({ city: 'Raleigh', paths: ['/privacy'] }));
    expect(screen.getByText('30 visitas en 30 días de los últimos 30')).toBeTruthy();
    expect(screen.getByText(/Raleigh · Escritorio · Chrome · Linux · \/privacy/)).toBeTruthy();
    expect((save() as HTMLButtonElement).disabled).toBe(false);

    // A changed criterion needs a new check.
    fireEvent.click(screen.getByLabelText('Solo si la visita no ve ninguna otra página'));
    expect((save() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Comprueba la regla antes de guardarla.')).toBeTruthy();
  });

  it('needs a name to save', async () => {
    render(<ExclusionRuleForm slug="line-hot" initial={{ city: 'Raleigh' }} />);
    await click(check());
    expect((save() as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves, says what was recalculated and starts over', async () => {
    render(<ExclusionRuleForm slug="line-hot" initial={{ name: 'Raleigh', city: 'Raleigh' }} />);
    await click(check());
    await click(save());

    expect(mocks.createRule).toHaveBeenCalledWith('line-hot', expect.objectContaining({ name: 'Raleigh', city: 'Raleigh' }));
    expect(screen.getByRole('status').textContent).toContain('Regla «Raleigh» guardada.');
    expect((screen.getByLabelText('Ciudad') as HTMLInputElement).value).toBe('');
  });

  it('keeps the form when saving fails', async () => {
    mocks.createRule.mockResolvedValue({ error: 'Un proyecto no puede tener más de 50 reglas' });
    render(<ExclusionRuleForm slug="line-hot" initial={{ name: 'Raleigh', city: 'Raleigh' }} />);
    await click(check());
    await click(save());

    expect(screen.getByRole('alert').textContent).toContain('Un proyecto no puede tener más de 50 reglas');
    expect((screen.getByLabelText('Ciudad') as HTMLInputElement).value).toBe('Raleigh');
  });

  it('shows why a check was refused, and says so when nothing matches', async () => {
    mocks.previewRule.mockResolvedValueOnce({ error: 'La regla necesita al menos un rasgo' });
    render(<ExclusionRuleForm slug="line-hot" />);
    await click(check());
    expect(screen.getByRole('alert').textContent).toContain('La regla necesita al menos un rasgo');

    mocks.previewRule.mockResolvedValueOnce({ preview: { ...PREVIEW, visits: 0, days: 0, sample: [] } });
    fireEvent.change(screen.getByLabelText('Ciudad'), { target: { value: 'Nadie' } });
    await click(check());
    expect(screen.getByText('Ninguna visita de los últimos 30 días cumple esta regla.')).toBeTruthy();
  });

  it('speaks in singular for one visit on one day', async () => {
    mocks.previewRule.mockResolvedValueOnce({ preview: { ...PREVIEW, visits: 1, days: 1, sample: [PREVIEW.sample[1]] } });
    render(<ExclusionRuleForm slug="line-hot" initial={{ country: 'US' }} />);
    await click(check());
    expect(screen.getByText('1 visita en 1 día de los últimos 30')).toBeTruthy();
  });
});
