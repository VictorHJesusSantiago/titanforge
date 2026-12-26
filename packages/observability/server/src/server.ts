import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { OtlpParseError, parseTracesJson, type OtlpTracesPayload } from '@titanforge/otlp';
import { ColumnarSpanStore } from '@titanforge/columnar-store';
import { parseQuery, filterSpans, QueryParseError, type QueryAst } from '@titanforge/query-lang';
import { buildServiceMap } from '@titanforge/analysis';
import { buildFlamegraphNodes } from './flamegraph.js';
import { findAnomalousSpans } from './anomalies.js';
import { serializeSpan } from './serialize.js';

/**
 * Built on Node's built-in `http` module rather than Express. The task brief asked for Express,
 * but this monorepo's install step is explicitly off-limits for this work (concurrent agents are
 * touching shared workspace state, and `express`/`@types/express` are not present in
 * `node_modules`) — adding an `express` dependency to `package.json` without being able to
 * install it would leave every test and `tsc -b` run broken. A hand-rolled router over `http` is
 * a small, honest substitute that keeps the same route table and the same request/response
 * semantics the brief asked for, and fits this repo's broader "written from scratch" ethos better
 * than a framework dependency would have anyway.
 */

function securityHeaders(): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...securityHeaders(), 'Content-Type': 'application/json' });
  res.end(payload);
}

function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;

  const configured = (process.env.TITANFORGE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (configured.includes(origin)) return true;

  const host = req.headers.host;
  if (!host) return false;
  try {
    const url = new URL(origin);
    const requestUrl = new URL(`http://${host}`);
    const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.host === requestUrl.host &&
      loopback.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function isLoopbackAddress(address: string): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address.toLowerCase());
}

function isRemoteBind(server: Server): boolean {
  const address = server.address();
  return address !== null && typeof address !== 'string' && !isLoopbackAddress((address as AddressInfo).address);
}

function useLoopbackListenDefault(server: Server): void {
  const originalListen = server.listen;
  Object.defineProperty(server, 'listen', {
    configurable: true,
    writable: true,
    value: (...args: unknown[]) => {
      const first = args[0];
      if (typeof first === 'number' && typeof args[1] !== 'string') {
        const second = args[1];
        if (second !== null && typeof second === 'object') {
          const options = second as Record<string, unknown>;
          if (options.host === undefined && options.path === undefined && options.fd === undefined) {
            args[1] = { ...options, host: '127.0.0.1' };
          }
        } else {
          args.splice(1, 0, '127.0.0.1');
        }
      } else if (first !== null && typeof first === 'object') {
        const options = first as Record<string, unknown>;
        if (options.host === undefined && options.path === undefined && options.fd === undefined) {
          args[0] = { ...options, host: '127.0.0.1' };
        }
      }
      return Reflect.apply(originalListen, server, args);
    },
  });
}

const MAX_INGEST_BODY_BYTES = 10 * 1024 * 1024;

class RequestBodyTooLargeError extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_INGEST_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new RequestBodyTooLargeError('request body exceeds 10 MiB limit'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export function createApp(store: ColumnarSpanStore = new ColumnarSpanStore()): Server {
  let app: Server;
  app = createHttpServer((req, res) => {
    if (isRemoteBind(app)) {
      const token = process.env.TITANFORGE_API_TOKEN ?? '';
      if (Buffer.byteLength(token, 'utf8') < 32) {
        sendJson(res, 503, { error: 'remote access requires TITANFORGE_API_TOKEN (at least 32 UTF-8 bytes)' });
        return;
      }
      const authorization = req.headers.authorization ?? '';
      const match = /^Bearer (.+)$/i.exec(authorization);
      const supplied = Buffer.from(match?.[1] ?? '', 'utf8');
      const expected = Buffer.from(token, 'utf8');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        sendJson(res, 401, { error: 'authentication required' });
        return;
      }
    }
    void handleRequest(store, req, res).catch((err: unknown) => {
      if (err instanceof RequestBodyTooLargeError) {
        res.shouldKeepAlive = false;
        sendJson(res, 413, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: 'internal server error' });
    });
  });
  useLoopbackListenDefault(app);
  return app;
}

async function handleRequest(store: ColumnarSpanStore, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';

  if (!isAllowedOrigin(req)) {
    sendJson(res, 403, { error: 'request origin is not allowed' });
    return;
  }

  if (method === 'POST' && url.pathname === '/v1/traces') {
    return handleIngestTraces(store, req, res);
  }

  const traceMatch = /^\/api\/traces\/([^/]+)$/.exec(url.pathname);
  if (method === 'GET' && traceMatch) {
    return handleGetTrace(store, traceMatch[1]!, res);
  }

  if (method === 'GET' && url.pathname === '/api/query') {
    return handleQuery(store, url, res);
  }

  if (method === 'GET' && url.pathname === '/api/service-map') {
    return handleServiceMap(store, res);
  }

  if (method === 'GET' && url.pathname === '/api/anomalies') {
    return handleAnomalies(store, res);
  }

  sendJson(res, 404, { error: `no route for ${method} ${url.pathname}` });
  return undefined;
}

async function handleIngestTraces(store: ColumnarSpanStore, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let payload: OtlpTracesPayload;
  try {
    payload = JSON.parse(raw) as OtlpTracesPayload;
  } catch {
    return sendJson(res, 400, { error: 'request body is not valid JSON' });
  }

  try {
    const spans = parseTracesJson(payload);
    for (const span of spans) store.append(span);
    sendJson(res, 200, { accepted: spans.length });
  } catch (err) {
    if (err instanceof OtlpParseError) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    throw err;
  }
}

function handleGetTrace(store: ColumnarSpanStore, traceId: string, res: ServerResponse): void {
  const indices = store.filterByTraceId(traceId);
  if (indices.length === 0) {
    sendJson(res, 404, { error: `no trace found for id "${traceId}"` });
    return;
  }
  const spans = indices.map((i) => store.getSpan(i));
  sendJson(res, 200, { traceId, spans: buildFlamegraphNodes(spans) });
}

function handleQuery(store: ColumnarSpanStore, url: URL, res: ServerResponse): void {
  const q = url.searchParams.get('q');
  if (q === null) {
    sendJson(res, 400, { error: 'missing required query parameter "q"' });
    return;
  }

  let ast: QueryAst;
  try {
    ast = parseQuery(q);
  } catch (err) {
    if (err instanceof QueryParseError) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    throw err;
  }

  const allSpans = Array.from({ length: store.size }, (_, i) => store.getSpan(i));
  const matched = filterSpans(ast, allSpans);
  sendJson(res, 200, { spans: matched.map(serializeSpan) });
}

function handleServiceMap(store: ColumnarSpanStore, res: ServerResponse): void {
  const allSpans = Array.from({ length: store.size }, (_, i) => store.getSpan(i));
  sendJson(res, 200, buildServiceMap(allSpans));
}

function handleAnomalies(store: ColumnarSpanStore, res: ServerResponse): void {
  const allSpans = Array.from({ length: store.size }, (_, i) => store.getSpan(i));
  sendJson(res, 200, { anomalies: findAnomalousSpans(allSpans) });
}
