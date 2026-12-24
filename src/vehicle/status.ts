import { type Signals, isoTime } from './signals.js';
import {
  adBlueLitres,
  batteryPercent,
  batteryVolts,
  fuelLitres,
  miles,
  odometerMiles,
  percentage,
  tyrePressuresPsi,
} from './units.js';

/**
 * JLR's "DriverSide" is the car's left in its own catalogue ("Front left door"), also on a
 * right-hand-drive car, so results name the side of the car, not the driver's.
 */
const DOORS = {
  frontLeft: 'Row1.DriverSide',
  frontRight: 'Row1.PassengerSide',
  rearLeft: 'Row2.DriverSide',
  rearRight: 'Row2.PassengerSide',
} as const;
type Corner = keyof typeof DOORS;
const CORNERS = Object.keys(DOORS) as Corner[];

const WHEELS: Record<Corner, string> = {
  frontLeft: 'Row1.Wheel.Left',
  frontRight: 'Row1.Wheel.Right',
  rearLeft: 'Row2.Wheel.Left',
  rearRight: 'Row2.Wheel.Right',
};

const OPEN = ['OPEN', 'TRUE'];
const CLOSED = ['CLOSED', 'FALSE'];
const LOCKED = ['LOCKED', 'TRUE'];
const UNLOCKED = ['UNLOCKED', 'FALSE'];

const ENGINE = 'Vehicle.Powertrain.CombustionEngine';
const FUEL = 'Vehicle.Powertrain.FuelSystem';
const BATTERY = 'Vehicle.LowVoltageBattery';

/** Splits named yes/no readings into three lists, so "not reported" can't pass for "fine". */
function sortReadings(readings: Record<string, boolean | null>) {
  const having = (wanted: boolean | null) =>
    Object.keys(readings).filter((name) => readings[name] === wanted);
  return { yes: having(true), no: having(false), notReported: having(null) };
}

export function securityFrom(signals: Signals) {
  const locks = Object.fromEntries(
    CORNERS.map((corner) => [
      corner,
      signals.flag(`Vehicle.Cabin.Door.${DOORS[corner]}.IsLocked`, LOCKED, UNLOCKED),
    ]),
  ) as Record<Corner, boolean | null>;

  const openings: Record<string, boolean | null> = {};
  for (const corner of CORNERS) {
    const door = `Vehicle.Cabin.Door.${DOORS[corner]}`;
    openings[`${corner}Door`] = signals.flag(`${door}.IsOpen`, OPEN, CLOSED);
    openings[`${corner}Window`] = signals.flag(`${door}.Window.Position`, OPEN, CLOSED);
  }
  openings.boot = signals.flag('Vehicle.Body.Trunk.Rear.IsOpen', OPEN, CLOSED);
  openings.bonnet = signals.flag('Vehicle.Body.Hood.IsOpen', OPEN, CLOSED);
  openings.roof = signals.flag('Vehicle.Body.Roof.IsOpen', OPEN, CLOSED);

  const alarm = alarmFrom(signals);
  const overall = signals.flag('Vehicle.Body.Door.Lock.Status', LOCKED, UNLOCKED);
  const byDoor = allOf(Object.values(locks));
  // One door that reads unlocked outweighs an overall "locked".
  const conflict = overall === true && byDoor === false;
  const doorsLocked = conflict ? false : (overall ?? byDoor);
  const { yes, no, notReported } = sortReadings(openings);

  return {
    doorsLocked,
    // The car reports arming before its locks catch up, and nothing may follow to correct them.
    ...(alarm === 'armed' && doorsLocked === false
      ? {
          lockNote:
            'The locks read unlocked but the alarm reads armed. The car only arms once locked, ' +
            'so it is probably locked.',
        }
      : conflict
        ? {
            lockNote:
              'The car reads locked overall but at least one door reads unlocked (see doorLocks), ' +
              'so check the car.',
          }
        : {}),
    doorLocks: locks,
    bootLocked: signals.flag('Vehicle.Body.Trunk.Rear.IsLocked', LOCKED, UNLOCKED),
    alarm,
    panicAlarm: signals.flag('Vehicle.Body.Security.IsPanicAlarmTriggered', ['TRUE'], ['FALSE']),
    open: yes,
    closed: no,
    notReported,
    headlightsOn: signals.flag('Vehicle.Body.Lights.Beam.Low.IsOn', ['TRUE'], ['FALSE']),
    vehicleState: signals.word('Vehicle.System.DriveCycle.Status')?.toLowerCase() ?? null,
  };
}

/** True when every door is locked, false when any isn't, null when that can't be told. */
function allOf(values: (boolean | null)[]): boolean | null {
  if (values.includes(false)) return false;
  return values.includes(null) ? null : true;
}

function alarmFrom(signals: Signals): 'armed' | 'off' | 'triggered' | null {
  const name = 'Vehicle.Body.Security.Alarm.Mode';
  const word = signals.word(name);
  switch (word) {
    case null:
      return null;
    case 'ALARM_ARMED':
      return 'armed';
    case 'ALARM_OFF':
      return 'off';
    case 'ALARM_TRIGGER':
    case 'ALARM_TRIGGERED':
    case 'ALARM_SOUNDING':
      return 'triggered';
    default:
      signals.markUnrecognised(name);
      return null;
  }
}

/** How far until AdBlue is due, in miles. 65535 is JLR's "no value". */
function adBlueDueInMiles(signals: Signals): number | null {
  return miles(signals.number(`${ENGINE}.Diesel.ExhaustFluid.Service.DistanceToService`), 65_534);
}

/**
 * What the car burns, where its readings give it away. JLR has no fuel type for some cars, and
 * only a diesel carries AdBlue, so an amount of it or a distance until it is due says diesel.
 * Zero doesn't count: it could be a car without the tank. Nothing here tells petrol from unknown.
 */
export function fuelTypeFrom(status: Signals): 'diesel' | null {
  const readings = [
    adBlueDueInMiles(status),
    adBlueLitres(status.number(`${ENGINE}.DieselExhaustFluid.Level`)),
  ];
  return readings.some((reading) => reading !== null && reading > 0) ? 'diesel' : null;
}

export function fuelFrom(signals: Signals) {
  const fuelPercent = percentage(signals.number(`${FUEL}.RelativeLevel`));
  return {
    fuelType: fuelTypeFrom(signals),
    fuelPercent,
    fuelLitres: fuelLitres(signals.number(`${FUEL}.AbsoluteLevel`), fuelPercent),
    // The top of JLR's scale (16383) is "no value"; no tank lasts 2500 km.
    rangeMiles: miles(signals.number(`${FUEL}.Range`), 2500),
    odometerMiles: odometerMiles(signals.number('Vehicle.TraveledDistance')),
  };
}

/** The `Is...` signals usually send a word, but the name allows a plain yes or no too. */
const FINE = ['NORMAL', 'FALSE'];

/** Health warnings: the signal, and the words that mean all is well. */
const CHECKS: Record<string, readonly [signal: string, fine: readonly string[]]> = {
  engineOil: [`${ENGINE}.EngineOil.IsLevelLow`, FINE],
  engineCoolant: [`${ENGINE}.EngineCoolant.IsLevelLow`, FINE],
  brakeFluid: ['Vehicle.Chassis.Brake.FluidLevel.IsLevelLow', FINE],
  washerFluid: ['Vehicle.Body.Windshield.Front.WasherFluid.IsLevelLow', FINE],
  adBlue: [`${ENGINE}.DieselExhaustFluid.IsLevelLow`, FINE],
  dieselParticulateFilter: [`${ENGINE}.Diesel.ParticulateFilter.IsLevelLow`, ['CLEAR', ...FINE]],
  airbags: ['Vehicle.Body.Crash.Airbag.IsFired', ['SRS_NOT_DEPLOYED', 'FALSE']],
  frontImpact: ['Vehicle.Body.Crash.Front.IsImpactDetected', ['FALSE']],
  // JLR's words are how full it is (BATTERY_1_2) and what it needs (CHARGE, REPLACE).
  battery12VCharge: [
    `${BATTERY}.IsBatteryLow`,
    ['BATTERY_1_1', 'BATTERY_3_4', 'BATTERY_1_2', 'BATTERY_1_4', 'FALSE'],
  ],
  battery12VHealth: [`${BATTERY}.StateOfHealth`, ['GOOD']],
  frontLeftTyre: [tyre('frontLeft', 'IsPressureLow'), FINE],
  frontRightTyre: [tyre('frontRight', 'IsPressureLow'), FINE],
  rearLeftTyre: [tyre('rearLeft', 'IsPressureLow'), FINE],
  rearRightTyre: [tyre('rearRight', 'IsPressureLow'), FINE],
};

/** Words for "no answer" from sensors that aren't fitted or haven't judged yet. */
const NO_ANSWER = ['NO_SENSORS', 'NONE'];

const BATTERY_LEVELS: Record<string, string> = {
  BATTERY_EMPTY: 'empty',
  BATTERY_LOW: 'low',
  BATTERY_1_4: 'quarter',
  BATTERY_1_2: 'half',
  BATTERY_3_4: 'three quarters',
  BATTERY_1_1: 'full',
  TRUE: 'low',
  FALSE: 'not low',
};

const BATTERY_HEALTH: Record<string, string> = {
  GOOD: 'good',
  CHARGE: 'needs charging',
  RECOVER: 'needs recovery',
  REPLACE: 'needs replacing',
};

/** A word in plain English. An unknown one is passed on as the car sent it. */
function plain(signals: Signals, name: string, words: Record<string, string>): string | null {
  const word = signals.word(name);
  if (word === null || NO_ANSWER.includes(word)) return null;
  const known = words[word];
  if (known !== undefined) return known;
  signals.markUnrecognised(name);
  return word.toLowerCase();
}

function tyre(corner: Corner, reading: string): string {
  return `Vehicle.Chassis.Axle.${WHEELS[corner]}.Tire.${reading}`;
}

export function healthFrom(signals: Signals) {
  const warnings: { item: string; carSays: string }[] = [];
  const ok: string[] = [];
  const notReported: string[] = [];
  for (const [item, [signal, fine]] of Object.entries(CHECKS)) {
    const word = signals.word(signal);
    if (word === null || NO_ANSWER.includes(word)) notReported.push(item);
    else if (fine.includes(word)) ok.push(item);
    // JLR's list of warning words is open-ended, so any other word is passed on as a warning.
    else warnings.push({ item, carSays: word.toLowerCase() });
  }

  const pressures = tyrePressuresPsi(
    Object.fromEntries(
      CORNERS.map((corner) => [corner, signals.number(tyre(corner, 'Pressure'))]),
    ) as Record<Corner, number | null>,
  );

  return {
    warnings,
    ok,
    notReported,
    tyrePressuresPsi: pressures,
    // 65535 is JLR's "no value".
    serviceDueInMiles: miles(signals.number('Vehicle.Service.DistanceToService'), 65_534),
    adBlueRefillDueInMiles: adBlueDueInMiles(signals),
    adBlueLitres: adBlueLitres(signals.number(`${ENGINE}.DieselExhaustFluid.Level`)),
    battery12V: {
      volts: batteryVolts(signals.number(`${BATTERY}.CurrentVoltage`)),
      chargePercent: batteryPercent(signals.number(`${BATTERY}.StateOfCharge`)),
      level: plain(signals, `${BATTERY}.IsBatteryLow`, BATTERY_LEVELS),
      health: plain(signals, `${BATTERY}.StateOfHealth`, BATTERY_HEALTH),
    },
  };
}

export function locationFrom(signals: Signals) {
  const place = 'Vehicle.CurrentLocation';
  const latitude = signals.number(`${place}.Latitude`);
  const longitude = signals.number(`${place}.Longitude`);
  if (latitude === null || longitude === null) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  // 0,0 is a receiver without a fix, not a car in the Gulf of Guinea.
  if (latitude === 0 && longitude === 0) return null;
  const heading = signals.number(`${place}.Heading`);
  const fixTime = `${place}.Timestamp`;
  const fix = signals.text(fixTime) ?? signals.number(fixTime);
  return {
    latitude,
    longitude,
    headingDegrees: heading !== null && heading >= 0 && heading <= 360 ? heading : null,
    // The fix's own time where there is one: the answer's is when JLR last updated it. A fix time
    // we can't read leaves the age unknown.
    locatedAt:
      fix === null ? (signals.takenAt(`${place}.Latitude`) ?? signals.reportedAt) : isoTime(fix),
  };
}

/**
 * What the car is. The number plate and VIN are left out on purpose. `status`, when it could be
 * read, fills in a fuel type the maker doesn't give.
 */
export function detailsFrom(signals: Signals, status?: Signals) {
  const identity = 'Vehicle.VehicleIdentification';
  const year = signals.number(`${identity}.Year`);
  return {
    brand: signals.text(`${identity}.Brand`),
    model: signals.text(`${identity}.Model`),
    modelYear: year !== null && year > 1900 ? year : null,
    bodyType: signals.text(`${identity}.BodyType`),
    fuelType:
      signals.text('Vehicle.Powertrain.FuelType')?.toLowerCase() ??
      (status === undefined ? null : fuelTypeFrom(status)),
    colour: signals.text('Vehicle.Exterior.Colour') ?? signals.text('Vehicle.Exterior.Color'),
  };
}
