// When a source with a daily refresh time is due: at that time every day, and every so many
// minutes from there until the next day's. Times are Unix seconds; `at` is "HH:MM" in zone `tz`.

const HOUR = 3600;
export const DAILY_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return !!tz;
  } catch {
    return false;
  }
}

const formats = new Map();
/** A moment's date and time in a zone, as if it were UTC (its distance from ts is the zone's offset). */
function wallClock(ts, tz) {
  if (!formats.has(tz)) {
    formats.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));
  }
  const p = Object.fromEntries(formats.get(tz).formatToParts(ts * 1000).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
}

/** The daily time on the local date of ts, `days` later. */
function dailyOn(ts, days, { at, tz }) {
  const [h, m] = at.split(':').map(Number);
  const d = new Date(wallClock(ts, tz) * 1000);
  const wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, h, m) / 1000;
  const guess = wall - (wallClock(wall, tz) - wall);
  return wall - (wallClock(guess, tz) - guess); // again, in case the clocks change in between
}

/** The first daily time after ts. */
export function nextDaily(ts, daily) {
  for (let k = 0; ; k++) {
    const t = dailyOn(ts, k, daily);
    if (t > ts) return t;
  }
}

/** The first refresh due after ts, for one every `minutes` (0 = only the daily one). */
export function nextRefresh(ts, minutes, daily) {
  const every = minutes * 60;
  // Longer than a day: the daily time nearest to that long after.
  if (every > 24 * HOUR) return nextDaily(ts + every - 12 * HOUR, daily);
  const end = nextDaily(ts, daily);
  if (!every) return end;
  let start = dailyOn(ts, 0, daily);
  if (start > ts) start = dailyOn(ts, -1, daily);
  // One that would come just before the daily one is left out.
  for (let t = start + every; t < end - every / 3; t += every) if (t > ts) return t;
  return end;
}
