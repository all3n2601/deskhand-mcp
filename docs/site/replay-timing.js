// Replay timing: classic script (browser global + CommonJS for the test).
// schedule(steps, { maxGapMs = 1500, speed = 4 }) -> [{ index, atMs }]
// Steps are ordered by startMs (stable); any pause between consecutive starts
// longer than maxGapMs is cut to maxGapMs, then everything is divided by speed.
(function (root) {
  function schedule(steps, opts) {
    var o = opts || {};
    var maxGap = o.maxGapMs == null ? 1500 : o.maxGapMs;
    var speed = o.speed > 0 ? o.speed : 4;
    var order = steps.map(function (s, i) { return { index: i, start: s.startMs }; });
    order.sort(function (a, b) { return a.start - b.start || a.index - b.index; });
    var clock = 0;
    return order.map(function (item, k) {
      if (k) clock += Math.min(item.start - order[k - 1].start, maxGap);
      return { index: item.index, atMs: clock / speed };
    });
  }
  var api = { schedule: schedule };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeskhandReplay = api;
})(typeof window !== 'undefined' ? window : this);
