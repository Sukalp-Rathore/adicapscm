import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import amqp from 'amqplib';
import { randomUUID } from 'node:crypto';

const { Pool } = pg;
const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const port = Number(process.env.PORT || 3002);
const jwtSecret = process.env.JWT_SECRET;
const rabbitUrl = process.env.RABBITMQ_URL;
const userEventsQueue = 'scm.user-events';

if (!jwtSecret || jwtSecret.length < 24 || !rabbitUrl) {
  throw new Error('JWT_SECRET (at least 24 characters) and RABBITMQ_URL must be set');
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

function allow(...roles) {
  return (req, res, next) => roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ error: 'You do not have permission to perform this action' });
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'supply' }));
app.use('/api', authenticate);

app.get('/api/orders', async (req, res, next) => {
  try {
    const params = [];
    let filter = '';
    if (req.user.role === 'supplier') {
      params.push(req.user.sub);
      filter = 'WHERE po.supplier_id = $1';
    } else if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You do not have permission to view purchase orders' });
    }
    const { rows } = await pool.query(
      `SELECT po.id, po.po_number, po.supplier_id, u.name AS supplier_name, po.item_name,
              po.ordered_qty, po.supplied_qty,
              COALESCE(reserved.quantity, 0)::int AS reserved_qty,
              GREATEST(po.ordered_qty - po.supplied_qty - COALESCE(reserved.quantity, 0), 0)::int AS available_qty,
              po.status, po.created_at
       FROM purchase_orders po JOIN service_users u ON u.id = po.supplier_id
       LEFT JOIN (
         SELECT po_id, SUM(quantity) AS quantity
         FROM batches WHERE status IN ('prepared', 'dispatched')
         GROUP BY po_id
       ) reserved ON reserved.po_id = po.id
       ${filter} ORDER BY po.created_at DESC`,
      params
    );
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/orders', allow('admin'), async (req, res, next) => {
  try {
    const supplierId = String(req.body.supplierId || '');
    const itemName = String(req.body.itemName || '').trim();
    const quantity = Number(req.body.quantity);
    if (!supplierId || !itemName || !Number.isSafeInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'Supplier, item name, and a positive whole-number quantity are required' });
    }
    const supplier = await pool.query(
      'SELECT id FROM service_users WHERE id = $1 AND role = $2 AND active = TRUE',
      [supplierId, 'supplier']
    );
    if (supplier.rowCount === 0) {
      return res.status(409).json({ error: 'Supplier account is not synced yet; retry in a moment' });
    }
    const poNumber = `PO-${Date.now()}-${randomUUID().slice(0, 6).toUpperCase()}`;
    const { rows } = await pool.query(
      `INSERT INTO purchase_orders (po_number, supplier_id, item_name, ordered_qty)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [poNumber, supplierId, itemName, quantity]
    );
    return res.status(201).json(rows[0]);
  } catch (error) {
    return next(error);
  }
});

app.get('/api/batches', async (req, res, next) => {
  try {
    if (!['admin', 'supplier', 'gate'].includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to view batches' });
    }
    const params = [];
    let filter = '';
    if (req.user.role === 'supplier') {
      params.push(req.user.sub);
      filter = 'WHERE b.supplier_id = $1';
    }
    const { rows } = await pool.query(
      `SELECT b.id, b.batch_number, b.barcode, b.po_id, po.po_number, po.item_name,
              b.supplier_id, u.name AS supplier_name, b.quantity, b.status, b.rejection_reason, b.created_at
       FROM batches b
       JOIN purchase_orders po ON po.id = b.po_id
       JOIN service_users u ON u.id = b.supplier_id
       ${filter} ORDER BY b.created_at DESC`,
      params
    );
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/batches', allow('supplier'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const poId = String(req.body.poId || '');
    const quantity = Number(req.body.quantity);
    if (!poId || !Number.isSafeInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'Purchase order and positive whole-number quantity are required' });
    }
    await client.query('BEGIN');
    const orderResult = await client.query(
      `SELECT id, po_number, ordered_qty, supplied_qty, status
       FROM purchase_orders WHERE id = $1 AND supplier_id = $2 FOR UPDATE`,
      [poId, req.user.sub]
    );
    const order = orderResult.rows[0];
    if (!order || order.status !== 'open') {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Open purchase order not found' });
    }
    const reservedResult = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::int AS reserved
       FROM batches WHERE po_id = $1 AND status IN ('prepared', 'dispatched')`,
      [poId]
    );
    const remaining = order.ordered_qty - order.supplied_qty - reservedResult.rows[0].reserved;
    if (quantity > remaining) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Quantity exceeds the ${remaining} units remaining on this PO` });
    }
    const identifier = randomUUID().replaceAll('-', '').toUpperCase();
    const { rows } = await client.query(
      `INSERT INTO batches (batch_number, barcode, po_id, supplier_id, quantity)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [`B-${identifier.slice(0, 12)}`, identifier, poId, req.user.sub, quantity]
    );
    await client.query('COMMIT');
    return res.status(201).json({ ...rows[0], po_number: order.po_number });
  } catch (error) {
    await client.query('ROLLBACK');
    return next(error);
  } finally {
    client.release();
  }
});

app.post('/api/batches/:id/dispatch', allow('supplier'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `UPDATE batches SET status = 'dispatched', updated_at = NOW()
       WHERE id = $1 AND supplier_id = $2 AND status = 'prepared' RETURNING *`,
      [req.params.id, req.user.sub]
    );
    if (rows.length === 0) return res.status(409).json({ error: 'Prepared batch not found or already dispatched' });
    return res.json(rows[0]);
  } catch (error) {
    return next(error);
  }
});

app.get('/api/batches/barcode/:barcode', allow('gate', 'admin'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT b.id, b.batch_number, b.barcode, b.quantity, b.status, b.po_id,
              po.po_number, po.item_name, u.name AS supplier_name
       FROM batches b JOIN purchase_orders po ON po.id = b.po_id
       JOIN service_users u ON u.id = b.supplier_id WHERE b.barcode = $1`,
      [req.params.barcode]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Barcode not found' });
    return res.json(rows[0]);
  } catch (error) {
    return next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'Internal server error' });
});

async function consumeUserEvents() {
  try {
    const connection = await amqp.connect(rabbitUrl);
    const channel = await connection.createChannel();
    await channel.assertQueue(userEventsQueue, { durable: true });
    await channel.prefetch(20);

    connection.on('error', (error) => console.error('RabbitMQ connection error', error));
    connection.on('close', () => {
      console.error('RabbitMQ connection closed; reconnecting in 5 seconds');
      setTimeout(consumeUserEvents, 5000).unref();
    });

    await channel.consume(userEventsQueue, async (message) => {
      if (!message) return;
      let client;
      try {
        const event = JSON.parse(message.content.toString());
        if (event.type !== 'user.created' || !event.eventId || !event.data?.id) {
          console.error('Discarding invalid RabbitMQ user event');
          channel.nack(message, false, false);
          return;
        }
        client = await pool.connect();
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`,
          [event.eventId]
        );
        if (inserted.rowCount > 0) {
          await client.query(
            `INSERT INTO service_users (id, name, role, active, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, role = EXCLUDED.role,
               active = EXCLUDED.active, updated_at = NOW()`,
            [event.data.id, event.data.name, event.data.role, event.data.active]
          );
        }
        await client.query('COMMIT');
        channel.ack(message);
      } catch (error) {
        if (client) await client.query('ROLLBACK');
        console.error('Unable to process RabbitMQ user event', error);
        channel.nack(message, false, true);
      } finally {
        client?.release();
      }
    });
  } catch (error) {
    console.error('Unable to connect supply service to RabbitMQ; retrying in 5 seconds', error);
    setTimeout(consumeUserEvents, 5000).unref();
  }
}

async function consumeGateDecisionEvents() {
  const queue = 'scm.gate-decisions';
  try {
    const connection = await amqp.connect(rabbitUrl);
    const channel = await connection.createChannel();
    await channel.assertQueue(queue, { durable: true });
    await channel.prefetch(20);

    connection.on('error', (error) => console.error('RabbitMQ connection error', error));
    connection.on('close', () => {
      console.error('RabbitMQ gate-event connection closed; reconnecting in 5 seconds');
      setTimeout(consumeGateDecisionEvents, 5000).unref();
    });

    await channel.consume(queue, async (message) => {
      if (!message) return;
      let client;
      try {
        const event = JSON.parse(message.content.toString());
        const decision = event.data?.decision;
        if (event.type !== 'gate.decision.recorded' || !event.eventId ||
            !event.data?.batchId || !['approved', 'rejected'].includes(decision)) {
          console.error('Discarding invalid RabbitMQ gate decision');
          channel.nack(message, false, false);
          return;
        }

        client = await pool.connect();
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`,
          [event.eventId]
        );
        if (inserted.rowCount === 0) {
          await client.query('COMMIT');
          channel.ack(message);
          return;
        }

        const batchResult = await client.query(
          `SELECT id, po_id, quantity, status FROM batches WHERE id = $1 FOR UPDATE`,
          [event.data.batchId]
        );
        const batch = batchResult.rows[0];
        if (!batch || batch.status !== 'dispatched') {
          console.error(`Ignoring gate decision for non-dispatched batch ${event.data.batchId}`);
          await client.query('COMMIT');
          channel.ack(message);
          return;
        }

        await client.query(
          `UPDATE batches SET status = $1, rejection_reason = $2, updated_at = NOW()
           WHERE id = $3`,
          [decision, decision === 'rejected' ? String(event.data.reason || '') : null, batch.id]
        );
        if (decision === 'approved') {
          const orderUpdate = await client.query(
            `UPDATE purchase_orders SET supplied_qty = supplied_qty + $1,
             status = CASE WHEN supplied_qty + $1 >= ordered_qty THEN 'complete' ELSE 'open' END
             WHERE id = $2 AND supplied_qty + $1 <= ordered_qty`,
            [batch.quantity, batch.po_id]
          );
          if (orderUpdate.rowCount === 0) {
            throw new Error(`Approval would exceed purchase order quantity for batch ${batch.id}`);
          }
        }
        await client.query('COMMIT');
        channel.ack(message);
      } catch (error) {
        if (client) await client.query('ROLLBACK');
        console.error('Unable to apply RabbitMQ gate decision', error);
        channel.nack(message, false, true);
      } finally {
        client?.release();
      }
    });
  } catch (error) {
    console.error('Unable to connect supply service to RabbitMQ gate queue; retrying in 5 seconds', error);
    setTimeout(consumeGateDecisionEvents, 5000).unref();
  }
}

pool.query('SELECT 1')
  .then(async () => {
    await Promise.all([consumeUserEvents(), consumeGateDecisionEvents()]);
    app.listen(port, () => console.log(`Supply service listening on ${port}`));
  })
  .catch((error) => {
    console.error('Supply service failed to start', error);
    process.exit(1);
  });
