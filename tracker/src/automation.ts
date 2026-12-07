/**
 * Whether the page is being driven by a program rather than a person.
 *
 * WebDriver requires every automated browser —Selenium, Puppeteer,
 * Playwright, Chrome launched with `--enable-automation`— to expose
 * `navigator.webdriver = true`, even when it dresses up its user agent as an
 * ordinary desktop Chrome. Those are exactly the visits the user-agent filter
 * in `handler.ts` can't see: a store's daily check that the privacy policy is
 * still online, an uptime probe, a scraper.
 *
 * It's checked in the browser because that's the only place it exists, and it
 * needs neither the IP nor the user agent to leave the site. What it doesn't
 * catch —a "stealth" automation that hides the flag— is what the hub's
 * exclusion rules are for.
 */
export function isAutomatedBrowser(): boolean {
  return typeof navigator !== 'undefined' && navigator.webdriver === true;
}
