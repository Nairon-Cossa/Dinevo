
import {
    get,
    run,
    audit,
    schema
} from './database.js';

import {
    email,
    token,
    digest,
    hashPassword,
    str,
    fail
} from '../security.js';

// ==========================================
// DINEVO — RECUPERAÇÃO DE CONTAS
// Powered by Angels Path Agency
// ==========================================

const now = () => Date.now();

const users = `${schema}.users`;

const tokens = `${schema}.account_tokens`;

const sessions = `${schema}.sessions`;

const verified = `${schema}.verified_emails`;

// ==========================================
// CONFIGURAÇÃO DE EMAIL
// ==========================================

export function emailConfigured() {
    try {
        const url = new URL(
            process.env.PUBLIC_URL
        );

        return !!(
            process.env.RESEND_API_KEY &&
            process.env.EMAIL_FROM &&
            url.protocol === 'https:' &&
            !url.username &&
            !url.password
        );

    } catch {
        return false;
    }
}

function requireEmail() {
    if (!emailConfigured()) {
        fail(
            503,
            'O serviço de email ainda não está configurado.'
        );
    }
}

function requireUser(c) {
    if (!c.user) {
        fail(401, 'Inicie sessão.');
    }

    return c.user;
}

// ==========================================
// ENVIO DE EMAIL
// ==========================================

export async function sendAccountEmail(
    to,
    purpose,
    key,
    fetcher = globalThis.fetch
) {
    requireEmail();

    const verify = purpose === 'verify';

    const link = new URL(
        '/recover.html',
        process.env.PUBLIC_URL
    );

    link.hash = new URLSearchParams({
        token: key,
        purpose
    }).toString();

    const subject = verify
        ? 'Confirme o seu email'
        : 'Recupere a sua conta';

    const text = [
        'Olá,',
        '',
        verify

            ? 'Recebemos um pedido para confirmar o seu endereço de email no Dinevo.'

            : 'Recebemos um pedido para alterar a sua palavra-passe no Dinevo.',

        '',
        'Abra a seguinte ligação:',
        link.href,
        '',
        'Esta ligação expira em 30 minutos.',
        '',
        'Se não solicitou esta operação, ignore esta mensagem.',
        '',
        'Equipa Dinevo'
    ].join('\n');

    try {
        const r = await fetcher(
            'https://api.resend.com/emails',
            {
                method: 'POST',

                headers: {
                    Authorization:
                        `Bearer ${process.env.RESEND_API_KEY}`,

                    'Content-Type':
                        'application/json',

                    'Idempotency-Key':
                        'dinevo-account-' + digest(key)
                },

                body: JSON.stringify({
                    from: process.env.EMAIL_FROM,
                    to: [to],
                    subject,
                    text
                }),

                redirect: 'error',

                signal: AbortSignal.timeout(
                    12000
                )
            }
        );

        return {
            accepted: r.ok
        };

    } catch {
        return {
            accepted: false
        };
    }
}

// ==========================================
// CRIAR TOKEN TEMPORÁRIO
// ==========================================

export async function issueToken(
    db,
    userId,
    purpose
) {
    if (
        !['reset', 'verify'].includes(purpose)
    ) {
        fail(400, 'Operação inválida.');
    }

    // O bloqueio da conta impede pedidos
    // de recuperação simultâneos de criarem
    // vários tokens concorrentes.

    const u = await get(
        db,
        `SELECT id,email,tenant_id
         FROM ${users}
         WHERE id=$1
         AND active=1
         FOR UPDATE`,
        userId
    );

    if (!u) return null;

    const time = now();

    const last = await get(
        db,
        `SELECT created
         FROM ${tokens}
         WHERE user_id=$1
         AND purpose=$2
         ORDER BY created DESC
         LIMIT 1`,
        u.id,
        purpose
    );

    // Limite de um pedido por minuto.

    if (
        last &&
        time - last.created < 60000
    ) {
        return null;
    }

    await run(
        db,
        `DELETE FROM ${tokens}
         WHERE user_id=$1
         AND (
             purpose=$2
             OR expires<=$3
         )`,
        u.id,
        purpose,
        time
    );

    const key = token();

    await run(
        db,
        `INSERT INTO ${tokens}(
            token,
            user_id,
            purpose,
            expires,
            created
         )
         VALUES($1,$2,$3,$4,$5)`,
        digest(key),
        u.id,
        purpose,
        time + 30 * 60000,
        time
    );

    await audit(
        db,
        u.tenant_id,
        u.id,
        'account.' + purpose + '.requested'
    );

    // Este valor nunca deve ser
    // devolvido directamente ao navegador.

    return {
        email: u.email,
        key,
        purpose
    };
}

// ==========================================
// PREPARAR ENVIO APÓS COMMIT
// ==========================================

function prepareEmail(c, data) {
    if (!data) {
        return { ok: true };
    }

    if (c.afterCommit) {
        throw new Error(
            'Operação externa já registada.'
        );
    }

    c.afterCommit = async () => {
        const result = await sendAccountEmail(
            data.email,
            data.purpose,
            data.key
        );

        if (!result.accepted) {
            console.error(
                'Dinevo: email não confirmado pelo prestador.'
            );
        }

        // A resposta não revela se uma
        // determinada conta existe.

        return { ok: true };
    };

    return { ok: true };
}

// ==========================================
// SOLICITAR RECUPERAÇÃO
// ==========================================

export async function requestRecovery(c) {
    requireEmail();

    const e = email(c.body.email);

    const u = await get(
        c.db,
        `SELECT id
         FROM ${users}
         WHERE email=$1
         AND active=1`,
        e
    );

    if (!u) {
        return { ok: true };
    }

    const data = await issueToken(
        c.db,
        u.id,
        'reset'
    );

    return prepareEmail(c, data);
}

// ==========================================
// SOLICITAR VERIFICAÇÃO DE EMAIL
// ==========================================

export async function requestVerification(c) {
    requireEmail();

    const u = requireUser(c);

    const data = await issueToken(
        c.db,
        u.id,
        'verify'
    );

    return prepareEmail(c, data);
}

// ==========================================
// ESTADO DE VERIFICAÇÃO
// ==========================================

export async function verification(c) {
    const u = requireUser(c);

    return {
        verified: !!await get(
            c.db,
            `SELECT user_id
             FROM ${verified}
             WHERE user_id=$1`,
            u.id
        ),

        configured: emailConfigured()
    };
}

// ==========================================
// COMPLETAR RECUPERAÇÃO OU VERIFICAÇÃO
// ==========================================

export async function completeRecovery(c) {
    const key = digest(
        str(c.body.token, 100, 20)
    );

    const purpose = c.body.purpose;

    if (
        !['reset', 'verify'].includes(purpose)
    ) {
        fail(
            400,
            'Ligação inválida ou expirada.'
        );
    }

    const initial = await get(
        c.db,
        `SELECT user_id
         FROM ${tokens}
         WHERE token=$1
         AND purpose=$2
         AND expires>$3`,
        key,
        purpose,
        now()
    );

    if (!initial) {
        fail(
            400,
            'Ligação inválida ou expirada.'
        );
    }

    // Bloquear primeiro o utilizador,
    // mantendo a mesma ordem utilizada
    // na emissão de tokens.

    const user = await get(
        c.db,
        `SELECT id,tenant_id
         FROM ${users}
         WHERE id=$1
         AND active=1
         FOR UPDATE`,
        initial.user_id
    );

    if (!user) {
        fail(
            400,
            'Ligação inválida ou expirada.'
        );
    }

    const row = await get(
        c.db,
        `SELECT *
         FROM ${tokens}
         WHERE token=$1
         AND purpose=$2
         AND expires>$3
         FOR UPDATE`,
        key,
        purpose,
        now()
    );

    if (!row) {
        fail(
            400,
            'Ligação inválida ou expirada.'
        );
    }

    if (purpose === 'verify') {
        await run(
            c.db,
            `INSERT INTO ${verified}(
                user_id,
                verified_at
             )
             VALUES($1,$2)
             ON CONFLICT(user_id)
             DO UPDATE SET
                verified_at=EXCLUDED.verified_at`,
            user.id,
            now()
        );

    } else {
        await run(
            c.db,
            `UPDATE ${users}
             SET password=$1
             WHERE id=$2`,
            hashPassword(c.body.password),
            user.id
        );

        await run(
            c.db,
            `DELETE FROM ${sessions}
             WHERE user_id=$1`,
            user.id
        );
    }

    // A recuperação de palavra-passe
    // não desactiva o MFA.

    await run(
        c.db,
        `DELETE FROM ${tokens}
         WHERE user_id=$1
         AND purpose=$2`,
        user.id,
        purpose
    );

    await audit(
        c.db,
        user.tenant_id,
        user.id,

        purpose === 'verify'
            ? 'account.email_verified'
            : 'account.password_recovered'
    );

    return { ok: true };
}

// ==========================================
// REGISTO DAS ROTAS
// ==========================================

export function registerRecoveryRoutes(route) {
    route(
        'POST',
        '/api/account/recovery/request',
        requestRecovery
    );

    route(
        'POST',
        '/api/account/verify/request',
        requestVerification
    );

    route(
        'GET',
        '/api/account/verification',
        verification
    );

    route(
        'POST',
        '/api/account/recovery/complete',
        completeRecovery
    );
}
