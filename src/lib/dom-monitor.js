// What Ghostery's DOMMonitor watches the page with, rewritten to cost less
// (build.mjs puts it in place of DOMMonitor.start). The original treats every
// changed class or id as a new subtree, so toggling one class on <body> reads
// the whole page again, and past 512 changed elements it stops waiting and
// reads them at once, on every frame of an animation. Here:
//   - a class, id or link that changed is read from its element alone;
//   - added elements are read once, with their subtree, and only if they are
//     still in the page and not inside another added element;
//   - a class attribute seen before is skipped without splitting it;
//   - the reading waits until the page is idle, half a second at most.

const QUIET_MS = 25;
const MAX_WAIT_MS = 1000;
const IDLE_WAIT_MS = 500;
// A page that adds elements without pause must not have them held for long.
const MAX_HELD = 20000;
const IGNORED = new Set(['BR', 'HEAD', 'LINK', 'META', 'SCRIPT', 'STYLE', 'S']);
const WITH_FEATURES = '[id],[class],[href]';

// Class attributes remembered as read. Past this, they are forgotten and read again.
const MAX_SEEN = 10000;

// A form answers form.parentElement with its field of that name, so the real ones are asked.
const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement').get;
const attribute = Element.prototype.getAttribute;
const queryAll = Element.prototype.querySelectorAll;
const ignored = el => IGNORED.has(String(el.nodeName).toUpperCase());

function insideAnother(node, added) {
  for (let up = parentOf.call(node); up; up = parentOf.call(up)) if (added.has(up)) return true;
  return false;
}

/** Reads the ids, classes and links of elements, leaving out class attributes read before. */
export function featureReader() {
  const seen = new Set();
  return (roots, alone) => {
    const [ids, classes, hrefs] = [new Set(), new Set(), new Set()];
    const read = el => {
      if (ignored(el)) return;
      const id = attribute.call(el, 'id');
      if (id !== null) ids.add(id);
      const href = attribute.call(el, 'href');
      if (href !== null) hrefs.add(href);
      const names = attribute.call(el, 'class');
      if (names === null || seen.has(names)) return;
      if (seen.size >= MAX_SEEN) seen.clear();
      seen.add(names);
      for (const name of names.split(/\s+/)) if (name) classes.add(name);
    };
    for (const el of alone) read(el);
    for (const root of roots) {
      read(root);
      queryAll.call(root, WITH_FEATURES).forEach(read);
    }
    return { ids: [...ids], classes: [...classes], hrefs: [...hrefs] };
  };
}

export function start(window) {
  if (this.observer !== null || window.MutationObserver === undefined) return;
  const read = featureReader();
  const added = new Set();
  const changed = new Set();
  let quiet = null;
  let since = 0;
  let idle = null;

  const cancel = () => {
    if (quiet !== null) clearTimeout(quiet);
    if (idle !== null) window.cancelIdleCallback(idle);
    quiet = null;
    idle = null;
    since = 0;
  };
  const run = () => {
    cancel();
    const roots = [...added].filter(el => el.isConnected && !insideAnother(el, added));
    const alone = [...changed].filter(el => el.isConnected && !added.has(el));
    added.clear();
    changed.clear();
    if (this.observer === null || !(roots.length || alone.length)) return;
    // Procedural filters look again under each of these; the callback ignores them when a page has none.
    this.cb({ type: 'elements', elements: [...roots, ...alone].filter(el => !ignored(el)) });
    this.handleNewFeatures(read(roots, alone));
  };
  const whenIdle = () => {
    quiet = null;
    if (idle === null) idle = window.requestIdleCallback(run, { timeout: IDLE_WAIT_MS });
  };
  const schedule = () => {
    if (added.size + changed.size > MAX_HELD) return run();
    if (idle !== null) return;
    const now = Date.now();
    since ||= now;
    // Each change starts the quiet time again, until the page has been kept waiting long enough.
    if (quiet !== null && now - since > MAX_WAIT_MS) return;
    if (quiet !== null) clearTimeout(quiet);
    quiet = setTimeout(whenIdle, QUIET_MS);
  };
  this.forget = () => {
    cancel();
    added.clear();
    changed.clear();
  };

  this.observer = new window.MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') changed.add(record.target);
      else for (const node of record.addedNodes) if (node instanceof Element && node.id !== 'ghostery-adblocker-script') added.add(node);
    }
    if (added.size || changed.size) schedule();
  });
  this.observer.observe(window.document.documentElement, { attributes: true, attributeFilter: ['class', 'id', 'href'], childList: true, subtree: true });
}

export function stop() {
  this.forget?.();
  this.observer?.disconnect();
  this.observer = null;
}
