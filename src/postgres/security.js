
import {
    randomBytes,
    randomUUID,
    createHash,
    createCipheriv,
    createDecipheriv,
    timingSafeEqual
} from 'node:crypto';

import {
    get,
    run,
    audit,
    schema
} from './database.js';

import {
    plans,
    roles,
    active
} from '../plans.js';

import {
    fail,
    str,
    email,
    choice,
    hashPassword,
    verifyPassword,
    digest,
    token,
    cookie
} from '../security.js';

import {
    base32,
    totp
} from '../services/mfa.js';

// ==========================================
// DINEVO — SEGURANÇA POSTGRESQL
// Powered by Angels Path Agency
// ==========================================

const now = () => Date.now();

const users = `${schema}.users`;
const tenants = `${schema}.tenants`;
const sessions = `${schema}.sessions`;
const mfa = `${schema}.user_mfa`;
const recovery = `${schema}.mfa_recovery`;
const permissions = `${schema}.user_permissions`;
const branches = `${schema}.user_branches`;

const branchFeatures = [
    'orders',
    'kitchen',
    'payments',
    'service'
];

// ==========================================
// SESSÕES E AUTENTICAÇÃO
// ==========================================

// Todas as operações de escrita devem receber
// o cliente de uma transacção PostgreSQL.
//
// O cookie de sessão deve ser enviado apenas
// depois da confirmação da transacção.

export function sessionCookie(session) {

    return `dinevo=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${session ? 43200 : 0}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

}

export async function createSession(
    db,
    userId
) {

    const session = token();

    await run(

        db,

        `INSERT INTO ${sessions} (
            token,
            user_id,
            expires
        )

        VALUES ($1,$2,$3)`,

        digest(session),

        userId,

        now() + 43200000

    );

    return session;

}

export async function userFor(
    db,
    req
) {

    const t = cookie(req);

    if (!t) return null;

    return (

        await get(

            db,

            `SELECT
                u.id,
                u.tenant_id,
                u.email,
                u.name,
                u.role

             FROM ${sessions} s

             JOIN ${users} u
             ON u.id = s.user_id

             WHERE s.token = $1

             AND s.expires > $2

             AND u.active = 1`,

            digest(t),

            now()

        )

    ) || null;

}

export async function logout(
    db,
    req
) {

    const t = cookie(req);

    if (t) {

        await run(

            db,

            `DELETE FROM ${sessions}
             WHERE token = $1`,

            digest(t)

        );

    }

    return { ok: true };

}

// ==========================================
// PERMISSÕES POR FILIAL
// ==========================================

export async function branchAssignment(
    db,
    u
) {

    if (!u?.id) return '';

    return (

        await get(

            db,

            `SELECT branch_id
             FROM ${branches}
             WHERE user_id = $1`,

            u.id

        )

    )?.branch_id || '';

}

const branchRoutes = [

    /^\/api\/manage\/(orders|kitchen|payments|service|pos-tables|table-board|notifications|cash-register)$/,

    /^\/api\/manage\/(payments|order-status|service)\/[^/]+$/,

    /^\/api\/manage\/table-board\/[^/]+\/(open|close)$/,

    /^\/api\/manage\/cash-register\/(open|close|movement)$/

];

export async function enforceBranchRoute(c) {

    c.branch = await branchAssignment(

        c.db,

        c.user

    );

    if (

        c.branch &&

        c.url.pathname.startsWith('/api/manage/') &&

        !branchRoutes.some(
            pattern => pattern.test(c.url.pathname)
        )

    ) {

        fail(
            403,
            'Acesso reservado à gestão central.'
        );

    }

}

// ==========================================
// SUBSCRIÇÕES E PERMISSÕES
// ==========================================

export async function canFeature(
    db,
    u,
    t,
    feature
) {

    if (

        !plans[t?.plan]?.features.includes(feature) ||

        !roles[u?.role]?.some(
            x => x === '*' || x === feature
        )

    ) {

        return false;

    }

    if (

        await branchAssignment(db, u) &&

        !branchFeatures.includes(feature)

    ) {

        return false;

    }

    if (u.role === 'owner') {

        return true;

    }

    const override = await get(

        db,

        `SELECT features
         FROM ${permissions}
         WHERE user_id = $1`,

        u.id

    );

    return (

        !override ||

        JSON.parse(
            override.features
        ).includes(feature)

    );

}

// Validar o restaurante, a subscrição
// e a função do utilizador.

export async function auth(
    c,
    feature,
    allowed
) {

    const u = c.user;

    if (!u) {

        fail(401, 'Inicie sessão');

    }

    if (u.role === 'platform') {

        fail(403, 'Conta da plataforma');

    }

    const t = await get(

        c.db,

        `SELECT *
         FROM ${tenants}
         WHERE id = $1`,

        u.tenant_id

    );

    if (!active(t)) {

        fail(403, 'Subscrição inactiva');

    }

    if (

        feature &&

        !await canFeature(
            c.db,
            u,
            t,
            feature
        )

    ) {

        fail(
            403,
            'Não incluído no plano ou na função'
        );

    }

    if (
        allowed &&
        !allowed.includes(u.role)
    ) {

        fail(
            403,
            'Permissão insuficiente'
        );

    }

    c.tenant = t;

    return t.id;

}

// Administração exclusiva da plataforma.

export function platform(c) {

    if (c.user?.role !== 'platform') {

        fail(
            403,
            'Acesso reservado à plataforma'
        );

    }

}

// Acesso público ao restaurante.

export async function publicTenant(
    c,
    slug,
    feature
) {

    const t = await get(

        c.db,

        `SELECT *
         FROM ${tenants}
         WHERE slug = $1`,

        slug

    );

    if (!active(t)) {

        fail(
            404,
            'Restaurante indisponível'
        );

    }

    if (

        feature &&

        !plans[t.plan]?.features.includes(feature)

    ) {

        fail(
            403,
            'Serviço indisponível'
        );

    }

    return t;

}

// ==========================================
// INFORMAÇÕES DA CONTA
// ==========================================

export async function account(
    db,
    u
) {

    if (!u) {

        fail(401, 'Inicie sessão');

    }

    const t = u.tenant_id

        ? await get(

            db,

            `SELECT
                id,
                name,
                slug,
                plan,
                status,
                paid_until,
                settings

             FROM ${tenants}

             WHERE id = $1`,

            u.tenant_id

        )

        : null;

    const features = [];

    if (active(t)) {

        for (
            const feature of plans[t.plan].features
        ) {

            if (
                await canFeature(
                    db,
                    u,
                    t,
                    feature
                )
            ) {

                features.push(feature);

            }

        }

    }

    return {

        branchId: await branchAssignment(db, u),

        user: u,

        tenant: t

            ? {

                ...t,

                settings:

                    typeof t.settings === 'string'

                        ? JSON.parse(t.settings)

                        : t.settings

            }

            : null,

        active: !!active(t),

        features,

        plans

    };

}

// ==========================================
// CIFRAGEM DA AUTENTICAÇÃO DE DOIS FACTORES
// ==========================================

// Compatibilidade com as chaves MFA
// guardadas na versão SQLite.

function key() {

    const value = process.env.SECRET_KEY;

    if (
        !value ||
        value.length < 32
    ) {

        fail(
            503,
            'Configure a chave de segurança da instalação.'
        );

    }

    return createHash('sha256')
        .update(value)
        .digest();

}

function encrypt(value) {

    const iv = randomBytes(12);

    const c = createCipheriv(

        'aes-256-gcm',

        key(),

        iv

    );

    return [

        iv,

        Buffer.concat([
            c.update(value),
            c.final()
        ]),

        c.getAuthTag()

    ].map(
        x => x.toString('base64')
    ).join('.');

}

function decrypt(value) {

    const [iv, bytes, tag] = value

        .split('.')

        .map(
            x => Buffer.from(x, 'base64')
        );

    const d = createDecipheriv(

        'aes-256-gcm',

        key(),

        iv

    );

    d.setAuthTag(tag);

    return Buffer.concat([

        d.update(bytes),

        d.final()

    ]);

}

// Confirmar a palavra-passe e bloquear
// a linha durante a operação sensível.

async function passwordUser(
    db,
    u,
    password
) {

    if (!u) {

        fail(401, 'Inicie sessão');

    }

    const row = await get(

        db,

        `SELECT *

         FROM ${users}

         WHERE id = $1

         AND active = 1

         FOR UPDATE`,

        u.id

    );

    if (

        !row ||

        !verifyPassword(
            str(password, 128, 1),
            row.password
        )

    ) {

        fail(
            403,
            'Palavra-passe incorrecta'
        );

    }

    return row;

}

// ==========================================
// CONFIGURAÇÃO MFA
// ==========================================

export async function setupMfa(
    db,
    u,
    password
) {

    await passwordUser(
        db,
        u,
        password
    );

    const old = await get(

        db,

        `SELECT enabled

         FROM ${mfa}

         WHERE user_id = $1`,

        u.id

    );

    if (old?.enabled) {

        fail(
            409,
            'Autenticação de dois factores já activa.'
        );

    }

    const secret = randomBytes(20);

    await run(

        db,

        `INSERT INTO ${mfa} (
            user_id,
            secret,
            enabled,
            last_step,
            created
        )

        VALUES ($1,$2,0,-1,$3)

        ON CONFLICT(user_id)

        DO UPDATE SET

            secret = excluded.secret,

            last_step = -1,

            created = excluded.created`,

        u.id,

        encrypt(secret),

        now()

    );

    return {

        secret: base32(secret)

    };

}

// ==========================================
// VERIFICAÇÃO MFA
// ==========================================

async function checkMfa(
    db,
    userId,
    code,
    activating = false
) {

    const row = await get(

        db,

        `SELECT *

         FROM ${mfa}

         WHERE user_id = $1

         FOR UPDATE`,

        userId

    );

    if (
        !row ||
        (!row.enabled && !activating)
    ) {

        return false;

    }

    if (

        activating &&

        (
            row.enabled ||

            now() - row.created > 600000
        )

    ) {

        fail(
            409,
            'Configuração indisponível ou expirada.'
        );

    }

    // Códigos de recuperação de utilização única.

    if (

        !activating &&

        typeof code === 'string' &&

        /^[a-f0-9]{16}$/i.test(code)

    ) {

        const result = await run(

            db,

            `DELETE FROM ${recovery}

             WHERE user_id = $1

             AND digest = $2`,

            userId,

            digest(code.toLowerCase())

        );

        if (result.changes !== 1) {

            fail(
                401,
                'Código de recuperação inválido ou já utilizado.'
            );

        }

        return true;

    }

    // Código temporário da aplicação autenticadora.

    if (

        typeof code !== 'string' ||

        !/^\d{6}$/.test(code)

    ) {

        fail(
            401,
            'Introduza o código de seis dígitos da aplicação autenticadora.'
        );

    }

    const secret = decrypt(row.secret);

    const step = Math.floor(
        now() / 30000
    );

    const matched = [

        step - 1,

        step,

        step + 1

    ].find(

        x => x > row.last_step &&

        timingSafeEqual(

            Buffer.from(totp(secret, x)),

            Buffer.from(code)

        )

    );

    if (matched === undefined) {

        fail(
            401,
            'Código inválido ou já utilizado.'
        );

    }

    const result = await run(

        db,

        `UPDATE ${mfa}

         SET enabled = 1,

             last_step = $1

         WHERE user_id = $2

         AND last_step < $1`,

        matched,

        userId

    );

    if (result.changes !== 1) {

        fail(
            401,
            'Código já utilizado.'
        );

    }

    return true;

}

// ==========================================
// CÓDIGOS DE RECUPERAÇÃO
// ==========================================

async function newCodes(
    db,
    userId
) {

    await run(

        db,

        `DELETE FROM ${recovery}

         WHERE user_id = $1`,

        userId

    );

    const codes = Array.from(

        { length: 8 },

        () => randomBytes(8).toString('hex')

    );

    for (const code of codes) {

        await run(

            db,

            `INSERT INTO ${recovery} (
                user_id,
                digest
            )

            VALUES ($1,$2)`,

            userId,

            digest(code)

        );

    }

    return codes;

}

// ==========================================
// GESTÃO MFA
// ==========================================

export async function mfaStatus(
    db,
    u
) {

    if (!u) {

        fail(401, 'Inicie sessão');

    }

    return {

        enabled: !!(

            await get(

                db,

                `SELECT enabled

                 FROM ${mfa}

                 WHERE user_id = $1`,

                u.id

            )

        )?.enabled

    };

}

export async function enableMfa(
    db,
    u,
    otp
) {

    if (!u) {

        fail(401, 'Inicie sessão');

    }

    await get(

        db,

        `SELECT id

         FROM ${users}

         WHERE id = $1

         FOR UPDATE`,

        u.id

    );

    if (

        !await checkMfa(
            db,
            u.id,
            otp,
            true
        )

    ) {

        fail(
            409,
            'Gere uma chave primeiro.'
        );

    }

    const codes = await newCodes(

        db,

        u.id

    );

    await audit(

        db,

        u.tenant_id,

        u.id,

        'mfa.enabled'

    );

    return {

        ok: true,

        codes

    };

}

export async function disableMfa(
    db,
    u,
    password,
    otp
) {

    await passwordUser(
        db,
        u,
        password
    );

    if (
        !await checkMfa(
            db,
            u.id,
            otp
        )
    ) {

        fail(
            403,
            'Verificação inválida'
        );

    }

    await run(

        db,

        `DELETE FROM ${mfa}

         WHERE user_id = $1`,

        u.id

    );

    await run(

        db,

        `DELETE FROM ${recovery}

         WHERE user_id = $1`,

        u.id

    );

    await audit(

        db,

        u.tenant_id,

        u.id,

        'mfa.disabled'

    );

    return { ok: true };

}

export async function rotateMfaCodes(
    db,
    u,
    password,
    otp
) {

    await passwordUser(
        db,
        u,
        password
    );

    if (
        !await checkMfa(
            db,
            u.id,
            otp
        )
    ) {

        fail(
            403,
            'Verificação inválida'
        );

    }

    return {

        codes: await newCodes(
            db,
            u.id
        )

    };

}

// ==========================================
// INÍCIO DE SESSÃO
// ==========================================

export async function login(
    db,
    body
) {

    const e = email(body.email);

    const p = str(
        body.password,
        128,
        1
    );

    const u = await get(

        db,

        `SELECT *

         FROM ${users}

         WHERE email = $1

         AND active = 1

         FOR UPDATE`,

        e

    );

    if (

        !u ||

        !verifyPassword(
            p,
            u.password
        )

    ) {

        fail(
            401,
            'Credenciais inválidas'
        );

    }

    await checkMfa(

        db,

        u.id,

        body.otp

    );

    const session = await createSession(

        db,

        u.id

    );

    await audit(

        db,

        u.tenant_id,

        u.id,

        'login'

    );

    return {

        role: u.role,

        session

    };

}

// ==========================================
// ALTERAÇÃO DA PALAVRA-PASSE
// ==========================================

export async function changePassword(
    db,
    u,
    body
) {

    await passwordUser(

        db,

        u,

        body.current

    );

    await run(

        db,

        `UPDATE ${users}

         SET password = $1

         WHERE id = $2`,

        hashPassword(body.password),

        u.id

    );

    // Invalidar todas as sessões anteriores.

    await run(

        db,

        `DELETE FROM ${sessions}

         WHERE user_id = $1`,

        u.id

    );

    await audit(

        db,

        u.tenant_id,

        u.id,

        'password.changed'

    );

    return { ok: true };

}

// ==========================================
// REGISTO DE NOVOS RESTAURANTES
// ==========================================

export async function register(
    db,
    b
) {

    const name = str(
        b.restaurant,
        100,
        2
    );

    const owner = str(
        b.name,
        100,
        2
    );

    const e = email(b.email);

    const slug = str(
        b.slug,
        60,
        3
    );

    const pw = hashPassword(
        b.password
    );

    const requested = choice(

        b.plan || 'starter',

        Object.keys(plans)

    );

    if (
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
    ) {

        fail(
            400,
            'Endereço inválido.'
        );

    }

    if (b.terms !== true) {

        fail(
            400,
            'Aceite os termos e a política de privacidade.'
        );

    }

    if (

        await get(

            db,

            `SELECT id

             FROM ${tenants}

             WHERE slug = $1`,

            slug

        )

        ||

        await get(

            db,

            `SELECT id

             FROM ${users}

             WHERE email = $1`,

            e

        )

    ) {

        fail(
            409,
            'Endereço ou email indisponível.'
        );

    }

    const t = randomUUID();

    const u = randomUUID();

    const time = now();

    // O plano solicitado não é activado
    // automaticamente sem confirmação do pagamento.

    await run(

        db,

        `INSERT INTO ${tenants} (

            id,
            slug,
            name,
            plan,
            status,
            paid_until,
            created,
            settings

        )

        VALUES (

            $1,
            $2,
            $3,
            'starter',
            'active',
            $4,
            $5,
            $6::jsonb

        )`,

        t,

        slug,

        name,

        time + 14 * 86400000,

        time,

        JSON.stringify({

            color: '#174537',

            requestedPlan: requested,

            trial: true

        })

    );

    // Criar a conta do proprietário.

    await run(

        db,

        `INSERT INTO ${users} (

            id,
            tenant_id,
            email,
            name,
            role,
            password,
            active,
            created

        )

        VALUES (

            $1,
            $2,
            $3,
            $4,
            'owner',
            $5,
            1,
            $6

        )`,

        u,

        t,

        e,

        owner,

        pw,

        time

    );

    // Criar a filial principal.

    await run(

        db,

        `INSERT INTO ${schema}.records (

            id,
            tenant_id,
            kind,
            data,
            created,
            updated

        )

        VALUES (

            $1,
            $2,
            'branches',
            $3::jsonb,
            $4,
            $4

        )`,

        randomUUID(),

        t,

        JSON.stringify({

            name: 'Principal',

            address: ''

        }),

        time

    );

    await audit(

        db,

        t,

        u,

        'registration.created',

        t

    );

    return {

        ok: true,

        plan: 'starter',

        trialDays: 14,

        session: await createSession(
            db,
            u
        )

    };

}
