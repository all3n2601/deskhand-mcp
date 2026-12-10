// Replay timing: classic script (browser global + CommonJS for the test).
// schedule(steps, { maxGapMs = 1500, speed = 1, minStepMs = 650 }) -> [{ index, atMs }]
// Steps are ordered by startMs (stable); any pause between consecutive starts
// with no step running, longer than maxGapMs, is cut to maxGapMs, then everything
// is divided by speed. Finally each reveal comes at least minStepMs after the
// previous one, so a run whose calls take milliseconds can still be followed.
(function (root) {
  function schedule(steps, opts) {
    var o = opts || {};
    var maxGap = o.maxGapMs == null ? 1500 : o.maxGapMs;
    var speed = o.speed > 0 ? o.speed : 1;
    var minStep = o.minStepMs == null ? 650 : Math.max(0, o.minStepMs);
    var order = steps.map(function (s, i) { return { index: i, start: s.startMs, end: s.endMs == null ? s.startMs : s.endMs }; });
    order.sort(function (a, b) { return a.start - b.start || a.index - b.index; });
    var clock = 0;
    var maxEnd = -Infinity;
    var last = -Infinity;
    return order.map(function (item, k) {
      if (k) {
        var prev = order[k - 1].start;
        var delta = item.start - prev;
        // idle = time after every earlier step has finished; only that is cut
        var idle = Math.max(0, item.start - Math.max(maxEnd, prev));
        clock += delta - idle + Math.min(idle, maxGap);
      }
      maxEnd = Math.max(maxEnd, item.end);
      var at = Math.max(clock / speed, last + minStep);
      last = at;
      return { index: item.index, atMs: at };
    });
  }
  var api = { schedule: schedule };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeskhandReplay = api;
})(typeof window !== 'undefined' ? window : this);
