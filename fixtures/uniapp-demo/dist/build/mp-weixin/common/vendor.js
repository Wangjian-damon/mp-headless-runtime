// Minimal UniApp-style __e event dispatcher helper (common/vendor.js)
function dispatchUniEvent(page, e) {
  const opts = e?.currentTarget?.dataset?.eventOpts || [];
  for (const entry of opts) {
    const [evType, handlers] = entry;
    if (evType !== e.type) continue;
    for (const h of handlers || []) {
      const [methodName, args] = h;
      if (typeof page[methodName] === 'function') {
        const resolvedArgs = (args || []).map((a) => (a === '$event' ? e : a));
        page[methodName](...resolvedArgs);
      }
    }
  }
}

module.exports = { dispatchUniEvent };
