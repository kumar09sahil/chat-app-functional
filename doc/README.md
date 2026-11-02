# Huddle Chat: Project Guide

This folder is a guided technical manual for developers who are new to this repository. Read `01-system-overview.md` first, then the data model and detailed flows. It describes the implementation in this repository, including its limits; it does not claim this learning project is a production-scale service.

## Reading path

1. [System overview and HLD](01-system-overview.md)
2. [Low-level design and code map](02-low-level-design.md)
3. [Relational ER diagram](03-data-model.md#postgresql-er-diagram)
4. [MongoDB message document model](03-data-model.md#mongodb-document-model)
5. [API and real-time flows](04-flows-and-api.md)
6. [Operations, security, testing, and limitations](05-operations-and-learning.md)
7. [Interview preparation and answers](06-interview-guide.md)

## Scope and architecture in one paragraph

Huddle is a browser chat application backed by one Express/TypeScript API deployment. The backend is a **modular monolith with route-centric, layered organization**: HTTP endpoints and much use-case logic currently live together in `backend/src/app.ts`, while authentication, persistence setup, event integration, configuration, and metrics have separate modules. PostgreSQL owns accounts, conversations, membership, media metadata, read cursors, and a transactional outbox. MongoDB owns message documents. Redis supports Socket.IO cross-instance fanout and ephemeral presence/typing. Kafka carries durable message events from the outbox to a consumer that emits Socket.IO events. React is served by Nginx, which also proxies API and websocket traffic.

## Accuracy note

Some ideas commonly associated with chat products are intentionally simplified here. For example, Kafka runs as a single local broker, object files live on a local Docker volume, notification delivery is not implemented, and this is not end-to-end encrypted. See the limitations chapter before describing the system in an interview.
