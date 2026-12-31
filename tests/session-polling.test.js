import { describe, it, expect } from "vitest";
import polling from "../session-polling";
const { settings, timestamp, planPolling, calendarReady } = polling;
const opts = settings();
const H = 3600000;
const first = Date.parse("2027-03-12T11:30:00Z");
const race = {
  season: "2027", round: "1", date: "2027-03-14", time: "15:00:00Z",
  FirstPractice: { date: "2027-03-12", time: "11:30:00Z" },
  SecondPractice: { date: "2027-03-12", time: "15:00:00Z" },
  Qualifying: { date: "2027-03-13", time: "15:00:00Z" }
};
const progress = { prepared: { "2027:1": true } };

describe("session-aware polling", () => {
  it("uses 62 hours discovery, 48 hours preparation and 15 minutes active intervals", () => {
    expect(opts).toEqual({ discovery: 62 * H, lead: 48 * H, interval: H / 4 });
  });
  it("waits until 48 hours before FP1 when the calendar is known", () => {
    expect(calendarReady([race])).toBe(true);
    expect(planPolling([race], first - 100 * H, {}, opts)).toMatchObject({ kind: "prepare", at: first - 48 * H });
  });
  it("does not poll between preparation and training", () => {
    expect(planPolling([race], first - H, progress, opts)).toMatchObject({ at: first });
  });
  it("polls every 15 minutes in a session", () => {
    expect(planPolling([race], first + 60000, { ...progress, lastPollAt: first }, opts)).toMatchObject({ at: first + H / 4 });
  });
  it("performs an end-of-session refresh exactly once", () => {
    const end = first + H;
    expect(planPolling([race], end, { ...progress, lastPollAt: end - H / 4 }, opts)).toMatchObject({ at: end });
    expect(planPolling([race], end, { ...progress, lastPollAt: end }, opts)).toMatchObject({ at: Date.parse("2027-03-12T15:00:00Z") });
  });
  it("does not poll after the last race", () => {
    expect(planPolling([race], Date.parse("2027-03-15T00:00:00Z"), progress, opts)).toBeNull();
  });
  it("does not invent a time for incomplete schedules", () => {
    expect(timestamp({ date: "2027-03-12" })).toBeNull();
    expect(calendarReady([{ ...race, FirstPractice: { date: "2027-03-12" } }])).toBe(false);
  });
  it("recognizes sprint qualifying", () => {
    const sprint = { ...race, SprintQualifying: { date: "2027-03-12", time: "14:00:00Z" } };
    expect(planPolling([sprint], first + 2 * H, { ...progress, lastPollAt: first + H }, opts)).toMatchObject({ at: Date.parse("2027-03-12T14:00:00Z") });
  });
});