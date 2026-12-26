/** A calendar event for an option's expiry, with a reminder the day before: the last moment to sell it back. */
const stamp = (unix: number) => new Date(unix * 1000).toISOString().replace(/[-:]|\.\d{3}/g, "");
/** RFC 5545: commas, semicolons, backslashes and line ends are escaped. */
const text = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\n");

export function expiryEvent(o: { id: string; title: string; details: string; expiry: number }, now = Date.now() / 1000): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Ombrelle//Options//EN",
    "BEGIN:VEVENT",
    `UID:${o.id}@ombrelle.vercel.app`,
    `DTSTAMP:${stamp(now)}`,
    `DTSTART:${stamp(o.expiry)}`,
    `DTEND:${stamp(o.expiry + 900)}`,
    `SUMMARY:${text(o.title)}`,
    `DESCRIPTION:${text(o.details)}`,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${text(o.title)}`,
    "TRIGGER:-P1D",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
