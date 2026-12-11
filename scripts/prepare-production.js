
import { randomBytes } from 'node:crypto';
import {
    readFileSync,
    writeFileSync
} from 'node:fs';

import {
    createPool,
    transaction,
    schema
} from '../src/postgres/database.js';

const role = 'dinevo_app';

const tables = [
    'migrations',
    'tenants',
    'users',
    'sessions',
    'records',
    'audit',
    'secrets',
    'members',
    'guest_sessions',
    'user_permissions',
    'account_tokens',
    'verified_emails',
    'user_mfa',
    'mfa_recovery',
    'user_branches'
];

const password = randomBytes(32).toString('hex');
const cronSecret = randomBytes(32).toString('hex');

const originalUrl = process.env.DATABASE_URL;

let adminPool;
let appPool;
let stage = 'configuracao';

function setEnv(content, key, value) {
    const pattern = new RegExp(
        '^' + key + '=.*$',
        'gm'
    );

    content = content.replace(pattern, '');

    return content.trimEnd() +
        '\n' + key + '=' + value + '\n';
}

try {
    if (!originalUrl) {
        throw new Error('DATABASE_URL ausente');
    }

    const url = new URL(originalUrl);

    const username = decodeURIComponent(
        url.username
    );

    if (!username.startsWith('postgres.')) {
        throw new Error(
            'Execute com a conta administrativa original'
        );
    }

    url.username =
        role + username.slice('postgres'.length);

    url.password = password;

    stage = 'ligacao administrativa';

    adminPool = await createPool();

    stage = 'criacao do utilizador';

    await transaction(adminPool, async db => {
        const existing = await db.query(
            'SELECT rolname FROM pg_roles WHERE rolname=$1',
            [role]
        );

        if (existing.rows.length) {
            throw new Error(
                'Utilizador ja existente; nao sera substituido'
            );
        }

        await db.query(`
            CREATE ROLE dinevo_app
            LOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOREPLICATION
            NOBYPASSRLS
            PASSWORD '${password}'
        `);

        await db.query(`
            GRANT USAGE ON SCHEMA ${schema}
            TO dinevo_app
        `);

        for (const table of tables) {
            const target = `${schema}.${table}`;

            await db.query(`
                ALTER TABLE ${target}
                ENABLE ROW LEVEL SECURITY
            `);

            const privileges =
                table === 'migrations'
                    ? 'SELECT'
                    : 'SELECT, INSERT, UPDATE, DELETE';

            await db.query(`
                GRANT ${privileges}
                ON TABLE ${target}
                TO dinevo_app
            `);

            await db.query(`
                CREATE POLICY dinevo_app_access
                ON ${target}
                FOR ALL
                TO dinevo_app
                USING (true)
                WITH CHECK (true)
            `);
        }
    });

    console.log('OK - utilizador PostgreSQL criado.');

    stage = 'teste da nova ligacao';

    process.env.DATABASE_URL = url.toString();

    appPool = await createPool();

    const identity = await appPool.query(`
        SELECT
            current_user AS username,
            rolsuper,
            rolcreatedb,
            rolcreaterole,
            rolbypassrls
        FROM pg_roles
        WHERE rolname=current_user
    `);

    const user = identity.rows[0];

    if (
        user.username !== role ||
        user.rolsuper ||
        user.rolcreatedb ||
        user.rolcreaterole ||
        user.rolbypassrls
    ) {
        throw new Error(
            'Privilegios inesperados'
        );
    }

    for (const table of tables) {
        await appPool.query(`
            SELECT COUNT(*)
            FROM ${schema}.${table}
        `);
    }

    const permission = await appPool.query(`
        SELECT has_schema_privilege(
            current_user,
            '${schema}',
            'CREATE'
        ) AS allowed
    `);

    if (permission.rows[0].allowed) {
        throw new Error(
            'Permissao CREATE inesperada'
        );
    }

    console.log('OK - acesso as 15 tabelas.');
    console.log('OK - privilegios administrativos desactivados.');

    stage = 'verificacao da chave de cifragem';

    const encrypted = await appPool.query(`
        SELECT
            (SELECT COUNT(*) FROM ${schema}.secrets)
            +
            (SELECT COUNT(*) FROM ${schema}.user_mfa)
            AS total
    `);

    const canRotate =
        Number(encrypted.rows[0].total) === 0;

    stage = 'actualizacao do ambiente';

    let content = readFileSync('.env', 'utf8');

    content = setEnv(
        content,
        'DATABASE_URL',
        '"' + url.toString() + '"'
    );

    content = setEnv(
        content,
        'CRON_SECRET',
        cronSecret
    );

    content = setEnv(
        content,
        'DINEVO_JOBS_ENABLED',
        'false'
    );

    content = setEnv(
        content,
        'DINEVO_PRODUCTION_READY',
        'false'
    );

    content = setEnv(
        content,
        'RATIX_LIVE_ENABLED',
        'false'
    );

    if (canRotate) {
        content = setEnv(
            content,
            'SECRET_KEY',
            randomBytes(32).toString('hex')
        );
    }

    writeFileSync('.env', content, 'utf8');

    console.log('OK - .env actualizado.');
    console.log('OK - CRON_SECRET substituida.');

    if (canRotate) {
        console.log('OK - SECRET_KEY substituida.');
    } else {
        console.log(
            'ATENCAO - existem dados cifrados. ' +
            'SECRET_KEY preservada; requer rotacao controlada.'
        );
    }

    console.log('');
    console.log('DINEVO: utilizador de producao preparado.');

} catch (error) {
    console.error(
        'Falha na etapa:',
        stage
    );

    console.error(
        'Codigo:',
        error.code || error.name
    );

    console.error(
        'Nao repita automaticamente caso o utilizador ja tenha sido criado.'
    );

    process.exitCode = 1;

} finally {
    if (appPool) await appPool.end();
    if (adminPool) await adminPool.end();
}
