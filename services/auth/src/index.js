import express from 'express';
import cors from 'cors';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import amqp from 'amqplib';
import { createClient } from 'redis';

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 3001);
const jwtSecret = process.env.JWT_SECRET;
const rabbitUrl = process.env.RABBITMQ_URL;
const userEventsQueue = 'scm.user-events';
const userListCacheVersionKey = 'auth:cache:users:admin:version';
const userListCacheTtlSeconds = 60;
const redis = process.env.REDIS_URL ? createClient({ url: process.env.REDIS_URL }) : null;

function positiveIntegerEnv(name, fallback) {
  const rawValue = process.env[name];
  if (!rawValue) return fallback;
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: positiveIntegerEnv('DB_POOL_MAX', 10),
  connectionTimeoutMillis: positiveIntegerEnv('DB_CONNECTION_TIMEOUT_MS', 5000)
});

if (!jwtSecret || jwtSecret.length < 24 || !rabbitUrl) {
  throw new Error('JWT_SECRET (at least 24 characters) and RABBITMQ_URL must be set');
}

app.use(cors());
app.use(express.json({ limit: '32kb' }));

function createToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name }, jwtSecret, { expiresIn: '8h' });
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || '';
  try {
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = jwt.verify(token, jwtSecret);
    if (payload.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    req.user = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Authentication required' });
  }
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'auth' }));

app.post('/auth/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
    const { rows } = await pool.query(
      'SELECT id, name, email, password_hash, role FROM users WHERE email = $1 AND active = TRUE',
      [email]
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    return res.json({
      token: createToken(user),
      user: { id: user.id, name: user.name, email: user.email, role: user.role }
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/users', requireAdmin, async (_req, res, next) => {
  try {
    let cacheVersion = null;
    if (redis?.isReady) {
      try {
        cacheVersion = await redis.get(userListCacheVersionKey) || '0';
        const cached = await redis.get(`auth:cache:users:admin:list:${cacheVersion}`);
        if (cached) return res.json(JSON.parse(cached));
      } catch (error) {
        console.error('Unable to read user-list cache; using PostgreSQL', error);
        cacheVersion = null;
      }
    }

    const { rows } = await pool.query(
      'SELECT id, name, email, role, active, created_at FROM users ORDER BY created_at DESC'
    );
    if (redis?.isReady && cacheVersion !== null) {
      try {
        const currentVersion = await redis.get(userListCacheVersionKey) || '0';
        if (currentVersion === cacheVersion) {
          await redis.set(
            `auth:cache:users:admin:list:${cacheVersion}`,
            JSON.stringify(rows),
            { EX: userListCacheTtlSeconds }
          );
        }
      } catch (error) {
        console.error('Unable to populate user-list cache', error);
      }
    }
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
});

app.post('/users', requireAdmin, async (req, res, next) => {
  let client;
  try {
    client = await pool.connect();
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const role = String(req.body.role || '');
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 ||
        !['supplier', 'gate'].includes(role)) {
      return res.status(400).json({
        error: 'Name, valid email, password (at least 12 characters), and supplier or gate role are required'
      });
    }
    const passwordHash = await bcrypt.hash(password, 12);
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, role, active, created_at`,
      [name, email, passwordHash, role]
    );
    await client.query(
      `INSERT INTO event_outbox (event_type, payload)
       VALUES ('user.created', $1::jsonb)`,
      [JSON.stringify({
        id: rows[0].id,
        name: rows[0].name,
        role: rows[0].role,
        active: rows[0].active
      })]
    );
    await client.query('COMMIT');
    if (redis?.isReady) {
      try {
        await redis.incr(userListCacheVersionKey);
      } catch (error) {
        console.error('Unable to invalidate user-list cache; cached entry will expire by TTL', error);
      }
    }
    return res.status(201).json(rows[0]);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: 'Email is already in use' });
    return next(error);
  } finally {
    client?.release();
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'Internal server error' });
});

async function start() {
  await pool.query('SELECT 1');
  if (redis) {
    redis.on('error', (error) => console.error('Redis client error', error));
    try {
      await redis.connect();
    } catch (error) {
      console.error('Redis unavailable; auth service will use PostgreSQL without caching', error);
    }
  }
  await startEventPublisher();
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (email && password.length < 12) {
    throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  }
  if (email && password) {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rowCount === 0) {
      const passwordHash = await bcrypt.hash(password, 12);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const seeded = await client.query(
          `INSERT INTO users (name, email, password_hash, role)
           VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING
           RETURNING id, name, role, active`,
          [process.env.ADMIN_NAME || 'Administrator', email, passwordHash, 'admin']
        );
        if (seeded.rowCount > 0) {
          await client.query(
            `INSERT INTO event_outbox (event_type, payload)
             VALUES ('user.created', $1::jsonb)`,
            [JSON.stringify(seeded.rows[0])]
          );
          console.log(`Seeded initial admin account: ${email}`);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }
  app.listen(port, () => console.log(`Auth service listening on ${port}`));
}

async function startEventPublisher() {
  let channel;
  let connecting = false;
  let publishing = false;
  const publishPending = async () => {
    if (publishing || !channel) return;
    publishing = true;
    try {
      const { rows } = await pool.query(
        `SELECT id, event_type, payload FROM event_outbox
         WHERE published_at IS NULL ORDER BY created_at LIMIT 100`
      );
      for (const event of rows) {
        const message = Buffer.from(JSON.stringify({
          eventId: event.id,
          type: event.event_type,
          data: event.payload
        }));
        await new Promise((resolve, reject) => {
          channel.sendToQueue(userEventsQueue, message, { persistent: true }, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        await pool.query('UPDATE event_outbox SET published_at = NOW() WHERE id = $1', [event.id]);
      }
    } catch (error) {
      console.error('Unable to publish auth outbox events', error);
    } finally {
      publishing = false;
    }
  };

  const connect = async () => {
    if (connecting || channel) return;
    connecting = true;
    try {
      const connection = await amqp.connect(rabbitUrl);
      channel = await connection.createConfirmChannel();
      await channel.assertQueue(userEventsQueue, { durable: true });
      connection.on('error', (error) => console.error('RabbitMQ connection error', error));
      connection.on('close', () => {
        channel = undefined;
        console.error('RabbitMQ connection closed; reconnecting in 5 seconds');
        setTimeout(connect, 5000).unref();
      });
      await publishPending();
    } catch (error) {
      channel = undefined;
      console.error('Unable to connect auth service to RabbitMQ; retrying in 5 seconds', error);
      setTimeout(connect, 5000).unref();
    } finally {
      connecting = false;
    }
  };

  setInterval(publishPending, 1000).unref();
  await connect();
}

start().catch((error) => {
  console.error('Auth service failed to start', error);
  process.exit(1);
});
