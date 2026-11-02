import { Kafka } from 'kafkajs';
import { config } from './config';
import { sql, messageCollection } from './db';
import { ObjectId } from 'mongodb';
import { Server } from 'socket.io';
import { runtimeState } from './state';

const kafka = new Kafka({ clientId: 'chat-app', brokers: config.kafkaBrokers });
const producer = kafka.producer();

/** Publish outbox events, marking them only after Kafka accepts each event. */
export async function publishOutboxOnce(): Promise<void> {
  const pending = await sql.query('SELECT id,aggregate_id,event_type,payload FROM outbox_events WHERE published_at IS NULL ORDER BY created_at LIMIT 50');
  for (const event of pending.rows) {
    await producer.send({ topic: event.event_type, messages: [{ key: event.aggregate_id, value: JSON.stringify({ eventId: event.id, ...event.payload }) }] });
    await sql.query('UPDATE outbox_events SET published_at=now() WHERE id=$1', [event.id]);
  }
}

/** Run the small local outbox publisher; pending records remain durable on failure. */
export async function startOutboxPublisher(): Promise<void> {
  try {
    await producer.connect();
    setInterval(() => publishOutboxOnce().catch((error) => console.error('Outbox publish failed:', error.message)), 1500);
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
