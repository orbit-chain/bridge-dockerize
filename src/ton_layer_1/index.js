global.logger.ton_layer_1 = require('./logger');

const config = require(ROOT + '/config');

const Britto = require(ROOT + '/lib/britto');
const api = require(ROOT + '/lib/api');
const relay = require(ROOT + '/lib/relay');
const RPCAggregator = require(ROOT + '/lib/rpcAggregator');
const BridgeUtils = require(ROOT + '/lib/bridgeutils');
const bridgeUtils = new BridgeUtils();

const packer = require("./utils/packer");
const Ton = require("./utils/ton.api");

const UINT64_MAX = "18446744073709551616";
const NumberFormat = /^[0-9]+$/;

const { Cell, Slice } = require("ton");
const { isHexBytes, normalizeHash32, isSwapDataAllowed, getChainInstance, isChainClosed } = require(ROOT + '/lib/validation');

class TONLayer1Validator {
    static makeSigs(validator, signature) {
        let va = bridgeUtils.padLeft(validator, 64);
        let v = bridgeUtils.padLeft(parseInt(signature.v).toString(16), 64);

        let sigs = [
            va,
            v,
            signature.r,
            signature.s
        ]

        return sigs;
    }

    static makeSigsWithED(validator, sigEC, sigED) {
        let va = bridgeUtils.padLeft(validator, 64);
        let ecV = bridgeUtils.padLeft(parseInt(sigEC.v).toString(16), 64);

        let sigs = [
            va,
            ecV,
            sigEC.r,
            sigEC.s,
            sigED.r,
            sigED.s,
        ]

        return sigs;
    }

    constructor(chain, _account) {
        this.chainIds = config.chainIds;

        if(chain.toLowerCase() !== "ton_layer_1")
            throw 'Invalid chain symbol';

        if (!_account || !_account.address || !_account.pk)
            throw 'Invalid Ethereum Wallet Account';
        this.account = _account;

        this.lastBlockNum = {
            tonAddressBook: null,
        };

        this.chainName = chain.toUpperCase();
        this.chainLower = chain.toLowerCase();

        const govInfo = this.govInfo = config.governance;
        if(!govInfo || !govInfo.chain || !govInfo.address || !govInfo.bytes || !govInfo.id)
            throw 'Empty Governance Info';

        this.orbitHub = config.orbitHub.address
        const info = config.info[this.chainLower];
        this.tonMultisig = info.CONTRACT_ADDRESS.multisig

        const nodes = this.nodes = [];
        for (let i=0; i<info.ENDPOINT.rpc.length; i++) {
            let node;
            try {
                node = new Ton(info.ENDPOINT.rpc[i], i);
            } catch (e) {
                continue;
            }
            nodes.push(node);
        }
        if (nodes.length < info.ENDPOINT.min_healthy_cnt) {
            global.monitor.setNodeConnectStatus()
            throw `Healthy Hosts too low. cur:${nodes.length}, req:${info.ENDPOINT.min_healthy_cnt}`;
        }

        // 이제 addressbook contract는 kaia 위에 있다
        let rpc = config.endpoints.klaytn.rpc;
        if(!Array.isArray(rpc) && typeof rpc !== "string") {
            throw `Unsupported Kaia Endpoints: ${rpc}, Endpoints must be array or string.`;
        }

        rpc = Array.isArray(rpc) ? rpc : [ rpc ]
        let expandedNode = process.env.KLAYTN ? JSON.parse(process.env.KLAYTN) : undefined
        if(expandedNode && expandedNode.length > 0) {
            rpc = rpc.concat(expandedNode)
        }


        this.multisigABI = Britto.getJSONInterface({filename: 'multisig/Ed25519'});
        const addressBook = this.addressBook = new RPCAggregator("KLAYTN", config.endpoints.klaytn.chain_id);
        for (const url of rpc) {
            addressBook.addRpc(url, {
                name: "tonAddressBook",
                address: config.settings.klaytn.addressbook,
                abi: Britto.getJSONInterface({filename: 'AddressBook'}),
                multisig: {
                    address: config.settings.klaytn.multisig,
                    abi: this.multisigABI,
                },
                onconnect: this.setTonAccount.bind(this),
            });
        }

        this.depositTokenABI = {"event":"DepositToken","data":[[{"name":"opCode","type":"uint32","value":"hex"}],[{"name":"fromAddr","type":"uint256","value":"hex"},{"name":"jettonHash","type":"uint256","value":"hex"}],[{"name":"toChain","type":"uint256","value":"hex"},{"name":"toAddr","type":"uint160","value":"hex"},{"name":"amount","type":"uint256","value":"uint32"},{"name":"token","type":"uint160","value":"hex"},{"name":"decimal","type":"uint8","value":"uint32"},{"name":"depositId","type":"uint64","value":"uint32"}]]};

        this.workerStarted = false;
        this.intervals = {
            getLockRelay: {
                handler: this.getLockRelay.bind(this),
                timeout: 1000 * 30,
                interval: null,
            },
            getTagRelay: {
                handler: this.getTagRelay.bind(this),
                timeout: 1000 * 10,
                interval: null,
            },
        };

        this.hashMap = new Map();
        this.flushHashMap();

        this.startIntervalWorker();
    }

    async getTonApi(version = undefined) {
        let pool = this.nodes.slice();
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pool[i], pool[j]] = [pool[j], pool[i]]; // Swap elements
        }
        for (const node of pool) {
            if (version && version !== node.version) {
                continue;
            }
            if (!await node.checkRPC()) {
                continue;
            }
            return node;
        }
        throw new Error("there is no available ton node");
    }

    async setTonAccount() {
        if(monitor.address[this.chainName]) return;
        const ton = await this.getTonApi();
        monitor.address[this.chainName] = await ton.getTonAccount(this.account.pk);
    }

    startIntervalWorker() {
        if (this.workerStarted) {
            return;
        }
        this.workerStarted = true;

        this.getLockRelay();
        this.getTagRelay();
    }

    intervalSet(obj) {
        global.monitor.touch(obj);
        if (obj.interval) return;
        obj.interval = setInterval(obj.handler.bind(this), obj.timeout);
    }

    intervalClear(obj) {
        clearInterval(obj.interval);
        obj.interval = null;
    }

    flushHashMap() {
        setTimeout(this.flushHashMap.bind(this), 1000 * 60 * 5);

        const now = parseInt(Date.now() / 1000);
        for (let [hash, obj] of this.hashMap.entries()) {
            if (obj.timestamp + 60 * 10 < now) {
                this.hashMap.delete(hash);
            }
        }
    }

    async getLockRelay() {
        this.intervalClear(this.intervals.getLockRelay);

        try {
            let response = await relay.getRelays(this.govInfo.chain.replace("_LAYER_1",""), this.chainName.replace("_LAYER_1",""));

            if (response.status !== "success") {
                logger.ton_layer_1.error(`lock-relay api error: ${response}`);
                return;
            }
            let info = response.data;
            if (!Array.isArray(info)) {
                logger.ton_layer_1.error('Received data is not array.');
                return;
            }

            logger.ton_layer_1.info(`LockRelay list ${info.length === 0 ? 'is empty.' : 'length: ' + info.length.toString()}`);

            for (let result of info) {
                global.monitor.touch(this.intervals.getLockRelay);
              try {
                const ton = await this.getTonApi();
                const govInfo = this.govInfo;

                const originTxhash = normalizeHash32(result && result.origin_thash);
                if(!originTxhash || typeof result.data !== "string" || !NumberFormat.test(result.data)){
                    logger.ton_layer_1.error(`Invalid relay data: ${result && result.origin_thash}, ${result && result.data}`);
                    continue;
                }
                result.origin_thash = originTxhash;

                let txHash = Buffer.from(originTxhash.slice(2), 'hex').toString('base64');
                let lt = result.data;

                // tx가 있는지 최소한의 체크
                let tx = await ton.getTransaction(govInfo.address, txHash, lt);
                if(!tx){
                    logger.ton_layer_1.error(`Skip relay ${this.govInfo.id}:${txHash}:${lt}, cannot find transaction`);
                    continue;
                }

                await this.validateRelayedData(result);
              } catch (e) {
                logger.ton_layer_1.error(`lock-relay item error: ${e && e.message ? e.message : e}`);
              }
            }
        } catch (e) {
            logger.ton_layer_1.error(`lock-relay api error: ${e.message}`);
        } finally {
            this.intervalSet(this.intervals.getLockRelay);
        }
    }

    // private
    // ton data 검사
    async _validateRelayedData(data, ton) {
        const chainIds = this.chainIds;
        const chainName = this.chainName;
        const govInfo = this.govInfo;
        const DEPOSIT_TOKEN = this.depositTokenABI;
        
        const fromChain = data.origin_chain + "_LAYER_1";
        if(fromChain !== chainName){
            logger.ton_layer_1.error(`Invalid request. ${data.fromChain}`);
            return;
        }

        let vault = govInfo.address;
        let txHash = normalizeHash32(data.origin_thash);
        if(!txHash){
            logger.ton_layer_1.error(`Invalid transaction hash: ${data.origin_thash}`);
            return;
        }
        txHash = Buffer.from(txHash.slice(2), 'hex').toString('base64');

        let lt = data.data;;
        if(typeof lt !== "string" || !NumberFormat.test(lt) || lt.dcomp(UINT64_MAX) !== -1){
            logger.ton_layer_1.error(`Invalid logical time: ${lt}`);
            return;
        }

        let tx = await ton.getTransaction(vault, txHash, lt);
        if(!tx || !tx.transaction_id || (!tx.data && !tx.description && !tx.in_msg)) {
            logger.ton_layer_1.error(`getTransaction error: ${txHash}, ${lt}`);
            return;
        }

        lt = tx.transaction_id.lt;
        if(!lt || lt.dcomp(UINT64_MAX) !== -1) {
            logger.ton_layer_1.error(`Invalid logical time from return value: ${lt}`);
            return;
        }

        let { description, inMessage } = await ton.parseTransaction(tx.data, tx.description, tx.in_msg);
        if(!description || !description.computePhase || !description.actionPhase){
            logger.ton_layer_1.error(`Invalid description: ${txHash}, ${lt}`);
            return;
        }

        let computePhase = description.computePhase;
        if(!computePhase.success || parseInt(computePhase.exitCode) !== 0){
            logger.ton_layer_1.error(`ComputePhase fail: ${txHash}, ${lt}`);
            return;
        }

        let actionPhase = description.actionPhase;
        if(!actionPhase.success){
            logger.ton_layer_1.error(`ActionPhase fail: ${txHash}, ${lt}`);
            return;
        }

        if(!inMessage || !inMessage.body){
            logger.ton_layer_1.error(`parse inMessage error`);
            return;
        }

        let ctx = { logger, txHash, lt, ton, vault, fromChain };
        let opCode;
        try {
            let msgBody = inMessage.body.beginParse();
            opCode = msgBody.readUint(32);
            opCode = `0x${opCode.toString('hex').padStart(8,"0")}`.toLowerCase();
        } catch (e) {}
        if(!opCode){
            logger.ton_layer_1.error(`parse opCode error`);
            return;
        }
        let out_msgs = tx.out_msgs;
        ctx.outMsgs = out_msgs;

        let toChain;
        let fromAddr;
        let toAddr;
        let token;
        let amount;
        let decimal;
        
        if(opCode === "0x00000000"){ // deposit
            if(out_msgs && out_msgs.length !== 0){
                logger.ton_layer_1.error(`Invalid transaction. OutMessage exist: ${txHash}, ${lt}`);
                return;
            }

            let in_msg = tx.in_msg;
            if(!in_msg || in_msg.source === vault || in_msg.destination !== vault){
                logger.ton_layer_1.error(`Invalid in_msg data. ${txHash}, ${lt}`);
                return;
            }

            fromAddr = await ton.getHashPart(in_msg.source);
            if(!fromAddr || fromAddr.length !== 66){
                logger.ton_layer_1.error(`Invalid from address. ${txHash}, ${lt}`);
                return;
            }
            ctx.fromAddr = fromAddr;

            let fee = tx.fee;
            if(isNaN(parseInt(fee)) || parseInt(fee) === 0){
                logger.ton_layer_1.error(`parse message fee error`);
                return;
            }

            amount = in_msg.value;
            if(!amount || amount === '0' || isNaN(parseInt(amount)) || amount.dcomp(fee) !== 1){
                logger.ton_layer_1.error(`Invalid amount ${amount} : ${fee}. ${txHash}, ${lt}`);
                return;
            }
            ctx.amount = amount.dsub(fee);

            let tag = in_msg.message;
            if(!tag){
                logger.ton_layer_1.error(`Null tag. ${txHash}, ${lt}`);
                return;
            }

            tag = tag.trim();
            if(!NumberFormat.test(tag) || isNaN(parseInt(tag)) || parseInt(tag) <= 100000000){
                logger.ton_layer_1.error(`Invalid tag. ${txHash}, ${lt}, ${tag}`);
                return;
            }
            ctx.tag = tag;

            const vaultInfo = await ton.getMultisigData(vault);
            if(!vaultInfo || !vaultInfo.pubkeys || !vaultInfo.required){
                logger.ton_layer_1.error(`getVaultInfo error. ${txHash}, ${lt}`);
                return;
            }
            ctx.vaultInfo = vaultInfo;
        }
        else if(opCode === "0x7362d09c"){ // deposit jetton
            if(!out_msgs || out_msgs.length === 0){
                logger.ton_layer_1.error(`Invalid transaction. empty out_msgs: ${txHash}, ${lt}`);
                return;
            }

            let res;
            for(let event of out_msgs){
                if(event.destination !== '') continue;
                if(!event.source || event.source !== vault) continue;
                if(!event.value || event.value !== '0') continue;
                if(!event.msg_data || !event.msg_data.body) continue;

                const slice = Slice.fromCell(Cell.fromBoc(Buffer.from(event.msg_data.body, 'base64'))[0]);
                let opCode = null
                try {
                    opCode = "0x"+slice.readUint(32).toString('hex'); // BN return
                } catch (e) {}
                if(!opCode || opCode !== "0x7362d09c") continue;

                let obj = {};
                for (let i=1; i< DEPOSIT_TOKEN.data.length;i++) {
                    let list = DEPOSIT_TOKEN.data[i];
                    let child = slice.readRef();
                    for (let o of list) {
                        let value;
                        if (o.type === "address") {
                            value = child.readAddress()?.toFriendly();
                        } else {
                            value = child.readUint(Number(o.type.split('uint')[1]));
                        }

                        switch (o.value) {
                            case 'string':
                                value = Buffer.from(value.toString(16), 'hex').toString()
                                break;
                            case 'hex':
                                let length = parseInt(parseInt(o.type.replace("uint","")) / 4);
                                value = "0x"+value.toString(16).padStart(length, 0);
                                break;
                            case 'uint32':
                                value = value.toString()
                                break;
                            case 'number':
                                value = Number(value.toNumber())
                                break;
                        }

                        if (o.name.endsWith('[]')) {
                            let n = o.name.split('[]')[0]
                            if (!obj[n])
                                obj[n] = []
                            obj[n].push(value)
                        } else if (o.name.endsWith('{}')) {
                            let n = o.name.split('{}}')[0]
                            obj[n] = value
                        } else {
                            obj[o.name] = value;
                        }
                    }
                }

                if(lt.dcomp(obj.depositId) !== 0) continue;
                res = obj;
            }
            if(!res) {
                logger.ton_layer_1.error(`Invalid Transaction : ${txHash}, ${lt}`);
                return;
            }
            ctx.depositId = res.depositId;

            for(let chain in chainIds){
                if(chainIds[chain] !== res.toChain) continue;
                toChain = chain;
                break;
            }
            if(!toChain){
                logger.ton_layer_1.error(`Invalid toChainId in event: ${txHash}, ${lt}, ${res.toChain}`);
                return;
            }
            ctx.toChain = toChain;

            toAddr = res.toAddr;
            if(!toAddr){
                logger.ton_layer_1.error(`Invalid toAddr in event: ${txHash}, ${lt}, ${res.toAddr}`);
                return;
            }
            ctx.toAddr = toAddr;

            fromAddr = res.fromAddr;
            if(!fromAddr || fromAddr.length !== 66){
                logger.ton_layer_1.error(`Invalid fromAddr in event: ${txHash}, ${lt}, ${res.fromAddr}`);
                return;
            }
            ctx.fromAddr = fromAddr;

            token = res.token;
            if(!token || token.length !== 42){
                logger.ton_layer_1.error(`Invalid token in event: ${txHash}, ${lt}, ${res.token}`);
                return;
            }
            ctx.token = token;

            amount = res.amount;
            if(!amount || parseInt(amount) == 0){
                logger.ton_layer_1.error(`Invalid amount in event: ${txHash}, ${lt}, ${res.amount}`);
                return;
            }
            ctx.amount = amount;

            decimal = res.decimal;
            if(!decimal){
                logger.ton_layer_1.error(`Invalid decimal: ${txHash}, ${lt}, ${decimal}`);
                return;
            }
            ctx.decimal = res.decimal;

            ctx.transfortData = "0x";
        }
        else{
            logger.ton_layer_1.error(`Invalid op code : ${opCode}`);
            return;
        }

        ctx.opCode = opCode;

        let currentBlock = await ton.getCurrentBlock().catch(e => {});
        if (!currentBlock){
            logger.ton_layer_1.error('getBlockNumber() execute error');
            return;
        }

        let txBlock = await ton.getTransactionBlock(vault, lt).catch(e => {});
        if (!txBlock){
            logger.ton_layer_1.error('getTransactionBlock() execute error');
            return;
        }

        let isConfirmed = parseInt(currentBlock) - parseInt(txBlock) >= config.system.tonConfirmCount;
        if(!isConfirmed){
            logger.ton_layer_1.error(`depositId(${data.uints[2]}) is invalid. isConfirmed: ${isConfirmed}`);
            return;
        }

        return ctx
    }

    // private
    async _validateAddressBook(node) {
        const logger = this.logger;
        const txHash = this.txHash;
        const lt = this.lt;

        const addrData = await node.contract.methods.getTag(this.tag).call().catch(e => {return;});
        if(!addrData){
            logger.ton_layer_1.error(`Invalid tag. ${txHash}, ${lt}`);
            return;
        }

        const toChain = addrData[0];
        const toAddr = addrData[1];
        const transfortData = addrData[2] || '0x';
        if (!toAddr || toAddr.length === 0 || !toChain || toChain.length === 0) {
            logger.ton_layer_1.error(`toAddr or toChain is not defined. ${txHash}, ${lt}`);
            return;
        }

        const version = await node.contract.methods.versionCount().call().catch(e => {});
        if(!version){
            logger.ton_layer_1.error(`getAddressBookVersionCount error.`);
            return;
        }

        const tagHash = Britto.sha256sol(packer.packTagHash({
            version,
            toChain,
            toAddress: toAddr,
            transfortData
        })).toString('hex').add0x();

        // 이미 정족수를 채워 통과된 태그(validatedHashs)는 validator 구성이 바뀌어도 서명자 대조 없이 통과시킨다 (310000001 ~ 310000006 한정)
        const tagNumber = parseInt(this.tag);
        if (tagNumber >= 310000001 && tagNumber <= 310000006) {
            const isValidatedHash = await node.multisig.contract.methods.isValidatedHash(tagHash).call().catch(e => {
                logger.ton_layer_1.info(`validateSwap call mig fail. ${e}`);
                return false;
            });
            if (isValidatedHash === true) {
                return {
                    toChain,
                    toAddr,
                    transfortData,
                };
            }
        }

        const publicKeys = this.vaultInfo.pubkeys;
        const required = this.vaultInfo.required;
        const validators = await node.multisig.contract.methods.getHashValidators(tagHash).call();
        let confirmed = 0; // check validator address and public key
        for(let i = 0; i < validators.length; i++){
            let va = validators[i]
            const v = await node.multisig.contract.methods.vSigs(tagHash, i).call().catch(e => logger.ton_layer_1.info(`validateSwap call mig fail. ${e}`));
            const r = await node.multisig.contract.methods.rSigs(tagHash, i).call().catch(e => logger.ton_layer_1.info(`validateSwap call mig fail. ${e}`));
            const s = await node.multisig.contract.methods.sSigs(tagHash, i).call().catch(e => logger.ton_layer_1.info(`validateSwap call mig fail. ${e}`));

            let recoveredAddr = Britto.ecrecoverHash(tagHash, v, r, s)
            let pubkey = await node.multisig.contract.methods.publicKeys(recoveredAddr).call().catch(e => logger.ton_layer_1.info(`validateSwap call mig fail. ${e}`));
            if(va.toLowerCase() == recoveredAddr.toLowerCase() && publicKeys.includes(pubkey)) {
                confirmed = confirmed + 1;
            }
        }
        if(confirmed < parseInt(required)) {
            logger.ton_layer_1.error(`validated address not matched in vault signer addresses. ${txHash}, ${lt}, ${this.tag}`);
            return;
        }

        return {
            toChain,
            toAddr,
            transfortData,
        };
    }

    async validateRelayedData(result) {
        let res = [];
        for(let node of this.nodes){
            let obj = await this._validateRelayedData(result, node);
            if(!obj || !obj.fromAddr || !obj.amount || !obj.outMsgs){
                logger.ton_layer_1.error("Invalid Transaction");
                continue;
            }
            if(!obj.data) obj.data = "0x";
            obj.eqCnt = 1;
            res.push(obj);
        }
        if(res.length === 0){
            logger.ton_layer_1.error("getParams error");
            return;
        }

        let len = res.length;
        for(let i = 0; i < len; i++){
            for(let j = i+1; j < len; j++) {
                let isEq = res[i].opCode === res[j].opCode
                    && res[i].fromAddr === res[j].fromAddr
                    && res[i].amount === res[j].amount
                    && res[i].outMsgs.length === res[j].outMsgs.length
                    && res[i].tag === res[j].tag
                    && String(res[i].lt) === String(res[j].lt)
                if (!isEq) {
                    continue;
                }

                if (res[i].opCode === "0x00000000") {
                    const vi = res[i].vaultInfo || {};
                    const vj = res[j].vaultInfo || {};
                    isEq = String(vi.required) === String(vj.required)
                        && JSON.stringify(vi.pubkeys) === JSON.stringify(vj.pubkeys)
                }
                if (!isEq) {
                    continue;
                }

                if (res[i].opCode === "0x7362d09c") {
                    isEq = res[i].toChain === res[j].toChain
                        && res[i].toAddr === res[j].toAddr
                        && res[i].transfortData === res[j].transfortData
                        && res[i].token === res[j].token
                        && res[i].decimal === res[j].decimal
                        && res[i].depositId === res[j].depositId
                }
                if (!isEq) {
                    continue;
                }

                res[i].eqCnt = res[i].eqCnt + 1;
                res[j].eqCnt = res[j].eqCnt + 1;
            }
        }
        res.sort((a,b) => { return b.eqCnt - a.eqCnt });

        let maxCnt = res[0].eqCnt;
        let requireCnt = parseInt(this.nodes.length/2) + 1;
        if(maxCnt < requireCnt){
            logger.ton_layer_1.error("malicious rpc returns.");
            return;
        }

        let ctx = res[0];
        if(ctx.opCode === "0x00000000") {
            const res = await this.addressBook.majorityCheckForDatasInRpcs(this._validateAddressBook.bind(ctx));
            if (!res) {
                logger.ton_layer_1.error(`validateSwap error: The tag validation failed to pass the majority of nodes`);
                return;
            }
            Object.assign(ctx, res);
            ctx.token = "0x0000000000000000000000000000000000000000";
            ctx.decimal = "9";
        }

        let params = {
            fromChain: this.chainName,
            toChain: ctx.toChain,
            fromAddr: ctx.fromAddr,
            toAddr: ctx.toAddr,
            token: ctx.token,
            bytes32s: [this.govInfo.id, result.origin_thash],
            uints: [ctx.amount, ctx.decimal, ctx.lt],
            data: ctx.transfortData
        };

        if(typeof params.toChain !== "string" || !isHexBytes(params.fromAddr, 32) || !isHexBytes(params.toAddr) || !isHexBytes(params.token) || !isHexBytes(params.data)){
            logger.ton_layer_1.error(`Invalid swap encoding: ${result.origin_thash}`);
            return;
        }

        const toInstance = getChainInstance(params.toChain);
        if(!toInstance) {
            logger.ton_layer_1.error(`${params.toChain} instance is not exist`);
            return;
        }
        await toInstance.validateSwap(result, params);
    }

    async validateSwap(_, params){
        if(isChainClosed(params)) return;

        const validator = {address: this.account.address, pk: this.account.pk};

        const chainIds = this.chainIds;
        const chainName = this.chainName;
        const govInfo = this.govInfo;
        const hashMap = this.hashMap;
        const multisigABI = this.multisigABI;

        if(chainName !== params.toChain){
            logger.ton_layer_1.error(`Invalid toChain. ${chainName} : ${params.toChain}`);
            return;
        }

        if(!this.isValidAddress(params.toAddr)){
            logger.ton_layer_1.error(`Invalid toAddr. ${params.toAddr}`);
            return;
        }

        if(!isSwapDataAllowed(params.data)){
            logger.ton_layer_1.error(`Invalid data. ${params.data}`);
            return;
        }

        if(params.token === "0x0000000000000000000000000000000000000000" && !this.isValidData(params.data)){
            logger.ton_layer_1.error(`Invalid data. ${params.data}`);
            return;
        }

        await valid(params, chainIds, this.orbitHub);

        async function valid(data, chainIds, orbitHubAddress) {
            let fromChainId = chainIds[data.fromChain];
            let toChainId = chainIds[data.toChain];
            if(!fromChainId || !toChainId){
                logger.ton_layer_1.error(`Cannot get chainId. ${data.fromChain}, ${data.toChain}`);
                return;
            }

            let swapData = {
                hubContract: orbitHubAddress,
                fromChainId: fromChainId,
                toChainId: toChainId,
                fromAddr: data.fromAddr,
                toAddr: data.toAddr,
                token: data.token,
                bytes32s: data.bytes32s,
                uints: data.uints,
                data: data.data,
            }

            let hashA = Britto.sha256sol(packer.packSwapDataA(swapData)).toString('hex').add0x();
            let hashB = Britto.sha256sol(packer.packSwapDataB(swapData)).toString('hex').add0x();
            let hashC = Britto.sha256sol(packer.packSwapDataC(swapData)).toString('hex').add0x();
            let hashD = Britto.sha256sol(packer.packSwapDataD(swapData)).toString('hex').add0x();

            let hash1 = Britto.sha256sol(packer.packSigHash({hash1: hashA, hash2: hashB}));
            let hash2 = Britto.sha256sol(packer.packSigHash({hash1: hashC, hash2: hashD}));

            let hash = Britto.sha256sol(packer.packSigHash({hash1, hash2}));
            if(hashMap.has(hash.toString('hex').add0x())){
                logger.ton_layer_1.error(`Already signed. validated swapHash: ${hash.toString('hex').add0x()}`);
                return;
            }

            let res = await api.orbit.get(`/info/hash-info`, {whash: hash.toString('hex').add0x()});
            if(res.status === "success") {
                if(res.data.validators) {
                    for(var i = 0; i < res.data.validators.length; i++){
                        if(res.data.validators[i].toLowerCase() === validator.address.toLowerCase()){
                            logger.ton_layer_1.error(`Already signed. validated swapHash: ${hash}`);
                            return;
                        }
                    }
                }

                let ecSig = Britto.signMessage(hash, validator.pk);
                let edSig = Britto.signEd25519(hash, validator.pk);
                let sigs = TONLayer1Validator.makeSigsWithED(validator.address, ecSig, edSig);
                sigs[1] = parseInt(sigs[1],16)

                await api.validator.post(`/governance/validate`, {
                    from_chain: data.fromChain,
                    to_chain: data.toChain,
                    from_chain_id: fromChainId,
                    to_chain_id: toChainId,
                    from_addr: data.fromAddr,
                    to_addr: data.toAddr,
                    token: data.token,
                    bytes32s: data.bytes32s,
                    uints: data.uints,
                    data: data.data,
                    hash,
                    v: sigs[1],
                    r: sigs[2],
                    s: sigs[3],
                    ed_r: sigs[4],
                    ed_s: sigs[5]
                });

                hashMap.set(hash.toString('hex').add0x(), {
                    txHash: hash,
                    timestamp: parseInt(Date.now() / 1000),
                })
            }
        }
    }

    isValidAddress(toAddr) {
        return isHexBytes(toAddr, 32);
    }

    isValidData(data) {
        return isHexBytes(data) && Buffer.from(data.replace("0x",""),'hex').length < 124;
    }

    async getTagRelay() {
        this.intervalClear(this.intervals.getTagRelay);

        try {
            let response = await api.orbit.get(`/bridge/tag-relay`, {
                chain: this.govInfo.chain.replace("_LAYER_1",""),
            });

            if (response.status !== "success") {
                logger.ton_layer_1.error(`tag-relay api error: ${response}`);
                return;
            }
            let info = response.data;
            if (!Array.isArray(info)) {
                logger.ton_layer_1.error('Received data is not array.');
                return;
            }

            logger.ton_layer_1.info(`TagRelay list ${info.length === 0 ? 'is empty.' : 'length: ' + info.length.toString()}`);

            for (let result of info) {
                global.monitor.touch(this.intervals.getTagRelay);
              try {
                let data = {
                    toChain: result.to_chain,
                    toAddr: result.to_address,
                    data: result.data
                };

                if(!bridgeUtils.isValidAddress(data.toChain, data.toAddr)){
                    logger.ton_layer_1.error(`Invalid toAddress ( ${data.toChain}, ${data.toAddr} )`);
                    continue;
                }

                if(data.data && !bridgeUtils.isValidData(data.toChain, data.data)){
                    logger.ton_layer_1.error(`Invalid data ( ${data.toChain}, ${data.data} )`);
                    continue;
                }

                await this.validateTagRequest(data);
              } catch (e) {
                logger.ton_layer_1.error(`tag-relay item error: ${e && e.message ? e.message : e}`);
              }
            }
        } catch (e) {
            logger.ton_layer_1.error(`tag-relay api error: ${e.message}`);
        } finally {
            this.intervalSet(this.intervals.getTagRelay);
        }
    }

    async validateTagRequest(data) {
        const chainName = this.chainName;


        let toChain = data.toChain;
        if(!toChain || toChain.length === 0 || toChain.toLowerCase() === chainName.toLowerCase()) {
            logger.ton_layer_1.error(`validateTagRequest error: invalid toChain ${toChain}`);
            return;
        }

        let toAddress = data.toAddr;
        if (!toAddress || toAddress.length === 0) {
            logger.ton_layer_1.error(`validateTagRequest error: toAddr or toChain is not defined.`);
            return;
        }

        const toInstance = getChainInstance(toChain);
        if(!toInstance || !toInstance.isValidAddress(toAddress)){
            logger.ton_layer_1.error(`Invalid toAddress ( ${toChain}, ${toAddress} )`);
            return;
        }

        let transfortData = data.data || '0x';
        if(!isHexBytes(transfortData)){
            logger.ton_layer_1.error(`Invalid data ( ${toChain}, ${transfortData} )`);
            return;
        }

        async function getVersionCount(node) {
            return {
                version: await node.contract.methods.versionCount().call().catch(e => {})
            }
        }

        const res = await this.addressBook.majorityCheckForDatasInRpcs(getVersionCount);
        if(!res || !res.version){
            logger.ton_layer_1.error(`getAddressBookVersionCount error.`);
            return;
        }
        const version = res.version;

        let packerData = {
            version,
            toChain,
            toAddress,
            transfortData
        };

        let tagHash = Britto.sha256sol(packer.packTagHash(packerData));

        const validator = {address: this.account.address, pk: this.account.pk};
        let validators = await api.orbit.get(`/info/tag-signatures`, {
            version,
            chain: "TON",
            to_chain: toChain,
            to_address: toAddress
        });

        for(let v of validators.data) {
            if(v.validator.toLowerCase() === validator.address.toLowerCase()) {
                logger.ton_layer_1.error(`Already signed. validated tagHash: ${tagHash}`);
                return;
            }
        }

        let signature = Britto.signMessage(tagHash, validator.pk);
        signature.v = parseInt(signature.v, 16)

        await api.validator.post(`/governance/validate-tag`, {
            version,
            chain: "TON",
            to_chain: packerData.toChain,
            to_addr: packerData.toAddress,
            data: packerData.transfortData,
            validator: validator.address,
            hash: tagHash,
            v: signature.v,
            r: signature.r,
            s: signature.s
        });
    }

    ///////////////////////////////////////////////////////////////
    ///////// Governance Function
    async getTransaction(transactionId, decoder) {
        const ton = await this.getTonApi(2);
        const govInfo = this.govInfo;
        const info = config.info[this.chainLower];
        const chainName = this.chainName;

        let transactionAddress = await ton.getTransactionAddress(this.tonMultisig, transactionId);
        if(!transactionAddress) return "GetTransactionContract Error";

        let transaction = await ton.getTransactionData(transactionAddress);
        if(!transaction) return "GetTransactionData Error";

        let knownContract = info.CONTRACT_ADDRESS;

        let destinationContract = "Unknown Contract";
        for (var key in knownContract){
            let addr = knownContract[key];
            if(!addr) continue;

            if(addr.toLowerCase() === transaction.destination.toLowerCase()){
                destinationContract = key;
                break;
            }
        }
        if(chainName === govInfo.chain && transaction.destination.toLowerCase() === govInfo.address.toLowerCase()){
            destinationContract = `${govInfo.chain} Vault`;
        }
        transaction.destinationContract = destinationContract;

        return transaction;
    }

    async confirmTransaction(transactionId, gasPrice, chainId) {
        const ton = await this.getTonApi(2);
        const chainName = this.chainName;
        const account = this.account;
        const address = monitor.address[chainName].address;

        let transactionAddress = await ton.getTransactionAddress(this.tonMultisig, transactionId);
        if(!transactionAddress) return "GetTransactionContract Error";

        let transactionConfig = await ton.getTransactionConfig(transactionAddress);
        if(!transactionConfig) return "GetTransactionConfig Error";

        let { required, confirmation, confirmedValidators } = transactionConfig;

        let myConfirmation = !!(confirmedValidators.find(va => va.toLowerCase() === address.toLowerCase()));
        if(myConfirmation || parseInt(required) === parseInt(confirmedValidators.length)) return "Already Confirmed"

        let seq;
        try {
            seq = await ton.confirmTransaction(account.pk, this.tonMultisig, parseInt(transactionId));
        } catch(e) {
            return "SendTransaction Error";
        }
        if(isNaN(parseInt(seq))) return "SendTransaction Error";

        return `Confirm transactionId ${transactionId} seq : ${seq}`;
    }
    ///////////////////////////////////////////////////////////////
}

module.exports = TONLayer1Validator;
