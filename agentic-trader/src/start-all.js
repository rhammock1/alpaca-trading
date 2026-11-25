/*
 * Reads started together and awaited one after the other, as if each were only made when it is awaited: the first failure in
 * that order is the one that counts, and a failure nobody comes to await ends nothing.
 */

/**
 * @description Starts calls at once.
 * @param {Function[]} calls Functions that may return a promise, or throw.
 * @returns {Promise[]} their answers, in order. None of them is reported as unhandled when it rejects.
 */
function startAll(calls) {
  return calls.map((call) => {
    const answer = (async () => call())();
    answer.catch(() => {});
    return answer;
  });
}

module.exports = {startAll};
