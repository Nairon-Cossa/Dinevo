
import pg from 'pg';
import { readFileSync } from 'node:fs';

const { Client } = pg;

if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL não configurada.');
}

const url = new URL(process.env.DATABASE_URL);

// Utilizar exclusivamente a configuração SSL abaixo.
for (const key of [
    'sslmode',
    'sslrootcert',
    'sslcert',
    'sslkey'
]) {
    url.searchParams.delete(key);
}

const client = new Client({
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

async function testConnection() {
    try {
        await client.connect();

        const result = await client.query(`
            SELECT
                current_database() AS database,
                current_timestamp AS connected_at,
                version() AS version
        `);

        console.log(
            'Dinevo: ligação ao PostgreSQL estabelecida!'
        );

        console.table(result.rows);

    } catch (error) {
        console.error(
            'Erro de ligação:',
            error.message
        );

        process.exitCode = 1;

    } finally {
        await client.end();
    }
}

await testConnection();
