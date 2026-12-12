import express from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';

const app = express();
const port = Number(process.env.PORT || 3000);
const authUrl = process.env.AUTH_SERVICE_URL;
const supplyUrl = process.env.SUPPLY_SERVICE_URL;
const gateUrl = process.env.GATE_SERVICE_URL;

if (!authUrl || !supplyUrl || !gateUrl) {
  throw new Error('AUTH_SERVICE_URL, SUPPLY_SERVICE_URL, and GATE_SERVICE_URL must be set');
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'gateway' }));

function proxyTo(target, serviceName, matches) {
  return createProxyMiddleware({
    pathFilter: (path) => matches.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
    target,
    changeOrigin: true,
    on: {
      error(error, req, res) {
        console.error(`Gateway proxy error for ${serviceName}`, error);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ error: `${serviceName} service is unavailable` }));
      }
    }
  });
}

app.use(proxyTo(gateUrl, 'Gate', ['/api/gate']));
app.use(proxyTo(supplyUrl, 'Supply', ['/api']));
app.use(proxyTo(authUrl, 'Auth', ['/auth', '/users']));

app.use((_req, res) => res.status(404).json({ error: 'Route not found' }));

app.listen(port, () => console.log(`API Gateway listening on ${port}`));
