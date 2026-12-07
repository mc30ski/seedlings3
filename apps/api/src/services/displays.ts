// ─────────────────────────────────────────────────────────────────────────────
// WALL DISPLAYS — pairing, tokens, and the two board payloads.
//
// See the `Display` model in schema.prisma for the security rationale. The
// short version: a display is a DEVICE, not a person. It holds a long-lived
// bearer token that only ever buys a board payload, and its `mode` decides
// which payload — enforced here, on the server, not by hiding fields in the UI.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, randomBytes, randomInt } from "crypto";
import { Prisma, type OccurrenceWorkflow } from "@prisma/client";
import { prisma } from "../db/prisma";
import { etToday, etMidnight, etEndOfDay, etAddDays, etAddMonths, etFormatDate } from "../lib/dates";
import { businessLatLng } from "../lib/businessLocation";
import { cached } from "../lib/cache";
import { fetchWeatherAlerts } from "./weatherAlerts";
import { withPortfolio } from "../lib/portfolioScope";
import { getDownloadUrl } from "../lib/r2";
import { buildLandingPageUrl, loadPromotionSettings } from "./promotions";

/** How long a pairing code is good for. Short on purpose: a code lying around
 *  for hours is a code someone can be talked into approving. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;

/** A display is "live" if it has polled inside this window. The device polls
 *  every 30-60s, so two minutes is a couple of missed beats — long enough not
 *  to flicker, short enough that a dead TV reads as dead. */
export const LIVE_WINDOW_MS = 2 * 60 * 1000;

/** Past this, it is not "stale", it is off. */
export const OFFLINE_WINDOW_MS = 15 * 60 * 1000;

export function hashSecret(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

/** The device's own secret: long, random, never displayed. What it actually
 *  authenticates the pairing with. */
export function newDeviceSecret(): string {
  return randomBytes(32).toString("hex");
}

/** The bearer token a paired display keeps. */
export function newDisplayToken(): string {
  return randomBytes(32).toString("hex");
}

/** Six digits, shown on the wall. `randomInt` rather than `Math.random` — this
 *  is the handle a human types to authorize a device, so it should not be
 *  predictable even though it is short-lived and single-use. */
export function newPairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// ── Names and places, trimmed for a wall ─────────────────────────────────────

/** First name plus last initial. Even the back-office board is read by
 *  delivery drivers and the occasional client dropping off a check, so a full
 *  roster of surnames on the wall buys nothing the crew does not already know. */
export function shortPersonName(u: {
  firstName?: string | null;
  lastName?: string | null;
  displayName?: string | null;
}): string {
  const first = (u.firstName ?? "").trim();
  const last = (u.lastName ?? "").trim();
  if (first) return last ? `${first} ${last[0]}.` : first;
  const display = (u.displayName ?? "").trim();
  if (!display) return "Unknown";
  const parts = display.split(/\s+/);
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

/** Street name without the number. The crew already knows where they are
 *  going — the board answers "who and what", not "navigate me there" — and a
 *  house number is the single most identifying thing in an address. */
export function shortPlace(p?: { street1?: string | null; city?: string | null } | null): string {
  if (!p) return "";
  const street = (p.street1 ?? "").trim();
  if (!street) return (p.city ?? "").trim();
  return street.replace(/^\s*\d+[A-Za-z]?\s+/, "").trim() || street;
}

// ── Pairing ──────────────────────────────────────────────────────────────────

export async function startPairing(meta: { ip?: string | null; userAgent?: string | null }) {
  const deviceSecret = newDeviceSecret();

  // Codes are unique and short, so on the (vanishingly rare) collision just
  // try again rather than handing back someone else's pending request.
  //
  // EVERY candidate is checked, including the last. The previous shape
  // generated a replacement at the end of the final iteration and then fell
  // out of the loop without testing it, so an exhausted retry budget handed
  // an unverified code to `create` and surfaced as a unique-constraint 500 on
  // a screen that can only report it as a blank pairing panel.
  let code: string | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = newPairingCode();
    const clash = await prisma.displayPairing.findUnique({ where: { code: candidate } });
    if (!clash) {
      code = candidate;
      break;
    }
  }
  if (!code) throw new Error("Could not allocate an unused pairing code.");

  // audit-allow: a pairing REQUEST is not a state change worth a row — any
  // device that loads /display creates one, and most expire unapproved. The
  // approval is the security event, and the approve path audits that.
  const pairing = await prisma.displayPairing.create({
    data: {
      code,
      deviceSecretHash: hashSecret(deviceSecret),
      requestedIp: meta.ip ?? null,
      requestedUserAgent: meta.userAgent ?? null,
      expiresAt: new Date(Date.now() + PAIRING_TTL_MS),
    },
  });

  return { code: pairing.code, deviceSecret, expiresAt: pairing.expiresAt };
}

/** Housekeeping. Expired and consumed rows have no further use, and a table of
 *  stale codes is a table someone can fish in. */
export async function purgeDeadPairings() {
  // audit-allow: housekeeping. Deletes only rows that are already expired or
  // long consumed, and carries no information a trail would want.
  await prisma.displayPairing.deleteMany({
    where: {
      OR: [
        // NOT an approved request whose token is still uncollected. Deleting
        // one of those destroys the only plaintext copy of a token a Display
        // row already depends on, leaving a screen that can never connect and
        // an entry nobody holds. An approved request survives until the device
        // picks it up, and the `consumedAt` clause below sweeps it afterwards.
        { expiresAt: { lt: new Date() }, approvedAt: null },
        { consumedAt: { lt: new Date(Date.now() - 60 * 60 * 1000) } },
      ],
    },
  });
}


// ── Weather ──────────────────────────────────────────────────────────────────

export type BoardWeather = {
  tempF: number;
  description: string;
  icon: string;
  highF: number;
  lowF: number;
  rainChance: number;
  alerts: { event: string; severity: string }[];
  /** The next few days, today excluded. Empty when the forecast endpoint
   *  gave us nothing usable — the strip simply does not render. */
  forecast: {
    /** ET date key. The client formats the weekday from it, so the board
     *  never has to agree with the server about what "Thursday" means. */
    dateKey: string;
    highF: number;
    lowF: number;
    rainChance: number;
    icon: string;
  }[];
} | null;

/** A deliberately thin slice of what /weather returns — the display needs a
 *  number, a word and whether it is about to rain, not the five-day bar.
 *
 *  SHARES THE APP'S CACHE. Same `cached("openWeather", ...)` namespace and the
 *  same two-decimal coordinate key the worker route uses, so a display polling
 *  every 45 seconds rides the entry the rest of the app already populated
 *  rather than doubling the calls to a metered API. */
/** The next three days, folded out of the 3-hourly forecast list.
 *
 *  GROUPED BY ET DATE, FROM THE EPOCH. Every entry also carries a `dt_txt`
 *  string, which is tempting and wrong: it is UTC, so from about 8pm ET
 *  onwards its date has already rolled over and a day's entries land in the
 *  wrong bucket. `dt` is an instant; `etFormatDate` is the only thing that
 *  turns an instant into the day the business is actually having.
 *
 *  Today is excluded on purpose — the big number above the strip already IS
 *  today, and repeating it costs a column that could show Thursday. */
function buildForecastDays(
  list: any[],
  todayKey: string,
): { dateKey: string; highF: number; lowF: number; rainChance: number; icon: string }[] {
  const byDay = new Map<string, any[]>();
  for (const e of list) {
    if (!e?.dt) continue;
    const key = etFormatDate(new Date(e.dt * 1000));
    const bucket = byDay.get(key);
    if (bucket) bucket.push(e);
    else byDay.set(key, [e]);
  }

  const out: { dateKey: string; highF: number; lowF: number; rainChance: number; icon: string }[] = [];
  for (let i = 1; i <= 3; i++) {
    const key = etAddDays(todayKey as any, i) as unknown as string;
    const entries = byDay.get(key);
    // The 5-day endpoint thins out at the far end; a missing day is skipped
    // rather than rendered as a column of zeroes.
    if (!entries || entries.length === 0) continue;

    const temps = entries.map((e) => e.main?.temp ?? 0);
    const highF = Math.round(Math.max(...entries.map((e) => e.main?.temp_max ?? e.main?.temp ?? 0), ...temps));
    const lowF = Math.round(Math.min(...entries.map((e) => e.main?.temp_min ?? e.main?.temp ?? 0), ...temps));
    const rainChance = Math.max(...entries.map((e) => Math.round((e.pop ?? 0) * 100)));

    // The day's most common condition, forced to its DAY variant: these are
    // whole-day summaries and half the samples are after dark, so picking
    // the raw winner regularly put a moon on a sunny Thursday.
    const tally = new Map<string, number>();
    for (const e of entries) {
      const raw = e.weather?.[0]?.icon;
      if (!raw) continue;
      const day = String(raw).replace(/n$/, "d");
      tally.set(day, (tally.get(day) ?? 0) + 1);
    }
    let icon = "";
    let best = 0;
    for (const [k, n] of tally) if (n > best) { icon = k; best = n; }

    out.push({ dateKey: key, highF, lowF, rainChance, icon });
  }
  return out;
}

export async function buildBoardWeather(): Promise<BoardWeather> {
  try {
    const loc = await businessLatLng();
    if (!loc) return null;

    const keySetting = await prisma.setting.findUnique({ where: { key: "WEATHER_API_KEY" } });
    const apiKey = keySetting?.value || process.env.OPENWEATHER_API_KEY;
    if (!apiKey) return null;

    const wxKey = `${loc.lat.toFixed(2)},${loc.lng.toFixed(2)}`;
    const { value: wx } = await cached("openWeather", wxKey, async () => {
      const [currentRes, forecastRes] = await Promise.all([
        fetch(`https://api.openweathermap.org/data/2.5/weather?lat=${loc.lat}&lon=${loc.lng}&units=imperial&appid=${apiKey}`),
        fetch(`https://api.openweathermap.org/data/2.5/forecast?lat=${loc.lat}&lon=${loc.lng}&units=imperial&appid=${apiKey}`),
      ]);
      if (!currentRes.ok) throw new Error(`Weather API returned ${currentRes.status}`);
      if (!forecastRes.ok) throw new Error(`Forecast API returned ${forecastRes.status}`);
      return { current: await currentRes.json(), forecast: await forecastRes.json() };
    });

    const current: any = wx.current;
    const todayKey = etToday();
    const todayEntries = ((wx.forecast?.list ?? []) as any[]).filter(
      (e) => e.dt_txt?.split(" ")[0] === todayKey,
    );

    // Same correction the weather bar makes: on the CURRENT endpoint
    // temp_max/min are the spread of nearby stations right now, not a daily
    // forecast, so the high must fold in the forecast entries or a 97-degree
    // day reads as 83.
    const observed = current?.main?.temp ?? 0;
    const high = Math.max(
      ...todayEntries.map((e) => e.main?.temp_max ?? e.main?.temp ?? 0),
      observed,
      current?.main?.temp_max ?? observed,
    );
    const low = Math.min(
      ...todayEntries.map((e) => e.main?.temp_min ?? e.main?.temp ?? 0),
      observed,
      current?.main?.temp_min ?? observed,
    );

    // Alerts fetched separately and never folded into the Promise.all above:
    // fetchWeatherAlerts never throws, and an NWS outage must not take the
    // temperature down with it.
    const alerts = await fetchWeatherAlerts(loc.lat, loc.lng);

    return {
      tempF: Math.round(observed),
      description: current?.weather?.[0]?.description ?? "",
      icon: current?.weather?.[0]?.icon ?? "",
      highF: Math.round(high),
      lowF: Math.round(low),
      rainChance: todayEntries.length
        ? Math.max(...todayEntries.map((e) => Math.round((e.pop ?? 0) * 100)))
        : 0,
      alerts: alerts.slice(0, 2).map((a) => ({ event: a.event, severity: a.severity })),
      forecast: buildForecastDays(wx.forecast?.list ?? [], todayKey),
    };
  } catch {
    // Weather is decoration on a board whose job is jobs. A metered API being
    // down must never take the board with it.
    return null;
  }
}

// ── Board payloads ───────────────────────────────────────────────────────────

export type BoardWorker = {
  id: string;
  name: string;
  clockedInAt: string;
  onBreak: boolean;
  jobs: { id: string; title: string; place: string; status: string }[];
};

export type BoardJob = {
  id: string;
  title: string;
  client: string | null;
  place: string;
  status: string;
  startAt: string | null;
  crew: string[];
  /** STANDARD/ONE_OFF/ESTIMATE are field work; TASK, REMINDER, FOLLOWUP and
   *  EVENT are the office's own day. Both belong on a dispatch board — an
   *  overseer who is not shown today's reminders is being told the day is
   *  emptier than it is — but only the first kind is a VISIT, and the board
   *  called every row one. A reminder with no title rendered as the word
   *  "Visit", under a heading reading "Today's visits", inside a count
   *  labelled the same. Carrying the workflow lets the reader see which is
   *  which; `isFieldWork` below is what the counts are built from. */
  workflow: OccurrenceWorkflow;
  /** Thumbnails of what the crew actually photographed, newest first, on
   *  FINISHED field work only — populated when the caller asked for signed
   *  URLs (see `BoardScope.signedPhotoUrls`) and absent otherwise. */
  photos?: { id: string; url: string; takenAt: string }[];
};

/** FIELD WORK versus THE OFFICE'S OWN DAY — a partition of the whole
 *  `OccurrenceWorkflow` enum, declared here once and asserted exhaustive by
 *  `display-recovery-build-gate`.
 *
 *  Both halves belong on a dispatch board: an overseer who is not shown
 *  today's reminders is being told the day is emptier than it is. Only the
 *  first half is a VISIT, and only the first half is counted.
 *
 *  WHY A GATED PARTITION RATHER THAN ONE LIST. There was one list —
 *  `NON_JOB_WORKFLOWS`, four entries — and the enum had grown an eighth
 *  value, `ANNOUNCEMENT`, that was in neither it nor anyone's mind. So an
 *  announcement counted as completed field work on the PUBLIC wall, under a
 *  comment promising that "a client reading '9 scheduled' should be able to
 *  believe nine properties get visited". A single list cannot notice a value
 *  nobody added to it; two lists checked against the enum cannot miss one. */
const FIELD_WORK_WORKFLOWS: OccurrenceWorkflow[] = ["STANDARD", "ONE_OFF", "ESTIMATE"];
export const isFieldWork = (w: OccurrenceWorkflow) => FIELD_WORK_WORKFLOWS.includes(w);

/**
 * A PORTFOLIO NARROWING TO APPLY TO THIS BOARD, and the one knob the board
 * builder takes.
 *
 * The wall display passes nothing and is byte-identical to before. The
 * in-app Now tab passes the caller's narrowing, so a district lead — or
 * anyone who picked a portfolio from the header chip — sees their own
 * territory's day rather than the whole business's.
 *
 * IT REACHES THE OCCURRENCE QUERIES AND NOTHING ELSE, deliberately. A
 * visit belongs to a portfolio through its property; a vehicle, a piece of
 * equipment and a timeclock punch do not belong to one at all, and there is
 * no honest way to narrow them. So the job list and everything derived from
 * it narrow, and those three panels stay business-wide — which is why
 * `NowTab` labels them as such rather than letting the reader assume the
 * whole screen moved. Inventing a narrowing for them would be worse than
 * not having one: a lensed board would under-report who is out.
 *
 * Built by the ROUTE with `occurrencePortfolioWhere`, not here — this module
 * knows nothing about a principal, and the shape it wants is already a
 * solved problem one layer up.
 */
export type BoardScope = {
  /** A `where` fragment rooted on JobOccurrence. Empty/absent = unfiltered. */
  occurrenceWhere?: Record<string, unknown>;
  /**
   * Attach presigned R2 thumbnails to each finished visit (`BoardJob.photos`).
   * OFF by default, and the wall display must leave it off.
   *
   * A paired screen already has a photo path: `/public/display/photo/:id`,
   * which re-checks the token, the screen's mode, revocation, the photo's
   * opt-out and whether the visit is finished — on every single image. A
   * presigned URL answers to none of that. It is a bearer credential good for
   * an hour to anyone who reads it, and it cannot be revoked by unpairing the
   * screen it was sent to. Handing those to a TV in a shop would trade five
   * live checks for a URL that outlives the device's authorisation, so the
   * display keeps the route and only the signed-in board gets these.
   */
  signedPhotoUrls?: boolean;
};

/**
 * THE BACK-OFFICE BOARD AS THE APP SERVES IT.
 *
 * TWO FIELDS ARE DROPPED. `mode` has nothing to discriminate — this
 * endpoint has one payload. `photos` is unusable here: every URL points at
 * `/api/public/display/photo/:id`, which requires a DISPLAY token and 401s
 * for a signed-in user, so shipping them would render as a row of broken
 * tiles.
 *
 * TWO MORE ARE OPTIONAL, AND THAT IS A CAPABILITY, NOT A LOADING STATE.
 * Who is on the clock is attendance, which is `time.view` — a rung the
 * board's own guard (`schedule.view-all`) does not imply. The route omits
 * both clock fields for a caller without it, and filters the matching
 * `not_clocked_in` row out of `attention`, which carries the same names in
 * its `detail`.
 *
 * WITHHELD ON THE SERVER, not hidden in the UI. A panel the browser
 * declines to draw over data the server already sent is not a gate: the
 * payload is one `curl` away. The web type keeps these optional so the tab
 * can say "you cannot see this" rather than drawing an empty panel that
 * reads as "nobody is working" — those two must never look alike.
 */
export type NowBoard = Omit<
  PrivateBoard,
  "mode" | "photos" | "onTheClock" | "assignedNotClockedIn"
> &
  Partial<Pick<PrivateBoard, "onTheClock" | "assignedNotClockedIn">>;

export type PrivateBoard = {
  mode: "PRIVATE";
  generatedAt: string;
  dateKey: string;
  onTheClock: BoardWorker[];
  /** Workers with work assigned today who have NOT clocked in. The clock and
   *  the job board disagree constantly in real use, and the disagreement is
   *  usually the most useful thing on the screen. */
  assignedNotClockedIn: { id: string; name: string; jobs: number }[];
  jobs: BoardJob[];
  /** Out right now, both of which move through the day — which is what makes
   *  them worth a panel on a board that refreshes. "In use" is an OPEN record
   *  in each case: a mileage entry with no end, a checkout with no release. */
  vehiclesOut: { id: string; name: string; driver: string; since: string }[];
  equipmentOut: { id: string; name: string; holder: string }[];
  counts: { done: number; inProgress: number; remaining: number; total: number };
  attention: { kind: string; label: string; detail: string }[];
  /** TODAY'S finished work only — not the public wall's trailing week. Same
   *  shape as the public board's so one tile component serves both.
   *  DISPLAY-TOKEN URLs: only a paired screen can fetch these. */
  photos: { id: string; url: string; takenAt: string }[];
  /**
   * THE LATEST PHOTOS AS ONE STRIP, newest first, across every job and
   * ANY day — with URLs a signed-in caller can actually fetch and the
   * context a cross-job viewer needs to say whose lawn it is looking at.
   * Populated only when `BoardScope.signedPhotoUrls` is set, so a wall
   * display never receives it.
   *
   * NOT bounded by today, unlike everything else on this board, and that
   * is the point: it shipped today-bounded and said "no photos yet today"
   * on an afternoon when yesterday's were the newest work in the system.
   * Distinct from `BoardJob.photos`, which answers "what did THIS visit,
   * today, look like" and is capped per visit.
   */
  recentPhotos?: {
    id: string;
    url: string;
    takenAt: string;
    /** So a tile can open the visit it came from. */
    occurrenceId: string;
    client: string | null;
    place: string;
  }[];
  /** WHICH DAY `recentPhotos` settled on. The panel must say so out loud —
   *  a strip of yesterday's work under a heading that implies this morning
   *  is a quieter version of the bug this fallback exists to fix. */
  recentPhotosDay?: "today" | "yesterday" | "none";
  weather: BoardWeather;
};

export type PublicBoard = {
  mode: "PUBLIC";
  generatedAt: string;
  /** Today, live. The week/month figures barely move, so a board built only
   *  from those looks identical hour to hour and the polling has nothing to
   *  show. These three change as the day is worked. */
  today: { scheduled: number; inProgress: number; completed: number };
  completed: { today: number; week: number; month: number; quarter: number; year: number };
  photos: { id: string; url: string; takenAt: string }[];
  promotions: {
    id: string; headline: string; body: string | null; url: string | null;
    /** The campaign's own artwork, cover first. Empty for a text-only promo,
     *  which the board still shows — it just has nothing to illustrate. */
    photos: { id: string; url: string }[];
    /** The individual services this campaign is selling, in the operator's
     *  order. This is what the board pages through; the campaign headline is
     *  the cover, these are the contents. */
    items: {
      id: string; title: string; body: string;
      photo: { id: string; url: string } | null;
    }[];
  }[];
  company: { name: string | null; phone: string | null; email: string | null; serviceArea: string | null };
  weather: BoardWeather;
};

/** Statuses that mean "this visit is finished as far as the field is
 *  concerned". PENDING_PAYMENT is work done — it is a money state, not a
 *  field state, and a board that showed it as outstanding would have the crew
 *  chasing a job they already finished. */
const DONE_STATUSES = ["COMPLETED", "PENDING_PAYMENT", "CLOSED"] as const;

/** Ceiling on the recent-photos strip's pool (today plus, if today is
 *  empty, yesterday). Deep enough to page through a real day's work,
 *  shallow enough that the payload stays a strip rather than an archive. */
const LATEST_PHOTO_POOL = 120;

/** NEVER OVERDUE — mirrored, value for value, from `NEVER_OVERDUE_STATUSES`
 *  in `apps/web/src/lib/overdueRule.ts`, which is the app's canonical answer
 *  to "is this overdue" and the rule behind the Job Overdue header alert and
 *  the Jobs filter this board's count sends you to.
 *
 *  WRITTEN AS AN EXCLUSION BECAUSE THE RULE IS. An inclusion list that
 *  merely looked close is what was here — `[SCHEDULED, IN_PROGRESS, PAUSED]`
 *  — and it differed by one status nobody had thought about:
 *  PROPOSAL_SUBMITTED. An estimate sent to a client and never resolved is
 *  overdue by the canonical rule and was not by this one, so the board said
 *  6 and its own destination listed 7. Being independently reasonable is not
 *  a defence for a number you can click; it has to count the rows the other
 *  screen will show. Agreement is checked by `mirror-types-build-gate`.
 *
 *  Note this is NOT `OFF_BOARD_STATUSES`. That one answers "may this appear
 *  in today's visit list", where a sales proposal genuinely does not belong.
 *  This answers "did we fail to finish this", where it does. */
const NEVER_OVERDUE_STATUSES = [
  "COMPLETED",
  "CLOSED",
  "ARCHIVED",
  "ACCEPTED",
  "REJECTED",
  "CANCELED",
  "STREAM_PAUSED",
  "PENDING_PAYMENT",
] as const;
const ACTIVE_STATUSES = ["IN_PROGRESS", "PAUSED"] as const;

/** The public counts are about WORK, so internal workflow rows — a reminder, a
 *  task, a follow-up — must not inflate them. A client reading "9 scheduled"
 *  should be able to believe nine properties get visited.
 *
 *  The other half of the partition declared above. `ANNOUNCEMENT` was missing
 *  from this list while the enum had it, so announcements counted as work on
 *  the public wall; the gate now fails the build if the two lists do not
 *  cover the enum exactly once each. */
const NON_JOB_WORKFLOWS: OccurrenceWorkflow[] = ["TASK", "REMINDER", "FOLLOWUP", "EVENT", "ANNOUNCEMENT"];
const NON_JOB_WORKFLOW_EXCLUSION = { workflow: { notIn: NON_JOB_WORKFLOWS } };

/** FINISHED FIELD WORK IN A WINDOW — the one filter every "work completed"
 *  figure on the public board is built from.
 *
 *  A function rather than five `where` clauses on purpose. The five running
 *  totals and the two today-counts beside them have to agree about what
 *  counts as work, and when they were written out by hand they did not: the
 *  totals were missing the workflow exclusion and their upper bound. Numbers
 *  that sit side by side on a wall must be produced by the same rule, because
 *  nothing about looking at them reveals that they were not. */
const doneWorkBetween = (from: Date, to: Date) => ({
  startAt: { gte: from, lte: to },
  status: { in: [...DONE_STATUSES] },
  ...NON_JOB_WORKFLOW_EXCLUSION,
});

/** Never on a board: cancelled, archived, the estimate-proposal states —
 *  which are sales workflow rather than field work — and STREAM_PAUSED.
 *
 *  STREAM_PAUSED is the one that is easy to miss, because a held stream KEEPS
 *  its occurrence sitting on its original date rather than moving or deleting
 *  it (see the field comment on `JobOccurrence.streamPausedAt`: "that keeps
 *  the visit in place"). So a visit held in, say, October is still dated
 *  today-ish and still carries its assignees, and an exclusion list that
 *  forgets it lets the whole board treat deliberately-held work as work due
 *  now. On the private board that read as: the visit listed under "Still to
 *  do", counted in "Left" and "Visits today", its assignees listed as "has
 *  work today, not clocked in", and an amber "2 not clocked in" alert naming
 *  two people who had nothing to turn up for. The schema states the contract
 *  this list is implementing — "When status = STREAM_PAUSED: worker feeds
 *  hide the row (no dispatch)" — and the private board IS the dispatch board.
 *
 *  Note the sibling overdue query is written as an INCLUSION list and was
 *  therefore right all along; that asymmetry is why this went unnoticed. Both
 *  shapes are now gated per-query in display-recovery-build-gate. */
const OFF_BOARD_STATUSES = [
  "CANCELED",
  "ARCHIVED",
  "REJECTED",
  "PROPOSAL_SUBMITTED",
  "STREAM_PAUSED",
] as const;

export async function buildPrivateBoard(scope: BoardScope = {}): Promise<PrivateBoard> {
  const dateKey = etToday();
  const dayStart = etMidnight(dateKey);
  const dayEnd = etEndOfDay(dateKey);

  const [workdays, occurrences, overdue, vehicleTrips, checkouts, weather, todayPhotos, latestPhotos] = await Promise.all([
    prisma.workerWorkday.findMany({
      where: { workdayDate: dateKey, endedAt: null },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, displayName: true } },
      },
      orderBy: { startedAt: "asc" },
    }),
    prisma.jobOccurrence.findMany({
      // NARROWED, when the caller asked for a narrowing. `withPortfolio`
      // composes via AND rather than spreading, so it cannot collide with
      // the two keys already here — see its own note on why that matters.
      where: withPortfolio<Prisma.JobOccurrenceWhereInput>(
        {
          startAt: { gte: dayStart, lte: dayEnd },
          status: { notIn: [...OFF_BOARD_STATUSES] },
        },
        scope.occurrenceWhere ?? {},
      ),
      include: {
        job: {
          select: {
            property: { select: { street1: true, city: true, client: { select: { displayName: true } } } },
          },
        },
        assignees: {
          include: {
            user: { select: { id: true, firstName: true, lastName: true, displayName: true } },
          },
        },
      },
      orderBy: [{ startAt: "asc" }],
    }),
    // Anything scheduled before today that never finished. This is the queue
    // that actually costs money to ignore.
    //
    // SIXTY DAYS, AND SPLIT BY WORKFLOW — both to agree with the rest of the
    // app rather than to be interesting.
    //
    // The window was 30 while `applyOverdue` in JobsTab — where this count
    // SENDS you — looks back 60. A number you can click has to count the
    // same rows its destination will show, or the click is a small betrayal:
    // press "4 overdue", land on six.
    //
    // The split is the same one `src/lib/overdueRule.ts` makes on the web and
    // for the same reason. That rule is the app's canonical answer to "is
    // this overdue", and it yields TWO queues: "Job Overdue" for work at a
    // property (STANDARD/ONE_OFF/ESTIMATE) and "Activities Overdue" for
    // things the business owes itself (TASK/REMINDER/FOLLOWUP/EVENT). They
    // have separate alerts, separate filters and separate fixes everywhere
    // else. This board was quietly adding them together: 31 here against a
    // header alert reading 22, with no way to see which rows made up the
    // difference. `status` already excludes PENDING_PAYMENT and
    // STREAM_PAUSED, which is what that rule's NEVER_OVERDUE set does.
    prisma.jobOccurrence.findMany({
      where: withPortfolio<Prisma.JobOccurrenceWhereInput>(
        {
          startAt: { gte: etMidnight(etAddDays(dateKey, -60)), lt: dayStart },
          status: { notIn: [...NEVER_OVERDUE_STATUSES] },
        },
        scope.occurrenceWhere ?? {},
      ),
      select: { id: true, workflow: true },
    }),
    // A vehicle is "in use" while its mileage entry is still open — the driver
    // started a trip and has not closed it.
    prisma.mileageEntry.findMany({
      where: { endedAt: null },
      orderBy: { startedAt: "asc" },
      select: {
        id: true,
        startedAt: true,
        vehicle: { select: { displayName: true } },
        driver: { select: { firstName: true, lastName: true, displayName: true } },
      },
    }),
    // Same shape for equipment: checked out and not yet released.
    prisma.checkout.findMany({
      where: { releasedAt: null },
      orderBy: { checkedOutAt: "asc" },
      take: 12,
      select: {
        id: true,
        equipment: { select: { type: true, brand: true, model: true, shortDesc: true } },
        user: { select: { firstName: true, lastName: true, displayName: true } },
      },
    }),
    buildBoardWeather(),
    // TODAY'S PHOTOS ONLY. The public wall trails seven days because it is
    // ambient and wants depth; the back office is a board about this shift,
    // and a photo from Tuesday sitting on it reads as something that just
    // came in.
    //
    // Same two filters as the public wall, and they are not optional here
    // either: /public/display/photo/:photoId refuses a hidden photo, and one
    // whose visit is not finished, for EVERY token whatever its mode. A
    // private board that selected more broadly would emit URLs that 404 and
    // render as a row of broken tiles.
    prisma.jobOccurrencePhoto.findMany({
      where: {
        hiddenFromPublicAt: null,
        occurrence: withPortfolio<Prisma.JobOccurrenceWhereInput>(
          {
            status: { in: [...DONE_STATUSES] },
            startAt: { gte: dayStart, lte: dayEnd },
            ...NON_JOB_WORKFLOW_EXCLUSION,
          },
          scope.occurrenceWhere ?? {},
        ),
      },
      orderBy: { createdAt: "desc" },
      // A strip, not a wall. It shows what today looked like at a glance and
      // is deliberately shallower than the public pool's 300.
      // DEEP ENOUGH TO BE "ALL OF THEM", for the signed-in board's viewer.
      //
      // 40 was right when this fed one flat strip. It is not enough now that
      // the rows group by visit and the viewer opens on a whole visit: a
      // busy day would silently truncate the last visits' photos, and a
      // viewer that says 3 when there were 9 is worse than no viewer.
      // Production's heaviest visit carries 14 photos (median 3), so
      // `PHOTOS_PER_VISIT` of 16 is every real one with headroom, and 240 is
      // a day of those. Both are caps against pathology, not budgets.
      take: 240,
      // `occurrenceId` so the strip can be regrouped onto the visit each
      // photo came from, and `r2Key` so a signed-in caller can be given a
      // URL it can actually fetch. Neither leaves the server unless
      // `signedPhotoUrls` is set.
      //
      // The client and place ride along for the FLAT strip's sake. On a
      // per-visit row the photo's job is obvious from the row above it; in
      // a viewer that pages across every job of the day it is not, and an
      // unlabelled lawn is indistinguishable from any other lawn.
      select: {
        id: true,
        createdAt: true,
        occurrenceId: true,
        r2Key: true,
        occurrence: {
          select: {
            job: {
              select: {
                property: {
                  select: {
                    street1: true,
                    city: true,
                    client: { select: { displayName: true } },
                  },
                },
              },
            },
          },
        },
      },
    }),
    // TODAY'S PHOTOS, FALLING BACK TO YESTERDAY'S — a SEPARATE query from
    // the per-visit one above, and anchored differently.
    //
    // It shipped sharing that query and was wrong in production on day
    // one: the board said "No photos yet today" on an afternoon when the
    // newest work photos were a day old and plainly visible to the
    // customer. Both statements were true; only one was useful.
    //
    // TWO DIFFERENCES FROM THE ROWS' QUERY, both deliberate:
    //
    //  1. Anchored on when the PHOTO WAS TAKEN, not on the visit's
    //     scheduled date. A visit booked last week and finished this
    //     morning was photographed today, and "what happened today" means
    //     the former. The rows anchor on the visit date because a row IS a
    //     visit on today's board.
    //  2. Reaches back one day. A business that does not finish a job
    //     every single day — ours does not, especially in winter — has an
    //     empty strip on most days under a today-only filter.
    //
    // ONE DAY AND NO FURTHER, by instruction, and the payload says which
    // day it settled on so the panel can label it rather than passing
    // yesterday's work off as this morning's. Anything older is not "what
    // is happening"; that is what the Jobs tab is for.
    prisma.jobOccurrencePhoto.findMany({
      where: {
        hiddenFromPublicAt: null,
        createdAt: { gte: etMidnight(etAddDays(dateKey, -1)), lte: dayEnd },
        occurrence: withPortfolio<Prisma.JobOccurrenceWhereInput>(
          { status: { in: [...DONE_STATUSES] }, ...NON_JOB_WORKFLOW_EXCLUSION },
          scope.occurrenceWhere ?? {},
        ),
      },
      orderBy: { createdAt: "desc" },
      take: LATEST_PHOTO_POOL,
      select: {
        id: true,
        createdAt: true,
        occurrenceId: true,
        r2Key: true,
        occurrence: {
          select: {
            job: {
              select: {
                property: {
                  select: {
                    street1: true,
                    city: true,
                    client: { select: { displayName: true } },
                  },
                },
              },
            },
          },
        },
      },
    }),
  ]);

  // PER-VISIT PHOTOS, for the signed-in board only.
  //
  // THE WHOLE VISIT, not a preview of it. The row shows the first few, but
  // the viewer behind them opens on the lot, and it must not have to go back
  // to the server to do that: the one endpoint that would serve the rest
  // (`GET /occurrences/:id/photos`) is guarded on `schedule.contribute`,
  // which the read-only oversight tier does not hold — so a board built on a
  // second fetch would quietly show that tier three photos and no way to the
  // others. This board's own guard already covers the whole book, so the
  // honest thing is to send them with the row.
  //
  // Presigning is local HMAC, not a round trip, so the count costs no I/O —
  // only payload, which is why the caps above exist at all.
  const PHOTOS_PER_VISIT = 16;
  const photosByOccurrence = new Map<string, { id: string; url: string; takenAt: string }[]>();
  let recentPhotos: PrivateBoard["recentPhotos"];
  let recentPhotosDay: PrivateBoard["recentPhotosDay"];
  if (scope.signedPhotoUrls) {
    // SIGN EACH PHOTO ONCE, then build both shapes from the same URLs.
    //
    // The same photo appears twice on this board on purpose — once on the
    // visit it belongs to, once in the day's strip — and they are different
    // questions ("what did this visit look like" / "what has the company
    // been doing today"). They are not two sets, though, and signing the
    // same key twice would be two different URLs for one image: two cache
    // entries in the browser, two downloads, and a viewer that re-fetches a
    // picture already on screen.
    // The two pools overlap heavily — today's photos are usually also the
    // latest ones — so sign the UNION by photo id. Same reason as before:
    // two signatures of one key are two URLs for one image, which is two
    // cache entries and two downloads of a picture already on screen.
    const urlById = new Map<string, string>();
    for (const ph of [...todayPhotos, ...latestPhotos]) {
      if (urlById.has(ph.id)) continue;
      urlById.set(ph.id, await getDownloadUrl(ph.r2Key));
    }

    for (const p of todayPhotos) {
      const list = photosByOccurrence.get(p.occurrenceId) ?? [];
      if (list.length >= PHOTOS_PER_VISIT) continue;
      list.push({ id: p.id, url: urlById.get(p.id)!, takenAt: p.createdAt.toISOString() });
      photosByOccurrence.set(p.occurrenceId, list);
    }

    // TODAY IF THERE IS ANY, ELSE YESTERDAY — never a mix of the two.
    //
    // A strip blending both would be the worst of the options: the reader
    // cannot tell which pictures are from this morning without opening
    // each one, and "3 photos" over two days answers no question anybody
    // asked. So it is one day or the other, and `recentPhotosDay` says
    // which so the panel can label it.
    //
    // The partition is done HERE rather than in SQL because it takes a
    // second query to discover that today is empty, and the two days
    // together are one cheap read.
    const todaysCutoff = dayStart;
    const fromToday = latestPhotos.filter((ph) => ph.createdAt >= todaysCutoff);
    const chosen = fromToday.length > 0 ? fromToday : latestPhotos;
    recentPhotosDay = fromToday.length > 0 ? "today" : chosen.length > 0 ? "yesterday" : "none";

    // Not capped per visit the way the rows are: this is the "what has the
    // crew been photographing" view, and a visit photographed twenty times
    // is exactly what an overseer would want to page through.
    recentPhotos = chosen.map((p) => ({
      id: p.id,
      url: urlById.get(p.id)!,
      takenAt: p.createdAt.toISOString(),
      occurrenceId: p.occurrenceId,
      client: p.occurrence?.job?.property?.client?.displayName ?? null,
      place: shortPlace(p.occurrence?.job?.property),
    }));
  }

  const titleOf = (o: (typeof occurrences)[number]) =>
    (o.title ?? "").trim() || (o.jobType ?? "").trim() || "Visit";
  const placeOf = (o: (typeof occurrences)[number]) => shortPlace(o.job?.property);

  const jobs: BoardJob[] = occurrences.map((o) => {
    const photos = photosByOccurrence.get(o.id);
    return {
      id: o.id,
      title: titleOf(o),
      client: o.job?.property?.client?.displayName ?? null,
      place: placeOf(o),
      status: o.status,
      startAt: o.startAt ? o.startAt.toISOString() : null,
      crew: o.assignees.map((a) => shortPersonName(a.user)),
      workflow: o.workflow,
      ...(photos ? { photos } : {}),
    };
  });

  // Jobs per worker, so the clock rows can say what each person is actually on.
  const jobsByUser = new Map<string, BoardJob[]>();
  for (const o of occurrences) {
    for (const a of o.assignees) {
      const list = jobsByUser.get(a.userId) ?? [];
      list.push({
        id: o.id,
        title: titleOf(o),
        client: o.job?.property?.client?.displayName ?? null,
        place: placeOf(o),
        status: o.status,
        startAt: o.startAt ? o.startAt.toISOString() : null,
        crew: [],
        workflow: o.workflow,
      });
      jobsByUser.set(a.userId, list);
    }
  }

  const onTheClock: BoardWorker[] = workdays.map((w) => ({
    id: w.userId,
    name: shortPersonName(w.user),
    clockedInAt: w.startedAt.toISOString(),
    onBreak: w.pausedAt != null,
    jobs: (jobsByUser.get(w.userId) ?? [])
      .filter((j) => !DONE_STATUSES.includes(j.status as any))
      .map((j) => ({ id: j.id, title: j.title, place: j.place, status: j.status })),
  }));

  // The other half of the truth: assigned work with nobody on the clock.
  const clockedInIds = new Set(workdays.map((w) => w.userId));
  const assignedNotClockedIn = [...jobsByUser.entries()]
    .filter(([userId]) => !clockedInIds.has(userId))
    .map(([userId, list]) => {
      const assignee = occurrences
        .flatMap((o) => o.assignees)
        .find((a) => a.userId === userId);
      return {
        id: userId,
        name: assignee ? shortPersonName(assignee.user) : "Unknown",
        jobs: list.filter((j) => !DONE_STATUSES.includes(j.status as any)).length,
      };
    })
    .filter((r) => r.jobs > 0);

  // COUNTED OVER FIELD WORK ONLY, while `jobs` above still carries every row.
  //
  // The tiles say "Visits today", and a reminder is not a visit. Keeping both
  // in `jobs` and counting one of them is deliberate: the reader sees the
  // whole day, and the number means what it says. The three tiles and the
  // total are drawn from this one array so they cannot disagree with each
  // other, or with the panel below them that partitions the same set.
  const visits = jobs.filter((j) => isFieldWork(j.workflow));
  const done = visits.filter((j) => DONE_STATUSES.includes(j.status as any)).length;
  const inProgress = visits.filter((j) => ACTIVE_STATUSES.includes(j.status as any)).length;

  // Nobody assigned, and it is real work. An unclaimed REMINDER is not a
  // staffing problem, and alerting on one trains people to ignore the strip.
  const unclaimed = occurrences.filter(
    (o) => o.status === "SCHEDULED" && o.assignees.length === 0 && isFieldWork(o.workflow),
  ).length;

  // Usually empty, and that is the point — an alert strip that is blank most
  // days is one people actually look at when it lights up.
  const attention: PrivateBoard["attention"] = [];
  if (unclaimed > 0) {
    attention.push({
      kind: "unclaimed",
      label: `${unclaimed} unclaimed`,
      detail: unclaimed === 1 ? "a visit today has nobody on it" : "visits today with nobody on them",
    });
  }
  // TWO QUEUES, NAMED AS SUCH — see the note on the query above. Each row
  // is something a reader can act on, and each has its own filter waiting at
  // the other end, so they must not be added together here.
  const overdueJobs = overdue.filter((o) => isFieldWork(o.workflow));
  const overdueActivities = overdue.filter((o) => !isFieldWork(o.workflow));
  if (overdueJobs.length > 0) {
    attention.push({
      kind: "overdue",
      label: `${overdueJobs.length} overdue`,
      detail: "scheduled before today and never finished",
    });
  }
  if (overdueActivities.length > 0) {
    attention.push({
      kind: "activities_overdue",
      label: `${overdueActivities.length} ${overdueActivities.length === 1 ? "activity" : "activities"} overdue`,
      detail: "a task, reminder or follow-up whose date has passed",
    });
  }
  if (assignedNotClockedIn.length > 0) {
    attention.push({
      kind: "not_clocked_in",
      label: `${assignedNotClockedIn.length} not clocked in`,
      detail: assignedNotClockedIn.map((r) => r.name).join(", "),
    });
  }

  return {
    mode: "PRIVATE",
    generatedAt: new Date().toISOString(),
    dateKey,
    onTheClock,
    assignedNotClockedIn,
    jobs,
    vehiclesOut: vehicleTrips.map((t) => ({
      id: t.id,
      name: t.vehicle?.displayName ?? "Vehicle",
      driver: t.driver ? shortPersonName(t.driver) : "Unknown",
      since: t.startedAt.toISOString(),
    })),
    equipmentOut: checkouts.map((c) => ({
      id: c.id,
      // Equipment has no single name column — a readable label is assembled
      // from whichever of these it actually has.
      name:
        [c.equipment?.shortDesc, c.equipment?.brand, c.equipment?.model, c.equipment?.type]
          .map((x) => (x ?? "").trim())
          .find(Boolean) ?? "Equipment",
      holder: c.user ? shortPersonName(c.user) : "Unknown",
    })),
    counts: { done, inProgress, remaining: visits.length - done - inProgress, total: visits.length },
    // STILL 40, deliberately. The query behind it got deeper so the
    // signed-in board can hand a whole visit to its viewer; this flat strip
    // is the WALL's, and the wall wants a glance, not a day's archive.
    // Ordering is `createdAt desc`, so these are the same 40 newest photos
    // the wall was getting before the take changed.
    photos: todayPhotos.slice(0, 40).map((p) => ({
      id: p.id,
      url: `/api/public/display/photo/${p.id}`,
      takenAt: p.createdAt.toISOString(),
    })),
    ...(recentPhotos ? { recentPhotos, recentPhotosDay } : {}),
    attention,
    weather,
  };
}

/** WHO IS WORKING IS NOT ON THIS BOARD.
 *
 *  The waiting-room screen used to lead with an "Out today" panel listing the
 *  crew's first names. It was the one thing on the public board that named a
 *  person, and it is gone — along with the workday query behind it, so the
 *  names are no longer read, let alone sent. A field the client does not
 *  render is still a field on the wire, and this screen's payload travels to a
 *  device sitting in a room full of strangers.
 *
 *  The private board still shows who is on the clock. That one is in the back
 *  office, and that is the whole difference between the two. */
export async function buildPublicBoard(): Promise<PublicBoard> {
  const dateKey = etToday();
  const dayStart = etMidnight(dateKey);
  // TRAILING windows — today, plus the period behind it — not calendar periods.
  //
  // These were calendar-to-date for a while and it was wrong on a wall. The
  // board was read on a MONDAY and "this week" said 0, because a Monday-start
  // calendar week had begun that morning and a full weekend of finished work
  // had just dropped into "last week". A board that reports zero on the
  // morning after a busy weekend is worse than one that reports nothing.
  //
  // The same reasoning applies on the 1st of a month, the 1st of a quarter and
  // the 1st of January — three more days a year where a calendar window resets
  // to almost nothing while the crews have plainly been working.
  //
  // NOTE FOR ANYONE TEMPTED TO ALIGN THESE WITH THE EXPORTS: don't. Exports
  // and Reconcile deliberately use the CALENDAR week (Mon-Sun) because they
  // close a period for payroll. This board answers "how much have we been
  // getting done lately", which is a trailing question. Same words, different
  // jobs.
  //
  // Months are stepped as whole months rather than 30/90/365 days so the
  // window does not drift against the calendar across a year.
  const weekStart = etMidnight(etAddDays(dateKey, -6)); // today + the 6 before = 7 days
  const monthStart = etMidnight(etAddMonths(dateKey, -1));
  const quarterStart = etMidnight(etAddMonths(dateKey, -3));
  const yearStart = etMidnight(etAddMonths(dateKey, -12));

  const dayEnd = etEndOfDay(dateKey);
  const [
    doneToday, doneWeek, doneMonth, doneQuarter, doneYear,
    scheduledToday, inProgressToday, photos, promos, settings, weather,
  ] = await Promise.all([
    // ALL FIVE THROUGH ONE FILTER. They were five hand-written `where`
    // clauses, and every one of them had drifted from the two counts below:
    // no workflow exclusion, so completed reminders, tasks, follow-ups and
    // events were counted as work done, and no upper bound, so anything
    // finished but dated in the future counted too.
    //
    // The result sat on the public wall as "1 scheduled today" — jobs only —
    // beside a completed figure that also carried internal admin rows. The
    // rule those two counts follow is written out immediately below; these
    // five broke it silently because nobody reconciles a running total by eye.
    prisma.jobOccurrence.count({ where: doneWorkBetween(dayStart, dayEnd) }),
    prisma.jobOccurrence.count({ where: doneWorkBetween(weekStart, dayEnd) }),
    prisma.jobOccurrence.count({ where: doneWorkBetween(monthStart, dayEnd) }),
    prisma.jobOccurrence.count({ where: doneWorkBetween(quarterStart, dayEnd) }),
    prisma.jobOccurrence.count({ where: doneWorkBetween(yearStart, dayEnd) }),
    // Counts only — no client, no property, no address. A number cannot
    // identify anyone, which is why these are safe on a public screen when
    // the job list behind them is not.
    prisma.jobOccurrence.count({
      where: {
        startAt: { gte: dayStart, lte: dayEnd },
        status: "SCHEDULED",
        ...NON_JOB_WORKFLOW_EXCLUSION,
      },
    }),
    prisma.jobOccurrence.count({
      where: {
        startAt: { gte: dayStart, lte: dayEnd },
        status: { in: [...ACTIVE_STATUSES] },
        ...NON_JOB_WORKFLOW_EXCLUSION,
      },
    }),
    // Recent job photos, newest first, automatically — the same instinct as
    // the client-facing photo lists: show what is latest. Only photos someone
    // deliberately pulled down are excluded.
    //
    // Scoped to FINISHED work. A photo from a visit still in progress would
    // tell a waiting client roughly where the crews are right now, which is
    // the same thing the rest of the public board is careful not to say.
    prisma.jobOccurrencePhoto.findMany({
      where: {
        hiddenFromPublicAt: null,
        occurrence: {
          status: { in: [...DONE_STATUSES] },
          // Field work only, like every other figure on this board. A photo
          // attached to a completed reminder or an internal task is not a
          // picture of a lawn, and the waiting room is the wrong place to
          // find out what it is a picture of.
          ...NON_JOB_WORKFLOW_EXCLUSION,
        },
      },
      orderBy: { createdAt: "desc" },
      // A DEEP pool, because the wall cycles through it rather than showing a
      // fixed six. The payload carries ids and URLs only — the images
      // themselves are fetched lazily as each tile turns over, so depth costs
      // almost nothing until it is actually shown.
      //
      // 60 was too shallow: a single job can carry twenty photos, so sixty
      // newest could be three jobs and the wall would look like the company
      // only worked three properties.
      take: 300,
      select: { id: true, r2Key: true, createdAt: true, occurrenceId: true },
    }),
    prisma.promotion.findMany({
      // THE WALL IS A CHOICE, NOT A CONSEQUENCE OF BEING ACTIVE.
      //
      // This filtered on status alone, so every live campaign went up on a
      // screen in a room full of strangers whether or not it was written for
      // one — a promo aimed at a single client's invoice had no way to say
      // no. `external_display` is that way of saying no, and it lives in the
      // Promotions editor beside the invoice checkbox.
      where: {
        status: "ACTIVE",
        // EITHER SPELLING. `wall_display` was this value's first name and
        // rows still carry it until their next save; a board that matched
        // only the new string would quietly drop a campaign the operator had
        // already ticked.
        OR: [
          { displaySurfaces: { array_contains: ["external_display"] } },
          { displaySurfaces: { array_contains: ["wall_display"] } },
        ],
      },
      orderBy: { startAt: "desc" },
      take: 5,
      select: {
        id: true, title: true, content: true,
        landingPage: {
          select: {
            slug: true,
            // THE ACTUAL OFFERS. A campaign is one headline over a LIST of
            // services, and these rows are that list — "Overgrowth & Brush
            // Clearing", "Limb & Debris Hauling", each with its own words and
            // its own photograph. The board walked the campaign's invoice
            // artwork instead and showed the same sentence twice, which is
            // what a single cover image looks like when you mistake it for a
            // catalogue.
            items: {
              orderBy: { ordinal: "asc" },
              take: 8,
              select: {
                id: true,
                title: true,
                description: true,
                photos: { orderBy: { sortOrder: "asc" }, take: 1, select: { id: true } },
              },
            },
          },
        },
        // The campaign's own artwork. Same rows the invoice page draws on —
        // sortOrder 0 is the cover the operator chose, so the wall leads with
        // the same image a client sees on their invoice rather than picking
        // one of its own.
        invoicePhotos: { select: { id: true }, orderBy: { sortOrder: "asc" }, take: 6 },
      },
    }),
    prisma.setting.findMany({
      where: { key: { in: ["BUSINESS_NAME", "BUSINESS_PHONE", "BUSINESS_EMAIL", "BUSINESS_SERVICE_AREA"] } },
    }),
    buildBoardWeather(),
  ]);

  const setting = (k: string) => settings.find((s) => s.key === k)?.value ?? null;

  // The host a campaign's landing links should carry. Same resolution the
  // invoice surface uses, so a screen and a bill send people to the same
  // place rather than to two spellings of it.
  const promoSettings = await loadPromotionSettings();
  const promoBase = promoSettings.landingBaseUrl || promoSettings.baseUrl;

  // INTERLEAVED BY JOB, so consecutive tiles come from different properties.
  //
  // Depth alone does not fix variety: newest-first means one job that shot
  // twenty photos occupies the front of the queue, and the wall spends three
  // minutes on a single lawn before reaching anything else. Round-robin across
  // occurrences — one photo from each job in turn, then a second from each —
  // keeps every photo eligible (nothing is dropped) while spreading the jobs
  // across the rotation.
  //
  // Deterministic rather than shuffled: the wall works through the whole pool
  // predictably, and a display that reloads does not jump to a random place.
  const byOccurrence = new Map<string, typeof photos>();
  for (const p of photos) {
    const list = byOccurrence.get(p.occurrenceId) ?? [];
    list.push(p);
    byOccurrence.set(p.occurrenceId, list);
  }
  const queues = [...byOccurrence.values()];
  const interleaved: typeof photos = [];
  for (let round = 0; interleaved.length < photos.length; round++) {
    let tookAny = false;
    for (const q of queues) {
      if (round < q.length) {
        interleaved.push(q[round]);
        tookAny = true;
      }
    }
    if (!tookAny) break; // exhausted — cannot happen, but never loop forever
  }

  // Served through the API, not as presigned R2 links — the route strips EXIF
  // from the copy it hands over, and the URL dies with the display's token.
  // See /public/display/photo/:photoId.
  const photoUrls = interleaved.map((p) => ({
    id: p.id,
    url: `/api/public/display/photo/${p.id}`,
    takenAt: p.createdAt.toISOString(),
  }));

  return {
    mode: "PUBLIC",
    generatedAt: new Date().toISOString(),
    today: { scheduled: scheduledToday, inProgress: inProgressToday, completed: doneToday },
    completed: {
      today: doneToday, week: doneWeek, month: doneMonth,
      quarter: doneQuarter, year: doneYear,
    },
    photos: photoUrls,
    // THE CUSTOMER-FACING COPY, not the operator's note.
    //
    // `description` is how the campaign is labelled INSIDE the app — the
    // seeded one reads "Piggyback fall/winter service promo. Points at the
    // in-app landing page ... so you can exercise the click wrapper", which is
    // a note to whoever built it and was going up on the waiting-room wall.
    //
    // The real wording lives in `content`. `shared` is canonical, but a
    // campaign that only ever ships on one channel writes it there instead, so
    // resolve in the order that best suits a screen: the invoice page is the
    // other RENDERED surface, email is long-form, and SMS comes last because
    // it is written to 160 characters and reads clipped when given room.
    //
    // `title` is fine as a headline — "Fall Offers 2026" is customer-facing.
    // It is never used as the BODY, which is where the internal note lived.
    promotions: promos
      .map((p) => {
        const c = (p.content ?? {}) as Record<string, { headline?: string; body?: string } | undefined>;
        const pick = (k: string, f: "headline" | "body") => c[k]?.[f]?.trim() || "";
        const headline =
          pick("shared", "headline") ||
          pick("invoice_page", "headline") ||
          p.title?.trim() ||
          "";
        const body =
          pick("shared", "body") ||
          pick("invoice_page", "body") ||
          pick("email", "body") ||
          pick("sms", "body") ||
          "";
        return {
          id: p.id,
          headline,
          body: body || null,
          // `/motion/` was hardcoded here. That segment is only correct on
          // the marketing domain — buildLandingPageUrl picks it from the
          // host, and everywhere else the path is `/promotion/`. Harmless
          // while nothing rendered the link; wrong the moment anything did.
          url: p.landingPage?.slug
            ? buildLandingPageUrl(promoBase, p.landingPage.slug)
            : null,
          // Served through the API like every other image a display shows —
          // token-gated, metadata stripped, dead the moment the screen is
          // revoked. A presigned R2 link would outlive the display.
          photos: p.invoicePhotos.map((ph) => ({
            id: ph.id,
            url: `/api/public/display/promo-photo/${ph.id}`,
          })),
          items: (p.landingPage?.items ?? []).map((it) => ({
            id: it.id,
            title: it.title,
            body: it.description,
            photo: it.photos[0]
              ? { id: it.photos[0].id, url: `/api/public/display/promo-item-photo/${it.photos[0].id}` }
              : null,
          })),
        };
      })
      // No customer copy anywhere means the campaign has nothing to say on a
      // wall. Showing its internal label instead is exactly how the operator's
      // note reached the screen.
      .filter((p) => p.headline && p.body),
    company: {
      name: setting("BUSINESS_NAME"),
      phone: setting("BUSINESS_PHONE"),
      email: setting("BUSINESS_EMAIL"),
      serviceArea: setting("BUSINESS_SERVICE_AREA"),
    },
    weather,
  };
}
