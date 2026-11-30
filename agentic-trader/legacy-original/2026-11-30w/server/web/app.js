/*
 * Placeholder app shell; Task 4 builds the real UI. Shows whether the browser is signed in (GET /v1/status: 401 means not).
 */

const status = document.getElementById('status');

/**
 * @description Asks the server whether this browser is signed in and says so.
 * @returns {Promise<void>}
 */
async function check() {
  const res = await fetch('/v1/status', {credentials: 'same-origin'});
  status.textContent = res.status === 401 ? 'Sign in with the app token.' : 'Signed in.';
}

check().catch(() => {
  status.textContent = 'The server cannot be reached.';
});
