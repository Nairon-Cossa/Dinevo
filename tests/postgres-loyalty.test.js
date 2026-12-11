
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { openDB } from '../src/db.js';

import {
    createPool, transaction,
    get, run, list, rec, put, schema
} from '../src/postgres/database.js';

import * as admin
    from '../src/postgres/administration.js';

import * as loyalty
    from '../src/postgres/loyalty.js';

import * as reporting
    from '../src/postgres/reporting.js';

import * as finance
    from '../src/postgres/finance.js';

// ==========================================
// DINEVO — TESTES DE FIDELIZAÇÃO
// ==========================================

const live =
    process.env.DINEVO_TEST_POSTGRES === '1';

const password = 'temporary-password-123';

const rejected = status =>
    e => e.status === status;

const DAY = 86400000;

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
                { rollbackOnly: true }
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
                /^\s*SELECT\b|\bRETURNING\b/i.test(sql)
            ) {
                const rows = stmt.all(...args)
                    .map(r => ({
                        ...r,
                        ...(
                            typeof r.data === 'string'
                                ? { data: JSON.parse(r.data) }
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
                rowCount: stmt.run(...args).changes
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
// CONTEXTO TEMPORÁRIO
// ==========================================

function ctx(
    db,
    user,
    body = {},
    id = '',
    slug = '',
    cookie = '',
    query = ''
) {
    const headers = {};

    return {
        db,
        user,
        body,
        params: { id, slug },

        url: new URL(
            'http://localhost/' + query
        ),

        req: {
            headers: { cookie }
        },

        res: {
            setHeader(name, value) {
                headers[name] = value;
            }
        },

        headers
    };
}

async function fixture(db, plan = 'enterprise') {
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
        `SELECT id, tenant_id, email, name, role
         FROM ${schema}.users
         WHERE tenant_id=$1
         AND role='owner'`,
        id
    );

    return {
        id,
        slug,
        owner
    };
}

async function register(db, restaurant) {
    const body = {
        name: 'Cliente teste',

        email:
            randomUUID() + '@example.invalid',

        phone: '841234567',
        password,
        terms: true
    };

    const c = ctx(
        db,
        null,
        body,
        '',
        restaurant.slug
    );

    await loyalty.registerCustomer(c);

    const cookie = c.headers['Set-Cookie']
        .split(';')[0];

    const member = await get(
        db,
        `SELECT id
         FROM ${schema}.members
         WHERE tenant_id=$1 AND email=$2`,
        restaurant.id,
        body.email
    );

    return {
        id: member.id,
        body,
        cookie
    };
}

const guest = (
    db,
    restaurant,
    customer,
    body = {}
) => ctx(
    db,
    null,
    body,
    '',
    restaurant.slug,
    customer.cookie
);

// ==========================================
// TESTE 1 — CONTAS E RECOMPENSAS
// ==========================================

test(
    'PostgreSQL loyalty: customer accounts, isolation and single-use rewards',

    () => withDb(async db => {
        const a = await fixture(db);
        const b = await fixture(db);

        const u = await register(db, a);

        const account = await loyalty.customerAccount(
            guest(db, a, u)
        );

        assert.equal(account.points, 0);

        // A sessão pertence a um restaurante.

        await assert.rejects(
            () => loyalty.customerAccount(
                guest(db, b, u)
            ),
            rejected(401)
        );

        const customer = await rec(
            db, a.id, 'customers', u.id
        );

        await put(
            db,
            a.id,
            'customers',
            {
                ...customer,
                points: 500,
                consent: true
            },
            u.id
        );

        const reward = await loyalty.saveReward(
            ctx(
                db,
                a.owner,
                {
                    name: 'Sobremesa',
                    points: 100,
                    description: 'Oferta',
                    active: true
                }
            )
        );

        const claim = await loyalty.claimReward(
            guest(
                db,
                a,
                u,
                { reward: reward.id }
            )
        );

        assert.equal(claim.expiresIn, 10);

        const body = {
            reward: reward.id,
            code: claim.code
        };

        await loyalty.redeemReward(
            ctx(db, a.owner, body, u.id)
        );

        // O mesmo código não funciona novamente.

        await assert.rejects(
            () => loyalty.redeemReward(
                ctx(db, a.owner, body, u.id)
            ),
            rejected(403)
        );

        assert.equal(
            (
                await loyalty.customerAccount(
                    guest(db, a, u)
                )
            ).points,
            400
        );

        await loyalty.customerOptout(
            guest(db, a, u)
        );

        assert.equal(
            (
                await loyalty.customerAccount(
                    guest(db, a, u)
                )
            ).consent,
            false
        );

        await loyalty.logoutCustomer(
            guest(db, a, u)
        );

        await assert.rejects(
            () => loyalty.customerAccount(
                guest(db, a, u)
            ),
            rejected(401)
        );

        const login = ctx(
            db,
            null,
            u.body,
            '',
            a.slug
        );

        await loyalty.loginCustomer(login);

        assert.ok(
            login.headers['Set-Cookie']
                .includes('HttpOnly')
        );
    })
);

// ==========================================
// TESTE 2 — CONVITES, OFERTAS E AVALIAÇÕES
// ==========================================

test(
    'PostgreSQL loyalty: referral, first visit benefits and verified feedback',

    () => withDb(async db => {
        const a = await fixture(db);

        const referrer = await register(db, a);
        const customer = await register(db, a);

        const original = await rec(
            db, a.id, 'customers', referrer.id
        );

        await put(
            db,
            a.id,
            'customers',
            {
                ...original,
                visits: 1,
                lastVisit: Date.now() - DAY
            },
            referrer.id
        );

        await loyalty.savePolicy(
            ctx(
                db,
                a.owner,
                {
                    welcome: 10,
                    returnOffer: 5,
                    referral: 15,
                    silver: 5,
                    gold: 10,
                    validDays: 30
                }
            )
        );

        await loyalty.referral(
            guest(
                db,
                a,
                customer,
                { code: referrer.id }
            )
        );

        // Impedir convites duplicados.

        await assert.rejects(
            () => loyalty.referral(
                guest(
                    db,
                    a,
                    customer,
                    { code: referrer.id }
                )
            ),
            rejected(409)
        );

        const o = await put(
            db,
            a.id,
            'orders',
            {
                number: 'TEST-' + randomUUID(),

                total: 10000,

                status: 'new',

                method: 'cash',

                paymentStatus: 'unpaid',

                memberId: customer.id,

                name: customer.body.name,

                phone: '258841234567',

                items: [{
                    id: randomUUID(),
                    name: 'Prato teste',
                    qty: 1,
                    price: 10000
                }]
            }
        );

        // Não permitir avaliar pedidos não pagos.

        const review = {
            number: o.number,
            rating: 5,
            comment: 'Excelente atendimento.'
        };

        await assert.rejects(
            () => loyalty.feedback(
                guest(db, a, customer, review)
            ),
            rejected(404)
        );

        // Confirmar o pagamento através
        // do módulo financeiro já desenvolvido.

        await finance.confirmPayment(
            ctx(
                db,
                a.owner,
                { amount: 10000 },
                o.id
            )
        );

        const received =
            await loyalty.customerBenefits(
                guest(db, a, customer)
            );

        assert.equal(
            received.vouchers[0].percent,
            10
        );

        const invited =
            await loyalty.customerBenefits(
                guest(db, a, referrer)
            );

        assert.equal(
            invited.vouchers[0].percent,
            15
        );

        await loyalty.feedback(
            guest(db, a, customer, review)
        );

        await assert.rejects(
            () => loyalty.feedback(
                guest(db, a, customer, review)
            ),
            rejected(409)
        );

        const [reviewRow] = await list(
            db, a.id, 'feedback'
        );

        await loyalty.replyFeedback(
            ctx(
                db,
                a.owner,
                { response: 'Obrigado pela visita!' },
                reviewRow.id
            )
        );

        const after =
            await loyalty.customerBenefits(
                guest(db, a, customer)
            );

        assert.equal(
            after.feedback[0].response,
            'Obrigado pela visita!'
        );

        const stats = await loyalty.retention(
            ctx(db, a.owner)
        );

        assert.equal(stats.visitors, 2);
        assert.equal(stats.first, 2);
        assert.equal(stats.repeat, 0);
    })
);

// ==========================================
// TESTE 3 — DASHBOARD E COLABORADORES
// ==========================================

test(
    'PostgreSQL reporting: zero-sale days, permissions, schedules and shift integrity',

    () => withDb(async db => {
        const a = await fixture(db);

        await put(
            db,
            a.id,
            'orders',
            {
                number: 'REPORT-TEST',
                total: 15000,
                status: 'served',
                paymentStatus: 'paid',
                method: 'cash',
                paidAt: Date.now(),

                items: [{
                    id: randomUUID(),
                    name: 'Matapa',
                    qty: 2,
                    price: 7500
                }]
            }
        );

        const from = finance.day(
            Date.now() - 2 * DAY
        );

        const to = finance.day(Date.now());

        const result = await reporting.insights(
            ctx(
                db,
                a.owner,
                {},
                '',
                '',
                '',
                `?from=${from}&to=${to}`
            )
        );

        assert.equal(
            result.periodRevenue,
            15000
        );

        assert.equal(result.daily.length, 3);

        assert.equal(
            result.daily.filter(
                x => x[1] === 0
            ).length,
            2
        );

        assert.equal(
            result.top[0][0],
            'Matapa'
        );

        const starter = await fixture(
            db, 'starter'
        );

        await assert.rejects(
            () => reporting.intelligence(
                ctx(db, starter.owner)
            ),
            rejected(403)
        );

        await assert.rejects(
            () => loyalty.retention(
                ctx(db, starter.owner)
            ),
            rejected(403)
        );

        const schedule = {
            actor: a.owner.id,

            start: new Date(
                Date.now() + DAY
            ).toISOString(),

            end: new Date(
                Date.now() + DAY + 8 * 3600000
            ).toISOString()
        };

        await reporting.createSchedule(
            ctx(db, a.owner, schedule)
        );

        // Não permitir horários sobrepostos.

        await assert.rejects(
            () => reporting.createSchedule(
                ctx(db, a.owner, schedule)
            ),
            rejected(409)
        );

        const shift = await reporting.openShift(
            ctx(db, a.owner)
        );

        // Não permitir dois turnos abertos.

        await assert.rejects(
            () => reporting.openShift(
                ctx(db, a.owner)
            ),
            rejected(409)
        );

        const closed = await reporting.closeShift(
            ctx(
                db,
                a.owner,
                {},
                shift.id
            )
        );

        assert.equal(
            closed.status,
            'closed'
        );

        // Não inventar previsões sem histórico.

        const prediction =
            await reporting.intelligence(
                ctx(db, a.owner)
            );

        assert.equal(
            prediction.sufficient,
            false
        );

        assert.deepEqual(
            prediction.forecast,
            []
        );
    })
);
