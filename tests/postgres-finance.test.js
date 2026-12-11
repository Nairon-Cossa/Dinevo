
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

import * as f
    from '../src/postgres/finance.js';

// ==========================================
// DINEVO — TESTES FINANCEIROS POSTGRESQL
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

    // Simulador SQLite local.
    // Não substitui a integração PostgreSQL.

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
    id = ''
) {

    return {
        db,
        user,
        body,

        params: {
            id
        },

        url: new URL(
            'http://localhost/'
        ),

        req: {
            headers: {}
        }
    };
}

// ==========================================
// RESTAURANTE TEMPORÁRIO
// ==========================================

async function fixture(
    db,
    plan = 'enterprise'
) {

    const slug =
        'probe-' + randomUUID();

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

                email:
                    slug + '@example.invalid',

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

    await run(
        db,

        `UPDATE ${schema}.tenants

         SET settings=$1::jsonb

         WHERE id=$2`,

        JSON.stringify({
            mpesa: '258841234567',
            emola: '258861234567',
            cardAtCounter: true,
            pointsRate: 1
        }),

        id
    );

    return {
        id,
        owner
    };
}

// ==========================================
// PEDIDOS TEMPORÁRIOS
// ==========================================

async function order(
    db,
    restaurant,
    extra = {}
) {

    return put(
        db,
        restaurant.id,
        'orders',
        {
            number: randomUUID()
                .slice(0, 8)
                .toUpperCase(),

            total: 10000,

            status: 'new',

            paymentStatus: 'unpaid',

            method: 'cash',

            paymentReference: '',

            phone: '',

            memberId: '',

            items: [{
                id: randomUUID(),
                name: 'Produto teste',
                price: 10000,
                qty: 1,

                recipe: [{
                    id: randomUUID(),
                    qty: 1,
                    cost: 2000
                }]
            }],

            ...extra
        }
    );
}

// ==========================================
// TESTE 1
// PAGAMENTOS, PONTOS, CAIXA E REEMBOLSOS
// ==========================================

test(

    'PostgreSQL finance: split payment, loyalty, cash reconciliation and partial refunds',

    () => withDb(async db => {

        const a = await fixture(db);

        const customer = await put(
            db,
            a.id,
            'customers',
            {
                name: 'Cliente teste',

                phone: '258841234567',

                member: true,

                points: 0,

                visits: 0,

                spent: 0,

                consent: false
            }
        );

        await put(
            db,
            a.id,
            'benefitPolicy',
            {
                welcome: 10,
                returnOffer: 5,
                referral: 5,
                silver: 5,
                gold: 10,
                validDays: 30
            }
        );

        const o = await order(
            db,
            a,
            {
                memberId: customer.id,

                name: customer.name,

                phone: customer.phone
            }
        );

        // Abrir caixa com 50 MT.

        await f.openCash(
            ctx(
                db,
                a.owner,
                {
                    opening: 5000
                }
            )
        );

        // Impedir duas caixas abertas
        // pelo mesmo operador.

        await rejectOperation(
            db,

            () => f.openCash(
                ctx(
                    db,
                    a.owner,
                    {
                        opening: 0
                    }
                )
            ),

            409
        );

        // Rejeitar montante incorrecto.

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    a.owner,
                    {
                        amount: 1
                    },
                    o.id
                )
            ),

            400
        );

        // Pagar 60 MT em numerário
        // e 40 MT através de M-Pesa.

        const reference =
            'MPESA-' + randomUUID();

        const body = {
            parts: [
                {
                    method: 'cash',
                    amount: 6000
                },
                {
                    method: 'mpesa',
                    amount: 4000,
                    reference
                }
            ]
        };

        await f.confirmPayment(
            ctx(
                db,
                a.owner,
                body,
                o.id
            )
        );

        const paid = await rec(
            db,
            a.id,
            'orders',
            o.id
        );

        assert.equal(
            paid.paymentStatus,
            'paid'
        );

        assert.equal(
            paid.method,
            'mixed'
        );

        // A caixa inclui apenas numerário.

        assert.equal(
            (
                await f.cashRegisters(
                    ctx(db, a.owner)
                )
            )[0].expected,
            11000
        );

        // Confirmar a fidelização.

        const u = await rec(
            db,
            a.id,
            'customers',
            customer.id
        );

        assert.equal(u.points, 100);
        assert.equal(u.visits, 1);
        assert.equal(u.spent, 10000);

        const vouchers = await list(
            db,
            a.id,
            'vouchers'
        );

        assert.equal(
            vouchers.length,
            1
        );

        assert.equal(
            vouchers[0].source,
            'welcome'
        );

        // Impedir confirmação duplicada.

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    a.owner,
                    body,
                    o.id
                )
            ),

            409
        );

        // Impedir reutilização da referência
        // M-Pesa noutro pedido.

        const o2 = await order(
            db,
            a
        );

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    a.owner,
                    body,
                    o2.id
                )
            ),

            409
        );

        // Não permitir devolver 70 MT
        // por um método que recebeu 60 MT.

        await rejectOperation(
            db,

            () => f.refund(
                ctx(
                    db,
                    a.owner,
                    {
                        amount: 7000,

                        method: 'cash',

                        confirmed: true,

                        reference: 'INVALID',

                        reason: 'Reembolso teste'
                    },
                    o.id
                )
            ),

            409
        );

        const refundBody = {

            amount: 3000,

            method: 'cash',

            confirmed: true,

            reference:
                'REFUND-' + randomUUID(),

            reason: 'Reembolso parcial'
        };

        await f.refund(
            ctx(
                db,
                a.owner,
                refundBody,
                o.id
            )
        );

        // Impedir referência duplicada.

        await rejectOperation(
            db,

            () => f.refund(
                ctx(
                    db,
                    a.owner,
                    refundBody,
                    o.id
                )
            ),

            409
        );

        const adjusted = await rec(
            db,
            a.id,
            'customers',
            customer.id
        );

        assert.equal(
            adjusted.points,
            70
        );

        assert.equal(
            adjusted.spent,
            7000
        );

        // Caixa: 50 + 60 - 30 = 80 MT.

        assert.equal(
            (
                await f.cashRegisters(
                    ctx(db, a.owner)
                )
            )[0].expected,
            8000
        );

        // Registar saída de 10 MT.

        await f.cashMovement(
            ctx(
                db,
                a.owner,
                {
                    amount: 1000,

                    kind: 'out',

                    reason: 'Troco entregue'
                }
            )
        );

        // A diferença de caixa
        // exige uma justificação.

        await rejectOperation(
            db,

            () => f.closeCash(
                ctx(
                    db,
                    a.owner,
                    {
                        counted: 6500
                    }
                )
            ),

            400
        );

        const closed = await f.closeCash(
            ctx(
                db,
                a.owner,
                {
                    counted: 6500,

                    reason: 'Diferença verificada'
                }
            )
        );

        assert.equal(
            closed.expected,
            7000
        );

        assert.equal(
            closed.difference,
            -500
        );

        // Confirmar totais financeiros.

        const report = await f.finance(
            ctx(db, a.owner)
        );

        assert.equal(
            report.revenue,
            10000
        );

        assert.equal(
            report.cost,
            2000
        );

        assert.equal(
            report.refunds,
            3000
        );

        assert.equal(
            report.balance,
            5000
        );
    })
);

// ==========================================
// TESTE 2
// VALES-PRESENTE, ISOLAMENTO E ROLLBACK
// ==========================================

test(

    'PostgreSQL finance: giftcard credit, atomic redemption and tenant isolation',

    () => withDb(async db => {

        const a = await fixture(db);

        const b = await fixture(db);

        const starter = await fixture(
            db,
            'starter'
        );

        // O plano Essencial não permite
        // acesso ao módulo financeiro.

        await rejectOperation(
            db,

            () => f.finance(
                ctx(db, starter.owner)
            ),

            403
        );

        const card = await f.issueGiftcard(
            ctx(
                db,
                a.owner,
                {
                    amount: 15000,

                    method: 'cash',

                    confirmed: true,

                    reference:
                        'GIFT-' + randomUUID()
                }
            )
        );

        const stored = await rec(
            db,
            a.id,
            'giftcards',
            card.id
        );

        assert.equal(
            stored.balance,
            15000
        );

        // O código original não é guardado.

        assert.notEqual(
            stored.hash,
            card.code
        );

        const visible = await f.giftcards(
            ctx(db, a.owner)
        );

        assert.ok(
            !Object.hasOwn(
                visible[0],
                'hash'
            )
        );

        // Emitir um vale não representa
        // ainda receita de refeições.

        assert.equal(
            (
                await f.finance(
                    ctx(db, a.owner)
                )
            ).revenue,
            0
        );

        const o = await order(
            db,
            a
        );

        // Impedir pagamento de um pedido
        // pertencente a outro restaurante.

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    b.owner,
                    {
                        amount: 10000
                    },
                    o.id
                )
            ),

            404
        );

        const foreign = await order(
            db,
            b
        );

        // O vale não pode ser utilizado
        // noutro restaurante.

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    b.owner,
                    {
                        parts: [{
                            method: 'giftcard',
                            amount: 10000,
                            reference: card.code
                        }]
                    },
                    foreign.id
                )
            ),

            409
        );

        // O vale é debitado inicialmente,
        // mas a segunda parte do pagamento
        // é inválida.
        //
        // O rollback deve repor o crédito.

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    a.owner,
                    {
                        parts: [
                            {
                                method: 'giftcard',

                                amount: 5000,

                                reference: card.code
                            },
                            {
                                method: 'mpesa',

                                amount: 5000,

                                reference: ''
                            }
                        ]
                    },
                    o.id
                )
            ),

            400
        );

        assert.equal(
            (
                await rec(
                    db,
                    a.id,
                    'giftcards',
                    card.id
                )
            ).balance,
            15000
        );

        // Pagamento válido com vale.

        await f.confirmPayment(
            ctx(
                db,
                a.owner,
                {
                    parts: [{
                        method: 'giftcard',
                        amount: 10000,
                        reference: card.code
                    }]
                },
                o.id
            )
        );

        const remaining = await rec(
            db,
            a.id,
            'giftcards',
            card.id
        );

        assert.equal(
            remaining.balance,
            5000
        );

        const paid = await rec(
            db,
            a.id,
            'orders',
            o.id
        );

        assert.equal(
            paid.paymentParts[0].reference,
            ''
        );

        // Impedir gastar mais do que
        // o crédito restante.

        const next = await order(
            db,
            a
        );

        await rejectOperation(
            db,

            () => f.confirmPayment(
                ctx(
                    db,
                    a.owner,
                    {
                        parts: [{
                            method: 'giftcard',

                            amount: 10000,

                            reference: card.code
                        }]
                    },
                    next.id
                )
            ),

            409
        );

        assert.equal(
            (
                await rec(
                    db,
                    a.id,
                    'giftcards',
                    card.id
                )
            ).balance,
            5000
        );

        // Apenas a refeição paga
        // entra nas vendas.

        assert.equal(
            (
                await f.finance(
                    ctx(db, a.owner)
                )
            ).revenue,
            10000
        );
    })
);

// ==========================================
// TESTE 3
// FORNECEDORES, DESPESAS E CONTABILIDADE
// ==========================================

test(

    'PostgreSQL finance: procurement, weighted stock cost, expenses and accounting integrity',

    () => withDb(async db => {

        const a = await fixture(db);

        const stock = await put(
            db,
            a.id,
            'stock',
            {
                name: 'Farinha',

                unit: 'kg',

                quantity: 10,

                minimum: 2,

                cost: 100
            }
        );

        const supplier = await f.createSupplier(
            ctx(
                db,
                a.owner,
                {
                    name: 'Fornecedor teste',

                    phone: '841234567'
                }
            )
        );

        const purchase = await f.createPurchase(
            ctx(
                db,
                a.owner,
                {
                    supplier: supplier.id,

                    items: [{
                        stock: stock.id,

                        qty: 10,

                        cost: 200
                    }]
                }
            )
        );

        assert.equal(
            purchase.total,
            2000
        );

        await f.receivePurchase(
            ctx(
                db,
                a.owner,
                {},
                purchase.id
            )
        );

        const updated = await rec(
            db,
            a.id,
            'stock',
            stock.id
        );

        assert.equal(
            updated.quantity,
            20
        );

        assert.equal(
            updated.cost,
            150
        );

        // A mesma encomenda não pode
        // aumentar o stock duas vezes.

        await rejectOperation(
            db,

            () => f.receivePurchase(
                ctx(
                    db,
                    a.owner,
                    {},
                    purchase.id
                )
            ),

            409
        );

        assert.equal(
            (
                await list(
                    db,
                    a.id,
                    'movements'
                )
            ).length,
            1
        );

        // Registar uma venda.

        const o = await order(
            db,
            a
        );

        await f.confirmPayment(
            ctx(
                db,
                a.owner,
                {
                    amount: 10000
                },
                o.id
            )
        );

        // Registar despesa operacional.

        await f.createExpense(
            ctx(
                db,
                a.owner,
                {
                    description: 'Electricidade',

                    category: 'Operações',

                    date: f.day(Date.now()),

                    amount: 1500
                }
            )
        );

        // Associar documento fiscal externo.

        await f.linkDocument(
            ctx(
                db,
                a.owner,
                {
                    reference: 'EXT/TESTE/001'
                },
                o.id
            )
        );

        await rejectOperation(
            db,

            () => f.linkDocument(
                ctx(
                    db,
                    a.owner,
                    {
                        reference: 'EXT/TESTE/002'
                    },
                    o.id
                )
            ),

            409
        );

        // Registar reembolso de 20 MT.

        await f.refund(
            ctx(
                db,
                a.owner,
                {
                    amount: 2000,

                    method: 'cash',

                    confirmed: true,

                    reason: 'Reembolso teste',

                    reference:
                        'REF-' + randomUUID()
                },
                o.id
            )
        );

        const accounting = await f.accounting(
            ctx(db, a.owner)
        );

        assert.equal(
            accounting.rows.length,
            3
        );

        assert.equal(
            accounting.rows.find(
                x => x.kind === 'Venda'
            ).document,

            'EXT/TESTE/001'
        );

        assert.equal(
            accounting.rows.find(
                x => x.kind === 'Reembolso'
            ).amount,

            -2000
        );

        assert.equal(
            accounting.rows.find(
                x => x.kind === 'Despesa'
            ).amount,

            -1500
        );

        const report = await f.finance(
            ctx(db, a.owner)
        );

        assert.equal(
            report.revenue,
            10000
        );

        assert.equal(
            report.cost,
            2000
        );

        assert.equal(
            report.expense,
            1500
        );

        assert.equal(
            report.refunds,
            2000
        );

        assert.equal(
            report.balance,
            4500
        );

        // Rejeitar datas inexistentes.

        await rejectOperation(
            db,

            () => f.createExpense(
                ctx(
                    db,
                    a.owner,
                    {
                        description: 'Teste',

                        category: 'Teste',

                        date: '2026-02-30',

                        amount: 100
                    }
                )
            ),

            400
        );
    })
);
