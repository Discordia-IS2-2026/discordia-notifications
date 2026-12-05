import type { ReadStatesRepository } from '../../src/read-states/read-states.repository.js';

/** Para tests que no usan read-states: falla si algún endpoint lo toca. */
export const unusedReadStates: ReadStatesRepository = {
  listUnread: async () => {
    throw new Error('read-states repository must not be used here');
  },
  ack: async () => {
    throw new Error('read-states repository must not be used here');
  },
  ackAll: async () => {
    throw new Error('read-states repository must not be used here');
  },
  listUnreadDirects: async () => {
    throw new Error('read-states repository must not be used here');
  },
  ackDirect: async () => {
    throw new Error('read-states repository must not be used here');
  },
  listHistory: async () => {
    throw new Error('read-states repository must not be used here');
  },
  countUnreadOwnershipTransfers: async () => {
    throw new Error('read-states repository must not be used here');
  },
  ackOwnershipTransfers: async () => {
    throw new Error('read-states repository must not be used here');
  },
};
