import { Movie, Screening } from '../models.js';
import { cleanMovieTitle } from '../utils/title-cleaner.js';

// Cineplex API configuration
const API_BASE = 'https://apis.cineplex.com/prod/cpx/theatrical/api/v1';
const API_KEY = '477f072109904a55927ba2c3bf9f77e3';

// Theatre configuration
const THEATRES = [
  { id: 1147, name: 'Intl Village' },
  { id: 1149, name: 'Fifth Ave' },
  { id: 1422, name: 'Scotiabank' },
  { id: 1405, name: 'Langley' },
];

// Cineplex API response types
interface CineplexSession {
  showStartDateTime: string; // Local Pacific time, e.g. "2026-02-15T12:30:00"
  showStartDateTimeUtc: string;
  ticketingUrl: string;
  deeplinkUrl: string;
  auditorium: string; // e.g. "Aud #1"
  seatsRemaining: number;
  isSoldOut: boolean;
}

interface CineplexExperience {
  experienceTypes: string[]; // e.g. ["Regular"], ["IMAX"], ["VIP"]
  sessions: CineplexSession[];
}

interface CineplexMovie {
  id: number;
  name: string;
  filmUrl: string;
  runtimeInMinutes: number;
  localRating: string;
  experiences: CineplexExperience[];
}

interface CineplexDate {
  startDate: string;
  movies: CineplexMovie[];
}

export interface CineplexTheatreResponse {
  theatre: string;
  theatreId: number;
  dates: CineplexDate[];
}

// Omitting `date` makes the API return every scheduled date for the theatre
// (months out, including far-future event presales) in one response, so one
// request per theatre covers as far ahead as Cineplex lists screenings.
async function fetchShowtimes(theatreId: number): Promise<CineplexTheatreResponse[]> {
  const url = `${API_BASE}/showtimes?language=en&locationId=${theatreId}`;

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'ocp-apim-subscription-key': API_KEY,
    },
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    throw new Error(`Cineplex API request failed: ${response.status} ${response.statusText}`);
  }

  // Handle empty responses (no showtimes listed)
  const text = await response.text();
  if (!text || text.trim() === '') {
    return [];
  }

  return JSON.parse(text);
}

// Pure parse step, separated from fetching so it can be tested against
// fixtures. `venueName` is the short venue prefix (e.g. "Fifth Ave") that gets
// combined with the session's auditorium into the theatre name.
export function parseCineplexResponses(
  theatreResponses: CineplexTheatreResponse[],
  venueName: string,
): Screening[] {
  const screenings: Screening[] = [];

  for (const theatreResponse of theatreResponses) {
    for (const dateData of theatreResponse.dates) {
      for (const movie of dateData.movies) {
        for (const experience of movie.experiences) {
          for (const session of experience.sessions) {
            // Build theatre name with auditorium
            const theatreName = `${venueName} ${session.auditorium}`;

            // The API gives the UTC instant directly — use it as-is.
            const datetime = new Date(session.showStartDateTimeUtc);

            const { title, note } = cleanMovieTitle(movie.name);

            const movieModel: Movie = {
              id: null,
              title,
              year: null,
              director: null,
              runtime: movie.runtimeInMinutes,
            };

            screenings.push({
              id: null,
              datetime,
              theatreName,
              bookingUrl: session.deeplinkUrl,
              note,
              movie: movieModel,
            });
          }
        }
      }
    }
  }

  return screenings;
}

// Deduplicate: defensive against the API repeating a session (it has returned
// the same showtime under adjacent dates before).
export function dedupeScreenings(screenings: Screening[]): Screening[] {
  const seen = new Set<string>();
  return screenings.filter((s) => {
    const key = `${s.theatreName}\t${s.movie.title}\t${s.datetime.getTime()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function scrapeCineplex(): Promise<Screening[]> {
  const screenings: Screening[] = [];

  for (const theatre of THEATRES) {
    try {
      const theatreResponses = await fetchShowtimes(theatre.id);
      screenings.push(...parseCineplexResponses(theatreResponses, theatre.name));
    } catch (error) {
      console.warn(`Failed to fetch showtimes for ${theatre.name}:`, error);
      // Continue with other theatres
    }
  }

  return dedupeScreenings(screenings);
}
