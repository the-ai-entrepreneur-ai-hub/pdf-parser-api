import { Actor } from 'apify';
import http from 'node:http';
import fetch from 'node-fetch';
import pdf from 'pdf-parse/lib/pdf-parse.js';

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
const FETCH_TIMEOUT = 60_000; // 60 seconds
const PORT = process.env.ACTOR_STANDBY_PORT
    ? Number(process.env.ACTOR_STANDBY_PORT)
    : 8080;

// ---------------------------------------------------------------------------
// CORS helpers
// ---------------------------------------------------------------------------
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonResponse(res, statusCode, body) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        ...CORS_HEADERS,
    });
    res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// PDF fetching + parsing
// ---------------------------------------------------------------------------
async function fetchAndParsePdf(url) {
    if (!url || typeof url !== 'string') {
        throw Object.assign(new Error('Missing or invalid "url" parameter.'), { statusCode: 400 });
    }

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw Object.assign(new Error(`Invalid URL: ${url}`), { statusCode: 400 });
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw Object.assign(new Error('URL must use http or https protocol.'), { statusCode: 400 });
    }

    // Fetch the PDF with timeout
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

    let response;
    try {
        response = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; ApifyPDFParser/1.0)',
                Accept: 'application/pdf,*/*',
            },
        });
    } catch (err) {
        clearTimeout(timer);
        if (err.name === 'AbortError') {
            throw Object.assign(new Error('PDF download timed out (60 s limit).'), { statusCode: 408 });
        }
        throw Object.assign(new Error(`Failed to fetch PDF: ${err.message}`), { statusCode: 502 });
    }
    clearTimeout(timer);

    if (!response.ok) {
        throw Object.assign(
            new Error(`PDF download failed with HTTP ${response.status}: ${response.statusText}`),
            { statusCode: 502 },
        );
    }

    // Check content-length if available
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_FILE_SIZE) {
        throw Object.assign(
            new Error(`PDF exceeds 50 MB size limit (${(contentLength / 1024 / 1024).toFixed(1)} MB).`),
            { statusCode: 413 },
        );
    }

    // Stream into buffer with size guard
    const chunks = [];
    let totalSize = 0;
    for await (const chunk of response.body) {
        totalSize += chunk.length;
        if (totalSize > MAX_FILE_SIZE) {
            throw Object.assign(
                new Error(`PDF exceeds 50 MB size limit during download.`),
                { statusCode: 413 },
            );
        }
        chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);

    if (buffer.length < 5) {
        throw Object.assign(new Error('Downloaded file is empty or too small to be a valid PDF.'), { statusCode: 422 });
    }

    // Quick magic-byte check
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
        throw Object.assign(new Error('The file does not appear to be a valid PDF (missing %PDF- header).'), { statusCode: 422 });
    }

    // Parse
    const startTime = Date.now();
    let data;
    try {
        data = await pdf(buffer);
    } catch (err) {
        const msg = err.message || '';
        if (/password/i.test(msg) || /encrypted/i.test(msg)) {
            throw Object.assign(new Error('PDF is password-protected and cannot be parsed.'), { statusCode: 422 });
        }
        throw Object.assign(new Error(`Failed to parse PDF: ${msg}`), { statusCode: 422 });
    }
    const processingTimeMs = Date.now() - startTime;

    const info = data.info || {};
    const meta = data.metadata;
    const text = data.text || '';

    // Build structured metadata
    const metadata = {
        title: info.Title || (meta?.get?.('dc:title') ?? null),
        author: info.Author || (meta?.get?.('dc:creator') ?? null),
        subject: info.Subject || (meta?.get?.('dc:subject') ?? null),
        creator: info.Creator || null,
        producer: info.Producer || null,
        creationDate: info.CreationDate || null,
        modDate: info.ModDate || null,
    };

    return {
        success: true,
        pages: data.numpages,
        text,
        metadata,
        pdfVersion: data.version || null,
        textLength: text.length,
        wordCount: text.split(/\s+/).filter(Boolean).length,
        processingTimeMs,
    };
}

// ---------------------------------------------------------------------------
// Request body reader
// ---------------------------------------------------------------------------
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > 1_048_576) {
                reject(Object.assign(new Error('Request body too large (max 1 MB).'), { statusCode: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        req.on('error', reject);
    });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
async function main() {
    await Actor.init();

    const server = http.createServer(async (req, res) => {
        // Handle CORS preflight
        if (req.method === 'OPTIONS') {
            res.writeHead(204, CORS_HEADERS);
            res.end();
            return;
        }

        const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

        // ---- Health check ----
        if (pathname === '/health' && req.method === 'GET') {
            jsonResponse(res, 200, {
                status: 'ok',
                actor: 'pdf-parser-api',
                timestamp: new Date().toISOString(),
            });
            return;
        }

        // ---- Root = same as /health for standby probe ----
        if (pathname === '/' && req.method === 'GET' && !urlObj.searchParams.has('url')) {
            jsonResponse(res, 200, {
                status: 'ok',
                actor: 'pdf-parser-api',
                usage: {
                    GET: '/parse?url=https://example.com/file.pdf',
                    POST: '/parse  body: { "url": "https://example.com/file.pdf" }',
                    health: '/health',
                },
            });
            return;
        }

        // ---- Parse endpoint ----
        if (pathname === '/parse' || pathname === '/') {
            let pdfUrl;

            if (req.method === 'GET') {
                pdfUrl = urlObj.searchParams.get('url');
            } else if (req.method === 'POST') {
                try {
                    const body = await readBody(req);
                    const json = JSON.parse(body);
                    pdfUrl = json.url;
                } catch (err) {
                    jsonResponse(res, 400, {
                        success: false,
                        error: 'Invalid JSON body. Expected: { "url": "https://..." }',
                    });
                    return;
                }
            } else {
                jsonResponse(res, 405, { success: false, error: 'Method not allowed. Use GET or POST.' });
                return;
            }

            try {
                const result = await fetchAndParsePdf(pdfUrl);

                // Charge per successful parse
                try {
                    await Actor.charge({ eventName: 'pdf-parsed', count: 1 });
                } catch {
                    // Charging may fail in local/test environments — don't block the response
                }

                jsonResponse(res, 200, result);
            } catch (err) {
                const status = err.statusCode || 500;
                jsonResponse(res, status, {
                    success: false,
                    error: err.message || 'Internal server error.',
                });
            }
            return;
        }

        // ---- 404 ----
        jsonResponse(res, 404, { success: false, error: `Unknown endpoint: ${pathname}` });
    });

    server.listen(PORT, () => {
        console.log(`PDF Parser API listening on port ${PORT}`);
    });

    // Keep the actor alive in standby mode
    // Apify will send SIGTERM when it's time to shut down
    process.on('SIGTERM', async () => {
        console.log('Received SIGTERM, shutting down...');
        server.close();
        await Actor.exit();
    });
}

main().catch(async (err) => {
    console.error('Fatal error:', err);
    await Actor.exit(1);
});
