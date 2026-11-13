# ADR 0008 — Push de llamada privada entrante

- Estado: Propuesto
- Fecha: 2026-11-06
- Repos afectados: `discordia-notifications`, `discordia-voice` (publica `call.incoming`),
  `discordia-web` (Service Worker), `discordia-mobile`
- Relacionado con: ADR 0003 (push web), ADR 0005 (preferencias), "Iniciar y recibir llamada
  de voz privada" CA1

## Contexto

Voice avisa una llamada entrante por su propio socket, que solo existe con la app abierta.
Para que el destinatario también se entere con la app cerrada hace falta un push, y este
servicio ya tiene la infraestructura (suscripciones web, dispositivos Expo, `push_enabled`).

## Decisión

1. **Consumir `call.incoming` de `discordia.voice`** en una cola propia
   (`discordia-notifications.voice`, con su DLQ), igual que servers y messaging. Voice
   sigue siendo el dueño de la llamada; este servicio no guarda nada de ella.
2. **Un efecto `call` más en el mismo pipeline de push:** se aplica en la transacción de
   `processed_events` (idempotencia) y se envía después del commit. Hereda `push_enabled`,
   los reintentos y la baja de suscripciones vencidas.
3. **Sin conteo ni preferencias por conversación.** Una llamada no es "no leída": no se
   consulta el conteo. Las preferencias por canal/servidor (ADR 0005) no aplican a DMs.
4. **Vigencia:** el notifier no manda si `expiresAt` ya pasó y fija el TTL (web y Expo) a lo
   que le queda de timbre. Un push de una llamada cortada es peor que ninguno.
5. **Textos genéricos** (ADR 0003, punto 4): sin nombre de quien llama.
6. **Solo `call.incoming`.** `call.accepted` y `call.ended` los resuelve la app con el
   socket de voice; cancelar la notificación mostrada queda del lado del cliente.

## Consecuencias

- Es best effort, como el resto del push: si el broker o el push service fallan, la llamada
  suena igual con la app abierta y se corta sola a los 30 s si nadie atiende.
- Voice y notifications comparten el contrato del evento (`consumed-events.md`): un cambio en
  `payload.callId`, `conversationId`, `callerId`, `calleeId` o `expiresAt` hay que
  coordinarlo.
