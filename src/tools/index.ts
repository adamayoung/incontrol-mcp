import { dataStatusTools } from './dataStatus.js';
import { journeyTools } from './journeys.js';
import { locationTools } from './location.js';
import { statusTools } from './status.js';
import type { ToolModule } from './types.js';
import { vehicleTools } from './vehicle.js';

export type { ToolModule } from './types.js';

/** Every tool the server offers. */
export const defaultToolModules: readonly ToolModule[] = [
  vehicleTools,
  statusTools,
  locationTools,
  journeyTools,
  dataStatusTools,
];
