/**
 * UUID versión 1 (timeuuid, el message_id de Cassandra en discordia-messaging):
 * el nibble de versión es 1 y la variante es la de RFC 4122 (8, 9, a o b).
 * Mismo formato que valida discordia-messaging (TIMEUUID_RE en src/data/history.ts).
 */
const TIMEUUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-1[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Intervalos de 100 ns entre el inicio del calendario gregoriano (1582-10-15) y la época Unix. */
const GREGORIAN_TO_UNIX_100NS = 0x01b21dd213814000n;

export const isTimeuuid = (value: unknown): value is string =>
  typeof value === 'string' && TIMEUUID_RE.test(value);

/**
 * Fecha embebida en un timeuuid, truncada a milisegundos (la misma precisión
 * con la que messaging publica createdAt, TimeUuid#getDate()). null si el valor
 * no es un UUID v1.
 *
 * El timestamp son 60 bits de intervalos de 100 ns: time_hi (12 bits, sin el
 * nibble de versión) · time_mid (16) · time_low (32).
 */
export const timeuuidToDate = (value: string): Date | null => {
  if (!isTimeuuid(value)) return null;

  const [timeLow = '', timeMid = '', timeHiAndVersion = ''] = value.split('-');
  const timestamp =
    ((BigInt(`0x${timeHiAndVersion}`) & 0x0fffn) << 48n) |
    (BigInt(`0x${timeMid}`) << 32n) |
    BigInt(`0x${timeLow}`);

  return new Date(Number((timestamp - GREGORIAN_TO_UNIX_100NS) / 10_000n));
};
