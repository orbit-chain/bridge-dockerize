const express = require("express");
const router = express.Router();
let govInstance;

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

router.use(function (req, res, next) {
    if (LOOPBACK.test(req.socket.remoteAddress || '')) {
        return res.status(403).json({ errm: "Forbidden", data: "Loopback originated request" });
    }

    const fetchSite = req.headers["sec-fetch-site"];
    if (req.headers.origin || (fetchSite && fetchSite !== "none" && fetchSite !== "same-origin")) {
        return res.status(403).json({ errm: "Forbidden", data: "Browser originated request" });
    }

    next();
});

function handle(fn, raw) {
    return async function (req, res) {
        try {
            const result = await fn(req.params);
            return raw ? res.send(result) : res.json(result);
        } catch (e) {
            logger.gov.error(`gov api error: ${req.path}, ${e && e.message ? e.message : e}`);
            return res.status(500).json({ errm: "Internal Error", data: "Request failed" });
        }
    };
}

//  http://host/v1/gov/
router.get("/", function (req, res, next) {
    res.send("gov");
});

router.get("/getAddress/:chain", handle(p => govInstance.getAddress(p.chain)));

router.get("/getTransaction/:chain/:transactionId", handle(p => govInstance.getTransaction(p.chain, p.transactionId)));

router.get("/confirm/:chain/:transactionId/:gasPrice/:chainId", handle(p => govInstance.confirmTransaction(p.chain, p.transactionId, p.gasPrice, p.chainId)));

router.get("/confirmRange/:chain/:start/:end/:gasPrice/:chainId", handle(p => govInstance.confirmTransactionByRange(p.chain, p.start, p.end, p.gasPrice, p.chainId), true));

router.get("/validate/:sigHash", handle(p => govInstance.validateSigHash(p.sigHash)));

function setGovInstance(instance) {
    govInstance = instance;
    return router;
}

module.exports = {
    setGovInstance,
}
