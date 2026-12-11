
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    randomUUID,
    createHmac
} from 'node:crypto';

import { openDB } from '../src/db.js';

import {
    createPool, transaction,
    get, run, list, rec, put, schema
} from '../src/postgres/database.js';

import * as gateway
    from '../src/postgres/gateway.js';

import * as finance
    from '../src/postgres/finance.js';

import {
    hashPassword
} from '../src/security.js';

// ==========================================
// DINEVO — TESTES RATIXPAY
// ==========================================

const live =
    process.env.DINEVO_TEST_POSTGRES === '1';

const DAY = 86400000;

const config = {
    token: 'fake-provider-token',
    merchant: 'fake-merchant',
    product: 'fake-product',
    webhookSecret: 'fake-webhook-secret'
};

const rejected = status =>
    error => error.status === status;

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
// VARIÁVEIS TEMPORÁRIAS
// ==========================================

async function withEnv(values, work) {
    const old = {};

    for (
        const [k, v]
        of Object.entries(values)
    ) {
        old[k] = process.env[k];

        if (v === undefined) {
            delete process.env[k];
        } else {
            process.env[k] = v;
        }
    }

    try {
        return await work();

    } finally {
        for (
            const [k, v]
            of Object.entries(old)
        ) {
            if (v === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = v;
            }
        }
    }
}

// ==========================================
// DADOS TEMPORÁRIOS
// ==========================================

async function fixture(
    db,
    plan = 'professional',
    trial = false
) {
    const id = randomUUID();

    const slug =
        'probe-' + randomUUID();

    await run(
        db,

        `INSERT INTO ${schema}.tenants(
            id,slug,name,plan,status,
            paid_until,created,settings
         )
         VALUES(
            $1,$2,$3,$4,'active',$5,$6,$7::jsonb
         )`,

        id,
        slug,
        'Restaurante teste',
        plan,
        Date.now() + 10 * DAY,
        Date.now(),

        JSON.stringify({
            trial,
            pointsRate: 1
        })
    );

    const owner = {
        id: randomUUID(),
        tenant_id: id,
        role: 'owner',
        name: 'Proprietário teste',
        email: slug + '@example.invalid'
    };

    await run(
        db,

        `INSERT INTO ${schema}.users(
            id,tenant_id,email,name,
            role,password,active,created
         )
         VALUES($1,$2,$3,$4,$5,$6,1,$7)`,

        owner.id,
        id,
        owner.email,
        owner.name,
        owner.role,
        hashPassword('temporary-test-password'),
        Date.now()
    );

    return {
        id,
        slug,
        owner
    };
}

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

        params: { id },

        url: new URL('http://localhost/'),

        req: {
            headers: {}
        }
    };
}

async function order(db, restaurant, total = 12345) {
    return put(
        db,
        restaurant.id,
        'orders',
        {
            number: 'TEST-' + randomUUID(),
            total,

            status: 'new',

            paymentStatus: 'unpaid',

            method: 'cash',

            phone: '',
            memberId: '',
            items: []
        }
    );
}

function providerResponse(
    amount,
    paymentId = 'payment-' + randomUUID()
) {
    return {
        payment_id: paymentId,
        status: 'created',
        amount: amount / 100,
        currency: 'MZN',

        checkout_url:
            'https://ratixpay.co.mz/checkout/test'
    };
}

// ==========================================
// TESTE 1 — CONTRATO DO PRESTADOR
// ==========================================

test(
    'PostgreSQL gateway: amount validation, checkout URL and authenticated provider requests',

    async () => {
        const valid = providerResponse(12345);

        assert.equal(
            gateway.cents('123.45'),
            12345
        );

        assert.equal(
            gateway.cents('123.456'),
            null
        );

        assert.equal(
            gateway.validateCheckout(
                valid,
                12345
            ).providerId,

            valid.payment_id
        );

        assert.throws(
            () => gateway.validateCheckout(
                {
                    ...valid,
                    amount: 1
                },
                12345
            )
        );

        assert.throws(
            () => gateway.validateCheckout(
                {
                    ...valid,

                    checkout_url:
                        'https://ratixpay.co.mz.example.com/'
                },
                12345
            )
        );

        assert.throws(
            () => gateway.validateCheckout(
                {
                    ...valid,
                    currency: 'USD'
                },
                12345
            )
        );

        const result = await gateway.ratix(
            config,

            '/checkout/session',

            {
                product_id: config.product,
                amount: 123.45,
                currency: 'MZN'
            },

            async (url, options) => {
                assert.equal(
                    url,
                    'https://ratixpay.co.mz/v2/checkout/session'
                );

                assert.equal(
                    options.headers['X-Merchant-Id'],
                    config.merchant
                );

                assert.equal(
                    options.headers.Authorization,
                    'Bearer ' + config.token
                );

                assert.equal(
                    options.redirect,
                    'error'
                );

                return {
                    ok: true,

                    async json() {
                        return {
                            success: true,
                            data: valid
                        };
                    }
                };
            }
        );

        assert.equal(
            result.payment_id,
            valid.payment_id
        );
    }
);

// ==========================================
// TESTE 2 — PAGAMENTOS E IDEMPOTÊNCIA
// ==========================================

test(
    'PostgreSQL gateway: encrypted merchant configuration, order settlement and duplicate prevention',

    () => withEnv(
        {
            SECRET_KEY:
                process.env.SECRET_KEY ||
                'local-test-only-secret-12345678901234567890'
        },

        () => withDb(async db => {
            const a = await fixture(db);

            await gateway.saveOnlineConfig(
                db, a.id, config
            );

            assert.deepEqual(
                await gateway.readOnlineConfig(
                    db, a.id
                ),
                config
            );

            const secret = await get(
                db,

                `SELECT value
                 FROM ${schema}.secrets
                 WHERE tenant_id=$1
                 AND name='ratixpay'`,

                a.id
            );

            assert.ok(
                !secret.value.includes(config.token)
            );

            const o = await order(db, a);

            const reserved =
                await gateway.reserveCheckout(
                    db,
                    a.id,
                    'order',
                    o.total,
                    { order: o.id },
                    config
                );

            const x = reserved.checkout;

            assert.equal(x.status, 'creating');

            // Não criar segunda cobrança
            // enquanto a primeira estiver em curso.

            await assert.rejects(
                () => gateway.reserveCheckout(
                    db,
                    a.id,
                    'order',
                    o.total,
                    { order: o.id },
                    config
                ),
                rejected(409)
            );

            const response =
                providerResponse(o.total);

            const pending =
                await gateway.saveCreated(
                    db,
                    a.id,
                    x.id,
                    response
                );

            assert.equal(
                pending.status,
                'pending'
            );

            // A cobrança pendente é reutilizada.

            const existing =
                await gateway.reserveCheckout(
                    db,
                    a.id,
                    'order',
                    o.total,
                    { order: o.id },
                    config
                );

            assert.equal(
                existing.existing,
                true
            );

            assert.equal(
                existing.checkout.id,
                x.id
            );

            // Não permitir confirmação manual
            // durante o pagamento electrónico.

            await assert.rejects(
                () => finance.confirmPayment(
                    ctx(
                        db,
                        a.owner,
                        { amount: o.total },
                        o.id
                    )
                ),
                rejected(409)
            );

            const waiting =
                await gateway.applyVerifiedStatus(
                    db,
                    a.id,
                    x.id,
                    response,
                    x.configHash
                );

            assert.equal(
                waiting.status,
                'pending'
            );

            const approved = {
                ...response,
                status: 'approved'
            };

            const paid =
                await gateway.applyVerifiedStatus(
                    db,
                    a.id,
                    x.id,
                    approved,
                    x.configHash
                );

            assert.equal(
                paid.status,
                'paid'
            );

            const paidOrder = await rec(
                db,
                a.id,
                'orders',
                o.id
            );

            assert.equal(
                paidOrder.paymentStatus,
                'paid'
            );

            assert.equal(
                paidOrder.method,
                'online'
            );

            assert.equal(
                paidOrder.paymentParts[0].amount,
                o.total
            );

            // Repetir confirmação não cria
            // uma segunda liquidação.

            const repeated =
                await gateway.applyVerifiedStatus(
                    db,
                    a.id,
                    x.id,
                    approved,
                    x.configHash
                );

            assert.equal(
                repeated.paidAt,
                paid.paidAt
            );

            const audits = await get(
                db,

                `SELECT count(*) AS n
                 FROM ${schema}.audit
                 WHERE tenant_id=$1
                 AND action='payment.provider_confirmed'
                 AND target=$2`,

                a.id,
                o.id
            );

            assert.equal(audits.n, 1);

            // Dados inconsistentes obrigam
            // a reconciliação manual.

            const next = await order(db, a);

            const second =
                await gateway.reserveCheckout(
                    db,
                    a.id,
                    'order',
                    next.total,
                    { order: next.id },
                    config
                );

            const other =
                providerResponse(next.total);

            await gateway.saveCreated(
                db,
                a.id,
                second.checkout.id,
                other
            );

            const review =
                await gateway.applyVerifiedStatus(
                    db,
                    a.id,
                    second.checkout.id,

                    {
                        ...other,
                        status: 'approved',
                        amount: 1
                    },

                    second.checkout.configHash
                );

            assert.equal(
                review.status,
                'review'
            );

            assert.equal(
                (
                    await rec(
                        db,
                        a.id,
                        'orders',
                        next.id
                    )
                ).paymentStatus,
                'unpaid'
            );
        })
    )
);

// ==========================================
// TESTE 3 — SUBSCRIÇÕES
// ==========================================

test(
    'PostgreSQL gateway: subscription renewal, setup charge and single invoice',

    () => withEnv(
        {
            RATIX_TOKEN: config.token,

            RATIX_MERCHANT: config.merchant,

            RATIX_PRODUCT: config.product
        },

        () => withDb(async db => {
            const a = await fixture(
                db,
                'starter',
                true
            );

            const original = await get(
                db,

                `SELECT paid_until
                 FROM ${schema}.tenants
                 WHERE id=$1`,

                a.id
            );

            // Premium:
            // 9.500 MT + instalação de 25.000 MT.

            const amount = 3450000;

            const reserved =
                await gateway.reserveCheckout(
                    db,
                    a.id,
                    'subscription',
                    amount,

                    {
                        plan: 'premium',
                        days: 30,
                        setup: 2500000
                    },

                    gateway.agencyConfig()
                );

            const x = reserved.checkout;

            const data =
                providerResponse(amount);

            await gateway.saveCreated(
                db,
                a.id,
                x.id,
                data
            );

            const approved = {
                ...data,
                status: 'approved'
            };

            await gateway.applyVerifiedStatus(
                db,
                a.id,
                x.id,
                approved,
                x.configHash
            );

            const renewed = await get(
                db,

                `SELECT plan,paid_until,settings
                 FROM ${schema}.tenants
                 WHERE id=$1`,

                a.id
            );

            assert.equal(
                renewed.plan,
                'premium'
            );

            assert.equal(
                renewed.paid_until,
                original.paid_until + 30 * DAY
            );

            const s =
                typeof renewed.settings === 'string'
                    ? JSON.parse(renewed.settings)
                    : renewed.settings;

            assert.equal(s.trial, false);

            // Confirmar novamente não acrescenta
            // outros 30 dias à subscrição.

            await gateway.applyVerifiedStatus(
                db,
                a.id,
                x.id,
                approved,
                x.configHash
            );

            const after = await get(
                db,

                `SELECT paid_until
                 FROM ${schema}.tenants
                 WHERE id=$1`,

                a.id
            );

            assert.equal(
                after.paid_until,
                renewed.paid_until
            );

            const invoices = await list(
                db,
                a.id,
                'invoices'
            );

            assert.equal(
                invoices.length,
                1
            );

            assert.equal(
                invoices[0].amount,
                amount
            );
        })
    )
);

// ==========================================
// TESTE 4 — WEBHOOKS E SEGURANÇA
// ==========================================

test(
    'PostgreSQL gateway: signed webhooks, altered payloads and disabled production payments',

    () => withEnv(
        {
            RATIX_LIVE_ENABLED: 'false'
        },

        async () => {
            const body = {
                event: 'venda.aprovada',
                payment_id: 'test-payment',
                status: 'approved',
                amount: 123.45,
                currency: 'MZN'
            };

            const signature = createHmac(
                'sha256',
                config.webhookSecret
            ).update(
                JSON.stringify(body)
            ).digest('hex');

            assert.equal(
                gateway.verifyWebhook(
                    body,
                    signature,
                    config.webhookSecret
                ),
                true
            );

            assert.equal(
                gateway.verifyWebhook(
                    {
                        ...body,
                        amount: 1
                    },
                    signature,
                    config.webhookSecret
                ),
                false
            );

            assert.equal(
                gateway.verifyWebhook(
                    body,
                    signature,
                    'wrong-secret'
                ),
                false
            );

            assert.equal(
                gateway.verifyWebhook(
                    body,
                    undefined,
                    config.webhookSecret
                ),
                false
            );

            assert.equal(
                gateway.enabled(),
                false
            );

            await assert.rejects(
                () => gateway.reconcile(
                    null,
                    'test-tenant',
                    'test-checkout'
                ),
                rejected(503)
            );
        }
    )
);
