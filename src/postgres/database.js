
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ==========================================
// DINEVO — POSTGRESQL DATABASE
// Powered by Angels Path Agency
// ==========================================

export const schema = 'dinevo_staging';

const defaultCA = fileURLToPath(
    new URL(
        '../../certs/supabase-ca.crt',
        import.meta.url
    )
);

// Converter inteiros PostgreSQL de forma segura.

const safeInt = value => {

    const n = Number(value);

    if (!Number.isSafeInteger(n)) {

        throw new RangeError(
            'Inteiro PostgreSQL fora do intervalo seguro.'
        );

    }

    return n;

};

// ==========================================
// CONFIGURAÇÃO DA LIGAÇÃO
// ==========================================

export function connectionOptions(
    env = process.env,
    read = readFileSync
) {

    if (!env.DATABASE_URL) {

        throw new Error(
            'DATABASE_URL não configurada.'
        );

    }

    const url = new URL(
        env.DATABASE_URL
    );

    if (
        !['postgres:', 'postgresql:']
            .includes(url.protocol)
    ) {

        throw new Error(
            'URI PostgreSQL inválido.'
        );

    }

    // Impedir que parâmetros do URI
    // desactivem a validação SSL.

    for (
        const key of [
            ...url.searchParams.keys()
        ]
    ) {

        if (
            key.toLowerCase().startsWith('ssl')
        ) {

            url.searchParams.delete(key);

        }

    }

    // Permite utilizar um certificado local
    // ou uma variável de ambiente na nuvem.

    const ca =
        env.DATABASE_CA_PEM
            ?.replaceAll('\\n', '\n')

        || read(defaultCA, 'utf8');

    return {

        connectionString: url.toString(),

        ssl: {

            rejectUnauthorized: true,

            ca

        },

        max: 2,

        connectionTimeoutMillis: 10000,

        idleTimeoutMillis: 10000

    };

}

// ==========================================
// GESTÃO DE CONEXÕES
// ==========================================

export async function createPool(
    env = process.env
) {

    const { default: pg } =
        await import('pg');

    const pool = new pg.Pool({

        ...connectionOptions(env),

        types: {

            getTypeParser(oid, format) {

                // BIGINT utilizado em timestamps
                // e contagens PostgreSQL.

                if (
                    oid === 20 &&
                    (!format || format === 'text')
                ) {

                    return safeInt;

                }

                return pg.types.getTypeParser(
                    oid,
                    format
                );

            }

        }

    });

    pool.on('error', error => {

        console.error(

            'PostgreSQL: erro numa ligação inactiva.',

            error.code || 'UNKNOWN'

        );

    });

    return pool;

}

// ==========================================
// TRANSAÇÕES ATÓMICAS
// ==========================================

// Cada transacção utiliza uma única ligação.
//
// Não repetir automaticamente operações
// financeiras ou pagamentos externos.

export async function transaction(

    pool,

    work,

    {
        rollbackOnly = false,
        readOnly = false
    } = {}

) {

    const client = await pool.connect();

    let discard;

    let started = false;

    try {

        await client.query(

            `BEGIN ISOLATION LEVEL SERIALIZABLE${
                readOnly ? ' READ ONLY' : ''
            }`

        );

        started = true;

        await client.query(
            "SET LOCAL statement_timeout = '15s'"
        );

        await client.query(
            "SET LOCAL lock_timeout = '5s'"
        );

        const result = await work(client);

        await client.query(

            rollbackOnly

                ? 'ROLLBACK'

                : 'COMMIT'

        );

        started = false;

        return result;

    } catch (error) {

        if (started) {

            try {

                await client.query(
                    'ROLLBACK'
                );

            } catch {

                discard = new Error(
                    'Ligação PostgreSQL não recuperável.'
                );

            }

        } else {

            discard = error;

        }

        throw error;

    } finally {

        client.release(discard);

    }

}

// ==========================================
// CONSULTAS À BASE DE DADOS
// ==========================================

export async function get(
    db,
    text,
    ...params
) {

    const result = await db.query(
        text,
        params
    );

    return result.rows[0];

}

export async function all(
    db,
    text,
    ...params
) {

    const result = await db.query(
        text,
        params
    );

    return result.rows;

}

export async function run(
    db,
    text,
    ...params
) {

    const result = await db.query(
        text,
        params
    );

    return {

        changes: result.rowCount

    };

}

// ==========================================
// SERIALIZAÇÃO DE REGISTOS
// ==========================================

const decode = row =>

    row && ({

        ...row.data,

        id: row.id,

        created: row.created,

        updated: row.updated

    });

// ==========================================
// ISOLAMENTO ENTRE RESTAURANTES
// ==========================================

export async function list(
    db,
    tenantId,
    kind
) {

    const rows = await all(

        db,

        `SELECT
            id,
            data,
            created,
            updated

         FROM ${schema}.records

         WHERE tenant_id = $1
         AND kind = $2

         ORDER BY created DESC, id DESC`,

        tenantId,

        kind

    );

    return rows.map(decode);

}

export async function rec(
    db,
    tenantId,
    kind,
    recordId
) {

    return decode(

        await get(

            db,

            `SELECT
                id,
                data,
                created,
                updated

             FROM ${schema}.records

             WHERE tenant_id = $1
             AND kind = $2
             AND id = $3`,

            tenantId,

            kind,

            recordId

        )

    );

}

// ==========================================
// INSERÇÃO E ACTUALIZAÇÃO
// ==========================================

// As operações de escrita dos serviços
// devem utilizar uma transacção.

export async function put(

    db,

    tenantId,

    kind,

    data,

    recordId = randomUUID()

) {

    const clean = { ...data };

    delete clean.id;
    delete clean.created;
    delete clean.updated;

    const timestamp = Date.now();

    const row = await get(

        db,

        `INSERT INTO ${schema}.records AS r (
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
            $3,
            $4::jsonb,
            $5,
            $5
        )

        ON CONFLICT(id)

        DO UPDATE SET

            data = EXCLUDED.data,

            updated = EXCLUDED.updated

        WHERE
            r.tenant_id = EXCLUDED.tenant_id

        AND
            r.kind = EXCLUDED.kind

        RETURNING
            id,
            data,
            created,
            updated`,

        recordId,

        tenantId,

        kind,

        JSON.stringify(clean),

        timestamp

    );

    if (!row) {

        throw new Error(
            'Conflito de identificador fora do restaurante ou módulo.'
        );

    }

    return decode(row);

}

// ==========================================
// ELIMINAÇÃO SEGURA
// ==========================================

export async function del(
    db,
    tenantId,
    kind,
    recordId
) {

    return run(

        db,

        `DELETE FROM ${schema}.records

         WHERE tenant_id = $1

         AND kind = $2

         AND id = $3`,

        tenantId,

        kind,

        recordId

    );

}

// ==========================================
// AUDITORIA
// ==========================================

export async function audit(

    db,

    tenantId,

    actor,

    action,

    target = ''

) {

    return run(

        db,

        `INSERT INTO ${schema}.audit (
            id,
            tenant_id,
            actor,
            action,
            target,
            created
        )

        VALUES (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6
        )`,

        randomUUID(),

        tenantId,

        actor,

        action,

        target,

        Date.now()

    );

}
