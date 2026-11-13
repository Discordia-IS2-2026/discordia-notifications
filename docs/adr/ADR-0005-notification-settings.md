# ADR 0005 — Silenciar y preferencias de notificación por canal y servidor

- Estado: Aceptado (2026-11-11)
- Fecha: 2026-10-26
- Autores: Luka Thaiel Araujo (Propuesto e implementación)
- Repos afectados: `discordia-notifications`, `discordia-servers` (endpoint interno de
  visibilidad), `discordia-gateway` (ruta `/notification-settings`), `discordia-web`
  (core y UI), `discordia-mobile`
- Relacionado con: #64 (silenciar canal o servidor), #65 (preferencias de notificación),
  SCRUM-81 CA1 (push que respeta el silenciado), ADR 0001, 0003 y 0004

## Contexto

Hoy la notificación destacada (toast en web, banner en mobile y push) sale de cada fila
nueva en `mentions` (`mention.received` y el efecto `push`), y no hay notificación por
mensaje sin mención. Se pide:

- #64: silenciar un canal o un servidor. Lo silenciado no genera notificación destacada,
  pero sigue contando como no leído. Se puede revertir.
- #65: elegir por canal o servidor el nivel "todos los mensajes", "solo menciones" o
  "ninguno". Si el canal y su servidor difieren, gana el canal.
- Que el push (web y Expo) respete todo lo anterior.

Desde los permisos por rol, no todos los miembros de un servidor ven todos sus canales
(`VIEW_CHANNEL`), y este servicio no lo sabe.

## Decisión

1. **Tabla `notification_settings`** `(user_id, scope_type 'server'|'channel', scope_id,
server_id, level 'all'|'mentions'|'none'|NULL, muted, updated_at)`, PK `(user_id,
scope_type, scope_id)`. `server_id` también en las filas de canal: autorización,
   limpieza y lectura de canal + servidor en una sola consulta. Una fila con `level NULL`
   y `muted false` no se guarda (es "sin configurar").
2. **Una sola regla** (`src/notification-settings/resolve.ts`): servidor silenciado →
   `none` (absoluto: ningún canal avisa aunque tenga su propio nivel); si no, canal
   silenciado → `none`; si no, el nivel del canal, el del servidor o el default
   `mentions`, en ese orden. "Gana el canal" vale para los niveles, no para el silenciado
   del servidor. `muted` está separado de `level` para que desilenciar vuelva al nivel
   elegido (#64 CA3).
3. **Los no leídos no cambian.** Las menciones se guardan siempre en `mentions` (badge e
   historial), y `mention.received` se emite siempre, con un campo nuevo `notify`. El
   cliente solo muestra el aviso con `notify: true`, y el push solo sale si `notify`.
4. **Nivel `all`:** a cada miembro con nivel efectivo `all` (salvo el autor y quien ya está
   mencionado) se le emite `channel.notification` a `user:{id}` (solo ids) y un push
   `message`. Esos mensajes no van al historial (#82): el historial sigue siendo menciones
   y DMs.
5. **Visibilidad sincrónica, después del commit.** `POST
/internal/channels/{channelId}/visibility` de discordia-servers (con
   `x-internal-token`) devuelve qué usuarios de una lista pueden ver el canal. Se aplica
   a las menciones y a `all`. La llamada se hace en un `NotificationGate`
   (`src/notification-settings/notification-gate.ts`) **fuera de la transacción**: la
   proyección resuelve las preferencias en la transacción (una sola consulta) y deja los
   candidatos; el gate pregunta a servers y publica. Así un servers lento no retiene el
   advisory lock del servidor ni frena otros eventos.
   - Caché por canal y usuario con TTL de 45 s, reintentos (200 ms y 400 ms) para 429,
     5xx y errores de red, timeout de 2 s y circuit breaker (5 fallos seguidos lo abren
     30 s). Lotes de hasta 400 ids por request (el body de servers tiene tope de 16 KiB).
   - **Fail-closed:** si no se sabe (servers caído, circuito abierto, sin
     `SERVERS_SERVICE_URL`), no se notifica a nadie. Los no leídos y el contador de
     menciones se proyectan igual (`mention.received` sale con `notify: false`).
   - **Que no pase en silencio:** cada notificación bloqueada por visibilidad
     indeterminada deja un warn solo con ids, como mucho uno por canal por minuto y con
     la cuenta de los que se callaron:
     `notification blocked: channel visibility unknown (fail-closed)`. Y sin
     `SERVERS_SERVICE_URL`, `/readyz` responde no-ready (`servers_url: unavailable`).
6. **Limpieza:** `channel.deleted` borra las preferencias del canal, `server.deleted` las
   del servidor, y `membership.revoked` (si se aplicó) las del usuario en ese servidor.
7. **API** `/notification-settings` (OpenAPI, tag `Notification settings`), con la ruta
   nueva en el gateway: `GET`, `GET /effective`, `PUT`/`DELETE /servers/{serverId}` y
   `PUT`/`DELETE /channels/{channelId}` (con `serverId` en el body). Para guardar hay que
   ser miembro activo; un canal ya conocido tiene que ser de ese servidor. Después de
   cada cambio, `notification_settings.updated` a `user:{id}`.

## Alternativas descartadas

- **Llamar a servers dentro de la transacción.** Más simple, pero retiene el lock del
  servidor durante la llamada (con reintentos, segundos) y bloquea a los demás eventos.
- **Dejar de emitir `mention.received` si está silenciado.** El cliente cuenta las
  menciones en vivo con ese evento: el badge dejaría de actualizarse (#64 CA1).
- **`level = 'none'` como silenciado.** Desilenciar no podría volver al nivel anterior.
- **`all` sin chequeo de visibilidad.** Avisaría de mensajes en canales privados a quien
  no los puede ver.
- **Que messaging mande en el evento a quién notificar.** Acopla messaging a las
  preferencias de notificación, que son de este servicio.

## Consecuencias

- Migración nueva (`notification_settings`, con CHECKs a mano) y la variable
  `SERVERS_SERVICE_URL` (sin ella, no hay notificaciones destacadas de canales).
- Primera dependencia sincrónica del servicio. `/readyz` exige que
  `SERVERS_SERVICE_URL` esté configurada (un despliegue sin ella queda no-ready y se ve
  en el healthcheck), pero no que servers responda: si servers se cae, notifications
  sigue en servicio y el fail-closed lo cubre.
- `mention.received` llega un poco más tarde que `channel.activity` (espera la
  visibilidad); a lo sumo el timeout con reintentos.
- Un cliente viejo, sin el filtro de `notify`, sigue mostrando el toast de menciones
  silenciadas hasta que se actualice.
- **Fuera de alcance:** silenciado con duración, distinguir `@everyone` y roles de las
  menciones directas (todas cuentan como mención), y preferencias por conversación de DM
  (siguen con `push_enabled`).
- La visibilidad de las menciones ya era un problema antes (servers las resuelve por
  servidor, no por canal): ahora también se filtran.
