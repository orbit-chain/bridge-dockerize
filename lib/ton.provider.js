const TonWeb = require('tonweb');
const http = require('./http');

class HttpProvider extends TonWeb.HttpProvider {
    sendImpl(apiUrl, request) {
        const headers = {
            'Content-Type': 'application/json'
        };
        if (this.options.apiKey) {
            headers['X-API-Key'] = this.options.apiKey;
        }

        return http.send(apiUrl, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(request),
        })
            .then((response) => JSON.parse(response.text))
            .then(({ result, error }) => result || Promise.reject(error));
    }
}

module.exports = HttpProvider;
