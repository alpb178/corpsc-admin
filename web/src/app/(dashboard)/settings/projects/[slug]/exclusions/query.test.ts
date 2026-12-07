import { describe, expect, it } from 'vitest';
import { draftFromQuery } from './query';

describe('draftFromQuery', () => {
  it('fills the form from the visit someone chose to exclude, only that page', () => {
    expect(draftFromQuery({ city: 'Raleigh', country: 'US', device: 'desktop', path: '/privacy', os: '' })).toEqual({
      city: 'Raleigh',
      country: 'US',
      device: 'desktop',
      paths: '/privacy',
      onlyPaths: true,
    });
  });

  it('is empty without a query', () => {
    expect(draftFromQuery({})).toEqual({});
  });
});
