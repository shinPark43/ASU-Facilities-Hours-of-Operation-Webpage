const puppeteer = require('puppeteer');
const axios = require('axios');
const cheerio = require('cheerio');
const db = require('./database');
const { retryWithBackoff } = require('./utils/retry');
const academicSupport = require('./scrapers/academicSupport');

// Helper function to wait for a specified time
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Helper function to validate a time range
 * @param {string} startTime - e.g., "1:00 p.m."
 * @param {string} endTime - e.g., "8:00 p.m."
 * @returns {boolean} - true if start < end, or if the range runs past
 *   midnight (end is earlier than start and ends in the a.m., e.g. "12:00 PM - 12:30 AM")
 */
const isValidTimeRange = (startTime, endTime) => {
  const toMinutes = (timeStr) => {
    if (!timeStr) return 0;
    const lower = timeStr.toLowerCase();
    const isPM = lower.includes('p');
    
    // Normalize time format before parsing
    let [hours, minutes] = lower
      .replace(/\s*(a\.?m\.?|p\.?m\.?)/, '')
      .trim()
      .split(':')
      .map(n => parseInt(n, 10));

    if (isNaN(hours) || isNaN(minutes)) return 0;

    // Convert to 24-hour format
    if (isPM && hours < 12) {
      hours += 12;
    }
    if (!isPM && hours === 12) { // Handle 12 a.m. (midnight)
      hours = 0;
    }
    return hours * 60 + minutes;
  };

  const start = toMinutes(startTime);
  const end = toMinutes(endTime);
  if (start < end) return true;

  // Overnight range: closes after midnight (end is a.m. and earlier than start)
  const endsInAM = !String(endTime).toLowerCase().includes('p');
  return endsInAM && end < start;
};

/**
 * Extract dining hours from the Dine On Campus "hours-of-operation" page.
 *
 * Runs inside the browser via page.evaluate(), so it must be self-contained:
 * it may only use its `doc` argument / browser globals, never outer variables.
 *
 * Page structure (dineoncampus.com, Dec 2026):
 *   table.location-hours-table
 *     thead th            -> "Location", "Sun 6", "Mon 7", ...
 *     tbody tr.hours-row
 *       th[scope=row]     -> location name
 *       td (one per day)  -> div.md:block > span[aria-label="<Name> Sun hours: 7:30a - 8:00p"]
 *                            closed days contain svg[data-icon="ban"]
 *
 * @param {Document} [doc] - defaults to the page's global document
 * @returns {Object<string, Object<string, string>>}
 *   { location: { Sunday: "7:30 AM - 8:00 PM" | "Closed", ... } }
 */
function extractDiningHoursFromDocument(doc) {
  doc = doc || document;
  const diningData = {};

  const dayMappings = {
    'sun': 'Sunday', 'mon': 'Monday', 'tue': 'Tuesday',
    'wed': 'Wednesday', 'thu': 'Thursday', 'fri': 'Friday', 'sat': 'Saturday'
  };
  const timePattern = /(\d{1,2}:\d{2})\s*([APap]\.?[Mm]?\.?)\s*-\s*(\d{1,2}:\d{2})\s*([APap]\.?[Mm]?\.?)/gi;

  const tables = doc.querySelectorAll('table.location-hours-table');
  if (tables.length === 0) {
    console.log('No location-hours-table found - website structure may have changed');
    return {};
  }

  tables.forEach((table) => {
    // Map header column index -> day name ("Location" is column 0)
    const dayColumns = {};
    table.querySelectorAll('thead th, thead td').forEach((cell, index) => {
      const cellText = (cell.textContent || '').trim().toLowerCase();
      for (const [abbrev, fullDay] of Object.entries(dayMappings)) {
        if (cellText.startsWith(abbrev)) {
          dayColumns[index] = fullDay;
          break;
        }
      }
    });

    table.querySelectorAll('tbody tr.hours-row').forEach((row) => {
      const nameCell = row.querySelector('th[scope="row"]');
      const location = ((nameCell && nameCell.textContent) || '').trim();
      if (!location) return;
      if (!diningData[location]) diningData[location] = {};

      // Data cells exclude the row header, so header index = cell index + 1
      row.querySelectorAll('td').forEach((cell, cellIndex) => {
        const dayName = dayColumns[cellIndex + 1];
        if (!dayName) return;

        // Each cell renders hours twice (mobile + desktop); read only the desktop copy
        const scope = cell.querySelector('div.md\\:block') || cell;

        if (scope.querySelector('svg[data-icon="ban"], span[aria-label*="losed"]')) {
          diningData[location][dayName] = 'Closed';
          return;
        }

        const ranges = new Set();
        scope.querySelectorAll('span[aria-label]').forEach((span) => {
          const ariaLabel = span.getAttribute('aria-label') || '';
          const sep = ariaLabel.indexOf(': ');
          const timeText = sep > 0 ? ariaLabel.substring(sep + 2) : ariaLabel;
          for (const m of timeText.matchAll(timePattern)) {
            const startAMPM = m[2].toLowerCase().startsWith('a') ? 'AM' : 'PM';
            const endAMPM = m[4].toLowerCase().startsWith('a') ? 'AM' : 'PM';
            ranges.add(`${m[1]} ${startAMPM} - ${m[3]} ${endAMPM}`);
          }
        });

        if (ranges.size > 0) {
          diningData[location][dayName] = Array.from(ranges).join('\n');
        } else {
          const cellText = (scope.textContent || '').trim().toLowerCase();
          diningData[location][dayName] =
            (!cellText || cellText.includes('closed')) ? 'Closed' : 'Not available';
        }
      });
    });
  });

  return diningData;
}


class ScraperManager {
  constructor() {
    this.browser = null;
    this.config = {
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        ...(process.platform === 'linux' ? ['--single-process'] : []),
        '--disable-gpu'
      ],
      timeout: 30000
    };
    this.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  }

  async getBrowser() {
    if (!this.browser) {
      console.log('🔧 Creating new browser instance...');
      this.browser = await puppeteer.launch(this.config);
    }
    return this.browser;
  }

  async scrapeAllFacilities() {
    console.log('🚀 Starting serial facility hours scraping...');
    
    const results = {
      library: null,
      recreation: null,
      dining: null,
      ram_tram: null,
      tutoring: null,
      total_records: 0,
      started_at: new Date().toISOString()
    };

    try {
      const browser = await this.getBrowser();
      
      // Run all scrapers in serial with retry logic to avoid database transaction conflicts
      console.log('📚 Scraping library...');
      try {
        results.library = await retryWithBackoff(
          () => this.scrapeLibrary(browser),
          'Library scraping'
        );
      } catch (error) {
        results.library = { error: error.message, success: false };
      }

      console.log('🏃 Scraping recreation center...');
      try {
        results.recreation = await retryWithBackoff(
          () => this.scrapeRecreation(browser),
          'Recreation scraping'
        );
      } catch (error) {
        results.recreation = { error: error.message, success: false };
      }

      console.log('🍽️ Scraping dining facilities...');
      try {
        results.dining = await retryWithBackoff(
          () => this.scrapeDining(browser),
          'Dining scraping'
        );
      } catch (error) {
        results.dining = { error: error.message, success: false };
      }

      console.log('🚌 Scraping Ram Tram schedule...');
      try {
        results.ram_tram = await retryWithBackoff(
          () => this.scrapeRamTram(browser),
          'Ram Tram scraping'
        );
      } catch (error) {
        results.ram_tram = { error: error.message, success: false };
      }

      console.log('📖 Scraping tutoring schedule...');
      try {
        results.tutoring = await retryWithBackoff(
          () => academicSupport.scrapeTutoring(),
          'Tutoring scraping'
        );
      } catch (error) {
        results.tutoring = { error: error.message, success: false };
      }

      // Calculate totals
      results.total_records = 
        (results.library?.count || 0) + 
        (results.recreation?.count || 0) + 
        (results.dining?.count || 0) +
        (results.ram_tram?.count || 0) +
        (results.tutoring?.sessions_count || 0);

      results.completed_at = new Date().toISOString();
      
      console.log(`✅ Parallel scraping completed! Total records: ${results.total_records}`);
      return results;

    } catch (error) {
      console.error('❌ Scraping failed:', error);
      results.error = error.message;
      results.failed_at = new Date().toISOString();
      throw error;
    }
  }

  async scrapeSpecificFacility(facilityType) {
    const validTypes = ['library', 'recreation', 'dining', 'ram_tram', 'tutoring'];
    if (!validTypes.includes(facilityType)) {
      throw new Error(`Invalid facility type: ${facilityType}. Valid types are: ${validTypes.join(', ')}`);
    }

    console.log(`🎯 Scraping specific facility: ${facilityType}`);
    const browser = await this.getBrowser();
    
    switch (facilityType) {
      case 'library':
        return await this.scrapeLibrary(browser);
      case 'recreation':
        return await this.scrapeRecreation(browser);
      case 'dining':
        return await this.scrapeDining(browser);
      case 'ram_tram':
        return await this.scrapeRamTram(browser);
      case 'tutoring':
        return await academicSupport.scrapeTutoring();
      default:
        throw new Error(`Unsupported facility type: ${facilityType}`);
    }
  }

  async scrapeLibrary(browser) {
    console.log('🔍 Scraping library hours...');
    
    let page;
    try {
      db.logScrapeActivity('library', 'started', 'Beginning library hours scrape');
      
      page = await browser.newPage();
      await page.setUserAgent(this.userAgent);
      
      // Navigate to the library hours page
      await page.goto('https://www.angelo.edu/library/hours.php', { 
        waitUntil: 'networkidle2',
        timeout: this.config.timeout
      });
      
      // Wait for content with fallback selectors
      await this.waitForContent(page, [
        '.hours-of-operation-section',
        '.hours-container', 
        '.location-hours',
        'table'
      ]);
      
      // Wait for JavaScript to populate content
      await delay(8000);
      
      const hoursData = await this.extractLibraryHours(page);
      
      if (!hoursData || Object.keys(hoursData).length === 0) {
        throw new Error('No library hours data found on the page');
      }

      const libraryHours = this.formatLibraryHours(hoursData);
      
      await db.updateFacilityHours('library', libraryHours);
      db.logScrapeActivity('library', 'success', `Updated ${libraryHours.length} library hour records`);
      
      console.log('✅ Library hours scraped successfully');
      return { success: true, count: libraryHours.length };

    } catch (error) {
      console.error('❌ Library scraping failed:', error);
      db.logScrapeActivity('library', 'error', error.message);
      throw error;
    } finally {
      if (page) await page.close();
    }
  }

  async scrapeRecreation(browser) {
    console.log('🔍 Scraping recreation center hours...');
    
    let page;
    try {
      db.logScrapeActivity('recreation', 'started', 'Beginning recreation hours scrape');
      
      page = await browser.newPage();
      await page.setUserAgent(this.userAgent);
      
      await page.goto('https://www.angelo.edu/life-on-campus/play/university-recreation/urec-hours-of-operation.php', { 
        waitUntil: 'networkidle2',
        timeout: this.config.timeout
      });
      
      await page.waitForSelector('#hours', { timeout: 10000 });
      await delay(8000);
      
      const hoursData = await this.extractRecreationHours(page);
      
      if (!hoursData || Object.keys(hoursData).length === 0) {
        throw new Error('No recreation hours data found on the page');
      }

      const recHours = this.formatRecreationHours(hoursData);
      
      await db.updateFacilityHours('recreation', recHours);
      db.logScrapeActivity('recreation', 'success', `Updated ${recHours.length} recreation hour records`);
      
      console.log('✅ Recreation hours scraped successfully');
      return { success: true, count: recHours.length };

    } catch (error) {
      console.error('❌ Recreation scraping failed:', error);
      db.logScrapeActivity('recreation', 'error', error.message);
      throw error;
    } finally {
      if (page) await page.close();
    }
  }

  async scrapeDining(browser) {
    console.log('🔍 Scraping dining hours...');
    
    let page;
    try {
      db.logScrapeActivity('dining', 'started', 'Beginning dining hours scrape');
      
      page = await browser.newPage();
      await page.setUserAgent(this.userAgent);
      
      await page.goto(ScraperManager.DINING_URL, {
        waitUntil: 'networkidle0',
        timeout: 45000
      });
      
      try {
        // Wait for the hours tables to render (avoid hashed data-v-* attributes; they change on every site build)
        await page.waitForSelector(ScraperManager.DINING_READY_SELECTOR, { timeout: 30000 });
      } catch (e) {
        throw new Error('Dining hours content not found - new website structure may have changed');
      }
      
      await delay(3000);
      
      // Sunday-specific navigation: If today is Sunday, click next week arrow
      // This ensures we get the week that contains today's Sunday data
      // DISABLED: Commenting out for now to use default week display
      // await this.handleSundayWeekNavigation(page);
      
      const hoursData = await this.extractDiningHours(page);
      
      if (!hoursData || Object.keys(hoursData).length === 0) {
        throw new Error('No dining hours data found on the page');
      }

      const diningHours = this.formatDiningHours(hoursData);
      
      await db.updateFacilityHours('dining', diningHours);
      db.logScrapeActivity('dining', 'success', `Updated ${diningHours.length} dining hour records`);
      
      console.log('✅ Dining hours scraped successfully');
      return { success: true, count: diningHours.length };

    } catch (error) {
      console.error('❌ Dining scraping failed:', error);
      db.logScrapeActivity('dining', 'error', error.message);
      throw error;
    } finally {
      if (page) await page.close();
    }
  }

  async scrapeRamTram(browser) {
    console.log('🔍 Scraping Ram Tram schedule.');

    let page;
    try {
      db.logScrapeActivity('ram_tram', 'started', 'Beginning Ram Tram scrape');

      page = await browser.newPage();
      await page.setUserAgent(this.userAgent);

      await page.goto('https://www.angelo.edu/life-on-campus/live/parking-and-transportation/ram-tram.php', {
        waitUntil: 'networkidle2',
        timeout: this.config.timeout
      });

      await delay(3000);

      const ramTramData = await this.extractRamTramHours(page);
      
      if (!ramTramData || Object.keys(ramTramData).length === 0) {
        throw new Error('No Ram Tram hours data found on the page');
      }

      const tramHours = this.formatRamTramHours(ramTramData);
      
      await db.updateFacilityHours('ram_tram', tramHours);
      db.logScrapeActivity('ram_tram', 'success', `Updated ${tramHours.length} ram tram hour records`);
      console.log('✅ Ram Tram hours scraped successfully');
      return { success: true, count: tramHours.length };

    } catch (error) {
      console.error('❌ Ram tram scraping failed:', error);
      db.logScrapeActivity('ram_tram', 'error', error.message);
      throw error;
    } finally {
      if (page) await page.close();
    }
  }


  // Helper method to wait for content with multiple fallback selectors
  async waitForContent(page, selectors) {
    for (const selector of selectors) {
      try {
        await page.waitForSelector(selector, { timeout: 5000 });
        return;
      } catch (e) {
        continue;
      }
    }
    // Proceed anyway if no specific selectors found
  }

  // Extract methods (keeping the existing logic but modularized)
  async extractLibraryHours(page) {
    return await page.evaluate(() => {
      const hoursDiv = document.querySelector('#hours');
      if (!hoursDiv) return null;
      
      const tables = hoursDiv.querySelectorAll('table');
      if (tables.length > 0) {
        let libraryData = {};
        
        tables.forEach((table) => {
          const rows = table.querySelectorAll('tr');
          let headerDays = [];
          
          if (rows.length > 0) {
            const headerRow = rows[0];
            const headerCells = headerRow.querySelectorAll('td, th');
            
            for (let i = 1; i < headerCells.length; i++) {
              const headerText = headerCells[i].innerText.trim();
              let dayName = '';
              
              if (headerText.toLowerCase().includes('sun')) dayName = 'Sunday';
              else if (headerText.toLowerCase().includes('mon')) dayName = 'Monday';
              else if (headerText.toLowerCase().includes('tue')) dayName = 'Tuesday';
              else if (headerText.toLowerCase().includes('wed')) dayName = 'Wednesday';
              else if (headerText.toLowerCase().includes('thu')) dayName = 'Thursday';
              else if (headerText.toLowerCase().includes('fri')) dayName = 'Friday';
              else if (headerText.toLowerCase().includes('sat')) dayName = 'Saturday';
              
              headerDays.push(dayName || `Day ${i}`);
            }
          }
          
          for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
            const row = rows[rowIndex];
            const cells = row.querySelectorAll('td, th');
            
            if (cells.length > 1) {
              const sectionName = cells[0].innerText.trim();
              
              if (!sectionName || sectionName.toLowerCase().includes('hours of operation')) {
                continue;
              }
              
              let cleanSectionName = sectionName;
              if (sectionName.toLowerCase().includes('library') && !sectionName.toLowerCase().includes('collection')) {
                cleanSectionName = 'Main Library';
              } else if (sectionName.toLowerCase().includes('it desk')) {
                cleanSectionName = 'IT Desk';
              } else if (sectionName.toLowerCase().includes('west texas collection')) {
                cleanSectionName = 'West Texas Collection';
              } else if (sectionName.toLowerCase().includes('reference')) {
                cleanSectionName = 'Reference Desk';
              } else if (sectionName.toLowerCase().includes('circulation')) {
                cleanSectionName = 'Circulation Desk';
              } else if (sectionName.toLowerCase().includes('special collections')) {
                cleanSectionName = 'Special Collections';
              }
              
              if (!libraryData[cleanSectionName]) {
                libraryData[cleanSectionName] = {};
              }
              
              for (let cellIndex = 1; cellIndex < cells.length && cellIndex <= headerDays.length; cellIndex++) {
                const hoursText = cells[cellIndex].innerText.trim();
                const dayName = headerDays[cellIndex - 1];
                
                if (dayName && hoursText) {
                  let cleanHours = hoursText;
                  
                  if (hoursText.toLowerCase().includes('closed') || 
                      hoursText.toLowerCase().includes('not open') ||
                      hoursText.trim() === '' ||
                      hoursText.trim() === '-' ||
                      hoursText.trim() === 'N/A') {
                    cleanHours = 'Closed';
                  } else if (hoursText.includes('a.m.') || hoursText.includes('p.m.') || 
                           hoursText.includes('AM') || hoursText.includes('PM') ||
                           hoursText.includes('am') || hoursText.includes('pm')) {
                    cleanHours = hoursText;
                  } else if (hoursText.match(/\d+/)) {
                    cleanHours = hoursText;
                  } else if (hoursText.length > 2) {
                    cleanHours = hoursText;
                  } else {
                    cleanHours = 'Hours not available';
                  }
                  
                  libraryData[cleanSectionName][dayName] = cleanHours;
                }
              }
            }
          }
        });
        
        return libraryData;
      }
      
      return null;
    });
  }

  async extractRecreationHours(page) {
    return await page.evaluate(() => {
      const hoursDiv = document.querySelector('#hours');
      if (!hoursDiv) return null;
      
      const tables = hoursDiv.querySelectorAll('table');
      if (tables.length > 0) {
        let gymData = {};
        
        tables.forEach(table => {
          const rows = table.querySelectorAll('tr');
          let headerDays = [];
          
          if (rows.length > 0) {
            const headerRow = rows[0];
            const headerCells = headerRow.querySelectorAll('td, th');
            
            for (let i = 1; i < headerCells.length; i++) {
              const headerText = headerCells[i].innerText.trim();
              let dayName = '';
              
              if (headerText.toLowerCase().includes('sun')) dayName = 'Sunday';
              else if (headerText.toLowerCase().includes('mon')) dayName = 'Monday';
              else if (headerText.toLowerCase().includes('tue')) dayName = 'Tuesday';
              else if (headerText.toLowerCase().includes('wed')) dayName = 'Wednesday';
              else if (headerText.toLowerCase().includes('thu')) dayName = 'Thursday';
              else if (headerText.toLowerCase().includes('fri')) dayName = 'Friday';
              else if (headerText.toLowerCase().includes('sat')) dayName = 'Saturday';
              
              headerDays.push(dayName || `Day ${i}`);
            }
          }
          
          for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
            const row = rows[rowIndex];
            const cells = row.querySelectorAll('td, th');
            
            if (cells.length > 1) {
              const facilityName = cells[0].innerText.trim();
              
              if (!facilityName || facilityName.toLowerCase().includes('hours of operation')) {
                continue;
              }
              
              let cleanFacilityName = facilityName;
              if (facilityName.toLowerCase().includes('chp') || facilityName.toLowerCase().includes('fitness')) {
                cleanFacilityName = 'CHP (Fitness Center)';
              } else if (facilityName.toLowerCase().includes('swimming') || facilityName.toLowerCase().includes('pool')) {
                cleanFacilityName = 'Swimming Pool';
              } else if (facilityName.toLowerCase().includes('climbing') || facilityName.toLowerCase().includes('rock') || facilityName.toLowerCase().includes('wall')) {
                cleanFacilityName = 'Rock Wall';
              } else if (facilityName.toLowerCase().includes('lake')) {
                cleanFacilityName = 'Lake House';
              } else if (facilityName.toLowerCase().includes('intramural')) {
                cleanFacilityName = 'Intramural Complex';
              }
              
              if (!gymData[cleanFacilityName]) {
                gymData[cleanFacilityName] = {};
              }
              
              for (let cellIndex = 1; cellIndex < cells.length && cellIndex - 1 < headerDays.length; cellIndex++) {
                const dayName = headerDays[cellIndex - 1];
                const hoursText = cells[cellIndex].innerText.trim();
                
                if (dayName && hoursText) {
                  let cleanHours = hoursText
                    .replace(/\n/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                  
                  if (cleanHours.toLowerCase().includes('closed') || 
                      cleanHours.toLowerCase().includes('not available') || 
                      cleanHours === '' || 
                      cleanHours === '-') {
                    cleanHours = 'Closed';
                  }
                  
                  gymData[cleanFacilityName][dayName] = cleanHours;
                }
              }
            }
          }
        });
        
        return gymData;
      }
      return null;
    });
  }

  async extractDiningHours(page) {
    return await page.evaluate(extractDiningHoursFromDocument);
  }

  async extractRamTramHours(page) {
    return await page.evaluate(() => {
      // Look for the schedule table
      const tables = document.querySelectorAll('table');
      let scheduleTable = null;
      
      // Find the table that contains Fall information
      for (const table of tables) {
        const tableText = table.innerText.toLowerCase();
        if (tableText.includes('fall')) {
          scheduleTable = table;
          break;
        }
      }
      
      if (!scheduleTable) {
        console.log('No schedule table found');
        return null;
      }
      
      const rows = scheduleTable.querySelectorAll('tr');
      let ramTramData = {};
      let headerRow = null;
      let fallRow = null;
      
      // Find the header row and the Fall row
      for (const row of rows) {
        const rowText = row.innerText;
        
        // Find header row (contains day names)
        const dayPatterns = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
        const hasDayName = dayPatterns.some(day => rowText.toLowerCase().includes(day));
        if (hasDayName) {
          headerRow = row;
        }
        
        // Find Fall row
        if (rowText.includes('Fall')) {
          fallRow = row;
        }
      }
      
      if (!headerRow || !fallRow) {
        console.log('Header row or Fall row not found');
        return null;
      }
      
      // Get header cells to determine which days are available
      const headerCells = headerRow.querySelectorAll('td, th');
      const fallCells = fallRow.querySelectorAll('td, th');
      
      // Initialize all days as closed
      const allDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
      allDays.forEach(day => {
        ramTramData[day] = 'Closed';
      });
      
      // Check each header cell to see which days are available
      for (let i = 0; i < headerCells.length; i++) {
        const headerText = headerCells[i].innerText.toLowerCase();
        const fallText = fallCells[i] ? fallCells[i].innerText.trim() : '';
        
        // Determine which day this column represents - check for any day of the week
        let dayName = null;
        const dayMappings = {
          'monday': 'Monday',
          'tuesday': 'Tuesday', 
          'wednesday': 'Wednesday',
          'thursday': 'Thursday',
          'friday': 'Friday',
          'saturday': 'Saturday',
          'sunday': 'Sunday'
        };
        
        // Check if this header contains any day name
        for (const [dayKey, dayValue] of Object.entries(dayMappings)) {
          if (headerText.includes(dayKey)) {
            dayName = dayValue;
            break;
          }
        }
        
      // If found a day and there's content in the Fall row, set the hours
        if (dayName && fallText && fallText !== '') {
          // Extract route information
          let routeInfo = '';
          if (fallText.toLowerCase().includes('gold route')) {
            routeInfo = 'Gold Route';
          } else if (fallText.toLowerCase().includes('blue route')) {
            routeInfo = 'Blue Route';
          }
          
          // Clean up the text (remove route names, keep just the time)
          let cleanText = fallText;
          cleanText = cleanText.replace(/gold route|blue route/gi, '').trim();
          
          // If the text still has content after cleaning, use it
          if (cleanText && cleanText !== '') {
            // Store both time and route info
            ramTramData[dayName] = {
              time: cleanText,
              route: routeInfo
            };
          }
        }
      }
      
      return ramTramData;
    });
  }

  // Format methods for each facility type
  formatLibraryHours(hoursData) {
    const libraryHours = [];
    for (const [sectionName, days] of Object.entries(hoursData)) {
      for (const [dayName, hoursText] of Object.entries(days)) {
        const isClosed = hoursText === 'Closed' || hoursText.toLowerCase().includes('closed');
        
        libraryHours.push({
          section_name: sectionName,
          day_of_week: dayName,
          open_time: isClosed ? null : hoursText,
          close_time: null,
          is_closed: isClosed
        });
      }
    }
    return libraryHours;
  }

  formatRecreationHours(hoursData) {
    const recHours = [];
    for (const [facilityName, days] of Object.entries(hoursData)) {
      for (const [dayName, hoursText] of Object.entries(days)) {
        const isClosed = hoursText === 'Closed' || hoursText.toLowerCase().includes('closed');
        
        recHours.push({
          section_name: facilityName,
          day_of_week: dayName,
          open_time: isClosed ? null : hoursText,
          close_time: null,
          is_closed: isClosed
        });
      }
    }
    return recHours;
  }

  formatDiningHours(hoursData) {
    const diningHours = [];
    const seenEntries = new Set(); // Track unique entries to avoid duplicates
    
    for (const [locationName, days] of Object.entries(hoursData)) {
      for (const [dayName, hoursText] of Object.entries(days)) {
        // Create unique key to prevent duplicates
        const entryKey = `${locationName}|${dayName}|${hoursText}`;
        if (seenEntries.has(entryKey)) {
          continue; // Skip duplicate entries
        }
        seenEntries.add(entryKey);
        
        const isClosed = hoursText === 'Closed' || hoursText.toLowerCase().includes('closed') || hoursText === 'Not available';

        if (isClosed) {
          diningHours.push({
            section_name: locationName,
            day_of_week: dayName,
            open_time: null,
            close_time: null,
            is_closed: true
          });
        } else {
          // Extract all time ranges for this day
          const timeRangeRegex = /(\d{1,2}:\d{2}\s*(?:[APap]\.?[Mm]?\.?))\s*-\s*(\d{1,2}:\d{2}\s*(?:[APap]\.?[Mm]?\.?))/gi;
          const timeMatches = Array.from(hoursText.matchAll(timeRangeRegex));
          
          if (timeMatches.length > 0) {
            timeMatches.forEach(match => {
              const openTime = match[1].trim();
              const closeTime = match[2].trim();
              
              // Validate the time range before adding it
              if (isValidTimeRange(openTime, closeTime)) {
                diningHours.push({
                  section_name: locationName,
                  day_of_week: dayName,
                  open_time: openTime,
                  close_time: closeTime,
                  is_closed: false
                });
              }
            });
          } else {
            diningHours.push({
              section_name: locationName,
              day_of_week: dayName,
              open_time: hoursText,
              close_time: null,
              is_closed: false
            });
          }
        }
      }
    }
    return diningHours;
  }

  formatRamTramHours(hoursData) {
    const ramTramHours = [];
    for (const [dayName, dayData] of Object.entries(hoursData)) {
      const isClosed = dayData === 'Closed' || (typeof dayData === 'string' && dayData.toLowerCase().includes('closed'));
      
      if (isClosed) {
        ramTramHours.push({
          section_name: 'Ram Tram',
          day_of_week: dayName,
          open_time: null,
          close_time: null,
          is_closed: true,
          route: null
        });
      } else {
        // Handle new data structure with route info
        let hoursText, routeInfo;
        
        if (typeof dayData === 'object' && dayData.time) {
          hoursText = dayData.time;
          routeInfo = dayData.route;
        } else {
          // Fallback for old string format
          hoursText = dayData;
          routeInfo = null;
        }
        
        // Extract time range for Ram Tram
        const timeRangeRegex = /(\d{1,2}:\d{2}\s*(?:[APap]\.?[Mm]?\.?))\s*-\s*(\d{1,2}:\d{2}\s*(?:[APap]\.?[Mm]?\.?))/gi;
        const timeMatch = timeRangeRegex.exec(hoursText);
        
        if (timeMatch) {
          const openTime = timeMatch[1].trim();
          const closeTime = timeMatch[2].trim();
          
          ramTramHours.push({
            section_name: 'Ram Tram',
            day_of_week: dayName,
            open_time: openTime,
            close_time: closeTime,
            is_closed: false,
            route: routeInfo
          });
        } else {
          // If no time range found, store the raw text
          ramTramHours.push({
            section_name: 'Ram Tram',
            day_of_week: dayName,
            open_time: hoursText,
            close_time: null,
            is_closed: false,
            route: routeInfo
          });
        }
      }
    }
    return ramTramHours;
  }

  // scrapeTutoring, extractTutoringHours, scrapeMathLab, scrapeWritingCenter,
  // and formatTutoringHours have been moved to src/scrapers/academicSupport.js

  async handleSundayWeekNavigation(page) {
    const today = new Date();
    const isSunday = today.getDay() === 0; // 0 = Sunday
    
    if (!isSunday) {
      console.log('📅 Not Sunday, using default week display');
      return;
    }
    
    console.log('📅 Today is Sunday - navigating to current week that contains today');
    
    try {
      // Use the exact selector from the screenshot: button.btn-next
      const clicked = await page.evaluate(() => {
        const nextButton = document.querySelector('button.btn-next');
        
        if (nextButton && nextButton.offsetParent !== null && !nextButton.disabled) {
          console.log('Found and clicking button.btn-next');
          nextButton.click();
          return true;
        }
        
        console.log('button.btn-next not found or not clickable');
        return false;
      });
      
      if (clicked) {
        console.log('✅ Successfully clicked next week arrow (button.btn-next)');
        await delay(3000); // Wait for page to update
      } else {
        console.log('⚠️ Could not find or click button.btn-next - continuing with default week');
      }
      
    } catch (error) {
      console.log('⚠️ Error during Sunday navigation:', error.message);
      // Continue with default week if navigation fails
    }
  }

  async scrapeEvents() {
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      await page.setUserAgent(this.userAgent);

      // Set up interceptor for the LiveWhale API response fired when clicking "Next"
      let resolveWeek2;
      const week2Promise = new Promise(resolve => { resolveWeek2 = resolve; });
      page.on('response', async res => {
        if (res.url().includes('/live/calendar/view/week/date/')) {
          try {
            const json = await res.json();
            resolveWeek2(json.events || {});
          } catch {
            resolveWeek2({});
          }
        }
      });

      await page.goto('https://www.angelo.edu/events/calendar/', {
        waitUntil: 'domcontentloaded', timeout: 20000,
      });

      let week1Data = {};
      try {
        week1Data = await page.evaluate(() =>
          window.livewhale?.calendar?.preload_data?.events || {}
        );
      } catch (err) {
        console.warn('Failed to read current-week events:', err.message);
      }

      // Click "Next" to trigger the API call for next week
      try {
        const clicked = await page.evaluate(() => {
          const spans = document.querySelectorAll('.lw_sr_only');
          for (const span of spans) {
            if (span.textContent.trim() === 'Next') {
              span.closest('a').click();
              return true;
            }
          }
          return false;
        });
        if (!clicked) {
          console.warn('Next week link not found on calendar page');
          resolveWeek2({});
        }
      } catch (err) {
        console.warn('Failed to click next-week link:', err.message);
        resolveWeek2({});
      }

      // Wait up to 10 seconds for next-week API response
      const week2Data = await Promise.race([
        week2Promise,
        new Promise(resolve => setTimeout(() => resolve({}), 10000)),
      ]);

      return { ...week1Data, ...week2Data };
    } finally {
      await page.close();
    }
  }

  async close() {
    if (this.browser) {
      console.log('🔄 Closing browser instance...');
      await this.browser.close();
      this.browser = null;
    }
  }
}

ScraperManager.DINING_URL = 'https://new.dineoncampus.com/Angelo/hours-of-operation';
ScraperManager.DINING_READY_SELECTOR = 'table.location-hours-table tr.hours-row';
ScraperManager.extractDiningHoursFromDocument = extractDiningHoursFromDocument;
ScraperManager.isValidTimeRange = isValidTimeRange;

module.exports = ScraperManager;