import type { SignalSnapshot } from '../jlr/types.js';

/** Words JLR sends for "no reading". They mean the same as a missing signal. */
const NO_READING = new Set(['', '-1', 'UNKNOWN', 'NO MESSAGE', 'NO_BATTERY_INFO', 'NO_ALARM_INFO']);

/** What JLR may put in a word reading. Anything else isn't repeated in a tool result. */
const WORD = /^[\w .-]{1,64}$/;

/**
 * Checked readings from one JLR answer.
 *
 * Which signals a car sends differs by model and by what its owner has allowed, so a missing one
 * is ordinary: every reader answers `null` for it. A word that isn't in JLR's catalogue is also
 * `null`, and its signal's name is kept in `unrecognised` so the gap shows up.
 */
export class Signals {
  readonly #values = new Map<string, string | number | boolean>();
  readonly #times = new Map<string, string>();
  readonly #unrecognised = new Set<string>();
  /** When the car itself last reported, which can be hours before we asked JLR. */
  readonly reportedAt: string | null;

  constructor(snapshot: SignalSnapshot) {
    this.reportedAt = isoTime(snapshot.reportedAt ?? null);
    for (const [name, { value, timestamp }] of snapshot.signals) {
      // The VIN and plate identify the car: dropped here so no tool can pass them on.
      if (/\.(vin|licenseplate)$/i.test(name)) continue;
      this.#values.set(name, value);
      if (timestamp !== undefined) this.#times.set(name, timestamp);
    }
  }

  /** Names of the signals received with a value, never the values. */
  get names(): string[] {
    return [...this.#values.keys()].sort();
  }

  /** Names of signals read so far whose value we didn't understand. */
  get unrecognised(): string[] {
    return [...this.#unrecognised].sort();
  }

  markUnrecognised(name: string): void {
    this.#unrecognised.add(name);
  }

  /** A number, also when sent as text. */
  number(name: string): number | null {
    const value = this.#values.get(name);
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || NO_READING.has(value.trim().toUpperCase())) return null;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
    this.markUnrecognised(name);
    return null;
  }

  /** An upper-case word. Booleans read as TRUE and FALSE, which JLR sends as text. */
  word(name: string): string | null {
    const value = this.#values.get(name);
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (typeof value !== 'string') return null;
    const word = value.trim().toUpperCase();
    if (NO_READING.has(word)) return null;
    if (WORD.test(word)) return word;
    this.markUnrecognised(name);
    return null;
  }

  /** A yes/no reading spelled with the given words. */
  flag(name: string, yes: readonly string[], no: readonly string[]): boolean | null {
    const word = this.word(name);
    if (word === null) return null;
    if (yes.includes(word)) return true;
    if (no.includes(word)) return false;
    this.markUnrecognised(name);
    return null;
  }

  /** Text for people, such as a model name. */
  text(name: string): string | null {
    const value = this.#values.get(name);
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text === '' || text.length > 100 ? null : text;
  }

  /** When this one reading was taken, where JLR dates it separately. */
  takenAt(name: string): string | null {
    return isoTime(this.#times.get(name) ?? null);
  }
}

/** A JLR time as ISO 8601: ISO text over REST, epoch milliseconds as text on the stream. */
export function isoTime(value: string | number | null): string | null {
  if (value === null) return null;
  const epoch = Number(value);
  const time = Number.isFinite(epoch) ? epoch : Date.parse(String(value));
  // Before 2015 no car had this service: 0 or seconds, not a report time.
  if (!Number.isFinite(time) || time < Date.UTC(2015, 0) || time > Date.UTC(2100, 0)) return null;
  return new Date(time).toISOString();
}
