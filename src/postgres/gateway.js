
import {
    createCipheriv,
    createDecipheriv,
    createHash,
    createHmac,
    randomBytes,
    timingSafeEqual
} from 'node:crypto';

import {
    get, all, run, list, rec,
    put, audit, schema, transaction
} from './database.js';

import {
    auth,
    publicTenant
} from './security.js';

import { settlePayment } from './finance.js';

import { plans, active } from '../plans.js';

import {
    str, integer, choice, digest, fail
} from '../security.js';

// ==========================================
// DINEVO — RATIXPAY POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const now = () => Date.now();
const DAY = 86400000;

const blocking = [
    'creating',
    'pending',
    'uncertain',
    'review'
];

const settings = t =>
    typeof t.settings === 'string'
        ? JSON.parse(t.settings)
        : t.settings;

// ==========================================
// CONFIGURAÇÃO DO AMBIENTE
// ==========================================

export function enabled() {
    return process.env.RATIX_LIVE_ENABLED === 'true';
}

function publicBase() {
    try {
        const url = new URL(process.env.PUBLIC_URL);

        if (
            url.protocol === 'https:' &&
            !url.username &&
            !url.password
        ) {
            return url.origin;
        }
    } catch {}

    return '';
}

function requireLive() {
    if (!enabled() || !publicBase()) {
        fail(
            503,
            'Pagamento electrónico ainda não disponível.'
        );
    }

    return publicBase();
}

// ==========================================
// CREDENCIAIS CIFRADAS
// ==========================================

// Formato compatível com o gateway SQLite.

function encryptionKey() {
    const value = process.env.SECRET_KEY;

    if (!value || value.length < 32) {
        fail(503, 'Chave de segurança não configurada.');
    }

    return createHash('sha256')
        .update(value)
        .digest();
}

export async function saveOnlineConfig(db, t, config) {
    const iv = randomBytes(12);

    const cipher = createCipheriv(
        'aes-256-gcm',
        encryptionKey(),
        iv
    );

    const bytes = Buffer.concat([
        cipher.update(JSON.stringify(config), 'utf8'),
        cipher.final()
    ]);

    const value = [
        iv,
        bytes,
        cipher.getAuthTag()
    ].map(
        b => b.toString('base64')
    ).join('.');

    await run(
        db,

        `INSERT INTO ${schema}.secrets(
            tenant_id, name, value
         )
         VALUES($1,'ratixpay',$2)
         ON CONFLICT(tenant_id,name)
         DO UPDATE SET value=EXCLUDED.value`,

        t,
        value
    );
}

export async function readOnlineConfig(db, t) {
    const row = await get(
        db,

        `SELECT value
         FROM ${schema}.secrets
         WHERE tenant_id=$1
         AND name='ratixpay'`,

        t
    );

    if (!row) return null;

    const [iv, bytes, tag] = row.value
        .split('.')
        .map(v => Buffer.from(v, 'base64'));

    const decipher = createDecipheriv(
        'aes-256-gcm',
        encryptionKey(),
        iv
    );

    decipher.setAuthTag(tag);

    return JSON.parse(
        Buffer.concat([
            decipher.update(bytes),
            decipher.final()
        ]).toString('utf8')
    );
}

export async function getOnlineConfig(db, t) {
    return !!await get(
        db,

        `SELECT name
         FROM ${schema}.secrets
         WHERE tenant_id=$1
         AND name='ratixpay'`,

        t
    );
}

export function agencyConfig() {
    const token = process.env.RATIX_TOKEN;
    const merchant = process.env.RATIX_MERCHANT;
    const product = process.env.RATIX_PRODUCT;

    return token && merchant && product
        ? { token, merchant, product }
        : null;
}

function fingerprint(config) {
    return digest(
        JSON.stringify([
            config.merchant,
            config.product,
            config.token
        ])
    );
}

export async function onlineAvailable(db, t) {
    return !!(
        enabled() &&
        publicBase() &&
        await getOnlineConfig(db, t)
    );
}

// ==========================================
// CLIENTE RATIXPAY API V2
// ==========================================

export async function ratix(
    config,
    path,
    body,
    fetcher = globalThis.fetch
) {
    if (!config) {
        fail(503, 'Pagamento electrónico não configurado.');
    }

    if (
        path !== '/checkout/session' &&
        !/^\/payment-status\/[A-Za-z0-9%_-]+$/.test(path)
    ) {
        fail(400, 'Operação inválida.');
    }

    try {
        const response = await fetcher(
            'https://ratixpay.co.mz/v2' + path,
            {
                method: body ? 'POST' : 'GET',

                headers: {
                    Authorization: 'Bearer ' + config.token,
                    'X-Merchant-Id': config.merchant,
                    'Content-Type': 'application/json'
                },

                ...(body
                    ? { body: JSON.stringify(body) }
                    : {}
                ),

                signal: AbortSignal.timeout(15000),
                redirect: 'error'
            }
        );

        const data = await response.json();

        if (
            !response.ok ||
            data.success !== true ||
            !data.data
        ) {
            fail(
                502,
                'O prestador não confirmou a operação.'
            );
        }

        return data.data;

    } catch {
        fail(
            502,
            'Não foi possível confirmar a operação com a RatixPay.'
        );
    }
}

// ==========================================
// VALIDAÇÃO MONETÁRIA
// ==========================================

export function cents(value) {
    if (
        typeof value !== 'string' &&
        typeof value !== 'number'
    ) {
        return null;
    }

    const s = String(value);

    if (!/^\d+(?:\.\d{1,2})?$/.test(s)) {
        return null;
    }

    const [whole, fraction = ''] = s.split('.');

    const result =
        BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, '0'));

    if (
        result >
        BigInt(Number.MAX_SAFE_INTEGER)
    ) {
        return null;
    }

    return Number(result);
}

function validProviderId(value) {
    return typeof value === 'string' &&
        /^[A-Za-z0-9_-]{1,120}$/.test(value);
}

export function validateCheckout(data, amount) {
    let url;

    try {
        url = new URL(data.checkout_url);
    } catch {
        fail(502, 'Ligação de pagamento inválida.');
    }

    if (
        url.origin !== 'https://ratixpay.co.mz' ||
        url.username ||
        url.password ||
        !validProviderId(data.payment_id) ||
        data.currency !== 'MZN' ||
        cents(data.amount) !== amount
    ) {
        fail(502, 'Dados de pagamento inconsistentes.');
    }

    return {
        providerId: data.payment_id,
        url: url.href
    };
}

export function confirmed(data, checkout) {
    return (
        data.status === 'approved' &&
        data.payment_id === checkout.providerId &&
        data.currency === 'MZN' &&
        cents(data.amount) === checkout.amount
    );
}

// ==========================================
// TRANSAÇÕES
// ==========================================

async function lockTenant(db, t) {
    const row = await get(
        db,

        `SELECT *
         FROM ${schema}.tenants
         WHERE id=$1
         FOR UPDATE`,

        t
    );

    if (!row) {
        fail(404, 'Restaurante indisponível.');
    }

    return row;
}

async function configFor(db, t, kind) {
    return kind === 'subscription'
        ? agencyConfig()
        : readOnlineConfig(db, t);
}

async function duplicateProvider(db, id, providerId) {
    return !!await get(
        db,

        `SELECT id
         FROM ${schema}.records
         WHERE kind='checkouts'
         AND data->>'providerId'=$1
         AND id<>$2
         LIMIT 1`,

        providerId,
        id
    );
}

function defer(c, work) {
    if (c.afterCommit) {
        throw new Error('Operação externa já registada.');
    }

    c.afterCommit = async () => {
        if (!c.pool) {
            fail(503, 'Servidor de pagamentos indisponível.');
        }

        return work(c.pool);
    };

    return { ok: true };
}

// ==========================================
// CONFIGURAÇÃO POR RESTAURANTE
// ==========================================

export async function onlinePayment(c) {
    const t = await auth(
        c, 'payments', ['owner']
    );

    return {
        configured: await getOnlineConfig(c.db, t),
        https: !!publicBase(),
        enabled: enabled(),

        checkouts: (
            await list(c.db, t, 'checkouts')
        ).filter(
            x => x.kind === 'order'
        ).map(
            ({ url, configHash, ...safe }) => safe
        )
    };
}

export async function configureOnlinePayment(c) {
    const t = await auth(
        c, 'payments', ['owner']
    );

    await lockTenant(c.db, t);
    await auth(c, 'payments', ['owner']);

    const rows = await list(
        c.db, t, 'checkouts'
    );

    if (
        rows.some(
            x =>
                x.kind === 'order' &&
                blocking.includes(x.status)
        )
    ) {
        fail(
            409,
            'Reconcilie as cobranças em aberto antes de alterar credenciais.'
        );
    }

    const old = await readOnlineConfig(c.db, t);

    const config = {
        token: str(c.body.token, 4000, 10),
        merchant: str(c.body.merchant, 200, 1),
        product: str(c.body.product, 100, 1),

        webhookSecret: c.body.webhookSecret
            ? str(c.body.webhookSecret, 300, 16)
            : old?.webhookSecret || ''
    };

    await saveOnlineConfig(c.db, t, config);

    await audit(
        c.db,
        t,
        c.user.id,
        'gateway.configured'
    );

    return { ok: true };
}

// ==========================================
// RESERVAR COBRANÇA NO POSTGRESQL
// ==========================================

export async function reserveCheckout(
    db,
    t,
    kind,
    amount,
    details,
    config
) {
    choice(kind, ['order', 'subscription']);
    integer(amount, 1);

    if (!config) {
        fail(503, 'Pagamento electrónico não configurado.');
    }

    await lockTenant(db, t);

    const hash = fingerprint(config);

    const old = (
        await list(db, t, 'checkouts')
    ).find(
        x =>
            x.kind === kind &&
            (
                kind === 'subscription' ||
                x.order === details.order
            ) &&
            blocking.includes(x.status)
    );

    if (old) {
        if (
            old.status === 'pending' &&
            old.url &&
            old.amount === amount &&
            old.configHash === hash &&
            (
                kind !== 'subscription' ||
                old.plan === details.plan
            )
        ) {
            validateCheckout(
                {
                    checkout_url: old.url,
                    payment_id: old.providerId,
                    amount: old.amount / 100,
                    currency: 'MZN'
                },
                amount
            );

            return {
                checkout: old,
                existing: true
            };
        }

        fail(
            409,
            'Existe uma cobrança em revisão. Contacte a equipa.'
        );
    }

    const checkout = await put(
        db,
        t,
        'checkouts',
        {
            ...details,
            kind,
            amount,
            configHash: hash,
            status: 'creating'
        }
    );

    return {
        checkout,
        existing: false
    };
}

// ==========================================
// REGISTAR RESPOSTA DA CRIAÇÃO
// ==========================================

export async function saveCreated(
    db,
    t,
    id,
    data
) {
    await lockTenant(db, t);

    const x = await rec(
        db, t, 'checkouts', id
    );

    if (!x || x.status !== 'creating') {
        fail(409, 'Cobrança indisponível.');
    }

    const result = validateCheckout(
        data, x.amount
    );

    if (
        await duplicateProvider(
            db, id, result.providerId
        )
    ) {
        return put(
            db,
            t,
            'checkouts',
            {
                ...x,
                ...result,
                status: 'review',
                reason: 'duplicate_provider_id'
            },
            id
        );
    }

    return put(
        db,
        t,
        'checkouts',
        {
            ...x,
            ...result,
            status: 'pending'
        },
        id
    );
}

async function markUncertain(pool, t, id) {
    await transaction(
        pool,

        async db => {
            await lockTenant(db, t);

            const x = await rec(
                db, t, 'checkouts', id
            );

            if (x?.status === 'creating') {
                await put(
                    db,
                    t,
                    'checkouts',
                    {
                        ...x,
                        status: 'uncertain'
                    },
                    id
                );
            }
        }
    );
}

// ==========================================
// CRIAÇÃO EXTERNA APÓS COMMIT
// ==========================================

async function createExternal(
    pool,
    t,
    checkout,
    config,
    returnUrl
) {
    let saved;

    try {
        const response = await ratix(
            config,
            '/checkout/session',
            {
                product_id: config.product,

                amount: checkout.amount / 100,

                currency: 'MZN',

                redirect_url: returnUrl,
                cancel_url: returnUrl,

                custom_metadata: {
                    order_id: checkout.id
                }
            }
        );

        saved = await transaction(
            pool,

            db => saveCreated(
                db,
                t,
                checkout.id,
                response
            )
        );

    } catch (error) {
        // Não repetir automaticamente:
        // a cobrança pode ter sido criada.

        try {
            await markUncertain(
                pool, t, checkout.id
            );
        } catch {}

        throw error;
    }

    if (saved.status !== 'pending') {
        fail(409, 'Cobrança em revisão.');
    }

    return {
        url: saved.url,
        status: saved.status
    };
}

async function prepare(
    c,
    t,
    kind,
    amount,
    details,
    config,
    path
) {
    const base = requireLive();

    const { checkout, existing } =
        await reserveCheckout(
            c.db,
            t.id,
            kind,
            amount,
            details,
            config
        );

    if (existing) {
        return {
            url: checkout.url,
            status: checkout.status
        };
    }

    return defer(
        c,

        pool => createExternal(
            pool,
            t.id,
            checkout,
            config,
            new URL(path, base).href
        )
    );
}

// ==========================================
// PAGAMENTO DE PEDIDOS
// ==========================================

async function orderAccess(c, t) {
    const o = await rec(
        c.db,
        t.id,
        'orders',
        c.params.id
    );

    const key =
        c.req.headers['x-order-token'];

    if (
        !o ||
        typeof key !== 'string' ||
        digest(key) !== o.access
    ) {
        fail(404, 'Pedido não encontrado.');
    }

    return o;
}

export async function orderCheckout(c) {
    let t = await publicTenant(
        c, c.params.slug, 'payments'
    );

    await lockTenant(c.db, t.id);

    t = await publicTenant(
        c, c.params.slug, 'payments'
    );

    const o = await orderAccess(c, t);

    if (
        o.paymentStatus === 'paid' ||
        o.status === 'cancelled'
    ) {
        fail(409, 'Pedido indisponível.');
    }

    return prepare(
        c,
        t,
        'order',
        o.total,
        { order: o.id },

        await readOnlineConfig(
            c.db, t.id
        ),

        '/r/' + encodeURIComponent(t.slug)
    );
}

// ==========================================
// SUBSCRIÇÕES DA PLATAFORMA
// ==========================================

// A renovação tem de continuar disponível
// mesmo quando a subscrição já expirou.

async function ownerTenant(c) {
    if (c.user?.role !== 'owner') {
        fail(403, 'Acesso reservado ao proprietário.');
    }

    const t = await get(
        c.db,

        `SELECT *
         FROM ${schema}.tenants
         WHERE id=$1`,

        c.user.tenant_id
    );

    if (!t) {
        fail(404, 'Restaurante indisponível.');
    }

    return t;
}

export async function subscriptionInfo(c) {
    const t = await ownerTenant(c);

    return {
        configured: !!(
            enabled() &&
            agencyConfig() &&
            publicBase()
        ),

        plan: t.plan,
        paidUntil: t.paid_until,

        checkouts: (
            await list(c.db, t.id, 'checkouts')
        ).filter(
            x => x.kind === 'subscription'
        ).map(
            ({ url, configHash, ...safe }) => safe
        )
    };
}

export async function subscriptionCheckout(c) {
    let t = await ownerTenant(c);

    t = await lockTenant(c.db, t.id);

    const plan = choice(
        c.body.plan,
        Object.keys(plans)
    );

    if (t.status === 'suspended') {
        fail(
            409,
            'Contacte a agência antes de renovar.'
        );
    }

    if (plans[plan].price < plans[t.plan].price) {
        fail(
            409,
            'Solicite a alteração de plano à agência.'
        );
    }

    const setup = settings(t).trial
        ? plans[plan].setup
        : 0;

    const amount = plans[plan].price + setup;

    return prepare(
        c,
        t,
        'subscription',
        amount,

        {
            plan,
            days: 30,
            setup
        },

        agencyConfig(),
        '/renew.html'
    );
}

// ==========================================
// RECONCILIAÇÃO FINANCEIRA
// ==========================================

async function review(db, t, x, reason) {
    return put(
        db,
        t,
        'checkouts',
        {
            ...x,
            status: 'review',
            reason
        },
        x.id
    );
}

export async function applyVerifiedStatus(
    db,
    t,
    id,
    data,
    configHash
) {
    const tenant = await lockTenant(db, t);

    const x = await rec(
        db, t, 'checkouts', id
    );

    if (!x) {
        fail(404, 'Cobrança não encontrada.');
    }

    // Idempotência:
    // uma cobrança liquidada não volta
    // a criar receita ou renovar o plano.

    if (x.status !== 'pending') {
        return x;
    }

    const config = await configFor(
        db, t, x.kind
    );

    if (
        !config ||
        !x.configHash ||
        x.configHash !== configHash ||
        fingerprint(config) !== configHash
    ) {
        return review(
            db, t, x, 'merchant_changed'
        );
    }

    if (
        data.payment_id !== x.providerId ||
        data.currency !== 'MZN' ||
        cents(data.amount) !== x.amount
    ) {
        return review(
            db, t, x, 'provider_data_mismatch'
        );
    }

    // Estados terminais reconhecidos.
    // Estados desconhecidos continuam pendentes.

    if (
        ['failed', 'cancelled', 'expired']
            .includes(data.status)
    ) {
        return put(
            db,
            t,
            'checkouts',
            {
                ...x,
                status: data.status
            },
            x.id
        );
    }

    if (!confirmed(data, x)) {
        return x;
    }

    if (
        await duplicateProvider(
            db, x.id, x.providerId
        )
    ) {
        return review(
            db, t, x, 'duplicate_provider_id'
        );
    }

    const reference =
        'RatixPay:' + x.providerId;

    // ======================================
    // LIQUIDAR PAGAMENTO DE RESTAURANTE
    // ======================================

    if (x.kind === 'order') {
        const o = await rec(
            db,
            t,
            'orders',
            x.order
        );

        if (
            !active(tenant) ||
            !plans[tenant.plan]?.features.includes('payments') ||
            !o ||
            o.status === 'cancelled' ||
            o.paymentStatus === 'paid' ||
            o.total !== x.amount
        ) {
            return review(
                db, t, x, 'order_unavailable'
            );
        }

        const orders = await list(
            db, t, 'orders'
        );

        const gifts = await list(
            db, t, 'giftcards'
        );

        if (
            orders.some(
                o =>
                    o.paymentStatus === 'paid' &&
                    (
                        o.paymentReference === reference ||
                        o.paymentParts?.some(
                            p => p.reference === reference
                        )
                    )
            ) ||
            gifts.some(
                g => g.reference === reference
            )
        ) {
            return review(
                db, t, x, 'reference_already_used'
            );
        }

        await settlePayment(
            db,
            tenant,
            o,
            [{
                method: 'online',
                amount: x.amount,
                reference
            }],
            {
                action: 'payment.provider_confirmed'
            }
        );

    // ======================================
    // RENOVAR SUBSCRIÇÃO DA PLATAFORMA
    // ======================================

    } else if (x.kind === 'subscription') {
        const p = plans[x.plan];

        if (
            !p ||
            tenant.status !== 'active' ||
            p.price < plans[tenant.plan].price ||
            x.days !== 30
        ) {
            return review(
                db, t, x, 'subscription_changed'
            );
        }

        const setup = settings(tenant).trial
            ? p.setup
            : 0;

        if (
            x.amount !== p.price + setup
        ) {
            return review(
                db, t, x, 'subscription_amount_changed'
            );
        }

        const invoices = await list(
            db, t, 'invoices'
        );

        if (
            invoices.some(
                i => i.reference === reference
            )
        ) {
            return review(
                db, t, x, 'reference_already_used'
            );
        }

        const until =
            Math.max(
                tenant.paid_until || 0,
                now()
            ) + x.days * DAY;

        await run(
            db,

            `UPDATE ${schema}.tenants
             SET plan=$1,
                 paid_until=$2,
                 settings=$3::jsonb
             WHERE id=$4`,

            x.plan,
            until,

            JSON.stringify({
                ...settings(tenant),
                trial: false
            }),

            t
        );

        await put(
            db,
            t,
            'invoices',
            {
                amount: x.amount,
                reference,
                days: x.days,
                plan: x.plan,
                status: 'recorded',
                paid_until: until
            }
        );

        await audit(
            db,
            t,
            null,
            'subscription.provider_confirmed',
            x.id
        );

    } else {
        return review(
            db, t, x, 'unknown_checkout_type'
        );
    }

    // A confirmação financeira e a alteração
    // de estado pertencem à mesma transacção.

    return put(
        db,
        t,
        'checkouts',
        {
            ...x,
            status: 'paid',
            paidAt: now()
        },
        x.id
    );
}

// ==========================================
// CONSULTAR PRESTADOR FORA DA TRANSAÇÃO
// ==========================================

export async function reconcile(
    pool,
    t,
    id,
    fetcher = globalThis.fetch
) {
    if (!enabled()) {
        fail(503, 'Pagamento electrónico desactivado.');
    }

    const job = await transaction(
        pool,

        async db => {
            await lockTenant(db, t);

            const x = await rec(
                db, t, 'checkouts', id
            );

            if (!x) {
                fail(404, 'Cobrança não encontrada.');
            }

            if (x.status !== 'pending') {
                return { checkout: x };
            }

            const config = await configFor(
                db, t, x.kind
            );

            if (
                !config ||
                !validProviderId(x.providerId) ||
                x.configHash !== fingerprint(config)
            ) {
                return {
                    checkout: await review(
                        db,
                        t,
                        x,
                        'configuration_unavailable'
                    )
                };
            }

            return {
                checkout: x,
                config
            };
        }
    );

    if (!job.config) {
        return job.checkout;
    }

    // Nenhuma ligação à RatixPay é efectuada
    // dentro da transacção PostgreSQL.

    const data = await ratix(
        job.config,

        '/payment-status/' +
            encodeURIComponent(
                job.checkout.providerId
            ),

        undefined,
        fetcher
    );

    return transaction(
        pool,

        db => applyVerifiedStatus(
            db,
            t,
            id,
            data,
            fingerprint(job.config)
        )
    );
}

// ==========================================
// VERIFICAÇÃO MANUAL PELO CLIENTE
// ==========================================

export async function orderCheckoutStatus(c) {
    const t = await publicTenant(
        c, c.params.slug, 'payments'
    );

    const o = await orderAccess(c, t);

    const rows = (
        await list(c.db, t.id, 'checkouts')
    ).filter(
        x =>
            x.kind === 'order' &&
            x.order === o.id
    );

    const x =
        rows.find(r => blocking.includes(r.status)) ||
        rows.find(r => r.status === 'paid') ||
        rows[0];

    if (!x) {
        fail(404, 'Cobrança não encontrada.');
    }

    return defer(
        c,

        async pool => {
            const r = await reconcile(
                pool, t.id, x.id
            );

            return { status: r.status };
        }
    );
}

export async function subscriptionStatus(c) {
    const t = await ownerTenant(c);

    const x = await rec(
        c.db,
        t.id,
        'checkouts',
        c.params.id
    );

    if (!x || x.kind !== 'subscription') {
        fail(404, 'Cobrança não encontrada.');
    }

    return defer(
        c,

        async pool => {
            const r = await reconcile(
                pool, t.id, x.id
            );

            return { status: r.status };
        }
    );
}

// ==========================================
// VALIDAÇÃO DE WEBHOOKS
// ==========================================

export function verifyWebhook(
    body,
    signature,
    secret
) {
    if (
        !secret ||
        typeof signature !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(signature)
    ) {
        return false;
    }

    const expected = createHmac(
        'sha256', secret
    ).update(
        JSON.stringify(body)
    ).digest();

    return timingSafeEqual(
        expected,
        Buffer.from(signature, 'hex')
    );
}

export async function webhook(c) {
    const agency =
        c.params.slug === '__agency';

    const tenant = agency
        ? null
        : await get(
            c.db,

            `SELECT id
             FROM ${schema}.tenants
             WHERE slug=$1`,

            c.params.slug
        );

    const secret = agency
        ? process.env.RATIX_WEBHOOK_SECRET
        : tenant
            ? (
                await readOnlineConfig(
                    c.db, tenant.id
                )
            )?.webhookSecret
            : '';

    const signature =
        c.req.headers['x-ratixpay-signature'];

    if (
        !verifyWebhook(
            c.body,
            signature,
            secret
        )
    ) {
        fail(403, 'Assinatura inválida.');
    }

    const payment = str(
        c.body.payment_id, 120, 1
    );

    let rows;

    if (agency) {
        rows = await all(
            c.db,

            `SELECT tenant_id,id
             FROM ${schema}.records
             WHERE kind='checkouts'
             AND data->>'kind'='subscription'
             AND data->>'providerId'=$1
             LIMIT 2`,

            payment
        );

    } else {
        rows = (
            await list(
                c.db,
                tenant.id,
                'checkouts'
            )
        ).filter(
            x =>
                x.kind === 'order' &&
                x.providerId === payment
        ).map(
            x => ({
                tenant_id: tenant.id,
                id: x.id
            })
        );
    }

    // O webhook é apenas um sinal.
    // Nunca confiar no valor ou estado
    // apresentado directamente no webhook.

    if (rows.length !== 1) {
        return { ok: true };
    }

    const row = rows[0];

    return defer(
        c,

        async pool => {
            await reconcile(
                pool,
                row.tenant_id,
                row.id
            );

            return { ok: true };
        }
    );
}

// ==========================================
// WORKER DE RECONCILIAÇÃO
// ==========================================

export async function processCheckouts(
    pool,
    { maxJobs = 3 } = {}
) {
    if (!enabled()) {
        return { processed: 0 };
    }

    const limit = Math.max(
        1,
        Math.min(
            10,
            Math.floor(Number(maxJobs) || 3)
        )
    );

    const deadline = now() + 25000;

    const rows = await all(
        pool,

        `SELECT tenant_id,id
         FROM ${schema}.records
         WHERE kind='checkouts'
         AND (
            data->>'status'='pending'
            OR (
                data->>'status'='creating'
                AND updated<$1
            )
         )
         ORDER BY updated ASC
         LIMIT $2`,

        now() - 120000,
        limit
    );

    let processed = 0;

    for (const row of rows) {
        if (now() >= deadline) break;

        try {
            const x = await rec(
                pool,
                row.tenant_id,
                'checkouts',
                row.id
            );

            if (x?.status === 'creating') {
                await markUncertain(
                    pool,
                    row.tenant_id,
                    row.id
                );

            } else {
                await reconcile(
                    pool,
                    row.tenant_id,
                    row.id
                );
            }

            processed++;

        } catch {
            console.error(
                'Dinevo: reconciliação requer atenção.'
            );
        }

        // Actualizar a ordem de processamento
        // das cobranças que continuam pendentes.

        await transaction(
            pool,

            async db => {
                await lockTenant(
                    db, row.tenant_id
                );

                const x = await rec(
                    db,
                    row.tenant_id,
                    'checkouts',
                    row.id
                );

                if (x?.status === 'pending') {
                    await put(
                        db,
                        row.tenant_id,
                        'checkouts',
                        x,
                        x.id
                    );
                }
            }
        );
    }

    return { processed };
}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

export function registerGatewayRoutes(route) {
    const definitions = [
        [
            'GET',
            '/api/manage/online-payment',
            onlinePayment
        ],
        [
            'POST',
            '/api/manage/online-payment',
            configureOnlinePayment
        ],
        [
            'POST',
            '/api/public/:slug/orders/:id/checkout',
            orderCheckout
        ],
        [
            'POST',
            '/api/public/:slug/orders/:id/checkout/status',
            orderCheckoutStatus
        ],
        [
            'GET',
            '/api/account/subscription-checkout',
            subscriptionInfo
        ],
        [
            'POST',
            '/api/account/subscription-checkout',
            subscriptionCheckout
        ],
        [
            'POST',
            '/api/account/subscription-checkout/:id/status',
            subscriptionStatus
        ],
        [
            'POST',
            '/api/ratixpay-webhook/:slug',
            webhook
        ]
    ];

    for (
        const [method, path, handler]
        of definitions
    ) {
        route(method, path, handler);
    }
}
