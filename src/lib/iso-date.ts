// The two shapes of date a content item carries, as text. Checked here, before the database is asked:
// the save function casts what it is given, and a cast that fails is an error with no field to name.

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`[T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)?`;
const TIMESTAMP = new RegExp(`^${DATE}(${TIME})?$`);
const PARTIAL = /^\d{4}(-(0[1-9]|1[0-2]))?$/;

/** A whole date, with or without a time of day: what the database reads as a moment. */
export function isTimestamp(value: string): boolean {
  const match = TIMESTAMP.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  // A day the month does not have rolls over into the next one.
  return year > 0 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** What a page may show as an item's date: a moment, or only a year or a year and month. */
export function isDisplayDate(value: string): boolean {
  return PARTIAL.test(value) || isTimestamp(value);
}
