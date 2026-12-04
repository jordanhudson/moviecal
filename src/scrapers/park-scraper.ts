import puppeteer, { type Browser } from 'puppeteer';
import { Movie, Screening } from '../models.js';
import { cleanMovieTitle } from '../utils/title-cleaner.js';
import { parseMonthName, parse12HourTime, pacificWallClockToInstant } from '../utils/time.js';
import { extractCreditsYear } from './film-years.js';

// Park-specific internal models (not exported)
interface ParkScreening {
  title: string;
  datetime: string; // e.g., "Wed, Mar 18, 6:30 pm" or "6:20pm - Thursday, Jan 8, 2026"
  url: string;
  description: string; // full text behind "show more", incl. the credits line
}

const PARK_URL = 'https://tickets.theparktheatre.ca/';
const MAX_ATTEMPTS = 3;
const NAV_TIMEOUT_MS = 45_000;
const SELECTOR_TIMEOUT_MS = 20_000;
// Images, fonts, media and stylesheets aren't needed to read the listing and
// are what usually stalls the load.
const BLOCKED_RESOURCES = new Set(['image', 'font', 'media', 'stylesheet']);

export async function scrapePark(): Promise<Screening[]> {
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await scrapeParkPage(browser);
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`Park: attempt ${attempt}/${MAX_ATTEMPTS} failed: ${message}`);
        if (attempt < MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
        }
      }
    }
    throw lastError;
  } finally {
    await browser.close();
  }
}

async function scrapeParkPage(browser: Browser): Promise<Screening[]> {
  // A fresh page per attempt, so a hung load from a previous try can't linger.
  const page = await browser.newPage();
  try {
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (BLOCKED_RESOURCES.has(request.resourceType())) {
        void request.abort();
      } else {
        void request.continue();
      }
    });

    // The listing is server-rendered, so it's in the DOM as soon as the HTML is
    // parsed. Waiting for network idle (the old approach) only added time and
    // timed out when a tracker or asset hung.
    await page.goto(PARK_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.waitForSelector('div.single-event', { timeout: SELECTOR_TIMEOUT_MS });

    // Extract all screenings from the page
    const parkScreenings = await page.evaluate(() => {
      const results: ParkScreening[] = [];

      // Find all event/movie listings
      const eventElements = document.querySelectorAll('div.single-event');

      eventElements.forEach((element) => {
        // Find title - it's in a p tag with class "event-headline"
        const titleElement = element.querySelector('p.event-headline');
        const title = titleElement ? titleElement.textContent?.trim() : '';

        // Find datetime - it's in a p tag with class "event-date"
        const dateElement = element.querySelector('p.event-date');
        const datetime = dateElement ? dateElement.textContent?.trim() : '';

        // The description (clamped behind "show more", but all in the DOM)
        // ends with a credits line: "TONY (Matt Johnson, 2026 / 106 mins / 14A)"
        const descriptionElement = element.querySelector('div.event-description');
        const description = descriptionElement?.textContent ?? '';

        // Find booking URL - it's in a div with class "event-buttons-wrapper" containing an <a> tag
        const buttonWrapper = element.querySelector('div.event-buttons-wrapper');
        const buttonLink = buttonWrapper ? buttonWrapper.querySelector('a') : null;
        let url = '';

        if (buttonLink) {
          const href = buttonLink.getAttribute('href') || '';
          // Build full URL if it's relative
          if (href.startsWith('/')) {
            url = 'https://tickets.theparktheatre.ca' + href;
          } else if (href.startsWith('http')) {
            url = href;
          } else {
            url = 'https://tickets.theparktheatre.ca/' + href;
          }
        }

        if (title && url && datetime) {
          results.push({
            title: title,
            datetime: datetime,
            url: url,
            description,
          });
        }
      });

      return results;
    });

    // Convert to global Screening models
    const screenings: Screening[] = [];

    for (const parkScreening of parkScreenings) {
      if (isNonScreeningListing(parkScreening.title)) continue;

      const datetime = parseDateTime(parkScreening.datetime);
      if (!datetime) {
        console.warn(
          `Park: skipping "${parkScreening.title}" — unparseable date "${parkScreening.datetime}"`,
        );
        continue;
      }

      const { title, note } = cleanMovieTitle(parkScreening.title);

      const movie: Movie = {
        id: null,
        title,
        year: extractCreditsYear(parkScreening.description),
        director: null,
        runtime: null,
      };

      const screening: Screening = {
        id: null,
        datetime,
        theatreName: 'The Park',
        bookingUrl: parkScreening.url,
        note,
        movie: movie,
      };

      screenings.push(screening);
    }

    return screenings;
  } finally {
    await page.close().catch(() => {});
  }
}

// The Park lists gift certificates alongside films as ordinary events, with
// "Support Independent Theatres!" where the showtime should be. Titles are
// "<year> Gift Certificate: <product>", so match any year plus the exact
// product names — a film can never be dropped by accident.
const GIFT_CERTIFICATE_PRODUCTS = new Set([
  'Single Movie Pass',
  'Single Movie Pass & Concession',
  'Two Movie Passes & Concession',
  'Single 70 mm Movie Pass',
  'Two 70 mm Movie Passes',
]);

export function isNonScreeningListing(title: string): boolean {
  const match = title.trim().match(/^\d{4} Gift Certificate: (.+)$/);
  return match !== null && GIFT_CERTIFICATE_PRODUCTS.has(match[1]);
}

// Parse a Park Theatre datetime string into a Date, or null if it isn't one.
export function parseDateTime(datetimeStr: string): Date | null {
  // Old format: "6:20pm - Thursday, Jan 8, 2026"
  const oldMatch = datetimeStr.match(
    /(\d{1,2}:\d{2}\s*(?:am|pm)?)\s*-\s*\w+,?\s*([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})/i,
  );

  // New format: "Wed, Mar 18, 6:30 pm"
  const newMatch = datetimeStr.match(
    /\w+,\s*([A-Za-z]+)\s+(\d{1,2}),\s*(\d{1,2}:\d{2}\s*(?:am|pm))/i,
  );

  if (oldMatch) {
    const timeStr = oldMatch[1];
    const monthName = oldMatch[2];
    const day = parseInt(oldMatch[3], 10);
    const year = parseInt(oldMatch[4], 10);

    const time = parse12HourTime(timeStr);
    const monthIndex = parseMonthName(monthName);
    if (monthIndex === -1) return null;

    return pacificWallClockToInstant(
      year,
      monthIndex + 1,
      day,
      time ? time.hour : 19,
      time ? time.minute : 0,
    );
  }

  if (newMatch) {
    const monthName = newMatch[1];
    const day = parseInt(newMatch[2], 10);
    const timeStr = newMatch[3];

    const time = parse12HourTime(timeStr);
    const monthIndex = parseMonthName(monthName);
    if (monthIndex === -1) {
      console.warn(`Could not parse month: ${monthName}`);
      return null;
    }

    // No year in new format — infer from current date
    const now = new Date();
    let year = now.getFullYear();
    const candidate = new Date(year, monthIndex, day);
    // If the date is more than 2 months in the past, assume next year
    if (candidate.getTime() < now.getTime() - 60 * 24 * 60 * 60 * 1000) {
      year++;
    }

    return pacificWallClockToInstant(
      year,
      monthIndex + 1,
      day,
      time ? time.hour : 19,
      time ? time.minute : 0,
    );
  }

  return null;
}
