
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

// ==========================================
// DINEVO — TESTES DE CATÁLOGO E OPERAÇÕES
// ==========================================

const live =

    process.env.DINEVO_TEST_POSTGRES === '1';

const password = 'temporary-password-123';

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

    // Ambiente temporário para testar
    // as regras de negócio localmente.

    const sqlite = openDB(':memory:');

    const db = {

        async query(sql, params = []) {

            const args = [];

            sql = sql

                .replaceAll(

                    schema + '.',

                    ''

                )

                .replaceAll(

                    '::jsonb',

                    ''

                )

                .replace(

                    /\s+FOR UPDATE\b/g,

                    ''

                )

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

                /^\s*SELECT\b|\bRETURNING\b/i.test(sql)

            ) {

                const rows = stmt.all(...args)

                    .map(r => ({

                        ...r,

                        ...(

                            typeof r.data === 'string'

                                ? {

                                    data: JSON.parse(r.data)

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
// CONTEXTO DOS TESTES
// ==========================================

function context(

    db,

    user,

    body = {},

    id = ''

) {

    return {

        db,

        user,

        body,

        params: { id }

    };

}

function platformUser() {

    return {

        id: randomUUID(),

        role: 'platform',

        tenant_id: null

    };

}

// ==========================================
// RESTAURANTE TEMPORÁRIO
// ==========================================

async function fixture(

    db,

    plan = 'enterprise'

) {

    const platform = platformUser();

    const slug = 'probe-' + randomUUID();

    const { id } = await admin.createRestaurant(

        context(

            db,

            platform,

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

    return {

        platform,

        owner,

        id

    };

}

// ==========================================
// COLABORADOR TEMPORÁRIO
// ==========================================

async function staff(

    db,

    owner,

    role = 'waiter'

) {

    const { id } = await admin.createStaff(

        context(

            db,

            owner,

            {

                name: 'Colaborador teste',

                email: randomUUID() + '@example.invalid',

                password,

                role

            }

        )

    );

    return get(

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

}

function ctx(

    db,

    user,

    body = {},

    id = '',

    slug = '',

    table = ''

) {

    return {

        db,

        user,

        body,

        params: {

            id,

            slug

        },

        url: new URL(

            'http://localhost/?table=' +

            encodeURIComponent(table)

        )

    };

}

async function restaurant(

    db,

    plan = 'enterprise'

) {

    const f = await fixture(db, plan);

    f.slug = (

        await get(

            db,

            `SELECT slug

             FROM ${schema}.tenants

             WHERE id=$1`,

            f.id

        )

    ).slug;

    return f;

}

// ==========================================
// DADOS TEMPORÁRIOS
// ==========================================

const product = {

    name: 'Matapa',

    category: 'Pratos',

    price: 45000,

    stock: 3,

    trackStock: true

};

const png =

    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPrsAAAAASUVORK5CYII=';

// ==========================================
// TESTE 1
// CATÁLOGO, IMAGENS, QR E ISOLAMENTO
// ==========================================

test(

    'PostgreSQL catalog: public menu, QR, modifiers, media and tenant isolation',

    () => withDb(async db => {

        const a = await restaurant(db);

        const b = await restaurant(db);

        const image = await cat.uploadImage(

            ctx(

                db,

                a.owner,

                { data: png }

            )

        );

        // Confirmar armazenamento da fotografia.

        assert.equal(

            (

                await cat.readMedia(

                    db,

                    image.url.slice(7)

                )

            ).contentType,

            'image/png'

        );

        // Impedir ficheiros HTML.

        await assert.rejects(

            () => cat.uploadImage(

                ctx(

                    db,

                    a.owner,

                    {

                        data: 'data:text/html;base64,AAAA'

                    }

                )

            ),

            rejected(400)

        );

        // Impedir associação de fotografias
        // pertencentes a outro restaurante.

        await assert.rejects(

            () => cat.saveCatalog(

                ctx(

                    db,

                    b.owner,

                    {

                        ...product,

                        image: image.url

                    }

                ),

                'menu'

            ),

            rejected(400)

        );

        const branch = (

            await list(

                db,

                a.id,

                'branches'

            )

        )[0];

        const item = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    ...product,

                    image: image.url,

                    branch: branch.id

                }

            ),

            'menu'

        );

        const table = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    name: 'Mesa 1',

                    branch: branch.id

                }

            ),

            'tables'

        );

        const mod = await cat.createModifier(

            ctx(

                db,

                a.owner,

                {

                    product: item.id,

                    name: 'Molho',

                    min: 0,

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

        // Impedir alteração de produtos
        // pertencentes a outro restaurante.

        await assert.rejects(

            () => cat.saveCatalog(

                ctx(

                    db,

                    b.owner,

                    { name: 'Outro' },

                    item.id

                ),

                'menu',

                true

            ),

            rejected(404)

        );

        const publicCtx = ctx(

            db,

            null,

            {},

            '',

            a.slug,

            table.id

        );

        const menu = await cat.publicMenu(

            publicCtx

        );

        // Preservar preços e modificadores.

        assert.equal(

            menu.items[0].price,

            45000

        );

        assert.equal(

            menu.modifiers[0].id,

            mod.id

        );

        assert.equal(

            menu.table.id,

            table.id

        );

        // Não expor informação interna de stock.

        assert.ok(

            !Object.hasOwn(

                menu.items[0],

                'stock'

            )

        );

        // Uma mesa de outro restaurante
        // não deve aparecer na carta digital.

        assert.equal(

            (

                await cat.publicMenu(

                    ctx(

                        db,

                        null,

                        {},

                        '',

                        b.slug,

                        table.id

                    )

                )

            ).table,

            null

        );

        // Produto exclusivo de uma filial
        // não aparece fora dessa filial.

        assert.equal(

            (

                await cat.publicMenu(

                    ctx(

                        db,

                        null,

                        {},

                        '',

                        a.slug

                    )

                )

            ).items.length,

            0

        );

        // Confirmar o código QR.

        const qr = await cat.qrCode(

            ctx(

                db,

                a.owner,

                {},

                table.id

            )

        );

        assert.equal(

            new URL(qr.url)

                .searchParams.get('table'),

            table.id

        );

        assert.ok(qr.matrix.length > 0);

        // Arquivar modificadores.

        await cat.archiveModifier(

            ctx(

                db,

                a.owner,

                {},

                mod.id

            )

        );

        assert.equal(

            (

                await cat.publicMenu(publicCtx)

            ).modifiers.length,

            0

        );

    })

);

// ==========================================
// TESTE 2
// SESSÕES, TRANSFERÊNCIAS E ATENDIMENTO
// ==========================================

test(

    'PostgreSQL catalog: sessions, transfer, service and branch restrictions',

    () => withDb(async db => {

        const a = await restaurant(db);

        const branch = (

            await list(

                db,

                a.id,

                'branches'

            )

        )[0];

        const other = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    name: 'Outra filial'

                }

            ),

            'branches'

        );

        const table = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    name: 'Mesa 1',

                    branch: branch.id

                }

            ),

            'tables'

        );

        const dest = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    name: 'Mesa 2',

                    branch: branch.id

                }

            ),

            'tables'

        );

        const foreign = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    name: 'Mesa 3',

                    branch: other.id

                }

            ),

            'tables'

        );

        const w = await staff(

            db,

            a.owner

        );

        await run(

            db,

            `INSERT INTO ${schema}.user_branches(

                user_id,

                branch_id

             )

             VALUES($1,$2)`,

            w.id,

            branch.id

        );

        // Impedir operações noutra filial.

        await assert.rejects(

            () => cat.openTable(

                ctx(

                    db,

                    w,

                    {},

                    foreign.id

                )

            ),

            rejected(404)

        );

        const session = await cat.openTable(

            ctx(

                db,

                w,

                {},

                table.id

            )

        );

        // Abrir novamente a mesma mesa
        // deve preservar a sessão.

        assert.equal(

            (

                await cat.openTable(

                    ctx(

                        db,

                        w,

                        {},

                        table.id

                    )

                )

            ).id,

            session.id

        );

        // Cliente solicita a conta.

        const call = await cat.publicService(

            ctx(

                db,

                null,

                {

                    table: table.id,

                    type: 'bill'

                },

                '',

                a.slug

            )

        );

        // Impedir chamadas duplicadas.

        await assert.rejects(

            () => cat.publicService(

                ctx(

                    db,

                    null,

                    {

                        table: table.id,

                        type: 'bill'

                    },

                    '',

                    a.slug

                )

            ),

            rejected(409)

        );

        // Simular um pedido ainda não pago.

        const order = await put(

            db,

            a.id,

            'orders',

            {

                table: table.name,

                tableId: table.id,

                sessionId: session.id,

                branch: branch.id,

                status: 'new',

                paymentStatus: 'unpaid',

                total: 45000,

                items: []

            }

        );

        // Não fechar mesas com pedidos pendentes.

        await assert.rejects(

            () => cat.closeTable(

                ctx(

                    db,

                    w,

                    {},

                    table.id

                )

            ),

            rejected(409)

        );

        await assert.rejects(

            () => cat.deleteCatalog(

                ctx(

                    db,

                    a.owner,

                    {},

                    table.id

                ),

                'tables'

            ),

            rejected(409)

        );

        // Transferir a sessão para outra mesa.

        await cat.transferTable(

            ctx(

                db,

                a.owner,

                {

                    table: dest.id

                },

                table.id

            )

        );

        const board = await cat.tableBoard(

            ctx(db, w)

        );

        // O empregado só vê as mesas
        // da sua própria filial.

        assert.equal(

            board.length,

            2

        );

        assert.equal(

            board.find(

                x => x.id === dest.id

            ).due,

            45000

        );

        // A chamada acompanha a transferência.

        assert.equal(

            (

                await rec(

                    db,

                    a.id,

                    'service',

                    call.id

                )

            ).tableId,

            dest.id

        );

        await cat.finishService(

            ctx(

                db,

                w,

                {},

                call.id

            )

        );

        // Simular pedido servido e pago.

        await put(

            db,

            a.id,

            'orders',

            {

                ...order,

                table: dest.name,

                tableId: dest.id,

                status: 'served',

                paymentStatus: 'paid'

            },

            order.id

        );

        await cat.closeTable(

            ctx(

                db,

                w,

                {},

                dest.id

            )

        );

        assert.equal(

            (

                await rec(

                    db,

                    a.id,

                    'tableSessions',

                    session.id

                )

            ).status,

            'closed'

        );

    })

);

// ==========================================
// TESTE 3
// RESERVAS, PLANOS E SUBSCRIÇÕES
// ==========================================

test(

    'PostgreSQL catalog: reservation validation, plan and subscription restrictions',

    () => withDb(async db => {

        const a = await restaurant(

            db,

            'professional'

        );

        const b = await restaurant(

            db,

            'starter'

        );

        const body = {

            name: 'Cliente teste',

            phone: '841234567',

            date: new Date(

                Date.now() + 86400000

            ).toISOString(),

            guests: 2

        };

        // O plano Essencial não permite reservas.

        await assert.rejects(

            () => cat.publicReservation(

                ctx(

                    db,

                    null,

                    body,

                    '',

                    b.slug

                )

            ),

            rejected(403)

        );

        // Impedir reservas no passado.

        await assert.rejects(

            () => cat.publicReservation(

                ctx(

                    db,

                    null,

                    {

                        ...body,

                        date: '2000-01-01'

                    },

                    '',

                    a.slug

                )

            ),

            rejected(400)

        );

        const r = await cat.publicReservation(

            ctx(

                db,

                null,

                body,

                '',

                a.slug

            )

        );

        assert.equal(

            r.status,

            'pending'

        );

        // Confirmar a reserva.

        const confirmed = await cat.saveCatalog(

            ctx(

                db,

                a.owner,

                {

                    status: 'confirmed'

                },

                r.id

            ),

            'reservations',

            true

        );

        assert.equal(

            confirmed.status,

            'confirmed'

        );

        // Suspender o restaurante.

        await run(

            db,

            `UPDATE ${schema}.tenants

             SET status='suspended'

             WHERE id=$1`,

            a.id

        );

        // Impedir acesso público após suspensão.

        await assert.rejects(

            () => cat.publicMenu(

                ctx(

                    db,

                    null,

                    {},

                    '',

                    a.slug

                )

            ),

            rejected(404)

        );

    })

);
