import type { SignalSnapshot } from '../../src/jlr/types.js';
import { VIN } from '../env.js';

/** Made up: tests check it never comes out. */
export const PLATE = 'TE57 CAR';

/** Nested values as full signal names, like the JLR client gives them. */
function flatten(value: object, prefix: string): [string, string | number | boolean][] {
  return Object.entries(value).flatMap(([key, child]: [string, unknown]) => {
    const name = `${prefix}.${key}`;
    if (typeof child === 'object' && child !== null) return flatten(child, name);
    return [[name, child as string | number | boolean] as [string, string | number | boolean]];
  });
}

/**
 * A snapshot of `body` with some signals replaced. `undefined` removes a signal and everything
 * under that name.
 */
function snapshotOf(
  body: { timestamp?: string; Vehicle: object },
  changes: Changes,
): SignalSnapshot {
  const values = new Map(flatten(body.Vehicle, 'Vehicle'));
  for (const [name, value] of Object.entries(changes)) {
    if (value !== undefined) values.set(name, value);
    else for (const key of values.keys()) if (`${key}.`.startsWith(`${name}.`)) values.delete(key);
  }
  return {
    ...(body.timestamp === undefined ? {} : { reportedAt: body.timestamp }),
    signals: new Map([...values].map(([name, value]) => [name, { value }])),
  };
}

type Changes = Record<string, string | number | boolean | undefined>;

const door = () => ({
  IsLocked: 'LOCKED',
  IsOpen: 'CLOSED',
  Window: { Position: 'CLOSED' },
});
const wheel = (pressure: number, status = 'NORMAL') => ({
  Tire: { Pressure: pressure, IsPressureLow: status },
});

/** A parked, locked diesel, in the shape and units owners measured (hPa, metres). */
const statusBody = {
  timestamp: '2026-12-23T08:15:00.000Z',
  Vehicle: {
    VehicleIdentification: { VIN },
    TraveledDistance: 64_373_760,
    Body: {
      Door: { Lock: { Status: 'TRUE' } },
      Trunk: { Rear: { IsLocked: 'LOCKED', IsOpen: 'CLOSED' } },
      Hood: { IsLocked: 'LOCKED', IsOpen: 'CLOSED' },
      Roof: { IsOpen: 'FALSE' },
      Lights: { Beam: { Low: { IsOn: 'FALSE' } } },
      Security: { Alarm: { Mode: 'ALARM_ARMED' }, IsPanicAlarmTriggered: 'FALSE' },
      Windshield: { Front: { WasherFluid: { IsLevelLow: 'LOW' } } },
      Crash: {
        Airbag: { IsFired: 'SRS_NOT_DEPLOYED' },
        Front: { IsImpactDetected: 'FALSE' },
      },
    },
    Cabin: {
      Door: {
        Row1: { DriverSide: door(), PassengerSide: door() },
        Row2: { DriverSide: door(), PassengerSide: door() },
      },
    },
    Chassis: {
      Axle: {
        Row1: { Wheel: { Left: wheel(2300), Right: wheel(2280) } },
        Row2: { Wheel: { Left: wheel(2350), Right: wheel(1700, 'WARNING_LOW_SOFT') } },
      },
      Brake: { FluidLevel: { IsLevelLow: 'NORMAL' } },
    },
    LowVoltageBattery: {
      CurrentVoltage: 12.4,
      StateOfCharge: 81,
      IsBatteryLow: 'BATTERY_1_1',
      StateOfHealth: 'GOOD',
    },
    Powertrain: {
      FuelSystem: { RelativeLevel: 60, AbsoluteLevel: 36, Range: 644 },
      CombustionEngine: {
        EngineCoolant: { IsLevelLow: 'NORMAL' },
        EngineOil: { IsLevelLow: 'NORMAL' },
        DieselExhaustFluid: { IsLevelLow: 'NORMAL', Level: 62 },
        Diesel: {
          ExhaustFluid: { Service: { DistanceToService: 4828 } },
          ParticulateFilter: { IsLevelLow: 'CLEAR' },
        },
      },
    },
    Service: { DistanceToService: 16_093 },
    System: { DriveCycle: { Status: 'KEY_REMOVED' } },
  },
};

const locationBody = {
  timestamp: '2026-12-23T08:20:00.000Z',
  Vehicle: {
    VehicleIdentification: { VIN },
    CurrentLocation: {
      Latitude: 51.5007,
      Longitude: -0.1246,
      Heading: 90,
      Timestamp: '2026-12-23T08:14:30.000Z',
    },
    Speed: 0,
  },
};

const detailsBody = {
  Vehicle: {
    VehicleIdentification: {
      VIN,
      Brand: 'Land Rover',
      Model: 'Discovery Sport',
      Year: 2021,
      BodyType: '5 Door',
      LicensePlate: PLATE,
    },
    Powertrain: { FuelType: 'Diesel' },
    Exterior: { Colour: 'Grey' },
  },
};

export const statusSnapshot = (changes: Changes = {}) => snapshotOf(statusBody, changes);
export const locationSnapshot = (changes: Changes = {}) => snapshotOf(locationBody, changes);
export const vehicleSnapshot = (changes: Changes = {}) => snapshotOf(detailsBody, changes);
