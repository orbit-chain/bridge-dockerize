const HEX_BYTES = /^0x([0-9a-fA-F]{2})*$/;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^[0-9]+$/;
const HEX_UINT = /^0x[0-9a-fA-F]+$/;

function isHexBytes(value, byteLength) {
    if (typeof value !== 'string' || !HEX_BYTES.test(value)) return false;
    if (byteLength === undefined) return true;
    return value.length === 2 + byteLength * 2;
}

function toHexBuffer(value) {
    if (typeof value !== 'string') {
        throw new TypeError(`hex string expected, got ${typeof value}`);
    }
    const hex = value.startsWith('0x') ? value : `0x${value}`;
    if (!HEX_BYTES.test(hex)) {
        throw new TypeError(`invalid hex bytes: ${value}`);
    }
    return Buffer.from(hex.slice(2), 'hex');
}

function normalizeHash32(value) {
    if (typeof value !== 'string' || !HEX_32.test(value)) return;
    return value.toLowerCase();
}

function isDecimalString(value) {
    return (typeof value === 'string' || typeof value === 'number') && DECIMAL.test(String(value));
}

function assertBytes32Array(arr) {
    if (!Array.isArray(arr) || arr.some(v => typeof v !== 'string' || !HEX_32.test(v))) {
        throw new TypeError(`invalid bytes32[]: ${JSON.stringify(arr)}`);
    }
    return arr;
}

function assertUintArray(arr) {
    if (!Array.isArray(arr)) {
        throw new TypeError(`invalid uint[]: ${JSON.stringify(arr)}`);
    }
    for (const v of arr) {
        if (v === null || v === undefined || !(DECIMAL.test(String(v)) || (typeof v === 'string' && HEX_UINT.test(v)))) {
            throw new TypeError(`invalid uint[] element: ${v}`);
        }
        if (typeof v === 'number' && !Number.isSafeInteger(v)) {
            throw new TypeError(`unsafe uint[] element: ${v}`);
        }
    }
    return arr;
}

function isSwapDataAllowed(data) {
    if (process.env.SWAP_DATA_ENABLED === 'true') return true;
    return data === '0x' || data === '';
}

const CLOSED_CHAIN = 'SILICON';
const CLOSED_AT = 1798686000;
const closedAt = /^[0-9]{10}$/.test(process.env.SILICON_CLOSED_AT || '') ? Number(process.env.SILICON_CLOSED_AT) : CLOSED_AT;
const closedLogged = new Set();

function isChainClosed(params) {
    if (Date.now() < closedAt * 1000) return false;
    if (![params.fromChain, params.toChain].some(chain => String(chain).toUpperCase() === CLOSED_CHAIN)) return false;
    const key = `${params.fromChain}:${params.toChain}:${Array.isArray(params.bytes32s) ? params.bytes32s[1] : ''}`;
    if (!closedLogged.has(key)) {
        if (closedLogged.size >= 1000) closedLogged.clear();
        closedLogged.add(key);
        logger.info(`[CLOSED] ${CLOSED_CHAIN} ${key}`);
    }
    return true;
}

function getChainInstance(name) {
    if (typeof name !== 'string' || !global.instances) return;
    const key = name.toLowerCase();
    if (key === 'gov') return;
    if (!Object.prototype.hasOwnProperty.call(global.instances, key)) return;
    const instance = global.instances[key];
    if (!instance || typeof instance.validateSwap !== 'function' || typeof instance.isValidAddress !== 'function') return;
    return instance;
}

module.exports = {
    isHexBytes,
    toHexBuffer,
    normalizeHash32,
    isDecimalString,
    assertBytes32Array,
    assertUintArray,
    isSwapDataAllowed,
    getChainInstance,
    isChainClosed,
};
