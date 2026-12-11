
import { test } from 'node:test';

import assert from 'node:assert/strict';

import {

    connectionOptions,

    transaction,

    put,

    rec

} from '../src/postgres/database.js';

// ==========================================
// DINEVO — TESTES POSTGRESQL
// ==========================================

// Cliente simulado para testar
// a camada de acesso a dados.

function fixture(failOn = '') {

    const calls = [];

    const client = {

        async query(sql, args) {

            calls.push([
                sql,
                args
            ]);

            if (sql === failOn) {

                throw Error('falha');

            }

            return {

                rows: [],

                rowCount: 0

            };

        },

        release(error) {

            calls.push([
                'RELEASE',
                error
            ]);

        }

    };

    return {

        calls,

        client,

        pool: {

            async connect() {

                return client;

            }

        }

    };

}

// ==========================================
// TESTE 1 — SEGURANÇA SSL
// ==========================================

test(

    'PostgreSQL TLS não pode ser desactivado pelo URI',

    () => {

        const options = connectionOptions({

            DATABASE_URL:

                'postgresql://u:p@host:5432/postgres?sslmode=disable',

            DATABASE_CA_PEM:

                'cert'

        });

        assert.equal(

            options.ssl.rejectUnauthorized,

            true

        );

        assert.equal(

            new URL(options.connectionString)

                .searchParams.has('sslmode'),

            false

        );

    }

);

// ==========================================
// TESTE 2 — TRANSAÇÕES
// ==========================================

test(

    'PostgreSQL transacção utiliza uma única ligação e confirma',

    async () => {

        const {

            calls,

            pool,

            client

        } = fixture();

        const result = await transaction(

            pool,

            async db => {

                assert.equal(
                    db,
                    client
                );

                return 7;

            }

        );

        assert.equal(
            result,
            7
        );

        assert.equal(

            calls[0][0],

            'BEGIN ISOLATION LEVEL SERIALIZABLE'

        );

        assert.equal(

            calls.at(-2)[0],

            'COMMIT'

        );

        assert.equal(

            calls.at(-1)[0],

            'RELEASE'

        );

    }

);

// ==========================================
// TESTE 3 — REVERSÃO DE OPERAÇÕES
// ==========================================

test(

    'PostgreSQL transacção reverte erros e permite ensaio sem persistência',

    async () => {

        const a = fixture();

        await assert.rejects(

            transaction(

                a.pool,

                async () => {

                    throw Error('teste');

                }

            )

        );

        assert.equal(

            a.calls.at(-2)[0],

            'ROLLBACK'

        );

        const b = fixture();

        await transaction(

            b.pool,

            async () => {},

            {

                rollbackOnly: true

            }

        );

        assert.equal(

            b.calls.at(-2)[0],

            'ROLLBACK'

        );

    }

);

// ==========================================
// TESTE 4 — ISOLAMENTO E CONFLITOS
// ==========================================

test(

    'PostgreSQL rejeita conflito de identificador e parametriza isolamento',

    async () => {

        const {

            client,

            calls

        } = fixture();

        await assert.rejects(

            put(

                client,

                'tenant-a',

                'menu',

                {

                    name: 'teste'

                },

                'id'

            ),

            /Conflito/

        );

        assert.match(

            calls[0][0],

            /r\.tenant_id\s*=\s*EXCLUDED\.tenant_id[\s\S]*AND\s*r\.kind\s*=\s*EXCLUDED\.kind/

        );

        assert.deepEqual(

            calls[0][1].slice(0, 3),

            [

                'id',

                'tenant-a',

                'menu'

            ]

        );

        assert.equal(

            await rec(

                client,

                'tenant-b',

                'menu',

                'id'

            ),

            undefined

        );

        assert.deepEqual(

            calls[1][1],

            [

                'tenant-b',

                'menu',

                'id'

            ]

        );

    }

);
