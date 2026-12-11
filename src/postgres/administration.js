
import { randomUUID } from 'node:crypto';

import {
    all,
    get,
    run,
    list,
    rec,
    put,
    audit,
    schema
} from './database.js';

import {
    auth,
    platform,
    branchAssignment
} from './security.js';

import { plans, roles } from '../plans.js';

import {
    str,
    email,
    phone,
    integer,
    choice,
    hashPassword,
    fail
} from '../security.js';

// ==========================================
// DINEVO — ADMINISTRAÇÃO POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const tenants = `${schema}.tenants`;
const users = `${schema}.users`;
const sessions = `${schema}.sessions`;
const tokens = `${schema}.account_tokens`;
const permissions = `${schema}.user_permissions`;
const branches = `${schema}.user_branches`;

const staffRoles = Object.keys(roles)
    .filter(r => r !== 'owner');

const DAY = 86400000;

const json = v =>
    typeof v === 'string'
        ? JSON.parse(v)
        : v;

// ==========================================
// SERVIÇOS INTERNOS
// ==========================================

// Todos os controladores devem receber
// o cliente da mesma transacção PostgreSQL.

async function tenantRow(db, id, lock = false) {

    const row = await get(
        db,
        `SELECT *
         FROM ${tenants}
         WHERE id=$1
         ${lock ? ' FOR UPDATE' : ''}`,
        id
    );

    if (!row) {
        fail(404, 'Restaurante não encontrado.');
    }

    return row;
}

async function central(
    c,
    feature = null,
    allowed = ['owner'],
    write = false
) {

    const t = await auth(c, feature, allowed);

    if (await branchAssignment(c.db, c.user)) {

        fail(
            403,
            'Acesso reservado à gestão central.'
        );

    }

    if (write) {

        // Bloquear o restaurante e voltar
        // a verificar as permissões.

        await tenantRow(c.db, t, true);

        await auth(c, feature, allowed);

    }

    return t;
}

async function staffRow(c, t) {

    const u = await get(
        c.db,

        `SELECT *
         FROM ${users}
         WHERE tenant_id=$1
         AND id=$2
         AND role<>'owner'
         FOR UPDATE`,

        t,
        c.params.id
    );

    if (!u) {
        fail(404, 'Colaborador não encontrado.');
    }

    return u;
}

async function staffCount(db, t) {

    return (
        await get(
            db,

            `SELECT count(*) AS n
             FROM ${users}
             WHERE tenant_id=$1
             AND active=1`,

            t
        )
    ).n;
}

async function revoke(
    db,
    u,
    recovery = false
) {

    await run(
        db,

        `DELETE FROM ${sessions}
         WHERE user_id=$1`,

        u
    );

    if (recovery) {

        await run(
            db,

            `DELETE FROM ${tokens}
             WHERE user_id=$1`,

            u
        );

    }
}

// ==========================================
// ADMINISTRAÇÃO DA PLATAFORMA
// ==========================================

export async function overview(c) {

    platform(c);

    return {

        tenants: await all(

            c.db,

            `SELECT
                id,
                slug,
                name,
                plan,
                status,
                paid_until,
                created,
                settings->'trial' AS trial,
                settings->>'requestedPlan'
                    AS "requestedPlan"

             FROM ${tenants}

             ORDER BY created DESC`

        ),

        plans

    };
}

// ==========================================
// CRIAÇÃO DE RESTAURANTES
// ==========================================

export async function createRestaurant(c) {

    platform(c);

    const b = c.body;

    const slug = str(b.slug, 60, 3);

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {

        fail(400, 'Endereço inválido.');

    }

    const name = str(b.name, 100, 2);

    const plan = choice(
        b.plan,
        Object.keys(plans)
    );

    const e = email(b.email);

    const password = hashPassword(b.password);

    const days = integer(
        b.days ?? 30,
        1,
        366
    );

    const t = randomUUID();

    const u = randomUUID();

    const time = Date.now();

    if (

        await get(

            c.db,

            `SELECT id
             FROM ${tenants}
             WHERE slug=$1`,

            slug

        )

        ||

        await get(

            c.db,

            `SELECT id
             FROM ${users}
             WHERE email=$1`,

            e

        )

    ) {

        fail(
            409,
            'Endereço ou email indisponível.'
        );

    }

    try {

        await run(

            c.db,

            `INSERT INTO ${tenants}(
                id,
                slug,
                name,
                plan,
                status,
                paid_until,
                created
             )

             VALUES(
                $1,$2,$3,$4,'active',$5,$6
             )`,

            t,
            slug,
            name,
            plan,
            time + days * DAY,
            time

        );

        await run(

            c.db,

            `INSERT INTO ${users}(
                id,
                tenant_id,
                email,
                name,
                role,
                password,
                active,
                created
             )

             VALUES(
                $1,$2,$3,$4,'owner',$5,1,$6
             )`,

            u,
            t,
            e,
            name,
            password,
            time

        );

    } catch (error) {

        if (error.code === '23505') {

            fail(
                409,
                'Endereço ou email indisponível.'
            );

        }

        throw error;

    }

    await put(

        c.db,
        t,
        'branches',

        {
            name: 'Principal',
            address: ''
        }

    );

    await audit(

        c.db,
        t,
        c.user.id,
        'tenant.created',
        t

    );

    return { id: t };
}

// ==========================================
// SUBSCRIÇÕES E RENOVAÇÕES
// ==========================================

export async function updateSubscription(c) {

    platform(c);

    const t = await tenantRow(
        c.db,
        c.params.id,
        true
    );

    const b = c.body;

    const plan = choice(

        b.plan ?? t.plan,

        Object.keys(plans)

    );

    const status = choice(

        b.status ?? t.status,

        ['active', 'suspended']

    );

    const days = integer(

        b.extendDays ?? 0,

        0,
        366

    );

    // Não permitir planos inferiores
    // aos limites utilizados pelo restaurante.

    if (

        plan !== t.plan

        &&

        (

            (await list(
                c.db,
                t.id,
                'branches'
            )).length > plans[plan].branches

            ||

            await staffCount(
                c.db,
                t.id
            ) > plans[plan].staff

        )

    ) {

        fail(

            409,

            'Reduza os utilizadores activos e as filiais antes de baixar o plano.'

        );

    }

    const paid = days

        ? Math.max(
            t.paid_until || 0,
            Date.now()
        ) + days * DAY

        : t.paid_until;

    if (days) {

        const amount = integer(

            b.amount ?? plans[plan].price,

            0

        );

        const reference = str(

            b.reference || '',

            100

        );

        // Exigir referência para pagamentos
        // registados com valor positivo.

        if (amount > 0 && !reference) {

            fail(

                400,

                'Indique a referência do pagamento registado.'

            );

        }

        // Impedir a reutilização da mesma
        // referência de pagamento.

        if (

            reference

            &&

            (await list(

                c.db,
                t.id,
                'invoices'

            )).some(
                x => x.reference === reference
            )

        ) {

            fail(
                409,
                'Referência já registada.'
            );

        }

        await put(

            c.db,

            t.id,

            'invoices',

            {

                amount,

                reference,

                days,

                plan,

                status: 'recorded',

                paid_until: paid

            }

        );

    }

    await run(

        c.db,

        `UPDATE ${tenants}

         SET
            plan=$1,
            status=$2,
            paid_until=$3,
            settings=$4::jsonb

         WHERE id=$5`,

        plan,

        status,

        paid,

        JSON.stringify(

            days

                ? {
                    ...json(t.settings),
                    trial: false
                }

                : json(t.settings)

        ),

        t.id

    );

    await audit(

        c.db,
        t.id,
        c.user.id,
        'subscription.updated',
        t.id

    );

    return { ok: true };
}

// ==========================================
// HISTÓRICO DE SUBSCRIÇÕES
// ==========================================

export async function platformInvoices(c) {

    platform(c);

    await tenantRow(
        c.db,
        c.params.id
    );

    return list(

        c.db,

        c.params.id,

        'invoices'

    );
}

// ==========================================
// RECUPERAÇÃO ADMINISTRATIVA
// DA CONTA DO PROPRIETÁRIO
// ==========================================

export async function resetOwner(c) {

    platform(c);

    const t = await tenantRow(

        c.db,

        c.params.id,

        true

    );

    const u = await get(

        c.db,

        `SELECT id

         FROM ${users}

         WHERE tenant_id=$1

         AND role='owner'

         ORDER BY created

         LIMIT 1

         FOR UPDATE`,

        t.id

    );

    if (!u) {

        fail(
            404,
            'Proprietário não encontrado.'
        );

    }

    await run(

        c.db,

        `UPDATE ${users}

         SET password=$1

         WHERE id=$2`,

        hashPassword(c.body.password),

        u.id

    );

    await revoke(
        c.db,
        u.id,
        true
    );

    await audit(

        c.db,
        t.id,
        c.user.id,
        'owner.reset',
        u.id

    );

    return { ok: true };
}

// ==========================================
// GESTÃO DE COLABORADORES
// ==========================================

export async function getStaff(c) {

    const t = await central(

        c,

        null,

        ['owner', 'manager']

    );

    const rows = await all(

        c.db,

        `SELECT

            u.id,

            u.email,

            u.name,

            u.role,

            u.active,

            coalesce(b.branch_id,'') AS branch,

            p.features AS permissions

         FROM ${users} u

         LEFT JOIN ${branches} b
            ON b.user_id=u.id

         LEFT JOIN ${permissions} p
            ON p.user_id=u.id

         WHERE u.tenant_id=$1

         ORDER BY u.created,u.id`,

        t

    );

    return rows.map(u => ({

        ...u,

        permissions: json(u.permissions)

    }));
}

// ==========================================
// CRIAÇÃO DE COLABORADORES
// ==========================================

export async function createStaff(c) {

    const t = await central(

        c,

        null,

        ['owner'],

        true

    );

    const b = c.body;

    const role = choice(
        b.role,
        staffRoles
    );

    const e = email(b.email);

    if (

        await staffCount(c.db, t)

        >=

        plans[c.tenant.plan].staff

    ) {

        fail(
            409,
            'Limite de utilizadores.'
        );

    }

    if (

        await get(

            c.db,

            `SELECT id

             FROM ${users}

             WHERE email=$1`,

            e

        )

    ) {

        fail(
            409,
            'Email já utilizado.'
        );

    }

    const u = randomUUID();

    try {

        await run(

            c.db,

            `INSERT INTO ${users}(

                id,
                tenant_id,
                email,
                name,
                role,
                password,
                active,
                created

             )

             VALUES(

                $1,$2,$3,$4,$5,$6,1,$7

             )`,

            u,

            t,

            e,

            str(b.name, 100, 1),

            role,

            hashPassword(b.password),

            Date.now()

        );

    } catch (error) {

        if (error.code === '23505') {

            fail(
                409,
                'Email já utilizado.'
            );

        }

        throw error;

    }

    await audit(

        c.db,
        t,
        c.user.id,
        'staff.created',
        u

    );

    return { id: u };
}

// ==========================================
// ACTUALIZAÇÃO DE COLABORADORES
// ==========================================

export async function updateStaff(c) {

    const t = await central(

        c,
        null,
        ['owner'],
        true

    );

    const u = await staffRow(c, t);

    const b = c.body;

    if (

        b.active !== undefined

        &&

        typeof b.active !== 'boolean'

    ) {

        fail(400, 'Estado inválido.');

    }

    const active =

        b.active === undefined

            ? u.active

            : Number(b.active);

    const role = choice(

        b.role ?? u.role,

        staffRoles

    );

    if (

        active

        &&

        !u.active

        &&

        await staffCount(c.db, t)

            >= plans[c.tenant.plan].staff

    ) {

        fail(
            409,
            'Limite de utilizadores.'
        );

    }

    if (

        role !== u.role

        &&

        await branchAssignment(c.db, u)

    ) {

        fail(

            409,

            'Remova primeiro a atribuição de filial.'

        );

    }

    const changedPassword =

        b.password !== undefined

        &&

        b.password !== '';

    await run(

        c.db,

        `UPDATE ${users}

         SET

            role=$1,

            active=$2,

            password=$3

         WHERE id=$4

         AND tenant_id=$5`,

        role,

        active,

        changedPassword

            ? hashPassword(b.password)

            : u.password,

        u.id,

        t

    );

    if (role !== u.role) {

        await run(

            c.db,

            `DELETE FROM ${permissions}

             WHERE user_id=$1`,

            u.id

        );

    }

    await revoke(

        c.db,

        u.id,

        changedPassword || !active

    );

    await audit(

        c.db,
        t,
        c.user.id,
        'staff.updated',
        u.id

    );

    return { ok: true };
}

// ==========================================
// PERMISSÕES INDIVIDUAIS
// ==========================================

export async function updatePermissions(c) {

    const t = await central(

        c,
        null,
        ['owner'],
        true

    );

    const u = await staffRow(c, t);

    const f = c.body.features;

    if (f === null) {

        await run(

            c.db,

            `DELETE FROM ${permissions}

             WHERE user_id=$1`,

            u.id

        );

    } else {

        // Nunca permitir que o colaborador
        // ultrapasse as permissões da sua função.

        if (

            !Array.isArray(f)

            ||

            f.some(
                x => !roles[u.role].includes(x)
            )

        ) {

            fail(

                400,

                'Permissões incompatíveis com a função.'

            );

        }

        await run(

            c.db,

            `INSERT INTO ${permissions}(

                user_id,

                features

             )

             VALUES($1,$2)

             ON CONFLICT(user_id)

             DO UPDATE SET

                features=EXCLUDED.features`,

            u.id,

            JSON.stringify([...new Set(f)])

        );

    }

    await revoke(c.db, u.id);

    await audit(

        c.db,
        t,
        c.user.id,
        'staff.permissions',
        u.id

    );

    return { ok: true };
}

// ==========================================
// ATRIBUIÇÃO DE FILIAIS
// ==========================================

export async function updateBranch(c) {

    const t = await central(

        c,

        'branches',

        ['owner'],

        true

    );

    const u = await staffRow(c, t);

    const b = c.body.branch;

    if (

        !['waiter', 'cashier', 'kitchen']

            .includes(u.role)

    ) {

        fail(

            400,

            'Seleccione um colaborador de atendimento, caixa ou cozinha.'

        );

    }

    if (

        b !== ''

        &&

        (

            typeof b !== 'string'

            ||

            !await rec(
                c.db,
                t,
                'branches',
                b
            )

        )

    ) {

        fail(400, 'Filial inválida.');

    }

    // Não transferir colaboradores
    // que ainda tenham uma caixa aberta.

    if (

        (await list(

            c.db,

            t,

            'cashRegisters'

        )).some(

            r =>

                r.actor === u.id

                &&

                r.status === 'open'

        )

    ) {

        fail(

            409,

            'Feche a caixa do colaborador antes de alterar a filial.'

        );

    }

    if (b) {

        await run(

            c.db,

            `INSERT INTO ${branches}(

                user_id,

                branch_id

             )

             VALUES($1,$2)

             ON CONFLICT(user_id)

             DO UPDATE SET

                branch_id=EXCLUDED.branch_id`,

            u.id,

            b

        );

    } else {

        await run(

            c.db,

            `DELETE FROM ${branches}

             WHERE user_id=$1`,

            u.id

        );

    }

    await revoke(c.db, u.id);

    await audit(

        c.db,

        t,

        c.user.id,

        'staff.branch',

        u.id

    );

    return { ok: true };
}

// ==========================================
// CONFIGURAÇÕES DO RESTAURANTE
// ==========================================

export async function getSettings(c) {

    await central(

        c,

        null,

        ['owner', 'manager']

    );

    return json(c.tenant.settings);
}

export async function updateSettings(c) {

    const t = await central(

        c,

        null,

        ['owner'],

        true

    );

    const old = json(c.tenant.settings);

    // Configurações disponíveis em todos os planos.

    const permitted = [

        'description',

        'address',

        'phone',

        'color',

        'logo',

        'reviewUrl',

        'hours'

    ];

    // Configurações dependentes da subscrição.

    const featureFields = {

        payments: [

            'mpesa',

            'emola',

            'cardAtCounter'

        ],

        loyalty: [

            'pointsRate'

        ],

        reservations: [

            'reservations'

        ]

    };

    for (

        const [feature, fields]

        of Object.entries(featureFields)

    ) {

        if (

            plans[c.tenant.plan]

                .features.includes(feature)

        ) {

            permitted.push(...fields);

        }

    }

    // Preservar os valores anteriores.
    // Não aceitar alterações a campos internos.

    const b = {

        ...old,

        ...Object.fromEntries(

            Object.entries(c.body)

                .filter(

                    ([k]) => permitted.includes(k)

                )

        )

    };

    const s = {

        ...old,

        description: str(

            b.description || '',

            500

        ),

        address: str(

            b.address || '',

            200

        ),

        phone: phone(b.phone),

        color: str(

            b.color || '#103a30',

            7

        ),

        logo: str(

            b.logo || '',

            400

        ),

        reviewUrl: str(

            b.reviewUrl || '',

            400

        ),

        hours: str(

            b.hours || '',

            200

        )

    };

    if (permitted.includes('mpesa')) {

        Object.assign(s, {

            mpesa: phone(b.mpesa),

            emola: phone(b.emola),

            cardAtCounter: b.cardAtCounter === true

        });

    }

    if (permitted.includes('pointsRate')) {

        s.pointsRate = integer(

            b.pointsRate ?? 1,

            0,

            100

        );

    }

    if (permitted.includes('reservations')) {

        s.reservations =

            b.reservations !== false;

    }

    if (

        !/^#[0-9a-f]{6}$/i.test(s.color)

        ||

        [s.logo, s.reviewUrl].some(

            x => x && !/^https:\/\//i.test(x)

        )

    ) {

        fail(

            400,

            'URL ou cor inválida.'

        );

    }

    await run(

        c.db,

        `UPDATE ${tenants}

         SET settings=$1::jsonb

         WHERE id=$2`,

        JSON.stringify(s),

        t

    );

    await audit(

        c.db,

        t,

        c.user.id,

        'settings.updated'

    );

    return s;
}

// ==========================================
// AUDITORIA E HISTÓRICO FINANCEIRO
// ==========================================

export async function auditHistory(c) {

    const t = await central(c);

    return all(

        c.db,

        `SELECT

            action,

            target,

            actor,

            created

         FROM ${schema}.audit

         WHERE tenant_id=$1

         ORDER BY created DESC

         LIMIT 500`,

        t

    );
}

export async function invoices(c) {

    return list(

        c.db,

        await central(c),

        'invoices'

    );
}

// ==========================================
// REGISTO DAS ROTAS POSTGRESQL
// ==========================================

// Estas rotas serão utilizadas exclusivamente
// pelo futuro router PostgreSQL.
//
// Não registar no router SQLite existente.

export function registerAdministrationRoutes(route) {

    const definitions = [

        [
            'GET',
            '/api/platform',
            overview
        ],

        [
            'POST',
            '/api/platform/tenants',
            createRestaurant
        ],

        [
            'POST',
            '/api/platform/tenants/:id',
            updateSubscription
        ],

        [
            'GET',
            '/api/platform/tenants/:id/invoices',
            platformInvoices
        ],

        [
            'POST',
            '/api/platform/tenants/:id/reset',
            resetOwner
        ],

        [
            'GET',
            '/api/manage/staff',
            getStaff
        ],

        [
            'POST',
            '/api/manage/staff',
            createStaff
        ],

        [
            'POST',
            '/api/manage/staff/:id/permissions',
            updatePermissions
        ],

        [
            'POST',
            '/api/manage/staff/:id',
            updateStaff
        ],

        [
            'POST',
            '/api/manage/staff/:id/branch',
            updateBranch
        ],

        [
            'GET',
            '/api/manage/settings',
            getSettings
        ],

        [
            'PUT',
            '/api/manage/settings',
            updateSettings
        ],

        [
            'GET',
            '/api/manage/audit',
            auditHistory
        ],

        [
            'GET',
            '/api/manage/invoices',
            invoices
        ]

    ];

    for (

        const [method, path, handler]

        of definitions

    ) {

        route(method, path, handler);

    }

}
