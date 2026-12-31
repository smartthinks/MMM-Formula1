/*
 * MMM-Formula1 - Node Helper
 *
 * By cirdan http://github.com/73cirdan/MMM-Formula1
 * Forked from: Ian Perrin http://github.com/ianperrin/MMM-Formula1
 * MIT Licensed.
 */

// node_helper.js

const { fetchData } = require("./api");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { settings, calendarReady, planPolling, MAX_TIMER } = require("./session-polling");
const Log = require("logger"); // Importing a logger module for logging purposes
const NodeHelper = require("node_helper"); // Importing the NodeHelper class to manage the module lifecycle
const { fetchDriverProfile } = require("./openF1Api"); // Import the openF1Data methods
const { fetchSeasonData, fetchSchedule } = require("./jolpiApi"); // Import the Jolpi API methods
const { fetchSeasonDrivers, fetchDriverCareerHighlights } = require("./racingHubApi"); // Import the RacingHub API method

module.exports = NodeHelper.create({
  start() {
    Log.log(`Starting module: ${this.name}`); // Log that the module is starting
    this.config = {}; // Initialize an empty config object
    this.racingHubSeasonDriversData = null;
    this.cachedProfiles = {};
    this.cacheFile = path.join(os.homedir(), ".cache", "mmm-formula1", "polling.json");
    this.pollCache = this.readPollCache();
    this.smartBusy = false;
  },

  socketNotificationReceived(notification, payload) {
    if (notification === "CONFIG") {
      this.config = payload; // Store the received configuration in the config object
      this.season = new Date().getFullYear();
      this.restartPolling(); // Restart polling with the new configuration
    }

    if (notification === "DRIVER_PROFILE") {
      if (this.config.smartPollingEnabled === false || Date.now() <= (this.profileRefreshUntil || 0)) {
        this.fetchDriverProfile(payload); // payload is the driver permanent number for this season
      }
    }
  },

  restartPolling() {
    if (this.timerId) clearTimeout(this.timerId); // Clear any previous timeout
    if (this.config.smartPollingEnabled === false) this.fetchApiData();
    else {
      this.publishCached();
      this.smartTick();
    }
  },

  readPollCache() {
    try {
      const cache = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"));
      if (cache.version === 1 && cache.calendars && cache.progress && cache.standings && cache.windows) return cache;
    } catch { /* A missing/corrupt cache is harmless. */ }
    return { version: 1, calendars: {}, progress: {}, standings: {}, windows: {} };
  },

  savePollCache() {
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile + ".tmp", JSON.stringify(this.pollCache), { mode: 0o600 });
      fs.renameSync(this.cacheFile + ".tmp", this.cacheFile);
    } catch (error) {
      Log.warn(`MMM-Formula1: unable to save polling cache: ${error.message}`);
    }
  },

  publishCached() {
    for (const window of Object.values(this.pollCache.windows)) {
      this.sendSocketNotification("SEASON_WINDOW", window);
    }
    const year = new Date().getFullYear();
    const races = this.pollCache.calendars[year];
    if (this.config.showSchedule && races) this.sendSocketNotification("SCHEDULE", races);
    for (const type of ["driver", "constructor"]) {
      const key = type === "driver" ? "loadDriverStandings" : "loadConstructorStandings";
      const standings = this.pollCache.standings[year + ":" + type];
      if (this.config[key] && standings) this.sendSocketNotification(type.toUpperCase() + "STANDINGS", standings);
    }
  },

  async discoverCalendar(year, progress, options) {
    // Set the retry deadline before contacting the service, including on failure.
    progress.nextCheck = Date.now() + options.discovery;
    try {
      const races = await fetchSchedule(year);
      if (Array.isArray(races) && races.length) {
        this.pollCache.calendars[year] = races;
        if (this.config.showSchedule && year === new Date().getFullYear()) {
          this.sendSocketNotification("SCHEDULE", races);
        }
        if (this.config.hideDuringWinterBreak) await this.publishSeasonWindow(year, races);
      }
    } catch (error) {
      Log.warn(`MMM-Formula1: calendar ${year} unavailable: ${error.message}`);
    }
    this.savePollCache();
  },

  queueSmartTick(at, reason) {
    clearTimeout(this.timerId);
    const delay = Math.min(MAX_TIMER, Math.max(1000, at - Date.now()));
    Log.info(`MMM-Formula1: next polling check ${new Date(Date.now() + delay).toISOString()} (${reason})`);
    this.timerId = setTimeout(() => this.smartTick(), delay);
  },

  async smartTick() {
    if (this.smartBusy) return;
    this.smartBusy = true;
    const options = settings(this.config);
    try {
      // Only examine the current/next season. Long waits are broken into harmless local timer wakes.
      const current = new Date().getFullYear();
      for (const year of [current, current + 1]) {
        const progress = this.pollCache.progress[year] || (this.pollCache.progress[year] = { prepared: {} });
        const now = Date.now();
        let races = this.pollCache.calendars[year];
        if (!calendarReady(races)) {
          if (now >= (progress.nextCheck || 0)) {
            await this.discoverCalendar(year, progress, options);
            races = this.pollCache.calendars[year];
          }
          if (!calendarReady(races)) {
            this.queueSmartTick(progress.nextCheck || Date.now() + options.discovery, "calendar discovery");
            return;
          }
        }
        const plan = planPolling(races, Date.now(), progress, options);
        // No remaining sessions in this calendar: discover the following season.
        if (!plan) {
          // If the final chequered flag was not yet published, check on the next
          // discovery cycle without resuming continuous standings polling.
          if (this.config.hideDuringWinterBreak && !this.pollCache.windows[year]?.finish &&
              now >= (progress.nextFinaleCheck || 0)) {
            progress.nextFinaleCheck = now + options.discovery;
            await this.publishSeasonWindow(year, races);
            this.savePollCache();
          }
          continue;
        }
        if (plan.at > Date.now()) {
          const finaleRetry = this.pollCache.progress[current]?.nextFinaleCheck;
          const waitAt = this.config.hideDuringWinterBreak && !this.pollCache.windows[current]?.finish && finaleRetry > Date.now()
            ? Math.min(plan.at, finaleRetry) : plan.at;
          this.queueSmartTick(waitAt, plan.kind);
          return;
        }
        if (plan.kind === "discover") {
          await this.discoverCalendar(year, progress, options);
        } else {
          if (this.season !== year) {
            this.season = year;
            this.racingHubSeasonDriversData = null;
            this.cachedProfiles = {};
          }
          if (plan.kind === "prepare") {
            progress.prepared[plan.weekend] = true;
            await this.discoverCalendar(year, progress, options);
          }
          progress.lastPollAt = Date.now();
          this.profileRefreshUntil = Date.now() + 60000;
          await Promise.allSettled([
            ...(this.config.loadDriverStandings ? [this.fetchStandings("driver")] : []),
            ...(this.config.loadConstructorStandings ? [this.fetchStandings("constructor")] : [])
          ]);
          // Preserve the existing winter visibility behaviour based on the actual finale flag.
          if (this.config.hideDuringWinterBreak) {
            const calendar = this.pollCache.calendars[year];
            if (calendar) await this.publishSeasonWindow(year, calendar);
          }
          this.savePollCache();
        }
        // Recompute after the request so the next timer observes completed work.
        this.queueSmartTick(Date.now() + 1000, "recalculate");
        return;
      }
      this.queueSmartTick(Date.now() + options.discovery, "next season unknown");
    } catch (error) {
      Log.error(`MMM-Formula1: smart polling error: ${error.message}`);
      this.queueSmartTick(Date.now() + options.discovery, "retry after error");
    } finally {
      this.smartBusy = false;
    }
  },

  async fetchApiData() {
    const year = new Date().getFullYear();
    if (this.season !== year) {
      this.season = year;
      this.racingHubSeasonDriversData = null;
      this.cachedProfiles = {};
    }
    await this.loadRacinghubSeasonDrivers(); // for resilience
    // Array to hold all the fetch requests
    const requests = [];

    if (this.config.loadDriverStandings) {
      requests.push(this.fetchStandings("driver"));
    }

    if (this.config.loadConstructorStandings) {
      requests.push(this.fetchStandings("constructor"));
    }

    // Fetch the schedule if needed
    if (this.config.showSchedule || this.config.hideDuringWinterBreak) {
      requests.push(this.fetchScheduleData(this.season)); // Fetch the schedule data
    }

    if (this.config.hideDuringWinterBreak && new Date().getMonth() >= 10 &&
        (!this.nextCalendarCheck || Date.now() >= this.nextCalendarCheck)) {
      this.nextCalendarCheck = Date.now() + 86400000;
      requests.push(this.fetchScheduleData(this.season + 1));
    }

    // Wait for all requests to complete
    const results = await Promise.allSettled(requests);
    results.forEach((r, idx) => {
      if (r.status === "rejected") Log.error(`API request ${idx} failed:`, r.reason);
    });

    // Schedule the next fetch based on the reload interval specified in the config
    this.timerId = setTimeout(() => this.fetchApiData(), this.config.reloadInterval);
  },

  // fetch standings from jolpi
  async fetchStandings(type) {
    const result = await fetchSeasonData(type, this.season);

    if (!result) {
      this.handleError(`${type.toUpperCase()}STANDINGS_ERROR`, "Failed to fetch standings");
      return;
    }

    if (this.config.smartPollingEnabled !== false) this.pollCache.standings[this.season + ":" + type] = result;
    this.sendSocketNotification(`${type.toUpperCase()}STANDINGS`, result);
  },
  // fetch schedule from jolpi
  async fetchScheduleData(season) {
    try {
      const scheduleData = await fetchSchedule(season); // Call Jolpi API for schedule
      if (scheduleData) {
        if (season === this.season && this.config.showSchedule) {
          this.sendSocketNotification("SCHEDULE", scheduleData);
        }
        if (this.config.hideDuringWinterBreak && scheduleData.length) {
          await this.publishSeasonWindow(season, scheduleData);
        }
      } else {
        if (season === this.season && this.config.showSchedule) this.handleError("SCHEDULE_ERROR", "Failed to fetch schedule");
      }
    } catch (error) {
      this.handleError("SCHEDULE_ERROR", error);
    }
  },
  async publishSeasonWindow(year, schedule) {
    const races = schedule.filter(r => Number(r.season) === year && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
      .sort((a, b) => Number(a.round) - Number(b.round));
    if (!races.length || Number(races[0].round) !== 1) return;
    const last = races[races.length - 1];
    const start = Date.parse(last.date + "T" + (last.time || "00:00:00Z"));
    const key = year + ":" + last.date;
    this.finaleTimes = this.finaleTimes || {};
    const stored = this.pollCache?.windows?.[year];
    if (stored?.last === last.date && stored.finish) this.finaleTimes[key] = stored.finish;
    if (Date.now() >= start && !this.finaleTimes[key]) {
      const { data: sessions } = await fetchData("https://api.openf1.org/v1/sessions?session_name=Race&year=" + year);
      const race = Array.isArray(sessions) && sessions.find(s => s.date_start.slice(0, 10) === last.date);
      if (race) {
        const { data: flags } = await fetchData("https://api.openf1.org/v1/race_control?session_key=" + race.session_key + "&flag=CHEQUERED");
        if (Array.isArray(flags)) {
          const times = flags.map(f => Date.parse(f.date)).filter(t => t >= Date.parse(race.date_start) && t <= Date.now());
          if (times.length) this.finaleTimes[key] = Math.min(...times);
        }
      }
    }
    const window = { year, first: races[0].date, last: last.date, finish: this.finaleTimes[key] || null };
    if (this.pollCache) this.pollCache.windows[year] = window;
    this.sendSocketNotification("SEASON_WINDOW", window);
  },

  // fetch driver profile data from open F1 api and racinghub hub api
  async fetchDriverProfile(driverStanding) {
    const driverId_F1 = driverStanding.Driver.permanentNumber;
    await this.loadRacinghubSeasonDrivers(); // for resilience

    try {
      // Fetch driver image from OpenF1
      const openF1Data = await fetchDriverProfile(driverId_F1);
      const hasOpenF1Data = openF1Data && openF1Data.headshot_url && openF1Data.team_colour;

      // Get RacingHub driver ID
      let driverId_RH = this.getDriverId_RH(driverId_F1);

      // Create the backup driver ID using - between first and last name, as back up if previous failed
      if (!driverId_RH && openF1Data) {
        driverId_RH = `${openF1Data.first_name.toLowerCase()}-${openF1Data.last_name.toLowerCase()}`;
      }

      // Fetch career highlights from RacingHub
      const careerHighlights = await fetchDriverCareerHighlights(driverId_RH);
      const hasCareerHighlights = careerHighlights && careerHighlights.total_race_wins !== null;

      // Combine driver profile data
      const profileData = this.mergeProfileData(
        driverId_F1,
        hasOpenF1Data ? openF1Data : null,
        hasCareerHighlights ? careerHighlights : null,
        driverStanding
      );

      // Send the combined driver profile data to the frontend
      this.sendSocketNotification("DRIVER_PROFILE", profileData);
    } catch (error) {
      this.handleError("DRIVER_PROFILE_ERROR", error);
    }
  },

  async loadRacinghubSeasonDrivers() {
    const now = Date.now();
    const maxAge = 24 * 60 * 60 * 1000; // 24 hours in ms

    // Check if cache exists and is still fresh
    if (
      this.racingHubSeasonDriversData &&
      this.racingHubSeasonDriversTimestamp &&
      now - this.racingHubSeasonDriversTimestamp < maxAge
    ) {
      return;
    }

    try {
      const driversData = await fetchSeasonDrivers(this.season); // Fetch drivers using RacingHub API
      if (driversData) {
        this.racingHubSeasonDriversData = driversData;
        this.racingHubSeasonDriversTimestamp = now;
      } else {
        this.handleError(`SEASON_DRIVERS_ERROR`, "Failed to fetch RacingHub season drivers");
      }
    } catch (error) {
      this.handleError(`SEASON_DRIVERS_ERROR`, error);
    }
  },

  // handles caching and combines a driver profile
  mergeProfileData(driverId, openF1, careerHighlights, standing) {
    const cachedProfile = this.cachedProfiles?.[driverId];

    const mergedProfileData = {
      careerHighlights: careerHighlights ?? cachedProfile?.careerHighlights ?? null,
      openF1: openF1 ?? cachedProfile?.openF1 ?? null,
      timestamp: new Date(),
      ...standing
    };

    this.cachedProfiles[driverId] = mergedProfileData;

    return mergedProfileData;
  },

  getDriverId_RH(number) {
    if (!this.racingHubSeasonDriversData) return null;
    const numStr = String(number);
    const driver = this.racingHubSeasonDriversData.find((d) => String(d.number) === numStr);
    return driver ? driver.id : null;
  },

  handleError(type, error) {
    Log.error(`${this.name} ${type} error:`, error);
    this.sendSocketNotification(type, error);
  }
});
