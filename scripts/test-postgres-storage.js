
import assert from 'node:assert/strict';

import { randomUUID } from 'node:crypto';

import {

    createPool,

    transaction,

    get,

    rec,

    put,

    list,

    del,

    schema

} from '../src/postgres/database.js';

// ==========================================
// DINEVO — TESTE REAL POSTGRESQL
// ==========================================

let pool;

let stage = 'ligação';

try {

    pool = await createPool();

    const testId = randomUUID();

    const fakeTenant = randomUUID();

    let tenant;

    // ======================================
    // 1. VERIFICAR ESQUEMA E DADOS
    // ======================================

    stage = 'leitura do esquema';

    await transaction(

        pool,

        async db => {

            const tables = await get(

                db,

                `SELECT count(*) AS n

                 FROM pg_tables

                 WHERE schemaname = $1`,

                schema

            );

            assert.equal(tables.n, 15);

            const sample = await get(

                db,

                `SELECT id

                 FROM ${schema}.tenants

                 ORDER BY created

                 LIMIT 1`

            );

            assert.ok(

                sample,

                'Não existe restaurante para o teste.'

            );

            tenant = sample.id;

            const products = await list(

                db,

                tenant,

                'menu'

            );

            assert.ok(
                Array.isArray(products)
            );

        },

        {

            readOnly: true

        }

    );

    console.log(
        'OK — esquema e leitura de dados'
    );

    // ======================================
    // 2. VERIFICAR ESCRITA E ISOLAMENTO
    // ======================================

    stage = 'escrita e isolamento';

    await transaction(

        pool,

        async db => {

            const record = await put(

                db,

                tenant,

                '__migration_probe',

                {

                    sample: 'Dinevo — teste',

                    number: 1250

                },

                testId

            );

            assert.equal(
                record.number,
                1250
            );

            assert.equal(
                typeof record.created,
                'number'
            );

            // Confirmar leitura.

            assert.deepEqual(

                await rec(

                    db,

                    tenant,

                    '__migration_probe',

                    testId

                ),

                record

            );

            // Outro restaurante não pode
            // consultar o mesmo registo.

            assert.equal(

                await rec(

                    db,

                    fakeTenant,

                    '__migration_probe',

                    testId

                ),

                undefined

            );

            // Outro módulo também não pode
            // utilizar o mesmo registo.

            assert.equal(

                await rec(

                    db,

                    tenant,

                    'orders',

                    testId

                ),

                undefined

            );

            // Impedir eliminação
            // por outro restaurante.

            const deletion = await del(

                db,

                fakeTenant,

                '__migration_probe',

                testId

            );

            assert.equal(
                deletion.changes,
                0
            );

            // Actualizar o registo.

            const updated = await put(

                db,

                tenant,

                '__migration_probe',

                {

                    number: 2500

                },

                testId

            );

            assert.equal(
                updated.number,
                2500
            );

            // Preservar a data de criação.

            assert.equal(

                updated.created,

                record.created

            );

            // Impedir conflitos de identificação
            // entre módulos diferentes.

            await assert.rejects(

                () => put(

                    db,

                    tenant,

                    'orders',

                    {

                        number: 1

                    },

                    testId

                ),

                /Conflito/

            );

            const verified = await rec(

                db,

                tenant,

                '__migration_probe',

                testId

            );

            assert.equal(

                verified.number,

                2500

            );

        },

        {

            rollbackOnly: true

        }

    );

    console.log(

        'OK — inserção, actualização e isolamento por restaurante/módulo'

    );

    // ======================================
    // 3. CONFIRMAR REVERSÃO
    // ======================================

    stage = 'confirmação de rollback';

    await transaction(

        pool,

        async db => {

            assert.equal(

                await rec(

                    db,

                    tenant,

                    '__migration_probe',

                    testId

                ),

                undefined

            );

        },

        {

            readOnly: true

        }

    );

    console.log(

        'OK — rollback confirmado; nenhum registo de teste persistiu'

    );

    console.log('');

    console.log(

        'Dinevo: camada de dados PostgreSQL validada.'

    );

    console.log(

        'A aplicação principal continua em SQLite.'

    );

} catch (error) {

    // Não apresentar credenciais,
    // consultas privadas ou dados pessoais.

    console.error(

        'Falha na etapa:',

        stage,

        '| código:',

        error.code || error.name

    );

    process.exitCode = 1;

} finally {

    if (pool) {

        await pool.end();

    }

}
