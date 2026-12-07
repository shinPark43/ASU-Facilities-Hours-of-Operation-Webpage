'use strict';

/**
 * Dining scraper contract test (LIVE).
 *
 * Loads the real Dine On Campus hours page and checks that the scraper can still
 * understand it. Asserts only on structure (never on specific hours), so it fails
 * when the site is redesigned, not when the schedule changes.
 *
 * Excluded from `npm test`; run with `npm run test:contract`.
 * Runs daily in .github/workflows/scraper-contract.yml.
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

// Prevent ScraperManager's database import from opening SQLite
jest.mock('../../src/database', () => ({
  logScrapeActivity: jest.fn(),
  updateFacilityHours: jest.fn().mockResolvedValue(undefined)
}));

const ScraperManager = require('../../src/ScraperManager');

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HOURS_PATTERN = /^\d{1,2}:\d{2} (AM|PM) - \d{1,2}:\d{2} (AM|PM)$/;
const MIN_LOCATIONS = 5;

const ARTIFACT_DIR = path.join(__dirname, '..', '..', 'contract-artifacts');

jest.setTimeout(120000);

/**
 * On failure, log what the browser actually saw and save a screenshot + HTML
 * (uploaded as a workflow artifact) so CI-only failures can be diagnosed.
 */
async function saveDiagnostics(page, navResponse, apiResponses) {
  const lines = ['===== Dining contract diagnostics ====='];
  try {
    lines.push(`Navigation status: ${navResponse ? navResponse.status() : 'no response'}`);
    lines.push(`Final URL: ${page.url()}`);
    lines.push(`Title: ${await page.title()}`);
    const info = await page.evaluate(() => ({
      tables: document.querySelectorAll('table').length,
      hoursTables: document.querySelectorAll('table.location-hours-table').length,
      hoursRows: document.querySelectorAll('tr.hours-row').length,
      text: (document.body && document.body.innerText || '').slice(0, 2000)
    }));
    lines.push(`Tables: ${info.tables}, location-hours-table: ${info.hoursTables}, hours-row: ${info.hoursRows}`);
    lines.push('--- Network (dineoncampus.com) ---', ...apiResponses);
    lines.push('--- Visible text (first 2000 chars) ---', info.text);

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'dining-page.png'), fullPage: true });
    fs.writeFileSync(path.join(ARTIFACT_DIR, 'dining-page.html'), await page.content());
    fs.writeFileSync(path.join(ARTIFACT_DIR, 'diagnostics.txt'), lines.join('\n'));
  } catch (diagError) {
    lines.push(`(diagnostics incomplete: ${diagError.message})`);
  }
  console.log(lines.join('\n'));
}

describe('Dine On Campus hours page (live)', () => {
  let browser;
  let data;
  let records;

  beforeAll(async () => {
    const manager = new ScraperManager();
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    await page.setUserAgent(manager.userAgent);

    // Record API calls so a failure shows whether the hours data ever arrived
    const apiResponses = [];
    page.on('response', (res) => {
      if (res.url().includes('dineoncampus.com') && res.request().resourceType() !== 'image') {
        apiResponses.push(`${res.status()} ${res.request().resourceType()} ${res.url()}`);
      }
    });
    page.on('requestfailed', (req) => {
      apiResponses.push(`FAILED (${req.failure() && req.failure().errorText}) ${req.url()}`);
    });

    // Same navigation and readiness check as ScraperManager.scrapeDining()
    let navResponse;
    try {
      navResponse = await page.goto(ScraperManager.DINING_URL, { waitUntil: 'networkidle0', timeout: 45000 });
      await page.waitForSelector(ScraperManager.DINING_READY_SELECTOR, { timeout: 30000 });
    } catch (error) {
      await saveDiagnostics(page, navResponse, apiResponses);
      throw error;
    }

    data = await manager.extractDiningHours(page);
    records = manager.formatDiningHours(data);
  });

  afterAll(async () => {
    if (browser) await browser.close();
  });

  test(`finds at least ${MIN_LOCATIONS} dining locations`, () => {
    expect(Object.keys(data).length).toBeGreaterThanOrEqual(MIN_LOCATIONS);
  });

  test('every location has all 7 days', () => {
    for (const [location, days] of Object.entries(data)) {
      expect({ location, days: Object.keys(days).sort() })
        .toEqual({ location, days: [...DAYS].sort() });
    }
  });

  test('every day is "Closed" or parseable hours (no "Not available")', () => {
    for (const [location, days] of Object.entries(data)) {
      for (const [day, value] of Object.entries(days)) {
        const ok = value === 'Closed' || value.split('\n').every(r => HOURS_PATTERN.test(r));
        expect({ location, day, value, ok }).toEqual({ location, day, value, ok: true });
      }
    }
  });

  test('formats into DB records for every location', () => {
    const sections = new Set(records.map(r => r.section_name));
    expect([...sections].sort()).toEqual(Object.keys(data).sort());
  });
});
