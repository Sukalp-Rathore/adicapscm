import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import amqp from 'amqplib';

const { Pool } = pg;
const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const port = Number(process.env.PORT || 3003);
const jwtSecret = process.env.JWT_SECRET;
const rabbitUrl = process.env.RABBITMQ_URL;
const supplyServiceUrl = process.env.SUPPLY_SERVICE_URL;
const gateEventsQueue = 'scm.gate-decisions';

if (!jwtSecret || jwtSecret.length < 24 || !rabbitUrl || !supplyServiceUrl) {
  throw new Error('JWT_SECRET (at least 24 characters), RABBITMQ_URL, and SUPPLY_SERVICE_URL must be set');
}

app.use(cors());
app.use(express.json({ limit: '32kb' }));

function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  try {
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    req.user = jwt.verify(token, jwtSecret);
    return next();
  } catch {
    return res.status(401).json({ error: 'Authentication required' });
  }
}

function allowGate(req, res, next) {
  return req.user.role === 'gate'
    ? next()
    : res.status(403).json({ error: 'Gate security access required' });
}

async function supplyRequest(path, token) {
  const response = await fetch(new URL(path, supplyServiceUrl), {
    headers: { Authorization: `Bearer ${token}` }
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'gate' }));
app.use('/api/gate', authenticate, allowGate);

app.get('/api/gate/batches', async (req, res, next) => {
  try {
    const result = await supplyRequest('/api/batches', req.headers.authorization.slice(7));
    return res.status(result.status).json(result.body);
  } catch (error) {
    return next(error);
  }
});

app.get('/api/gate/batches/barcode/:barcode', async (req, res, next) => {
  try {
    const barcode = encodeURIComponent(req.params.barcode);
    const result = await supplyRequest(
      `/api/batches/barcode/${barcode}`,
      req.headers.authorization.slice(7)
    );
    return res.status(result.status).json(result.body);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/gate/batches/:id/decision', async (req, res, next) => {
  const decision = String(req.body.decision || '');
  const reason = String(req.body.reason || '').trim();
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected' });
  }
  if (decision === 'rejected' && !reason) {
    return res.status(400).json({ error: 'A reason is required when rejecting a batch' });
  }

  let client;
  try {
    const token = req.headers.authorization.slice(7);
    const batchResult = await supplyRequest(
      `/api/batches/barcode/${encodeURIComponent(String(req.body.barcode || ''))}`,
      token
    );
    if (batchResult.status !== 200 || batchResult.body.id !== req.params.id) {
      return res.status(batchResult.status === 200 ? 409 : batchResult.status)
        .json(batchResult.status === 200 ? { error: 'Barcode does not match the batch' } : batchResult.body);
    }
    if (batchResult.body.status !== 'dispatched') {
      return res.status(409).json({ error: 'Only dispatched batches can be inspected' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO gate_decisions (batch_id, decision, reason, decided_by)
       VALUES ($1, $2, $3, $4) RETURNING id, batch_id, decision, reason, decided_by, created_at`,
      [req.params.id, decision, decision === 'rejected' ? reason : null, req.user.sub]
    );
    await client.query(
      `INSERT INTO event_outbox (event_type, payload)
       VALUES ('gate.decision.recorded', $1::jsonb)`,
      [JSON.stringify({
        decisionId: rows[0].id,
        batchId: rows[0].batch_id,
        decision: rows[0].decision,
        reason: rows[0].reason,
        decidedBy: rows[0].decided_by
      })]
    );
    await client.query('COMMIT');
    return res.status(202).json({
      decisionId: rows[0].id,
      batchId: rows[0].batch_id,
      decision: rows[0].decision,
      status: 'accepted',
      message: 'Decision recorded; batch status will update shortly.'
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A gate decision has already been recorded for this batch' });
    }
    return next(error);
  } finally {
    client?.release();
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'Internal server error' });
});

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
        await new Promise((resolve, reject) => {
          channel.sendToQueue(
            gateEventsQueue,
            Buffer.from(JSON.stringify({
              eventId: event.id,
              type: event.event_type,
              data: event.payload
            })),
            { persistent: true },
            (error) => error ? reject(error) : resolve()
          );
        });
        await pool.query('UPDATE event_outbox SET published_at = NOW() WHERE id = $1', [event.id]);
      }
    } catch (error) {
      console.error('Unable to publish gate outbox events', error);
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
      await channel.assertQueue(gateEventsQueue, { durable: true });
      connection.on('error', (error) => console.error('RabbitMQ connection error', error));
      connection.on('close', () => {
        channel = undefined;
        console.error('RabbitMQ connection closed; reconnecting in 5 seconds');
        setTimeout(connect, 5000).unref();
      });
      await publishPending();
    } catch (error) {
      channel = undefined;
      console.error('Unable to connect gate service to RabbitMQ; retrying in 5 seconds', error);
      setTimeout(connect, 5000).unref();
    } finally {
      connecting = false;
    }
  };

  setInterval(publishPending, 1000).unref();
  await connect();
}

async function start() {
  await pool.query('SELECT 1');
  await startEventPublisher();
  app.listen(port, () => console.log(`Gate service listening on ${port}`));
}

start().catch((error) => {
  console.error('Gate service failed to start', error);
  process.exit(1);
});
