import { randomBytes } from 'node:crypto';

const GREGORIAN_TO_UNIX_100NS = 0x01b21dd213814000n;

/**
 * Genera un UUID v1 con la fecha dada (como TimeUuid.fromDate de cassandra-driver),
 * con clock sequence y nodo aleatorios. `ticks` suma intervalos de 100 ns.
 */
export const timeuuidFor = (date: Date, ticks = 0): string => {
  const timestamp = BigInt(date.getTime()) * 10_000n + GREGORIAN_TO_UNIX_100NS + BigInt(ticks);
  const timeLow = (timestamp & 0xffffffffn).toString(16).padStart(8, '0');
  const timeMid = ((timestamp >> 32n) & 0xffffn).toString(16).padStart(4, '0');
  const timeHi = (((timestamp >> 48n) & 0x0fffn) | 0x1000n).toString(16).padStart(4, '0');
  const random = randomBytes(8);
  const clockSeq = (((random[0]! & 0x3f) | 0x80) << 8) | random[1]!;
  const node = random.subarray(2).toString('hex');
  return `${timeLow}-${timeMid}-${timeHi}-${clockSeq.toString(16)}-${node}`;
};
