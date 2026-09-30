# discordia-notifications

Responsabilidad: Notificaciones in-app y push a partir de eventos de RabbitMQ, no leídas, marcado como leídas e historial. La DB solo persiste notificaciones, estado de lectura y device tokens.

**Estado:** esqueleto sin lógica de negocio. Hoy expone `/livez` y `/readyz`, un
Socket.IO autenticado y la infraestructura de RabbitMQ (conexión, colas con DLQ y un
consumidor de ejemplo apagado por defecto).

**Stack:** Node.js 24 · TypeScript (ESM) · PostgreSQL + Prisma 7 · RabbitMQ (amqplib) ·
Socket.IO + Redis adapter · pino.

## Setup local

### Requisitos

- Node 24 (`nvm use`, ver `.nvmrc`).
- Docker, con la infraestructura compartida de `discordia-infra` levantada.

### 1. Infraestructura compartida (PostgreSQL, RabbitMQ, Redis)

```bash
cd ../discordia-infra
docker compose up -d postgres rabbitmq redis
```

Este servicio usa esas instancias: su propia base `discordia_notifications` en el
PostgreSQL compartido, los exchanges `discordia.messaging` y `discordia.servers`, y
Redis para la revocación de tokens y el adapter de Socket.IO.

> Si `postgres` no arranca porque el puerto 5432 está ocupado, hay un PostgreSQL del
> sistema corriendo en el host: `sudo systemctl stop postgresql`.

### 2a. Correr el servicio con Docker (contra la red de infra)

```bash
cp .env.example .env        # completar JWT_SECRET con el valor de discordia-infra/.env
docker compose up -d --build
```

- `notifications-migrate` crea la base `discordia_notifications` si no existe y aplica
  las migraciones (`prisma migrate deploy`). Reutiliza el stage `build` del Dockerfile.
- `notifications` arranca cuando el migrate termina bien, en `http://localhost:4040`.
- Se conectan a la red externa `discordia-infra_default` (configurable con
  `INFRA_NETWORK`) y usan los hosts `postgres`, `rabbitmq` y `redis` de infra.
- `JWT_SECRET` es obligatorio para **cualquier** comando de este compose (también
  `ps`, `logs` o `down`): se toma del entorno o del `.env` de este repo.

### 2b. Correr el servicio en el host (desarrollo)

```bash
nvm use
npm install
cp .env.example .env        # completar JWT_SECRET con el valor de discordia-infra/.env
npm run db:ensure           # crea discordia_notifications si no existe
npm run prisma:generate
npm run prisma:deploy
npm run dev
```

### 3. Verificar

```bash
curl -i http://localhost:4040/livez    # 200 {"status":"ok"}
curl -i http://localhost:4040/readyz   # 200 {"status":"ready","checks":{...}}
```

`/readyz` responde `503 {"status":"not ready","checks":{"redis":"unavailable",...}}`
indicando qué dependencia falla. `/livez` nunca consulta dependencias.

## Socket.IO

- Path: `/notifications/socket.io` (distinto del de messaging, que usa `/socket.io`).
- Auth: igual que `discordia-messaging`. El access token va en `auth.token`, firmado con
  `JWT_SECRET` y con `type: "access"`. Se rechaza si el token es anterior a
  `password_revoked:{userId}` en Redis.
- Al conectar, el socket entra a la room `user:{userId}`. Todavía no se emite ningún
  evento.
- Solo transporte WebSocket si se pasa por el gateway (el gateway solo proxya upgrades).

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:4040', {
  path: '/notifications/socket.io',
  auth: { token: accessToken },
  transports: ['websocket'],
});
```

> El gateway todavía no rutea este socket: hoy manda todos los upgrades a messaging.
> Mientras tanto, conectarse directo al puerto 4040.

## RabbitMQ

- Cada consumidor declara su propia cola durable `discordia-notifications.<propósito>` con
  `declareQueueWithDlq` (`src/infra/rabbitmq/topology.ts`). Los mensajes rechazados con
  `nack(requeue=false)` van al exchange `discordia.notifications.dlx` (direct) y de ahí a
  `<cola>.dlq`.
- La conexión se reintenta sola con backoff exponencial (hasta 30 s) y vuelve a declarar
  colas y consumidores en cada reconexión. Si el broker no está al arrancar, el servicio
  levanta igual y `/readyz` reporta `rabbitmq: unavailable`.
- `EXAMPLE_CONSUMER_ENABLED=true` activa un consumidor de ejemplo que solo loguea
  `message.created`. Su cola (`discordia-notifications.example-message-created`) es
  durable: si lo activás y después lo apagás, sigue acumulando mensajes hasta que la
  borres a mano (UI de management en `http://localhost:15672`).

## Variables de entorno

| Variable                      | Requerida | Default               | Descripción                                         |
| ----------------------------- | --------- | --------------------- | --------------------------------------------------- |
| `DATABASE_URL`                | sí        |                       | PostgreSQL, base `discordia_notifications`          |
| `RABBITMQ_URL`                | sí        |                       | Broker compartido                                   |
| `REDIS_URL`                   | sí        |                       | Revocación de tokens + adapter de Socket.IO         |
| `JWT_SECRET`                  | sí        |                       | Mismo secreto que gateway, users y messaging        |
| `PORT`                        | no        | `4040`                | HTTP + Socket.IO                                    |
| `LOG_LEVEL`                   | no        | `info`                | `trace`, `debug`, `info`, `warn`, `error` o `fatal` |
| `NODE_ENV`                    | no        | `development`         |                                                     |
| `RABBITMQ_MESSAGING_EXCHANGE` | no        | `discordia.messaging` | Exchange de eventos de messaging                    |
| `RABBITMQ_SERVERS_EXCHANGE`   | no        | `discordia.servers`   | Exchange de eventos de servers                      |
| `EXAMPLE_CONSUMER_ENABLED`    | no        | `false`               | Consumidor de ejemplo de `message.created`          |

La configuración falla al arrancar si falta una variable requerida
(`src/config/index.ts`). Nunca commitear `.env`; solo `.env.example`.

## Comandos

| Comando                                                       | Qué hace                                                          |
| ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `npm run dev`                                                 | Servidor con recarga (`tsx watch`)                                |
| `npm run build` / `npm start`                                 | Compila a `dist/` y lo ejecuta                                    |
| `npm test`                                                    | Tests unitarios (sin dependencias externas)                       |
| `npm run test:coverage`                                       | Unitarios con gate de 70% (líneas, branches, funciones)           |
| `npm run test:integration`                                    | `/readyz` contra PostgreSQL, RabbitMQ y Redis reales (usa `.env`) |
| `npm run lint` / `npm run typecheck` / `npm run format:check` | Chequeos estáticos                                                |
| `npm run check`                                               | Formato + lint + typecheck + coverage + build                     |
| `npm run db:ensure`                                           | Crea la base de `DATABASE_URL` si no existe                       |
| `npm run prisma:generate`                                     | Genera el cliente en `src/generated/prisma`                       |
| `npm run prisma:migrate`                                      | Crea una migración nueva (desarrollo)                             |
| `npm run prisma:deploy`                                       | Aplica las migraciones pendientes                                 |

## CI

`.github/workflows/ci.yml` corre en push a `main`/`dev` y en PRs, con tres jobs:

- **Static checks:** Prisma validate, formato, lint, typecheck y build.
- **Unit tests:** unitarios con el gate del 70%.
- **Integración:** `/readyz` contra service containers de PostgreSQL 17, RabbitMQ 4 y
  Redis 7, después de aplicar todas las migraciones sobre una base limpia.

Para que el CI bloquee el merge hay que marcarlo como check obligatorio en la branch
protection de GitHub.
