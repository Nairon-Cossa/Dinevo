
import { randomUUID } from 'node:crypto';

import {
    get,
    list,
    rec,
    put,
    del,
    audit,
    schema
} from './database.js';

import {
    auth,
    publicTenant,
    branchAssignment
} from './security.js';

import { attachSession } from './catalog.js';

import {
    str,
    integer,
    phone,
    choice,
    fail,
    token,
    digest
} from '../security.js';

// ==========================================
// DINEVO — PEDIDOS E INVENTÁRIO POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const managers = ['owner', 'manager'];

const methods = [
    'cash',
    'mpesa',
    'emola',
    'card'
];

const now = () => Date.now();

const settings = t =>
    typeof t.settings === 'string'
        ? JSON.parse(t.settings)
        : t.settings;

const pending = x =>
    ['creating', 'pending', 'uncertain', 'review']
        .includes(x.status);

const transitions = {
    new: ['accepted', 'cancelled'],
    accepted: ['preparing', 'cancelled'],
    preparing: ['ready', 'cancelled'],
    ready: ['served', 'cancelled'],
    served: [],
    cancelled: []
};

// ==========================================
// TRANSAÇÕES E SEGURANÇA
// ==========================================

// Todas as operações de escrita devem utilizar
// o cliente da mesma transacção SERIALIZABLE.

async function lockTenant(db, t) {
    if (!await get(
        db,
        `SELECT id
         FROM ${schema}.tenants
         WHERE id=$1
         FOR UPDATE`,
        t
    )) {
        fail(404, 'Restaurante indisponível');
    }
}

async function manage(c, feature, roles) {
    const t = await auth(c, feature, roles);

    c.branch = await branchAssignment(
        c.db,
        c.user
    );

    return t;
}

async function branchOf(c, t, r) {
    return r?.branch ||
        (
            r?.tableId
                ? (
                    await rec(
                        c.db,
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
            await branchOf(c, t, r) !== c.branch
        )
    ) {
        fail(
            404,
            'Registo não encontrado nesta filial.'
        );
    }

    return r;
}

async function scoped(c, t, rows) {
    if (!c.branch) return rows;

    const out = [];

    for (const r of rows) {
        if (
            await branchOf(c, t, r) === c.branch
        ) {
            out.push(r);
        }
    }

    return out;
}

// ==========================================
// IDENTIFICAÇÃO DO CLIENTE
// ==========================================

export async function member(c, t) {
    const key =
        /\bdinevo_guest=([A-Za-z0-9_-]+)/
            .exec(c.req?.headers?.cookie || '')?.[1];

    if (!key) return null;

    return get(
        c.db,

        `SELECT
            m.id,
            m.name,
            m.email,
            m.phone,
            m.consent

         FROM ${schema}.guest_sessions s

         JOIN ${schema}.members m
            ON m.id=s.member_id

         WHERE s.token=$1
         AND s.expires>$2
         AND m.tenant_id=$3`,

        digest(key),
        now(),
        t.id
    );
}

// ==========================================
// MODIFICADORES E EXTRAS
// ==========================================

export async function modifiers(
    db,
    t,
    product,
    selected
) {
    if (
        !Array.isArray(selected) ||
        selected.length > 20 ||
        new Set(selected).size !== selected.length
    ) {
        fail(400, 'Opções inválidas.');
    }

    const groups = (
        await list(db, t, 'modifiers')
    ).filter(
        g => g.product === product && g.active
    );

    const chosen = [];

    for (const g of groups) {
        const matches = g.options.filter(
            x => selected.includes(x.id)
        );

        if (
            matches.length < g.min ||
            matches.length > g.max
        ) {
            fail(
                400,
                'Seleccione as opções de ' + g.name
            );
        }

        chosen.push(...matches);
    }

    if (chosen.length !== selected.length) {
        fail(400, 'Opção indisponível.');
    }

    return chosen.map(
        ({ id, name, price }) => ({
            id,
            name,
            price
        })
    );
}

// ==========================================
// RESERVA DE VALES
// ==========================================

export async function reserveVoucher(
    db,
    t,
    customer,
    code,
    total
) {
    if (!customer) {
        fail(
            403,
            'Inicie sessão para utilizar a oferta.'
        );
    }

    const v = (
        await list(db, t, 'vouchers')
    ).find(
        x =>
            x.code === str(code, 30, 1).toUpperCase() &&
            x.customer === customer
    );

    if (
        !v ||
        v.status !== 'available' ||
        v.expires <= now()
    ) {
        fail(409, 'Oferta indisponível.');
    }

    const discount = Math.min(
        total - 1,
        Math.floor(
            total * integer(v.percent, 0, 100) / 100
        )
    );

    await put(
        db,
        t,
        'vouchers',
        {
            ...v,
            status: 'reserved'
        },
        v.id
    );

    return {
        voucherId: v.id,
        discount
    };
}

export async function settleVoucher(
    db,
    t,
    o,
    status
) {
    if (!o.voucherId) return;

    const v = await rec(
        db,
        t,
        'vouchers',
        o.voucherId
    );

    if (v?.status === 'reserved') {
        await put(
            db,
            t,
            'vouchers',
            {
                ...v,
                status
            },
            v.id
        );
    }
}

// ==========================================
// CONSUMO AUTOMÁTICO DE INGREDIENTES
// ==========================================

export async function consumeRecipe(
    db,
    t,
    product,
    qty
) {
    const recipe = (
        await list(db, t, 'recipes')
    ).find(
        x => x.product === product
    );

    if (!recipe) return [];

    const used = [];

    for (const i of recipe.ingredients) {
        const s = await rec(
            db,
            t,
            'stock',
            i.id
        );

        const amount = integer(
            i.qty * qty,
            1
        );

        if (!s || s.quantity < amount) {
            fail(
                409,
                'Stock insuficiente: ' +
                    (s?.name || 'ingrediente')
            );
        }

        await put(
            db,
            t,
            'stock',
            {
                ...s,
                quantity: s.quantity - amount
            },
            s.id
        );

        await put(
            db,
            t,
            'movements',
            {
                item: s.name,
                delta: -amount,
                reason: 'Pedido'
            }
        );

        used.push({
            id: s.id,
            qty: amount,
            cost: s.cost * amount
        });
    }

    return used;
}

// ==========================================
// REPOSIÇÃO DE INGREDIENTES
// ==========================================

export async function restoreRecipe(
    db,
    t,
    used
) {
    for (const i of used) {
        const s = await rec(
            db,
            t,
            'stock',
            i.id
        );

        if (!s) {
            fail(
                409,
                'Ingrediente indisponível para reposição. Contacte a gestão.'
            );
        }

        await put(
            db,
            t,
            'stock',
            {
                ...s,
                quantity: integer(
                    s.quantity + i.qty
                )
            },
            s.id
        );

        await put(
            db,
            t,
            'movements',
            {
                item: s.name,
                delta: i.qty,
                reason: 'Cancelamento'
            }
        );
    }
}

// ==========================================
// CRIAÇÃO DE PEDIDOS
// ==========================================

export async function makeOrder(
    c,
    t,
    b,
    actor = null
) {
    const db = c.db;
    const tid = t.id;
    const s = settings(t);

    await lockTenant(db, tid);

    const mode = choice(
        b.mode || 'table',
        ['table', 'takeaway']
    );

    const table =
        mode === 'table'
            ? await rec(
                db,
                tid,
                'tables',
                str(b.table, 60, 1)
            )
            : null;

    if (actor && c.branch) {
        await checkBranch(c, tid, table);
    }

    if (
        mode === 'table' &&
        !table?.active
    ) {
        fail(400, 'Mesa inválida');
    }

    if (
        !Array.isArray(b.items) ||
        !b.items.length ||
        b.items.length > 50
    ) {
        fail(400, 'Carrinho inválido');
    }

    const method = choice(
        b.method || 'cash',
        methods
    );

    if (
        (method === 'mpesa' && !s.mpesa) ||
        (method === 'emola' && !s.emola) ||
        (method === 'card' && !s.cardAtCounter)
    ) {
        fail(400, 'Método indisponível');
    }

    const m = actor
        ? null
        : await member(c, t);

    const key = digest(
        str(b.key, 100, 16)
    );

    const name =
        m?.name || str(b.name || '', 100);

    const ph =
        m?.phone || phone(b.phone);

    if (
        mode === 'takeaway' &&
        (!name || !ph)
    ) {
        fail(400, 'Indique nome e telefone');
    }

    // Identificar pedidos repetidos.

    const requestHash = actor
        ? digest(JSON.stringify(b))
        : '';

    const previous = (
        await list(db, tid, 'orders')
    ).find(
        o => o.key === key
    );

    if (previous) {
        if (
            actor &&
            previous.actor === actor &&
            previous.requestHash === requestHash
        ) {
            await checkBranch(
                c,
                tid,
                previous
            );

            return {
                id: previous.id,
                number: previous.number,
                total: previous.total,
                status: previous.status,
                paymentStatus: previous.paymentStatus,
                replayed: true
            };
        }

        fail(409, 'Pedido já enviado');
    }

    // Confirmar a sessão original da mesa.

    if (actor && b.expectedSession) {
        const current = (
            await list(
                db,
                tid,
                'tableSessions'
            )
        ).find(
            x =>
                x.tableId === table?.id &&
                x.status === 'open'
        );

        if (
            !current ||
            current.id !== b.expectedSession
        ) {
            fail(
                409,
                'A sessão da mesa mudou. Reveja o pedido antes de enviar.'
            );
        }
    }

    // Agrupar produtos e opções iguais.

    const quantities = new Map();

    for (const x of b.items) {
        const i = str(x.id, 60, 1);
        const selected = x.options ?? [];

        if (
            !Array.isArray(selected) ||
            selected.length > 20 ||
            selected.some(
                y => typeof y !== 'string'
            )
        ) {
            fail(400, 'Opções inválidas');
        }

        const k = JSON.stringify([
            i,
            [...selected].sort()
        ]);

        quantities.set(
            k,
            (quantities.get(k) || 0) +
                integer(x.qty, 1, 50)
        );
    }

    let total = 0;

    const items = [];

    // Calcular todos os preços no servidor.

    for (const [k, qty] of quantities) {
        const [i, selected] = JSON.parse(k);

        integer(qty, 1, 50);

        const p = await rec(
            db,
            tid,
            'menu',
            i
        );

        if (
            !p?.available ||
            (
                p.branch &&
                p.branch !== table?.branch
            )
        ) {
            fail(409, 'Produto indisponível');
        }

        // Descontar o stock do produto.

        if (p.trackStock) {
            if (p.stock < qty) {
                fail(
                    409,
                    'Stock insuficiente: ' + p.name
                );
            }

            await put(
                db,
                tid,
                'menu',
                {
                    ...p,
                    stock: p.stock - qty
                },
                p.id
            );
        }

        const extras = await modifiers(
            db,
            tid,
            p.id,
            selected
        );

        const price = p.price +
            extras.reduce(
                (n, x) => n + x.price,
                0
            );

        total += price * qty;

        integer(total, 1);

        const recipe = await consumeRecipe(
            db,
            tid,
            p.id,
            qty
        );

        items.push({
            id: p.id,

            name: p.name + (
                extras.length
                    ? ' (' +
                        extras.map(x => x.name)
                            .join(', ') +
                        ')'
                    : ''
            ),

            price,
            qty,
            options: extras,
            tracked: p.trackStock,
            recipe
        });
    }

    const subtotal = total;

    // Aplicar ofertas válidas.

    const offer = b.voucher
        ? await reserveVoucher(
            db,
            tid,
            m?.id,
            b.voucher,
            total
        )
        : {};

    total -= offer.discount || 0;

    // Não aceitar alteração silenciosa do
    // preço de um pedido guardado no POS.

    if (
        actor &&
        b.expectedTotal !== undefined &&
        integer(b.expectedTotal, 1) !== total
    ) {
        fail(
            409,
            'O preço foi alterado. Reveja o pedido antes de enviar.'
        );
    }

    const session = table
        ? await attachSession(db, tid, table)
        : null;

    const access = token();

    // Guardar o pedido.

    const o = await put(
        db,
        tid,
        'orders',
        {
            key,
            requestHash,
            access: digest(access),

            memberId: m?.id || '',
            sessionId: session?.id || '',

            actor,

            number: randomUUID()
                .slice(0, 8)
                .toUpperCase(),

            items,
            total,
            subtotal,

            ...offer,

            mode,

            table: table?.name || '',
            tableId: table?.id || '',
            branch: table?.branch || '',

            branchName: table?.branch
                ? (
                    await rec(
                        db,
                        tid,
                        'branches',
                        table.branch
                    )
                )?.name || ''
                : '',

            name,
            phone: ph,

            consent: b.consent === true,

            birthday:
                /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/
                    .test(b.birthday || '')
                    ? b.birthday
                    : '',

            notes: str(b.notes || '', 300),

            status: 'new',

            method,

            paymentStatus: 'unpaid',

            paymentReference: '',

            pointsAwarded: false
        }
    );

    await audit(
        db,
        tid,
        actor,
        'order.created',
        o.id
    );

    return {
        id: o.id,
        number: o.number,
        total,
        access,
        status: o.status,
        paymentStatus: o.paymentStatus
    };
}

// ==========================================
// PEDIDOS PÚBLICOS E POS
// ==========================================

export async function publicOrder(c) {
    return makeOrder(
        c,

        await publicTenant(
            c,
            c.params.slug,
            'orders'
        ),

        c.body
    );
}

export async function staffOrder(c) {
    await manage(c, 'orders');

    return makeOrder(
        c,
        c.tenant,
        c.body,
        c.user.id
    );
}

// ==========================================
// ACOMPANHAMENTO PRIVADO
// ==========================================

async function trackedOrder(c, t) {
    const o = await rec(
        c.db,
        t,
        'orders',
        c.params.id
    );

    const key =
        c.req?.headers?.['x-order-token'];

    if (
        !o ||
        typeof key !== 'string' ||
        digest(key) !== o.access
    ) {
        fail(404, 'Pedido não encontrado');
    }

    return o;
}

export async function trackOrder(c) {
    const t = await publicTenant(
        c,
        c.params.slug,
        'orders'
    );

    const o = await trackedOrder(
        c,
        t.id
    );

    const {
        id,
        number,
        table,
        total,
        status,
        paymentStatus,
        method
    } = o;

    return {
        id,
        number,
        table,
        total,
        status,
        paymentStatus,
        method,

        items: o.items.map(
            ({ id, name, price, qty }) => ({
                id,
                name,
                price,
                qty
            })
        )
    };
}

// ==========================================
// GESTÃO DE PEDIDOS
// ==========================================

export async function orders(c) {
    const t = await manage(c, 'orders');

    return (
        await scoped(
            c,
            t,
            await list(c.db, t, 'orders')
        )
    ).map(
        ({
            access,
            key,
            requestHash,
            phone,
            name,
            consent,
            birthday,
            memberId,
            ...o
        }) => c.user.role === 'waiter'
            ? {
                ...o,
                items: o.items.map(
                    ({ recipe, ...item }) => item
                )
            }
            : {
                ...o,
                phone,
                name,
                consent,
                birthday,
                memberId
            }
    );
}

// ==========================================
// PAINEL DA COZINHA
// ==========================================

export async function kitchen(c) {
    const t = await manage(c, 'kitchen');

    return (
        await scoped(
            c,
            t,
            await list(c.db, t, 'orders')
        )
    ).filter(
        o => [
            'new',
            'accepted',
            'preparing',
            'ready'
        ].includes(o.status)
    ).map(
        o => ({
            id: o.id,
            number: o.number,

            items: o.items.map(
                ({ id, name, qty }) => ({
                    id,
                    name,
                    qty
                })
            ),

            table: o.table,
            branchName: o.branchName,
            mode: o.mode,
            notes: o.notes,
            status: o.status,
            created: o.created
        })
    );
}

// ==========================================
// ESTADOS E CANCELAMENTO
// ==========================================

export async function orderStatus(c) {
    const isKitchen =
        c.user?.role === 'kitchen';

    const t = await manage(
        c,
        isKitchen ? 'kitchen' : 'orders'
    );

    await lockTenant(c.db, t);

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

    const status = choice(
        c.body.status,
        transitions[o.status] || []
    );

    if (
        isKitchen &&
        ![
            'accepted',
            'preparing',
            'ready'
        ].includes(status)
    ) {
        fail(403, 'Permissão insuficiente');
    }

    if (status === 'cancelled') {
        // Não cancelar enquanto existir um
        // pagamento electrónico por reconciliar.

        if (
            (
                await list(
                    c.db,
                    t,
                    'checkouts'
                )
            ).some(
                x =>
                    x.order === o.id &&
                    pending(x)
            )
        ) {
            fail(
                409,
                'Reconcilie o pagamento electrónico antes de cancelar.'
            );
        }

        if (
            !managers.includes(c.user.role) ||
            o.paymentStatus === 'paid'
        ) {
            fail(
                403,
                'Cancelamento requer gestor e pedido não pago'
            );
        }

        await settleVoucher(
            c.db,
            t,
            o,
            'available'
        );

        // Repor ingredientes e produtos.

        for (const item of o.items) {
            await restoreRecipe(
                c.db,
                t,
                item.recipe || []
            );

            const p = await rec(
                c.db,
                t,
                'menu',
                item.id
            );

            if (item.tracked) {
                if (!p) {
                    fail(
                        409,
                        'Produto indisponível para reposição. Contacte a gestão.'
                    );
                }

                await put(
                    c.db,
                    t,
                    'menu',
                    {
                        ...p,

                        stock: integer(
                            p.stock + item.qty
                        )
                    },
                    p.id
                );
            }
        }
    }

    await put(
        c.db,
        t,
        'orders',
        {
            ...o,
            status
        },
        o.id
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'order.' + status,
        o.id
    );

    return { ok: true };
}

// ==========================================
// CONSENTIMENTO DE MARKETING
// ==========================================

export async function optout(c) {
    const t = await publicTenant(
        c,
        c.params.slug,
        'loyalty'
    );

    await lockTenant(c.db, t.id);

    const o = await trackedOrder(c, t.id);

    await put(
        c.db,
        t.id,
        'orders',
        {
            ...o,
            consent: false
        },
        o.id
    );

    const u = o.memberId
        ? await rec(
            c.db,
            t.id,
            'customers',
            o.memberId
        )
        : (
            await list(
                c.db,
                t.id,
                'customers'
            )
        ).find(
            x =>
                !x.member &&
                o.phone &&
                x.phone === o.phone
        );

    if (u) {
        await put(
            c.db,
            t.id,
            'customers',
            {
                ...u,
                consent: false
            },
            u.id
        );
    }

    await audit(
        c.db,
        t.id,
        null,
        'customer.public_optout',
        o.id
    );

    return { ok: true };
}

// ==========================================
// INVENTÁRIO
// ==========================================

export async function saveStock(
    c,
    update = false
) {
    const t = await manage(
        c,
        'stock',
        managers
    );

    await lockTenant(c.db, t);

    const old = update
        ? await rec(
            c.db,
            t,
            'stock',
            c.params.id
        )
        : null;

    if (update && !old) {
        fail(404, 'Não encontrado');
    }

    const b = {
        ...old,
        ...c.body
    };

    const r = await put(
        c.db,
        t,
        'stock',
        {
            name: str(b.name, 100, 1),
            unit: str(b.unit, 30, 1),
            quantity: integer(b.quantity),
            minimum: integer(b.minimum),
            cost: integer(b.cost ?? 0),
            supplier: str(b.supplier || '', 100)
        },
        old?.id
    );

    await audit(
        c.db,
        t,
        c.user.id,

        update
            ? 'stock.updated'
            : 'stock.created',

        r.id
    );

    return r;
}

// ==========================================
// ELIMINAÇÃO DE INGREDIENTES
// ==========================================

export async function deleteStock(c) {
    const t = await manage(
        c,
        'stock',
        managers
    );

    await lockTenant(c.db, t);

    const id = c.params.id;

    if (!await rec(c.db, t, 'stock', id)) {
        fail(404, 'Não encontrado');
    }

    if (
        (
            await list(c.db, t, 'recipes')
        ).some(
            x => x.ingredients.some(
                i => i.id === id
            )
        )
    ) {
        fail(
            409,
            'Ingrediente utilizado numa receita'
        );
    }

    if (
        (
            await list(c.db, t, 'orders')
        ).some(
            o =>
                !['served', 'cancelled']
                    .includes(o.status) &&

                o.items.some(
                    i => (i.recipe || []).some(
                        r => r.id === id
                    )
                )
        )
    ) {
        fail(
            409,
            'Ingrediente utilizado num pedido aberto'
        );
    }

    if (
        (
            await list(
                c.db,
                t,
                'purchaseOrders'
            )
        ).some(
            o =>
                o.status === 'pending' &&
                o.items.some(i => i.stock === id)
        )
    ) {
        fail(
            409,
            'Ingrediente utilizado numa encomenda pendente'
        );
    }

    await del(c.db, t, 'stock', id);

    await audit(
        c.db,
        t,
        c.user.id,
        'stock.deleted',
        id
    );

    return { ok: true };
}

// ==========================================
// AJUSTES DE INVENTÁRIO
// ==========================================

export async function adjustStock(c) {
    const t = await manage(
        c,
        'stock',
        managers
    );

    await lockTenant(c.db, t);

    const r = await rec(
        c.db,
        t,
        'stock',
        c.params.id
    );

    if (!r) {
        fail(404, 'Não encontrado');
    }

    const delta = integer(
        c.body.delta,
        -1000000,
        1000000
    );

    const reason = str(
        c.body.reason,
        200,
        2
    );

    if (r.quantity + delta < 0) {
        fail(409, 'Stock insuficiente');
    }

    await put(
        c.db,
        t,
        'stock',
        {
            ...r,
            quantity: integer(
                r.quantity + delta
            )
        },
        r.id
    );

    await put(
        c.db,
        t,
        'movements',
        {
            item: r.name,
            delta,
            reason,
            actor: c.user.id
        }
    );

    await audit(
        c.db,
        t,
        c.user.id,
        'stock.adjusted',
        r.id
    );

    return { ok: true };
}

// ==========================================
// RECEITAS E FICHAS TÉCNICAS
// ==========================================

export async function saveRecipe(c) {
    const t = await manage(
        c,
        'stock',
        managers
    );

    const b = c.body;

    await lockTenant(c.db, t);

    const p = await rec(
        c.db,
        t,
        'menu',
        str(b.product, 60, 1)
    );

    if (
        !p ||
        !Array.isArray(b.ingredients) ||
        b.ingredients.length > 50
    ) {
        fail(400, 'Receita inválida');
    }

    const seen = new Set();

    const ingredients = [];

    for (const i of b.ingredients) {
        const s = await rec(
            c.db,
            t,
            'stock',
            str(i.id, 60, 1)
        );

        if (!s || seen.has(s.id)) {
            fail(
                400,
                'Ingrediente inválido ou repetido'
            );
        }

        seen.add(s.id);

        ingredients.push({
            id: s.id,
            qty: integer(i.qty, 1, 1000000)
        });
    }

    const old = (
        await list(c.db, t, 'recipes')
    ).find(
        x => x.product === p.id
    );

    return put(
        c.db,
        t,
        'recipes',
        {
            product: p.id,
            ingredients
        },
        old?.id
    );
}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

export function registerOrderRoutes(route) {
    const definitions = [

        [
            'POST',
            '/api/public/:slug/orders',
            publicOrder
        ],

        [
            'GET',
            '/api/public/:slug/orders/:id',
            trackOrder
        ],

        [
            'POST',
            '/api/public/:slug/orders/:id/optout',
            optout
        ],

        [
            'GET',
            '/api/manage/orders',
            orders
        ],

        [
            'POST',
            '/api/manage/orders',
            staffOrder
        ],

        [
            'GET',
            '/api/manage/kitchen',
            kitchen
        ],

        [
            'POST',
            '/api/manage/order-status/:id',
            orderStatus
        ],

        [
            'GET',
            '/api/manage/stock',
            async c => list(
                c.db,
                await manage(c, 'stock'),
                'stock'
            )
        ],

        [
            'POST',
            '/api/manage/stock',
            c => saveStock(c)
        ],

        [
            'PUT',
            '/api/manage/stock/:id',
            c => saveStock(c, true)
        ],

        [
            'DELETE',
            '/api/manage/stock/:id',
            deleteStock
        ],

        [
            'POST',
            '/api/manage/stock/:id/adjust',
            adjustStock
        ],

        [
            'GET',
            '/api/manage/movements',
            async c => list(
                c.db,
                await manage(c, 'stock'),
                'movements'
            )
        ],

        [
            'GET',
            '/api/manage/recipes',
            async c => list(
                c.db,
                await manage(c, 'stock', managers),
                'recipes'
            )
        ],

        [
            'POST',
            '/api/manage/recipes',
            saveRecipe
        ]

    ];

    for (
        const [method, path, handler]
        of definitions
    ) {
        route(method, path, handler);
    }
}
