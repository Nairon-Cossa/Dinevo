
import http from 'node:http';

import {
    readFile,
    stat
} from 'node:fs/promises';

import {
    resolve,
    dirname,
    extname,
    sep
} from 'node:path';

import { fileURLToPath } from 'node:url';

import {
    createHash,
    timingSafeEqual
} from 'node:crypto';

import {
    createPool,
    transaction,
    get,
    schema
} from './database.js';

import * as security from './security.js';

import {
    registerAdministrationRoutes
} from './administration.js';

import {
    registerCatalogRoutes,
    readMedia
} from './catalog.js';

import {
    registerOrderRoutes
} from './orders.js';

import {
    registerFinanceRoutes
} from './finance.js';

import {
    registerLoyaltyRoutes
} from './loyalty.js';

import {
    registerReportingRoutes
} from './reporting.js';

import {
    registerIntegrationRoutes,
    processCampaigns
} from './integrations.js';

import {
    registerRecoveryRoutes
} from './recovery.js';

import {
    registerGatewayRoutes,
    processCheckouts,
    onlineAvailable
} from './gateway.js';

import { fail } from '../security.js';

// ==========================================
// DINEVO — SERVIDOR POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const root = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../public'
);

const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon'
};

// ==========================================
// POOL POSTGRESQL
// ==========================================

let poolPromise;

export function databasePool() {
    if (!poolPromise) {
        poolPromise = createPool().catch(error => {
            poolPromise = undefined;
            throw error;
        });
    }

    return poolPromise;
}

// ==========================================
// ROUTER
// ==========================================

export const routes = [];

export function route(method, path, handler) {
    if (
        routes.some(
            r => r.method === method && r.path === path
        )
    ) {
        throw new Error(
            `Rota duplicada: ${method} ${path}`
        );
    }

    const names = [];

    const regex = new RegExp(
        '^' +
        path.replace(
            /:([\w]+)/g,
            (_, name) => {
                names.push(name);
                return '([^/]+)';
            }
        ) +
        '$'
    );

    routes.push({
        method,
        path,
        regex,
        names,
        handler
    });
}

export async function dispatch(c) {
    await security.enforceBranchRoute(c);

    for (const r of routes) {
        if (r.method !== c.req.method) {
            continue;
        }

        const match = r.regex.exec(
            c.url.pathname
        );

        if (!match) continue;

        try {
            c.params = Object.fromEntries(
                r.names.map(
                    (name, i) => [
                        name,
                        decodeURIComponent(match[i + 1])
                    ]
                )
            );

        } catch {
            fail(400, 'Endereço inválido.');
        }

        return r.handler(c);
    }

    fail(404, 'Não encontrado.');
}

// ==========================================
// AUTENTICAÇÃO E SESSÕES
// ==========================================

function requireUser(c) {
    if (!c.user) {
        fail(401, 'Inicie sessão.');
    }

    return c.user;
}

function sessionResponse(c, result) {
    const {
        session,
        ...response
    } = result;

    if (
        typeof session !== 'string' ||
        !session
    ) {
        throw new Error(
            'Sessão não criada correctamente.'
        );
    }

    c.res.setHeader(
        'Set-Cookie',
        security.sessionCookie(session)
    );

    return response;
}

route('POST', '/api/login', async c =>
    sessionResponse(
        c,
        await security.login(c.db, c.body)
    )
);

route('POST', '/api/register', async c =>
    sessionResponse(
        c,
        await security.register(c.db, c.body)
    )
);

route('POST', '/api/logout', async c => {
    await security.logout(c.db, c.req);

    c.res.setHeader(
        'Set-Cookie',
        security.sessionCookie('')
    );

    return { ok: true };
});

route('GET', '/api/me', c =>
    security.account(
        c.db,
        requireUser(c)
    )
);

route('POST', '/api/password', async c => {
    await security.changePassword(
        c.db,
        requireUser(c),
        c.body
    );

    c.res.setHeader(
        'Set-Cookie',
        security.sessionCookie('')
    );

    return { ok: true };
});

// ==========================================
// AUTENTICAÇÃO DE DOIS FACTORES
// ==========================================

route('GET', '/api/account/security', async c => {
    const result = await security.mfaStatus(
        c.db,
        requireUser(c)
    );

    return typeof result === 'boolean'
        ? { enabled: result }
        : result;
});

route(
    'POST',
    '/api/account/security/setup',
    async c => {
        const result = await security.setupMfa(
            c.db,
            requireUser(c),
            c.body.password
        );

        return typeof result === 'string'
            ? { secret: result }
            : result;
    }
);

route(
    'POST',
    '/api/account/security/enable',
    async c => {
        const result = await security.enableMfa(
            c.db,
            requireUser(c),
            c.body.otp
        );

        return Array.isArray(result)
            ? { ok: true, codes: result }
            : result;
    }
);

route(
    'POST',
    '/api/account/security/disable',
    async c => {
        await security.disableMfa(
            c.db,
            requireUser(c),
            c.body.password,
            c.body.otp
        );

        return { ok: true };
    }
);

route(
    'POST',
    '/api/account/security/recovery-codes',
    async c => {
        const result =
            await security.rotateMfaCodes(
                c.db,
                requireUser(c),
                c.body.password,
                c.body.otp
            );

        return Array.isArray(result)
            ? { codes: result }
            : result;
    }
);

// ==========================================
// REGISTAR MÓDULOS DE NEGÓCIO
// ==========================================

registerAdministrationRoutes(route);
registerCatalogRoutes(route);
registerOrderRoutes(route);
registerFinanceRoutes(route);
registerLoyaltyRoutes(route);
registerReportingRoutes(route);
registerIntegrationRoutes(route);
registerRecoveryRoutes(route);
registerGatewayRoutes(route);

// ==========================================
// DISPONIBILIDADE DO CHECKOUT
// ==========================================

const menuRoute = routes.find(
    r =>
        r.method === 'GET' &&
        r.path === '/api/public/:slug/menu'
);

if (!menuRoute) {
    throw new Error(
        'Rota pública do catálogo indisponível.'
    );
}

const originalMenu = menuRoute.handler;

menuRoute.handler = async c => {
    const menu = await originalMenu(c);

    menu.onlineCheckout = false;

    if (menu.features?.includes('payments')) {
        const t = await security.publicTenant(
            c,
            c.params.slug,
            'payments'
        );

        menu.onlineCheckout =
            await onlineAvailable(c.db, t.id);
    }

    return menu;
};

// ==========================================
// PROTECÇÃO HTTP
// ==========================================

function securityHeaders(res) {
    res.setHeader(
        'X-Content-Type-Options',
        'nosniff'
    );

    res.setHeader(
        'X-Frame-Options',
        'DENY'
    );

    res.setHeader(
        'Referrer-Policy',
        'no-referrer'
    );

    res.setHeader(
        'Permissions-Policy',
        'camera=(), microphone=(), geolocation=()'
    );

    res.setHeader(
        'Content-Security-Policy',

        [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' https: data:",
            "connect-src 'self'",
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'self'"
        ].join('; ')
    );

    if (process.env.NODE_ENV === 'production') {
        res.setHeader(
            'Strict-Transport-Security',
            'max-age=31536000'
        );
    }
}

function validateOrigin(req) {
    if (
        ['GET', 'HEAD', 'OPTIONS']
            .includes(req.method)
    ) {
        return;
    }

    if (
        req.headers['sec-fetch-site']
            === 'cross-site'
    ) {
        fail(403, 'Origem inválida.');
    }

    const origin = req.headers.origin;

    if (!origin) return;

    const expected = new URL(
        process.env.PUBLIC_URL ||
        'http://localhost:3000'
    ).origin;

    if (origin !== expected) {
        fail(403, 'Origem inválida.');
    }
}

// ==========================================
// LIMITES LOCAIS DE PEDIDOS
// ==========================================

// Protecção por instância.
// Na produção deve ser complementada por
// rate limiting distribuído / WAF.

const rate = new Map();

function limit(key, max, duration) {
    const now = Date.now();

    let entry = rate.get(key);

    if (!entry || entry.until <= now) {
        entry = {
            count: 0,
            until: now + duration
        };

        rate.set(key, entry);
    }

    if (++entry.count > max) {
        fail(
            429,
            'Demasiados pedidos. Tente mais tarde.'
        );
    }

    if (rate.size > 10000) {
        for (const [k, v] of rate) {
            if (v.until <= now) {
                rate.delete(k);
            }
        }

        if (rate.size > 20000) {
            fail(503, 'Servidor ocupado.');
        }
    }
}

function rateLimit(req, url) {
    const ip =
        (
            process.env.VERCEL === '1'
                ? req.headers['x-forwarded-for']
                : req.socket?.remoteAddress
        ) || 'unknown';

    limit(ip + ':general', 600, 60000);

    if (
        url.pathname === '/api/login' ||
        url.pathname === '/api/register' ||
        url.pathname.includes('/account/login') ||
        url.pathname.includes('/account/register') ||
        url.pathname.includes('/recovery/') ||
        url.pathname.includes('/verify/request')
    ) {
        limit(
            ip + ':account',
            12,
            600000
        );
    }

    if (
        req.method === 'POST' &&
        url.pathname.startsWith('/api/public/')
    ) {
        limit(
            ip + ':public',
            35,
            60000
        );
    }

    if (url.pathname.endsWith('/ai')) {
        limit(
            ip + ':ai',
            10,
            60000
        );
    }
}

// ==========================================
// JSON E LIMITES DE CONTEÚDO
// ==========================================

async function readBody(req) {
    if (
        !['POST', 'PUT', 'PATCH']
            .includes(req.method)
    ) {
        return {};
    }

    if (
        !req.headers['content-type']
            ?.startsWith('application/json')
    ) {
        fail(415, 'JSON obrigatório.');
    }

    let value;

    // Compatibilidade com Vercel Functions.

    if (req.body !== undefined) {
        value = req.body;

    } else {
        let bytes = 0;
        const chunks = [];

        for await (const chunk of req) {
            bytes += chunk.length;

            if (bytes > 256000) {
                fail(413, 'Pedido demasiado grande.');
            }

            chunks.push(chunk);
        }

        value = Buffer.concat(chunks)
            .toString('utf8');
    }

    if (Buffer.isBuffer(value)) {
        value = value.toString('utf8');
    }

    if (typeof value === 'string') {
        if (Buffer.byteLength(value) > 256000) {
            fail(413, 'Pedido demasiado grande.');
        }

        try {
            value = JSON.parse(value || '{}');
        } catch {
            fail(400, 'JSON inválido.');
        }
    }

    if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value)
    ) {
        fail(400, 'JSON inválido.');
    }

    if (
        Buffer.byteLength(
            JSON.stringify(value)
        ) > 256000
    ) {
        fail(413, 'Pedido demasiado grande.');
    }

    return value;
}

// ==========================================
// RESPOSTAS JSON
// ==========================================

function json(res, data, status = 200) {
    res.statusCode = status;

    res.setHeader(
        'Content-Type',
        'application/json; charset=utf-8'
    );

    res.setHeader(
        'Cache-Control',
        'no-store'
    );

    return res.end(
        JSON.stringify(data ?? {})
    );
}

// ==========================================
// FICHEIROS ESTÁTICOS
// ==========================================

async function staticFile(req, res, url) {
    if (
        !['GET', 'HEAD'].includes(req.method)
    ) {
        fail(405, 'Método inválido.');
    }

    let path = url.pathname;

    if (path === '/') {
        path = '/index.html';
    }

    if (path.startsWith('/app/')) {
        path = '/app.html';
    }

    if (path.startsWith('/r/')) {
        path = '/restaurant.html';
    }

    let file;

    try {
        file = resolve(
            root,
            '.' + decodeURIComponent(path)
        );
    } catch {
        fail(404, 'Não encontrado.');
    }

    // Compatível com Windows e Linux.

    if (!file.startsWith(root + sep)) {
        fail(404, 'Não encontrado.');
    }

    let bytes;

    try {
        if (!(await stat(file)).isFile()) {
            fail(404, 'Não encontrado.');
        }

        bytes = await readFile(file);

    } catch {
        fail(404, 'Não encontrado.');
    }

    res.setHeader(
        'Content-Type',
        mime[extname(file)] ||
        'application/octet-stream'
    );

    res.setHeader(
        'Cache-Control',
        'no-cache'
    );

    return res.end(
        req.method === 'HEAD'
            ? undefined
            : bytes
    );
}

// ==========================================
// TAREFAS PROGRAMADAS
// ==========================================

function verifyCron(req) {
    const secret = process.env.CRON_SECRET;

    if (!secret || secret.length < 32) {
        fail(503, 'Tarefas não configuradas.');
    }

    const hash = value =>
        createHash('sha256')
            .update(value)
            .digest();

    const actual =
        req.headers.authorization || '';

    if (
        typeof actual !== 'string' ||
        !timingSafeEqual(
            hash(actual),
            hash('Bearer ' + secret)
        )
    ) {
        fail(401, 'Não autorizado.');
    }
}

async function runJobs(req, res, pool) {
    if (req.method !== 'GET') {
        fail(405, 'Método inválido.');
    }

    verifyCron(req);

    if (
        process.env.DINEVO_JOBS_ENABLED !== 'true'
    ) {
        fail(503, 'Tarefas desactivadas.');
    }

    const payments = await processCheckouts(
        pool,
        { maxJobs: 1 }
    );

    const campaigns = await processCampaigns(
        pool,
        { maxJobs: 1 }
    );

    return json(res, {
        ok: true,
        payments,
        campaigns
    });
}

// ==========================================
// CONTROLADOR HTTP PRINCIPAL
// ==========================================

export function createHandler({
    pool: fixedPool,
    execute = transaction,
    allowExternal = true
} = {}) {

    return async function handler(req, res) {
        securityHeaders(res);

        try {
            const url = new URL(
                req.url,
                'http://localhost'
            );

            // Impedir publicação comercial
            // antes da preparação de segurança.

            if (
                process.env.VERCEL_ENV === 'production' &&
                process.env.DINEVO_PRODUCTION_READY !== 'true'
            ) {
                fail(
                    503,
                    'Publicação em preparação.'
                );
            }

            rateLimit(req, url);

            if (
                url.pathname === '/health' &&
                req.method === 'GET'
            ) {
                const pool =
                    fixedPool ||
                    await databasePool();

                await get(
                    pool,
                    `SELECT count(*) AS n
                     FROM ${schema}.tenants`
                );

                return json(res, {
                    ok: true,
                    database: 'postgresql',
                    service: 'dinevo'
                });
            }

            if (
                url.pathname === '/api/internal/cron'
            ) {
                if (!allowExternal) {
                    fail(503, 'Tarefas indisponíveis.');
                }

                return await runJobs(
                    req,
                    res,
                    fixedPool ||
                        await databasePool()
                );
            }

            // Imagens guardadas no PostgreSQL.

            if (
                ['GET', 'HEAD'].includes(req.method) &&
                /^\/media\/[a-f0-9-]{36}$/
                    .test(url.pathname)
            ) {
                const pool =
                    fixedPool ||
                    await databasePool();

                const image = await readMedia(
                    pool,
                    url.pathname.slice(7)
                );

                res.setHeader(
                    'Content-Type',
                    image.contentType
                );

                res.setHeader(
                    'Cache-Control',
                    'private, max-age=300'
                );

                return res.end(
                    req.method === 'HEAD'
                        ? undefined
                        : image.bytes
                );
            }

            if (
                !url.pathname.startsWith('/api/')
            ) {
                return await staticFile(
                    req,
                    res,
                    url
                );
            }

            validateOrigin(req);

            const body = await readBody(req);

            const pool =
                fixedPool ||
                await databasePool();

            // Guardar cookies e cabeçalhos
            // até a transacção ser confirmada.

            const headers = new Map();

            let afterCommit;

            const result = await execute(
                pool,

                async db => {
                    const c = {
                        db,
                        pool,
                        req,
                        url,
                        body,

                        user: await security.userFor(
                            db,
                            req
                        ),

                        res: {
                            setHeader(name, value) {
                                headers.set(
                                    name,
                                    value
                                );
                            }
                        }
                    };

                    const data = await dispatch(c);

                    if (
                        c.afterCommit &&
                        !allowExternal
                    ) {
                        fail(
                            503,
                            'Integrações externas desactivadas.'
                        );
                    }

                    afterCommit = c.afterCommit;

                    return data;
                }
            );

            // Neste ponto o COMMIT terminou.
            // Só agora comunicamos com terceiros.

            const output = afterCommit
                ? await afterCommit()
                : result;

            for (const [name, value] of headers) {
                res.setHeader(name, value);
            }

            return json(res, output);

        } catch (error) {
            if (res.headersSent) {
                res.destroy();
                return;
            }

            if (
                ['40001', '40P01', '55P03']
                    .includes(error.code)
            ) {
                return json(
                    res,
                    {
                        error:
                            'Operação concorrente. Actualize e tente novamente.'
                    },
                    409
                );
            }

            if (error.code === '23505') {
                return json(
                    res,
                    { error: 'Registo duplicado.' },
                    409
                );
            }

            const status =
                Number.isInteger(error.status) &&
                error.status >= 400 &&
                error.status <= 599
                    ? error.status
                    : 500;

            if (status === 500) {
                // Não imprimir credenciais,
                // dados SQL ou informações pessoais.

                console.error(
                    'Dinevo HTTP:',
                    error.code || error.name
                );
            }

            return json(
                res,
                {
                    error: status === 500
                        ? 'Erro interno.'
                        : error.message
                },
                status
            );
        }
    };
}

// ==========================================
// SERVIDOR LOCAL
// ==========================================

export function createServer(options = {}) {
    return http.createServer(
        createHandler(options)
    );
}

const isMain =
    process.argv[1] &&
    resolve(process.argv[1]) ===
        fileURLToPath(import.meta.url);

if (isMain) {
    const pool = await databasePool();

    await get(
        pool,
        `SELECT count(*) AS n
         FROM ${schema}.tenants`
    );

    const server = createServer({ pool });

    server.listen(
        Number(process.env.PORT || 3000),

        process.env.HOST || '127.0.0.1',

        () => {
            console.log(
                'DINEVO — Powered by Angels Path Agency'
            );

            console.log(
                'Database: PostgreSQL / Supabase'
            );

            console.log(
                `Rotas registadas: ${routes.length}`
            );

            console.log(
                process.env.PUBLIC_URL ||
                'http://localhost:3000'
            );
        }
    );

    async function shutdown() {
        server.close(async () => {
            await pool.end();
            process.exit(0);
        });
    }

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
}
