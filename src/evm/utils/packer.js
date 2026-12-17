const { toHexBuffer, assertBytes32Array, assertUintArray } = require(ROOT + '/lib/validation');

exports.packRelayedData = function(data) {
    let result = [];

    result.push({t: 'string', v: data.fromChain});
    result.push({t: 'bytes32[]', v: data.bytes32s});
    result.push({t: 'uint[]', v: data.uints});

    return result;
}

exports.packChainId = function (data) {
    let result = [];

    result.push({t: 'address', v: data.hubContract});
    result.push({t: 'string', v:data.chain});

    return result;
}

exports.packSwapData = function(data) {
    let result = [];

    result.push({t: 'address', v: data.hubContract});
    result.push({t: 'string', v: data.fromChain});
    result.push({t: 'string', v: data.toChain});
    result.push({t: 'bytes', v: toHexBuffer(data.fromAddr)});
    result.push({t: 'bytes', v: toHexBuffer(data.toAddr)});
    result.push({t: 'bytes', v: toHexBuffer(data.token)});
    result.push({t: 'bytes32[]', v: assertBytes32Array(data.bytes32s)});
    result.push({t: 'uint[]', v: assertUintArray(data.uints)});
    result.push({t: 'bytes', v: toHexBuffer(data.data)});

    return result;
};

exports.packLimitationData = function(data) {
    let result = [];

    result.push({t: 'string', v: "GateKeeper"});
    result.push({t: 'string', v: data.fromChain});
    result.push({t: 'string', v: data.toChain});
    result.push({t: 'bytes', v: toHexBuffer(data.token)});
    result.push({t: 'bytes32[]', v: data.bytes32s});
    result.push({t: 'uint[]', v: data.uints});

    return result;
}
