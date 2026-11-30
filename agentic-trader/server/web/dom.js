/*
 * DOM building for the web app. Data only ever becomes text nodes or attribute values: never HTML, never a style
 * attribute (the CSP allows neither), never an inline handler.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * @description Appends children: nodes as they are, strings and numbers as text, arrays flattened, null/false skipped.
 * @param {Node} el Parent.
 * @param {Array<*>} children Children.
 */
function append(el, children) {
  for(const child of children.filter(c => c !== null && c !== undefined && c !== false)) {
    if(Array.isArray(child)) {
      append(el, child);
    } else if(child instanceof Node) {
      el.appendChild(child);
    } else {
      el.appendChild(document.createTextNode(String(child)));
    }
  }
}

/**
 * @description Sets attributes and listeners: `on<event>` with a function adds a listener; `class` sets the class
 * (falsy entries of an array dropped); null/false skip the attribute. A style attribute is refused.
 * @param {Element} el Element.
 * @param {Object} attrs Attributes.
 */
function setAttrs(el, attrs) {
  if(attrs && 'style' in attrs) {
    throw new Error('no style attributes (CSP)');
  }
  const isSet = value => value !== null && value !== undefined && value !== false;
  const set = Object.entries(attrs || {}).filter(([, value]) => isSet(value));
  for(const [name, value] of set) {
    if(name.startsWith('on') && typeof value === 'function') {
      el.addEventListener(name.slice(2), value);
    } else if(name === 'class') {
      el.setAttribute('class', Array.isArray(value) ? value.filter(Boolean).join(' ') : value);
    } else {
      el.setAttribute(name, value === true ? '' : String(value));
    }
  }
}

/**
 * @description An HTML element.
 * @param {string} tag Tag name.
 * @param {Object|null} [attrs] Attributes (see setAttrs).
 * @param {...*} children Children (see append).
 * @returns {HTMLElement} element
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

/**
 * @description An SVG element.
 * @param {string} tag Tag name.
 * @param {Object|null} [attrs] Attributes.
 * @param {...*} children Children.
 * @returns {SVGElement} element
 */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs);
  append(el, children);
  return el;
}

/**
 * @description Replaces an element's children.
 * @param {Element} el Element.
 * @param {...*} children New children.
 */
export function replace(el, ...children) {
  el.replaceChildren();
  append(el, children);
}
