
import {
    createHandler
} from '../src/postgres/server.js';

const handler = createHandler();

export default async function vercelHandler(
    req,
    res
) {
    const url = new URL(
        req.url,
        'http://localhost'
    );

    const path =
        url.searchParams.get('__dinevo_path') ??
        req.query?.__dinevo_path;

    if (
        ['/api/index', '/api/index.js']
            .includes(url.pathname)
    ) {
        if (
            typeof path !== 'string' ||

            !(
                path.startsWith('/api/') ||
                path.startsWith('/media/') ||
                path === '/health'
            )
        ) {
            res.statusCode = 404;

            res.setHeader(
                'Content-Type',
                'application/json'
            );

            return res.end(
                JSON.stringify({
                    error: 'Não encontrado.'
                })
            );
        }

        url.pathname = path;
    }

    url.searchParams.delete('__dinevo_path');

    req.url =
        url.pathname + url.search;

    return handler(req, res);
}
