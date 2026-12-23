import { fuelFrom, healthFrom, securityFrom } from '../vehicle/status.js';
import { isJlrError } from '../jlr/errors.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { freshness, readStatus } from './shared.js';
import type { ToolModule } from './types.js';

export const dataStatusTools: ToolModule = {
  name: 'dataStatus',
  register(server, context) {
    server.registerTool(
      'get_data_status',
      {
        title: 'Get data age and coverage',
        description:
          'How old the car data is, which data categories JLR permits (null when JLR does not ' +
          'say), and which signals this car sends, by name only. unrecognisedSignals lists ' +
          'signals whose value this server could not read. Use it when a reading is missing or ' +
          'looks out of date.',
        inputSchema: {},
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_data_status', async () => {
          const { categories } = context.session;
          const permittedCategories = categories.length === 0 ? null : categories;
          let result: Awaited<ReturnType<typeof readStatus>>;
          try {
            result = await readStatus(context);
          } catch (error) {
            // The categories are the answer the user needs when JLR refuses the readings.
            if (!isJlrError(error, 'forbidden')) throw error;
            return jsonResult({
              statusAllowed: false,
              permittedCategories,
              note:
                'JLR does not allow status readings for this car. The user can check the ' +
                'credential’s data categories, and their declared relationship to the car, at ' +
                'data.jlr.com.',
            });
          }
          const signals = result.value;
          // Reading everything once is what finds the values we don't understand.
          securityFrom(signals);
          fuelFrom(signals);
          healthFrom(signals);
          const { names } = signals;
          return jsonResult(
            {
              statusAllowed: true,
              ...freshness(result),
              permittedCategories,
              signalCount: names.length,
              signals: names,
              unrecognisedSignals: signals.unrecognised,
            },
            { signals: names.length, fromCache: result.fromCache, stale: result.stale },
          );
        }),
    );
  },
};
