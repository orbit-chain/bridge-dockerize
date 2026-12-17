const http = require('http');
const https = require('https');
const zlib = require('zlib');

const TIMEOUT = 20 * 1000;
const RESPONSE_LIMIT = 16 * 1024 * 1024;

const agents = {
    'http:': new http.Agent({ keepAlive: true }),
    'https:': new https.Agent({ keepAlive: true }),
};

const decoders = {
    gzip: () => zlib.createGunzip(),
    'x-gzip': () => zlib.createGunzip(),
    deflate: () => zlib.createInflate(),
    br: () => zlib.createBrotliDecompress(),
};

function send(url, options = {}) {
    return new Promise((resolve, reject) => {
        let target;
        try {
            target = new URL(url);
        } catch (e) {
            return reject(new Error('invalid url'));
        }
        const transport = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
        if (!transport) return reject(new Error('unsupported protocol'));

        const body = options.body === undefined ? null : Buffer.from(options.body);
        const headers = Object.assign({ 'accept-encoding': 'identity' }, options.headers);
        if (body) headers['content-length'] = body.length;

        let settled = false;
        let req;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) {
                if (req) req.destroy();
                return reject(error);
            }
            resolve(value);
        };
        const timer = setTimeout(() => finish(new Error(`timeout: ${target.host}`)), options.timeout || TIMEOUT);

        req = transport.request(target, { method: options.method || 'GET', headers, agent: agents[target.protocol] }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400) {
                res.resume();
                return finish(new Error(`redirect refused: ${target.host}`));
            }

            const encoding = String(res.headers['content-encoding'] || 'identity').trim().toLowerCase();
            let stream = res;
            if (encoding !== 'identity' && encoding !== '') {
                if (!decoders[encoding]) {
                    res.resume();
                    return finish(new Error(`unsupported encoding: ${target.host}`));
                }
                stream = res.pipe(decoders[encoding]());
                res.on('error', finish);
            }

            const chunks = [];
            let size = 0;
            stream.on('data', chunk => {
                size += chunk.length;
                if (size > RESPONSE_LIMIT) {
                    stream.destroy();
                    return finish(new Error(`response too large: ${target.host}`));
                }
                chunks.push(chunk);
            });
            stream.on('error', finish);
            stream.on('end', () => finish(null, { status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', finish);
        req.end(body);
    });
}

async function json(url, options = {}) {
    const init = Object.assign({}, options);
    if (init.query) {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(init.query)) {
            if (value !== undefined && value !== null) query.append(key, String(value));
        }
        const text = query.toString();
        if (text) url += (url.includes('?') ? '&' : '?') + text;
    }
    if (init.json !== undefined) {
        init.body = JSON.stringify(init.json);
        init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers);
        if (!init.method) init.method = 'POST';
    }
    const response = await send(url, init);
    if (response.status < 200 || response.status >= 300) {
        const error = new Error(`status ${response.status}`);
        error.statusCode = response.status;
        throw error;
    }
    return JSON.parse(response.text);
}

function harden(axios) {
    axios.defaults.maxRedirects = 0;
    axios.defaults.maxContentLength = RESPONSE_LIMIT;
    axios.defaults.maxBodyLength = RESPONSE_LIMIT;
}

module.exports = { send, json, harden, TIMEOUT, RESPONSE_LIMIT };
