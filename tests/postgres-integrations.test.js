
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { openDB } from '../src/db.js';

import {
    createPool,
    transaction,
    get,
    list,
    put,
    run,
    schema
} from '../src/postgres/database.js';

import * as admin
    from '../src/postgres/administration.js';

import * as security
    from '../src/postgres/security.js';

import * as integrations
    from '../src/postgres/integrations.js';

import * as recovery
    from '../src/postgres/recovery.js';

import {
    digest,
    verifyPassword
} from '../src/security.js';

// ==========================================
// DINEVO — TESTES DE INTEGRAÇÕES
// ==========================================

const live =
    process.env.DINEVO_TEST_POSTGRES === '1';

const password =
    'temporary-password-123';

const DAY = 86400000;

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

    const sqlite = openDB(':memory:');

    const db = {
        async query(sql, params = []) {
            const args = [];

            sql = sql
                .replaceAll(schema + '.', '')
                .replaceAll('::jsonb', '')
                .replace(/\s+FOR UPDATE\b/g, '')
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
                const rows = stmt.all(...args)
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
                rowCount: stmt.run(...args).changes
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
// VARIÁVEIS TEMPORÁRIAS DE TESTE
// ==========================================

async function withEnv(values, work) {
    const old = {};

    for (const [key, value] of Object.entries(values)) {
        old[key] = process.env[key];

        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    try {
        return await work();

    } finally {
        for (const [key, value] of Object.entries(old)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
}

function ctx(
    db,
    user,
    body = {},
    id = ''
) {
    return {
        db,
        user,
        body,

        params: { id },

        url: new URL(
            'http://localhost/'
        ),

        req: {
            headers: {}
        }
    };
}

async function fixture(db, plan = 'enterprise') {
    const slug =
        'probe-' + randomUUID();

    const { id } = await admin.createRestaurant(
        ctx(
            db,
            {
                id: randomUUID(),
                role: 'platform'
            },
            {
                name: 'Restaurante teste',
                slug,

                email:
                    slug + '@example.invalid',

                password,
                plan,
                days: 30
            }
        )
    );

    const owner = await get(
        db,
        `SELECT id,tenant_id,name,email,role
         FROM ${schema}.users
         WHERE tenant_id=$1
         AND role='owner'`,
        id
    );

    return {
        id,
        slug,
        owner
    };
}

// ==========================================
// TESTE 1
// CIFRAGEM E CONSENTIMENTO
// ==========================================

test(
    'PostgreSQL integrations: encryption, consent and recurring retention keys',

    () => withEnv(
        {
            SECRET_KEY:
                'local-test-only-secret-12345678901234567890'
        },

        async () => {
            const value = JSON.stringify({
                phoneId: '123456789',
                token: 'fake-provider-token'
            });

            const encrypted =
                integrations.encryptSecret(value);

            assert.notEqual(
                encrypted,
                value
            );

            assert.equal(
                integrations.decryptSecret(
                    encrypted
                ),
                value
            );

            // Alterar a etiqueta de autenticação
            // deve invalidar o conteúdo cifrado.

            const parts = encrypted.split('.');

            const tag = Buffer.from(
                parts[3],
                'base64'
            );

            tag[0] ^= 1;

            parts[3] = tag.toString('base64');

            assert.throws(
                () => integrations.decryptSecret(
                    parts.join('.')
                )
            );

            const timestamp =
                Date.parse('2026-12-11T10:00:00Z');

            const a = {
                id: 'a',
                phone: '258841234567',
                consent: true,
                visits: 2,

                birthday: '12-11',

                lastVisit:
                    timestamp - 40 * DAY
            };

            const b = {
                ...a,

                id: 'b',

                phone: '258851234567',

                consent: false
            };

            const c = {
                ...a,

                id: 'c'
            };

            const rows =
                integrations.selectRecipients(
                    [a, b, c],
                    'inactive',
                    timestamp
                );

            // Consentimento obrigatório
            // e apenas uma mensagem por número.

            assert.equal(
                rows.length,
                1
            );

            assert.equal(
                rows[0].id,
                a.id
            );

            assert.equal(
                integrations.eligibleCustomer(
                    a,
                    'birthday',
                    timestamp
                ),
                true
            );

            const rule = {
                type: 'birthday'
            };

            assert.equal(
                integrations.retentionKey(
                    rule,
                    a,
                    timestamp
                ),
                integrations.retentionKey(
                    rule,
                    a,
                    timestamp + 10000
                )
            );

            assert.notEqual(
                integrations.retentionKey(
                    rule,
                    a,
                    timestamp
                ),
                integrations.retentionKey(
                    rule,
                    a,
                    timestamp + 366 * DAY
                )
            );
        }
    )
);

// ==========================================
// TESTE 2
// RESULTADOS DOS PRESTADORES
// ==========================================

test(
    'PostgreSQL integrations: provider acceptance, rejection and uncertain delivery',

    async () => {
        const job = {
            version: 'v23.0',
            phoneId: '123456789',
            token: 'fake-token',
            phone: '258841234567',
            template: 'welcome',
            language: 'pt_PT'
        };

        let calls = 0;

        const accepted =
            await integrations.sendWhatsApp(
                job,

                async (url, options) => {
                    calls++;

                    assert.ok(
                        url.startsWith(
                            'https://graph.facebook.com/'
                        )
                    );

                    const body =
                        JSON.parse(options.body);

                    assert.equal(
                        body.type,
                        'template'
                    );

                    assert.equal(
                        body.to,
                        job.phone
                    );

                    return {
                        ok: true,

                        async json() {
                            return {
                                messages: [{
                                    id: 'wamid.test'
                                }]
                            };
                        }
                    };
                }
            );

        assert.equal(
            accepted.status,
            'accepted'
        );

        assert.equal(calls, 1);

        const rejected =
            await integrations.sendWhatsApp(
                job,

                async () => ({
                    ok: false,
                    status: 400
                })
            );

        assert.equal(
            rejected.status,
            'failed'
        );

        const uncertain =
            await integrations.sendWhatsApp(
                job,

                async () => {
                    calls++;
                    throw new Error('Timeout');
                }
            );

        assert.equal(
            uncertain.status,
            'unknown'
        );

        // Sem repetição automática.

        assert.equal(calls, 2);
    }
);

// ==========================================
// TESTE 3
// CONFIGURAÇÕES, PLANOS E IA
// ==========================================

test(
    'PostgreSQL integrations: plan restrictions, protected credentials and AI consent',

    () => withEnv(
        {
            SECRET_KEY:
                process.env.SECRET_KEY ||
                'local-test-only-secret-12345678901234567890',

            META_API_VERSION: 'v23.0',

            OPENAI_API_KEY: undefined
        },

        () => withDb(async db => {
            const a = await fixture(db);

            const starter =
                await fixture(db, 'starter');

            await assert.rejects(
                () => integrations.saveIntegration(
                    ctx(
                        db,
                        starter.owner,
                        {
                            phoneId: '123456789',
                            token: 'fake-provider-token'
                        }
                    )
                ),
                rejected(403)
            );

            await assert.rejects(
                () => integrations.saveRetentionRule(
                    ctx(
                        db,
                        a.owner,
                        {
                            type: 'birthday',
                            enabled: true,
                            template: 'birthday_offer',
                            language: 'pt_PT'
                        }
                    )
                ),
                rejected(503)
            );

            await integrations.saveIntegration(
                ctx(
                    db,
                    a.owner,
                    {
                        phoneId: '123456789',
                        token: 'fake-provider-token'
                    }
                )
            );

            const info =
                await integrations.integrations(
                    ctx(db, a.owner)
                );

            assert.equal(info.whatsapp, true);

            assert.ok(
                !Object.hasOwn(info, 'token')
            );

            const rule =
                await integrations.saveRetentionRule(
                    ctx(
                        db,
                        a.owner,
                        {
                            type: 'birthday',
                            enabled: true,
                            template: 'birthday_offer',
                            language: 'pt_PT'
                        }
                    )
                );

            assert.equal(rule.enabled, true);

            await put(
                db,
                a.id,
                'customers',
                {
                    name: 'Cliente teste',
                    phone: '258841234567',
                    consent: true,
                    visits: 2
                }
            );

            const campaign =
                await integrations.saveCampaign(
                    ctx(
                        db,
                        a.owner,
                        {
                            name: 'Campanha teste',
                            template: 'welcome',
                            language: 'pt_PT',
                            segment: 'all'
                        }
                    )
                );

            const queued =
                await integrations.queueCampaign(
                    ctx(
                        db,
                        a.owner,
                        {},
                        campaign.id
                    )
                );

            assert.equal(queued.queued, true);
            assert.equal(queued.recipients, 1);

            // Reservar o envio sem chamar a Meta.

            const job =
                await integrations.claimMessage(
                    db,
                    a.id
                );

            assert.equal(
                job.phone,
                '258841234567'
            );

            const duplicate =
                await integrations.claimMessage(
                    db,
                    a.id
                );

            assert.equal(duplicate, null);

            await integrations.finishMessage(
                db,
                job,
                {
                    status: 'accepted',
                    messageId: 'wamid.test'
                }
            );

            const result =
                await integrations.campaigns(
                    ctx(db, a.owner)
                );

            assert.equal(
                result[0].status,
                'finished'
            );

            assert.equal(result[0].sent, 1);

            await assert.rejects(
                () => integrations.managementAI(
                    ctx(
                        db,
                        a.owner,
                        {
                            question:
                                'Como melhorar as vendas?'
                        }
                    )
                ),
                rejected(400)
            );

            await assert.rejects(
                () => integrations.managementAI(
                    ctx(
                        db,
                        a.owner,
                        {
                            question:
                                'Como melhorar as vendas?',

                            consent: true
                        }
                    )
                ),
                rejected(503)
            );
        })
    )
);

// ==========================================
// TESTE 4
// RECUPERAÇÃO DE CONTAS E EMAIL
// ==========================================

test(
    'PostgreSQL recovery: hashed tokens, expiry, verification and session revocation',

    () => withDb(async db => {
        const a = await fixture(db);

        const originalSession =
            await security.createSession(
                db,
                a.owner.id
            );

        const issued =
            await recovery.issueToken(
                db,
                a.owner.id,
                'reset'
            );

        assert.ok(issued.key);

        const stored = await get(
            db,
            `SELECT token
             FROM ${schema}.account_tokens
             WHERE user_id=$1
             AND purpose='reset'`,
            a.owner.id
        );

        assert.equal(
            stored.token,
            digest(issued.key)
        );

        assert.notEqual(
            stored.token,
            issued.key
        );

        // Não emitir outro token
        // dentro de um minuto.

        assert.equal(
            await recovery.issueToken(
                db,
                a.owner.id,
                'reset'
            ),
            null
        );

        const body = {
            token: issued.key,

            purpose: 'reset',

            password:
                'new-temporary-password-123'
        };

        await recovery.completeRecovery(
            ctx(db, null, body)
        );

        const user = await get(
            db,
            `SELECT password
             FROM ${schema}.users
             WHERE id=$1`,
            a.owner.id
        );

        assert.equal(
            verifyPassword(
                body.password,
                user.password
            ),
            true
        );

        const session =
            await security.userFor(
                db,
                {
                    headers: {
                        cookie:
                            'dinevo=' + originalSession
                    }
                }
            );

        assert.equal(session, null);

        // Não reutilizar o link.

        await assert.rejects(
            () => recovery.completeRecovery(
                ctx(db, null, body)
            ),
            rejected(400)
        );

        // Verificação de email.

        const verify =
            await recovery.issueToken(
                db,
                a.owner.id,
                'verify'
            );

        await recovery.completeRecovery(
            ctx(
                db,
                null,
                {
                    token: verify.key,
                    purpose: 'verify'
                }
            )
        );

        const status =
            await recovery.verification(
                ctx(db, a.owner)
            );

        assert.equal(
            status.verified,
            true
        );

        // Criar outro token e expirá-lo.

        const expired =
            await recovery.issueToken(
                db,
                a.owner.id,
                'reset'
            );

        await run(
            db,
            `UPDATE ${schema}.account_tokens
             SET expires=$1
             WHERE token=$2`,
            Date.now() - 1000,
            digest(expired.key)
        );

        await assert.rejects(
            () => recovery.completeRecovery(
                ctx(
                    db,
                    null,
                    {
                        token: expired.key,
                        purpose: 'reset',

                        password:
                            'another-password-123'
                    }
                )
            ),
            rejected(400)
        );

        // Verificar o contrato do prestador
        // sem enviar um email real.

        await withEnv(
            {
                RESEND_API_KEY:
                    'fake-resend-key',

                EMAIL_FROM:
                    'Dinevo <test@example.invalid>',

                PUBLIC_URL:
                    'https://dinevo.example.invalid'
            },

            async () => {
                const sent =
                    await recovery.sendAccountEmail(
                        a.owner.email,
                        'reset',
                        expired.key,

                        async (url, options) => {
                            assert.equal(
                                url,
                                'https://api.resend.com/emails'
                            );

                            assert.ok(
                                options.headers[
                                    'Idempotency-Key'
                                ]
                            );

                            const b = JSON.parse(
                                options.body
                            );

                            assert.ok(
                                b.text.includes(
                                    '/recover.html#'
                                )
                            );

                            return { ok: true };
                        }
                    );

                assert.equal(
                    sent.accepted,
                    true
                );
            }
        );
    })
);
