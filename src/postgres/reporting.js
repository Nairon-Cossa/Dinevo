
import {
    get, all, list, rec,
    put, schema
} from './database.js';

import {
    auth,
    canFeature,
    branchAssignment
} from './security.js';

import { day } from './finance.js';

import { fail } from '../security.js';

// ==========================================
// DINEVO — INTELIGÊNCIA E INDICADORES
// Powered by Angels Path Agency
// ==========================================

const managers = ['owner', 'manager'];

const staffRoles = [
    ...managers,
    'cashier',
    'waiter',
    'kitchen'
];

const DAY = 86400000;
const now = () => Date.now();

const sum = (rows, fn) =>
    rows.reduce((n, x) => n + fn(x), 0);

const paid = orders =>
    orders.filter(
        o =>
            o.paymentStatus === 'paid' &&
            o.status !== 'cancelled'
    );

async function manage(c, feature, roles) {
    const t = await auth(c, feature, roles);

    c.branch = await branchAssignment(
        c.db, c.user
    );

    return t;
}

async function lockTenant(db, t) {
    if (!await get(
        db,
        `SELECT id
         FROM ${schema}.tenants
         WHERE id=$1
         FOR UPDATE`,
        t
    )) {
        fail(404, 'Restaurante indisponível.');
    }
}

async function permitted(c, feature) {
    return canFeature(
        c.db,
        c.user,
        c.tenant,
        feature
    );
}

async function permittedList(c, t, feature, kind) {
    return await permitted(c, feature)
        ? list(c.db, t, kind)
        : [];
}

async function scoped(c, t, rows) {
    if (!c.branch) return rows;

    const tables = new Map(
        (
            await list(c.db, t, 'tables')
        ).map(x => [x.id, x.branch || ''])
    );

    return rows.filter(
        r =>
            (
                r.branch ||
                tables.get(r.tableId) ||
                ''
            ) === c.branch
    );
}

// ==========================================
// PERÍODOS DE ANÁLISE
// ==========================================

function validDate(value) {
    return (
        typeof value === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(
            value + 'T00:00:00Z'
        ).toISOString().slice(0, 10) === value
    );
}

function period(c) {
    const from =
        c.url.searchParams.get('from') ||
        day(now() - 29 * DAY);

    const to =
        c.url.searchParams.get('to') ||
        day(now());

    if (
        !validDate(from) ||
        !validDate(to) ||
        from > to ||
        Date.parse(to) - Date.parse(from)
            > 365 * DAY
    ) {
        fail(400, 'Período inválido.');
    }

    return { from, to };
}

// ==========================================
// DASHBOARD E INDICADORES DE VENDAS
// ==========================================

export async function insights(c) {
    const t = await manage(c, 'insights');

    const { from, to } = period(c);

    const today = day(now());

    const orders = await permittedList(
        c, t, 'orders', 'orders'
    );

    const sales = paid(orders);

    const products = await list(
        c.db, t, 'menu'
    );

    const views = await list(
        c.db, t, 'views'
    );

    const customers = await permittedList(
        c, t, 'loyalty', 'customers'
    );

    const stock = await permittedList(
        c, t, 'stock', 'stock'
    );

    const inside = d =>
        d >= from && d <= to;

    const selected = sales.filter(
        o => inside(day(o.paidAt || o.updated))
    );

    const daily = new Map();
    const top = new Map();
    const methods = new Map();

    // Incluir dias sem vendas.

    for (
        let timestamp = Date.parse(from);
        timestamp <= Date.parse(to);
        timestamp += DAY
    ) {
        daily.set(
            new Date(timestamp)
                .toISOString()
                .slice(0, 10),
            0
        );
    }

    for (const o of selected) {
        const d = day(o.paidAt || o.updated);

        daily.set(
            d,
            (daily.get(d) || 0) + o.total
        );

        const parts = o.paymentParts || [{
            method: o.method,
            amount: o.total
        }];

        for (const p of parts) {
            methods.set(
                p.method,
                (methods.get(p.method) || 0) +
                    p.amount
            );
        }

        for (const i of o.items || []) {
            top.set(
                i.name,
                (top.get(i.name) || 0) + i.qty
            );
        }
    }

    const refunds = sum(
        (
            await permittedList(
                c, t, 'payments', 'refunds'
            )
        ).filter(x => inside(day(x.at))),
        x => x.amount
    );

    const periodRevenue = sum(
        selected, x => x.total
    );

    return {
        from,
        to,
        refunds,

        netRevenue:
            periodRevenue - refunds,

        revenue: sum(sales, x => x.total),

        periodRevenue,

        average: selected.length
            ? Math.round(
                periodRevenue / selected.length
            )
            : 0,

        today: sum(
            sales.filter(
                o => day(o.paidAt || o.updated) === today
            ),
            o => o.total
        ),

        orders: orders.length,
        paid: sales.length,
        customers: customers.length,
        menu: products.length,

        views: sum(
            views, x => x.count || 0
        ),

        daily: [...daily.entries()],

        top: [...top.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10),

        methods: [...methods.entries()],

        lowStock: stock.filter(
            x => x.quantity <= x.minimum
        ).length
    };
}

// ==========================================
// INDICADORES AVANÇADOS POR FILIAL
// ==========================================

export async function advanced(c) {
    const t = await manage(
        c, 'advanced', ['owner']
    );

    const sales = paid(
        await list(c.db, t, 'orders')
    );

    const branches = await list(
        c.db, t, 'branches'
    );

    const byBranch = branches.map(b => {
        const orders = sales.filter(
            o => o.branch === b.id
        );

        return {
            name: b.name,
            orders: orders.length,
            revenue: sum(orders, o => o.total)
        };
    });

    const known = new Set(
        branches.map(b => b.id)
    );

    const other = sales.filter(
        o => !known.has(o.branch)
    );

    byBranch.push({
        name: 'Sem filial / takeaway',
        orders: other.length,
        revenue: sum(other, o => o.total)
    });

    const actors = await all(
        c.db,
        `SELECT
            u.name,
            a.action,
            count(*) AS n
         FROM ${schema}.audit a
         JOIN ${schema}.users u
            ON u.id=a.actor
         WHERE a.tenant_id=$1
         AND u.tenant_id=$1
         AND a.action IN (
            'order.created',
            'order.served',
            'payment.manual_confirmed'
         )
         GROUP BY u.name, a.action
         ORDER BY n DESC`,
        t
    );

    return {
        byBranch,
        actors
    };
}

// ==========================================
// NOTIFICAÇÕES OPERACIONAIS
// ==========================================

export async function notifications(c) {
    const t = await manage(c, null);

    const out = [];

    const canOrders = await permitted(c, 'orders');
    const canKitchen = await permitted(c, 'kitchen');

    const add = (label, rows, path) => {
        if (rows.length) {
            out.push({
                label,
                count: rows.length,
                path
            });
        }
    };

    if (canOrders || canKitchen) {
        const orders = await scoped(
            c,
            t,
            await list(c.db, t, 'orders')
        );

        add(
            'Pedidos por aceitar',
            orders.filter(x => x.status === 'new'),
            canKitchen ? 'kitchen' : 'orders'
        );

        if (canOrders) {
            add(
                'Pedidos prontos a servir',
                orders.filter(x => x.status === 'ready'),
                'table-board'
            );
        }
    }

    if (await permitted(c, 'service')) {
        const calls = await scoped(
            c,
            t,
            await list(c.db, t, 'service')
        );

        add(
            'Chamadas das mesas',
            calls.filter(x => x.status === 'open'),
            'service'
        );
    }

    if (await permitted(c, 'reservations')) {
        add(
            'Reservas por confirmar',
            (
                await list(
                    c.db, t, 'reservations'
                )
            ).filter(x => x.status === 'pending'),
            'reservations'
        );
    }

    if (
        await permitted(c, 'stock') &&
        managers.includes(c.user.role)
    ) {
        add(
            'Artigos com stock baixo',
            (
                await list(c.db, t, 'stock')
            ).filter(
                x => x.quantity <= x.minimum
            ),
            'stock'
        );
    }

    return out;
}

// ==========================================
// CONTROLO OPERACIONAL
// ==========================================

export async function control(c) {
    const t = await manage(
        c, 'insights', managers
    );

    const alerts = [];

    if (
        !['professional', 'premium', 'enterprise']
            .includes(c.tenant.plan)
    ) {
        return { alerts };
    }

    const orders = await permittedList(
        c, t, 'orders', 'orders'
    );

    const stock = await permittedList(
        c, t, 'stock', 'stock'
    );

    const feedback = await permittedList(
        c, t, 'loyalty', 'feedback'
    );

    const add = (title, detail) =>
        alerts.push({
            title,
            detail,
            severity: 'review'
        });

    const cutoff = now() - 7 * DAY;

    const cancelled = orders.filter(
        x =>
            x.status === 'cancelled' &&
            x.updated >= cutoff
    );

    if (cancelled.length) {
        add(
            'Cancelamentos nos últimos 7 dias',
            String(cancelled.length)
        );
    }

    for (
        const x of stock.filter(
            x => x.quantity <= x.minimum
        )
    ) {
        add(
            'Stock baixo: ' + x.name,
            `${x.quantity} ${x.unit}`
        );
    }

    for (
        const x of feedback.filter(
            x => x.rating <= 2 && !x.resolvedAt
        )
    ) {
        add(
            'Avaliação por responder',
            x.comment || 'Cliente insatisfeito'
        );
    }

    for (
        const x of orders.filter(
            x =>
                x.status === 'ready' &&
                x.updated < now() - 15 * 60000
        )
    ) {
        add(
            'Pedido pronto há mais de 15 minutos',
            x.table || x.number
        );
    }

    return { alerts };
}

// ==========================================
// INTELIGÊNCIA DE GESTÃO
// PREVISÕES BASEADAS EM DADOS REAIS
// ==========================================

export async function intelligence(c) {
    const t = await manage(c, 'ai', managers);

    if (!await permitted(c, 'orders')) {
        return {
            tips: [],
            forecast: [],
            sufficient: false
        };
    }

    const sales = paid(
        await list(c.db, t, 'orders')
    );

    const today = day(now());
    const days = new Map();

    for (const o of sales) {
        const k = day(o.paidAt || o.updated);

        const net =
            o.total -
            (o.refundAmount ?? (o.refund ? o.total : 0));

        days.set(
            k,
            (days.get(k) || 0) + net
        );
    }

    const customers = (
        await permittedList(
            c, t, 'loyalty', 'customers'
        )
    ).filter(x => x.visits > 0);

    const stock = await permittedList(
        c, t, 'stock', 'stock'
    );

    const first = customers.filter(
        x => x.visits === 1
    );

    const inactive = customers.filter(
        x => x.lastVisit < now() - 30 * DAY
    );

    const low = stock.filter(
        x => x.quantity <= x.minimum
    );

    const tips = [];

    if (first.length) {
        tips.push(
            `${first.length} clientes identificados compraram num único dia. Experimente uma oferta de regresso.`
        );
    }

    if (inactive.length) {
        tips.push(
            `${inactive.length} clientes não regressam há pelo menos 30 dias. Reveja as campanhas autorizadas.`
        );
    }

    if (low.length) {
        tips.push(
            `${low.length} artigos atingiram o stock mínimo. Reveja as necessidades de compra.`
        );
    }

    const firstDate = [...days.keys()].sort()[0];

    const sufficient = !!(
        firstDate &&
        Date.parse(today) - Date.parse(firstDate)
            >= 28 * DAY &&
        days.size >= 14
    );

    const forecast = [];

    if (sufficient) {
        for (let i = 1; i <= 7; i++) {
            const date = day(now() + i * DAY);

            const weekday = new Date(
                date + 'T00:00:00Z'
            ).getUTCDay();

            const history = [];

            for (let j = 1; j <= 28; j++) {
                const k = day(now() - j * DAY);

                if (
                    new Date(k + 'T00:00:00Z')
                        .getUTCDay() === weekday
                ) {
                    history.push(days.get(k) || 0);
                }
            }

            forecast.push({
                date,

                estimated: Math.round(
                    sum(history, x => x) /
                    history.length
                ),

                samples: history.length
            });
        }
    }

    return {
        tips,
        forecast,
        sufficient
    };
}

// ==========================================
// GESTÃO DE HORÁRIOS DOS COLABORADORES
// ==========================================

async function activeStaff(db, t) {
    return all(
        db,
        `SELECT id, name, role
         FROM ${schema}.users
         WHERE tenant_id=$1 AND active=1
         ORDER BY name`,
        t
    );
}

export async function workforce(c) {
    const t = await manage(
        c, 'orders', managers
    );

    return {
        staff: await activeStaff(c.db, t),

        schedule: await list(
            c.db, t, 'schedule'
        ),

        shifts: await list(
            c.db, t, 'shifts'
        )
    };
}

export async function createSchedule(c) {
    const t = await manage(
        c, 'orders', managers
    );

    await lockTenant(c.db, t);

    const b = c.body;

    const u = (
        await activeStaff(c.db, t)
    ).find(x => x.id === b.actor);

    const start = Date.parse(b.start);
    const end = Date.parse(b.end);

    if (
        !u ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        end <= start ||
        end - start > DAY
    ) {
        fail(400, 'Turno inválido.');
    }

    if (
        (
            await list(c.db, t, 'schedule')
        ).some(
            x =>
                x.actor === u.id &&
                x.start < end &&
                x.end > start
        )
    ) {
        fail(409, 'Existe um turno sobreposto.');
    }

    return put(
        c.db,
        t,
        'schedule',
        {
            actor: u.id,
            name: u.name,
            start,
            end
        }
    );
}

// ==========================================
// REGISTO DE ENTRADA E SAÍDA
// ==========================================

async function shiftTenant(c) {
    const t = await manage(c, null, staffRoles);

    // Preservar a política de acesso original
    // dos colaboradores restritos por filial.

    if (c.branch) {
        fail(
            403,
            'Acesso reservado à gestão central.'
        );
    }

    return t;
}

export async function shifts(c) {
    const t = await shiftTenant(c);

    return (
        await list(c.db, t, 'shifts')
    ).filter(
        x =>
            managers.includes(c.user.role) ||
            x.actor === c.user.id
    );
}

export async function openShift(c) {
    const t = await shiftTenant(c);

    await lockTenant(c.db, t);

    const old = (
        await list(c.db, t, 'shifts')
    ).find(
        x =>
            x.actor === c.user.id &&
            x.status === 'open'
    );

    if (old) {
        fail(409, 'Já tem um turno aberto.');
    }

    return put(
        c.db,
        t,
        'shifts',
        {
            actor: c.user.id,
            name: c.user.name,
            status: 'open',
            started: now()
        }
    );
}

export async function closeShift(c) {
    const t = await shiftTenant(c);

    await lockTenant(c.db, t);

    const s = await rec(
        c.db, t, 'shifts', c.params.id
    );

    if (
        !s ||
        s.actor !== c.user.id ||
        s.status !== 'open'
    ) {
        fail(404, 'Turno indisponível.');
    }

    return put(
        c.db,
        t,
        'shifts',
        {
            ...s,
            status: 'closed',
            ended: now()
        },
        s.id
    );
}

// ==========================================
// REGISTO DAS ROTAS
// ==========================================

export function registerReportingRoutes(route) {
    const p = '/api/manage';

    const definitions = [
        ['GET', p+'/insights', insights],
        ['GET', p+'/advanced', advanced],
        ['GET', p+'/notifications', notifications],
        ['GET', p+'/control', control],
        ['GET', p+'/intelligence', intelligence],
        ['GET', p+'/workforce', workforce],
        ['POST', p+'/workforce', createSchedule],
        ['GET', p+'/shifts', shifts],
        ['POST', p+'/shifts', openShift],
        ['POST', p+'/shifts/:id/close', closeShift]
    ];

    for (const [method, path, handler] of definitions) {
        route(method, path, handler);
    }
}
