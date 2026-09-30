import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isTimeuuid, timeuuidToDate } from '../../src/read-states/timeuuid.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// Pares calculados con el módulo uuid de Python (UUID(...).time), independiente
// de esta implementación.
const known: Array<[string, string]> = [
  ['13814000-1dd2-11b2-8000-000000000000', '1970-01-01T00:00:00.000Z'],
  ['581d3c50-bccb-11f1-8de9-0242ac120002', '2026-09-30T12:34:56.789Z'],
  // Mismo milisegundo + 123,4 µs: se trunca a milisegundos.
  ['581d4122-bccb-11f1-8de9-0242ac120002', '2026-09-30T12:34:56.789Z'],
  ['6c3a1b40-9e7a-11f0-8de9-0242ac120002', '2025-10-01T03:55:08.743Z'],
];

for (const [uuid, iso] of known) {
  test(`extracts ${iso} from ${uuid}`, () => {
    assert.equal(timeuuidToDate(uuid)?.toISOString(), iso);
    assert.equal(timeuuidToDate(uuid.toUpperCase())?.toISOString(), iso);
  });
}

test('round-trips the timestamp of generated timeuuids', () => {
  for (const iso of [
    '2026-01-01T00:00:00.000Z',
    '2031-12-31T23:59:59.999Z',
    '1999-06-15T08:30:00.001Z',
  ]) {
    const date = new Date(iso);
    assert.equal(timeuuidToDate(timeuuidFor(date))?.toISOString(), iso);
    assert.equal(timeuuidToDate(timeuuidFor(date, 9999))?.toISOString(), iso);
  }
});

test('rejects UUIDs that are not version 1', () => {
  const notV1 = [
    randomUUID(), // v4
    '581d3c50-bccb-21f1-8de9-0242ac120002', // v2
    '581d3c50-bccb-61f1-8de9-0242ac120002', // v6
    '581d3c50-bccb-11f1-cde9-0242ac120002', // variante no RFC 4122
    '00000000-0000-0000-0000-000000000000',
    '581d3c50bccb11f18de90242ac120002', // sin guiones
    '581d3c50-bccb-11f1-8de9-0242ac12000', // corto
    '581d3c50-bccb-11f1-8de9-0242ac120002 ',
    '',
  ];
  for (const value of notV1) {
    assert.equal(isTimeuuid(value), false, value);
    assert.equal(timeuuidToDate(value), null, value);
  }
  assert.equal(isTimeuuid(42), false);
  assert.equal(isTimeuuid(null), false);
});
