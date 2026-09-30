// Valores dummy para los tests unitarios: ningún test unitario abre conexiones
// reales, pero src/config/index.ts exige estas variables al importarse.
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';
process.env.RABBITMQ_URL ??= 'amqp://localhost';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.JWT_SECRET ??= 'test-secret';
// 'fatal' es el nivel más alto que acepta el logger (igual al de servers): silencia los tests.
process.env.LOG_LEVEL ??= 'fatal';
