import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ExcludedTraffic } from './ExcludedTraffic';

const EXCLUDED = {
  total: 7,
  visitsIncludingExcluded: 40,
  byRule: [
    { ruleId: 'r1', name: 'Verificación diaria', visits: 7, share: 7 / 40, warning: false },
  ],
};

describe('ExcludedTraffic', () => {
  it('shows nothing when nothing was excluded', () => {
    const { container } = render(<ExcludedTraffic excluded={null} slug="line-hot" />);
    expect(container.innerHTML).toBe('');
  });

  it('says how many visits were left out, of how many, and by which rule', () => {
    render(<ExcludedTraffic excluded={EXCLUDED} slug="line-hot" />);
    expect(screen.getByRole('heading', { name: 'Tráfico excluido' })).toBeTruthy();
    expect(screen.getByText(/visitas no contadas de/).textContent).toMatch(/^7 visitas no contadas de 40 que llegaron/);
    const row = screen.getByRole('listitem');
    expect(row.textContent).toMatch(/^Verificación diaria7\s?18\s?%$/);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('warns about a rule that takes out more than a fifth, in words', () => {
    render(
      <ExcludedTraffic
        excluded={{ total: 1, visitsIncludingExcluded: 4, byRule: [{ ruleId: 'r1', name: 'Ancha', visits: 1, share: 0.25, warning: true }] }}
        slug="line-hot"
      />,
    );
    expect(screen.getByText(/visita no contada de/)).toBeTruthy();
    expect(screen.getByText('Excluye más del 20 % de las visitas: revisa la regla')).toBeTruthy();
  });

  it('names a deleted rule, and links admins to the rules', () => {
    render(
      <ExcludedTraffic
        excluded={{ ...EXCLUDED, byRule: [{ ...EXCLUDED.byRule[0], name: null }] }}
        slug="line-hot"
        canManage
      />,
    );
    expect(screen.getByText('Regla eliminada')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Gestionar reglas' }).getAttribute('href')).toBe(
      '/settings/projects/line-hot/exclusions',
    );
  });
});
