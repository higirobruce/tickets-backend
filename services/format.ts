const TZ = process.env.EVENT_TIMEZONE || "Africa/Bujumbura";

/** "Sun 25 Oct 2026, 17:00" in the event timezone. */
export function formatDateTime(value: any, locale = "en-GB") {
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString(locale, { timeZone: TZ, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).replace(",", "");
}

/** "2026-10-25 17:00" for spreadsheets. */
export function formatStamp(value: any) {
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** "Wed 2 Dec" (or "mer. 2 déc." in French) in the event timezone, for short messages. */
export function formatDay(value: any, locale = "en-GB") {
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString(locale, { timeZone: TZ, weekday: "short", day: "numeric", month: "short" }).replace(",", "");
}

/** "Wed 2 Dec, 18:00" (or "mer. 2 déc., 18:00" in French) in the event timezone, for short messages. */
export function formatDayTime(value: any, locale = "en-GB") {
  const d = new Date(value);
  if (isNaN(d.getTime())) return "";
  const time = new Intl.DateTimeFormat(locale, { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  return `${formatDay(value, locale)}, ${time}`;
}
