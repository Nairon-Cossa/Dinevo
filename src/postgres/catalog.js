
import { randomUUID } from 'node:crypto';

import {
    list,
    rec,
    put,
    del,
    get,
    audit,
    schema
} from './database.js';

import {
    auth,
    publicTenant,
    branchAssignment
} from './security.js';

import {
    str,
    integer,
    choice,
    phone,
    fail
} from '../security.js';

import { plans } from '../plans.js';

import QR from '../vendor/QRCode/index.js';

import EC from '../vendor/QRCode/QRErrorCorrectLevel.js';

// ==========================================
// DINEVO — CATÁLOGO E OPERAÇÕES POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const managers = ['owner', 'manager'];

const operators = [
    ...managers,
    'waiter',
    'cashier'
];

const settings = t =>
    typeof t.settings === 'string'
        ? JSON.parse(t.settings)
        : t.settings;

const now = () => Date.now();

const openOrder = o =>
    o.status !== 'cancelled' &&
    (
        o.status !== 'served' ||
        o.paymentStatus !== 'paid'
    );

// ==========================================
// VALIDAÇÃO DOS MÓDULOS
// ==========================================

const definitions = {

    menu: {

        feature: 'menu',

        validate: b => ({

            name: str(b.name, 100, 1),

            category: str(b.category, 60, 1),

            description: str(
                b.description || '',
                1000
            ),

            price: integer(b.price, 1),

            image: str(b.image || '', 400),

            available: b.available !== false,

            allergens: str(
                b.allergens || '',
                300
            ),

            stock: integer(b.stock ?? 0),

            trackStock: b.trackStock === true,

            branch: str(b.branch || '', 60)

        })

    },

    tables: {

        feature: 'menu',

        validate: b => ({

            name: str(b.name, 50, 1),

            branch: str(b.branch || '', 60),

            active: b.active !== false

        })

    },

    branches: {

        feature: 'branches',

        validate: b => ({

            name: str(b.name, 100, 1),

            address: str(
                b.address || '',
                300
            )

        })

    },

    reservations: {

        feature: 'reservations',

        validate: b => ({

            name: str(b.name, 100, 1),

            phone: phone(b.phone),

            date: str(b.date, 35, 1),

            guests: integer(
                b.guests,
                1,
                100
            ),

            notes: str(b.notes || '', 300),

            status: choice(

                b.status || 'pending',

                [
                    'pending',
                    'confirmed',
                    'seated',
                    'cancelled',
                    'completed'
                ]

            )

        })

    }

};

// ==========================================
// SEGURANÇA E ISOLAMENTO
// ==========================================

// Os controladores devem ser executados
// dentro de uma transacção SERIALIZABLE.
//
// A resposta HTTP só deve ser enviada
// depois da confirmação da transacção.

async function manage(
    c,
    feature,
    allowed
) {

    const t = await auth(
        c,
        feature,
        allowed
    );

    c.branch = await branchAssignment(
        c.db,
        c.user
    );

    return t;

}

async function lockTenant(db, t) {

    if (

        !await get(

            db,

            `SELECT id
             FROM ${schema}.tenants
             WHERE id=$1
             FOR UPDATE`,

            t

        )

    ) {

        fail(
            404,
            'Restaurante indisponível'
        );

    }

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

async function occupied(db, t, table) {

    return (

        await list(
            db,
            t,
            'tableSessions'
        )

    ).some(

        x =>
            x.tableId === table &&
            x.status === 'open'

    ) ||

    (

        await list(
            db,
            t,
            'orders'
        )

    ).some(

        x =>
            x.tableId === table &&
            openOrder(x)

    );

}

// ==========================================
// CRIAÇÃO E ACTUALIZAÇÃO DO CATÁLOGO
// ==========================================

export async function saveCatalog(
    c,
    kind,
    update = false
) {

    const s = definitions[kind];

    const t = await manage(

        c,

        s.feature,

        kind === 'reservations'

            ? [...managers, 'waiter']

            : managers

    );

    await lockTenant(c.db, t);

    const old = update

        ? await rec(
            c.db,
            t,
            kind,
            c.params.id
        )

        : null;

    if (update && !old) {

        fail(404, 'Não encontrado');

    }

    const data = s.validate({

        ...old,

        ...c.body

    });

    // Confirmar que a filial pertence
    // ao restaurante autenticado.

    if (

        data.branch &&

        !await rec(
            c.db,
            t,
            'branches',
            data.branch
        )

    ) {

        fail(400, 'Filial inválida');

    }

    // Validar a origem das fotografias.

    if (data.image) {

        if (
            /^\/media\/[a-f0-9-]{36}$/.test(
                data.image
            )
        ) {

            if (

                !await rec(

                    c.db,

                    t,

                    'images',

                    data.image.slice(7)

                )

            ) {

                fail(400, 'Imagem inválida');

            }

        } else if (

            !/^https:\/\/[^\s]+$/i.test(
                data.image
            )

        ) {

            fail(
                400,
                'Imagem deve usar HTTPS'
            );

        }

    }

    // Respeitar os limites da subscrição.

    if (

        kind === 'branches' &&

        !update &&

        (

            await list(c.db, t, kind)

        ).length >= plans[c.tenant.plan].branches

    ) {

        fail(409, 'Limite de filiais');

    }

    // Não mudar uma mesa ocupada de filial
    // nem desactivá-la durante o serviço.

    if (

        kind === 'tables' &&

        old &&

        (
            data.branch !== old.branch ||
            !data.active
        ) &&

        await occupied(c.db, t, old.id)

    ) {

        fail(
            409,
            'Conclua o serviço da mesa primeiro'
        );

    }

    const r = await put(

        c.db,

        t,

        kind,

        data,

        old?.id

    );

    await audit(

        c.db,

        t,

        c.user.id,

        kind + (
            update ? '.updated' : '.created'
        ),

        r.id

    );

    return r;

}

// ==========================================
// ELIMINAÇÃO DE REGISTOS
// ==========================================

export async function deleteCatalog(c, kind) {

    const t = await manage(

        c,

        definitions[kind].feature,

        managers

    );

    await lockTenant(c.db, t);

    const id = c.params.id;

    if (!await rec(c.db, t, kind, id)) {

        fail(404, 'Não encontrado');

    }

    if (kind === 'branches') {

        fail(

            409,

            'Não é possível eliminar filiais; contacte suporte'

        );

    }

    if (

        kind === 'tables' &&

        await occupied(c.db, t, id)

    ) {

        fail(

            409,

            'Conclua o serviço da mesa primeiro'

        );

    }

    // Proteger produtos utilizados
    // em pedidos ainda abertos.

    if (

        kind === 'menu' &&

        (

            await list(c.db, t, 'orders')

        ).some(

            o =>

                openOrder(o) &&

                o.items.some(
                    i => i.id === id
                )

        )

    ) {

        fail(

            409,

            'Produto utilizado num pedido aberto'

        );

    }

    await del(c.db, t, kind, id);

    await audit(

        c.db,

        t,

        c.user.id,

        kind + '.deleted',

        id

    );

    return { ok: true };

}

// ==========================================
// MODIFICADORES E EXTRAS
// ==========================================

export async function createModifier(c) {

    const t = await manage(
        c,
        'orders',
        managers
    );

    const b = c.body;

    const p = await rec(

        c.db,

        t,

        'menu',

        str(b.product, 60, 1)

    );

    if (

        !p ||

        !Array.isArray(b.options) ||

        !b.options.length ||

        b.options.length > 20

    ) {

        fail(
            400,
            'Grupo de opções inválido.'
        );

    }

    const max = integer(
        b.max,
        1,
        b.options.length
    );

    const min = integer(
        b.min,
        0,
        max
    );

    return put(

        c.db,

        t,

        'modifiers',

        {

            product: p.id,

            name: str(b.name, 60, 1),

            min,

            max,

            active: true,

            options: b.options.map(x => ({

                id: randomUUID(),

                name: str(x.name, 60, 1),

                price: integer(
                    x.price,
                    0,
                    1000000
                )

            }))

        }

    );

}

export async function archiveModifier(c) {

    const t = await manage(
        c,
        'orders',
        managers
    );

    const r = await rec(

        c.db,

        t,

        'modifiers',

        c.params.id

    );

    if (!r) {

        fail(
            404,
            'Grupo não encontrado.'
        );

    }

    return put(

        c.db,

        t,

        'modifiers',

        {
            ...r,
            active: false
        },

        r.id

    );

}

// ==========================================
// CARTA DIGITAL PÚBLICA
// ==========================================

export async function publicMenu(c) {

    const t = await publicTenant(

        c,

        c.params.slug,

        'menu'

    );

    const s = settings(t);

    const features = plans[t.plan].features;

    const id = c.url.searchParams.get('table');

    const tb = id

        ? await rec(
            c.db,
            t.id,
            'tables',
            id
        )

        : null;

    const table = tb?.active ? tb : null;

    // Data comercial em Moçambique, UTC+2.

    const today = new Date(

        now() + 7200000

    ).toISOString().slice(0, 10);

    // Registar visualizações da carta digital.

    await lockTenant(c.db, t.id);

    const v = (

        await list(
            c.db,
            t.id,
            'views'
        )

    ).find(

        x => x.day === today

    );

    await put(

        c.db,

        t.id,

        'views',

        {

            day: today,

            count: (v?.count || 0) + 1

        },

        v?.id

    );

    const items = (

        await list(c.db, t.id, 'menu')

    ).filter(

        x =>

            x.available &&

            (!x.trackStock || x.stock > 0) &&

            (!x.branch || x.branch === table?.branch)

    ).map(

        ({

            id,
            name,
            category,
            description,
            price,
            image,
            allergens,
            branch

        }) => ({

            id,
            name,
            category,
            description,
            price,
            image,
            allergens,
            branch

        })

    );

    const ids = new Set(

        items.map(x => x.id)

    );

    return {

        // Activar somente quando o gateway
        // PostgreSQL estiver implementado.

        onlineCheckout: false,

        restaurant: {

            name: t.name,

            slug: t.slug,

            description: s.description,

            address: s.address,

            phone: s.phone,

            color: s.color,

            logo: s.logo,

            reviewUrl: s.reviewUrl,

            hours: s.hours,

            mpesa: s.mpesa,

            emola: s.emola,

            cardAtCounter: s.cardAtCounter,

            reservations: s.reservations

        },

        features,

        table,

        items,

        modifiers: features.includes('orders')

            ? (

                await list(
                    c.db,
                    t.id,
                    'modifiers'
                )

            ).filter(

                x =>
                    x.active &&
                    ids.has(x.product)

            )

            : [],

        rewards: features.includes('loyalty')

            ? (

                await list(
                    c.db,
                    t.id,
                    'rewards'
                )

            ).filter(x => x.active)

            : []

    };

}

// ==========================================
// RESERVAS PÚBLICAS
// ==========================================

export async function publicReservation(c) {

    const t = await publicTenant(

        c,

        c.params.slug,

        'reservations'

    );

    const b = c.body;

    if (settings(t).reservations === false) {

        fail(403, 'Reservas indisponíveis');

    }

    const date = str(b.date, 35, 1);

    const ph = phone(b.phone);

    if (

        !Number.isFinite(Date.parse(date)) ||

        Date.parse(date) < now()

    ) {

        fail(400, 'Data inválida');

    }

    if (!ph) {

        fail(400, 'Telefone obrigatório');

    }

    const r = await put(

        c.db,

        t.id,

        'reservations',

        {

            name: str(b.name, 100, 1),

            phone: ph,

            date,

            guests: integer(
                b.guests,
                1,
                100
            ),

            notes: str(
                b.notes || '',
                300
            ),

            status: 'pending'

        }

    );

    return {

        id: r.id,

        status: r.status

    };

}

// ==========================================
// CÓDIGOS QR
// ==========================================

export async function qrCode(c) {

    const t = await manage(c, 'menu');

    const tb = await rec(

        c.db,

        t,

        'tables',

        c.params.id

    );

    if (!tb) {

        fail(404, 'Mesa inválida');

    }

    const base = process.env.PUBLIC_URL ||

        (

            process.env.NODE_ENV === 'production'

                ? ''

                : 'http://localhost:3000'

        );

    if (

        !base ||

        (

            process.env.NODE_ENV === 'production' &&

            !base.startsWith('https://')

        )

    ) {

        fail(503, 'Configure PUBLIC_URL');

    }

    const url = new URL(

        `/r/${encodeURIComponent(c.tenant.slug)}`,

        base

    );

    url.searchParams.set('table', tb.id);

    const qr = new QR(-1, EC.M);

    qr.addData(url.href);

    qr.make();

    return {

        url: url.href,

        matrix: qr.modules

    };

}

// ==========================================
// ARMAZENAMENTO PERSISTENTE DE IMAGENS
// ==========================================

export async function uploadImage(c) {

    const t = await manage(
        c,
        'menu',
        managers
    );

    const m =

        /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/

        .exec(

            str(c.body.data, 240000, 10)

        );

    if (!m) {

        fail(
            400,
            'Formato de imagem inválido'
        );

    }

    const bytes = Buffer.from(
        m[2],
        'base64'
    );

    const valid = m[1] === 'jpeg'

        ? bytes[0] === 255 &&
          bytes[1] === 216 &&
          bytes[2] === 255

        : m[1] === 'png'

            ? bytes.subarray(0, 8).equals(

                Buffer.from([
                    137, 80, 78, 71,
                    13, 10, 26, 10
                ])

            )

            : bytes.subarray(0, 4).toString() === 'RIFF' &&

              bytes.subarray(8, 12).toString() === 'WEBP';

    if (

        !valid ||

        bytes.length > 170000 ||

        bytes.toString('base64') !== m[2]

    ) {

        fail(

            400,

            'Imagem inválida ou demasiado grande'

        );

    }

    const r = await put(

        c.db,

        t,

        'images',

        {

            type: m[1],

            base64: m[2]

        }

    );

    await audit(

        c.db,

        t,

        c.user.id,

        'image.uploaded',

        r.id

    );

    return {

        url: '/media/' + r.id

    };

}

// O futuro servidor PostgreSQL utilizará
// esta função para servir os ficheiros.

export async function readMedia(db, id) {

    if (!/^[a-f0-9-]{36}$/.test(id)) {

        fail(404, 'Imagem indisponível');

    }

    const r = await get(

        db,

        `SELECT r.data

         FROM ${schema}.records r

         JOIN ${schema}.tenants t
            ON t.id=r.tenant_id

         WHERE r.id=$1

         AND r.kind='images'

         AND t.status='active'

         AND (

            t.paid_until IS NULL

            OR t.paid_until=0

            OR t.paid_until>$2

         )`,

        id,

        now()

    );

    const m = typeof r?.data === 'string'

        ? JSON.parse(r.data)

        : r?.data;

    if (

        !m ||

        !['jpeg', 'png', 'webp'].includes(m.type)

    ) {

        fail(404, 'Imagem indisponível');

    }

    return {

        contentType: 'image/' + m.type,

        bytes: Buffer.from(
            m.base64,
            'base64'
        )

    };

}

// ==========================================
// SESSÕES DE MESA
// ==========================================

export async function attachSession(
    db,
    t,
    table
) {

    return (

        await list(
            db,
            t,
            'tableSessions'
        )

    ).find(

        x =>

            x.tableId === table.id &&

            x.status === 'open'

    ) ||

    put(

        db,

        t,

        'tableSessions',

        {

            tableId: table.id,

            table: table.name,

            branch: table.branch || '',

            status: 'open',

            openedAt: now()

        }

    );

}

// ==========================================
// ABRIR MESA
// ==========================================

export async function openTable(c) {

    const t = await manage(

        c,

        'orders',

        operators

    );

    await lockTenant(c.db, t);

    const table = await checkBranch(

        c,

        t,

        await rec(

            c.db,

            t,

            'tables',

            c.params.id

        )

    );

    if (!table.active) {

        fail(404, 'Mesa indisponível');

    }

    return attachSession(

        c.db,

        t,

        table

    );

}

// ==========================================
// FECHAR MESA
// ==========================================

export async function closeTable(c) {

    const t = await manage(

        c,

        'orders',

        operators

    );

    await lockTenant(c.db, t);

    const s = await checkBranch(

        c,

        t,

        (

            await list(
                c.db,
                t,
                'tableSessions'
            )

        ).find(

            x =>

                x.tableId === c.params.id &&

                x.status === 'open'

        )

    );

    if (

        (

            await list(c.db, t, 'orders')

        ).some(

            x =>

                x.tableId === s.tableId &&

                openOrder(x)

        )

    ) {

        fail(

            409,

            'Conclua o serviço e os pagamentos antes de fechar a mesa.'

        );

    }

    await put(

        c.db,

        t,

        'tableSessions',

        {

            ...s,

            status: 'closed',

            closedAt: now()

        },

        s.id

    );

    await audit(

        c.db,

        t,

        c.user.id,

        'table.closed',

        s.id

    );

    return { ok: true };

}

// ==========================================
// TRANSFERÊNCIA ENTRE MESAS
// ==========================================

export async function transferTable(c) {

    const t = await manage(

        c,

        'orders',

        managers

    );

    await lockTenant(c.db, t);

    const s = (

        await list(
            c.db,
            t,
            'tableSessions'
        )

    ).find(

        x =>

            x.tableId === c.params.id &&

            x.status === 'open'

    );

    const dest = await rec(

        c.db,

        t,

        'tables',

        str(c.body.table, 60, 1)

    );

    if (

        !s ||

        !dest?.active ||

        dest.id === s.tableId ||

        (dest.branch || '') !== s.branch

    ) {

        fail(
            400,
            'Mesa de destino inválida'
        );

    }

    if (

        await occupied(
            c.db,
            t,
            dest.id
        )

    ) {

        fail(
            409,
            'Mesa de destino ocupada'
        );

    }

    // Transferir pedidos da sessão actual.

    for (

        const o of (

            await list(
                c.db,
                t,
                'orders'
            )

        ).filter(

            x => x.sessionId === s.id

        )

    ) {

        await put(

            c.db,

            t,

            'orders',

            {

                ...o,

                table: dest.name,

                tableId: dest.id

            },

            o.id

        );

    }

    // Transferir chamadas de atendimento.

    for (

        const r of (

            await list(
                c.db,
                t,
                'service'
            )

        ).filter(

            x =>

                x.tableId === s.tableId &&

                x.status === 'open'

        )

    ) {

        await put(

            c.db,

            t,

            'service',

            {

                ...r,

                table: dest.name,

                tableId: dest.id

            },

            r.id

        );

    }

    // Preservar a identidade da sessão.

    await put(

        c.db,

        t,

        'tableSessions',

        {

            ...s,

            table: dest.name,

            tableId: dest.id

        },

        s.id

    );

    await audit(

        c.db,

        t,

        c.user.id,

        'table.transferred',

        s.id

    );

    return { ok: true };

}

// ==========================================
// PAINEL OPERACIONAL DE MESAS
// ==========================================

export async function tableBoard(c) {

    const t = await manage(c, 'orders');

    const orders = await list(
        c.db,
        t,
        'orders'
    );

    const sessions = (

        await list(
            c.db,
            t,
            'tableSessions'
        )

    ).filter(x => x.status === 'open');

    const calls = (

        await list(
            c.db,
            t,
            'service'
        )

    ).filter(x => x.status === 'open');

    const branches = await list(
        c.db,
        t,
        'branches'
    );

    return (

        await scoped(

            c,

            t,

            await list(
                c.db,
                t,
                'tables'
            )

        )

    ).filter(

        x => x.active

    ).map(table => {

        const session = sessions.find(

            x => x.tableId === table.id

        );

        const os = orders.filter(

            x =>

                x.tableId === table.id &&

                x.status !== 'cancelled' &&

                (

                    session

                        ? x.sessionId === session.id ||

                          (
                              !x.sessionId &&
                              openOrder(x)
                          )

                        : openOrder(x)

                )

        );

        return {

            id: table.id,

            name: table.name,

            branch: branches.find(

                x => x.id === table.branch

            )?.name || '',

            sessionId: session?.id || '',

            openedAt: session?.openedAt || null,

            orders: os.map(

                ({

                    id,
                    number,
                    total,
                    status,
                    paymentStatus,
                    items

                }) => ({

                    id,
                    number,
                    total,
                    status,
                    paymentStatus,

                    items: items.map(

                        ({
                            id,
                            name,
                            qty,
                            price
                        }) => ({

                            id,
                            name,
                            qty,
                            price

                        })

                    )

                })

            ),

            due: os.filter(

                x => x.paymentStatus !== 'paid'

            ).reduce(

                (s, x) => s + x.total,

                0

            ),

            calls: calls.filter(

                x => x.tableId === table.id

            ).map(

                ({ id, type }) => ({
                    id,
                    type
                })

            )

        };

    });

}

// ==========================================
// CHAMADAS DE ATENDIMENTO
// ==========================================

export async function publicService(c) {

    const t = await publicTenant(

        c,

        c.params.slug,

        'service'

    );

    await lockTenant(c.db, t.id);

    const tb = await rec(

        c.db,

        t.id,

        'tables',

        str(c.body.table, 60, 1)

    );

    if (!tb?.active) {

        fail(400, 'Mesa inválida');

    }

    const type = choice(

        c.body.type,

        ['waiter', 'bill']

    );

    // Não duplicar chamadas abertas.

    if (

        (

            await list(
                c.db,
                t.id,
                'service'
            )

        ).some(

            x =>

                x.tableId === tb.id &&

                x.type === type &&

                x.status === 'open'

        )

    ) {

        fail(409, 'Pedido já aberto');

    }

    return put(

        c.db,

        t.id,

        'service',

        {

            table: tb.name,

            tableId: tb.id,

            type,

            status: 'open'

        }

    );

}

export async function finishService(c) {

    const t = await manage(c, 'service');

    const r = await checkBranch(

        c,

        t,

        await rec(

            c.db,

            t,

            'service',

            c.params.id

        )

    );

    await put(

        c.db,

        t,

        'service',

        {

            ...r,

            status: 'done'

        },

        r.id

    );

    await audit(

        c.db,

        t,

        c.user.id,

        'service.done',

        r.id

    );

    return { ok: true };

}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

export function registerCatalogRoutes(route) {

    for (

        const [kind, s]

        of Object.entries(definitions)

    ) {

        const p = '/api/manage/' + kind;

        route(

            'GET',

            p,

            async c => list(

                c.db,

                await manage(c, s.feature),

                kind

            )

        );

        route(

            'POST',

            p,

            c => saveCatalog(c, kind)

        );

        route(

            'PUT',

            p + '/:id',

            c => saveCatalog(c, kind, true)

        );

        route(

            'DELETE',

            p + '/:id',

            c => deleteCatalog(c, kind)

        );

    }

    route(

        'GET',

        '/api/manage/branch-options',

        async c => list(

            c.db,

            await manage(c, 'menu'),

            'branches'

        )

    );

    route(

        'GET',

        '/api/manage/modifiers',

        async c => list(

            c.db,

            await manage(c, 'orders', managers),

            'modifiers'

        )

    );

    route(

        'POST',

        '/api/manage/modifiers',

        createModifier

    );

    route(

        'POST',

        '/api/manage/modifiers/:id/archive',

        archiveModifier

    );

    route(

        'GET',

        '/api/manage/qr/:id',

        qrCode

    );

    route(

        'POST',

        '/api/manage/images',

        uploadImage

    );

    route(

        'GET',

        '/api/public/:slug/menu',

        publicMenu

    );

    route(

        'POST',

        '/api/public/:slug/reservations',

        publicReservation

    );

    route(

        'POST',

        '/api/public/:slug/service',

        publicService

    );

    route(

        'GET',

        '/api/manage/service',

        async c => {

            const t = await manage(
                c,
                'service'
            );

            return scoped(

                c,

                t,

                await list(
                    c.db,
                    t,
                    'service'
                )

            );

        }

    );

    route(

        'POST',

        '/api/manage/service/:id',

        finishService

    );

    route(

        'GET',

        '/api/manage/pos-tables',

        async c => {

            const t = await manage(
                c,
                'orders'
            );

            return scoped(

                c,

                t,

                await list(
                    c.db,
                    t,
                    'tables'
                )

            );

        }

    );

    route(

        'GET',

        '/api/manage/table-board',

        tableBoard

    );

    route(

        'POST',

        '/api/manage/table-board/:id/open',

        openTable

    );

    route(

        'POST',

        '/api/manage/table-board/:id/close',

        closeTable

    );

    route(

        'POST',

        '/api/manage/table-board/:id/transfer',

        transferTable

    );

}
