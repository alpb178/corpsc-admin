import { hasAnyCriterion, matches, matchingRule, type ExcludableVisit } from './match';

const raleigh: ExcludableVisit = {
  country: 'US',
  region: 'NC',
  city: 'Raleigh',
  device: 'desktop',
  browser: 'Chrome',
  os: 'Linux',
  paths: ['/privacy'],
};

describe('matches', () => {
  it.each([
    ['country', { country: 'US' }, { country: 'BO' }],
    ['region', { region: 'NC' }, { region: 'VA' }],
    ['city', { city: 'Raleigh' }, { city: 'Ashburn' }],
    ['device', { device: 'desktop' }, { device: 'mobile' }],
    ['browser', { browser: 'Chrome' }, { browser: 'Safari' }],
    ['os', { os: 'Linux' }, { os: 'Windows' }],
  ])('judges %s on its own', (_, hit, miss) => {
    expect(matches(raleigh, hit)).toBe(true);
    expect(matches(raleigh, miss)).toBe(false);
  });

  it('needs every criterion to match', () => {
    expect(matches(raleigh, { city: 'Raleigh', device: 'desktop' })).toBe(true);
    expect(matches(raleigh, { city: 'Raleigh', device: 'mobile' })).toBe(false);
  });

  it('ignores case and stray spaces in what people type', () => {
    expect(matches(raleigh, { city: ' raleigh ', browser: 'CHROME', country: 'us', region: 'nc' })).toBe(true);
  });

  it('does not match a criterion the visit does not carry', () => {
    expect(matches({ ...raleigh, city: null }, { city: 'Raleigh' })).toBe(false);
  });

  it('with onlyPaths, matches a visit that viewed nothing else', () => {
    const rule = { paths: ['/privacy'], onlyPaths: true };
    expect(matches(raleigh, rule)).toBe(true);
    expect(matches({ ...raleigh, paths: ['/privacy', '/'] }, rule)).toBe(false);
    expect(matches({ ...raleigh, paths: [] }, rule)).toBe(false);
  });

  it('without onlyPaths, viewing any of the pages is enough', () => {
    const rule = { paths: ['/privacy', '/terms'] };
    expect(matches({ ...raleigh, paths: ['/privacy', '/'] }, rule)).toBe(true);
    expect(matches({ ...raleigh, paths: ['/'] }, rule)).toBe(false);
  });

  it('never matches a rule with no criterion', () => {
    expect(matches(raleigh, {})).toBe(false);
    expect(matches(raleigh, { paths: [], onlyPaths: true, city: '' })).toBe(false);
  });
});

describe('matchingRule', () => {
  it('returns the first rule that matches, or null', () => {
    const rules = [
      { id: 'a', city: 'Ashburn' },
      { id: 'b', city: 'Raleigh' },
      { id: 'c', device: 'desktop' },
    ];
    expect(matchingRule(raleigh, rules)?.id).toBe('b');
    expect(matchingRule(raleigh, [rules[0]])).toBeNull();
    expect(matchingRule(raleigh, [])).toBeNull();
  });
});

describe('hasAnyCriterion', () => {
  it('is true with a location, a family or a page', () => {
    expect(hasAnyCriterion({ os: 'Linux' })).toBe(true);
    expect(hasAnyCriterion({ paths: ['/privacy'] })).toBe(true);
    expect(hasAnyCriterion({ onlyPaths: true })).toBe(false);
    expect(hasAnyCriterion({ country: null, paths: [] })).toBe(false);
  });
});
