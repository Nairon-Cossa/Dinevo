
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import {
    createPool,
    transaction,
    get,
    schema
} from '../src/postgres/database.js';

import {
    createServer,
    routes
} from '../src/postgres/server.js';

import {
    createRestaurant
} from '../src/postgres/administration.js';

// Importar o router antigo apenas para
// comparar os contratos HTTP.
// Não iniciar o servidor SQLite.

import '../src/server.js';

import {
    routes as legacyRoutes
} from '../src/router.js';

// ==========================================
// DINEVO — TESTE HTTP POSTGRESQL
// ==========================================

const current = new Set(
    routes.map(
        r => r.method + ' ' + r.regex.source
    )
);

const missing = legacyRoutes.filter(
    r => !current.has(
        r.method + ' ' + r.regex.source
    )
);

if (missing.length) {
    console.error(
        'Rotas originais em falta:'
    );

    for (const r of missing) {
        console.error(
            r.method,
            r.regex.source
        );
    }

    process.exit(1);
}

console.log(
    'OK — todas as rotas originais estão registadas.'
);

const pool = await createPool();

const password =
    'temporary-http-probe-123456';

try {
    await transaction(
        pool,

        async db => {
            // Cada pedido HTTP utiliza um SAVEPOINT
            // dentro da transacção de teste.

            let sequence = 0;

            const execute = async (_, work) => {
                const name = 'http_' + (++sequence);

                await db.query(
                    `SAVEPOINT ${name}`
                );

                try {
                    const result = await work(db);

                    await db.query(
                        `RELEASE SAVEPOINT ${name}`
                    );

                    return result;

                } catch (error) {
                    await db.query(
                        `ROLLBACK TO SAVEPOINT ${name}`
                    );

                    await db.query(
                        `RELEASE SAVEPOINT ${name}`
                    );

                    throw error;
                }
            };

            const server = createServer({
                pool: db,
                execute,
                allowExternal: false
            });

            await new Promise(resolve => {
                server.listen(
                    0,
                    '127.0.0.1',
                    resolve
                );
            });

            const base =
                `http://127.0.0.1:${server.address().port}`;

            async function request(
                path,
                {
                    method = 'GET',
                    body,
                    cookie,
                    headers = {},
                    expected = 200
                } = {}
            ) {
                const response = await fetch(
                    base + path,

                    {
                        method,

                        headers: {
                            ...headers,

                            ...(cookie
                                ? { cookie }
                                : {}),

                            ...(body !== undefined
                                ? {
                                    'Content-Type':
                                        'application/json'
                                }
                                : {})
                        },

                        ...(body !== undefined
                            ? {
                                body: JSON.stringify(body)
                            }
                            : {})
                    }
                );

                const data = await response.json();

                assert.equal(
                    response.status,
                    expected,

                    `${method} ${path}: ${
                        data.error || response.status
                    }`
                );

                return {
                    data,

                    cookie: response.headers
                        .get('set-cookie')
                        ?.split(';')[0]
                };
            }

            try {
                // ==================================
                // HEALTH CHECK
                // ==================================

                const health =
                    await request('/health');

                assert.equal(
                    health.data.database,
                    'postgresql'
                );

                console.log(
                    'OK — servidor HTTP ligado ao PostgreSQL.'
                );

                // ==================================
                // FRONTEND
                // ==================================

                for (
                    const path of [
                        '/',
                        '/login.html',
                        '/register.html',
                        '/app/dashboard',
                        '/r/probe',
                        '/css/app.css',
                        '/js/app.js'
                    ]
                ) {
                    const r = await fetch(base + path);

                    assert.equal(
                        r.status,
                        200,
                        path
                    );

                    await r.arrayBuffer();
                }

                console.log(
                    'OK — documentos e ficheiros do frontend.'
                );

                // ==================================
                // ACESSOS NÃO AUTENTICADOS
                // ==================================

                await request(
                    '/api/me',
                    { expected: 401 }
                );

                await request(
                    '/api/platform',
                    { expected: 403 }
                );

                await request(
                    '/api/register',
                    {
                        method: 'POST',

                        headers: {
                            origin:
                                'https://foreign.example.invalid'
                        },

                        body: {},
                        expected: 403
                    }
                );

                console.log(
                    'OK — autenticação obrigatória e protecção de origem.'
                );

                // ==================================
                // REGISTO PÚBLICO
                // ==================================

                const trialSlug =
                    'probe-' + randomUUID();

                const registered = await request(
                    '/api/register',
                    {
                        method: 'POST',

                        body: {
                            restaurant: 'Dinevo HTTP Trial',

                            name: 'Proprietário teste',

                            slug: trialSlug,

                            email:
                                trialSlug +
                                '@example.invalid',

                            password,

                            plan: 'premium',

                            terms: true
                        }
                    }
                );

                assert.equal(
                    registered.data.plan,
                    'starter'
                );

                assert.ok(registered.cookie);

                assert.ok(
                    !Object.hasOwn(
                        registered.data,
                        'session'
                    )
                );

                const trial = await request(
                    '/api/me',
                    {
                        cookie: registered.cookie
                    }
                );

                assert.equal(
                    trial.data.tenant.plan,
                    'starter'
                );

                await request(
                    '/api/manage/orders',
                    {
                        cookie: registered.cookie,
                        expected: 403
                    }
                );

                console.log(
                    'OK — registo experimental, sessão e restrições do plano.'
                );

                // ==================================
                // RESTAURANTE PROFISSIONAL
                // ==================================

                const slug =
                    'probe-' + randomUUID();

                const email =
                    slug + '@example.invalid';

                const restaurant =
                    await createRestaurant({
                        db,

                        user: {
                            id: randomUUID(),
                            role: 'platform'
                        },

                        body: {
                            name: 'Dinevo HTTP Teste',
                            slug,
                            email,
                            password,
                            plan: 'professional',
                            days: 30
                        }
                    });

                const login = await request(
                    '/api/login',
                    {
                        method: 'POST',

                        body: {
                            email,
                            password
                        }
                    }
                );

                const cookie = login.cookie;

                assert.ok(cookie);

                assert.equal(
                    login.data.role,
                    'owner'
                );

                const account = await request(
                    '/api/me',
                    { cookie }
                );

                assert.equal(
                    account.data.tenant.id,
                    restaurant.id
                );

                assert.equal(
                    account.data.user.role,
                    'owner'
                );

                console.log(
                    'OK — login e conta do restaurante.'
                );

                // ==================================
                // CRIAR PRODUTO E MESA
                // ==================================

                const { data: item } =
                    await request(
                        '/api/manage/menu',
                        {
                            method: 'POST',
                            cookie,

                            body: {
                                name: 'Matapa',
                                category: 'Pratos',
                                price: 45000,
                                stock: 5,
                                trackStock: true
                            }
                        }
                    );

                const { data: table } =
                    await request(
                        '/api/manage/tables',
                        {
                            method: 'POST',
                            cookie,

                            body: {
                                name: 'Mesa 1'
                            }
                        }
                    );

                const { data: menu } =
                    await request(
                        `/api/public/${slug}/menu?table=${table.id}`
                    );

                assert.equal(
                    menu.table.id,
                    table.id
                );

                assert.equal(
                    menu.items[0].price,
                    45000
                );

                console.log(
                    'OK — catálogo e mesa através da API.'
                );

                // ==================================
                // CRIAR PEDIDO
                // ==================================

                const { data: order } =
                    await request(
                        `/api/public/${slug}/orders`,
                        {
                            method: 'POST',

                            body: {
                                key: randomUUID(),

                                mode: 'table',

                                table: table.id,

                                method: 'cash',

                                items: [{
                                    id: item.id,
                                    qty: 2,
                                    price: 1
                                }]
                            }
                        }
                    );

                assert.equal(
                    order.total,
                    90000
                );

                await request(
                    `/api/public/${slug}/orders/${order.id}`,
                    { expected: 404 }
                );

                const tracked = await request(
                    `/api/public/${slug}/orders/${order.id}`,
                    {
                        headers: {
                            'x-order-token': order.access
                        }
                    }
                );

                assert.equal(
                    tracked.data.total,
                    90000
                );

                console.log(
                    'OK — pedido, preço do servidor e acompanhamento privado.'
                );

                // ==================================
                // CONFIRMAR PAGAMENTO
                // ==================================

                await request(
                    `/api/manage/payments/${order.id}`,
                    {
                        method: 'POST',
                        cookie,

                        body: {
                            amount: 90000
                        }
                    }
                );

                await request(
                    `/api/manage/payments/${order.id}`,
                    {
                        method: 'POST',
                        cookie,

                        body: {
                            amount: 90000
                        },

                        expected: 409
                    }
                );

                const { data: products } =
                    await request(
                        '/api/manage/menu',
                        { cookie }
                    );

                assert.equal(
                    products.find(
                        x => x.id === item.id
                    ).stock,
                    3
                );

                const { data: finance } =
                    await request(
                        '/api/manage/finance',
                        { cookie }
                    );

                assert.equal(
                    finance.revenue,
                    90000
                );

                console.log(
                    'OK — pagamento, prevenção de duplicação e stock.'
                );

                // ==================================
                // ISOLAMENTO ENTRE RESTAURANTES
                // ==================================

                await request(
                    '/api/manage/menu/' + item.id,
                    {
                        method: 'PUT',

                        cookie:
                            registered.cookie,

                        body: {
                            name: 'Alteração indevida'
                        },

                        expected: 404
                    }
                );

                console.log(
                    'OK — isolamento entre restaurantes.'
                );

                // ==================================
                // LOGOUT
                // ==================================

                await request(
                    '/api/logout',
                    {
                        method: 'POST',
                        cookie,
                        body: {}
                    }
                );

                await request(
                    '/api/me',
                    {
                        cookie,
                        expected: 401
                    }
                );

                console.log(
                    'OK — logout e invalidação da sessão.'
                );

            } finally {
                await new Promise(resolve => {
                    server.close(resolve);
                });
            }
        },

        {
            rollbackOnly: true
        }
    );

    const leftover = await get(
        pool,

        `SELECT count(*) AS n
         FROM ${schema}.tenants
         WHERE slug LIKE 'probe-%'`
    );

    assert.equal(leftover.n, 0);

    console.log(
        'OK — rollback confirmado.'
    );

    console.log(
        'DINEVO: integração HTTP PostgreSQL validada.'
    );

} catch (error) {
    console.error(
        'Teste HTTP falhou:',
        error.message
    );

    process.exitCode = 1;

} finally {
    await pool.end();
}
