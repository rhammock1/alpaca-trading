/*
 * POST /v1/devices {token, environment}: registers the phone for APNs pushes by upserting it into the devices file
 * shared with notify (server/devices-file.js). The server's only write. See server/API.md.
 */

const {clientError} = require('../app');
const {upsertDevice} = require('../devices-file');

const MAX_DEVICE_BODY_BYTES = 1024;
const DEVICE_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const ENVIRONMENTS = Object.freeze(['sandbox', 'production']);

/**
 * @description Validates the request body.
 * @param {*} body
 * @returns {{token: string, environment: string}} token lower-cased
 */
function parseDevice(body) {
  if(!body || typeof body !== 'object' || Array.isArray(body)) {
    throw clientError(400, 'body must be an object');
  }
  if(typeof body.token !== 'string' || !DEVICE_TOKEN_RE.test(body.token)) {
    throw clientError(400, 'invalid device');
  }
  if(!ENVIRONMENTS.includes(body.environment)) {
    throw clientError(400, 'invalid environment');
  }
  return {token: body.token.toLowerCase(), environment: body.environment};
}

/**
 * @description Handler.
 * @param {Object} ctx Request context (req, readJsonBody, devicesFile, now).
 * @param {{lockfPath?: string, lockWaitS?: number}} deps
 * @returns {Promise<{status: number, body: Object}>}
 */
async function registerDevice(ctx, {lockfPath, lockWaitS}) {
  const device = parseDevice(await ctx.readJsonBody(ctx.req, {maxBytes: MAX_DEVICE_BODY_BYTES}));
  if(typeof ctx.devicesFile !== 'string' || !ctx.devicesFile) {
    throw new Error('devicesFile is not configured');
  }
  const opts = {now: ctx.now};
  if(lockfPath) {
    opts.lockfPath = lockfPath;
  }
  if(lockWaitS) {
    opts.waitS = lockWaitS;
  }
  try {
    await upsertDevice(ctx.devicesFile, device, opts);
  } catch(err) {
    if(err && err.busy) {
      return {status: 503, body: {error: 'busy'}};
    }
    throw err;
  }
  return {status: 200, body: {ok: true}};
}

module.exports = {registerDevice, parseDevice, MAX_DEVICE_BODY_BYTES};
