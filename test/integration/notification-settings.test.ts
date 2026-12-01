import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import {
  createEventProcessor,
  projectMessagingEvent,
  projectServersEvent,
} from '../../src/consumers/event-processor.js';
import type { MessageCreatedEvent, ServersEvent } from '../../src/events/schemas.js';
import { disconnectPrisma, prisma } from '../../src/infra/database/prisma.js';
import { createNotificationGate } from '../../src/notification-settings/notification-gate.js';
import { createNotificationSettingsRepository } from '../../src/notification-settings/notification-settings.repository.js';
import type { PushEffect, PushNotifier } from '../../src/push/notifier.js';
import { noopNotifier } from '../../src/realtime/notifier.js';
import type { RealtimeEffect, RealtimeNotifier } from '../../src/realtime/notifier.js';
import { createReadStatesRepository } from '../../src/read-states/read-states.repository.js';
import type { ChannelVisibility } from '../../src/visibility/channel-visibility.js';
import { spyLogger } from '../helpers/fake-io.js';
import { timeuuidFor } from '../helpers/timeuuid.js';

// Requiere PostgreSQL con las migraciones aplicadas (DATABASE_URL). La API y el
// procesamiento usan los repositorios reales; la visibilidad (servers), el socket y
// el push son falsos y registran lo que se publicaría.

// Relativo a ahora, como history.test.ts: el historial solo devuelve los últimos
// NOTIFICATION_HISTORY_DAYS (30) días, y una fecha fija deja de estar adentro.
const base = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 60_000) * 60_000;
const at = (minute: number): Date => new Date(base + minute * 60_000);

test('notification settings against PostgreSQL', async (t) => {
  const created = {
    users: [] as string[],
    servers: [] as string[],
    channels: [] as string[],
    events: [] as string[],
  };
  const track = <K extends keyof typeof created>(kind: K) => {
    const id = randomUUID();
    created[kind].push(id);
    return id;
  };

  // Lo que se publicaría: efectos de socket y push, después del gate.
  const published: RealtimeEffect[] = [];
  const pushes: PushEffect[] = [];
  const realtime: RealtimeNotifier = {
    ...noopNotifier,
    publish: (effects) => {
      published.push(...effects);
    },
  };
  const push: PushNotifier = {
    publish: (effects) => {
      pushes.push(...effects);
    },
    drain: async () => undefined,
  };
  // servers falso: quién NO puede ver cada canal (por defecto, todos lo ven).
  const hiddenFrom = new Map<string, Set<string>>();
  let serversDown = false;
  const visibility: ChannelVisibility = {
    visibleUsers: async (channelId, userIds) =>
      serversDown ? null : new Set(userIds.filter((id) => !hiddenFrom.get(channelId)?.has(id))),
  };
  const gate = createNotificationGate({ visibility, realtime, push, logger: spyLogger().logger });
  const processMessaging = createEventProcessor(
    prisma,
    projectMessagingEvent,
    realtime,
    push,
    gate,
  );
  const processServers = createEventProcessor(prisma, projectServersEvent, realtime);

  const repository = createNotificationSettingsRepository(prisma);
  const app = createApp({
    readiness: async () => ({ ready: true, checks: {} }),
    readStates: createReadStatesRepository(prisma),
    notificationSettings: repository,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      app.close((error) => (error ? reject(error) : resolve())),
    );
    const userId = { in: created.users };
    await prisma.notificationSetting.deleteMany({ where: { userId } });
    await prisma.mention.deleteMany({ where: { userId } });
    await prisma.readState.deleteMany({ where: { userId } });
    await prisma.serverMembership.deleteMany({ where: { userId } });
    await prisma.channel.deleteMany({ where: { channelId: { in: created.channels } } });
    await prisma.deletedServer.deleteMany({ where: { serverId: { in: created.servers } } });
    await prisma.processedEvent.deleteMany({ where: { eventId: { in: created.events } } });
    await disconnectPrisma();
  });

  const request = (method: string, path: string, userId: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-user-id': userId },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const serversEvent = async (event: ServersEvent) => {
    created.events.push(event.eventId);
    return processServers(event);
  };
  const join = (serverId: string, userId: string) =>
    serversEvent({
      eventId: randomUUID(),
      type: 'membership.added',
      payload: { serverId, userId, joinedAt: at(0) },
    });

  /** Un servidor con su canal y estos miembros; el canal queda conocido con un mensaje. */
  const community = async (members: number) => {
    const serverId = track('servers');
    const channelId = track('channels');
    const users = Array.from({ length: members }, () => track('users'));
    for (const userId of users) await join(serverId, userId);
    return { serverId, channelId, users };
  };

  let minute = 1;
  const send = async (
    serverId: string,
    channelId: string,
    authorId: string,
    mentions: string[] = [],
    parentChannelId?: string,
  ) => {
    minute += 1;
    const event: MessageCreatedEvent = {
      eventId: randomUUID(),
      type: 'message.created',
      channelId,
      messageId: timeuuidFor(at(minute)),
      authorId,
      createdAt: at(minute),
      mentions,
      serverId,
      ...(parentChannelId ? { parentChannelId } : {}),
    };
    created.events.push(event.eventId);
    published.length = 0;
    pushes.length = 0;
    assert.equal(await processMessaging(event), 'applied');
    await gate.drain();
    return event;
  };
  const kindsFor = (userId: string) =>
    published
      .filter((effect) => 'userId' in effect && effect.userId === userId)
      .map((effect) =>
        effect.type === 'mention.received' ? `mention:${effect.notify}` : effect.type,
      );
  const pushedTo = (userId: string) =>
    pushes.filter((effect) => effect.userId === userId).map((e) => e.type);

  await t.test('the CHECKs reject what the API would never store', async () => {
    const [user, serverId] = [track('users'), track('servers')];
    const insert = (scopeType: string, scopeId: string, level: string | null, muted: boolean) =>
      prisma.$executeRaw`
        INSERT INTO notification_settings (user_id, scope_type, scope_id, server_id, level, muted)
        VALUES (${user}::uuid, ${scopeType}, ${scopeId}::uuid, ${serverId}::uuid, ${level}, ${muted})
      `;
    await assert.rejects(
      insert('guild', serverId, 'all', false),
      /notification_settings_scope_type/,
    );
    await assert.rejects(insert('server', serverId, 'loud', false), /notification_settings_level/);
    await assert.rejects(
      insert('server', randomUUID(), 'all', false),
      /notification_settings_server_scope/,
    );
    await assert.rejects(
      insert('channel', randomUUID(), null, false),
      /notification_settings_not_empty/,
    );
    assert.equal(await insert('channel', randomUUID(), null, true), 1);
  });

  await t.test(
    'PUT, GET and DELETE: only active members, empty settings are not stored',
    async () => {
      const { serverId, channelId, users } = await community(1);
      const [member] = users as [string];
      const outsider = track('users');

      const saved = await request('PUT', `/notification-settings/servers/${serverId}`, member, {
        level: 'none',
        muted: false,
      });
      assert.equal(saved.status, 200);
      assert.equal(
        (
          await request('PUT', `/notification-settings/servers/${serverId}`, outsider, {
            level: 'all',
            muted: false,
          })
        ).status,
        404,
      );

      // Un canal que todavía no tuvo mensajes: se guarda con su serverId.
      assert.equal(
        (
          await request('PUT', `/notification-settings/channels/${channelId}`, member, {
            serverId,
            level: null,
            muted: true,
          })
        ).status,
        200,
      );
      const listed = await (await request('GET', '/notification-settings', member)).json();
      assert.deepEqual(listed, {
        servers: [{ serverId, level: 'none', muted: false }],
        channels: [{ serverId, channelId, level: null, muted: true }],
      });

      const effective = await (
        await request(
          'GET',
          `/notification-settings/effective?serverId=${serverId}&channelId=${channelId}`,
          member,
        )
      ).json();
      assert.deepEqual(effective, {
        serverId,
        channelId,
        level: 'none',
        muted: true,
        source: 'channel',
      });

      // level null + muted false = sin configurar: se borra la fila.
      await request('PUT', `/notification-settings/channels/${channelId}`, member, {
        serverId,
        level: null,
        muted: false,
      });
      assert.equal(
        await prisma.notificationSetting.count({ where: { userId: member, scopeType: 'channel' } }),
        0,
      );
      assert.equal(
        (await request('DELETE', `/notification-settings/servers/${serverId}`, member)).status,
        204,
      );
      assert.deepEqual(await (await request('GET', '/notification-settings', member)).json(), {
        servers: [],
        channels: [],
      });
    },
  );

  await t.test('a known channel must belong to the server of the body', async () => {
    const { serverId, channelId, users } = await community(2);
    const [author, member] = users as [string, string];
    await send(serverId, channelId, author);
    const other = await community(1);
    await join(other.serverId, member);

    const response = await request('PUT', `/notification-settings/channels/${channelId}`, member, {
      serverId: other.serverId,
      level: 'all',
      muted: false,
    });
    assert.equal(response.status, 404);
  });

  await t.test(
    '#64: a muted channel still counts the mention, but there is no highlight nor push',
    async () => {
      const { serverId, channelId, users } = await community(2);
      const [author, muted] = users as [string, string];
      await request('PUT', `/notification-settings/channels/${channelId}`, muted, {
        serverId,
        level: null,
        muted: true,
      });

      const event = await send(serverId, channelId, author, [muted]);

      assert.deepEqual(kindsFor(muted), ['mention:false']);
      assert.deepEqual(pushedTo(muted), []);
      // CA1: sigue contando como no leído, con la mención.
      assert.equal(
        await prisma.mention.count({ where: { userId: muted, messageId: event.messageId } }),
        1,
      );
      const unread = (await (
        await fetch(`${base}/read-states`, { headers: { 'x-user-id': muted } })
      ).json()) as {
        servers: Array<{ channels: Array<{ channelId: string; mentionCount: number }> }>;
      };
      assert.equal(
        unread.servers[0]?.channels.find((c) => c.channelId === channelId)?.mentionCount,
        1,
      );

      // CA3: al desilenciar vuelve a notificar.
      await request('DELETE', `/notification-settings/channels/${channelId}`, muted);
      await send(serverId, channelId, author, [muted]);
      assert.deepEqual(kindsFor(muted), ['mention:true']);
      assert.deepEqual(pushedTo(muted), ['mention']);
    },
  );

  await t.test('#64 CA2: a muted server silences every channel, even one set to all', async () => {
    const { serverId, channelId, users } = await community(2);
    const [author, member] = users as [string, string];
    await request('PUT', `/notification-settings/servers/${serverId}`, member, {
      level: null,
      muted: true,
    });
    await request('PUT', `/notification-settings/channels/${channelId}`, member, {
      serverId,
      level: 'all',
      muted: false,
    });

    await send(serverId, channelId, author, [member]);
    assert.deepEqual(kindsFor(member), ['mention:false']);
    assert.deepEqual(pushedTo(member), []);
  });

  await t.test(
    '#65: all notifies every message; the channel level wins over the server',
    async () => {
      const { serverId, channelId, users } = await community(4);
      const [author, follower, quiet, defaulted] = users as [string, string, string, string];
      await request('PUT', `/notification-settings/channels/${channelId}`, follower, {
        serverId,
        level: 'all',
        muted: false,
      });
      await request('PUT', `/notification-settings/servers/${serverId}`, quiet, {
        level: 'all',
        muted: false,
      });
      await request('PUT', `/notification-settings/channels/${channelId}`, quiet, {
        serverId,
        level: 'mentions',
        muted: false,
      });
      await request('PUT', `/notification-settings/channels/${channelId}`, author, {
        serverId,
        level: 'all',
        muted: false,
      });

      await send(serverId, channelId, author);

      assert.deepEqual(kindsFor(follower), ['channel.notification']);
      assert.deepEqual(pushedTo(follower), ['message']);
      assert.deepEqual(kindsFor(quiet), []);
      assert.deepEqual(kindsFor(defaulted), []);
      assert.deepEqual(kindsFor(author), [], 'the author is never notified');

      // Con mención no se duplica: una sola notificación (la de la mención).
      await send(serverId, channelId, author, [follower]);
      assert.deepEqual(kindsFor(follower), ['mention:true']);
      assert.deepEqual(pushedTo(follower), ['mention']);
    },
  );

  await t.test(
    'none: no highlight even for mentions; channel messages are not in the history',
    async () => {
      const { serverId, channelId, users } = await community(3);
      const [author, none, follower] = users as [string, string, string];
      await request('PUT', `/notification-settings/servers/${serverId}`, none, {
        level: 'none',
        muted: false,
      });
      await request('PUT', `/notification-settings/channels/${channelId}`, follower, {
        serverId,
        level: 'all',
        muted: false,
      });

      await send(serverId, channelId, author, [none]);
      assert.deepEqual(kindsFor(none), ['mention:false']);

      await send(serverId, channelId, author);
      const history = (await (
        await fetch(`${base}/read-states/history`, { headers: { 'x-user-id': follower } })
      ).json()) as {
        items: unknown[];
      };
      assert.deepEqual(history.items, [], 'all-level messages do not go to the history');
      const noneHistory = (await (
        await fetch(`${base}/read-states/history`, { headers: { 'x-user-id': none } })
      ).json()) as {
        items: Array<{ type: string }>;
      };
      assert.deepEqual(
        noneHistory.items.map((item) => item.type),
        ['mention'],
        'mentions of a silenced channel are in the history',
      );
    },
  );

  await t.test(
    'H-07: a thread without its own setting uses its parent channel; the server mute stays absolute',
    async () => {
      const { serverId, channelId: parent, users } = await community(6);
      const [author, parentMuted, parentAll, threadOwn, defaulted, serverMuted] = users as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      const thread = track('channels');
      const channelSetting = (
        channel: string,
        userId: string,
        level: string | null,
        muted = false,
      ) =>
        request('PUT', `/notification-settings/channels/${channel}`, userId, {
          serverId,
          level,
          muted,
        });
      await channelSetting(parent, parentMuted, null, true);
      await channelSetting(parent, parentAll, 'all');
      await channelSetting(parent, threadOwn, null, true);
      await channelSetting(thread, threadOwn, 'all');
      await request('PUT', `/notification-settings/servers/${serverId}`, serverMuted, {
        level: null,
        muted: true,
      });

      const mentioned = [parentMuted, defaulted, serverMuted];
      const event = await send(serverId, thread, author, mentioned, parent);
      // Padre silenciado: la mención no notifica, pero cuenta como no leída (del hilo).
      assert.deepEqual(kindsFor(parentMuted), ['mention:false']);
      assert.deepEqual(pushedTo(parentMuted), []);
      assert.equal(
        await prisma.mention.count({ where: { userId: parentMuted, messageId: event.messageId } }),
        1,
      );
      const unread = (await (
        await fetch(`${base}/read-states`, { headers: { 'x-user-id': parentMuted } })
      ).json()) as {
        servers: Array<{ channels: Array<{ channelId: string; mentionCount: number }> }>;
      };
      assert.equal(
        unread.servers[0]?.channels.find((c) => c.channelId === thread)?.mentionCount,
        1,
      );
      // Padre sin configurar: el default de hoy (solo menciones).
      assert.deepEqual(kindsFor(defaulted), ['mention:true']);
      // Padre sin configurar y servidor silenciado: nada.
      assert.deepEqual(kindsFor(serverMuted), ['mention:false']);
      assert.deepEqual(pushedTo(serverMuted), []);
      // Padre en "todos": avisa aunque no lo mencionen. La del hilo gana a la del padre.
      assert.deepEqual(kindsFor(parentAll), ['channel.notification']);
      assert.deepEqual(kindsFor(threadOwn), ['channel.notification']);

      // Sin mención: solo los que quedan en "todos".
      await send(serverId, thread, author, [], parent);
      assert.deepEqual(kindsFor(parentAll), ['channel.notification']);
      assert.deepEqual(kindsFor(threadOwn), ['channel.notification']);
      assert.deepEqual(kindsFor(defaulted), []);
      assert.deepEqual(kindsFor(parentMuted), []);

      // Un message.created sin parentChannelId se comporta como hoy: el padre no cuenta.
      await send(serverId, thread, author, [parentMuted]);
      assert.deepEqual(kindsFor(parentMuted), ['mention:true']);
      assert.deepEqual(kindsFor(parentAll), []);
      assert.deepEqual(kindsFor(threadOwn), ['channel.notification']);

      // Fuera del hilo, el canal padre sigue igual que antes.
      await send(serverId, parent, author, [parentMuted]);
      assert.deepEqual(kindsFor(parentMuted), ['mention:false']);
      assert.deepEqual(kindsFor(parentAll), ['channel.notification']);
      assert.deepEqual(kindsFor(threadOwn), []);

      // /effective con el padre usa la misma resolución; sin él, como hoy.
      const effective = async (userId: string, query: string) =>
        (await (
          await request(
            'GET',
            `/notification-settings/effective?serverId=${serverId}&channelId=${thread}${query}`,
            userId,
          )
        ).json()) as { level: string; muted: boolean; source: string };
      assert.deepEqual(await effective(parentMuted, `&parentChannelId=${parent}`), {
        serverId,
        channelId: thread,
        level: 'none',
        muted: true,
        source: 'channel',
      });
      assert.equal((await effective(parentMuted, '')).level, 'mentions');
      assert.equal((await effective(parentAll, `&parentChannelId=${parent}`)).level, 'all');
      assert.equal((await effective(threadOwn, `&parentChannelId=${parent}`)).level, 'all');
      assert.equal((await effective(defaulted, `&parentChannelId=${parent}`)).source, 'default');
      assert.equal((await effective(serverMuted, `&parentChannelId=${parent}`)).source, 'server');
    },
  );

  await t.test(
    'visibility: who cannot see the channel is not notified; servers down is fail-closed',
    async () => {
      const { serverId, channelId, users } = await community(3);
      const [author, hidden, follower] = users as [string, string, string];
      await request('PUT', `/notification-settings/channels/${channelId}`, follower, {
        serverId,
        level: 'all',
        muted: false,
      });
      hiddenFrom.set(channelId, new Set([hidden]));

      await send(serverId, channelId, author, [hidden]);
      // H-06: a quien no ve el canal no le llega nada, ni siquiera mention.received.
      assert.deepEqual(kindsFor(hidden), []);
      assert.deepEqual(kindsFor(follower), ['channel.notification']);

      serversDown = true;
      await send(serverId, channelId, author);
      assert.deepEqual(kindsFor(follower), []);
      assert.deepEqual(pushes, []);
      serversDown = false;
    },
  );

  await t.test(
    'channel.deleted, membership.revoked and server.deleted clean the settings',
    async () => {
      const { serverId, channelId, users } = await community(2);
      const [leaver, stayer] = users as [string, string];
      for (const userId of [leaver, stayer]) {
        await request('PUT', `/notification-settings/servers/${serverId}`, userId, {
          level: 'all',
          muted: false,
        });
        await request('PUT', `/notification-settings/channels/${channelId}`, userId, {
          serverId,
          level: null,
          muted: true,
        });
      }
      const count = (where: object) =>
        prisma.notificationSetting.count({ where: { serverId, ...where } });

      await serversEvent({
        eventId: randomUUID(),
        type: 'channel.deleted',
        payload: { serverId, channelId, deletedAt: at(50) },
      });
      assert.equal(await count({ scopeType: 'channel' }), 0);
      assert.equal(await count({ scopeType: 'server' }), 2);

      // Un revoked más viejo que su added no se aplica: no borra nada.
      await serversEvent({
        eventId: randomUUID(),
        type: 'membership.revoked',
        payload: { serverId, userId: stayer, revokedAt: new Date(at(0).getTime() - 60_000) },
      });
      assert.equal(await count({ userId: stayer }), 1);

      await serversEvent({
        eventId: randomUUID(),
        type: 'membership.revoked',
        payload: { serverId, userId: leaver, revokedAt: at(51) },
      });
      assert.equal(await count({ userId: leaver }), 0);
      assert.equal(await count({ userId: stayer }), 1);

      await serversEvent({
        eventId: randomUUID(),
        type: 'server.deleted',
        payload: { serverId, deletedAt: at(52) },
      });
      assert.equal(await count({}), 0);
    },
  );
});
