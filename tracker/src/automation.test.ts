import { isAutomatedBrowser } from './automation';

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'webdriver');
});

describe('isAutomatedBrowser', () => {
  it('is true when the browser declares it is driven by automation', () => {
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
    expect(isAutomatedBrowser()).toBe(true);
  });

  it('is false for an ordinary browser', () => {
    Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true });
    expect(isAutomatedBrowser()).toBe(false);
  });

  it('is false when the browser does not say', () => {
    Object.defineProperty(navigator, 'webdriver', { value: undefined, configurable: true });
    expect(isAutomatedBrowser()).toBe(false);
  });

  it('is false where there is no navigator, as on the server', () => {
    vi.stubGlobal('navigator', undefined);
    expect(isAutomatedBrowser()).toBe(false);
  });
});
