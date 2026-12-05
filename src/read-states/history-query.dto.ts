import { BadRequestError } from '../http/errors.js';
import { isUuid } from '../http/identity.js';

export type HistoryItemType = 'mention' | 'dm' | 'ownership';

/**
 * Posición en el historial: el último ítem devuelto. El orden es (createdAt,
 * type, messageId) descendente, así que dos ítems con el mismo createdAt se
 * desempatan siempre igual y una página nunca repite ni saltea.
 */
export interface HistoryCursor {
  /** created_at exacto, con microsegundos (como lo guarda PostgreSQL), en UTC. */
  at: string;
  type: HistoryItemType;
  /** El id del ítem dentro de su tipo: messageId, o transferId en 'ownership'. */
  messageId: string;
}

export interface HistoryQuery {
  limit: number;
  /** null: primera página. */
  cursor: HistoryCursor | null;
  /** Tipos de ítem a incluir: sin `types`, menciones y DMs (como siempre). */
  types: readonly HistoryItemType[];
}

export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 50;

const TYPES: readonly HistoryItemType[] = ['mention', 'dm', 'ownership'];
/** Sin `types`: el historial de siempre. 'ownership' solo se incluye si se pide. */
export const HISTORY_DEFAULT_TYPES: readonly HistoryItemType[] = ['mention', 'dm'];
const EXACT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Cursor opaco para el cliente: base64url de `at|type|messageId`. */
export const encodeHistoryCursor = ({ at, type, messageId }: HistoryCursor): string =>
  Buffer.from(`${at}|${type}|${messageId}`, 'utf8').toString('base64url');

/** null si no es un cursor que haya generado este servicio. */
export const decodeHistoryCursor = (value: string): HistoryCursor | null => {
  if (!BASE64URL.test(value) || value.length > 200) return null;
  const parts = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (parts.length !== 3) return null;
  const [at, type, messageId] = parts as [string, string, string];
  if (!EXACT_TIMESTAMP.test(at) || Number.isNaN(Date.parse(at))) return null;
  if (!TYPES.includes(type as HistoryItemType) || !isUuid(messageId)) return null;
  return { at, type: type as HistoryItemType, messageId: messageId.toLowerCase() };
};

/**
 * `types`: lista separada por comas de mention, dm y ownership (sin repetidos ni
 * vacíos). Ausente: mention y dm. El cliente manda la misma en todas las páginas.
 */
const parseTypes = (raw: string | null): readonly HistoryItemType[] => {
  if (raw === null) return HISTORY_DEFAULT_TYPES;
  const values = raw.split(',');
  if (
    values.length === 0 ||
    values.length > TYPES.length ||
    new Set(values).size !== values.length ||
    !values.every((value) => TYPES.includes(value as HistoryItemType))
  ) {
    throw new BadRequestError('types must be a comma-separated list of mention, dm and ownership');
  }
  return values as HistoryItemType[];
};

/**
 * Query de GET /read-states/history: `limit` (1-50, default 20), `cursor` y
 * `types` opcionales.
 */
export const parseHistoryQuery = (params: URLSearchParams): HistoryQuery => {
  const rawLimit = params.get('limit');
  let limit = HISTORY_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    limit = /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    if (!(limit >= 1 && limit <= HISTORY_MAX_LIMIT)) {
      throw new BadRequestError(`limit must be an integer between 1 and ${HISTORY_MAX_LIMIT}`);
    }
  }

  const types = parseTypes(params.get('types'));
  const rawCursor = params.get('cursor');
  if (rawCursor === null) return { limit, cursor: null, types };
  const cursor = decodeHistoryCursor(rawCursor);
  if (!cursor) throw new BadRequestError('cursor is invalid');
  return { limit, cursor, types };
};
