// When a subscription that ran out of usage works again, read from the CLI's own message. Formats seen:
//   Codex:  "You've hit your usage limit. ... or try again at 1:11 PM."  /  "... try again at Dec 14th, 2026 3:05 PM."
//   Claude: "You've hit your 5-hour limit · resets 11:40am (America/New_York)"  /  "Claude AI usage limit reached|1765500000"
//   Others: "... reset after 2h30m12s", "resets in 3 hours"
// A time without a zone is UTC: cli.js runs the CLIs with TZ=UTC.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Used when the message gives no time: the length of a Codex / Claude usage window. */
export const DEFAULT_LIMIT_MS = 5 * HOUR;
const MAX_LIMIT_MS = 31 * DAY;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const EPOCH = /(?:limit reached\||resets?_?at"?\s*[:=]\s*"?)(\d{10})\b/i;
const DURATION = /(?:resets?|try again|retry)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])[\s,]*(?:and\s+)?)+)/i;
const CLOCK = /(?:try again at|resets?(?:\s+(?:at|on))?)\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d\d))?\s*([ap])\.?m\b\.?(?:\s*\(([A-Za-z_]+(?:\/[\w+-]+)*)\))?/i;

/** Wall-clock parts of a moment in a zone, as if they were UTC. */
function wallClock(ms, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(ms).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}
function fromWallClock(wall, zone) {
  const guess = wall - (wallClock(wall, zone) - wall);
  return guess - (wallClock(guess, zone) - wall); // second pass: right on the day the clocks change
}

/** Time (ms) the message says the limit resets, or 0 when it gives none. */
export function parseResetTime(text, now = Date.now()) {
  const t = String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
  const epoch = EPOCH.exec(t);
  if (epoch) return Number(epoch[1]) * 1000;
  const duration = DURATION.exec(t);
  if (duration) {
    const unit = { d: DAY, h: HOUR, m: MINUTE, s: 1000 };
    let ms = 0;
    for (const [, n, u] of duration[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * unit[u.toLowerCase()];
    return now + ms;
  }
  const clock = CLOCK.exec(t);
  if (!clock) return 0;
  const [, monthName, day, year, hourText, minute = '0', half, zoneText] = clock;
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  if ((monthName && month < 0) || Number(hourText) < 1 || Number(hourText) > 12) return 0;
  const hour = (Number(hourText) % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
  let zone = zoneText || 'UTC';
  try { wallClock(now, zone); } catch { zone = 'UTC'; }
  const today = new Date(wallClock(now, zone));
  const at = (y, m, d) => fromWallClock(Date.UTC(y, m, d, hour, Number(minute)), zone);
  // Messages drop the seconds, so a time just behind us means "about now", not tomorrow or next year.
  const past = (ms) => ms < now - 10 * MINUTE;
  if (month >= 0) {
    const y = year ? Number(year) : today.getUTCFullYear();
    const first = at(y, month, Number(day));
    return !year && past(first) ? at(y + 1, month, Number(day)) : first;
  }
  const first = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return past(first) ? at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1) : first;
}

/**
 * How long to leave an AI alone after a limit message: `until` (ms, 0 = a short-lived rate limit, the normal pause will
 * do) and `modelOnly` (only that model is used up; the subscription's other models still work).
 */
export function limitInfo(text, now = Date.now()) {
  const t = String(text || '');
  const modelOnly = /usage limit for \S|hit your (opus|sonnet|haiku|fable)\b[\w\s-]{0,16}limit/i.test(t);
  const usedUp = /usage limit|out of credits|credit balance|spend cap|hit your [\w\s-]{0,24}limit|quota/i.test(t) && !/per minute/i.test(t);
  const reset = parseResetTime(t, now);
  if (!reset) return { until: usedUp ? now + DEFAULT_LIMIT_MS : 0, modelOnly };
  return { until: Math.min(Math.max(reset, now) + MINUTE, now + MAX_LIMIT_MS), modelOnly };
}
