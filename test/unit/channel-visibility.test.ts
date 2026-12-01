import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createChannelVisibility,
  everyoneCanSee,
  unavailableVisibility,
} from '../../src/visibility/channel-visibility.js';
import type { ChannelVisibilityOptions } from '../../src/visibility/channel-visibility.js';
import { spyLogger } from '../helpers/fake-io.js';

type Reply = { status: number; body?: unknown } | Error | ((userIds: string[]) => Reply);

/**
 * servers falso: responde en orden con `replies` (después, todos los pedidos ven
 * el canal). Registra cada request.
 */
const setup = (replies: Reply[] = [], options: Partial<ChannelVisibilityOptions> = {}) => {
  const requests: Array<{ url: string; headers: Record<string, string>; userIds: string[] }> = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const { entries, logger } = spyLogger();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const { userIds } = JSON.parse(String(init.body)) as { userIds: string[] };
    requests.push({ url, headers: init.headers as Record<string, string>, userIds });
    let reply = replies.shift() ?? { status: 200, body: { visibleUserIds: userIds } };
    if (typeof reply === 'function') reply = reply(userIds);
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
  }) as typeof fetch;
  const visibility = createChannelVisibility({
    baseUrl: 'http://servers:4020/',
    logger,
    fetch: fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return {
    visibility,
    requests,
    sleeps,
    entries,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

const channelId = randomUUID();
const [ana, bruno, carla] = [randomUUID(), randomUUID(), randomUUID()];

test('asks servers which users can see the channel, with the internal token', async () => {
  const { visibility, requests } = setup(
    [{ status: 200, body: { channelId, serverId: randomUUID(), visibleUserIds: [ana] } }],
    { internalToken: 'internal-secret' },
  );

  assert.deepEqual(await visibility.visibleUsers(channelId, [ana, bruno]), new Set([ana]));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, `http://servers:4020/internal/channels/${channelId}/visibility`);
  assert.equal(requests[0]?.headers['x-internal-token'], 'internal-secret');
  assert.deepEqual(requests[0]?.userIds, [ana, bruno]);
});

test('caches per channel and user for the TTL, and only asks for the missing users', async () => {
  const { visibility, requests, advance } = setup(
    [{ status: 200, body: { visibleUserIds: [ana] } }],
    { ttlMs: 30_000 },
  );

  await visibility.visibleUsers(channelId, [ana, bruno]);
  assert.deepEqual(await visibility.visibleUsers(channelId, [ana, bruno]), new Set([ana]));
  assert.equal(requests.length, 1, 'served from the cache');

  // Carla no estaba: solo se pregunta por ella.
  await visibility.visibleUsers(channelId, [ana, carla]);
  assert.deepEqual(requests[1]?.userIds, [carla]);

  advance(30_001);
  await visibility.visibleUsers(channelId, [ana]);
  assert.equal(requests.length, 3, 'expired entries are asked again');
});

test('splits more than 400 users into requests of at most 400 ids', async () => {
  const users = Array.from({ length: 2500 }, () => randomUUID());
  const { visibility, requests } = setup();

  const visible = await visibility.visibleUsers(channelId, users);

  assert.equal(visible?.size, 2500);
  assert.deepEqual(
    requests.map((request) => request.userIds.length),
    [400, 400, 400, 400, 400, 400, 100],
  );
});

test('a 404 (channel deleted in servers) means nobody sees it, and is not a failure', async () => {
  const { visibility, entries } = setup([{ status: 404 }]);
  assert.deepEqual(await visibility.visibleUsers(channelId, [ana]), new Set());
  assert.equal(entries.length, 0);
});

test('5xx, 429 and network errors are retried with backoff; a 4xx is not', async () => {
  const transient = setup([{ status: 503 }, { status: 429 }]);
  assert.deepEqual(await transient.visibility.visibleUsers(channelId, [ana]), new Set([ana]));
  assert.deepEqual(transient.sleeps, [200, 400]);

  const network = setup([
    new TypeError('fetch failed'),
    new TypeError('fetch failed'),
    new TypeError('fetch failed'),
  ]);
  assert.equal(await network.visibility.visibleUsers(channelId, [ana]), null);
  assert.equal(network.requests.length, 3);
  assert.equal(
    network.entries.at(-1)?.[2],
    'channel visibility unavailable; not notifying (fail-closed)',
  );

  const rejected = setup([{ status: 400 }]);
  assert.equal(await rejected.visibility.visibleUsers(channelId, [ana]), null);
  assert.equal(rejected.requests.length, 1);
  assert.deepEqual(rejected.sleeps, []);
});

test('an unexpected body is a failure (fail-closed)', async () => {
  const { visibility } = setup([
    { status: 200, body: { nope: true } },
    { status: 200, body: { nope: true } },
    { status: 200, body: { nope: true } },
  ]);
  assert.equal(await visibility.visibleUsers(channelId, [ana]), null);
});

test('the circuit opens after consecutive failures, answers null right away, and tries again later', async () => {
  const failing = (): Reply => ({ status: 503 });
  const { visibility, requests, advance, entries } = setup(Array.from({ length: 6 }, failing), {
    retryDelaysMs: [],
    failureThreshold: 3,
    cooldownMs: 10_000,
  });

  for (let i = 0; i < 3; i += 1)
    assert.equal(await visibility.visibleUsers(channelId, [ana]), null);
  assert.equal(requests.length, 3);
  assert.equal(entries.at(-1)?.[1].circuitOpen, true);

  // Abierto: ni siquiera llama.
  assert.equal(await visibility.visibleUsers(channelId, [bruno]), null);
  assert.equal(requests.length, 3);

  // Pasado el cooldown prueba de nuevo; si falla, vuelve a abrir.
  advance(10_001);
  assert.equal(await visibility.visibleUsers(channelId, [bruno]), null);
  assert.equal(requests.length, 4);
  assert.equal(await visibility.visibleUsers(channelId, [bruno]), null);
  assert.equal(requests.length, 4);

  // Cuando servers vuelve, una respuesta buena cierra el circuito.
  advance(10_001);
  const recovered = setup([], { retryDelaysMs: [], failureThreshold: 3 });
  assert.deepEqual(await recovered.visibility.visibleUsers(channelId, [carla]), new Set([carla]));
});

test('a cached answer is served even while the circuit is open', async () => {
  const { visibility, requests } = setup(
    [{ status: 200, body: { visibleUserIds: [ana] } }, { status: 503 }],
    { retryDelaysMs: [], failureThreshold: 1 },
  );
  await visibility.visibleUsers(channelId, [ana]);
  assert.equal(await visibility.visibleUsers(channelId, [bruno]), null);
  assert.deepEqual(await visibility.visibleUsers(channelId, [ana]), new Set([ana]));
  assert.equal(requests.length, 2);
});

test('no users means no request; ids are normalized to lower case', async () => {
  const { visibility, requests } = setup();
  assert.deepEqual(await visibility.visibleUsers(channelId, []), new Set());
  assert.equal(requests.length, 0);

  const upper = ana.toUpperCase();
  assert.deepEqual(await visibility.visibleUsers(channelId, [upper, ana]), new Set([ana]));
  assert.deepEqual(requests[0]?.userIds, [ana]);
});

test('the fallbacks: unavailable never knows; everyoneCanSee sees everything', async () => {
  assert.equal(await unavailableVisibility.visibleUsers(channelId, [ana]), null);
  assert.deepEqual(
    await everyoneCanSee.visibleUsers(channelId, [ana.toUpperCase()]),
    new Set([ana]),
  );
});

// ---------------------------------------------------------------------------
// visibleChannels (H-06): qué canales de una lista ve un usuario.
// ---------------------------------------------------------------------------

/** servers falso para los dos endpoints, con la verdad en `canSee` (canal → usuarios). */
const twoWaySetup = (canSee: Map<string, Set<string>>, failing = false) => {
  const requests: Array<{ url: string; body: Record<string, string[]> }> = [];
  let clock = 1_000_000;
  const { entries, logger } = spyLogger();
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, string[]>;
    requests.push({ url, body });
    if (failing) return new Response('{}', { status: 503 });
    if (body.channelIds) {
      const userId = url.split('/internal/users/')[1]!.split('/')[0]!;
      const visibleChannelIds = body.channelIds.filter((id) => canSee.get(id)?.has(userId));
      return new Response(JSON.stringify({ userId, visibleChannelIds }), { status: 200 });
    }
    const channel = url.split('/internal/channels/')[1]!.split('/')[0]!;
    const visibleUserIds = (body.userIds ?? []).filter((id) => canSee.get(channel)?.has(id));
    return new Response(JSON.stringify({ visibleUserIds }), { status: 200 });
  }) as typeof fetch;
  const visibility = createChannelVisibility({
    baseUrl: 'http://servers:4020',
    logger,
    fetch: fetchImpl,
    now: () => clock,
    sleep: async () => undefined,
    retryDelaysMs: [],
  });
  return {
    visibility,
    requests,
    entries,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

test('visibleChannels asks servers once for the whole list of a user', async () => {
  const [general, staff, thread] = [randomUUID(), randomUUID(), randomUUID()];
  const { visibility, requests } = twoWaySetup(
    new Map([
      [general, new Set([ana])],
      [staff, new Set([bruno])],
      [thread, new Set([bruno])],
    ]),
  );

  assert.deepEqual(
    await visibility.visibleChannels(ana, [general, staff, thread.toUpperCase()]),
    new Set([general]),
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, `http://servers:4020/internal/users/${ana}/visible-channels`);
  assert.deepEqual(requests[0]?.body, { channelIds: [general, staff, thread] });
});

test('both directions share the cache per channel and user', async () => {
  const [general, staff] = [randomUUID(), randomUUID()];
  const { visibility, requests, advance } = twoWaySetup(
    new Map([
      [general, new Set([ana, bruno])],
      [staff, new Set([bruno])],
    ]),
  );

  // Un message.created ya preguntó quién ve #general.
  await visibility.visibleUsers(general, [ana, bruno]);
  // GET /read-states de ana: #general sale de la caché; solo se pregunta por staff.
  assert.deepEqual(await visibility.visibleChannels(ana, [general, staff]), new Set([general]));
  assert.deepEqual(requests.at(-1)?.body, { channelIds: [staff] });
  // Y al revés: quién ve staff, para ana, ya se sabe.
  assert.deepEqual(await visibility.visibleUsers(staff, [ana]), new Set());
  assert.equal(requests.length, 2);

  // Vencido el TTL, se vuelve a preguntar.
  advance(60_000);
  await visibility.visibleChannels(ana, [general]);
  assert.equal(requests.length, 3);
});

test('visibleChannels: null if servers fails (the caller decides), warned', async () => {
  const { visibility, entries } = twoWaySetup(new Map(), true);
  assert.equal(await visibility.visibleChannels(ana, [randomUUID()]), null);
  assert.equal(
    entries.some(
      ([level, , msg]) => level === 'warn' && msg === 'user channel visibility unavailable',
    ),
    true,
  );
  assert.deepEqual(await visibility.visibleChannels(ana, []), new Set());
});

test('visibleChannels of the fallbacks: everyone sees everything; unavailable is null', async () => {
  const id = randomUUID();
  assert.deepEqual(await everyoneCanSee.visibleChannels(ana, [id]), new Set([id]));
  assert.equal(await unavailableVisibility.visibleChannels(ana, [id]), null);
});
