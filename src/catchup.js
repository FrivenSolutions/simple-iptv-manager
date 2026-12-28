// Catch-up: past programs from a provider's own archive (Xtream Codes "timeshift"). The provider
// records; this server only passes on which channels have it, their past listings and the video.
import { HttpError } from './http.js';
import { firstText } from './xmltv.js';

const HOUR = 3600;
const DAY = 86400;
const MAX_DAYS = 31;
const DEFAULT_MINUTES = 120; // for a player that doesn't say how long the program is

/** What an Xtream Codes channel's own entry says of its archive: days kept, or 0 for none. */
export function archiveDays(s) {
  if (Number(s.tv_archive) !== 1) return 0;
  return Math.min(Math.max(1, Math.floor(Number(s.tv_archive_duration)) || 1), MAX_DAYS);
}

/**
 * How far the provider's clock is from UTC, in seconds: catch-up links carry its local time.
 * From its time now, given both ways, to the nearest quarter hour.
 */
export function clockOffset(serverInfo) {
  const stamp = Number(serverInfo?.timestamp_now);
  const local = Date.parse(`${String(serverInfo?.time_now || '').trim().replace(' ', 'T')}Z`) / 1000;
  if (!stamp || !Number.isFinite(local)) return 0;
  const offset = Math.round((local - stamp) / 900) * 900;
  return Math.abs(offset) <= 14 * HOUR ? offset : 0;
}

/** When a channel's archive starts, or null if it has none. */
export const archiveStart = (ch, t) => (ch.archive ? t - ch.archive.days * DAY : null);

/** A start time as players send it: "2026-12-28:18-30" (this server's clock, UTC) or a Unix time. */
export function parseStart(s) {
  const text = String(s || '');
  if (/^\d{9,11}$/.test(text)) return Number(text);
  const m = /^(\d{4})-(\d\d)-(\d\d)[:_ T](\d\d)[-:](\d\d)(?:[-:](\d\d))?$/.exec(text);
  if (!m) return null;
  const ts = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 1000;
  return Number.isFinite(ts) ? ts : null;
}

const pad = (n) => String(n).padStart(2, '0');

/** The provider's link to a past program, from the channel's live link. */
export function archiveUrl(ch, start, minutes) {
  const m = /^(.*)\/live\/([^/]+)\/([^/]+)\/([^/]+)\.\w+$/.exec(ch.url || '');
  if (!m || !ch.archive) return null;
  const d = new Date((start + ch.archive.offset) * 1000);
  const when = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}:${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}`;
  return `${m[1]}/timeshift/${m[2]}/${m[3]}/${minutes}/${when}/${m[4]}.ts`;
}

/** What serveVod needs to play a past program: it is a file of a known length, like a movie. */
export function archiveTarget(db, ch, startText, minutes, t = Math.floor(Date.now() / 1000)) {
  if (!ch.archive) throw new HttpError(404, 'This channel has no catch-up');
  const start = parseStart(startText);
  if (start == null || start > t) throw new HttpError(400, 'Not a time in the past');
  const length = Math.min(Math.max(1, Math.ceil(Number(minutes)) || DEFAULT_MINUTES), 24 * 60);
  const url = archiveUrl(ch, start, length);
  if (!url) throw new HttpError(404, 'This channel has no catch-up');
  // The program being asked for (players may round its start, or add some lead time).
  const row = ch.epg_id && db.get(
    'SELECT xml FROM programmes WHERE source_id = ? AND gen = ? AND channel = ? AND start_ts <= ? AND stop_ts > ? ORDER BY start_ts DESC LIMIT 1',
    [ch.source_id, ch.epg_gen, ch.epg_id, start + 60, start + 60],
  );
  const title = row ? firstText(row.xml, 'title') : '';
  return {
    key: `catchup:${ch.id}:${start}`,
    title: `${ch.name}, catch-up${title ? `: ${title}` : ''}`,
    url,
    src: { id: ch.source_id, user_agent: ch.user_agent },
  };
}

/**
 * How far back to keep each guide channel's listings, in seconds: as long as the archive of a
 * channel that uses it. guideOf(channel) gives its guide id.
 */
export function archiveGuides(channels, guideOf) {
  const past = new Map();
  for (const ch of channels) {
    const days = readArchive(ch.extra)?.days;
    const id = days && guideOf(ch);
    if (id) past.set(id, Math.max(past.get(id) || 0, days * DAY));
  }
  return past;
}

/** The archive part of a channel's stored extra: { days, offset } or null. */
export function readArchive(extra) {
  if (!extra) return null;
  try {
    const a = (typeof extra === 'string' ? JSON.parse(extra) : extra).archive;
    return a?.days > 0 ? { days: a.days, offset: a.offset || 0 } : null;
  } catch {
    return null;
  }
}

/**
 * Providers often list fewer past programs than they keep recordings of. Carries over what the
 * last guide (oldGen) had from before the new one (gen) starts, for channels with an archive.
 */
export function keepPastListings(db, sourceId, oldGen, gen, past, t) {
  db.tx(() => {
    for (const [channel, seconds] of past) {
      const first = db.get('SELECT MIN(start_ts) AS s FROM programmes WHERE source_id = ? AND gen = ? AND channel = ?', [sourceId, gen, channel])?.s;
      db.run(
        `INSERT INTO programmes (source_id, gen, channel, start_ts, stop_ts, start, stop, xml)
         SELECT source_id, ?, channel, start_ts, stop_ts, start, stop, xml FROM programmes
          WHERE source_id = ? AND gen = ? AND channel = ? AND start_ts >= ? AND stop_ts <= ?`,
        [gen, sourceId, oldGen, channel, t - seconds, Math.min(first ?? t, t)],
      );
    }
  });
}
