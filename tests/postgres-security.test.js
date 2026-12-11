
import { test } from 'node:test';

import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import { openDB } from '../src/db.js';

import {

    createPool,

    transaction,

    get,

    run,

    schema

} from '../src/postgres/database.js';

import {

    hashPassword,

    digest

} from '../src/security.js';

import { totp } from '../src/services/mfa.js';

import * as security from '../src/postgres/security.js';

// ==========================================
// DINEVO — TESTES DE SEGURANÇA POSTGRESQL
// ==========================================

const live =
    process.env.DINEVO_TEST_POSTGRES === '1';

if (!live) {

    process.env.SECRET_KEY =
        'local-test-only-secret-12345678901234567890';

}

const password = 'temporary-password-123';

const request = session => ({

    headers: {

        cookie: `dinevo=${session}`

    }

});

const rejected = status =>

    error => error.status === status;

// ==========================================
// AMBIENTE DE TESTES
// ==========================================

async function withDb(work) {

    // Teste real no PostgreSQL.
    // Todas as alterações são revertidas.

    if (live) {

        const pool = await createPool();

        try {

            return await transaction(

                pool,

                work,

                {

                    rollbackOnly: true

                }

            );

        } finally {

            await pool.end();

        }

    }

    // Ambiente local de teste.
    // Não substitui o teste de integração PostgreSQL.

    const sqlite = openDB(':memory:');

    const client = {

        async query(
            sql,
            params = []
        ) {

            const args = [];

            sql = sql

                .replaceAll(
                    schema + '.',
                    ''
                )

                .replaceAll(
                    '::jsonb',
                    ''
                )

                .replace(
                    /\s+FOR UPDATE\b/g,
                    ''
                )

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

            if (/^\s*SELECT\b/i.test(sql)) {

                return {

                    rows: stmt.all(...args)

                };

            }

            return {

                rows: [],

                rowCount: stmt.run(
                    ...args
                ).changes

            };

        }

    };

    try {

        return await work(client);

    } finally {

        sqlite.close();

    }

}

// ==========================================
// CRIAR RESTAURANTE DE TESTE
// ==========================================

async function fixture(db) {

    const slug =
        'probe-' + randomUUID();

    const body = {

        restaurant: 'Restaurante de teste',

        name: 'Proprietário de teste',

        slug,

        email: slug + '@example.invalid',

        password,

        plan: 'enterprise',

        terms: true

    };

    const result = await security.register(

        db,

        body

    );

    const user = await security.userFor(

        db,

        request(result.session)

    );

    return {

        body,

        result,

        user

    };

}

// ==========================================
// TESTE 1 — CONTAS E SESSÕES
// ==========================================

test(

    'PostgreSQL security: registration, login, hashed sessions and password rotation',

    () => withDb(async db => {

        const {

            body,

            result,

            user

        } = await fixture(db);

        // O plano Empresarial não é desbloqueado
        // através do registo gratuito.

        assert.equal(

            result.plan,

            'starter'

        );

        assert.equal(

            user.role,

            'owner'

        );

        const account = await security.account(

            db,

            user

        );

        assert.equal(

            account.tenant.settings.requestedPlan,

            'enterprise'

        );

        assert.ok(

            !account.features.includes('orders')

        );

        // Impedir duplicação de contas.

        await assert.rejects(

            () => security.register(
                db,
                body
            ),

            rejected(409)

        );

        // Impedir autenticação incorrecta.

        await assert.rejects(

            () => security.login(

                db,

                {

                    ...body,

                    password: 'wrong-password'

                }

            ),

            rejected(401)

        );

        // Iniciar sessão.

        const login = await security.login(

            db,

            body

        );

        assert.ok(

            security.sessionCookie(

                login.session

            ).includes('HttpOnly')

        );

        // Confirmar que o token não é guardado
        // em texto simples.

        const stored = await get(

            db,

            `SELECT token

             FROM ${schema}.sessions

             WHERE token = $1`,

            digest(login.session)

        );

        assert.equal(

            stored.token,

            digest(login.session)

        );

        // Encerrar sessão.

        await security.logout(

            db,

            request(login.session)

        );

        assert.equal(

            await security.userFor(

                db,

                request(login.session)

            ),

            null

        );

        // Alterar palavra-passe.

        await security.changePassword(

            db,

            user,

            {

                current: password,

                password: 'new-temporary-password-123'

            }

        );

        // Invalidar sessões anteriores.

        assert.equal(

            await security.userFor(

                db,

                request(result.session)

            ),

            null

        );

        await assert.rejects(

            () => security.login(
                db,
                body
            ),

            rejected(401)

        );

        // Confirmar utilização da nova palavra-passe.

        assert.equal(

            (

                await security.login(

                    db,

                    {

                        ...body,

                        password: 'new-temporary-password-123'

                    }

                )

            ).role,

            'owner'

        );

    })

);

// ==========================================
// TESTE 2 — SUBSCRIÇÕES E PERMISSÕES
// ==========================================

test(

    'PostgreSQL security: role, subscription and branch restrictions',

    () => withDb(async db => {

        const { user } = await fixture(db);

        const c = {

            db,

            user

        };

        // Plano Essencial não permite pedidos.

        await assert.rejects(

            () => security.auth(
                c,
                'orders'
            ),

            rejected(403)

        );

        // Activar plano Empresarial no teste.

        await run(

            db,

            `UPDATE ${schema}.tenants

             SET plan = 'enterprise'

             WHERE id = $1`,

            user.tenant_id

        );

        assert.equal(

            await security.auth(

                c,

                'orders'

            ),

            user.tenant_id

        );

        // Criar colaborador temporário.

        const waiter = {

            id: randomUUID(),

            tenant_id: user.tenant_id,

            role: 'waiter'

        };

        await run(

            db,

            `INSERT INTO ${schema}.users (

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
                'Teste',
                'waiter',
                $4,
                1,
                $5

            )`,

            waiter.id,

            user.tenant_id,

            waiter.id + '@example.invalid',

            hashPassword(password),

            Date.now()

        );

        // As permissões individuais não podem
        // ultrapassar as permissões da função.

        await run(

            db,

            `INSERT INTO ${schema}.user_permissions (

                user_id,

                features

            )

            VALUES ($1,$2)`,

            waiter.id,

            JSON.stringify([

                'orders',

                'payments',

                'reservations'

            ])

        );

        assert.equal(

            await security.canFeature(

                db,

                waiter,

                c.tenant,

                'payments'

            ),

            false

        );

        assert.equal(

            await security.canFeature(

                db,

                waiter,

                c.tenant,

                'orders'

            ),

            true

        );

        assert.equal(

            await security.canFeature(

                db,

                waiter,

                c.tenant,

                'service'

            ),

            false

        );

        // Restringir colaborador a uma filial.

        await run(

            db,

            `INSERT INTO ${schema}.user_branches (

                user_id,

                branch_id

            )

            VALUES ($1,$2)`,

            waiter.id,

            randomUUID()

        );

        assert.equal(

            await security.canFeature(

                db,

                waiter,

                c.tenant,

                'reservations'

            ),

            false

        );

        // Impedir acesso à gestão central.

        await assert.rejects(

            () => security.enforceBranchRoute({

                db,

                user: waiter,

                url: new URL(

                    'http://localhost/api/manage/customers'

                )

            }),

            rejected(403)

        );

        // Expiração da subscrição.

        await run(

            db,

            `UPDATE ${schema}.tenants

             SET paid_until = $1

             WHERE id = $2`,

            Date.now() - 1,

            user.tenant_id

        );

        await assert.rejects(

            () => security.auth(

                c,

                'menu'

            ),

            rejected(403)

        );

    })

);

// ==========================================
// DESCODIFICAÇÃO DA CHAVE MFA PARA TESTE
// ==========================================

function decode32(value) {

    let n = 0;

    let bits = 0;

    const out = [];

    for (const ch of value) {

        n = (n << 5) |

            'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

                .indexOf(ch);

        bits += 5;

        if (bits >= 8) {

            out.push(

                (n >>> (bits - 8)) & 255

            );

            bits -= 8;

        }

    }

    return Buffer.from(out);

}

// ==========================================
// TESTE 3 — AUTENTICAÇÃO DE DOIS FACTORES
// ==========================================

test(

    'PostgreSQL security: MFA activation, single-use codes and revocation',

    () => withDb(async db => {

        const {

            body,

            user

        } = await fixture(db);

        // Configurar autenticação de dois factores.

        const { secret } =

            await security.setupMfa(

                db,

                user,

                password

            );

        const otp = totp(

            decode32(secret),

            Math.floor(Date.now() / 30000)

        );

        // Activar MFA.

        const { codes } =

            await security.enableMfa(

                db,

                user,

                otp

            );

        assert.equal(

            codes.length,

            8

        );

        assert.equal(

            (

                await security.mfaStatus(
                    db,
                    user
                )

            ).enabled,

            true

        );

        // Impedir início de sessão sem MFA.

        await assert.rejects(

            () => security.login(
                db,
                body
            ),

            rejected(401)

        );

        // Impedir reutilização do código temporário.

        await assert.rejects(

            () => security.login(

                db,

                {

                    ...body,

                    otp

                }

            ),

            rejected(401)

        );

        // Validar código de recuperação.

        assert.equal(

            (

                await security.login(

                    db,

                    {

                        ...body,

                        otp: codes[0]

                    }

                )

            ).role,

            'owner'

        );

        // Impedir reutilização do código de recuperação.

        await assert.rejects(

            () => security.login(

                db,

                {

                    ...body,

                    otp: codes[0]

                }

            ),

            rejected(401)

        );

        // Gerar novos códigos de recuperação.

        const fresh =

            await security.rotateMfaCodes(

                db,

                user,

                password,

                codes[1]

            );

        // Os códigos antigos deixam de funcionar.

        await assert.rejects(

            () => security.login(

                db,

                {

                    ...body,

                    otp: codes[2]

                }

            ),

            rejected(401)

        );

        // Desactivar MFA mediante verificação.

        await security.disableMfa(

            db,

            user,

            password,

            fresh.codes[0]

        );

        assert.equal(

            (

                await security.mfaStatus(

                    db,

                    user

                )

            ).enabled,

            false

        );

    })

);
