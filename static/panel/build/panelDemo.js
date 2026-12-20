(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DispatchPanelDemo = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Dispatch one-click DEMO session — pure replay state machine (browser + Node).
  // Honesty contract (wow proposal red lines):
  //  - Input fixture is DEMO DATA (a seeded sample issue, never live Jira).
  //  - Every stage conclusion is Seeded Engine Output (never bare 'LIVE',
  //    which judges could misread as live Jira): produced by the real
  //    deterministic Dispatch logic (buildPlan / evaluatePlanRules /
  //    computeProjectWorkload / evaluateAcceptanceGates) and frozen into
  //    demoSeedData.js by scripts/generate-demo-seed.js. Replay never
  //    recomputes, never networks, never hand-writes a verdict.
  var DEMO_STAGES = Object.freeze([
    Object.freeze({
      key: 'plan', title: '1 · Plan', dataLabel: 'DEMO DATA', engineLabel: 'Seeded Engine Output',
      engineNote: 'Real Dispatch engine (buildPlan) output · frozen seed',
    }),
    Object.freeze({
      key: 'review', title: '2 · Review', dataLabel: 'DEMO DATA', engineLabel: 'Seeded Engine Output',
      engineNote: 'Real Dispatch engine (evaluatePlanRules) output · frozen seed',
    }),
    Object.freeze({
      key: 'workload', title: '3 · Workload', dataLabel: 'DEMO DATA', engineLabel: 'Seeded Engine Output',
      engineNote: 'Real Dispatch engine (computeProjectWorkload) output · frozen seed',
    }),
    Object.freeze({
      key: 'acceptance', title: '4 · Accept', dataLabel: 'DEMO DATA', engineLabel: 'Seeded Engine Output',
      engineNote: 'Real Dispatch engine (evaluateAcceptanceGates) output · frozen seed',
    }),
  ]);

  function createDemoSession(seed) {
    if (!seed || typeof seed !== 'object' || !seed.outputs || typeof seed.outputs !== 'object') {
      throw new Error('[demo] seed.outputs required');
    }
    DEMO_STAGES.forEach(function (s) {
      if (!seed.outputs[s.key]) throw new Error('[demo] seed.outputs.' + s.key + ' required');
    });

    function fresh() { return { cursor: 0, results: {}, ran: [] }; }
    var state = fresh();

    function getState() {
      return {
        mode: 'DEMO',
        cursor: state.cursor,
        total: DEMO_STAGES.length,
        complete: state.cursor >= DEMO_STAGES.length,
        ran: state.ran.slice(),
        stages: DEMO_STAGES.map(function (s) {
          return {
            key: s.key,
            title: s.title,
            dataLabel: s.dataLabel,
            engineLabel: s.engineLabel,
            engineNote: s.engineNote,
            done: Object.prototype.hasOwnProperty.call(state.results, s.key),
            output: Object.prototype.hasOwnProperty.call(state.results, s.key)
              ? state.results[s.key] : null,
          };
        }),
      };
    }

    function runNext() {
      if (state.cursor >= DEMO_STAGES.length) return getState();
      var s = DEMO_STAGES[state.cursor];
      state.results[s.key] = seed.outputs[s.key];
      state.ran.push(s.key);
      state.cursor += 1;
      return getState();
    }

    function runAll() {
      while (state.cursor < DEMO_STAGES.length) runNext();
      return getState();
    }

    function reset() {
      state = fresh();
      return getState();
    }

    return {
      stages: DEMO_STAGES.map(function (s) {
        return {
          key: s.key, title: s.title, dataLabel: s.dataLabel,
          engineLabel: s.engineLabel, engineNote: s.engineNote,
        };
      }),
      runNext: runNext,
      runAll: runAll,
      reset: reset,
      getState: getState,
    };
  }

  return { createDemoSession: createDemoSession, DEMO_STAGES: DEMO_STAGES };
});
