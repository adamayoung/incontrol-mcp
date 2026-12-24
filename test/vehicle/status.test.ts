import { describe, expect, it } from 'vitest';
import { isoTime, Signals } from '../../src/vehicle/signals.js';
import {
  detailsFrom,
  fuelFrom,
  fuelTypeFrom,
  healthFrom,
  locationFrom,
  securityFrom,
} from '../../src/vehicle/status.js';
import { VIN } from '../env.js';
import { locationSnapshot, PLATE, statusSnapshot, vehicleSnapshot } from './fixtures.js';

const signalsWith = (changes: Parameters<typeof statusSnapshot>[0] = {}) =>
  new Signals(statusSnapshot(changes));

describe('Signals', () => {
  it('never keeps the VIN', () => {
    const { names } = signalsWith();
    expect(names).toContain('Vehicle.TraveledDistance');
    expect(names.join()).not.toMatch(/VIN/);
  });

  it('answers null throughout for a car that sends nothing', () => {
    const signals = new Signals({ signals: new Map() });
    expect(signals.reportedAt).toBeNull();
    expect(securityFrom(signals)).toMatchObject({ doorsLocked: null, open: [], closed: [] });
    expect(securityFrom(signals).notReported).toHaveLength(11);
    expect(healthFrom(signals)).toMatchObject({ warnings: [], ok: [] });
    expect(Object.values(fuelFrom(signals))).toEqual([null, null, null, null, null]);
    expect(signals.unrecognised).toEqual([]);
  });

  it('reads both of JLR’s time formats and refuses nonsense', () => {
    expect(isoTime('2026-12-23T08:15:00Z')).toBe('2026-12-23T08:15:00.000Z');
    expect(isoTime('1794167909000')).toBe('2026-11-08T19:58:29.000Z');
    expect(isoTime(0)).toBeNull();
    expect(isoTime('soon')).toBeNull();
  });
});

describe('fuelTypeFrom', () => {
  const adBlue = 'Vehicle.Powertrain.CombustionEngine.DieselExhaustFluid.Level';
  const due = 'Vehicle.Powertrain.CombustionEngine.Diesel.ExhaustFluid.Service.DistanceToService';

  it('calls a car that reports AdBlue a diesel', () => {
    expect(fuelTypeFrom(signalsWith())).toBe('diesel');
    expect(fuelTypeFrom(signalsWith({ [adBlue]: undefined }))).toBe('diesel');
    expect(fuelFrom(signalsWith())).toMatchObject({ fuelType: 'diesel' });
  });

  it('does not guess from empty or missing AdBlue readings', () => {
    expect(fuelTypeFrom(signalsWith({ [adBlue]: 511, [due]: 65_535 }))).toBeNull();
    expect(fuelTypeFrom(signalsWith({ [adBlue]: 0, [due]: 0 }))).toBeNull();
    expect(fuelTypeFrom(signalsWith({ [adBlue]: undefined, [due]: undefined }))).toBeNull();
  });

  it('only fills in for a maker that gives no fuel type', () => {
    const details = (changes: Parameters<typeof vehicleSnapshot>[0]) =>
      detailsFrom(new Signals(vehicleSnapshot(changes)), signalsWith());
    expect(details({ 'Vehicle.Powertrain.FuelType': 'Petrol' }).fuelType).toBe('petrol');
    expect(details({ 'Vehicle.Powertrain.FuelType': undefined }).fuelType).toBe('diesel');
  });
});

describe('securityFrom', () => {
  it('says whether the headlights are on, and nothing when the car does not', () => {
    const lights = 'Vehicle.Body.Lights.Beam.Low.IsOn';
    expect(securityFrom(signalsWith()).headlightsOn).toBe(false);
    expect(securityFrom(signalsWith({ [lights]: 'TRUE' })).headlightsOn).toBe(true);
    expect(securityFrom(signalsWith({ [lights]: 'UNKNOWN' })).headlightsOn).toBeNull();
    expect(securityFrom(signalsWith({ [lights]: undefined })).headlightsOn).toBeNull();
  });

  it('reports a locked car', () => {
    const security = securityFrom(signalsWith());
    expect(security).toMatchObject({
      doorsLocked: true,
      bootLocked: true,
      alarm: 'armed',
      panicAlarm: false,
      open: [],
      notReported: [],
      vehicleState: 'key_removed',
    });
    expect(security.closed).toHaveLength(11);
    expect(security).not.toHaveProperty('lockNote');
  });

  it('names what is open by the side of the car', () => {
    const { open } = securityFrom(
      signalsWith({
        'Vehicle.Cabin.Door.Row1.DriverSide.Window.Position': 'OPEN',
        'Vehicle.Body.Trunk.Rear.IsOpen': 'OPEN',
      }),
    );
    expect(open).toEqual(['frontLeftWindow', 'boot']);
  });

  it('never calls a missing or unknown reading closed', () => {
    const { closed, notReported } = securityFrom(
      signalsWith({ 'Vehicle.Body.Roof.IsOpen': 'UNKNOWN', 'Vehicle.Body.Hood': undefined }),
    );
    expect(notReported).toEqual(['bonnet', 'roof']);
    expect(closed).not.toContain('roof');
  });

  it('falls back to the single doors for the lock state', () => {
    const missing = { 'Vehicle.Body.Door': undefined };
    expect(securityFrom(signalsWith(missing)).doorsLocked).toBe(true);
    const door = 'Vehicle.Cabin.Door.Row2.PassengerSide.IsLocked';
    expect(securityFrom(signalsWith({ ...missing, [door]: 'UNLOCKED' })).doorsLocked).toBe(false);
    expect(securityFrom(signalsWith({ ...missing, [door]: undefined })).doorsLocked).toBeNull();
  });

  it('does not call the car locked while a door reads unlocked', () => {
    const security = securityFrom(
      signalsWith({
        'Vehicle.Cabin.Door.Row1.DriverSide.IsLocked': 'UNLOCKED',
        'Vehicle.Body.Security.Alarm.Mode': 'ALARM_OFF',
      }),
    );
    expect(security.doorsLocked).toBe(false);
    expect(security.lockNote).toMatch(/at least one door reads unlocked/);
  });

  it('explains an armed alarm on locks that read unlocked', () => {
    const security = securityFrom(signalsWith({ 'Vehicle.Body.Door.Lock.Status': 'FALSE' }));
    expect(security.doorsLocked).toBe(false);
    expect(security.lockNote).toMatch(/probably locked/);
  });

  it('keeps the name of a signal it could not read', () => {
    const signals = signalsWith({ 'Vehicle.Body.Security.Alarm.Mode': 'ALARM_NEW_WORD' });
    expect(securityFrom(signals).alarm).toBeNull();
    expect(signals.unrecognised).toEqual(['Vehicle.Body.Security.Alarm.Mode']);
  });
});

describe('fuelFrom', () => {
  it('converts every reading', () => {
    expect(fuelFrom(signalsWith())).toEqual({
      fuelType: 'diesel',
      fuelPercent: 60,
      fuelLitres: 36,
      rangeMiles: 400,
      odometerMiles: 40_000,
    });
  });
});

describe('healthFrom', () => {
  it('separates warnings, good readings and missing ones', () => {
    const health = healthFrom(signalsWith({ 'Vehicle.Chassis.Brake': undefined }));
    expect(health.warnings).toEqual([
      { item: 'washerFluid', carSays: 'low' },
      { item: 'rearRightTyre', carSays: 'warning_low_soft' },
    ]);
    expect(health.notReported).toEqual(['brakeFluid']);
    expect(health.ok).toContain('dieselParticulateFilter');
    expect(health).toMatchObject({
      tyrePressuresPsi: { frontLeft: 33.4, rearRight: 24.7 },
      serviceDueInMiles: 10_000,
      adBlueRefillDueInMiles: 3000,
      adBlueLitres: 6.2,
      battery12V: { volts: 12.4, chargePercent: 81, level: 'full', health: 'good' },
    });
  });

  it('puts the 12 V battery in plain words, and in the warnings when it needs something', () => {
    const battery = (level: string, state: string) =>
      healthFrom(
        signalsWith({
          'Vehicle.LowVoltageBattery.IsBatteryLow': level,
          'Vehicle.LowVoltageBattery.StateOfHealth': state,
        }),
      );
    const unjudged = battery('BATTERY_1_1', 'NONE');
    expect(unjudged.battery12V).toMatchObject({ level: 'full', health: null });
    expect(unjudged.notReported).toEqual(['battery12VHealth']);
    const failing = battery('BATTERY_LOW', 'REPLACE');
    expect(failing.battery12V).toMatchObject({ level: 'low', health: 'needs replacing' });
    expect(failing.warnings.map(({ item }) => item)).toEqual(
      expect.arrayContaining(['battery12VCharge', 'battery12VHealth']),
    );
  });

  it.each([false, 'FALSE'])('reads a plain %s as no warning', (no) => {
    const { warnings, battery12V } = healthFrom(
      signalsWith({
        'Vehicle.Powertrain.CombustionEngine.EngineOil.IsLevelLow': no,
        'Vehicle.Body.Windshield.Front.WasherFluid.IsLevelLow': no,
        'Vehicle.Body.Crash.Airbag.IsFired': no,
        'Vehicle.LowVoltageBattery.IsBatteryLow': no,
        'Vehicle.Chassis.Axle.Row2.Wheel.Right.Tire.IsPressureLow': true,
      }),
    );
    expect(warnings).toEqual([{ item: 'rearRightTyre', carSays: 'true' }]);
    expect(battery12V.level).toBe('not low');
  });

  it('passes on a warning word it has not seen before', () => {
    const { warnings } = healthFrom(
      signalsWith({
        'Vehicle.Powertrain.CombustionEngine.DieselExhaustFluid.IsLevelLow':
          'DEF_MALFUNCTION_NO_RESTART_IN_KM',
      }),
    );
    expect(warnings).toContainEqual({
      item: 'adBlue',
      carSays: 'def_malfunction_no_restart_in_km',
    });
  });
});

describe('locationFrom and detailsFrom', () => {
  it('prefers the time of the fix', () => {
    expect(locationFrom(new Signals(locationSnapshot()))).toEqual({
      latitude: 51.5007,
      longitude: -0.1246,
      headingDegrees: 90,
      locatedAt: '2026-12-23T08:14:30.000Z',
    });
  });

  it('refuses a missing or impossible place', () => {
    const at = (latitude: number, longitude: number | undefined) =>
      locationFrom(
        new Signals(
          locationSnapshot({
            'Vehicle.CurrentLocation.Latitude': latitude,
            'Vehicle.CurrentLocation.Longitude': longitude,
          }),
        ),
      );
    expect(at(0, 0)).toBeNull();
    expect(at(91, 0)).toBeNull();
    expect(at(51.5, undefined)).toBeNull();
  });

  it('describes the car without its plate or VIN', () => {
    const details = detailsFrom(new Signals(vehicleSnapshot()));
    expect(details).toEqual({
      brand: 'Land Rover',
      model: 'Discovery Sport',
      modelYear: 2021,
      bodyType: '5 Door',
      fuelType: 'diesel',
      colour: 'Grey',
    });
    expect(JSON.stringify(details)).not.toMatch(new RegExp(`${VIN}|${PLATE}`));
  });
});
