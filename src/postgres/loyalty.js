
import { randomUUID } from 'node:crypto';

import {
    get, run, list, rec, put,
    del, audit, schema
} from './database.js';

import {
    auth, publicTenant
} from './security.js';

import { member } from './orders.js';

import {
    benefitPolicy,
    issueVoucher
} from './finance.js';

import {
    str, integer, email, phone,
    hashPassword, verifyPassword,
    digest, token, fail
} from '../security.js';

// ==========================================
// DINEVO — FIDELIZAÇÃO POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const managers = ['owner', 'manager'];

const marketing = [
    ...managers,
    'marketing'
];

const now = () => Date.now();

const DAY = 86400000;

// Todas as operações de escrita devem
// ser executadas numa transacção.
// Os cookies devem ser enviados após COMMIT.

async function lockTenant(db, t) {
    const row = await get(
        db,
        `SELECT id
         FROM ${schema}.tenants
         WHERE id=$1
         FOR UPDATE`,
        t
    );

    if (!row) {
        fail(404, 'Restaurante indisponível.');
    }
}

async function customerTenant(c, write = false) {
    let t = await publicTenant(
        c,
        c.params.slug,
        'loyalty'
    );

    if (write) {
        await lockTenant(c.db, t.id);

        t = await publicTenant(
            c,
            c.params.slug,
            'loyalty'
        );
    }

    return t;
}

async function manage(c, allowed, write = false) {
    const t = await auth(
        c,
        'loyalty',
        allowed
    );

    if (write) {
        await lockTenant(c.db, t);
        await auth(c, 'loyalty', allowed);
    }

    return t;
}

async function requireMember(c, t) {
    const m = await member(c, t);

    if (!m) {
        fail(
            401,
            'Inicie sessão na sua conta de cliente.'
        );
    }

    const u = await rec(
        c.db,
        t.id,
        'customers',
        m.id
    );

    if (!u?.member) {
        fail(404, 'Conta indisponível.');
    }

    return { m, u };
}

// ==========================================
// SESSÕES DOS CLIENTES
// ==========================================

function guestCookie(t, key = '') {
    return `dinevo_guest=${key}; HttpOnly; SameSite=Strict; Path=/api/public/${t.slug}/; Max-Age=${key ? 2592000 : 0}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}

async function signIn(c, t, m) {
    const key = token();

    await run(
        c.db,
        `INSERT INTO ${schema}.guest_sessions (
            token, member_id, expires
         )
         VALUES ($1,$2,$3)`,
        digest(key),
        m.id,
        now() + 30 * DAY
    );

    c.res.setHeader(
        'Set-Cookie',
        guestCookie(t, key)
    );
}

// ==========================================
// REGISTO DE CLIENTES
// ==========================================

export async function registerCustomer(c) {
    const t = await customerTenant(c, true);
    const b = c.body;

    const e = email(b.email);
    const name = str(b.name, 100, 2);
    const ph = phone(b.phone);
    const password = hashPassword(b.password);

    if (b.terms !== true) {
        fail(
            400,
            'Aceite os termos e a política de privacidade.'
        );
    }

    if (await get(
        c.db,
        `SELECT id
         FROM ${schema}.members
         WHERE tenant_id=$1 AND email=$2`,
        t.id,
        e
    )) {
        fail(
            409,
            'Não foi possível criar a conta. Inicie sessão se já estiver registado.'
        );
    }

    const m = await put(
        c.db,
        t.id,
        'customers',
        {
            name,
            phone: ph,
            consent: false,
            points: 0,
            visits: 0,
            spent: 0,
            member: true
        }
    );

    await run(
        c.db,
        `INSERT INTO ${schema}.members (
            id, tenant_id, email, name,
            phone, password, consent, created
         )
         VALUES ($1,$2,$3,$4,$5,$6,0,$7)`,
        m.id,
        t.id,
        e,
        name,
        ph,
        password,
        now()
    );

    await signIn(c, t, m);

    return { ok: true };
}

// ==========================================
// AUTENTICAÇÃO DOS CLIENTES
// ==========================================

export async function loginCustomer(c) {
    const t = await customerTenant(c, true);

    const m = await get(
        c.db,
        `SELECT *
         FROM ${schema}.members
         WHERE tenant_id=$1 AND email=$2`,
        t.id,
        email(c.body.email)
    );

    if (
        !m ||
        !verifyPassword(
            str(c.body.password, 128, 1),
            m.password
        )
    ) {
        fail(401, 'Credenciais inválidas.');
    }

    await signIn(c, t, m);

    return { ok: true };
}

export async function logoutCustomer(c) {
    const t = await customerTenant(c);

    const key =
        /\bdinevo_guest=([A-Za-z0-9_-]+)/
            .exec(c.req.headers.cookie || '')?.[1];

    if (key) {
        await run(
            c.db,
            `DELETE FROM ${schema}.guest_sessions
             WHERE token=$1
             AND member_id IN (
                 SELECT id
                 FROM ${schema}.members
                 WHERE tenant_id=$2
             )`,
            digest(key),
            t.id
        );
    }

    c.res.setHeader(
        'Set-Cookie',
        guestCookie(t)
    );

    return { ok: true };
}

// ==========================================
// ÁREA PESSOAL DO CLIENTE
// ==========================================

export async function customerAccount(c) {
    const t = await customerTenant(c);

    const { m, u } =
        await requireMember(c, t);

    const orders = (
        await list(c.db, t.id, 'orders')
    ).filter(
        o => o.memberId === m.id
    ).slice(0, 30);

    return {
        name: m.name,
        points: u.points || 0,
        visits: u.visits || 0,
        consent: !!u.consent,

        orders: orders.map(
            ({
                number, total, status,
                paymentStatus, created, items
            }) => ({
                number,
                total,
                status,
                paymentStatus,
                created,

                items: items.map(
                    ({ id, name, qty, price }) => ({
                        id, name, qty, price
                    })
                )
            })
        ),

        rewards: (
            await list(c.db, t.id, 'rewards')
        ).filter(x => x.active)
    };
}

// ==========================================
// CONSENTIMENTO DE MARKETING
// ==========================================

async function removeConsent(db, t, u) {
    await put(
        db,
        t,
        'customers',
        {
            ...u,
            consent: false
        },
        u.id
    );

    if (u.member) {
        await run(
            db,
            `UPDATE ${schema}.members
             SET consent=0
             WHERE tenant_id=$1 AND id=$2`,
            t,
            u.id
        );
    }

    // Impedir que pedidos anteriores
    // mantenham um consentimento pendente.

    const orders = await list(
        db,
        t,
        'orders'
    );

    for (const o of orders) {
        const belongs = u.member
            ? o.memberId === u.id
            : !o.memberId &&
              !!u.phone &&
              o.phone === u.phone;

        if (belongs && o.consent) {
            await put(
                db,
                t,
                'orders',
                {
                    ...o,
                    consent: false
                },
                o.id
            );
        }
    }
}

export async function customerOptout(c) {
    const t = await customerTenant(c, true);

    const { u } = await requireMember(c, t);

    await removeConsent(c.db, t.id, u);

    await audit(
        c.db,
        t.id,
        null,
        'customer.public_optout',
        u.id
    );

    return { ok: true };
}

export async function staffOptout(c) {
    const t = await manage(c, marketing, true);

    const u = await rec(
        c.db,
        t,
        'customers',
        c.params.id
    );

    if (!u) {
        fail(404, 'Cliente não encontrado.');
    }

    await removeConsent(c.db, t, u);

    await audit(
        c.db,
        t,
        c.user.id,
        'customer.optout',
        u.id
    );

    return { ok: true };
}

// ==========================================
// GESTÃO DE RECOMPENSAS
// ==========================================

export async function saveReward(
    c,
    update = false
) {
    const t = await manage(c, marketing, true);

    const old = update
        ? await rec(
            c.db, t, 'rewards', c.params.id
        )
        : null;

    if (update && !old) {
        fail(404, 'Recompensa não encontrada.');
    }

    const b = {
        ...old,
        ...c.body
    };

    const reward = await put(
        c.db,
        t,
        'rewards',
        {
            name: str(b.name, 100, 1),
            points: integer(b.points, 1, 100000),
            description: str(
                b.description || '', 300
            ),
            active: b.active !== false
        },
        old?.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        update
            ? 'rewards.updated'
            : 'rewards.created',
        reward.id
    );

    return reward;
}

export async function deleteReward(c) {
    const t = await manage(c, managers, true);

    if (!await rec(
        c.db, t, 'rewards', c.params.id
    )) {
        fail(404, 'Recompensa não encontrada.');
    }

    await del(
        c.db,
        t,
        'rewards',
        c.params.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'rewards.deleted',
        c.params.id
    );

    return { ok: true };
}

// ==========================================
// CÓDIGOS TEMPORÁRIOS DE RECOMPENSA
// ==========================================

export async function claimReward(c) {
    const t = await customerTenant(c, true);

    const { m, u } =
        await requireMember(c, t);

    const reward = await rec(
        c.db,
        t.id,
        'rewards',
        str(c.body.reward, 60, 1)
    );

    if (
        !reward?.active ||
        u.points < reward.points
    ) {
        fail(
            409,
            'Pontos insuficientes ou recompensa indisponível.'
        );
    }

    const code = token()
        .slice(0, 10)
        .toUpperCase();

    await put(
        c.db,
        t.id,
        'rewardClaims',
        {
            customer: m.id,
            reward: reward.id,
            code: digest(code),
            expires: now() + 10 * 60000,
            used: false
        }
    );

    return {
        code,
        expiresIn: 10
    };
}

// ==========================================
// UTILIZAÇÃO DE RECOMPENSAS NO RESTAURANTE
// ==========================================

export async function redeemReward(c) {
    const t = await manage(
        c,
        [...managers, 'cashier'],
        true
    );

    const u = await rec(
        c.db,
        t,
        'customers',
        c.params.id
    );

    const r = await rec(
        c.db,
        t,
        'rewards',
        str(c.body.reward, 60, 1)
    );

    if (
        !u ||
        !r?.active ||
        u.points < r.points
    ) {
        fail(
            409,
            'Pontos insuficientes ou recompensa indisponível.'
        );
    }

    if (u.member) {
        const code = str(
            c.body.code || '',
            30,
            1
        ).toUpperCase();

        const claim = (
            await list(
                c.db,
                t,
                'rewardClaims'
            )
        ).find(
            x =>
                x.customer === u.id &&
                x.reward === r.id &&
                x.code === digest(code) &&
                !x.used &&
                x.expires > now()
        );

        if (!claim) {
            fail(
                403,
                'Código de recompensa inválido ou expirado.'
            );
        }

        await put(
            c.db,
            t,
            'rewardClaims',
            {
                ...claim,
                used: true,
                usedAt: now()
            },
            claim.id
        );
    }

    await put(
        c.db,
        t,
        'customers',
        {
            ...u,
            points: u.points - r.points
        },
        u.id
    );

    await put(
        c.db,
        t,
        'redemptions',
        {
            customer: u.id,
            reward: r.name,
            points: r.points
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'reward.redeemed',
        u.id
    );

    return { ok: true };
}

// ==========================================
// NÍVEIS DE FIDELIZAÇÃO
// ==========================================

export function tier(customer, p) {
    const visits = customer?.visits || 0;

    return visits >= p.gold
        ? 'Ouro'
        : visits >= p.silver
            ? 'Prata'
            : 'Base';
}

export async function benefits(c) {
    const t = await manage(c, managers);

    const policy = await benefitPolicy(
        c.db,
        t
    );

    return {
        policy,

        vouchers: (
            await list(c.db, t, 'vouchers')
        ).map(
            ({ code, ...safe }) => safe
        ),

        referrals: await list(
            c.db, t, 'referrals'
        ),

        customers: (
            await list(c.db, t, 'customers')
        ).map(x => ({
            id: x.id,
            name: x.name,
            visits: x.visits || 0,
            tier: tier(x, policy)
        })),

        feedback: await list(
            c.db, t, 'feedback'
        )
    };
}

export async function savePolicy(c) {
    const t = await manage(c, managers, true);

    const b = c.body;

    const old = await benefitPolicy(
        c.db, t
    );

    const p = {
        welcome: integer(b.welcome, 0, 50),
        returnOffer: integer(b.returnOffer, 0, 50),
        referral: integer(b.referral, 0, 50),
        silver: integer(b.silver, 2, 1000),
        gold: integer(b.gold, 3, 1000),
        validDays: integer(b.validDays, 1, 365)
    };

    if (p.gold <= p.silver) {
        fail(
            400,
            'O nível Ouro deve exigir mais visitas.'
        );
    }

    return put(
        c.db,
        t,
        'benefitPolicy',
        p,
        old.id
    );
}

// ==========================================
// OFERTAS PERSONALIZADAS
// ==========================================

export async function manualOffer(c) {
    const t = await manage(c, managers, true);

    const u = await rec(
        c.db,
        t,
        'customers',
        str(c.body.customer, 60, 1)
    );

    if (!u?.member) {
        fail(
            400,
            'Seleccione um cliente com conta.'
        );
    }

    const p = await benefitPolicy(c.db, t);

    const v = await issueVoucher(
        c.db,
        t,
        u.id,
        integer(c.body.percent, 1, 50),
        str(c.body.reason, 100, 2),
        'manual:' + randomUUID(),
        p.validDays
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'offer.created',
        v.id
    );

    return { ok: true };
}

// ==========================================
// VANTAGENS PESSOAIS DO CLIENTE
// ==========================================

export async function customerBenefits(c) {
    const t = await customerTenant(c);

    const { m, u } =
        await requireMember(c, t);

    const p = await benefitPolicy(
        c.db,
        t.id
    );

    const visits = u.visits || 0;

    const orders = await list(
        c.db, t.id, 'orders'
    );

    const owned = new Set(
        orders.filter(
            o => o.memberId === m.id
        ).map(o => o.id)
    );

    return {
        tier: tier(u, p),

        next: visits >= p.gold
            ? 0
            : visits >= p.silver
                ? p.gold - visits
                : p.silver - visits,

        referralCode: m.id,

        vouchers: (
            await list(c.db, t.id, 'vouchers')
        ).filter(
            x =>
                x.customer === m.id &&
                x.status === 'available' &&
                x.expires > now()
        ).map(
            ({ code, percent, reason, expires }) => ({
                code, percent, reason, expires
            })
        ),

        feedback: (
            await list(c.db, t.id, 'feedback')
        ).filter(
            x =>
                owned.has(x.orderId) &&
                x.response
        ).map(
            ({ rating, response }) => ({
                rating, response
            })
        )
    };
}

// ==========================================
// PROGRAMA DE CONVITES
// ==========================================

export async function referral(c) {
    const t = await customerTenant(c, true);

    const { m, u } =
        await requireMember(c, t);

    const r = await rec(
        c.db,
        t.id,
        'customers',
        str(c.body.code, 60, 1)
    );

    const previous = (
        await list(c.db, t.id, 'referrals')
    ).some(
        x => x.customer === m.id
    );

    if (
        !r?.member ||
        r.id === m.id ||
        !r.visits ||
        u.visits ||
        previous
    ) {
        fail(409, 'Convite não elegível.');
    }

    await put(
        c.db,
        t.id,
        'referrals',
        {
            customer: m.id,
            referrer: r.id,
            status: 'pending'
        }
    );

    return { ok: true };
}

// ==========================================
// AVALIAÇÕES DOS CLIENTES
// ==========================================

export async function feedback(c) {
    const t = await customerTenant(c, true);

    const { m } = await requireMember(c, t);

    const number = str(
        c.body.number, 60, 1
    );

    const o = (
        await list(c.db, t.id, 'orders')
    ).find(
        x =>
            x.memberId === m.id &&
            x.number === number &&
            x.paymentStatus === 'paid' &&
            x.status !== 'cancelled'
    );

    if (!o) {
        fail(404, 'Pedido pago não encontrado.');
    }

    if (
        (
            await list(c.db, t.id, 'feedback')
        ).some(x => x.orderId === o.id)
    ) {
        fail(409, 'Já avaliou este pedido.');
    }

    await put(
        c.db,
        t.id,
        'feedback',
        {
            orderId: o.id,
            rating: integer(c.body.rating, 1, 5),
            comment: str(c.body.comment || '', 500)
        }
    );

    return { ok: true };
}

export async function replyFeedback(c) {
    const t = await manage(c, managers, true);

    const f = await rec(
        c.db,
        t,
        'feedback',
        c.params.id
    );

    if (!f) {
        fail(404, 'Avaliação não encontrada.');
    }

    return put(
        c.db,
        t,
        'feedback',
        {
            ...f,
            response: str(
                c.body.response, 500, 2
            ),
            resolvedAt: now()
        },
        f.id
    );
}

// ==========================================
// INDICADORES DE RETENÇÃO
// ==========================================

export async function retention(c) {
    const t = await manage(c, marketing);

    const customers = await list(
        c.db, t, 'customers'
    );

    const visitors = customers.filter(
        x => x.visits > 0
    );

    const repeat = visitors.filter(
        x => x.visits > 1
    );

    const cutoff = now() - 30 * DAY;

    const reachable = visitors.filter(
        x => x.consent && x.phone
    );

    return {
        visitors: visitors.length,
        repeat: repeat.length,

        first:
            visitors.length - repeat.length,

        rate: visitors.length
            ? Math.round(
                100 * repeat.length /
                visitors.length
            )
            : 0,

        inactive: visitors.filter(
            x => x.lastVisit < cutoff
        ).length,

        reachable: reachable.length,

        feedback: (
            await list(c.db, t, 'feedback')
        ).slice(0, 100),

        segments: reachable.map(
            ({ name, visits, lastVisit, points }) => ({
                name, visits, lastVisit, points
            })
        ),

        suggestions: [
            'Crie uma recompensa que incentive a próxima visita.',
            'Convide clientes com consentimento que não regressam há 30 dias.',
            'Responda aos comentários dos clientes e acompanhe a taxa de retorno.'
        ]
    };
}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

export function registerLoyaltyRoutes(route) {
    const p = '/api/public/:slug';
    const m = '/api/manage';

    const definitions = [
        ['POST', p+'/account/register', registerCustomer],
        ['POST', p+'/account/login', loginCustomer],
        ['POST', p+'/account/logout', logoutCustomer],
        ['GET', p+'/account', customerAccount],
        ['POST', p+'/account/claim', claimReward],
        ['POST', p+'/account/optout', customerOptout],
        ['GET', p+'/benefits', customerBenefits],
        ['POST', p+'/benefits/referral', referral],
        ['POST', p+'/feedback', feedback],

        ['GET', m+'/customers', async c =>
            list(c.db, await manage(c), 'customers')
        ],

        ['POST', m+'/customers/:id/optout', staffOptout],
        ['POST', m+'/customers/:id/redeem', redeemReward],

        ['GET', m+'/rewards', async c =>
            list(c.db, await manage(c), 'rewards')
        ],

        ['POST', m+'/rewards', c => saveReward(c)],
        ['PUT', m+'/rewards/:id', c => saveReward(c, true)],
        ['DELETE', m+'/rewards/:id', deleteReward],

        ['GET', m+'/benefits', benefits],
        ['PUT', m+'/benefits', savePolicy],
        ['POST', m+'/benefits/offer', manualOffer],
        ['POST', m+'/benefits/feedback/:id', replyFeedback],
        ['GET', m+'/retention', retention]
    ];

    for (const [method, path, handler] of definitions) {
        route(method, path, handler);
    }
}
