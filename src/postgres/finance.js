
import { randomUUID } from 'node:crypto';

import {
    get,
    list,
    rec,
    put,
    audit,
    schema
} from './database.js';

import {
    auth,
    branchAssignment
} from './security.js';

import { settleVoucher } from './orders.js';

import { plans } from '../plans.js';

import {
    str,
    integer,
    choice,
    phone,
    fail,
    digest,
    token
} from '../security.js';

// ==========================================
// DINEVO — FINANÇAS POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const managers = ['owner', 'manager'];

const cashiers = [
    'owner',
    'manager',
    'cashier'
];

const methods = [
    'cash',
    'mpesa',
    'emola',
    'card'
];

const now = () => Date.now();

const DAY = 86400000;

// Data comercial de Moçambique: UTC+2.

export const day = n =>
    new Date(n + 7200000)
        .toISOString()
        .slice(0, 10);

const settings = t =>
    typeof t.settings === 'string'
        ? JSON.parse(t.settings)
        : t.settings;

// ==========================================
// TRANSAÇÕES E PERMISSÕES
// ==========================================

// Todos os serviços de escrita devem receber
// o cliente da mesma transacção PostgreSQL.
//
// Nunca enviar a resposta HTTP antes do COMMIT.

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
        fail(
            404,
            'Restaurante indisponível.'
        );
    }
}

async function manage(
    c,
    feature = 'payments',
    roles = managers,
    write = false,
    centralOnly = true
) {

    const t = await auth(
        c,
        feature,
        roles
    );

    c.branch = await branchAssignment(
        c.db,
        c.user
    );

    if (centralOnly && c.branch) {
        fail(
            403,
            'Acesso reservado à gestão central.'
        );
    }

    if (write) {

        await lockTenant(c.db, t);

        await auth(
            c,
            feature,
            roles
        );
    }

    return t;
}

async function branchOf(db, t, r) {

    return r?.branch ||

        (
            r?.tableId

                ? (
                    await rec(
                        db,
                        t,
                        'tables',
                        r.tableId
                    )
                )?.branch

                : ''
        ) || '';
}

async function checkBranch(c, t, r) {

    if (
        !r ||

        (
            c.branch &&

            await branchOf(
                c.db,
                t,
                r
            ) !== c.branch
        )
    ) {

        fail(
            404,
            'Registo não encontrado nesta filial.'
        );
    }

    return r;
}

function orderParts(o) {

    return o.paymentParts || [
        {
            method: o.method,
            amount: o.total,
            reference: o.paymentReference || ''
        }
    ];
}

// ==========================================
// REFERÊNCIAS FINANCEIRAS
// ==========================================

async function referenceUsed(db, t, reference) {

    if (!reference) return false;

    const orders = await list(
        db,
        t,
        'orders'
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
        )
    ) {
        return true;
    }

    return (
        await list(
            db,
            t,
            'giftcards'
        )
    ).some(
        x => x.reference === reference
    );
}

// ==========================================
// GESTÃO DE CAIXA
// ==========================================

export async function openRegister(
    db,
    t,
    actor
) {

    return (
        await list(
            db,
            t,
            'cashRegisters'
        )
    ).find(
        r =>
            r.actor === actor &&
            r.status === 'open'
    );
}

export async function cashEntry(
    db,
    t,
    actor,
    amount,
    kind,
    reference,
    branch = ''
) {

    if (!amount || !actor) return;

    const register = await openRegister(
        db,
        t,
        actor
    );

    if (
        !register ||
        register.branch !== branch
    ) {
        return;
    }

    return put(
        db,
        t,
        'cashEntries',
        {
            register: register.id,
            actor,
            amount,
            kind,
            reference,
            branch,
            at: now()
        }
    );
}

export async function registerSummary(
    db,
    t,
    r
) {

    const entries = (
        await list(
            db,
            t,
            'cashEntries'
        )
    ).filter(
        x => x.register === r.id
    );

    return {
        ...r,
        entries,

        expected: r.opening +
            entries.reduce(
                (n, x) => n + x.amount,
                0
            )
    };
}

// ==========================================
// CONSULTAR CAIXAS
// ==========================================

export async function cashRegisters(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        false,
        false
    );

    const rows = (
        await list(
            c.db,
            t,
            'cashRegisters'
        )
    ).filter(
        r =>
            (
                r.actor === c.user.id &&

                (!c.branch || r.branch === c.branch)
            ) ||

            (
                !c.branch &&
                managers.includes(c.user.role)
            )
    );

    return Promise.all(
        rows.map(
            r => registerSummary(c.db, t, r)
        )
    );
}

// ==========================================
// ABERTURA DE CAIXA
// ==========================================

export async function openCash(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        true,
        false
    );

    if (
        await openRegister(
            c.db,
            t,
            c.user.id
        )
    ) {

        fail(
            409,
            'Já existe uma caixa aberta.'
        );
    }

    const r = await put(
        c.db,
        t,
        'cashRegisters',
        {
            actor: c.user.id,
            name: c.user.name,
            branch: c.branch || '',
            opening: integer(c.body.opening),
            status: 'open',
            openedAt: now()
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'cash.opened',
        r.id
    );

    return r;
}

// ==========================================
// MOVIMENTOS MANUAIS DE CAIXA
// ==========================================

export async function cashMovement(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        true,
        false
    );

    const r = await openRegister(
        c.db,
        t,
        c.user.id
    );

    if (!r) {
        fail(409, 'Abra a caixa primeiro.');
    }

    if (
        c.branch &&
        r.branch !== c.branch
    ) {
        fail(403, 'Caixa de outra filial.');
    }

    const amount = integer(
        c.body.amount,
        1
    );

    const kind = choice(
        c.body.kind,
        ['in', 'out']
    );

    const reason = str(
        c.body.reason,
        200,
        3
    );

    const summary = await registerSummary(
        c.db,
        t,
        r
    );

    if (
        kind === 'out' &&
        summary.expected < amount
    ) {
        fail(
            409,
            'Saldo de caixa insuficiente.'
        );
    }

    const entry = await cashEntry(
        c.db,
        t,
        c.user.id,
        kind === 'in' ? amount : -amount,
        kind,
        reason,
        r.branch
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'cash.movement',
        entry.id
    );

    return entry;
}

// ==========================================
// FECHO E RECONCILIAÇÃO DE CAIXA
// ==========================================

export async function closeCash(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        true,
        false
    );

    const r = await openRegister(
        c.db,
        t,
        c.user.id
    );

    if (!r) {

        fail(
            409,
            'Não existe caixa aberta.'
        );
    }

    if (
        c.branch &&
        r.branch !== c.branch
    ) {
        fail(403, 'Caixa de outra filial.');
    }

    const { expected } = await registerSummary(
        c.db,
        t,
        r
    );

    const counted = integer(
        c.body.counted
    );

    const difference =
        counted - expected;

    const reason = str(
        c.body.reason || '',
        200,
        difference ? 3 : 0
    );

    const closed = await put(
        c.db,
        t,
        'cashRegisters',
        {
            ...r,
            status: 'closed',
            expected,
            counted,
            difference,
            reason,
            closedAt: now()
        },
        r.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'cash.closed',
        r.id
    );

    return closed;
}

// ==========================================
// POLÍTICA DE FIDELIZAÇÃO
// ==========================================

export async function benefitPolicy(db, t) {

    return (
        await list(
            db,
            t,
            'benefitPolicy'
        )
    )[0] || {
        welcome: 0,
        returnOffer: 0,
        referral: 0,
        silver: 5,
        gold: 10,
        validDays: 30
    };
}

export async function issueVoucher(
    db,
    t,
    customer,
    percent,
    reason,
    source,
    days
) {

    if (!percent) return;

    const u = await rec(
        db,
        t,
        'customers',
        customer
    );

    if (!u?.member) return;

    const previous = (
        await list(
            db,
            t,
            'vouchers'
        )
    ).some(
        v =>
            v.customer === customer &&
            v.source === source
    );

    if (previous) return;

    return put(
        db,
        t,
        'vouchers',
        {
            customer,

            percent: integer(
                percent,
                1,
                50
            ),

            reason,
            source,

            code: randomUUID()
                .replaceAll('-', '')
                .slice(0, 16)
                .toUpperCase(),

            expires: now() +
                integer(days, 1, 365) * DAY,

            status: 'available'
        }
    );
}

// ==========================================
// OFERTAS APÓS VISITAS CONFIRMADAS
// ==========================================

export async function onVisit(
    db,
    t,
    customer,
    before,
    after
) {

    const p = await benefitPolicy(
        db,
        t
    );

    if (before === 0 && after === 1) {

        await issueVoucher(
            db,
            t,
            customer,
            p.welcome,
            'Oferta de boas-vindas',
            'welcome',
            p.validDays
        );

        const referral = (
            await list(
                db,
                t,
                'referrals'
            )
        ).find(
            x =>
                x.customer === customer &&
                x.status === 'pending'
        );

        if (referral) {

            await issueVoucher(
                db,
                t,
                referral.referrer,
                p.referral,
                'Convite de amigo',
                'referral:' + customer,
                p.validDays
            );

            await put(
                db,
                t,
                'referrals',
                {
                    ...referral,
                    status: 'completed'
                },
                referral.id
            );
        }
    }

    if (before === 1 && after === 2) {

        await issueVoucher(
            db,
            t,
            customer,
            p.returnOffer,
            'Oferta de regresso',
            'second-visit',
            p.validDays
        );
    }
}

// ==========================================
// CONFIRMAÇÃO FINANCEIRA DO PEDIDO
// ==========================================

// Serviço partilhado pelo pagamento manual
// e pelo futuro gateway electrónico.
//
// O chamador deve validar a origem do dinheiro
// e utilizar uma transacção PostgreSQL.
//
// Esta função NÃO inicia transferências externas.

export async function settlePayment(
    db,
    tenant,
    order,
    parts,
    {
        actor = null,
        confirmConsent = false,
        action = 'payment.manual_confirmed'
    } = {}
) {

    const t = tenant.id;

    await lockTenant(db, t);

    const o = await rec(
        db,
        t,
        'orders',
        order.id
    );

    if (
        !o ||
        o.status === 'cancelled' ||
        o.paymentStatus === 'paid'
    ) {

        fail(
            409,
            'Pagamento indisponível.'
        );
    }

    if (
        !Array.isArray(parts) ||
        !parts.length ||

        parts.some(
            p =>
                !Number.isSafeInteger(p.amount) ||
                p.amount <= 0 ||
                ![...methods, 'giftcard', ...(action === 'payment.provider_confirmed' ? ['online'] : [])]
                    .includes(p.method)
        ) ||

        parts.reduce(
            (n, p) => n + p.amount,
            0
        ) !== o.total
    ) {

        fail(
            400,
            'Montante incorrecto.'
        );
    }

    // Registar apenas o numerário
    // recebido na caixa.

    const cash = parts
        .filter(p => p.method === 'cash')
        .reduce(
            (n, p) => n + p.amount,
            0
        );

    const register = actor
        ? await openRegister(
            db,
            t,
            actor
        )
        : null;

    if (register && cash) {

        await cashEntry(
            db,
            t,
            actor,
            cash,
            'sale',
            o.id,
            register.branch
        );
    }

    let awarded = false;
    let pointsEarned = 0;

    // Fidelização apenas em planos elegíveis.

    if (
        (o.phone || o.memberId) &&

        plans[tenant.plan]
            .features.includes('loyalty')
    ) {

        const customer = o.memberId

            ? await rec(
                db,
                t,
                'customers',
                o.memberId
            )

            : (
                await list(
                    db,
                    t,
                    'customers'
                )
            ).find(
                x =>
                    !x.member &&
                    x.phone === o.phone
            );

        // Não atribuir pontos a outro membro
        // apenas por utilizar o mesmo telefone.

        if (
            o.memberId &&
            !customer?.member
        ) {

            fail(
                409,
                'Conta de cliente indisponível.'
            );
        }

        const rate = integer(
            settings(tenant).pointsRate ?? 1,
            0,
            100
        );

        pointsEarned = Math.floor(
            o.total * rate / 100
        );

        const before =
            customer?.visits || 0;

        const time = now();

        const newVisit =
            !customer?.lastVisit ||

            day(customer.lastVisit) !== day(time);

        const updated = await put(
            db,
            t,
            'customers',
            {
                ...customer,

                name:
                    o.name ||
                    customer?.name ||
                    '',

                phone:
                    o.phone ||
                    customer?.phone ||
                    '',

                consent: !!(
                    customer?.consent ||

                    (o.consent && confirmConsent)
                ),

                birthday:
                    o.birthday ||
                    customer?.birthday ||
                    '',

                points:
                    (customer?.points || 0) +
                    pointsEarned,

                visits:
                    before + Number(newVisit),

                lastVisit: time,

                spent:
                    (customer?.spent || 0) +
                    o.total
            },

            customer?.id
        );

        if (o.memberId) {

            await onVisit(
                db,
                t,
                o.memberId,
                before,
                updated.visits
            );
        }

        awarded = true;
    }

    // Consumir definitivamente o vale
    // reservado no pedido.

    await settleVoucher(
        db,
        t,
        o,
        'used'
    );

    const reference =
        parts.length === 1
            ? parts[0].reference || ''
            : '';

    await put(
        db,
        t,
        'orders',
        {
            ...o,

            paymentStatus: 'paid',

            paymentReference: reference,

            paymentParts: parts,

            method: parts.length === 1
                ? parts[0].method
                : 'mixed',

            paidAt: now(),

            pointsAwarded: awarded,

            pointsEarned
        },
        o.id
    );

    await audit(
        db,
        t,
        actor,
        action,
        o.id
    );

    return { ok: true };
}

// ==========================================
// CONSULTAR PAGAMENTOS
// ==========================================

export async function payments(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        false,
        false
    );

    const rows = await list(
        c.db,
        t,
        'orders'
    );

    const out = [];

    for (const o of rows) {

        if (o.status === 'cancelled') {
            continue;
        }

        if (
            c.branch &&

            await branchOf(
                c.db,
                t,
                o
            ) !== c.branch
        ) {
            continue;
        }

        const {
            access,
            key,
            requestHash,
            ...safe
        } = o;

        out.push(safe);
    }

    return out;
}

// ==========================================
// PAGAMENTOS MANUAIS E DIVIDIDOS
// ==========================================

export async function confirmPayment(c) {

    const t = await manage(
        c,
        'payments',
        cashiers,
        true,
        false
    );

    const o = await checkBranch(
        c,
        t,
        await rec(
            c.db,
            t,
            'orders',
            c.params.id
        )
    );

    if (
        o.status === 'cancelled' ||
        o.paymentStatus === 'paid'
    ) {

        fail(
            409,
            'Pagamento indisponível.'
        );
    }

    // Evitar uma cobrança manual enquanto
    // existir um pagamento online por resolver.

    const pending = (
        await list(
            c.db,
            t,
            'checkouts'
        )
    ).some(
        x =>
            x.order === o.id &&

            [
                'creating',
                'pending',
                'uncertain',
                'review'
            ].includes(x.status)
    );

    if (pending) {

        fail(
            409,
            'Existe um pagamento electrónico por reconciliar.'
        );
    }

    const b = c.body;
    const s = settings(c.tenant);

    let parts;

    if (b.parts !== undefined) {

        if (
            !Array.isArray(b.parts) ||
            !b.parts.length ||
            b.parts.length > 20
        ) {

            fail(
                400,
                'Pagamento inválido.'
            );
        }

        parts = b.parts.map(p => ({

            method: choice(
                p.method,
                [...methods, 'giftcard']
            ),

            amount: integer(
                p.amount,
                1
            ),

            reference: str(
                p.reference || '',
                120
            )
        }));

    } else {

        parts = [{
            method: choice(
                o.method,
                methods
            ),

            amount: integer(
                b.amount,
                1
            ),

            reference: str(
                b.reference || '',
                120
            )
        }];
    }

    const total = parts.reduce(
        (n, p) => n + p.amount,
        0
    );

    if (total !== o.total) {

        fail(
            400,
            'Montante incorrecto.'
        );
    }

    const refs = new Set();

    for (const p of parts) {

        // Utilização de crédito pré-pago.

        if (p.method === 'giftcard') {

            const card = (
                await list(
                    c.db,
                    t,
                    'giftcards'
                )
            ).find(
                x =>
                    x.hash === digest(p.reference)
            );

            if (
                !card ||
                card.balance < p.amount
            ) {

                fail(
                    409,
                    'Saldo do vale insuficiente ou código inválido.'
                );
            }

            await put(
                c.db,
                t,
                'giftcards',
                {
                    ...card,

                    balance:
                        card.balance - p.amount
                },
                card.id
            );

            p.giftcardId = card.id;

            // Nunca guardar o código
            // original do vale no pedido.

            p.reference = '';

            continue;
        }

        if (
            p.method !== 'cash' &&
            !p.reference
        ) {

            fail(
                400,
                'Referência obrigatória após verificação.'
            );
        }

        if (
            (p.method === 'mpesa' && !s.mpesa) ||

            (p.method === 'emola' && !s.emola) ||

            (p.method === 'card' && !s.cardAtCounter)
        ) {

            fail(
                400,
                'Método indisponível.'
            );
        }

        if (p.reference) {

            if (
                refs.has(p.reference) ||

                await referenceUsed(
                    c.db,
                    t,
                    p.reference
                )
            ) {

                fail(
                    409,
                    'Referência já usada.'
                );
            }

            refs.add(p.reference);
        }
    }

    return settlePayment(
        c.db,
        c.tenant,
        o,
        parts,
        {
            actor: c.user.id,

            confirmConsent:
                b.confirmConsent === true
        }
    );
}

// ==========================================
// VALES-PRESENTE
// ==========================================

export async function giftcards(c) {

    const t = await manage(
        c,
        'payments',
        cashiers
    );

    return (
        await list(
            c.db,
            t,
            'giftcards'
        )
    ).map(
        ({ hash, ...safe }) => safe
    );
}

export async function issueGiftcard(c) {

    const t = await manage(
        c,
        'payments',
        managers,
        true
    );

    const b = c.body;

    if (b.confirmed !== true) {

        fail(
            400,
            'Confirme o recebimento efectivo.'
        );
    }

    const amount = integer(
        b.amount,
        100,
        100000000
    );

    const reference = str(
        b.reference,
        120,
        2
    );

    const method = choice(
        b.method,
        methods
    );

    if (
        await referenceUsed(
            c.db,
            t,
            reference
        )
    ) {

        fail(
            409,
            'Referência já utilizada.'
        );
    }

    const code = token().slice(0, 22);

    const card = await put(
        c.db,
        t,
        'giftcards',
        {
            hash: digest(code),

            suffix: code.slice(-4),

            amount,

            balance: amount,

            reference,

            method,

            actor: c.user.id
        }
    );

    const register = await openRegister(
        c.db,
        t,
        c.user.id
    );

    if (
        method === 'cash' &&
        register
    ) {

        await cashEntry(
            c.db,
            t,
            c.user.id,
            amount,
            'giftcard',
            card.id,
            register.branch
        );
    }

    await audit(
        c.db,
        t,
        c.user.id,
        'giftcard.issued',
        card.id
    );

    return {
        id: card.id,
        code,
        amount
    };
}

// ==========================================
// REEMBOLSOS PARCIAIS E TOTAIS
// ==========================================

// Regista um reembolso já efectuado.
// Não transfere dinheiro automaticamente.

export async function refund(c) {

    const t = await manage(
        c,
        'payments',
        managers,
        true
    );

    const b = c.body;

    const o = await rec(
        c.db,
        t,
        'orders',
        c.params.id
    );

    if (
        !o ||
        o.paymentStatus !== 'paid' ||
        o.refund
    ) {

        fail(
            409,
            'Pedido não elegível.'
        );
    }

    if (b.confirmed !== true) {

        fail(
            400,
            'Confirme o reembolso efectuado.'
        );
    }

    const previous = (
        await list(
            c.db,
            t,
            'refunds'
        )
    ).filter(
        x => x.order === o.id
    );

    const already = previous.reduce(
        (n, x) => n + x.amount,
        0
    );

    const remaining =
        o.total - already;

    const amount = integer(
        b.amount ?? remaining,
        1,
        remaining
    );

    const parts = orderParts(o);

    if (
        parts.some(
            p => p.method === 'giftcard'
        )
    ) {

        fail(
            409,
            'Reembolso de vale-presente requer tratamento específico.'
        );
    }

    const method = b.method ||

        (
            parts.length === 1
                ? parts[0].method
                : ''
        );

    if (!method) {

        fail(
            400,
            'Seleccione o método original para cada devolução.'
        );
    }

    choice(
        method,
        methods
    );

    const received = parts
        .filter(p => p.method === method)
        .reduce(
            (n, p) => n + p.amount,
            0
        );

    const returned = previous
        .filter(p => p.method === method)
        .reduce(
            (n, p) => n + p.amount,
            0
        );

    if (
        amount > received - returned
    ) {

        fail(
            409,
            'Valor excede o recebido neste método.'
        );
    }

    const reason = str(
        b.reason,
        300,
        3
    );

    const reference = str(
        b.reference,
        120,
        2
    );

    if (
        (
            await list(
                c.db,
                t,
                'refunds'
            )
        ).some(
            x => x.reference === reference
        )
    ) {

        fail(
            409,
            'Referência já utilizada.'
        );
    }

    const r = await put(
        c.db,
        t,
        'refunds',
        {
            order: o.id,
            amount,
            method,
            reason,
            reference,
            actor: c.user.id,
            at: now()
        }
    );

    const total =
        already + amount;

    await put(
        c.db,
        t,
        'orders',
        {
            ...o,

            refundAmount: total,

            refund:
                total === o.total
                    ? r.id
                    : '',

            refundedAt: r.at
        },
        o.id
    );

    // Ajustar proporcionalmente os pontos
    // do membro, sem os descontar duas vezes.

    if (
        o.pointsAwarded &&
        o.memberId
    ) {

        const u = await rec(
            c.db,
            t,
            'customers',
            o.memberId
        );

        const earned =
            o.pointsEarned || 0;

        const points =

            Math.floor(
                earned * total / o.total
            ) -

            Math.floor(
                earned * already / o.total
            );

        if (u) {

            await put(
                c.db,
                t,
                'customers',
                {
                    ...u,

                    points: Math.max(
                        0,
                        (u.points || 0) - points
                    ),

                    spent: Math.max(
                        0,
                        (u.spent || 0) - amount
                    )
                },
                u.id
            );
        }
    }

    const register = await openRegister(
        c.db,
        t,
        c.user.id
    );

    if (
        method === 'cash' &&
        register
    ) {

        await cashEntry(
            c.db,
            t,
            c.user.id,
            -amount,
            'refund',
            r.id,
            register.branch
        );
    }

    await audit(
        c.db,
        t,
        c.user.id,
        'payment.refunded',
        o.id
    );

    return r;
}

// ==========================================
// PERÍODOS FINANCEIROS
// ==========================================

function validDate(value) {

    return (
        typeof value === 'string' &&

        /^\d{4}-\d{2}-\d{2}$/.test(value) &&

        Number.isFinite(
            Date.parse(value)
        ) &&

        new Date(
            value + 'T00:00:00Z'
        ).toISOString().slice(0, 10) === value
    );
}

function period(c) {

    const from =

        c.url.searchParams.get('from') ||

        day(now()).slice(0, 7) + '-01';

    const to =

        c.url.searchParams.get('to') ||

        day(now());

    if (
        !validDate(from) ||
        !validDate(to) ||
        from > to ||

        Date.parse(to) -
            Date.parse(from) > 366 * DAY
    ) {

        fail(
            400,
            'Período inválido (máximo 366 dias).'
        );
    }

    return {
        from,
        to
    };
}

// ==========================================
// RELATÓRIOS FINANCEIROS
// ==========================================

export async function finance(c) {

    const t = await manage(c);

    const { from, to } = period(c);

    const inside = d =>
        d >= from && d <= to;

    const paid = (
        await list(
            c.db,
            t,
            'orders'
        )
    ).filter(
        o =>
            o.paymentStatus === 'paid' &&

            o.status !== 'cancelled' &&

            inside(
                day(o.paidAt || o.updated)
            )
    );

    const expenses = (
        await list(
            c.db,
            t,
            'expenses'
        )
    ).filter(
        x => inside(x.date)
    );

    const revenue = paid.reduce(
        (n, o) => n + o.total,
        0
    );

    const cost = paid.reduce(
        (n, o) =>

            n + o.items.reduce(
                (s, i) =>

                    s + (i.recipe || []).reduce(
                        (a, r) => a + r.cost,
                        0
                    ),

                0
            ),

        0
    );

    const expense = expenses.reduce(
        (n, x) => n + x.amount,
        0
    );

    const refunds = (
        await list(
            c.db,
            t,
            'refunds'
        )
    ).filter(
        x => inside(day(x.at))
    ).reduce(
        (n, x) => n + x.amount,
        0
    );

    return {
        from,
        to,
        revenue,
        cost,
        expense,
        refunds,

        balance:
            revenue -
            cost -
            expense -
            refunds,

        uncosted: paid.filter(
            o =>
                o.items.some(
                    i => !i.recipe?.length
                )
        ).length,

        expenses
    };
}

// ==========================================
// REGISTO DE DESPESAS
// ==========================================

export async function createExpense(c) {

    const t = await manage(
        c,
        'payments',
        managers,
        true
    );

    const b = c.body;

    const date = str(
        b.date,
        10,
        10
    );

    if (!validDate(date)) {

        fail(
            400,
            'Data inválida.'
        );
    }

    const r = await put(
        c.db,
        t,
        'expenses',
        {
            description: str(
                b.description,
                200,
                2
            ),

            category: str(
                b.category,
                60,
                1
            ),

            date,

            amount: integer(
                b.amount,
                1
            ),

            actor: c.user.id
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'expense.created',
        r.id
    );

    return r;
}

// ==========================================
// CONTABILIDADE
// ==========================================

export async function accounting(c) {

    const t = await manage(c);

    const { from, to } = period(c);

    const inside = d =>
        d >= from && d <= to;

    const rows = [];

    const orders = await list(
        c.db,
        t,
        'orders'
    );

    const paidOrders = orders.filter(
        x =>
            x.paymentStatus === 'paid' &&

            x.status !== 'cancelled' &&

            inside(
                day(x.paidAt || x.updated)
            )
    );

    // Vendas confirmadas.

    for (const o of paidOrders) {

        for (const p of orderParts(o)) {

            rows.push({
                date: day(
                    o.paidAt || o.updated
                ),

                kind: 'Venda',

                order: o.number,

                document:
                    o.externalInvoice || '',

                method: p.method,

                amount: p.amount,

                reference:
                    p.reference || ''
            });
        }
    }

    // Reembolsos registados.

    for (
        const r of (
            await list(
                c.db,
                t,
                'refunds'
            )
        ).filter(
            x => inside(day(x.at))
        )
    ) {

        rows.push({
            date: day(r.at),

            kind: 'Reembolso',

            order: orders.find(
                o => o.id === r.order
            )?.number || '',

            document: '',

            method: r.method || '',

            amount: -r.amount,

            reference: r.reference
        });
    }

    // Despesas operacionais.

    for (
        const x of (
            await list(
                c.db,
                t,
                'expenses'
            )
        ).filter(
            r => inside(r.date)
        )
    ) {

        rows.push({
            date: x.date,

            kind: 'Despesa',

            order: '',

            document: '',

            method: '',

            amount: -x.amount,

            reference: x.description
        });
    }

    return {
        from,
        to,

        rows: rows.sort(
            (a, b) =>
                a.date.localeCompare(b.date)
        ),

        paidOrders: paidOrders.map(
            x => ({
                id: x.id,
                number: x.number,
                total: x.total,

                externalInvoice:
                    x.externalInvoice || ''
            })
        )
    };
}

// ==========================================
// DOCUMENTOS FISCAIS EXTERNOS
// ==========================================

// Apenas associa a referência de uma factura
// emitida num sistema externo autorizado.
//
// Dinevo não gera números fiscais.

export async function linkDocument(c) {

    const t = await manage(
        c,
        'payments',
        managers,
        true
    );

    const reference = str(
        c.body.reference,
        100,
        2
    );

    const o = await rec(
        c.db,
        t,
        'orders',
        c.params.id
    );

    if (
        !o ||
        o.paymentStatus !== 'paid'
    ) {

        fail(
            404,
            'Pedido pago não encontrado.'
        );
    }

    if (o.externalInvoice) {

        fail(
            409,
            'Documento já associado; preserve o histórico.'
        );
    }

    if (
        (
            await list(
                c.db,
                t,
                'orders'
            )
        ).some(
            x =>
                x.externalInvoice === reference
        )
    ) {

        fail(
            409,
            'Documento já associado a outro pedido.'
        );
    }

    await put(
        c.db,
        t,
        'orders',
        {
            ...o,
            externalInvoice: reference
        },
        o.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'accounting.document_linked',
        o.id
    );

    return { ok: true };
}

// ==========================================
// FORNECEDORES E COMPRAS
// ==========================================

export async function procurement(c) {

    const t = await manage(
        c,
        'stock'
    );

    return {
        suppliers: await list(
            c.db,
            t,
            'suppliers'
        ),

        orders: await list(
            c.db,
            t,
            'purchaseOrders'
        ),

        stock: await list(
            c.db,
            t,
            'stock'
        )
    };
}

export async function createSupplier(c) {

    const t = await manage(
        c,
        'stock',
        managers,
        true
    );

    const r = await put(
        c.db,
        t,
        'suppliers',
        {
            name: str(
                c.body.name,
                100,
                2
            ),

            phone: phone(
                c.body.phone
            ),

            contact: str(
                c.body.contact || '',
                200
            )
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'supplier.created',
        r.id
    );

    return r;
}

// ==========================================
// ENCOMENDAS A FORNECEDORES
// ==========================================

export async function createPurchase(c) {

    const t = await manage(
        c,
        'stock',
        managers,
        true
    );

    const b = c.body;

    const supplier = await rec(
        c.db,
        t,
        'suppliers',
        str(b.supplier, 60, 1)
    );

    if (
        !supplier ||
        !Array.isArray(b.items) ||
        !b.items.length ||
        b.items.length > 100
    ) {

        fail(
            400,
            'Encomenda inválida.'
        );
    }

    const seen = new Set();

    const items = [];

    let total = 0;

    for (const x of b.items) {

        const stock = await rec(
            c.db,
            t,
            'stock',
            str(x.stock, 60, 1)
        );

        if (
            !stock ||
            seen.has(stock.id)
        ) {

            fail(
                400,
                'Artigo inválido ou repetido.'
            );
        }

        seen.add(stock.id);

        const qty = integer(
            x.qty,
            1,
            1000000
        );

        const cost = integer(
            x.cost,
            0,
            100000000
        );

        total += qty * cost;

        integer(total);

        items.push({
            stock: stock.id,
            name: stock.name,
            qty,
            cost
        });
    }

    const r = await put(
        c.db,
        t,
        'purchaseOrders',
        {
            supplier: supplier.id,

            supplierName: supplier.name,

            items,
            total,

            status: 'pending',

            actor: c.user.id
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'purchase.created',
        r.id
    );

    return r;
}

// ==========================================
// RECEPÇÃO DE MERCADORIAS
// ==========================================

export async function receivePurchase(c) {

    const t = await manage(
        c,
        'stock',
        managers,
        true
    );

    const o = await rec(
        c.db,
        t,
        'purchaseOrders',
        c.params.id
    );

    if (
        !o ||
        o.status !== 'pending'
    ) {

        fail(
            409,
            'Encomenda indisponível.'
        );
    }

    for (const x of o.items) {

        const s = await rec(
            c.db,
            t,
            'stock',
            x.stock
        );

        if (!s) {

            fail(
                409,
                'Artigo eliminado.'
            );
        }

        const quantity = integer(
            s.quantity + x.qty
        );

        // Custo médio ponderado.
        // BigInt evita perda de precisão
        // nas multiplicações monetárias.

        const value =

            BigInt(s.quantity) *
            BigInt(s.cost) +

            BigInt(x.qty) *
            BigInt(x.cost);

        const q = BigInt(quantity);

        const cost = integer(
            Number(
                (2n * value + q) /
                (2n * q)
            )
        );

        await put(
            c.db,
            t,
            'stock',
            {
                ...s,
                quantity,
                cost
            },
            s.id
        );

        await put(
            c.db,
            t,
            'movements',
            {
                item: s.name,

                delta: x.qty,

                reason: 'Recepção de compra',

                actor: c.user.id,

                purchase: o.id
            }
        );
    }

    await put(
        c.db,
        t,
        'purchaseOrders',
        {
            ...o,

            status: 'received',

            receivedAt: now()
        },
        o.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'purchase.received',
        o.id
    );

    return { ok: true };
}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

export function registerFinanceRoutes(route) {

    const definitions = [

        [
            'GET',
            '/api/manage/payments',
            payments
        ],

        [
            'POST',
            '/api/manage/payments/:id',
            confirmPayment
        ],

        [
            'GET',
            '/api/manage/cash-register',
            cashRegisters
        ],

        [
            'POST',
            '/api/manage/cash-register/open',
            openCash
        ],

        [
            'POST',
            '/api/manage/cash-register/movement',
            cashMovement
        ],

        [
            'POST',
            '/api/manage/cash-register/close',
            closeCash
        ],

        [
            'GET',
            '/api/manage/giftcards',
            giftcards
        ],

        [
            'POST',
            '/api/manage/giftcards',
            issueGiftcard
        ],

        [
            'POST',
            '/api/manage/refunds/:id',
            refund
        ],

        [
            'GET',
            '/api/manage/finance',
            finance
        ],

        [
            'POST',
            '/api/manage/finance/expenses',
            createExpense
        ],

        [
            'GET',
            '/api/manage/accounting',
            accounting
        ],

        [
            'POST',
            '/api/manage/accounting/:id/document',
            linkDocument
        ],

        [
            'GET',
            '/api/manage/procurement',
            procurement
        ],

        [
            'POST',
            '/api/manage/procurement/suppliers',
            createSupplier
        ],

        [
            'POST',
            '/api/manage/procurement/orders',
            createPurchase
        ],

        [
            'POST',
            '/api/manage/procurement/orders/:id/receive',
            receivePurchase
        ]

    ];

    for (
        const [method, path, handler]
        of definitions
    ) {

        route(
            method,
            path,
            handler
        );
    }
}
