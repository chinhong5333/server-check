import { formatServerUptime } from "../../shared/uptime";
import { intlLocale, perLocale, t } from "../i18n";
const DURATION_LABELS = {
  Day: ["{0} Day", "{0} Days"],
  Hour: ["{0} Hour", "{0} Hours"],
  Minute: ["{0} Minute", "{0} Minutes"],
  Second: ["{0} Second", "{0} Seconds"]
} as const;

export function durationLabel(value: number, unit: keyof typeof DURATION_LABELS): string {
  return t(DURATION_LABELS[unit][value === 1 ? 0 : 1], value);
}

/** Reported OS uptime in the page language. */
export function serverUptimeText(seconds: number | null | undefined): string {
  return formatServerUptime(seconds, durationLabel, t("Not Available"));
}

const SHORT_DURATION_LABELS = { Day: "{0}d", Hour: "{0}h", Minute: "{0}m", Second: "{0}s" } as const;

/** Time since a moment in its largest short unit (45s, 14m, 3h, 100d), for narrow phone cards. */
export function formatShortAge(value: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - value) / 1000));
  if (seconds < 60) return t(SHORT_DURATION_LABELS.Second, seconds);
  if (seconds < 3600) return t(SHORT_DURATION_LABELS.Minute, Math.floor(seconds / 60));
  if (seconds < 86400) return t(SHORT_DURATION_LABELS.Hour, Math.floor(seconds / 3600));
  return t(SHORT_DURATION_LABELS.Day, Math.floor(seconds / 86400));
}

/** Compact "As Of" moment: the time when it is today (6:52 PM), otherwise month and day (Sep 6). */
export function formatShortDate(value: number, now = Date.now()): string {
  const sameDay = new Date(value).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(intlLocale, sameDay ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" }).format(new Date(value));
}

/** Reported OS uptime in its two largest short units (56d 3h), or days only after a year (400d), so it stays on one line in an agent row. */
/** The two largest units of a duration in short form, such as "2d 17h" or "1h 5m"; used where only a few characters fit. */
export function shortDurationText(seconds: number): string {
  return formatServerUptime(Math.max(0, Math.floor(seconds)), (value, unit) => t(SHORT_DURATION_LABELS[unit], value), t("Not Available"), 2);
}

export function serverUptimeShortText(seconds: number | null | undefined): string {
  return formatServerUptime(seconds, (value, unit) => t(SHORT_DURATION_LABELS[unit], value), t("Not Available"),
    seconds != null && seconds >= 365 * 86_400 ? 1 : 2);
}

const compactNumber = perLocale(() => new Intl.NumberFormat(intlLocale, {
  notation: "compact",
  maximumFractionDigits: 1
}));

const integerNumber = perLocale(() => new Intl.NumberFormat(intlLocale, { maximumFractionDigits: 0 }));

function valid(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

export function utilizationFromAvailable(value: number | null | undefined): number | null {
  if (!valid(value)) return null;
  return Number((100 - value).toFixed(2));
}

export function availableFromUtilization(value: number): number {
  return Number((100 - value).toFixed(2));
}

export function formatPercent(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  const normalized = Object.is(value, -0) ? 0 : value;
  if (normalized !== 0 && Math.abs(normalized) < 0.01) return `${normalized < 0 ? "-" : ""}<0.01%`;
  return `${normalized.toLocaleString(intlLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2
  })}%`;
}

export function formatLoadAverage(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  return value.toLocaleString(intlLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Displays decimal gigabytes (1 GB = 1,000,000,000 bytes), with equal precision for both capacities. */
export function formatCapacityPair(used: number, total: number): string {
  const format = (bytes: number) => (bytes / 1024 ** 3).toLocaleString(intlLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${format(used)} GiB / ${format(total)} GiB`;
}

export function formatRatio(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  const normalized = Object.is(value, -0) ? 0 : value;
  if (normalized !== 0 && Math.abs(normalized) < 0.01) return `${normalized < 0 ? "-" : ""}<0.01x`;
  return `${normalized.toLocaleString(intlLocale, { maximumFractionDigits: 2 })}x`;
}

export function formatBytes(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  if (value === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const amount = value / 1024 ** index;
  return `${amount.toLocaleString(intlLocale, { maximumFractionDigits: amount >= 100 ? 0 : 1 })} ${units[index]}`;
}

export function formatLatency(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  if (value < 1000) return `${integerNumber().format(value)} ms`;
  return `${(value / 1000).toLocaleString(intlLocale, { maximumFractionDigits: 2 })} s`;
}

export function formatCount(value: number | null | undefined): string {
  if (!valid(value)) return "--";
  return Math.abs(value) >= 1000 ? compactNumber().format(value) : integerNumber().format(value);
}

export function formatIdentifierLabel(value: string): string {
  return t(value
    .replaceAll("_", " ")
    .replace(/\b[a-z]/g, (character) => character.toUpperCase()));
}

export function formatDateTime(value: number | null | undefined): string {
  if (!valid(value)) return t("Never");
  return new Intl.DateTimeFormat(intlLocale, {
    dateStyle: "medium",
    timeStyle: "medium"
  }).format(new Date(value));
}

/** Date and time without seconds, and with the year only when it is not this year: "Dec 15, 11:00 PM". */
export function formatCompactDateTime(value: number, now = Date.now()): string {
  const year = new Date(value).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" as const;
  return new Intl.DateTimeFormat(intlLocale, { year, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

const countryNames = perLocale(() => new Intl.DisplayNames([intlLocale], { type: "region" }));
/** Country name in the page language from a two-letter code. */
export function formatCountry(code: string): string {
  return countryNames().of(code) ?? code;
}

/** Clock time only, for deadlines that fall within the same day as the reading. */
export function formatTime(value: number | null | undefined): string {
  if (!valid(value)) return t("Never");
  return new Intl.DateTimeFormat(intlLocale, { timeStyle: "medium" }).format(new Date(value));
}

/** "45 seconds ago"; the narrow style ("45s ago") is for phone cards. */
export function formatRelativeTime(value: number | null | undefined, now = Date.now(), style: "long" | "narrow" = "long"): string {
  if (!valid(value)) return t("Never");
  const seconds = Math.round((value - now) / 1000);
  const formatter = new Intl.RelativeTimeFormat(intlLocale, { numeric: "auto", style });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}
