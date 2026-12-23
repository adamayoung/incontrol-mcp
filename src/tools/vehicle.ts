import { detailsFrom } from '../vehicle/status.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { fetched, readDetails } from './shared.js';
import type { ToolModule } from './types.js';

export const vehicleTools: ToolModule = {
  name: 'vehicle',
  register(server, context) {
    server.registerTool(
      'get_vehicle',
      {
        title: 'Get the car',
        description:
          'What car this is: brand, model, model year, body type, fuel type and colour. null ' +
          'where the maker has no answer. For mileage use get_fuel_and_range.',
        inputSchema: {},
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_vehicle', async () => {
          const result = await readDetails(context);
          return jsonResult(
            { ...detailsFrom(result.value), ...fetched(result) },
            { fromCache: result.fromCache, stale: result.stale },
          );
        }),
    );
  },
};
