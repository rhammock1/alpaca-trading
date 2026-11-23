/**
 * @file Owner guidance: an optional owner-written note (config llm.ownerGuidance) passed to Claude as context.
 */

const MAX_OWNER_GUIDANCE_CHARS = 1000;

/**
 * @description The usable owner guidance from the agent config. Missing or blank gives undefined; a non-string or
 *   over-long value is ignored and journaled as owner_guidance_invalid. Never throws.
 * @param {Object} config Agent config.
 * @param {Object} journal Journal with write(event, fields).
 * @returns {string|undefined} guidance text, or undefined for none
 */
function ownerGuidanceFrom(config, journal) {
  const raw = config && config.llm ? config.llm.ownerGuidance : undefined;
  if(raw === undefined || raw === null) {
    return undefined;
  }
  if(typeof raw !== 'string' || raw.length > MAX_OWNER_GUIDANCE_CHARS) {
    try {
      journal.write('owner_guidance_invalid', {
        type: typeof raw,
        length: typeof raw === 'string' ? raw.length : undefined,
        maxChars: MAX_OWNER_GUIDANCE_CHARS,
      });
    } catch(err) {
      // Journaling must never break a run.
    }
    return undefined;
  }
  return raw.trim() ? raw : undefined;
}

module.exports = {ownerGuidanceFrom, MAX_OWNER_GUIDANCE_CHARS};
