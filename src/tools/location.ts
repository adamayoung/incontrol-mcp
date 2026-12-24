import { isJlrError } from '../jlr/errors.js';
import { locationFrom } from '../vehicle/status.js';
import { errorResult, jsonResult, READ_ONLY, runTool } from './result.js';
import { freshness, readLocation } from './shared.js';
import type { ToolModule } from './types.js';

export const locationTools: ToolModule = {
  name: 'location',
  register(server, context) {
    server.registerTool(
      'get_location',
      {
        title: 'Get where the car is parked',
        description:
          'Where the car last reported being, as latitude and longitude. The position arrives ' +
          'when a journey ends, never during one, so a car being driven shows where it last ' +
          'parked: vehicleState in get_security_status says whether it was in use. Say how old ' +
          'it is (carReportedAt, ageMinutes).',
        inputSchema: {},
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_location', async () => {
          try {
            const result = await readLocation(context);
            const place = locationFrom(result.value);
            const details = { fromCache: result.fromCache, stale: result.stale };
            if (place === null) {
              return jsonResult(
                {
                  located: false,
                  note: 'The car has not reported a position.',
                  ...freshness(result),
                },
                details,
              );
            }
            const { locatedAt, ...position } = place;
            return jsonResult(
              { located: true, ...position, ...freshness(result, locatedAt) },
              details,
            );
          } catch (error) {
            if (!isJlrError(error, 'forbidden')) throw error;
            return errorResult(
              'JLR does not allow the location of this car. The user has to complete the car’s ' +
                'declaration in the vehicle list at data.jlr.com (sole user, or shared user with ' +
                'the other drivers’ agreement), and the credential must include the location ' +
                'category. The other tools may still work.',
              'forbidden',
            );
          }
        }),
    );
  },
};
