#!/usr/bin/env node
/**
 * Auth front for the central fts-mcp service run by the FTS team at CERN (fts4-mcp.cern.ch).
 *
 * That service only accepts grid certificates: Apache checks the client certificate's DN
 * against a gridmap, and fts-mcp queries FTS with the proxy that DN delegated to it. This
 * proxy accepts the same credentials as the other AF MCPs (Keycloak tokens, AF API keys)
 * and forwards each request over TLS presenting the AF robot's grid proxy, so every caller
 * reaches FTS as that one registered DN. The delegate sidecar keeps the robot's delegation
 * on the service alive. Responses, including SSE streams, are piped back unchanged.
 */
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { protectedResourceMetadata, requireApiKey } from './authMiddleware.js';
import { log, requestLogger } from './logger.js';

import dotenv from 'dotenv';
dotenv.config();

const PORT = Number(process.env.PORT ?? 8000);
const upstream = new URL(process.env.UPSTREAM_URL ?? 'https://fts4-mcp.cern.ch/mcp');
if (upstream.protocol !== 'https:') throw new Error('UPSTREAM_URL must be https');
const proxyPath = process.env.X509_USER_PROXY ?? '/etc/grid-security-ro/x509up';
const certDir = process.env.X509_CERT_DIR ?? '/etc/grid-security/certificates';

// Hop-by-hop headers, plus the ones replaced here: the caller's credential must never reach
// CERN, and the service sets its own identity headers from the TLS client certificate.
const DROP_REQUEST_HEADERS = new Set([
    'host', 'authorization', 'origin', 'cookie', 'content-length', 'connection', 'keep-alive',
    'transfer-encoding', 'upgrade', 'proxy-authorization', 'te', 'trailer',
]);
const DROP_REQUEST_PREFIXES = ['x-fts-mcp-', 'x-forwarded-', 'x-real-ip'];
// WWW-Authenticate from CERN would send OAuth clients to the wrong place: ours is the only login.
const DROP_RESPONSE_HEADERS = new Set([
    'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'trailer', 'www-authenticate', 'set-cookie',
]);

const gridCAs = fs.readdirSync(certDir)
    .filter((f) => f.endsWith('.pem') || f.endsWith('.crt'))
    .map((f) => fs.readFileSync(path.join(certDir, f), 'utf8'));

let agentCache: { agent: https.Agent; mtimeMs: number } | undefined;

/**
 * HTTPS agent presenting the robot's grid proxy (certificate, key and chain in one PEM),
 * trusting public and IGTF CAs: the service has a CERN Grid CA certificate. Rebuilt when
 * the x509 cronjob renews the proxy; streams still open on the old agent are left alone.
 */
function upstreamAgent(): https.Agent {
    const mtimeMs = fs.statSync(proxyPath).mtimeMs;
    if (agentCache && agentCache.mtimeMs === mtimeMs) return agentCache.agent;
    const proxyPem = fs.readFileSync(proxyPath);
    const old = agentCache?.agent;
    const agent = new https.Agent({
        cert: proxyPem,
        key: proxyPem,
        ca: [...tls.rootCertificates, ...gridCAs],
        rejectUnauthorized: true,
        keepAlive: true,
        timeout: 60_000,
    });
    if (old) {
        for (const sockets of Object.values(old.freeSockets)) sockets?.forEach((s) => s.destroy());
        log.info('grid proxy renewed: new upstream connections use it');
    }
    agentCache = { agent, mtimeMs };
    return agent;
}

function forward(req: Request, res: Response): void {
    const body = (req as Request & { rawBody?: Buffer }).rawBody;
    const caller = String(res.locals.caller ?? '-');
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || DROP_REQUEST_HEADERS.has(name)) continue;
        if (DROP_REQUEST_PREFIXES.some((p) => name.startsWith(p))) continue;
        headers[name] = value;
    }
    headers.host = upstream.host;
    if (body?.length) headers['content-length'] = body.length;

    let agent: https.Agent;
    try {
        agent = upstreamAgent();
    } catch (err) {
        log.error(`grid proxy unreadable at ${proxyPath}: ${(err as Error).message}`);
        res.status(503).json({ error: 'FTS MCP proxy has no grid credential yet' });
        return;
    }

    const started = process.hrtime.bigint();
    const upstreamReq = https.request(
        {
            hostname: upstream.hostname,
            port: upstream.port || 443,
            path: upstream.pathname + upstream.search,
            method: req.method,
            headers,
            agent,
        },
        (upstreamRes) => {
            const status = upstreamRes.statusCode ?? 502;
            const ms = (Number(process.hrtime.bigint() - started) / 1e6).toFixed(1);
            const line = `fts-mcp ${req.method} ${upstream.pathname} ${status} ${ms}ms caller=${caller}`;
            if (status >= 400) log.warn(line);
            else log.info(line);

            // A 401 from CERN means the robot's credential was refused, not the caller's:
            // passing it on would make the client restart OAuth against us for nothing.
            if (status === 401) {
                upstreamRes.resume();
                log.error('fts4-mcp refused the robot proxy (401): check the proxy and the gridmap registration');
                res.status(502).json({ error: 'The FTS service refused the AF robot credential' });
                return;
            }

            for (const [name, value] of Object.entries(upstreamRes.headers)) {
                if (!DROP_RESPONSE_HEADERS.has(name) && value !== undefined) res.setHeader(name, value);
            }
            res.status(status);
            // An idle SSE stream sends no bytes, so send headers now rather than on first event.
            res.flushHeaders();
            upstreamRes.pipe(res);
        },
    );
    upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
        // Connection failures can be an AggregateError with an empty message: the code says more.
        log.error(`fts4-mcp unreachable: ${[err.code, err.message].filter(Boolean).join(' ') || String(err)}`);
        if (!res.headersSent) res.status(502).json({ error: 'FTS MCP upstream unavailable' });
        else res.end();
    });
    // Stop upstream work, e.g. an open SSE stream, when the client goes away.
    res.on('close', () => upstreamReq.destroy());
    upstreamReq.end(body?.length ? body : undefined);
}

const app = express();
// One ingress hop: makes req.ip the client address nginx saw, for the request log.
app.set('trust proxy', 1);
app.use(cors({
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID'],
    exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
}));

// Keep the exact bytes for forwarding, but expose parsed JSON so the request log can name the tool.
app.use(express.raw({ type: () => true, limit: process.env.MAX_BODY ?? '8mb' }));
app.use((req: Request, _res: Response, next: NextFunction) => {
    const raw = req.body as Buffer | undefined;
    (req as Request & { rawBody?: Buffer }).rawBody = raw;
    try {
        req.body = raw?.length ? JSON.parse(raw.toString('utf8')) : undefined;
    } catch {
        req.body = undefined;
    }
    next();
});
app.use(requestLogger);

app.get('/healthz', (_req: Request, res: Response) => { res.json({ ok: true }); });
app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);

app.all('/mcp', requireApiKey, forward);

// Express 5 hands listen errors (e.g. port taken) to this callback instead of throwing.
app.listen(PORT, (err?: Error) => {
    if (err) {
        log.error(`cannot listen on port ${PORT}: ${err.message}`);
        process.exit(1);
    }
    log.info(`FTS MCP auth proxy listening on port ${PORT}, forwarding to ${upstream.href}`);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
