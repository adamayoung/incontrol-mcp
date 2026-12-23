import type { Quantity } from '../jlr/types.js';

/**
 * JLR's published units are wrong or unclear for some signals, so each conversion checks that the
 * result is possible for a car. A reading that isn't comes back as `null`, never as a guess.
 */

const KM_PER_MILE = 1.609344;
const PSI_PER_KPA = 0.1450377;

/** Beyond what any car has driven, so a bigger odometer reading can't be in km. */
const MAX_ODOMETER_KM = 2_000_000;
/** Tyres run at roughly 180 to 350 kPa. JLR sends about 32750 when a wheel has no reading. */
const MAX_TYRE_KPA = 600;
/** Fuel tank sizes that make sense for a car, in litres. */
const MIN_TANK_LITRES = 25;
const MAX_TANK_LITRES = 120;

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function within(value: number | null, min: number, max: number): number | null {
  return value !== null && value >= min && value <= max ? value : null;
}

/** A distance JLR sends in km, as whole miles. `maxKm` keeps out JLR's all-ones "no value". */
export function miles(km: number | null, maxKm: number): number | null {
  const checked = within(km, 0, maxKm);
  return checked === null ? null : Math.round(checked / KM_PER_MILE);
}

/**
 * The odometer in miles. JLR's catalogue says km, but owners measured metres. A reading too big
 * for km is metres. A smaller one could be either (1,500,000 is 932 miles in metres), so it is
 * `null` rather than wrong by a factor of 1000.
 */
export function odometerMiles(raw: number | null): number | null {
  if (raw === null || raw <= MAX_ODOMETER_KM) return null;
  const km = raw / 1000;
  return km > MAX_ODOMETER_KM ? null : Math.floor(km / KM_PER_MILE);
}

/**
 * Tyre pressures in psi. Some models send hPa (2300) and some kPa (230). One car uses one unit,
 * so a single wheel above 1000 settles it for all four, which keeps a nearly flat tyre (900 hPa)
 * readable.
 */
export function tyrePressuresPsi<K extends string>(
  raw: Record<K, number | null>,
): Record<K, number | null> {
  const usable = (value: number | null) => within(value, 1, MAX_TYRE_KPA * 10);
  const isHpa = Object.values<number | null>(raw).some((value) => (usable(value) ?? 0) > 1000);
  const psi = (value: number | null): number | null => {
    const checked = usable(value);
    if (checked === null) return null;
    const kpa = within(isHpa ? checked / 10 : checked, 1, MAX_TYRE_KPA);
    return kpa === null ? null : round(kpa * PSI_PER_KPA, 1);
  };
  return Object.fromEntries(
    Object.entries<number | null>(raw).map(([wheel, value]) => [wheel, psi(value)]),
  ) as Record<K, number | null>;
}

/**
 * Fuel in litres. The catalogue says "litres x 10", while owners' cars sent plain litres. The
 * percentage decides: only one of the two gives a tank of a possible size.
 */
export function fuelLitres(raw: number | null, percent: number | null): number | null {
  if (raw === null || raw < 0) return null;
  if (percent === null || percent <= 0) return null;
  for (const litres of [raw, raw / 10]) {
    if (within((litres / percent) * 100, MIN_TANK_LITRES, MAX_TANK_LITRES) !== null) {
      return round(litres, 1);
    }
  }
  return null;
}

/** AdBlue in litres, sent as tenths. 511 is JLR's "no value". */
export function adBlueLitres(raw: number | null): number | null {
  const checked = within(raw, 0, 510);
  return checked === null ? null : round(checked / 10, 1);
}

export function percentage(raw: number | null): number | null {
  return within(raw, 0, 100);
}

/** 12 V battery voltage. The catalogue's 0 to 10 range is wrong: a healthy battery reads 12+. */
export function batteryVolts(raw: number | null): number | null {
  const checked = within(raw, 5, 17);
  return checked === null ? null : round(checked, 1);
}

/** 12 V charge. It reads 0 whenever the car is asleep, so 0 isn't a reading. */
export function batteryPercent(raw: number | null): number | null {
  return within(raw, 1, 100);
}

const KM_PER: Record<string, number> = { km: 1, mi: KM_PER_MILE, mile: KM_PER_MILE, m: 0.001 };
const KMH_PER: Record<string, number> = {
  'km/h': 1,
  kmh: 1,
  kph: 1,
  mph: KM_PER_MILE,
  'mi/h': KM_PER_MILE,
};
/** Faster than any of these cars goes, so distance and time don't belong together. */
const MAX_KMH = 300;

/** A reading in a known unit. JLR's documented unit is assumed where the label is missing. */
function converted(
  reading: Quantity | undefined,
  units: Record<string, number>,
  documented: string,
): number | null {
  const factor = units[(reading?.unit ?? documented).trim().toLowerCase()];
  return reading === undefined || factor === undefined ? null : reading.value * factor;
}

/**
 * A journey's distance in miles. JLR labels the odometer km while sending metres, so a distance
 * that would need an impossible speed is dropped, and so is one with no time to check it against.
 */
export function journeyMiles(
  distance: Quantity | undefined,
  minutes: number | null,
): number | null {
  const km = within(converted(distance, KM_PER, 'km'), 0, 5000);
  if (km === null || minutes === null) return null;
  // Times are to the second and distances rounded, so very short trips get a kilometre's grace.
  if (km > (minutes / 60) * MAX_KMH + 1) return null;
  return round(km / KM_PER_MILE, 1);
}

export function journeyMph(speed: Quantity | undefined): number | null {
  const kmh = within(converted(speed, KMH_PER, 'km/h'), 0, MAX_KMH);
  return kmh === null ? null : Math.round(kmh / KM_PER_MILE);
}

/** Fuel used, in litres. JLR's field also holds kWh for electric cars, so it must say litres. */
export function litresUsed(energy: Quantity | undefined): number | null {
  if (energy?.unit === undefined) return null;
  if (!/^(l|lit(re|er)s?)$/i.test(energy.unit.trim())) return null;
  const litres = within(energy.value, 0, 500);
  return litres === null ? null : round(litres, 1);
}
