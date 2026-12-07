import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ setRuleActive: vi.fn(), deleteRule: vi.fn() }));
vi.mock('./actions', () => mocks);

import { RuleList, ruleChips } from './RuleList';
import type { ExclusionRule } from '@/lib/types';

const RULE: ExclusionRule = {
  id: 'r1',
  name: 'Verificación diaria',
  country: 'US',
  region: 'NC',
  city: 'Raleigh',
  device: 'desktop',
  browser: 'Chrome',
  os: 'Linux',
  paths: ['/privacy'],
  onlyPaths: true,
  active: true,
  createdAt: '2026-12-07T10:00:00.000Z',
  updatedAt: '2026-12-07T10:00:00.000Z',
  createdBy: { name: 'Ana' },
};

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

beforeEach(() => {
  mocks.setRuleActive.mockReset().mockResolvedValue({ ok: 'Regla pausada.' });
  mocks.deleteRule.mockReset().mockResolvedValue({ ok: 'Regla borrada.' });
});

describe('ruleChips', () => {
  it('names each criterion briefly', () => {
    expect(ruleChips(RULE)).toEqual([
      expect.stringMatching(/Estados Unidos|US/),
      'región NC',
      'Raleigh',
      'Escritorio',
      'Chrome',
      'Linux',
      'solo /privacy',
    ]);
    expect(ruleChips({ ...RULE, country: null, region: null, device: null, browser: null, os: null, onlyPaths: false, paths: ['/a', '/b'] })).toEqual([
      'Raleigh',
      '/a, /b',
    ]);
    expect(ruleChips({ ...RULE, paths: [] })).not.toContain('solo ');
  });
});

describe('RuleList', () => {
  it('says what a site without rules counts', () => {
    render(<RuleList slug="line-hot" rules={[]} />);
    expect(screen.getByText(/no tiene reglas/)).toBeTruthy();
  });

  it('shows each rule with its state and author', () => {
    render(<RuleList slug="line-hot" rules={[RULE, { ...RULE, id: 'r2', name: 'Pausada', active: false, createdBy: null }]} />);
    expect(screen.getByText('Verificación diaria')).toBeTruthy();
    expect(screen.getByText(/● activa · Ana/)).toBeTruthy();
    expect(screen.getByText(/○ pausada · alguien/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Activar' })).toBeTruthy();
  });

  it('pauses a rule and says what was recalculated', async () => {
    render(<RuleList slug="line-hot" rules={[RULE]} />);
    await click(screen.getByRole('button', { name: 'Pausar' }));
    expect(mocks.setRuleActive).toHaveBeenCalledWith('line-hot', 'r1', false);
    expect(screen.getByRole('status').textContent).toBe('Regla pausada.');
  });

  it('asks once before deleting, and can be called off', async () => {
    render(<RuleList slug="line-hot" rules={[RULE]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Borrar' }));
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(mocks.deleteRule).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Borrar' }));
    await click(screen.getByRole('button', { name: 'Sí, borrar' }));
    expect(mocks.deleteRule).toHaveBeenCalledWith('line-hot', 'r1');
    expect(screen.getByRole('status').textContent).toBe('Regla borrada.');
  });

  it('shows an error from the API', async () => {
    mocks.setRuleActive.mockResolvedValueOnce({ error: 'No se pudo cambiar la regla.' });
    render(<RuleList slug="line-hot" rules={[RULE]} />);
    await click(screen.getByRole('button', { name: 'Pausar' }));
    expect(screen.getByRole('alert').textContent).toBe('No se pudo cambiar la regla.');
  });
});
