import type { Signals } from '../vehicle/signals.js';
import { fuelFrom, healthFrom, securityFrom } from '../vehicle/status.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { AGE_NOTE, freshness, readStatus } from './shared.js';
import type { ToolModule } from './types.js';

interface StatusTool {
  name: string;
  title: string;
  description: string;
  from: (signals: Signals) => Record<string, unknown>;
}

const TOOLS: readonly StatusTool[] = [
  {
    name: 'get_security_status',
    title: 'Get locks, openings and alarm',
    description:
      'Whether the car is locked, which doors, windows, boot, bonnet or roof are open, whether ' +
      'the headlights are on, and the alarm state. vehicleState is what the car was doing when ' +
      'it reported: key_removed (parked and off), key_on_engine_off, delayed_accessory, ' +
      'engine_on_park, engine_on_remote_start or engine_on_moving. Anything but key_removed ' +
      'means it was in use then, so it may since have moved and its locks may have changed. ' +
      'Left and right are seen from the driving seat. Locking with the key fob may ' +
      'not reach this until the car next wakes, so a car that reads unlocked may be locked: ' +
      'never state it as certain, and suggest checking the car or the maker’s app if it ' +
      `matters. ${AGE_NOTE}`,
    from: securityFrom,
  },
  {
    name: 'get_fuel_and_range',
    title: 'Get fuel, range and mileage',
    description:
      'How much fuel is left (percent and litres), how far the car says it will go on it (miles) ' +
      'and the odometer (miles). fuelType is diesel when the car reports AdBlue, which only a ' +
      'diesel carries, and null when the readings do not say: use it to pick the fuel when ' +
      `looking up prices. ${AGE_NOTE}`,
    from: fuelFrom,
  },
  {
    name: 'get_vehicle_health',
    title: 'Get warnings, tyres and service',
    description:
      'Warnings the car is showing (tyres, oil, coolant, brake and washer fluid, AdBlue, diesel ' +
      'particulate filter, airbags), tyre pressures in psi, miles until the next service and ' +
      'until AdBlue is due, and the 12 V battery. carSays is the car’s own word for a warning. ' +
      'The maker does not say whether adBlueLitres is what is in the tank or the room left in ' +
      `it, so go by adBlueRefillDueInMiles. ${AGE_NOTE}`,
    from: healthFrom,
  },
];

/** Three views of one cached status answer. */
export const statusTools: ToolModule = {
  name: 'status',
  register(server, context) {
    for (const { name, title, description, from } of TOOLS) {
      server.registerTool(
        name,
        { title, description, inputSchema: {}, annotations: READ_ONLY },
        () =>
          runTool(context, name, async () => {
            const result = await readStatus(context);
            // Readings never go in the audit log: only what the call cost.
            return jsonResult(
              { ...from(result.value), ...freshness(result) },
              { fromCache: result.fromCache, stale: result.stale },
            );
          }),
      );
    }
  },
};
