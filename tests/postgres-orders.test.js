
import { test } from 'node:test';

import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import { openDB } from '../src/db.js';

import {
    createPool,
    transaction,
    get,
    run,
    list,
    rec,
    put,
    schema
} from '../src/postgres/database.js';

import * as admin
    from '../src/postgres/administration.js';

import * as cat
    from '../src/postgres/catalog.js';

import * as orders
    from '../src/postgres/orders.js';

import {
    hashPassword,
    digest,
    token
} from '../src/security.js';

// ==========================================
// DINEVO — TESTES DE PEDIDOS E INVENTÁRIO
// ==========================================

const live =
    process.env.DINEVO_TEST_POSTGRES === '1';

const password =
    'temporary-password-123';

const rejected = status =>
    e => e.status === status;

// ==========================================
// AMBIENTE DE TESTES
// ==========================================

async function withDb(work) {
    if (live) {
        const pool = await createPool();

        try {
            return await transaction(
                pool,
                work,
                {
                    rollbackOnly: true
                }
            );
        } finally {
            await pool.end();
        }
    }

    const sqlite = openDB(':memory:');

    const db = {
        async query(sql, params = []) {

            if (
                /^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)\b/
                    .test(sql)
            ) {
                sqlite.exec(sql);

                return {
                    rows: [],
                    rowCount: 0
                };
            }

            const args = [];

            sql = sql
                .replaceAll(schema + '.', '')
                .replaceAll('::jsonb', '')
                .replace(/\s+FOR UPDATE\b/g, '')
                .replace(
                    /\$(\d+)/g,
                    (_, n) => {
                        args.push(
                            params[Number(n) - 1]
                        );
                        return '?';
                    }
                );

            const stmt = sqlite.prepare(sql);

            if (
                /^\s*SELECT\b|\bRETURNING\b/i
                    .test(sql)
            ) {
                const rows = stmt
                    .all(...args)
                    .map(r => ({
                        ...r,

                        ...(
                            typeof r.data === 'string'
                                ? {
                                    data: JSON.parse(
                                        r.data
                                    )
                                }
                                : {}
                        )
                    }));

                return {
                    rows,
                    rowCount: rows.length
                };
            }

            return {
                rows: [],
                rowCount: stmt.run(
                    ...args
                ).changes
            };
        }
    };

    try {
        return await work(db);
    } finally {
        sqlite.close();
    }
}

// ==========================================
// REVERSÃO DE OPERAÇÕES REJEITADAS
// ==========================================

// Os SAVEPOINTS simulam o rollback que
// acontecerá quando uma rota HTTP falhar.

async function rejectOperation(
    db,
    work,
    status
) {
    await db.query('SAVEPOINT probe');

    try {
        await assert.rejects(
            work,
            rejected(status)
        );
    } finally {
        await db.query(
            'ROLLBACK TO SAVEPOINT probe'
        );

        await db.query(
            'RELEASE SAVEPOINT probe'
        );
    }
}

// ==========================================
// CONTEXTO DOS TESTES
// ==========================================

function ctx(
    db,
    user,
    body = {},
    id = '',
    slug = '',
    headers = {}
) {
    return {
        db,
        user,
        body,

        params: {
            id,
            slug
        },

        req: {
            headers
        },

        url: new URL('http://localhost/')
    };
}

// ==========================================
// RESTAURANTES TEMPORÁRIOS
// ==========================================

async function fixture(
    db,
    plan = 'enterprise'
) {
    const slug = 'probe-' + randomUUID();

    const { id } = await admin.createRestaurant(
        ctx(
            db,

            {
                id: randomUUID(),
                role: 'platform'
            },

            {
                name: 'Restaurante teste',
                slug,
                email: slug + '@example.invalid',
                password,
                plan,
                days: 30
            }
        )
    );

    const owner = await get(
        db,

        `SELECT
            id,
            tenant_id,
            email,
            name,
            role

         FROM ${schema}.users

         WHERE tenant_id=$1
         AND role='owner'`,

        id
    );

    const branch = (
        await list(db, id, 'branches')
    )[0];

    const table = await cat.saveCatalog(
        ctx(
            db,
            owner,
            {
                name: 'Mesa 1',
                branch: branch.id
            }
        ),
        'tables'
    );

    const item = await cat.saveCatalog(
        ctx(
            db,
            owner,
            {
                name: 'Matapa',
                category: 'Pratos',
                price: 45000,
                stock: 3,
                trackStock: true,
                branch: branch.id
            }
        ),
        'menu'
    );

    return {
        id,
        slug,
        owner,
        branch,
        table,
        item
    };
}

// ==========================================
// COLABORADORES TEMPORÁRIOS
// ==========================================

async function staff(
    db,
    f,
    role,
    branch = ''
) {
    const { id } = await admin.createStaff(
        ctx(
            db,
            f.owner,
            {
                name: 'Colaborador teste',

                email:
                    randomUUID() + '@example.invalid',

                password,
                role
            }
        )
    );

    const u = await get(
        db,

        `SELECT
            id,
            tenant_id,
            email,
            name,
            role

         FROM ${schema}.users

         WHERE id=$1`,

        id
    );

    if (branch) {
        await admin.updateBranch(
            ctx(
                db,
                f.owner,
                { branch },
                id
            )
        );
    }

    return u;
}

const cart = (f, extras = {}) => ({
    key: randomUUID(),
    table: f.table.id,

    items: [
        {
            id: f.item.id,
            qty: 1
        }
    ],

    ...extras
});

// ==========================================
// TESTE 1
// PREÇOS, RECEITAS, STOCK E REVERSÃO
// ==========================================

test(
    'PostgreSQL orders: server prices, mandatory extras, recipe inventory and atomic rejection',

    () => withDb(async db => {

        const f = await fixture(db);

        const stock = await orders.saveStock(
            ctx(
                db,
                f.owner,
                {
                    name: 'Couve',
                    unit: 'g',
                    quantity: 1000,
                    minimum: 100,
                    cost: 2
                }
            )
        );

        await orders.saveRecipe(
            ctx(
                db,
                f.owner,
                {
                    product: f.item.id,

                    ingredients: [
                        {
                            id: stock.id,
                            qty: 200
                        }
                    ]
                }
            )
        );

        const mod = await cat.createModifier(
            ctx(
                db,
                f.owner,
                {
                    product: f.item.id,
                    name: 'Molho',
                    min: 1,
                    max: 1,

                    options: [
                        {
                            name: 'Picante',
                            price: 500
                        }
                    ]
                }
            )
        );

        const publicCall = b =>
            orders.publicOrder(
                ctx(
                    db,
                    null,
                    b,
                    '',
                    f.slug
                )
            );

        // Rejeitar pedidos sem opções obrigatórias.

        await rejectOperation(
            db,
            () => publicCall(cart(f)),
            400
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'menu',
                    f.item.id
                )
            ).stock,
            3
        );

        const selection = {
            id: f.item.id,
            qty: 2,

            // Tentativa de manipulação do preço.

            price: 1,

            options: [
                mod.options[0].id
            ]
        };

        // O primeiro produto desconta stock.
        // O segundo é inválido.
        // Toda a operação deve ser revertida.

        await rejectOperation(
            db,

            () => publicCall(
                cart(
                    f,
                    {
                        items: [
                            selection,
                            {
                                id: randomUUID(),
                                qty: 1
                            }
                        ]
                    }
                )
            ),

            409
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'stock',
                    stock.id
                )
            ).quantity,
            1000
        );

        assert.equal(
            (
                await list(
                    db,
                    f.id,
                    'movements'
                )
            ).length,
            0
        );

        assert.equal(
            (
                await list(
                    db,
                    f.id,
                    'orders'
                )
            ).length,
            0
        );

        // Pedido válido.

        const body = cart(
            f,
            {
                items: [selection]
            }
        );

        const o = await publicCall(body);

        assert.equal(o.total, 91000);

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'menu',
                    f.item.id
                )
            ).stock,
            1
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'stock',
                    stock.id
                )
            ).quantity,
            600
        );

        // Impedir pedido público duplicado.

        await rejectOperation(
            db,
            () => publicCall(body),
            409
        );

        // Impedir acompanhamento sem token.

        await rejectOperation(
            db,

            () => orders.trackOrder(
                ctx(
                    db,
                    null,
                    {},
                    o.id,
                    f.slug
                )
            ),

            404
        );

        const tracked = await orders.trackOrder(
            ctx(
                db,
                null,
                {},
                o.id,
                f.slug,
                {
                    'x-order-token': o.access
                }
            )
        );

        assert.equal(
            tracked.total,
            91000
        );

        assert.ok(
            !Object.hasOwn(
                tracked,
                'access'
            )
        );

        // Proteger ingredientes em utilização.

        await rejectOperation(
            db,

            () => orders.deleteStock(
                ctx(
                    db,
                    f.owner,
                    {},
                    stock.id
                )
            ),

            409
        );

        // Cancelar o pedido e repor o stock.

        await orders.orderStatus(
            ctx(
                db,
                f.owner,
                {
                    status: 'cancelled'
                },
                o.id
            )
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'menu',
                    f.item.id
                )
            ).stock,
            3
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'stock',
                    stock.id
                )
            ).quantity,
            1000
        );

        // Impedir reposição duplicada.

        await rejectOperation(
            db,

            () => orders.orderStatus(
                ctx(
                    db,
                    f.owner,
                    {
                        status: 'cancelled'
                    },
                    o.id
                )
            ),

            400
        );

        assert.equal(
            (
                await list(
                    db,
                    f.id,
                    'movements'
                )
            ).length,
            2
        );
    })
);

// ==========================================
// TESTE 2
// POS, COZINHA E FILIAIS
// ==========================================

test(
    'PostgreSQL orders: staff idempotency, session identity, kitchen and branch isolation',

    () => withDb(async db => {

        const f = await fixture(db);

        const b = await cat.saveCatalog(
            ctx(
                db,
                f.owner,
                {
                    name: 'Outra filial'
                }
            ),
            'branches'
        );

        const waiter = await staff(
            db,
            f,
            'waiter',
            f.branch.id
        );

        const cook = await staff(
            db,
            f,
            'kitchen',
            f.branch.id
        );

        const foreign = await staff(
            db,
            f,
            'waiter',
            b.id
        );

        const session = await cat.openTable(
            ctx(
                db,
                waiter,
                {},
                f.table.id
            )
        );

        const body = cart(
            f,
            {
                expectedSession: session.id,
                expectedTotal: 45000
            }
        );

        // Empregado de outra filial.

        await rejectOperation(
            db,

            () => orders.staffOrder(
                ctx(db, foreign, body)
            ),

            404
        );

        // Sessão de mesa incorrecta.

        await rejectOperation(
            db,

            () => orders.staffOrder(
                ctx(
                    db,
                    waiter,
                    {
                        ...body,
                        expectedSession: randomUUID()
                    }
                )
            ),

            409
        );

        // Preço diferente do confirmado no POS.

        await rejectOperation(
            db,

            () => orders.staffOrder(
                ctx(
                    db,
                    waiter,
                    {
                        ...body,
                        expectedTotal: 1
                    }
                )
            ),

            409
        );

        const o = await orders.staffOrder(
            ctx(
                db,
                waiter,
                body
            )
        );

        // Repetição exacta do mesmo pedido.

        const replay = await orders.staffOrder(
            ctx(
                db,
                waiter,
                body
            )
        );

        assert.equal(
            replay.id,
            o.id
        );

        assert.equal(
            replay.replayed,
            true
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'menu',
                    f.item.id
                )
            ).stock,
            2
        );

        // Isolamento da outra filial.

        assert.equal(
            (
                await orders.orders(
                    ctx(db, foreign)
                )
            ).length,
            0
        );

        assert.equal(
            (
                await orders.kitchen(
                    ctx(db, cook)
                )
            )[0].table,
            f.table.name
        );

        // A cozinha não pode aceder
        // à gestão completa de pedidos.

        await rejectOperation(
            db,

            () => orders.orders(
                ctx(db, cook)
            ),

            403
        );

        // Fluxo normal da cozinha.

        for (
            const status of [
                'accepted',
                'preparing',
                'ready'
            ]
        ) {
            await orders.orderStatus(
                ctx(
                    db,
                    cook,
                    { status },
                    o.id
                )
            );
        }

        // A cozinha não pode marcar
        // o pedido como servido.

        await rejectOperation(
            db,

            () => orders.orderStatus(
                ctx(
                    db,
                    cook,
                    {
                        status: 'served'
                    },
                    o.id
                )
            ),

            403
        );

        // O empregado confirma o serviço.

        await orders.orderStatus(
            ctx(
                db,
                waiter,
                {
                    status: 'served'
                },
                o.id
            )
        );

        assert.equal(
            (
                await orders.kitchen(
                    ctx(db, cook)
                )
            ).length,
            0
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'orders',
                    o.id
                )
            ).sessionId,
            session.id
        );
    })
);

// ==========================================
// TESTE 3
// VALES, CLIENTES E SUBSCRIÇÕES
// ==========================================

test(
    'PostgreSQL orders: member-bound voucher, opt-out, pending checkout and plan restrictions',

    () => withDb(async db => {

        const f = await fixture(db);

        const starter = await fixture(
            db,
            'starter'
        );

        // O plano Essencial não permite pedidos.

        await rejectOperation(
            db,

            () => orders.publicOrder(
                ctx(
                    db,
                    null,
                    cart(starter),
                    '',
                    starter.slug
                )
            ),

            403
        );

        const customer = await put(
            db,
            f.id,
            'customers',
            {
                name: 'Cliente teste',
                phone: '258841234567',
                consent: true,
                member: true
            }
        );

        await run(
            db,

            `INSERT INTO ${schema}.members(
                id,
                tenant_id,
                email,
                name,
                phone,
                password,
                consent,
                created
             )

             VALUES(
                $1,$2,$3,$4,$5,$6,1,$7
             )`,

            customer.id,
            f.id,
            randomUUID() + '@example.invalid',
            customer.name,
            customer.phone,
            hashPassword(password),
            Date.now()
        );

        const session = token();

        await run(
            db,

            `INSERT INTO ${schema}.guest_sessions(
                token,
                member_id,
                expires
             )

             VALUES($1,$2,$3)`,

            digest(session),
            customer.id,
            Date.now() + 60000
        );

        const headers = {
            cookie: 'dinevo_guest=' + session
        };

        const v = await put(
            db,
            f.id,
            'vouchers',
            {
                customer: customer.id,
                code: 'TESTCODE',
                percent: 10,
                status: 'available',
                expires: Date.now() + 60000
            }
        );

        const body = cart(
            f,
            {
                voucher: v.code,
                consent: true
            }
        );

        // Um cliente anónimo não pode
        // utilizar um vale pessoal.

        await rejectOperation(
            db,

            () => orders.publicOrder(
                ctx(
                    db,
                    null,
                    body,
                    '',
                    f.slug
                )
            ),

            403
        );

        const o = await orders.publicOrder(
            ctx(
                db,
                null,
                body,
                '',
                f.slug,
                headers
            )
        );

        // 450 MT menos 10% = 405 MT.

        assert.equal(
            o.total,
            40500
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'vouchers',
                    v.id
                )
            ).status,
            'reserved'
        );

        // Impedir reutilização do mesmo vale.

        await rejectOperation(
            db,

            () => orders.publicOrder(
                ctx(
                    db,
                    null,
                    {
                        ...body,
                        key: randomUUID()
                    },
                    '',
                    f.slug,
                    headers
                )
            ),

            409
        );

        // Retirar consentimento de marketing.

        await orders.optout(
            ctx(
                db,
                null,
                {},
                o.id,
                f.slug,
                {
                    'x-order-token': o.access
                }
            )
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'customers',
                    customer.id
                )
            ).consent,
            false
        );

        // Simular pagamento electrónico pendente.

        const checkout = await put(
            db,
            f.id,
            'checkouts',
            {
                order: o.id,
                status: 'pending'
            }
        );

        await rejectOperation(
            db,

            () => orders.orderStatus(
                ctx(
                    db,
                    f.owner,
                    {
                        status: 'cancelled'
                    },
                    o.id
                )
            ),

            409
        );

        // O prestador confirmou a falha
        // do pagamento electrónico.

        await put(
            db,
            f.id,
            'checkouts',
            {
                ...checkout,
                status: 'failed'
            },
            checkout.id
        );

        await orders.orderStatus(
            ctx(
                db,
                f.owner,
                {
                    status: 'cancelled'
                },
                o.id
            )
        );

        // O vale pode voltar a ser utilizado.

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'vouchers',
                    v.id
                )
            ).status,
            'available'
        );

        assert.equal(
            (
                await rec(
                    db,
                    f.id,
                    'menu',
                    f.item.id
                )
            ).stock,
            3
        );
    })
);
