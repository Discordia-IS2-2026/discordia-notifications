import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createEventProcessor,
  projectMessagingEvent,
} from '../../src/consumers/event-processor.js';
import type { ProjectionResult, TransactionalDb } from '../../src/consumers/event-processor.js';
import type { MessageCreatedEvent } from '../../src/events/schemas.js';
import {
  createNotificationGate,
  immediateNotificationGate,
  notificationEffects,
} from '../../src/notification-settings/notification-gate.js';
import type { PendingNotifications } from '../../src/notification-settings/notification-gate.js';
import {
  DEFAULT_NOTIFICATION_LEVEL,
  resolveChannelNotificationLevel,
  resolveNotificationLevel,
  shouldNotify,
} from '../../src/notification-settings/resolve.js';
import type { NotificationLevel, ScopeSetting } from '../../src/notification-settings/resolve.js';
import type { ChannelRow, Tx } from '../../src/projections/projections.js';
import type { PushEffect, PushNotifier } from '../../src/push/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import type { ChannelVisibility } from '../../src/visibility/channel-visibility.js';
import { spyLogger } from '../helpers/fake-io.js';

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

test('resolveChannelNotificationLevel: the thread setting if any, else the parent one, then the usual rule (729 cases)', () => {
  for (const server of settingsOf()) {
    for (const parent of settingsOf()) {
      for (const channel of settingsOf()) {
        assert.deepEqual(
          resolveChannelNotificationLevel({ server, channel, parent }),
          expected(server, channel ?? parent),
          JSON.stringify({ server, channel, parent }),
        );
      }
      // Fuera de un hilo (sin parent) es exactamente la regla de siempre.
      for (const channel of settingsOf()) {
        assert.deepEqual(
          resolveChannelNotificationLevel({ server, channel }),
          resolveNotificationLevel({ server, channel }),
        );
      }
    }
  }
});

test('shouldNotify: all notifies everything, mentions only mentions, none nothing', () => {
  assert.equal(shouldNotify('all', false), true);
  assert.equal(shouldNotify('all', true), true);
  assert.equal(shouldNotify('mentions', true), true);
  assert.equal(shouldNotify('mentions', false), false);
  assert.equal(shouldNotify('none', true), false);
  assert.equal(shouldNotify('none', false), false);
});

// ---------------------------------------------------------------------------
// Gate: visibilidad, notify, channel.notification y push.
// ---------------------------------------------------------------------------

const serverId = randomUUID();
const channelId = randomUUID();
const authorId = randomUUID();
const messageId = '6c3a1b40-9e7a-11f0-8de9-0242ac120002';
const createdAt = new Date('2026-09-30T12:00:00.000Z');
const [mentioned, mutedMention, allLevel, hidden] = [
  randomUUID(),
  randomUUID(),
  randomUUID(),
  randomUUID(),
];

const pending = (candidates: PendingNotifications['candidates']): PendingNotifications => ({
  serverId,
  channelId,
  messageId,
  authorId,
  createdAt,
  candidates,
});

const recorders = () => {
  const effects: RealtimeEffect[] = [];
  const push: PushEffect[] = [];
  const realtime = {
    publish: (e: readonly RealtimeEffect[]) => effects.push(...e),
  } as unknown as RealtimeNotifier;
  const pushNotifier: PushNotifier = {
    publish: (e) => {
      push.push(...e);
    },
    drain: async () => undefined,
  };
  return { effects, push, realtime, pushNotifier };
};

test('notificationEffects: mentions always emit (notify by settings and visibility); all only if visible', () => {
  const { effects, push } = notificationEffects(
    pending([
      { userId: mentioned, mention: true, allowed: true },
      { userId: mutedMention, mention: true, allowed: false },
      { userId: allLevel, mention: false, allowed: true },
      { userId: hidden, mention: false, allowed: true },
    ]),
    new Set([mentioned, mutedMention, allLevel]),
  );

  const base = { serverId, channelId, messageId, authorId, createdAt };
  assert.deepEqual(effects, [
    { type: 'mention.received', userId: mentioned, ...base, notify: true },
    // Silenciado: cuenta para el badge, sin destacada.
    { type: 'mention.received', userId: mutedMention, ...base, notify: false },
    { type: 'channel.notification', userId: allLevel, ...base },
  ]);
  assert.deepEqual(push, [
    { type: 'mention', userId: mentioned, serverId, channelId, messageId },
    { type: 'message', userId: allLevel, serverId, channelId, messageId },
  ]);
});

test('notificationEffects: a mention the user cannot see is counted but not notified', () => {
  const { effects, push } = notificationEffects(
    pending([{ userId: hidden, mention: true, allowed: true }]),
    new Set(),
  );
  assert.deepEqual(
    effects.map((effect) => [effect.type, 'notify' in effect ? effect.notify : null]),
    [['mention.received', false]],
  );
  assert.deepEqual(push, []);
});

test('the gate asks servers only for the candidates allowed by their settings', async () => {
  const asked: string[][] = [];
  const visibility: ChannelVisibility = {
    visibleUsers: async (_channel, userIds) => {
      asked.push([...userIds]);
      return new Set(userIds);
    },
  };
  const { effects, push, realtime, pushNotifier } = recorders();
  const gate = createNotificationGate({
    visibility,
    realtime,
    push: pushNotifier,
    logger: spyLogger().logger,
  });

  gate.publish(
    pending([
      { userId: mentioned, mention: true, allowed: true },
      { userId: mutedMention, mention: true, allowed: false },
    ]),
  );
  await gate.drain();

  assert.deepEqual(asked, [[mentioned]]);
  assert.equal(effects.length, 2);
  assert.equal(push.length, 1);
});

test('fail-closed: if servers is unavailable nobody is notified, but mentions still count', async () => {
  const visibility: ChannelVisibility = { visibleUsers: async () => null };
  const { effects, push, realtime, pushNotifier } = recorders();
  const gate = createNotificationGate({
    visibility,
    realtime,
    push: pushNotifier,
    logger: spyLogger().logger,
  });

  gate.publish(
    pending([
      { userId: mentioned, mention: true, allowed: true },
      { userId: allLevel, mention: false, allowed: true },
    ]),
  );
  await gate.drain();

  assert.deepEqual(
    effects.map((effect) => [effect.type, 'notify' in effect ? effect.notify : null]),
    [['mention.received', false]],
  );
  assert.deepEqual(push, []);
});

test('a notification blocked by unknown visibility is warned with ids only, at most once per channel per interval', async () => {
  let clock = 0;
  const { entries, logger } = spyLogger();
  const { realtime, pushNotifier } = recorders();
  const gate = createNotificationGate({
    visibility: { visibleUsers: async () => null },
    realtime,
    push: pushNotifier,
    logger,
    blockedLogIntervalMs: 60_000,
    now: () => clock,
  });
  const blocked = () => entries.filter(([, , msg]) => msg?.includes('notification blocked'));
  const otherChannel = randomUUID();

  gate.publish(pending([{ userId: mentioned, mention: true, allowed: true }]));
  await gate.drain();
  assert.equal(blocked().length, 1);
  const [level, fields, msg] = blocked()[0]!;
  assert.equal(level, 'warn');
  assert.equal(msg, 'notification blocked: channel visibility unknown (fail-closed)');
  assert.deepEqual(fields, {
    serverId,
    channelId,
    messageId,
    blockedUsers: 1,
    suppressedSinceLastLog: 0,
  });

  // Mismo canal dentro del intervalo: se calla y se cuenta.
  clock = 30_000;
  gate.publish(pending([{ userId: mentioned, mention: true, allowed: true }]));
  gate.publish(pending([{ userId: allLevel, mention: false, allowed: true }]));
  await gate.drain();
  assert.equal(blocked().length, 1);

  // Otro canal: su propio límite.
  gate.publish({
    ...pending([{ userId: mentioned, mention: true, allowed: true }]),
    channelId: otherChannel,
  });
  await gate.drain();
  assert.equal(blocked().length, 2);

  // Pasado el intervalo vuelve a avisar, con lo que se calló.
  clock = 60_001;
  gate.publish(pending([{ userId: mentioned, mention: true, allowed: true }]));
  await gate.drain();
  assert.equal(blocked().length, 3);
  assert.equal(blocked()[2]![1].suppressedSinceLastLog, 2);
});

test('nothing is warned when visibility is known or nobody was going to be notified', async () => {
  const { entries, logger } = spyLogger();
  const { realtime, pushNotifier } = recorders();
  let answer: Set<string> | null = new Set();
  const gate = createNotificationGate({
    visibility: { visibleUsers: async () => answer },
    realtime,
    push: pushNotifier,
    logger,
  });

  // Se sabe (aunque no lo vea nadie): no es un bloqueo.
  gate.publish(pending([{ userId: hidden, mention: true, allowed: true }]));
  // Nadie habilitado por sus preferencias: ni se pregunta a servers.
  answer = null;
  gate.publish(pending([{ userId: mutedMention, mention: true, allowed: false }]));
  await gate.drain();

  assert.deepEqual(entries, []);
});

test('the gate never throws and does nothing without candidates', async () => {
  const { entries, logger } = spyLogger();
  const visibility: ChannelVisibility = {
    visibleUsers: async () => {
      throw new Error('boom');
    },
  };
  const { effects, realtime, pushNotifier } = recorders();
  const gate = createNotificationGate({ visibility, realtime, push: pushNotifier, logger });

  gate.publish(pending([]));
  assert.doesNotThrow(() =>
    gate.publish(pending([{ userId: mentioned, mention: true, allowed: true }])),
  );
  await gate.drain();

  assert.deepEqual(effects, []);
  assert.equal(entries.at(-1)?.[2], 'notification decision failed');
});

test('the immediate gate publishes synchronously as if everyone could see the channel', () => {
  const { effects, push, realtime, pushNotifier } = recorders();
  immediateNotificationGate(realtime, pushNotifier).publish(
    pending([{ userId: allLevel, mention: false, allowed: true }]),
  );
  assert.deepEqual(
    effects.map((effect) => effect.type),
    ['channel.notification'],
  );
  assert.deepEqual(
    push.map((effect) => effect.type),
    ['message'],
  );
});

// ---------------------------------------------------------------------------
// Proyección de message.created con preferencias (tx falso).
// ---------------------------------------------------------------------------

interface SettingRow {
  userId: string;
  scopeType: 'server' | 'channel';
  scopeId?: string;
  level: NotificationLevel | null;
  muted: boolean;
}

const channelRow = (event: MessageCreatedEvent): ChannelRow => ({
  serverId,
  lastMessageId: event.messageId,
  lastMessageAt: event.createdAt,
  deletedAt: null,
});

/** Tx falso: canal vivo que avanza, las menciones dadas y las preferencias dadas. */
const fakeTx = (event: MessageCreatedEvent, inserted: string[], settings: SettingRow[]) => {
  const queries: string[] = [];
  const rows: unknown[][] = [[channelRow(event)], inserted.map((userId) => ({ userId }))];
  return {
    queries,
    tx: {
      $executeRaw: async () => 1,
      $queryRaw: async (strings: TemplateStringsArray) => {
        const statement = strings.join('?').replace(/\s+/g, ' ');
        queries.push(statement);
        if (/pg_advisory_xact_lock/.test(statement)) return [{ locked: 1 }];
        if (/AS gone/.test(statement)) return [{ gone: false }];
        if (/FROM notification_settings/.test(statement)) return settings;
        return rows.shift() ?? [];
      },
    } as unknown as Tx,
  };
};

const message = (mentions: string[]): MessageCreatedEvent => ({
  eventId: randomUUID(),
  type: 'message.created',
  channelId,
  messageId,
  authorId,
  createdAt,
  mentions,
  serverId,
});

const candidatesOf = (result: ProjectionResult) =>
  (result.notifications?.candidates ?? []).map(({ userId, mention, allowed }) => ({
    userId,
    mention,
    allowed,
  }));

test('projection: mention rows are always stored; allowed follows each user effective level', async () => {
  const [plain, channelMuted, serverMuted, levelNone] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const event = message([plain, channelMuted, serverMuted, levelNone]);
  const { tx, queries } = fakeTx(
    event,
    [plain, channelMuted, serverMuted, levelNone],
    [
      { userId: channelMuted, scopeType: 'channel', level: null, muted: true },
      { userId: serverMuted, scopeType: 'server', level: null, muted: true },
      { userId: serverMuted, scopeType: 'channel', level: 'all', muted: false },
      { userId: levelNone, scopeType: 'server', level: 'none', muted: false },
    ],
  );

  const result = await projectMessagingEvent(tx, event);

  assert.ok(queries.some((q) => q.includes('INSERT INTO mentions')));
  // Una sola consulta de preferencias para todos los destinatarios.
  assert.equal(queries.filter((q) => q.includes('FROM notification_settings')).length, 1);
  assert.deepEqual(candidatesOf(result), [
    { userId: plain, mention: true, allowed: true },
    { userId: channelMuted, mention: true, allowed: false },
    { userId: serverMuted, mention: true, allowed: false },
    { userId: levelNone, mention: true, allowed: false },
  ]);
});

test('projection: members with level all get a message candidate, without the author nor duplicates', async () => {
  const [follower, alsoMentioned, serverAll, mutedServerAll] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const event = message([alsoMentioned]);
  const { tx } = fakeTx(
    event,
    [alsoMentioned],
    [
      { userId: follower, scopeType: 'channel', level: 'all', muted: false },
      { userId: alsoMentioned, scopeType: 'channel', level: 'all', muted: false },
      { userId: serverAll, scopeType: 'server', level: 'all', muted: false },
      { userId: mutedServerAll, scopeType: 'server', level: 'all', muted: true },
      { userId: authorId, scopeType: 'channel', level: 'all', muted: false },
    ],
  );

  const result = await projectMessagingEvent(tx, event);

  assert.deepEqual(candidatesOf(result), [
    { userId: alsoMentioned, mention: true, allowed: true },
    { userId: follower, mention: false, allowed: true },
    { userId: serverAll, mention: false, allowed: true },
  ]);
});

test('projection: a channel set to mentions overrides a server set to all (no message candidate)', async () => {
  const user = randomUUID();
  const event = message([]);
  const { tx } = fakeTx(
    event,
    [],
    [
      { userId: user, scopeType: 'server', level: 'all', muted: false },
      { userId: user, scopeType: 'channel', level: 'mentions', muted: false },
    ],
  );

  const result = await projectMessagingEvent(tx, event);
  assert.equal(result.notifications, undefined);
});

test('projection in a thread: without its own setting it uses the parent channel one', async () => {
  const parentChannelId = randomUUID();
  const [parentMuted, parentAll, threadOwn, defaulted, serverMuted] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const event = { ...message([parentMuted, defaulted, serverMuted]), parentChannelId };
  const { tx, queries } = fakeTx(
    event,
    [parentMuted, defaulted, serverMuted],
    [
      {
        userId: parentMuted,
        scopeType: 'channel',
        scopeId: parentChannelId,
        level: null,
        muted: true,
      },
      {
        userId: parentAll,
        scopeType: 'channel',
        scopeId: parentChannelId,
        level: 'all',
        muted: false,
      },
      {
        userId: threadOwn,
        scopeType: 'channel',
        scopeId: parentChannelId,
        level: null,
        muted: true,
      },
      { userId: threadOwn, scopeType: 'channel', scopeId: channelId, level: 'all', muted: false },
      { userId: serverMuted, scopeType: 'server', scopeId: serverId, level: null, muted: true },
    ],
  );

  const result = await projectMessagingEvent(tx, event);

  // Una sola consulta, con el hilo y el padre.
  const settingsQueries = queries.filter((q) => q.includes('FROM notification_settings'));
  assert.equal(settingsQueries.length, 1);
  assert.match(settingsQueries[0] ?? '', /scope_id IN \(\?::uuid, \?::uuid\)/);
  // La fila de mención se guarda siempre (cuenta como no leída).
  assert.ok(queries.some((q) => q.includes('INSERT INTO mentions')));
  assert.deepEqual(candidatesOf(result), [
    { userId: parentMuted, mention: true, allowed: false },
    { userId: defaulted, mention: true, allowed: true },
    { userId: serverMuted, mention: true, allowed: false },
    { userId: parentAll, mention: false, allowed: true },
    { userId: threadOwn, mention: false, allowed: true },
  ]);
});

test('projection: a row of another channel never counts as the parent without parentChannelId', async () => {
  const other = randomUUID();
  const user = randomUUID();
  const event = message([user]);
  const { tx } = fakeTx(
    event,
    [user],
    [{ userId: user, scopeType: 'channel', scopeId: other, level: null, muted: true }],
  );
  // Sin parentChannelId la fila cae como la del canal, igual que hoy (la consulta
  // real solo trae la del canal: ver test/integration/notification-settings.test.ts).
  const result = await projectMessagingEvent(tx, event);
  assert.deepEqual(candidatesOf(result), [{ userId: user, mention: true, allowed: false }]);
});

test('the processor hands the notifications to the gate only once the event is applied', async () => {
  const user = randomUUID();
  const event = message([user]);
  const { tx } = fakeTx(event, [user], []);
  const handed: PendingNotifications[] = [];
  const db = {
    $transaction: async <T>(fn: (t: Tx) => Promise<T>) => fn(tx),
  } as unknown as TransactionalDb;
  const process = createEventProcessor(db, projectMessagingEvent, undefined, undefined, {
    publish: (p) => handed.push(p),
    drain: async () => undefined,
  });

  assert.equal(await process(event), 'applied');
  assert.equal(handed.length, 1);
  assert.equal(handed[0]?.candidates[0]?.userId, user);
});
