const api = require('./api');

const FEED_TTL = 20 * 1000;

const feeds = new Map();

async function loadAll(vaultChain) {
    const response = await api.orbit.get(`/bridge/pending-relays`, {
        vault_chain: vaultChain,
    });
    if (!response || response.status !== 'success' || !Array.isArray(response.data)) {
        throw new Error(`invalid response: ${response && response.status}`);
    }
    return response.data;
}

async function getRelays(vaultChain, originChain) {
    const now = Date.now();
    let feed = feeds.get(vaultChain);
    if (!feed || now - feed.at > FEED_TTL) {
        feed = { at: now, promise: loadAll(vaultChain) };
        feed.promise.catch(() => {});
        feeds.set(vaultChain, feed);
    }

    const rows = await feed.promise;
    return { status: 'success', data: rows.filter(row => row && row.origin_chain === originChain) };
}

module.exports = {
    getRelays,
};
