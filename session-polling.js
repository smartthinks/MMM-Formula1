"use strict";

// Jolpica supplies UTC start dates/times, but not reliable session finish times.
const HOUR = 3600000;
const MINUTE = 60000;
const MAX_TIMER = 2147483647;
const durations = {
  FirstPractice: 60, SecondPractice: 60, ThirdPractice: 60,
  SprintQualifying: 60, SprintShootout: 60, Qualifying: 60,
  Sprint: 60, Race: 120
};

function timestamp(session) {
  if (!session || !/^\d{4}-\d{2}-\d{2}$/.test(session.date || "") ||
      !/^\d{2}:\d{2}:\d{2}(Z)?$/.test(session.time || "")) return null;
  const time = Date.parse(session.date + "T" + session.time.replace(/Z?$/, "Z"));
  return Number.isFinite(time) ? time : null;
}

function positive(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
}

function settings(config = {}) {
  return {
    interval: positive(config.sessionReloadInterval, 15 * MINUTE, MINUTE, HOUR),
    discovery: positive(config.winterCalendarInterval, 62 * HOUR, HOUR, 30 * 24 * HOUR),
    lead: positive(config.preWeekendHours, 48, 0, 168) * HOUR
  };
}

function weekends(races) {
  return (Array.isArray(races) ? races : []).map(race => {
    const first = timestamp(race.FirstPractice);
    const sessions = Object.keys(durations).map(name => {
      const start = timestamp(name === "Race" ? race : race[name]);
      return start === null ? null : { name, start, end: start + durations[name] * MINUTE };
    }).filter(Boolean).sort((a, b) => a.start - b.start);
    return { key: String(race.season) + ":" + String(race.round), round: Number(race.round), first, sessions,
      dateEnd: Date.parse(race.date + "T23:59:59Z") };
  }).sort((a, b) => a.round - b.round);
}

// Only the first full start time is enough to confirm the season opener.
// Missing sessions elsewhere are retried at the discovery interval, never by tight polling.
function calendarReady(races) {
  const list = weekends(races);
  return list.length > 0 && list[0].round === 1 && list[0].first !== null;
}

function planPolling(races, now, progress = {}, options = settings()) {
  const list = weekends(races);
  const last = Number(progress.lastPollAt) || 0;
  let next = null;
  const offer = (kind, at, weekend) => {
    if (!next || at < next.at || (at === next.at && kind === "prepare")) next = { kind, at, weekend };
  };
  for (const weekend of list) {
    if (weekend.first === null) {
      // Ignore past races with incomplete data, retry future unknown session times.
      if (weekend.sessions.some(s => s.end > now) || (Number.isFinite(weekend.dateEnd) && weekend.dateEnd > now)) {
        offer("discover", Math.max(now, Number(progress.nextCheck) || 0), weekend.key);
      }
      continue;
    }
    const lastEnd = Math.max(weekend.first, ...weekend.sessions.map(s => s.end));
    const prepareAt = weekend.first - options.lead;
    if (now < lastEnd && !(progress.prepared || {})[weekend.key]) {
      offer("prepare", Math.max(now, prepareAt), weekend.key);
    }
    for (const session of weekend.sessions) {
      if (now < session.start) {
        offer("session", session.start, weekend.key);
      } else if (now < session.end) {
        offer("session", Math.max(now, Math.min(session.end, last >= session.start ? last + options.interval : now)), weekend.key);
      } else if (last < session.end && now <= session.end + options.interval) {
        offer("session", now, weekend.key);
      }
    }
  }
  return next;
}

module.exports = { settings, timestamp, weekends, calendarReady, planPolling, MAX_TIMER };
