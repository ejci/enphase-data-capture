const fs = require('fs');
const https = require('https');
const axios = require('axios');
const xml2js = require('xml2js');
const logger = require('./logger');
const CONFIG = require('./config');

// Global State
let envoySerial = null;
let sessionToken = null;
let pendingToken = null; // Token acquisition in progress, shared between overlapping polls
let loginFailures = 0;
let nextLoginAt = 0;

// Delay after a failed cloud login, doubled on every further failure
const LOGIN_BACKOFF_MIN_MS = 60 * 1000;
const LOGIN_BACKOFF_MAX_MS = 60 * 60 * 1000;

// Axios Instance with ignored SSL for local Envoy
const envoyClient = axios.create({
    httpsAgent: new https.Agent({
        rejectUnauthorized: false
    }),
    timeout: 10000
});

/**
 * Retrieves a valid authentication token.
 * It first attempts to load from the local cache file (`CONFIG.ENPHASE_TOKEN_FILE`).
 * If valid, it returns the cached token. If invalid or missing, it acquires a new one.
 * 
 * @returns {Promise<string>} The valid session token.
 */
async function getValidToken() {
    // 1. Try to load from file
    if (fs.existsSync(CONFIG.ENPHASE_TOKEN_FILE)) {
        try {
            const tokenData = JSON.parse(fs.readFileSync(CONFIG.ENPHASE_TOKEN_FILE, 'utf8'));
            // Check if valid against Envoy
            const isValid = await checkTokenValidity(tokenData);
            if (isValid) {
                logger.info('Using existing valid token');
                return tokenData;
            } else {
                logger.warn('Existing token invalid or expired');
            }
        } catch (err) {
            logger.error({ err: err.message }, 'Error reading/parsing token file');
        }
    }

    // 2. Login and get new token
    if (Date.now() < nextLoginAt) {
        const error = new Error(`Cloud login paused until ${new Date(nextLoginAt).toISOString()}`);
        error.code = 'LOGIN_BACKOFF';
        throw error;
    }

    logger.info('Acquiring new token...');
    const newToken = await acquireNewToken();

    // A token that cannot be cached is still usable; failing here would force another login
    try {
        fs.writeFileSync(CONFIG.ENPHASE_TOKEN_FILE, JSON.stringify(newToken));
    } catch (err) {
        logger.warn({ err: err.message }, 'Could not write token file');
    }
    return newToken;
}

/**
 * Records a failed cloud authentication, delays the next attempt
 * and names the failed step in the error message.
 * 
 * @param {string} step - The step that failed.
 * @param {Error} error - The original error.
 * @returns {Error} The same error, with the step added to its message.
 */
function cloudAuthFailed(step, error) {
    loginFailures += 1;
    const delayMs = Math.min(LOGIN_BACKOFF_MIN_MS * 2 ** (loginFailures - 1), LOGIN_BACKOFF_MAX_MS);
    nextLoginAt = Date.now() + delayMs;
    logger.warn({ step, loginFailures, retryInSeconds: delayMs / 1000 }, 'Cloud authentication failed, backing off');
    error.message = `${step} failed: ${error.message}`;
    return error;
}

/**
 * Checks if a given token is still valid by querying the Envoy `/auth/check_jwt` endpoint.
 * 
 * @param {string} token - The token to check.
 * @returns {Promise<boolean>} True if valid, false if expired or invalid.
 */
async function checkTokenValidity(token) {
    try {
        const response = await envoyClient.get(`https://${CONFIG.ENVOY_IP}/auth/check_jwt`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        return response.status === 200;
    } catch (error) {
        return false;
    }
}

/**
 * Discovers the locally connected Envoy and retrieves its serial number from the `/info` endpoint.
 * 
 * @returns {Promise<string>} The discovered Envoy serial number.
 */
async function getEnvoySerial() {
    try {
        const response = await envoyClient.get(`https://${CONFIG.ENVOY_IP}/info`);
        const parser = new xml2js.Parser({ explicitArray: false });
        const result = await parser.parseStringPromise(response.data);
        const sn = result.envoy_info?.device?.sn;
        if (!sn) throw new Error('Could not find serial number in /info XML');
        return sn;
    } catch (error) {
        throw new Error(`Error getting Envoy Serial: ${error.message}`);
    }
}

/**
 * Executes the full login flow to Enphase Enlighten to obtain a new Entrez session token.
 * 
 * @returns {Promise<string>} The newly acquired token.
 */
async function acquireNewToken() {
    if (!envoySerial) {
        envoySerial = await getEnvoySerial();
        logger.info({ envoySerial }, 'Discovered Envoy serial number');
    }

    // 1. Login to Enlighten
    const loginData = new URLSearchParams();
    loginData.append('user[email]', CONFIG.ENPHASE_USER);
    loginData.append('user[password]', CONFIG.ENPHASE_PASSWORD);

    logger.info('Logging in to Enphase Enlighten...');
    let responseData;
    try {
        const loginResponse = await axios.post('https://enlighten.enphaseenergy.com/login/login.json?', loginData);
        responseData = loginResponse.data;

        if (!responseData.session_id) {
            throw new Error('No session_id returned. Check credentials.');
        }
    } catch (error) {
        throw cloudAuthFailed('Enlighten cloud login', error);
    }

    // 2. Get Token from Entrez
    const tokenPayload = {
        session_id: responseData.session_id,
        serial_num: envoySerial,
        username: CONFIG.ENPHASE_USER
    };

    logger.info('Requesting token from Entrez...');
    let token;
    try {
        const tokenResponse = await axios.post('https://entrez.enphaseenergy.com/tokens', tokenPayload);
        token = tokenResponse.data;

        if (!token) throw new Error('Empty response');
    } catch (error) {
        throw cloudAuthFailed('Entrez token request', error);
    }

    loginFailures = 0;
    nextLoginAt = 0;

    return token;
}

/**
 * Main function to get production data for all inverters from the local Envoy API.
 * Ensures the session token is valid before making the request.
 * 
 * @returns {Promise<Array<Object>>} Array of inverter production data.
 */
async function getInverterData() {
    if (!sessionToken) {
        pendingToken = pendingToken || getValidToken().finally(() => { pendingToken = null; });
        sessionToken = await pendingToken;
    }

    try {
        const response = await envoyClient.get(`https://${CONFIG.ENVOY_IP}/api/v1/production/inverters`, {
            headers: { Authorization: `Bearer ${sessionToken}` }
        });

        const inverters = response.data;
        if (!Array.isArray(inverters)) {
            throw new Error('Unexpected data format from inverters endpoint');
        }
        return inverters;

    } catch (error) {
        // If 401, force token refresh next time
        if (error.response && error.response.status === 401) {
            logger.warn('401 received from Envoy, clearing token for next retry');
            sessionToken = null;
        }
        error.message = `Local Envoy request failed: ${error.message}`;
        throw error;
    }
}

/**
 * Clears the internal state. Used primarily for testing.
 * 
 * @returns {void}
 */
function clearState() {
    envoySerial = null;
    sessionToken = null;
    pendingToken = null;
    loginFailures = 0;
    nextLoginAt = 0;
}

module.exports = {
    getInverterData,
    // Exported for unit tests:
    clearState,
    getValidToken,
    checkTokenValidity,
    getEnvoySerial,
    acquireNewToken
};
