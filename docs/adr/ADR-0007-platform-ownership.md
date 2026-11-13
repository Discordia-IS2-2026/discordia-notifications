# ADR 0007: incidentes gestionados por el servicio de notificaciones

Estado: aceptado. Actualiza la distribución de responsabilidades de ADR 0006.

El gateway se limita a autenticar, aplicar la política de acceso y enrutar
`/platform/*` al servicio de notificaciones. No contiene lógica de incidentes,
drivers de Cassandra, publisher de RabbitMQ ni workers de dominio.

Notificaciones pasa a gestionar los avisos de plataforma: API, validación,
persistencia en `discordia_platform.incidents` y publicación de invalidaciones.
Se conserva la tabla, los ids y los pendientes existentes; no hay migración ni
cambio de contrato para web/backoffice. El backend valida además el JWT original,
su correspondencia con `x-user-id`, la revocación y el rol staff para evitar que
un cliente directo pueda inventar permisos con headers.

El publisher conserva el mismo protocolo y outbox por fila. La entrega sigue
pasando por RabbitMQ y el consumidor idempotente existente. No se introduce
otro microservicio ni se cambia de base de datos.

Despliegue: reconstruir gateway y notifications juntos; trasladar las variables
`CASSANDRA_*` y la dependencia de Cassandra a notifications. `RABBITMQ_URL` ya
pertenece a ese servicio. Detener el gateway antiguo al completar la transición
para que no queden dos dueños de la API, aunque los pendientes toleran reentregas.
