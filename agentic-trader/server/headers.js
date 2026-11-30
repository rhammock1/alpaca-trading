/*
 * Headers on every app-server response: JSON, static files, errors and health alike. No inline scripts or styles are
 * allowed; nothing may frame the app or be loaded from elsewhere.
 */

const CSP = [
  'default-src \'self\'',
  'img-src \'self\' data:',
  'style-src \'self\'',
  'script-src \'self\'',
  'connect-src \'self\'',
  'frame-ancestors \'none\'',
  'base-uri \'none\'',
  'form-action \'self\'',
].join('; ');

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  // For browsers that ignore frame-ancestors.
  'x-frame-options': 'DENY',
});

module.exports = {SECURITY_HEADERS, CSP};
