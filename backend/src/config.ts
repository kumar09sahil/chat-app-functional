import dotenv from 'dotenv';
dotenv.config({ path: '../.env' });

/** Centralize runtime settings and developer-friendly defaults. */
export const config = {
  port: Number(process.env.PORT ?? 5000),
  jwtSecret: process.env.JWT_SECRET ?? 'local-development-secret-change-me',
  postgresUrl: process.env.POSTGRES_URL ?? 'postgres://chat:chat@localhost:5432/chat',
  mongoUrl: process.env.MONGO_URL ?? 'mongodb://localhost:27017/chat',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  uploadDir: process.env.UPLOAD_DIR ?? './uploads',
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(',')
};
