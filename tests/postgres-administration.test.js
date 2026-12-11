
import { test } from 'node:test';

import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import { openDB } from '../src/db.js';

import {

    createPool,

    transaction,

    get,

    run,

    list,

    put,

    schema

} from '../src/postgres/database.js';

import * as security

    from '../src/postgres/security.js';

import * as admin

    from '../src/postgres/administration.js';

import { plans } from '../src/plans.js';

// ==========================================
// DINEVO — TESTES ADMINISTRATIVOS
// ==========================================

const live =

    process.env.DINEVO_TEST_POSTGRES === '1';

const password = 'temporary-password-123';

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

                {

                    rollbackOnly: true

                }

            );

        } finally {

            await pool.end();

        }

    }

    // Base SQLite temporária para testar
    // as regras de negócio localmente.
    //
    // Não substitui os testes PostgreSQL reais.

    const sqlite = openDB(':memory:');

    const db = {

        async query(sql, params = []) {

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

            if (

                /^\s*SELECT\b|\bRETURNING\b/i

                    .test(sql)

            ) {

                const rows = stmt

                    .all(...args)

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

                rowCount: stmt.run(

                    ...args

                ).changes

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
// CONTEXTO DE TESTE
// ==========================================

function context(

    db,

    user,

    body = {},

    id = ''

) {

    return {

        db,

        user,

        body,

        params: { id }

    };

}

function platformUser() {

    return {

        id: randomUUID(),

        role: 'platform',

        tenant_id: null

    };

}

// ==========================================
// CRIAR RESTAURANTE TEMPORÁRIO
// ==========================================

async function fixture(

    db,

    plan = 'enterprise'

) {

    const platform = platformUser();

    const slug = 'probe-' + randomUUID();

    const { id } = await admin.createRestaurant(

        context(

            db,

            platform,

            {

                name: 'Restaurante teste',

                slug,

                email: slug + '@example.invalid',

                password,

                plan,

                days: 30

            }

        )

    );

    const owner = await get(

        db,

        `SELECT

            id,

            tenant_id,

            email,

            name,

            role

         FROM ${schema}.users

         WHERE tenant_id=$1

         AND role='owner'`,

        id

    );

    return {

        platform,

        owner,

        id

    };

}

// ==========================================
// CRIAR COLABORADOR TEMPORÁRIO
// ==========================================

async function staff(

    db,

    owner,

    role = 'waiter'

) {

    const { id } = await admin.createStaff(

        context(

            db,

            owner,

            {

                name: 'Colaborador teste',

                email: randomUUID() + '@example.invalid',

                password,

                role

            }

        )

    );

    return get(

        db,

        `SELECT

            id,

            tenant_id,

            email,

            name,

            role

         FROM ${schema}.users

         WHERE id=$1`,

        id

    );

}

// ==========================================
// TESTE 1
// ADMINISTRAÇÃO E SUBSCRIÇÕES
// ==========================================

test(

    'PostgreSQL administration: platform access, subscription limits, renewal and duplicate reference',

    () => withDb(async db => {

        const {

            platform,

            owner,

            id

        } = await fixture(db);

        // O proprietário não pode consultar
        // a administração da agência.

        await assert.rejects(

            () => admin.overview(

                context(db, owner)

            ),

            rejected(403)

        );

        assert.ok(

            (

                await admin.overview(

                    context(db, platform)

                )

            ).tenants.some(

                t => t.id === id

            )

        );

        // Criar uma segunda filial.

        const b = await put(

            db,

            id,

            'branches',

            {

                name: 'Segunda filial',

                address: ''

            }

        );

        // O plano Essencial não permite
        // duas filiais.

        await assert.rejects(

            () => admin.updateSubscription(

                context(

                    db,

                    platform,

                    { plan: 'starter' },

                    id

                )

            ),

            rejected(409)

        );

        // Remover apenas a filial de teste.

        await run(

            db,

            `DELETE FROM ${schema}.records

             WHERE id=$1`,

            b.id

        );

        const old = await get(

            db,

            `SELECT paid_until

             FROM ${schema}.tenants

             WHERE id=$1`,

            id

        );

        const body = {

            plan: 'professional',

            extendDays: 30,

            amount: plans.professional.price,

            reference: 'TEST-' + randomUUID()

        };

        await admin.updateSubscription(

            context(

                db,

                platform,

                body,

                id

            )

        );

        // Impedir duplicação do pagamento.

        await assert.rejects(

            () => admin.updateSubscription(

                context(

                    db,

                    platform,

                    body,

                    id

                )

            ),

            rejected(409)

        );

        const rows =

            await admin.platformInvoices(

                context(

                    db,

                    platform,

                    {},

                    id

                )

            );

        assert.equal(rows.length, 1);

        assert.equal(

            rows[0].amount,

            500000

        );

        assert.equal(

            rows[0].paid_until,

            old.paid_until + 30 * 86400000

        );

        // Suspender o restaurante.

        await admin.updateSubscription(

            context(

                db,

                platform,

                {

                    status: 'suspended'

                },

                id

            )

        );

        await assert.rejects(

            () => security.auth(

                context(db, owner),

                'orders'

            ),

            rejected(403)

        );

    })

);

// ==========================================
// TESTE 2
// COLABORADORES, PERMISSÕES E FILIAIS
// ==========================================

test(

    'PostgreSQL administration: employee limits, cross-tenant isolation, branch and permissions',

    () => withDb(async db => {

        const {

            owner,

            id

        } = await fixture(db);

        const other = await fixture(db);

        const w = await staff(

            db,

            owner

        );

        const foreign = await staff(

            db,

            other.owner

        );

        // Não permitir que um proprietário
        // altere colaboradores de outro restaurante.

        await assert.rejects(

            () => admin.updateStaff(

                context(

                    db,

                    owner,

                    { active: false },

                    foreign.id

                )

            ),

            rejected(404)

        );

        // O empregado de mesa não pode
        // receber permissões de caixa.

        await assert.rejects(

            () => admin.updatePermissions(

                context(

                    db,

                    owner,

                    {

                        features: ['payments']

                    },

                    w.id

                )

            ),

            rejected(400)

        );

        await admin.updatePermissions(

            context(

                db,

                owner,

                {

                    features: ['orders']

                },

                w.id

            )

        );

        const [branch] = await list(

            db,

            id,

            'branches'

        );

        const [foreignBranch] = await list(

            db,

            other.id,

            'branches'

        );

        // Impedir atribuição a uma filial
        // pertencente a outro restaurante.

        await assert.rejects(

            () => admin.updateBranch(

                context(

                    db,

                    owner,

                    {

                        branch: foreignBranch.id

                    },

                    w.id

                )

            ),

            rejected(400)

        );

        const token =

            await security.createSession(

                db,

                w.id

            );

        await admin.updateBranch(

            context(

                db,

                owner,

                {

                    branch: branch.id

                },

                w.id

            )

        );

        // A sessão antiga deve ser invalidada.

        assert.equal(

            await security.userFor(

                db,

                {

                    headers: {

                        cookie: 'dinevo=' + token

                    }

                }

            ),

            null

        );

        const row = (

            await admin.getStaff(

                context(db, owner)

            )

        ).find(

            r => r.id === w.id

        );

        assert.equal(

            row.branch,

            branch.id

        );

        assert.deepEqual(

            row.permissions,

            ['orders']

        );

        // Nunca expor palavras-passe.

        assert.ok(

            !Object.hasOwn(row, 'password')

        );

        await assert.rejects(

            () => admin.getSettings(

                context(db, w)

            ),

            rejected(403)

        );

        // A mudança de função exige
        // a remoção prévia da filial.

        await assert.rejects(

            () => admin.updateStaff(

                context(

                    db,

                    owner,

                    {

                        role: 'cashier'

                    },

                    w.id

                )

            ),

            rejected(409)

        );

        await admin.updateBranch(

            context(

                db,

                owner,

                {

                    branch: ''

                },

                w.id

            )

        );

        await admin.updateStaff(

            context(

                db,

                owner,

                {

                    role: 'cashier'

                },

                w.id

            )

        );

        // Eliminar permissões personalizadas
        // da função anterior.

        assert.equal(

            (

                await admin.getStaff(

                    context(db, owner)

                )

            ).find(

                r => r.id === w.id

            ).permissions,

            null

        );

        // Confirmar limite de utilizadores
        // do plano Essencial.

        const starter = await fixture(

            db,

            'starter'

        );

        for (let i = 0; i < 4; i++) {

            await staff(

                db,

                starter.owner

            );

        }

        await assert.rejects(

            () => staff(

                db,

                starter.owner

            ),

            rejected(409)

        );

    })

);

// ==========================================
// TESTE 3
// CONFIGURAÇÕES E SEGURANÇA
// ==========================================

test(

    'PostgreSQL administration: settings protected after downgrade and owner reset invalidates sessions',

    () => withDb(async db => {

        const {

            platform,

            owner,

            id

        } = await fixture(

            db,

            'professional'

        );

        await admin.updateSettings(

            context(

                db,

                owner,

                {

                    description: 'Original',

                    mpesa: '841234567',

                    pointsRate: 2

                }

            )

        );

        // Alterar para um plano inferior.

        await admin.updateSubscription(

            context(

                db,

                platform,

                {

                    plan: 'starter'

                },

                id

            )

        );

        const next =

            await admin.updateSettings(

                context(

                    db,

                    owner,

                    {

                        description: 'Actualizado',

                        mpesa: '851234567',

                        pointsRate: 99,

                        trial: true

                    }

                )

            );

        // A descrição pode ser modificada.

        assert.equal(

            next.description,

            'Actualizado'

        );

        // Configurações de funcionalidades
        // não contratadas permanecem intactas.

        assert.equal(

            next.mpesa,

            '258841234567'

        );

        assert.equal(

            next.pointsRate,

            2

        );

        // O proprietário não pode activar
        // um período experimental por si próprio.

        assert.notEqual(

            next.trial,

            true

        );

        const session =

            await security.createSession(

                db,

                owner.id

            );

        await admin.resetOwner(

            context(

                db,

                platform,

                {

                    password: 'new-password-123456'

                },

                id

            )

        );

        // As sessões anteriores
        // deixam de ser válidas.

        assert.equal(

            await security.userFor(

                db,

                {

                    headers: {

                        cookie: 'dinevo=' + session

                    }

                }

            ),

            null

        );

        // A palavra-passe antiga
        // deixa de ser válida.

        await assert.rejects(

            () => security.login(

                db,

                {

                    email: owner.email,

                    password

                }

            ),

            rejected(401)

        );

        // Confirmar a nova palavra-passe.

        assert.equal(

            (

                await security.login(

                    db,

                    {

                        email: owner.email,

                        password: 'new-password-123456'

                    }

                )

            ).role,

            'owner'

        );

    })

);
