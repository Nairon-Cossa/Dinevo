
// Dinevo 2.0.2 — importação inicial para um esquema privado PostgreSQL.
// Uso: node --env-file=.env scripts/migrate-postgres.js caminho.sqlite [--apply]

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const [source, ...flags] = process.argv.slice(2);

if (!source || flags.some(flag => flag !== '--apply')) {
    console.error(
        'Uso: node --env-file=.env scripts/migrate-postgres.js caminho.sqlite [--apply]'
    );

    process.exit(1);
}

const apply = flags.includes('--apply');

const schema = 'dinevo_staging';

// A ordem respeita as dependências de chaves estrangeiras.

const tables = [

    [
        'migrations',
        `
        version integer PRIMARY KEY,
        applied_at bigint NOT NULL
        `
    ],

    [
        'tenants',
        `
        id text PRIMARY KEY,
        slug text UNIQUE NOT NULL,
        name text NOT NULL,
        plan text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        paid_until bigint,
        settings jsonb NOT NULL DEFAULT '{}'::jsonb,
        created bigint NOT NULL
        `
    ],

    [
        'users',
        `
        id text PRIMARY KEY,
        tenant_id text REFERENCES dinevo_staging.tenants(id),
        email text UNIQUE NOT NULL,
        name text NOT NULL,
        role text NOT NULL,
        password text NOT NULL,
        active integer NOT NULL DEFAULT 1,
        created bigint NOT NULL
        `
    ],

    [
        'sessions',
        `
        token text PRIMARY KEY,
        user_id text NOT NULL REFERENCES dinevo_staging.users(id),
        expires bigint NOT NULL
        `
    ],

    [
        'records',
        `
        id text PRIMARY KEY,
        tenant_id text NOT NULL REFERENCES dinevo_staging.tenants(id),
        kind text NOT NULL,
        data jsonb NOT NULL,
        created bigint NOT NULL,
        updated bigint NOT NULL
        `
    ],

    [
        'audit',
        `
        id text PRIMARY KEY,
        tenant_id text,
        actor text,
        action text NOT NULL,
        target text,
        created bigint NOT NULL
        `
    ],

    [
        'secrets',
        `
        tenant_id text NOT NULL REFERENCES dinevo_staging.tenants(id),
        name text NOT NULL,
        value text NOT NULL,
        PRIMARY KEY (tenant_id, name)
        `
    ],

    [
        'members',
        `
        id text PRIMARY KEY,
        tenant_id text NOT NULL REFERENCES dinevo_staging.tenants(id),
        email text NOT NULL,
        name text NOT NULL,
        phone text NOT NULL,
        password text NOT NULL,
        consent integer NOT NULL DEFAULT 0,
        created bigint NOT NULL,
        UNIQUE (tenant_id, email)
        `
    ],

    [
        'guest_sessions',
        `
        token text PRIMARY KEY,
        member_id text NOT NULL REFERENCES dinevo_staging.members(id),
        expires bigint NOT NULL
        `
    ],

    [
        'user_permissions',
        `
        user_id text PRIMARY KEY REFERENCES dinevo_staging.users(id),
        features text NOT NULL
        `
    ],

    [
        'account_tokens',
        `
        token text PRIMARY KEY,
        user_id text NOT NULL REFERENCES dinevo_staging.users(id),
        purpose text NOT NULL,
        expires bigint NOT NULL,
        created bigint NOT NULL
        `
    ],

    [
        'verified_emails',
        `
        user_id text PRIMARY KEY REFERENCES dinevo_staging.users(id),
        verified_at bigint NOT NULL
        `
    ],

    [
        'user_mfa',
        `
        user_id text PRIMARY KEY REFERENCES dinevo_staging.users(id),
        secret text NOT NULL,
        enabled integer NOT NULL DEFAULT 0,
        last_step bigint NOT NULL DEFAULT -1,
        created bigint NOT NULL
        `
    ],

    [
        'mfa_recovery',
        `
        user_id text NOT NULL REFERENCES dinevo_staging.users(id),
        digest text NOT NULL,
        PRIMARY KEY (user_id, digest)
        `
    ],

    [
        'user_branches',
        `
        user_id text PRIMARY KEY REFERENCES dinevo_staging.users(id),
        branch_id text NOT NULL
        `
    ]

];

// Estrutura esperada da base de dados original.

const expectedColumns = {

    migrations:
        'version applied_at',

    tenants:
        'id slug name plan status paid_until settings created',

    users:
        'id tenant_id email name role password active created',

    sessions:
        'token user_id expires',

    records:
        'id tenant_id kind data created updated',

    audit:
        'id tenant_id actor action target created',

    secrets:
        'tenant_id name value',

    members:
        'id tenant_id email name phone password consent created',

    guest_sessions:
        'token member_id expires',

    user_permissions:
        'user_id features',

    account_tokens:
        'token user_id purpose expires created',

    verified_emails:
        'user_id verified_at',

    user_mfa:
        'user_id secret enabled last_step created',

    mfa_recovery:
        'user_id digest',

    user_branches:
        'user_id branch_id'

};

// Sessões e tokens temporários não serão reutilizados.

const temporary = new Set([
    'sessions',
    'guest_sessions',
    'account_tokens'
]);

// Protecção dos identificadores SQL.

const ident = name =>
    '"' + name.replaceAll('"', '""') + '"';

let sqlite;

let client;

let inTransaction = false;

let stage = 'verificação local';

try {

    // =========================================
    // 1. VERIFICAR A BASE DE DADOS SQLITE
    // =========================================

    const file = resolve(source);

    if (!statSync(file).isFile()) {
        throw Error('Cópia inválida.');
    }

    sqlite = new DatabaseSync(
        file,
        {
            readOnly: true
        }
    );

    sqlite.exec('BEGIN');

    // Verificar integridade.

    const integrity = sqlite
        .prepare('PRAGMA integrity_check')
        .all();

    if (
        integrity.some(
            row => row.integrity_check !== 'ok'
        )
    ) {
        throw Error(
            'Integridade SQLite inválida.'
        );
    }

    // Verificar referências entre tabelas.

    const foreignKeys = sqlite
        .prepare('PRAGMA foreign_key_check')
        .all();

    if (foreignKeys.length) {

        throw Error(
            'Existem referências inválidas na base de dados.'
        );

    }

    // Confirmar a estrutura da versão 2.0.2.

    const actual = sqlite
        .prepare(`
            SELECT name
            FROM sqlite_master
            WHERE type = 'table'
            AND name NOT LIKE 'sqlite_%'
        `)
        .all()
        .map(row => row.name)
        .sort();

    const expectedTables = tables
        .map(([name]) => name)
        .sort();

    if (
        actual.join(',') !==
        expectedTables.join(',')
    ) {

        throw Error(
            'A estrutura não corresponde à versão 2.0.2.'
        );

    }

    // =========================================
    // 2. VALIDAR COLUNAS E REGISTOS
    // =========================================

    const counts = new Map();

    for (const [name] of tables) {

        const columns = sqlite
            .prepare(
                `PRAGMA table_info(${ident(name)})`
            )
            .all()
            .map(row => row.name);

        const expected =
            expectedColumns[name].split(' ');

        if (
            columns.length !== expected.length ||

            expected.some(
                column => !columns.includes(column)
            )
        ) {

            throw Error(
                `Colunas incompatíveis: ${name}`
            );

        }

        const count = sqlite
            .prepare(`
                SELECT count(*) AS n
                FROM ${ident(name)}
            `)
            .get()
            .n;

        counts.set(name, count);

        // Validar os campos JSON antes da migração.

        const fields =

            name === 'tenants'
                ? ['settings']

                : name === 'records'
                    ? ['data']

                    : name === 'user_permissions'
                        ? ['features']

                        : [];

        for (const field of fields) {

            const rows = sqlite
                .prepare(`
                    SELECT ${ident(field)} AS v
                    FROM ${ident(name)}
                `)
                .iterate();

            for (const row of rows) {

                JSON.parse(row.v);

            }

        }

    }

    // Apresentar apenas as quantidades,
    // sem expor informações pessoais.

    console.table(

        tables.map(([name]) => ({

            tabela: name,

            origem: counts.get(name),

            a_importar: temporary.has(name)

                ? 0

                : counts.get(name)

        }))

    );

    // =========================================
    // 3. MODO DE VERIFICAÇÃO
    // =========================================

    if (!apply) {

        console.log(
            'Verificação local concluída. Nenhum dado enviado para o Supabase.'
        );

    } else {

        // =========================================
        // 4. CONFIGURAR POSTGRESQL
        // =========================================

        stage = 'configuração PostgreSQL';

        if (!process.env.DATABASE_URL) {

            throw Error(
                'DATABASE_URL não configurada.'
            );

        }

        const url = new URL(
            process.env.DATABASE_URL
        );

        if (
            !['postgres:', 'postgresql:']
                .includes(url.protocol)
        ) {

            throw Error(
                'URL PostgreSQL inválida.'
            );

        }

        // Utilizar exclusivamente a configuração
        // SSL definida abaixo.

        for (
            const key of [...url.searchParams.keys()]
        ) {

            if (
                key.toLowerCase().startsWith('ssl')
            ) {

                url.searchParams.delete(key);

            }

        }

        const { default: pg } =
            await import('pg');

        client = new pg.Client({

            connectionString: url.toString(),

            ssl: {

                rejectUnauthorized: true,

                ca: readFileSync(
                    './certs/supabase-ca.crt',
                    'utf8'
                )

            },

            connectionTimeoutMillis: 10000

        });

        // =========================================
        // 5. ESTABELECER LIGAÇÃO
        // =========================================

        stage = 'ligação PostgreSQL';

        await client.connect();

        // =========================================
        // 6. CRIAR ESQUEMA PRIVADO
        // =========================================

        stage = 'criação do esquema privado';

        await client.query('BEGIN');

        inTransaction = true;

        // Sem IF NOT EXISTS.
        // Se o esquema já existir, a operação
        // termina sem sobrescrever os dados.

        await client.query(`
            CREATE SCHEMA ${schema}
        `);

        await client.query(`
            REVOKE ALL ON SCHEMA ${schema}
            FROM PUBLIC, anon, authenticated, service_role
        `);

        // =========================================
        // 7. CRIAR TABELAS
        // =========================================

        for (const [name, definition] of tables) {

            stage = `criação da tabela ${name}`;

            const target =
                `${schema}.${ident(name)}`;

            await client.query(`
                CREATE TABLE ${target} (
                    ${definition}
                )
            `);

            // Activar Row Level Security.

            await client.query(`
                ALTER TABLE ${target}
                ENABLE ROW LEVEL SECURITY
            `);

            // Impedir acesso directo através
            // dos papéis públicos do Supabase.

            await client.query(`
                REVOKE ALL ON TABLE ${target}
                FROM PUBLIC, anon, authenticated, service_role
            `);

        }

        // =========================================
        // 8. CRIAR ÍNDICES
        // =========================================

        await client.query(`
            CREATE INDEX records_scope
            ON ${schema}.records (
                tenant_id,
                kind,
                created
            )
        `);

        await client.query(`
            CREATE INDEX records_scope_updated
            ON ${schema}.records (
                tenant_id,
                kind,
                updated
            )
        `);

        await client.query(`
            CREATE INDEX audit_scope
            ON ${schema}.audit (
                tenant_id,
                created
            )
        `);

        // =========================================
        // 9. IMPORTAR DADOS
        // =========================================

        for (const [name] of tables) {

            stage = `importação de ${name}`;

            // Não reutilizar sessões antigas.

            if (temporary.has(name)) {
                continue;
            }

            const columns =
                expectedColumns[name].split(' ');

            const columnList =
                columns.map(ident).join(',');

            const target =
                `${schema}.${ident(name)}`;

            const placeholders = columns
                .map(
                    (_, index) => '$' + (index + 1)
                )
                .join(',');

            const sql = `
                INSERT INTO ${target} (
                    ${columnList}
                )
                VALUES (
                    ${placeholders}
                )
            `;

            const rows = sqlite
                .prepare(`
                    SELECT ${columnList}
                    FROM ${ident(name)}
                `)
                .iterate();

            for (const row of rows) {

                await client.query(

                    sql,

                    columns.map(
                        key => row[key]
                    )

                );

            }

        }

        // =========================================
        // 10. VALIDAR IMPORTAÇÃO
        // =========================================

        stage = 'validação das contagens';

        for (const [name] of tables) {

            const result = await client.query(`
                SELECT count(*) AS n
                FROM ${schema}.${ident(name)}
            `);

            const expected = temporary.has(name)

                ? 0

                : counts.get(name);

            if (
                BigInt(result.rows[0].n) !==
                BigInt(expected)
            ) {

                throw Error(
                    `Contagem divergente: ${name}`
                );

            }

        }

        // =========================================
        // 11. CONFIRMAR TRANSACÇÃO
        // =========================================

        stage = 'confirmação da transacção';

        await client.query('COMMIT');

        inTransaction = false;

        console.log(
            'Importação concluída: dinevo_staging. Contagens verificadas.'
        );

        console.log(
            'O Dinevo continua a utilizar SQLite; a importação não altera o motor da aplicação.'
        );

    }

} catch (error) {

    // =========================================
    // 12. TRATAMENTO DE ERROS
    // =========================================

    if (inTransaction && client) {

        try {

            await client.query('ROLLBACK');

            console.error(
                'Transacção revertida.'
            );

        } catch {

            console.error(
                'Não foi possível confirmar a reversão; verifique o esquema antes de repetir.'
            );

        }

    }

    // Não mostrar credenciais ou informações
    // pessoais em erros remotos.

    console.error(
        `Falha na etapa: ${stage}. Código: ${error.code || 'VALIDACAO'}.`
    );

    if (stage === 'verificação local') {

        console.error(error.message);

    }

    process.exitCode = 1;

} finally {

    // =========================================
    // 13. ENCERRAR LIGAÇÕES
    // =========================================

    if (client) {

        await client.end().catch(() => {});

    }

    if (sqlite) {

        sqlite.close();

    }

}
