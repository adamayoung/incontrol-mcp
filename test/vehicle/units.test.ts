import { describe, expect, it } from 'vitest';
import {
  adBlueLitres,
  batteryPercent,
  batteryVolts,
  fuelLitres,
  miles,
  odometerMiles,
  tyrePressuresPsi,
} from '../../src/vehicle/units.js';

describe('distances', () => {
  it('converts km to whole miles and drops "no value"', () => {
    expect(miles(644, 2500)).toBe(400);
    expect(miles(0, 2500)).toBe(0);
    expect(miles(16_383, 2500)).toBeNull();
    expect(miles(-1, 2500)).toBeNull();
    expect(miles(null, 2500)).toBeNull();
  });

  it('reads the odometer as metres, and not at all where it could be either unit', () => {
    expect(odometerMiles(64_373_760)).toBe(40_000);
    expect(odometerMiles(64_373)).toBeNull();
    expect(odometerMiles(2_147_483_647)).toBeNull();
    expect(odometerMiles(null)).toBeNull();
  });
});

describe('tyre pressures', () => {
  it('reads hPa and kPa cars alike', () => {
    expect(tyrePressuresPsi({ a: 2300, b: 2280 })).toEqual({ a: 33.4, b: 33.1 });
    expect(tyrePressuresPsi({ a: 230, b: 228 })).toEqual({ a: 33.4, b: 33.1 });
  });

  it('keeps a nearly flat tyre in the unit of the others', () => {
    expect(tyrePressuresPsi({ a: 2300, b: 500 })).toEqual({ a: 33.4, b: 7.3 });
  });

  it('drops the no-reading value, zero and missing wheels', () => {
    expect(tyrePressuresPsi({ a: 32_750, b: 0, c: null, d: 230 })).toEqual({
      a: null,
      b: null,
      c: null,
      d: 33.4,
    });
  });
});

describe('fluids and battery', () => {
  it('tells litres from tenths by the size of tank they imply', () => {
    expect(fuelLitres(36, 60)).toBe(36);
    expect(fuelLitres(360, 60)).toBe(36);
    expect(fuelLitres(36, null)).toBeNull();
    expect(fuelLitres(5000, 60)).toBeNull();
    expect(fuelLitres(0, 0)).toBeNull();
  });

  it('reads AdBlue in tenths, and drops 511', () => {
    expect(adBlueLitres(62)).toBe(6.2);
    expect(adBlueLitres(511)).toBeNull();
  });

  it('drops the 0% a sleeping car sends, and impossible voltages', () => {
    expect(batteryPercent(0)).toBeNull();
    expect(batteryPercent(81)).toBe(81);
    expect(batteryVolts(12.44)).toBe(12.4);
    expect(batteryVolts(0)).toBeNull();
  });
});
