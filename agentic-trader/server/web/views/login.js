/*
 * Sign-in: paste the app token; the server answers with a session cookie (HttpOnly, 30 days). The token itself is not
 * kept by this page.
 */

import {h, s} from '{{asset:dom.js}}';
import {signIn} from '{{asset:api.js}}';

/**
 * @description What a failed sign-in means.
 * @param { {status: number, retryAfterS: number|null, network: boolean} } res Result.
 * @returns {string} message
 */
export function signInMessage(res) {
  if(res.network) {
    return 'The server did not answer. Is WireGuard on? This page works only over the VPN.';
  }
  switch(res.status) {
    case 401:
      return 'That token was not accepted. Check it and paste it again.';
    case 429: {
      const minutes = res.retryAfterS ? Math.max(1, Math.ceil(res.retryAfterS / 60)) : null;
      return minutes
        ? `Too many tries. Wait ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} and try again.`
        : 'Too many tries. Wait a while and try again.';
    }
    case 403:
      return 'Open this page by the server\'s WireGuard address, then sign in.';
    default:
      return `Sign-in failed (the server answered ${res.status}).`;
  }
}

/**
 * @description The sign-in screen.
 * @param { {onSignedIn: Function} } ctx Called after a successful sign-in.
 * @returns {HTMLElement} main content
 */
export function renderLogin(ctx) {
  const input = h('input', {
    'id': 'token',
    'name': 'token',
    'type': 'password',
    'autocomplete': 'off',
    'autocapitalize': 'off',
    'spellcheck': 'false',
    'required': true,
    'placeholder': 'Paste the access token',
    'aria-describedby': 'login-help login-msg',
  });
  const msg = h('p', {'id': 'login-msg', 'class': 'login-msg', 'role': 'alert', 'aria-live': 'assertive'});
  const button = h('button', {type: 'submit', class: 'btn primary'}, 'Continue');
  const form = h(
    'form',
    {
      class: 'login-form',
      novalidate: true,
      onsubmit: async (ev) => {
        ev.preventDefault();
        const token = input.value.trim();
        if(!token) {
          msg.textContent = 'Paste the access token first.';
          input.focus();
          return;
        }
        button.disabled = true;
        button.textContent = 'Signing in…';
        msg.textContent = '';
        const res = await signIn(token);
        button.disabled = false;
        button.textContent = 'Continue';
        if(res.status === 204 || res.status === 200) {
          input.value = '';
          ctx.onSignedIn();
          return;
        }
        msg.textContent = signInMessage(res);
        input.select();
        input.focus();
      },
    },
    h('label', {for: 'token'}, 'Access token'),
    input,
    button,
    msg,
  );
  return h(
    'div',
    {class: 'login'},
    h('img', {class: 'login-icon', src: ctx.iconUrl, alt: '', width: '84', height: '84'}),
    h('h1', {tabindex: '-1'}, 'Trader'),
    h('span', {class: 'paper'}, 'PAPER'),
    h('p', {class: 'login-sub'}, 'Read-only view of the swing and day trading agents.'),
    form,
    h(
      'div',
      {id: 'login-help', class: 'login-help'},
      s(
        'svg',
        {'class': 'lock', 'viewBox': '0 0 24 24', 'width': '22', 'height': '22', 'aria-hidden': 'true', 'focusable': 'false'},
        s('rect', {x: '4.5', y: '10.5', width: '15', height: '10', rx: '2.5'}),
        s('path', {d: 'M8 10.5V7.5a4 4 0 0 1 8 0v3'}),
      ),
      h('p', null, 'Works only over the ', h('strong', null, 'WireGuard'), ' connection. Turn the VPN on if this page '
        + 'doesn\'t load. The token is sent once; this browser then stays signed in for 30 days.'),
    ),
  );
}
