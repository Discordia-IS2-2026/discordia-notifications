import type { PlatformStatusUpdatedEvent } from '../events/schemas.js';
import type { Projection } from '../consumers/event-processor.js';

// No replica los incidentes: solo invalida el snapshot REST. El desorden no afecta el estado.
export const projectPlatformEvent: Projection<PlatformStatusUpdatedEvent> = async () => ({
  changed: 1,
  effects: [{ type: 'platform.status.updated' }],
});
