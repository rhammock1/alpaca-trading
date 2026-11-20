/*
 * Pure checks that a recommendation's cited sources are real: ids must come from the context the model
 * was given, URLs must be on the approved domain list AND have been retrieved during this response.
 */

/**
 * @description Canonicalizes a URL so cosmetic variants compare equal. Returns null for non-http(s).
 * @param {string} url
 * @returns {string|null}
 */
function normalizeUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch(err) {
    return null;
  }
  if(u.protocol !== 'http:' && u.protocol !== 'https:') {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams.entries()].filter(([k]) => !/^utm_/i.test(k) && k.toLowerCase() !== 'ref');
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  const pathname = u.pathname.replace(/\/+$/, '');
  return `https://${host}${u.port && u.port !== '443' && u.port !== '80' ? `:${u.port}` : ''}${pathname}${query}`;
}

/**
 * @description True when the URL's host equals an approved domain or is a subdomain of one.
 * @param {string} url
 * @param {string[]} domains
 * @returns {boolean}
 */
function hostAllowed(url, domains) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch(err) {
    return false;
  }
  return domains.some(d => host === d || host.endsWith(`.${d}`));
}

/**
 * @description Verifies every cited source. ok requires at least one verified source and no unverifiable ones.
 * @param {Array<{type: string, value: string}>} sources
 * @param {{contextIds: Set<string>, retrievedUrls: Set<string>, domains: string[]}} ctx
 * @returns {{ok: boolean, reasons: string[], verified: Array<{type: string, value: string}>}}
 */
function checkGrounding(sources, {contextIds, retrievedUrls, domains}) {
  const reasons = [];
  const verified = [];
  if(!Array.isArray(sources) || sources.length === 0) {
    return {ok: false, reasons: ['no sources cited'], verified};
  }
  sources.forEach((s) => {
    if(!s || typeof s.value !== 'string') {
      reasons.push(`unverifiable source: value is not a string (${JSON.stringify(s)})`);
    } else if(s.type === 'id') {
      if(contextIds.has(s.value)) {
        verified.push({type: s.type, value: s.value});
      } else {
        reasons.push(`id ${s.value} was not in the provided context`);
      }
    } else if(s.type === 'url') {
      const norm = normalizeUrl(s.value);
      if(!norm) {
        reasons.push(`unverifiable url ${s.value}: not a valid http(s) URL`);
      } else if(!hostAllowed(norm, domains)) {
        reasons.push(`url ${s.value} is not on the approved source list`);
      // eslint-disable-next-line no-negated-condition
      } else if(!retrievedUrls.has(norm)) {
        reasons.push(`url ${s.value} was not retrieved in this response`);
      } else {
        verified.push({type: s.type, value: s.value});
      }
    } else {
      reasons.push(`unverifiable source: unknown type ${JSON.stringify(s.type)}`);
    }
  });
  return {ok: verified.length > 0 && reasons.length === 0, reasons, verified};
}

module.exports = {normalizeUrl, hostAllowed, checkGrounding};
