import { isJlrError } from '../jlr/errors.js';
import type { ToolContext } from '../mcp/context.js';
import type { Signals } from '../vehicle/signals.js';
import { detailsFrom } from '../vehicle/status.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { fetched, readDetails, readStatus } from './shared.js';
import type { ToolModule } from './types.js';

/** The status readings if JLR gives them: they only fill a gap, so their failure isn't the tool's. */
async function statusIfAny(context: ToolContext): Promise<Signals | undefined> {
  try {
    return (await readStatus(context)).value;
  } catch (error) {
    if (isJlrError(error)) return undefined;
    throw error;
  }
}

export const vehicleTools: ToolModule = {
  name: 'vehicle',
  register(server, context) {
    server.registerTool(
      'get_vehicle',
      {
        title: 'Get the car',
        description:
          'What car this is: brand, model, model year, body type, fuel type and colour. null ' +
          'where the maker has no answer. fuelType is the maker’s word, or diesel when the car ' +
          'reports AdBlue, which only a diesel carries. For mileage use get_fuel_and_range.',
        inputSchema: {},
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_vehicle', async () => {
          const result = await readDetails(context);
          const details = detailsFrom(result.value);
          // Only a car without a fuel type costs the second read.
          const car =
            details.fuelType === null
              ? detailsFrom(result.value, await statusIfAny(context))
              : details;
          return jsonResult(
            { ...car, ...fetched(result) },
            { fromCache: result.fromCache, stale: result.stale },
          );
        }),
    );
  },
};
