import { Kafka } from 'kafkajs';
import { config } from './config';
import { sql, messageCollection } from './db';
import { ObjectId } from 'mongodb';
import { Server } from 'socket.io';
import { runtimeState } from './state';

const kafka = new Kafka({ clientId: 'chat-app', brokers: config.kafkaBrokers });
const producer = kafka.producer();

const OUTBOX_BATCH_SIZE = 500;
const OUTBOX_IDLE_POLL_MS = 100;
const OUTBOX_ERROR_BACKOFF_MS = 1000;

/**
 * Publish one batch of pending outbox events in a single Kafka request and mark
 * them published in the same transaction that locked them. Rows are locked with
 * SKIP LOCKED so several backend replicas can drain the outbox without double work.
 * Returns the number of events published.
 */
export async function publishOutboxOnce(limit = OUTBOX_BATCH_SIZE): Promise<number> {
  const client = await sql.connect();
  try {
    await client.query('BEGIN');
    const pending = await client.query(
      'SELECT id,aggregate_id,event_type,payload FROM outbox_events WHERE published_at IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED',
      [limit]
    );
    if (pending.rows.length === 0) { await client.query('COMMIT'); return 0; }
    const byTopic = new Map<string, { key: string; value: string }[]>();
    for (const event of pending.rows) {
      const list = byTopic.get(event.event_type) ?? [];
      list.push({ key: event.aggregate_id, value: JSON.stringify({ eventId: event.id, ...event.payload }) });
      byTopic.set(event.event_type, list);
    }
    // Messages for one conversation share a key, so they keep their order within a partition.
    await producer.sendBatch({ topicMessages: [...byTopic].map(([topic, messages]) => ({ topic, messages })) });
    await client.query('UPDATE outbox_events SET published_at=now() WHERE id = ANY($1::uuid[])', [pending.rows.map((e) => e.id)]);
    await client.query('COMMIT');
    return pending.rows.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Drain the outbox continuously: loop while batches are full, poll briefly when idle. */
async function runOutboxLoop(): Promise<never> {
  for (;;) {
    let delay = OUTBOX_IDLE_POLL_MS;
    try {
      if ((await publishOutboxOnce()) === OUTBOX_BATCH_SIZE) delay = 0;
    } catch (error) {
      console.error('Outbox publish failed:', (error as Error).message);
      delay = OUTBOX_ERROR_BACKOFF_MS;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/** Run the outbox publisher; pending records remain durable on failure. */
export async function startOutboxPublisher(): Promise<void> {
  try {
    await producer.connect();
    void runOutboxLoop();
    console.log('Kafka outbox publisher connected');
  } catch (error) {
    console.warn('Kafka is unavailable; outbox rows are retained:', (error as Error).message);
  }
}

/** Consume durable message events and fan them out to authorized socket rooms. */
export async function startMessageFanout(io: Server): Promise<void> {
  const consumer = kafka.consumer({ groupId: 'chat-realtime-gateway' });
  const admin = kafka.admin();
  await admin.connect();
  const requiredTopics = [
      { topic: 'chat.message.created', numPartitions: 3, replicationFactor: 1 },
      { topic: 'chat.message.deleted', numPartitions: 3, replicationFactor: 1 }
  ];
  const existingTopics = new Set(await admin.listTopics());
  const missingTopics = requiredTopics.filter(({ topic }) => !existingTopics.has(topic));
  if (missingTopics.length) await admin.createTopics({ topics: missingTopics, waitForLeaders: true });
  await admin.disconnect();
  await consumer.connect();
  await consumer.subscribe({ topics: ['chat.message.created', 'chat.message.deleted'], fromBeginning: true });
  void consumer.run({ eachMessage: async ({ topic, message }) => {
    if (!message.value) return;
    const event = JSON.parse(message.value.toString()) as { messageId: string; conversationId: string };
    if (!ObjectId.isValid(event.messageId)) return;
    const saved = await messageCollection().findOne({ _id: new ObjectId(event.messageId) });
    if (saved) {
      const name = topic === 'chat.message.deleted' ? 'message:deleted' : 'message:created';
      io.to(`conversation:${event.conversationId}`).emit(name, saved);
    }
  } }).then(() => { runtimeState.kafkaFanoutReady = true; console.log('Kafka message fanout consumer connected'); })
    .catch((error) => console.error('Kafka message fanout stopped:', error));
  console.log('Kafka message fanout consumer starting');
}
