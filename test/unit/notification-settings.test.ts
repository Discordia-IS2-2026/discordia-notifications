import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_NOTIFICATION_LEVEL,
  resolveNotificationLevel,
  shouldNotify,
} from '../../src/notification-settings/resolve.js';
import type { NotificationLevel, ScopeSetting } from '../../src/notification-settings/resolve.js';

// ---------------------------------------------------------------------------
// resolveNotificationLevel: todas las combinaciones de canal × servidor.
// ---------------------------------------------------------------------------

const levels: Array<NotificationLevel | null> = [null, 'all', 'mentions', 'none'];
/** Sin fila, o una fila con cada nivel, silenciada o no. */
const settingsOf = (): Array<ScopeSetting | null> => [
  null,
  ...levels.flatMap((level) => [false, true].map((muted) => ({ level, muted }))),
];

/** La regla escrita a mano, para compararla contra la implementación. */
const expected = (server: ScopeSetting | null, channel: ScopeSetting | null) => {
  if (server?.muted) return { level: 'none', muted: true, source: 'server' };
  if (channel?.muted) return { level: 'none', muted: true, source: 'channel' };
  if (channel?.level) return { level: channel.level, muted: false, source: 'channel' };
  if (server?.level) return { level: server.level, muted: false, source: 'server' };
  return { level: 'mentions', muted: false, source: 'default' };
};

test('resolveNotificationLevel: every channel × server combination (81 cases)', () => {
  let cases = 0;
  for (const server of settingsOf()) {
    for (const channel of settingsOf()) {
      assert.deepEqual(
        resolveNotificationLevel({ server, channel }),
        expected(server, channel),
        JSON.stringify({ server, channel }),
      );
      cases += 1;
    }
  }
  assert.equal(cases, 81);
});

test('resolveNotificationLevel: the acceptance criteria, case by case', () => {
  // Sin configuración: solo menciones.
  assert.equal(DEFAULT_NOTIFICATION_LEVEL, 'mentions');
  assert.deepEqual(resolveNotificationLevel({}), {
    level: 'mentions',
    muted: false,
    source: 'default',
  });
  // #64 CA1: canal silenciado.
  assert.equal(resolveNotificationLevel({ channel: { level: 'all', muted: true } }).level, 'none');
  // #64 CA2: servidor silenciado es absoluto, aunque el canal tenga su nivel.
  assert.deepEqual(
    resolveNotificationLevel({
      server: { level: null, muted: true },
      channel: { level: 'all', muted: false },
    }),
    { level: 'none', muted: true, source: 'server' },
  );
  // #64 CA3: desilenciar vuelve al nivel elegido antes.
  assert.equal(resolveNotificationLevel({ channel: { level: 'all', muted: false } }).level, 'all');
  // #65 CA2: gana el canal (más específico) para los niveles.
  assert.deepEqual(
    resolveNotificationLevel({
      server: { level: 'none', muted: false },
      channel: { level: 'mentions', muted: false },
    }),
    { level: 'mentions', muted: false, source: 'channel' },
  );
  // Canal que hereda (level null, sin silenciar): usa el del servidor.
  assert.equal(
    resolveNotificationLevel({
      server: { level: 'all', muted: false },
      channel: { level: null, muted: false },
    }).level,
    'all',
  );
});

test('shouldNotify: all notifies everything, mentions only mentions, none nothing', () => {
  assert.equal(shouldNotify('all', false), true);
  assert.equal(shouldNotify('all', true), true);
  assert.equal(shouldNotify('mentions', true), true);
  assert.equal(shouldNotify('mentions', false), false);
  assert.equal(shouldNotify('none', true), false);
  assert.equal(shouldNotify('none', false), false);
});
