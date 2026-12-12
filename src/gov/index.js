global.logger.gov = require('./logger');

const config = require(ROOT + '/config');
const Britto = require(ROOT + '/lib/britto');
const abiDecoder = require('abi-decoder');

const errmBeforeInitialize = {
    "errm": "Before Initialized",
    "data": "Error: Before Initialized"
};

const errmInvalidChain = (chain) => {
    return {
        "errm": "Invalid Chain",
        "data": `NotFoundError: Invalid Chain Name ${chain}`
    }
};

const invalidChainList = ["gov", "xrp", "stacks", "stacks_layer_1"];

const errmInvalidInput = (name) => {
    return {
        "errm": "Invalid Input",
        "data": `Error: Invalid ${name}`
    }
};

const errmRawSignDisabled = {
    "errm": "Disabled",
    "data": "Error: raw hash signing is disabled. Set GOV_RAW_SIGN_ENABLED=true to enable it."
};

const UINT = /^[0-9]{1,30}$/;
const MAX_CONFIRM_RANGE = 100;

function getGovInstance(chain, method) {
    if (typeof chain !== "string") return;
    chain = chain.toLowerCase();
    if (invalidChainList.includes(chain)) return;
    if (!Object.prototype.hasOwnProperty.call(instances, chain)) return;
    const instance = instances[chain];
    if (!instance || typeof instance[method] !== "function") return;
    return instance;
}

class Governance {
    constructor(){
        if(this.initialized)
            throw "Already Initialized";

        const ABI = Britto.getJSONInterface({filename: "Governance"});
        abiDecoder.addABI(ABI);

        this.initialized = true;
    }

    getAddress(chain) {
        if(!this.initialized) return errmBeforeInitialize;

        chain = String(chain).toUpperCase();
        if(!Object.prototype.hasOwnProperty.call(monitor.address, chain)) return errmInvalidChain(chain);

        return monitor.address[chain];
    }

    async getTransaction(chain, transactionId) {
        if(!this.initialized) return errmBeforeInitialize;

        logger.gov.info(`GetTransaction: ${chain}, ${transactionId}`);

        const instance = getGovInstance(chain, "getTransaction");
        if(!instance) return errmInvalidChain(chain);
        if(!UINT.test(transactionId)) return errmInvalidInput("transactionId");

        const res = await instance.getTransaction(transactionId, abiDecoder);
        return res;
    }

    async confirmTransaction(chain, transactionId, gasPrice, chainId) {
        if(!this.initialized) return errmBeforeInitialize;
        
        const instance = getGovInstance(chain, "confirmTransaction");
        if(!instance) return errmInvalidChain(chain);
        if(!UINT.test(transactionId)) return errmInvalidInput("transactionId");
        if(!UINT.test(gasPrice)) return errmInvalidInput("gasPrice");
        if(!UINT.test(chainId)) return errmInvalidInput("chainId");

        logger.gov.info(`ConfirmTransaction: ${chain}, ${transactionId}, ${gasPrice}, ${chainId}`);

        const res = await instance.confirmTransaction(transactionId, gasPrice, chainId);
        return res;
    }

    async confirmTransactionByRange(chain, start, end, gasPrice, chainId) {
        if(!this.initialized) return errmBeforeInitialize;

        logger.gov.info(`ConfirmTransactionRange: ${chain}, ${start}, ${end}, ${gasPrice}, ${chainId}`);

        const instance = getGovInstance(chain, "confirmTransaction");
        if(!instance) return errmInvalidChain(chain);
        if(!UINT.test(start)) return errmInvalidInput("start");
        if(!UINT.test(end)) return errmInvalidInput("end");
        if(!UINT.test(gasPrice)) return errmInvalidInput("gasPrice");
        if(!UINT.test(chainId)) return errmInvalidInput("chainId");
        if(parseInt(end) < parseInt(start) || parseInt(end) - parseInt(start) >= MAX_CONFIRM_RANGE) return errmInvalidInput(`range (max ${MAX_CONFIRM_RANGE})`);

        let res = [];
        for(let i = parseInt(start); i <= parseInt(end); i++){
            let txHash = await instance.confirmTransaction(i, gasPrice, chainId);
            res.push({
                transactionId: i,
                res: txHash
            })
        }

        return JSON.stringify(res, null, '    ');
    }

    async validateSigHash(sigHash) {
        if(!this.initialized) return errmBeforeInitialize;

        if(process.env.GOV_RAW_SIGN_ENABLED !== "true") {
            logger.gov.warn(`ValidateSigHash rejected (disabled): ${sigHash}`);
            return errmRawSignDisabled;
        }

        logger.gov.info(`ValidateSigHash: ${sigHash}`)

        if(typeof sigHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(sigHash)) return "Invalid Input Hash";
        let signature = Britto.signMessage(sigHash, process.env.VALIDATOR_PK);

        return {
            validator: monitor.validatorAddress,
            sigHash,
            v: signature.v,
            r: signature.r,
            s: signature.s,
        };
    }

    // deprecated
    /*
    async validateEd25519SigHash(sigHash) {
        if(!this.initialized) return errmBeforeInitialize;
        if(!instances["orbit"]) return errmInvalidChain;

        logger.gov.info(`validateEd25519SigHash: ${sigHash}`)

        const instance = instances["orbit"];
        const res = await instance.validateEd25519SigHash(multisig, sigHash);
        return res;
    }
    */
}

module.exports = Governance;
