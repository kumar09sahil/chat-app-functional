import 'dotenv/config';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { httpServer, attachRealtime } from './app';
import { connectDatabases } from './db';
import { config } from './config';
import { startOutboxPublisher, startMessageFanout } from './events';

/** Initialize storage and realtime dependencies before accepting API traffic. */
async function main(): Promise<void> {
  await connectDatabases();
  const server = createServer(httpServer);
  const io = new Server(server, { cors: { origin: true, credentials: true } });
  httpServer.set('io', io);
  await attachRealtime(io);
  await startOutboxPublisher();
  await startMessageFanout(io);
  server.listen(config.port, () => console.log(`Chat API listening on http://localhost:${config.port}`));
}

main().catch((error) => { console.error('Unable to start chat API:', error); process.exit(1); });
