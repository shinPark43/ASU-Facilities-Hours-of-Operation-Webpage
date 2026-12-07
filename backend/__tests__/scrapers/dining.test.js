'use strict';

/**
 * Dining scraper tests (offline).
 *
 * Runs the real in-browser extraction (extractDiningHoursFromDocument) against a
 * saved snapshot of the Dine On Campus hours page, so parser regressions are caught
 * on every push/PR without hitting the live site. Site redesigns are caught by the
 * scheduled contract test in __tests__/contract/dining.contract.test.js.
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

const { extractDiningHoursFromDocument, isValidTimeRange } = ScraperManager;
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'dining-hours-page.html');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

jest.setTimeout(30000);

// ---------------------------------------------------------------------------
// isValidTimeRange(start, end)
// ---------------------------------------------------------------------------
describe('isValidTimeRange(start, end)', () => {
  test.each([
    ['7:30 AM', '8:00 PM', true],    // normal day
    ['11:00 AM', '1:00 PM', true],   // crosses noon
    ['12:00 PM', '12:30 AM', true],  // overnight, closes after midnight
    ['7:30 AM', '6:00 AM', true],    // overnight, closes early next morning
    ['8:00 PM', '1:00 PM', false],   // inverted, ends in the p.m.
    ['9:00 AM', '9:00 AM', false],   // zero-length
    ['1:00 p.m.', '8:00 p.m.', true] // dotted format
  ])('%s - %s => %s', (start, end, expected) => {
    expect(isValidTimeRange(start, end)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Browser-based extraction
// ---------------------------------------------------------------------------
describe('dining scraper (fixture)', () => {
  let browser;
  let page;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    page = await browser.newPage();
  });

  afterAll(async () => {
    if (browser) await browser.close();
  });

  const extractFrom = async (html) => {
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    return page.evaluate(extractDiningHoursFromDocument);
  };

  describe('extractDiningHoursFromDocument()', () => {
    let data;

    beforeAll(async () => {
      data = await extractFrom(fs.readFileSync(FIXTURE, 'utf8'));
    });

    test('finds every location in the snapshot', () => {
      expect(Object.keys(data).sort()).toEqual(
        ['Chick-Fil-A', 'Just Baked Smart Bistro', 'Starbucks'].sort()
      );
    });

    test('maps all 7 days for each location', () => {
      for (const days of Object.values(data)) {
        expect(Object.keys(days).sort()).toEqual([...DAYS].sort());
      }
    });

    test('parses regular hours into "h:mm AM - h:mm PM" format', () => {
      expect(data['Starbucks'].Sunday).toBe('1:00 PM - 8:00 PM');
      expect(data['Starbucks'].Monday).toBe('7:30 AM - 9:00 PM');
      expect(data['Chick-Fil-A'].Tuesday).toBe('7:30 AM - 8:00 PM');
    });

    test('detects closed days', () => {
      expect(data['Chick-Fil-A'].Sunday).toBe('Closed');
      expect(data['Chick-Fil-A'].Friday).toBe('Closed');
      expect(data['Starbucks'].Saturday).toBe('Closed');
      expect(data['Just Baked Smart Bistro'].Saturday).toBe('Closed');
    });

    test('keeps overnight hours as-is', () => {
      expect(data['Just Baked Smart Bistro'].Sunday).toBe('12:00 PM - 12:30 AM');
      expect(data['Just Baked Smart Bistro'].Friday).toBe('7:30 AM - 6:00 AM');
    });

    test('does not duplicate ranges from the mobile + desktop copies', () => {
      for (const days of Object.values(data)) {
        for (const value of Object.values(days)) {
          expect(value.split('\n')).toHaveLength(1);
        }
      }
    });

    test('never falls back to "Not available"', () => {
      for (const days of Object.values(data)) {
        expect(Object.values(days)).not.toContain('Not available');
      }
    });
  });

  describe('when the page structure is missing', () => {
    test('returns {} for a page without hours tables', async () => {
      expect(await extractFrom('<html><body><p>Maintenance</p></body></html>')).toEqual({});
    });

    test('returns {} for the previous (unified-hours-table) layout', async () => {
      const legacy = `
        <table class="unified-hours-table">
          <thead><tr><th>Location</th><th>Sun</th></tr></thead>
          <tbody>
            <tr class="location-name-row"><td><a>Starbucks</a></td></tr>
            <tr class="hours-row"><td><span aria-label="Starbucks Sun: 1:00p - 8:00p">1:00p - 8:00p</span></td></tr>
          </tbody>
        </table>`;
      expect(await extractFrom(legacy)).toEqual({});
    });
  });

  describe('formatDiningHours()', () => {
    let records;

    beforeAll(async () => {
      const data = await extractFrom(fs.readFileSync(FIXTURE, 'utf8'));
      records = new ScraperManager().formatDiningHours(data);
    });

    const find = (section, day) =>
      records.filter(r => r.section_name === section && r.day_of_week === day);

    test('produces one record per location/day with the DB shape', () => {
      expect(records).toHaveLength(3 * 7);
      for (const r of records) {
        expect(r).toEqual(expect.objectContaining({
          section_name: expect.any(String),
          day_of_week: expect.stringMatching(/^(Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day$/),
          is_closed: expect.any(Boolean)
        }));
      }
    });

    test('closed days have null times', () => {
      expect(find('Chick-Fil-A', 'Sunday')).toEqual([{
        section_name: 'Chick-Fil-A',
        day_of_week: 'Sunday',
        open_time: null,
        close_time: null,
        is_closed: true
      }]);
    });

    test('open days carry open/close times', () => {
      expect(find('Starbucks', 'Monday')).toEqual([{
        section_name: 'Starbucks',
        day_of_week: 'Monday',
        open_time: '7:30 AM',
        close_time: '9:00 PM',
        is_closed: false
      }]);
    });

    test('overnight ranges are kept, not dropped', () => {
      expect(find('Just Baked Smart Bistro', 'Sunday')).toEqual([
        expect.objectContaining({ open_time: '12:00 PM', close_time: '12:30 AM', is_closed: false })
      ]);
    });
  });
});
