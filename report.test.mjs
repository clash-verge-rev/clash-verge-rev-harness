import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { homedir } from 'node:os'
import { test } from 'node:test'

import {
  compare,
  delta,
  phases,
  roles,
  quantile,
  summarize,
  validWorkload,
  replayValues,
  SCHEMA,
  validVisibility,
  validDelivery,
  validStats,
  admission,
  attemptCounts,
  attemptLines,
  attemptSummary,
  markdown,
} from './report.mjs'
import {
  attemptHostFault,
  attemptHostOutcome,
  buildProcesses,
  contaminatedSamples,
  hostPolicy,
  hostReasons,
  monitorHost,
  validEligibility,
} from './host.mjs'
import {
  captureBuildInputs,
  captureGeneratedOutputs,
  rootBuildOutput,
  webdriverPlugin,
} from './build-inputs.mjs'
import { workload } from './workload.mjs'
import { hash, gitHead, webdriverAutomation } from './project.mjs'
import {
  captureIsolation,
  isolationBaseline,
  isolationMethod,
  isolationResult,
} from './isolation.mjs'
import {
  validDisplayOwner,
  validDisplayObservation,
  virtualDisplayContract,
  defaultDisplay,
  startOwnedDisplay,
} from './display.mjs'

const latest = (sequence) => {
  const { up, down } = replayValues(sequence)
  return { lastUp: up, lastDown: down }
}
const observation = (phase, now) => ({
  phase,
  now,
  displayMode: 'physical',
  virtualScreen: null,
  expectedDisplayID: null,
  source: now - 100,
  worker: now - 100,
  draw: now - 100,
  visible: phase !== 'hidden',
  hidden: phase === 'hidden',
  focused: false,
  nativeFocused: false,
  appActive: false,
  top: true,
  clickThrough: true,
  occluded: false,
  activeSpace: true,
})
const isolationSnapshot = {
  at: 1,
  configuration: {
    value: { roots: [{ path: 'fixture', exists: false }], files: [] },
  },
  processes: { value: [] },
  proxy: { value: 'a'.repeat(64) },
  dns: { value: 'b'.repeat(64) },
}
const webdriver =
  '1.5.1 (registry+https://github.com/rust-lang/crates.io-index)'
// One attempt per `specs` entry, in order. An accepted spec may list
// `contaminated` sample slots and `late: true` (a contaminated observation
// landing just before hostEnded); `void` models the host exclusions:
// 'quiet' (nothing launched), 'presample' (before the first sample),
// 'coverage' (every phase collected; excluded samples break a floor) and
// 'stale' (a silent observer: `gap` names the observation that is missing).
function fixture({
  seconds = 5,
  specs = [{}, {}, {}],
  attemptLimit = specs.length,
} = {}) {
  const per = seconds,
    points = 5 * (per + 2),
    span = (per + 5) * 1000,
    cycle = 35 + 3 * per
  const report = {
    schema: SCHEMA,
    lifecycle: { status: 'complete' },
    measurementLeaseReleased: true,
    requestedRuns: specs.filter((spec) => !spec.void).length,
    attemptLimit,
    attempts: [],
    runs: [],
    eligibility: {
      policy: hostPolicy,
      status: 'eligible',
      reasons: [],
      windows: [],
      observations: [],
    },
    isolation: {
      before: isolationSnapshot,
      after: structuredClone(isolationSnapshot),
      result: isolationResult(isolationSnapshot, isolationSnapshot),
    },
    harnessSha256: 'fixture-harness',
    build: {
      identityVersion: 2,
      webdriver,
      buildInputs: {
        before: { sha256: 'inputs', packages: ['fixture'] },
        after: { sha256: 'inputs' },
      },
      head: 'fixture-head',
      adapterFiles: { 'app.rs': 'fixture-native' },
      adapterSha256: hash(JSON.stringify({ 'app.rs': 'fixture-native' })),
      dirty: '',
      sourceSha256: 'fixture-source',
      dependencySha256: 'fixture-dependencies',
      binarySha256: 'same',
      frontendSha256: 'fixture-assets',
      buildSettingsSha256: 'fixture-settings',
      mode: 'release',
      buildCommand: 'fixture-build',
      binary: '/fixture/app',
      toolchain: 'fixture-tools',
      buildEnvironment: {},
    },
    contract: {
      ...workload('traffic', 'component'),
      display: { mode: 'physical' },
      isolation: {
        method: isolationMethod,
        policySha256: 'c'.repeat(64),
        baselineSha256: isolationBaseline(isolationSnapshot),
      },
      allocator: 'default',
      replayMs: 200,
      consoleLocked: false,
      windowPolicy: 'nonactivating-top-click-through-v1',
      seconds: per,
      warmup: 2,
      phaseTargets: phases.map((_, i) => 35 + i * points),
      transitionSeconds: 2,
      readinessAllowanceSeconds: 5,
      intervalMs: 1000,
      samplingSchedule: 'absolute-one-second-slots-v1',
      rangeMinutes: 10,
      window: [1000, 700],
      viewport: [1000, 668, 2],
      method: 'fixture-method',
      mode: 'release',
      toolchain: 'fixture-tools',
      buildSettingsSha256: 'fixture-settings',
      platform: 'macOS',
      machine: 'fixture-model',
      arch: 'arm64',
      host: 'fixture-host',
      hardware: 'fixture-hardware',
      power: 'fixture-power',
      powerSource: 'AC',
      webkit: 'fixture-webkit',
      replay: 'fixture-5Hz',
      automation: webdriverAutomation({ webdriver }),
      buildEnvironment: {},
    },
  }
  // A foreign build process observed in the measurement stage.
  const taint = (row) => {
    row.buildProcesses.push({ pid: 99, executable: '/cargo' })
    return {
      time: row.time,
      epochMs: row.epochMs,
      reasons: ['build-process-presence'],
    }
  }
  let origin = 0,
    g0 = 0
  specs.forEach((spec, a) => {
    // A timed-out quiet window spans the whole wait before the next attempt.
    const length =
      spec.void === 'quiet' ? hostPolicy.maxWaitMs / 1000 + 1 : cycle
    const start = origin
    const rows = Array.from({ length }, (_, j) => {
      const g = g0 + j
      return {
        time: start + j * 1000,
        epochMs: g * 1000,
        stage:
          spec.void === 'quiet'
            ? 'quiet'
            : j <= 11
              ? 'quiet'
              : j <= 15 + 3 * per
                ? 'measurement'
                : 'cleanup',
        logicalCpus: 1,
        cpuCounters: [{ user: g * 10, nice: 0, sys: 0, idle: g * 90, irq: 0 }],
        cpuBusyPercent: g ? 10 : null,
        load1: 0.1,
        memoryPressure: 1,
        buildProcesses: [],
      }
    })
    origin += length * 1000
    g0 += length
    const window = {
      started: start,
      quietStarted: start + 1000,
      ended:
        spec.void === 'quiet' ? start + hostPolicy.maxWaitMs : start + 11000,
      accepted: spec.void !== 'quiet',
    }
    const slot = report.runs.length
    const attempt = {
      attempt: a + 1,
      slot,
      accepted: false,
      launched: spec.void !== 'quiet',
      host: {
        status: spec.void ? 'excluded' : 'eligible',
        reasons: spec.void
          ? [
              spec.void === 'quiet'
                ? 'quiet-window-timeout'
                : spec.void === 'presample'
                  ? 'build-process-presence'
                  : spec.void === 'stale'
                    ? 'host-observation-stale'
                    : '',
            ]
          : [],
        contaminations: [],
      },
    }
    report.eligibility.windows.push(window)
    report.eligibility.observations.push(...rows)
    report.attempts.push(attempt)
    if (!attempt.launched) {
      attempt.error = 'Performance sample excluded: quiet-window-timeout'
      return
    }
    const run = {
      attempt: a + 1,
      slot,
      ok: !spec.void,
      host: attempt.host,
      hostStarted: start + 11001,
      hostEnded: start + (15 + 3 * per) * 1000,
      samples: phases.flatMap((phase, p) =>
        roles.flatMap((role) =>
          Array.from({ length: per }, (_, i) => ({
            phase,
            role,
            pid: role === 'main' ? 1 : 2,
            start: '1',
            time: start + 12500 + (p * per + i) * 1000,
            cpu: (p * per + i) / 10,
            rss: 100 + i,
            footprint: 80 + i,
          })),
        ),
      ),
      cleanup: { mainExited: true, driverClosed: true, webviewExited: true },
      replay: { sent: 35 + 2 * points + 5 * per, maxLateMs: 10 },
      actualWarmupMs: 3000,
      observations: phases.map((phase, i) => ({
        ...observation(phase, 2000 + i * span),
        received: 35 + i * points,
        points: 34 + i * points,
        gaps: 0,
        ...latest(34 + i * points),
      })),
      marks: [
        { name: 'ready', time: 1 },
        ...phases.flatMap((name, i) => [
          {
            name,
            target: 35 + i * points,
            deadlineIndex: 35 + i * points,
            senderSent: 35 + i * points,
            received: 35 + i * points,
            points: 34 + i * points,
            ...latest(34 + i * points),
            gaps: 0,
            time: 1000 + i * span,
            ...observation(name, 1000 + i * span),
            pixelsSha256: 'a'.repeat(64),
          },
          {
            name: `${name}:end`,
            deadlineIndex: 35 + i * points + 5 * per,
            senderSent: 35 + i * points + 5 * per,
            received: 35 + i * points + 5 * per,
            points: 34 + i * points + 5 * per,
            ...latest(34 + i * points + 5 * per),
            gaps: 0,
            time: 1000 + per * 1000 + i * span,
            ...observation(name, 1000 + per * 1000 + i * span),
            pixelsSha256: 'b'.repeat(64),
          },
        ]),
      ],
    }
    run.consoleStates = run.marks.map((m, i) => ({
      name: i ? m.name : 'initial',
      time: m.time,
      locked: false,
    }))
    const mark = (row) => attempt.host.contaminations.push(taint(row))
    if (spec.void === 'presample') {
      mark(rows[12])
      run.hostEnded = start + 14000
      Object.assign(run, {
        ok: false,
        error: 'Performance sample excluded: build-process-presence',
        samples: [],
        observations: [],
        marks: [],
        consoleStates: [],
      })
    } else if (spec.void === 'coverage') {
      for (const k of spec.contaminated ?? [4]) mark(rows[12 + k])
      attempt.host.reasons = [
        'host-measurement-coverage-incomplete',
        'build-process-presence',
      ]
      run.error = `Performance sample excluded: ${attempt.host.reasons.join(', ')}`
    } else if (spec.void === 'stale') {
      // The observer skipped one poll: the next observation reports the gap.
      const observations = report.eligibility.observations
      // 'last': the observer stays silent up to hostEnded.
      const missing =
        spec.gap === 'last'
          ? [rows[14 + 3 * per], rows[15 + 3 * per]]
          : [rows[12 + spec.gap]]
      for (const row of missing)
        observations.splice(observations.indexOf(row), 1)
      if (spec.gap !== 'last')
        attempt.host.contaminations.push({
          time: rows[13 + spec.gap].time,
          epochMs: rows[13 + spec.gap].epochMs,
          reasons: ['host-observation-gap'],
        })
      run.error = 'Performance sample excluded: host-observation-stale'
    } else for (const k of spec.contaminated ?? []) mark(rows[12 + k])
    if (spec.late) {
      // An observation still in flight at the last sample: it lands 300 ms
      // after it and overlaps its CPU interval.
      const last = run.samples.at(-1).time
      const before = rows[Math.floor((last - start) / 1000)]
      const after = rows[Math.floor((last - start) / 1000) + 1]
      const fraction = (last + 300 - before.time) / 1000
      const observations = report.eligibility.observations
      const late = {
        time: last + 300,
        epochMs: last + 300,
        stage: 'measurement',
        logicalCpus: 1,
        cpuCounters: [
          {
            user: before.cpuCounters[0].user + fraction * 10,
            nice: 0,
            sys: 0,
            idle: before.cpuCounters[0].idle + fraction * 90,
            irq: 0,
          },
        ],
        cpuBusyPercent: 10,
        load1: 0.1,
        memoryPressure: 1,
        buildProcesses: [],
      }
      attempt.host.contaminations.push(taint(late))
      observations.splice(observations.indexOf(after), 0, late)
      run.hostEnded = last + 400
    }
    const skip = contaminatedSamples(
      run.samples,
      report.eligibility.observations,
    )
    run.stats = summarize(run.samples, per, (sample) => skip.has(sample))
    if (spec.void) Object.assign(attempt, run)
    else {
      attempt.accepted = true
      report.runs.push(run)
    }
  })
  return report
}
const baseline = fixture()
const rows = baseline.runs[0].samples
const run = baseline.runs[0]
test('WebDriver reports bind the built crate and reject source drift', () => {
  const packages = [
    { id: 'unused', name: 'tauri-plugin-wdio-webdriver', version: '1.5.1' },
    {
      id: 'built',
      name: 'tauri-plugin-wdio-webdriver',
      version: '2.0.0-next.0',
      source: 'git+https://example.org/webdriver#abc',
    },
  ]
  const graph = { metadata: { packages } }
  const execution = { buildScriptOutputs: [{ packageId: 'built' }] }
  assert.equal(
    webdriverPlugin(graph, execution, []),
    '2.0.0-next.0 (git+https://example.org/webdriver#abc)',
  )
  assert.throws(() => webdriverPlugin(graph, { buildScriptOutputs: [] }, []))

  const changed = structuredClone(baseline)
  changed.build.webdriver = '1.5.1 (git+https://example.org/webdriver#def)'
  assert.equal(compare(baseline, changed).verdict, 'invalid')
  changed.contract.automation = webdriverAutomation(changed.build)
  assert.equal(compare(baseline, changed).verdict, 'incomparable')
  delete changed.build.webdriver
  assert.equal(compare(baseline, changed).verdict, 'invalid')
})
test('quantiles, CPU units, first observation and PID reuse', () => {
  assert.equal(quantile([0, 10, 20], 0.95), 19)
  assert.equal(delta(undefined, rows[0]), null)
  assert.equal(delta(rows[0], rows[1]), 10)
  assert.equal(delta(rows[0], { ...rows[1], start: '2' }), null)
  assert.equal(delta(rows[0], { ...rows[1], time: NaN }), null)
  assert.equal(summarize(rows, 5)['hidden/main'].cpuMean, 10)
  assert.equal(summarize([], 5)['hidden/main'].cpuSeconds, null)
})
test('report schema: A/A, failed, incomparable and corrupt samples', () => {
  assert.equal(compare(baseline, baseline).kind, 'A/A')
  assert.equal(
    compare(baseline, { ...baseline, schema: 'old' }).verdict,
    'invalid',
  )
  for (const change of [
    { appActive: true },
    { nativeFocused: true },
    { top: false },
    { top: undefined },
    { clickThrough: false },
    { clickThrough: undefined },
    { hidden: true },
    { worker: 3000 },
    { now: 6000 },
    { draw: 3000 },
    { worker: null },
  ]) {
    const invalid = structuredClone(baseline)
    Object.assign(invalid.runs[0].observations[0], change)
    assert.equal(compare(baseline, invalid).verdict, 'invalid')
  }
  for (const key of ['draw', 'pixelsSha256']) {
    const stalled = structuredClone(baseline)
    stalled.runs[0].marks[2][key] = stalled.runs[0].marks[1][key]
    assert.equal(compare(baseline, stalled).verdict, 'invalid')
  }
  const missingPhase = structuredClone(baseline)
  missingPhase.runs[0].observations.pop()
  assert.equal(compare(baseline, missingPhase).verdict, 'invalid')
  const consoleDrift = structuredClone(baseline)
  consoleDrift.runs[0].consoleStates[3].locked = true
  assert.equal(compare(baseline, consoleDrift).verdict, 'incomparable')
  consoleDrift.runs[0].consoleStates[3].locked = null
  assert.equal(compare(baseline, consoleDrift).verdict, 'invalid')
  assert.equal(
    validVisibility({ phase: 'restored', visible: true, hidden: true }),
    false,
  )
  const missedPeriod = structuredClone(baseline)
  missedPeriod.runs[0].replay.maxLateMs = 200
  assert.equal(compare(baseline, missedPeriod).verdict, 'invalid')
  const delayed = {
    received: 100,
    points: 97,
    gaps: 0,
    lastUp: 270000,
    lastDown: 640000,
  }
  assert.equal(validWorkload(delayed), true)
  assert.equal(validWorkload(null), false)
  assert.equal(validWorkload({ ...delayed, points: 96 }), false)
  assert.equal(validWorkload({ ...delayed, points: 98 }), false)
  assert.equal(validWorkload({ ...delayed, received: 157 }), false)
  assert.equal(validWorkload({ ...delayed, lastDown: 660000 }), false)
  const proxyPage = {
    scenario: 'proxy',
    layer: 'page',
    phase: 'foreground',
    received: 40,
    gaps: 0,
    subscriptions: 0,
    delivered: 0,
  }
  assert.equal(validWorkload(proxyPage), true)
  assert.equal(validWorkload({ ...proxyPage, gaps: 1 }), false)
  assert.equal(validWorkload({ ...proxyPage, subscriptions: 2 }), false)
  assert.equal(validWorkload({ ...proxyPage, layer: 'component' }), false)
  const missedAnchor = structuredClone(baseline)
  missedAnchor.runs[0].marks[1].received++
  assert.equal(compare(baseline, missedAnchor).verdict, 'invalid')
  const droppedInputs = structuredClone(baseline)
  const end = droppedInputs.runs[0].marks[2]
  end.received -= 10
  end.points -= 10
  Object.assign(end, latest(end.points))
  assert.equal(compare(droppedInputs, droppedInputs).verdict, 'invalid')
  const workerLag = structuredClone(baseline)
  workerLag.runs[0].observations[0].points -= 3
  assert.equal(compare(baseline, workerLag).verdict, 'invalid')
  const inputDrift = structuredClone(baseline)
  inputDrift.runs = baseline.runs.map((r) => structuredClone(r))
  inputDrift.runs[0].marks[2].received += 3
  inputDrift.runs[0].marks[2].points += 3
  inputDrift.runs[0].marks[2].deadlineIndex += 3
  inputDrift.runs[0].marks[2].senderSent += 3
  Object.assign(
    inputDrift.runs[0].marks[2],
    latest(inputDrift.runs[0].marks[2].points),
  )
  assert.equal(compare(baseline, inputDrift).verdict, 'incomparable')
  const snapshotPhase = structuredClone(baseline)
  snapshotPhase.runs[0].marks[2].points++
  Object.assign(
    snapshotPhase.runs[0].marks[2],
    latest(snapshotPhase.runs[0].marks[2].points),
  )
  assert.equal(compare(baseline, snapshotPhase).kind, 'A/A')
  const changedSettings = structuredClone(baseline)
  changedSettings.build.buildSettingsSha256 =
    changedSettings.contract.buildSettingsSha256 = 'changed-settings'
  assert.equal(compare(baseline, changedSettings).verdict, 'incomparable')
  assert.equal(
    compare(baseline, { ...baseline, harnessSha256: 'changed' }).verdict,
    'incomparable',
  )
  assert.equal(
    compare(baseline, {
      ...baseline,
      contract: { ...baseline.contract, seconds: 6 },
    }).verdict,
    'incomparable',
  )
  assert.equal(
    compare(baseline, { ...baseline, runs: [{ ...run, ok: false }] }).verdict,
    'invalid',
  )
  const corrupt = structuredClone(baseline)
  corrupt.runs[0].samples[1].time = 0
  assert.equal(compare(baseline, corrupt).verdict, 'invalid')
  const shifted = structuredClone(baseline)
  shifted.runs[0].samples
    .filter((s) => s.phase === 'hidden')
    .forEach((s) => {
      s.time -= 5000
    })
  assert.equal(compare(baseline, shifted).verdict, 'invalid')
  const badMarks = structuredClone(baseline)
  badMarks.runs[0].marks.forEach((m) => {
    m.time = -1
  })
  assert.equal(compare(baseline, badMarks).verdict, 'invalid')
  const clustered = structuredClone(baseline)
  clustered.runs[0].samples.forEach((s) => {
    s.time /= 1000
  })
  assert.equal(compare(baseline, clustered).verdict, 'invalid')
  for (const [section, key] of [
    ['contract', 'platform'],
    ['contract', 'samplingSchedule'],
    ['build', 'sourceSha256'],
  ]) {
    const missing = structuredClone(baseline)
    delete missing[section][key]
    assert.equal(compare(missing, missing).verdict, 'invalid')
  }
  assert.equal(
    compare(baseline, {
      ...baseline,
      contract: { ...baseline.contract, platform: 'other-macOS' },
    }).verdict,
    'incomparable',
  )
  for (const malformed of [
    null,
    {},
    { runs: [null] },
    { ...baseline, runs: [{ ...run, samples: null }] },
  ])
    assert.equal(compare(baseline, malformed).verdict, 'invalid')
  const noisy = structuredClone(baseline)
  noisy.runs = baseline.runs.map((r) => structuredClone(r))
  noisy.build.binarySha256 = 'different'
  noisy.runs.forEach((r, i) =>
    r.samples.forEach((s) => {
      s.cpu *= [0.1, 0.2, 10][i]
    }),
  )
  assert.equal(
    compare(baseline, noisy, 5).metrics['foreground/webview/cpuMean'].verdict,
    'inconclusive',
  )
})
test('home replays the traffic source and unsubscribes while hidden', () => {
  assert.deepEqual(workload('home', 'page'), {
    scenario: 'home',
    layer: 'page',
    profile: 'steady',
    layout: null,
    replayMs: 200,
    transport: 'loopback-js-adapter+invoke-mock (no native plugin IPC)',
    rows: 0,
  })
  assert.throws(() => workload('home', 'component'))
  assert.throws(() => workload('home', 'page', 'burst'))
  const shown = {
    scenario: 'home',
    layer: 'page',
    phase: 'foreground',
    received: 40,
    gaps: 0,
    subscriptions: 3,
    delivered: 70,
  }
  const hidden = { ...shown, phase: 'hidden', subscriptions: 0 }
  const restored = { ...shown, phase: 'restored' }
  assert.equal(validWorkload(shown), true)
  assert.equal(validWorkload(hidden), true)
  assert.equal(validWorkload(restored), true)
  assert.equal(validWorkload({ ...shown, subscriptions: 0 }), false)
  assert.equal(validWorkload({ ...shown, subscriptions: 4 }), false)
  assert.equal(validWorkload({ ...hidden, subscriptions: 3 }), false)
  assert.equal(validWorkload({ ...restored, subscriptions: 0 }), false)
  for (const change of [
    { gaps: 1 },
    { received: 0 },
    { layer: 'component' },
    { delivered: 1.5 },
  ]) {
    assert.equal(validWorkload({ ...shown, ...change }), false)
  }
  const mark = { scenario: 'home', layer: 'page', delivered: 10 }
  assert.equal(validDelivery(mark, { ...mark, delivered: 10 }, 'hidden'), true)
  assert.equal(validDelivery(mark, { ...mark, delivered: 11 }, 'hidden'), false)
  assert.equal(
    validDelivery(mark, { ...mark, delivered: 11 }, 'restored'),
    true,
  )
  assert.equal(validDelivery(mark, mark, 'restored'), false)
})
test('macOS collector agrees with process.cpuUsage on a busy owned process', {
  skip: process.platform !== 'darwin',
}, () => {
  mkdirSync('target/perf', { recursive: true })
  execFileSync('cc', [
    '-Wall',
    '-Wextra',
    '-Werror',
    new URL('./sample.c', import.meta.url).pathname,
    '-o',
    'target/perf/test-sample',
  ])
  const sample = () =>
    Number(
      execFileSync('target/perf/test-sample', [String(process.pid)], {
        encoding: 'utf8',
      }).split(' ')[2],
    )
  const first = sample(),
    cpu = process.cpuUsage(),
    start = performance.now()
  while (performance.now() - start < 500) Math.sqrt(Math.random())
  const used = process.cpuUsage(cpu),
    measured = sample() - first
  assert.ok(Math.abs(measured - (used.user + used.system) / 1e6) < 0.05)
})

test('adapter changes require an explicit equivalence review', () => {
  const changed = structuredClone(baseline)
  changed.build.adapterFiles['app.rs'] = 'changed-native'
  changed.build.adapterSha256 = hash(JSON.stringify(changed.build.adapterFiles))
  assert.equal(compare(baseline, changed).verdict, 'incomparable')
  assert.equal(
    compare(
      baseline,
      changed,
      null,
      'Reviewed app.rs: same scene and visibility policy',
    ).kind,
    'A/A',
  )
  changed.contract.seconds = 6
  assert.equal(
    compare(
      baseline,
      changed,
      null,
      'Reviewed app.rs: same scene and visibility policy',
    ).verdict,
    'incomparable',
  )
})

test('virtual display ownership, complete containment and environment comparison', () => {
  const physical = {
    id: 1,
    bounds: [0, 0, 2560, 1440],
    frame: [0, 0, 2560, 1440],
    visibleFrame: [0, 0, 2560, 1410],
    main: true,
    mirrored: false,
    online: true,
    logical: [2560, 1440],
    pixels: [5120, 2880],
    scale: 2,
    refreshHz: 60,
  }
  const screen = {
    id: 99,
    bounds: [2560, 0, 1280, 900],
    frame: [2560, 540, 1280, 900],
    visibleFrame: [2560, 540, 1280, 870],
    main: false,
    mirrored: false,
    online: true,
    scale: 2,
    refreshHz: 60,
    logical: [1280, 900],
    pixels: [2560, 1800],
  }
  const owner = {
    valid: true,
    nonoverlap: true,
    displayID: 99,
    pid: 10,
    start: '123',
    executable: '/owned/helper',
    executableSha256: 'a'.repeat(64),
    before: [physical],
    during: [physical, screen],
  }
  assert.equal(validDisplayOwner(owner), true)
  const missingTopology = structuredClone(owner)
  delete missingTopology.before[0].visibleFrame
  assert.equal(validDisplayOwner(missingTopology), false)
  assert.equal(validDisplayOwner({ ...owner, displayID: 1 }), false)
  assert.equal(
    validDisplayOwner({
      ...owner,
      during: [{ ...physical, main: false }, screen],
    }),
    false,
  )
  const virtual = structuredClone(baseline)
  virtual.contract.display = virtualDisplayContract
  virtual.displayOwner = owner
  virtual.displayCleanup = {
    helperExited: true,
    exitedBeforeRequest: false,
    topologyRestored: true,
    before: owner.before,
    after: owner.before,
  }
  for (const s of [
    ...virtual.runs.flatMap((r) => r.observations),
    ...virtual.runs.flatMap((r) => r.marks.slice(1)),
  ]) {
    s.displayMode = 'virtual'
    s.expectedDisplayID = 99
    s.expectedDisplayFrame = screen.frame
    s.virtualScreen = {
      ...screen,
      windowFrame: [2700, 611, 1000, 728],
      collectionBehavior: 1,
      contained: true,
    }
  }
  assert.equal(compare(virtual, virtual).kind, 'A/A')
  assert.equal(compare(baseline, virtual).verdict, 'incomparable')
  const otherID = structuredClone(virtual)
  otherID.displayOwner.displayID = 100
  otherID.displayOwner.during[1].id = 100
  for (const s of [
    ...otherID.runs.flatMap((r) => r.observations),
    ...otherID.runs.flatMap((r) => r.marks.slice(1)),
  ]) {
    s.expectedDisplayID = 100
    s.virtualScreen.id = 100
  }
  assert.equal(compare(virtual, otherID).kind, 'A/A')
  assert.equal(compare([virtual, otherID], [virtual, otherID]).kind, 'A/A')
  const directory = mkdtempSync('/tmp/cvr-display-group-')
  try {
    for (const [name, report] of [
      ['first', virtual],
      ['second', otherID],
    ]) {
      mkdirSync(join(directory, name))
      writeFileSync(
        join(directory, name, 'summary.json'),
        JSON.stringify(report),
      )
    }
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [
          new URL('./compare.mjs', import.meta.url).pathname,
          directory,
          directory,
        ],
        { encoding: 'utf8' },
      ),
    )
    assert.equal(result.kind, 'A/A')
    otherID.runs[0].observations[0].virtualScreen.id = 999
    assert.equal(
      compare([virtual, otherID], [virtual, otherID]).verdict,
      'invalid',
    )
  } finally {
    rmSync(directory, { recursive: true })
  }
  const observation = virtual.runs[0].observations[0]
  for (const change of [
    null,
    { ...observation.virtualScreen, id: 1 },
    { ...observation.virtualScreen, windowFrame: [2700, 611, 2000, 728] },
    { ...observation.virtualScreen, scale: 1 },
    { ...observation.virtualScreen, refreshHz: 59 },
    { ...observation.virtualScreen, collectionBehavior: 3 },
    { ...observation.virtualScreen, collectionBehavior: 0 },
  ]) {
    assert.equal(
      validDisplayObservation({ ...observation, virtualScreen: change }),
      false,
    )
  }
  const missing = structuredClone(virtual)
  delete missing.displayOwner
  assert.equal(compare(missing, missing).verdict, 'invalid')
  const failed = structuredClone(virtual)
  failed.displayCleanup.topologyRestored = false
  assert.equal(compare(failed, failed).verdict, 'invalid')
  const earlyExit = structuredClone(virtual)
  earlyExit.displayCleanup.exitedBeforeRequest = true
  assert.equal(compare(earlyExit, earlyExit).verdict, 'invalid')
})

test('the owned virtual display is the default and never falls back to the physical display', {
  skip: process.platform !== 'darwin',
}, async () => {
  assert.equal(defaultDisplay, 'virtual')
  const optIn = /--display physical/
  // The helper cannot be compiled: nothing is owned or launched.
  const directory = realpathSync(mkdtempSync('/tmp/cvr-display-fallback-'))
  try {
    await assert.rejects(
      startOwnedDisplay(join(directory, 'absent'), join(directory, 'sample')),
      (error) => {
        assert.match(error.message, optIn)
        assert.match(error.message, /clang/)
        return true
      },
    )
    // The helper exits before creation: its topology is restored and the
    // cause stays named.
    await assert.rejects(
      startOwnedDisplay(directory, join(directory, 'absent')),
      (error) => {
        assert.match(error.message, optIn)
        assert.match(error.message, /absent/)
        return true
      },
    )
    const cleanup = JSON.parse(
      readFileSync(join(directory, 'display-cleanup.json'), 'utf8'),
    )
    assert.equal(cleanup.helperExited, true)
    assert.equal(cleanup.exitedBeforeRequest, false)
    assert.equal(cleanup.topologyRestored, true)
    assert.equal(existsSync(join(directory, 'display-owner.json')), false)
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('command isolation rejects drift, unavailable snapshots and differing baselines', () => {
  const changed = structuredClone(baseline)
  changed.isolation.after.dns.value = 'd'.repeat(64)
  changed.isolation.result = isolationResult(
    changed.isolation.before,
    changed.isolation.after,
  )
  assert.equal(changed.isolation.result.status, 'changed')
  assert.equal(compare(changed, changed).verdict, 'invalid')
  const unknown = structuredClone(baseline)
  unknown.isolation.after.processes = { error: 'EACCES' }
  unknown.isolation.result = isolationResult(
    unknown.isolation.before,
    unknown.isolation.after,
  )
  assert.equal(unknown.isolation.result.status, 'unavailable')
  assert.equal(compare(unknown, unknown).verdict, 'invalid')
  const other = structuredClone(baseline)
  other.isolation.before.proxy.value = other.isolation.after.proxy.value =
    'd'.repeat(64)
  other.isolation.result = isolationResult(
    other.isolation.before,
    other.isolation.after,
  )
  other.contract.isolation.baselineSha256 = isolationBaseline(
    other.isolation.before,
  )
  assert.equal(compare(baseline, other).verdict, 'incomparable')
  const malformed = structuredClone(baseline)
  malformed.isolation.before.configuration.value = null
  assert.equal(compare(malformed, malformed).verdict, 'invalid')
})

test('isolation captures configuration metadata without copying contents', () => {
  const directory = mkdtempSync('/tmp/cvr-isolation-')
  try {
    const secret = 'https://fixture.invalid/private-token'
    writeFileSync(join(directory, 'config.yaml'), secret)
    const policy = {
      configRoots: [relative(homedir(), directory)],
      configDirectories: ['profiles'],
      configExtensions: ['.yaml'],
      processNames: {},
    }
    const before = captureIsolation(policy)
    assert.notEqual(isolationBaseline(before), null)
    assert.equal(JSON.stringify(before).includes(secret), false)
    assert.equal(before.configuration.value.files[0].sha256, hash(secret))
    const same = captureIsolation(policy)
    assert.equal(isolationResult(before, same).status, 'unchanged')
    writeFileSync(join(directory, 'config.yaml'), 'changed')
    const after = captureIsolation(policy)
    assert.equal(isolationResult(before, after).status, 'changed')
    assert.ok(isolationResult(before, after).changed.includes('configuration'))
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('unborn Git HEAD is explicit and real Git errors propagate', () => {
  const directory = mkdtempSync('/tmp/cvr-unborn-')
  try {
    assert.throws(() => gitHead(directory))
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', directory])
    assert.equal(gitHead(directory), null)
    writeFileSync(join(directory, '.git', 'HEAD'), 'not a valid HEAD')
    assert.throws(() => gitHead(directory))
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('host eligibility separates observed builds, whole-host load and excluded samples', () => {
  assert.equal(validEligibility(baseline), true)
  const quiet = baseline.eligibility.observations[12]
  assert.deepEqual(
    hostReasons(quiet, baseline.eligibility.observations[11]),
    [],
  )
  assert.deepEqual(
    hostReasons({
      ...quiet,
      buildProcesses: [{ pid: 99, executable: '/toolchain/cargo' }],
    }),
    ['build-process-presence'],
  )
  assert.deepEqual(hostReasons({ ...quiet, cpuBusyPercent: 30 }), [
    'whole-host-cpu-capacity',
  ])
  assert.deepEqual(hostReasons({ ...quiet, load1: 0.6 }), [
    'whole-host-load-capacity',
  ])
  assert.deepEqual(hostReasons({ ...quiet, memoryPressure: 2 }), [
    'whole-host-memory-pressure',
  ])
  for (const edit of [
    (x) => {
      x.eligibility.observations[12].buildProcesses.push({
        pid: 99,
        executable: '/cargo',
      })
    },
    (x) => {
      x.eligibility.observations[12].cpuBusyPercent = 5
    },
    (x) => {
      x.eligibility.observations[5].stage = 'cleanup'
      x.eligibility.observations[5].buildProcesses.push({
        pid: 99,
        executable: '/cargo',
      })
    },
    (x) => {
      x.eligibility.observations[20].stage = 'cleanup'
      x.eligibility.observations[20].buildProcesses.push({
        pid: 99,
        executable: '/cargo',
      })
    },
    (x) => {
      x.eligibility.observations.splice(12, 2)
    },
    (x) => {
      x.eligibility.windows[0].quietStarted = 2000
    },
    (x) => {
      x.runs[0].hostEnded += 2000
    },
  ]) {
    const changed = structuredClone(baseline)
    edit(changed)
    assert.equal(validEligibility(changed), false)
    assert.equal(compare(baseline, changed).verdict, 'invalid')
  }
  const excluded = structuredClone(baseline)
  excluded.eligibility.status = 'excluded'
  excluded.eligibility.reasons = ['build-process-presence']
  assert.equal(compare(baseline, excluded).verdict, 'ineligible')
  assert.equal(compare([baseline, excluded], baseline).verdict, 'ineligible')
  assert.equal(
    compare(baseline, { ...baseline, eligibility: null }).verdict,
    'invalid',
  )
})

test('a contaminated observation excludes the samples whose one-second interval it overlaps', () => {
  const hostRow = (time, extra = {}) => ({
    time,
    stage: 'measurement',
    logicalCpus: 1,
    cpuBusyPercent: 10,
    load1: 0.1,
    memoryPressure: 1,
    buildProcesses: [],
    ...extra,
  })
  const samples = Array.from({ length: 7 }, (_, i) => ({ time: i * 1000 }))
  const rows = [500, 1500, 2500, 3500, 4500, 5500, 6500].map((time) =>
    hostRow(time),
  )
  const build = { buildProcesses: [{ pid: 99, executable: '/cargo' }] }
  const excluded = (observations) => [
    ...contaminatedSamples(samples, observations),
  ]
  assert.deepEqual(excluded(rows), [])
  // Polls sit between sample slots: the sample taken during the contaminated
  // second and the next one share its CPU interval.
  assert.deepEqual(
    excluded(
      rows.map((row) => (row.time === 2500 ? { ...row, ...build } : row)),
    ),
    [samples[2], samples[3]],
  )
  assert.deepEqual(
    excluded(
      rows.map((row) =>
        row.time === 2500 ? { ...row, cpuBusyPercent: 40 } : row,
      ),
    ),
    [samples[2], samples[3]],
  )
  assert.deepEqual(
    excluded(
      rows.map((row) => (row.time === 2500 ? { ...row, load1: 1 } : row)),
    ),
    [samples[2], samples[3]],
  )
  // A late observation leaves its whole span unobserved.
  assert.deepEqual(excluded(rows.filter((row) => row.time !== 3500)), [
    samples[3],
    samples[4],
    samples[5],
  ])
  assert.deepEqual(
    excluded(
      rows.map((row) =>
        row.time === 2500 ? { ...row, ...build, stage: 'quiet' } : row,
      ),
    ),
    [],
  )
})

test('excluded samples leave every statistic while the phase floors still bind', () => {
  const series = (count) =>
    phases.flatMap((phase, p) =>
      roles.flatMap((role) =>
        Array.from({ length: count }, (_, i) => ({
          phase,
          role,
          pid: role === 'main' ? 1 : 2,
          start: '1',
          time: (p * count + i) * 1000,
          cpu: (p * count + i) / 10,
          rss: 100 + p * count + i,
          footprint: 80 + p * count + i,
        })),
      ),
    )
  const skipIn = (rows, phase, indexes, count) =>
    new Set(
      rows.filter(
        (s) => s.phase === phase && indexes.includes((s.time / 1000) % count),
      ),
    )
  const long = series(20)
  const clean = summarize(long, 20)
  const stats = summarize(long, 20, (s) =>
    skipIn(long, 'hidden', [5, 6], 20).has(s),
  )
  assert.equal(clean['hidden/webview'].excluded, 0)
  assert.equal(clean['hidden/webview'].rssSlopeBytesPerSecond, null)
  assert.deepEqual(stats['foreground/webview'], clean['foreground/webview'])
  const hidden = stats['hidden/webview']
  assert.equal(hidden.excluded, 2)
  assert.equal(hidden.count, 18)
  assert.equal(hidden.coverage, 0.9)
  assert.equal(hidden.cpuCount, 16)
  assert.ok(Math.abs(hidden.cpuSeconds - 1.6) < 1e-9)
  assert.ok(Math.abs(hidden.cpuMean - 10) < 1e-9)
  assert.equal(hidden.rssDelta, 19)
  assert.equal(hidden.longestCleanSeconds, 12)
  assert.equal(validStats(stats, 20), true)
  assert.equal(
    validStats(
      summarize(long, 20, (s) =>
        skipIn(long, 'hidden', [4, 5, 6, 7, 8], 20).has(s),
      ),
      20,
    ),
    false,
  )
  for (const [key, value] of Object.entries({
    cpuP50: 10,
    cpuP95: 10,
    cpuPeak: 10,
    footprintP50: 110.5,
    footprintP95: 118.15,
    footprintPeak: 119,
    rssP50: 130.5,
    rssP95: 138.15,
    rssPeak: 139,
    footprintDelta: 19,
  }))
    assert.ok(Math.abs(hidden[key] - value) < 1e-9, `${key} ${hidden[key]}`)
  // Excluded samples cannot move a statistic: their values are never read.
  const excluded = (s) =>
    s.phase === 'hidden' && [5, 6].includes((s.time / 1000) % 20)
  const mutated = long.map((s, i) =>
    excluded(s) ? { ...s, rss: 1e9, footprint: 1e9, cpu: long[i - 1].cpu } : s,
  )
  assert.deepEqual(summarize(mutated, 20, excluded), stats)
  // Coverage alone is not enough: losing both ends of a phase also breaks
  // the interval floor.
  const edges = summarize(
    series(10),
    10,
    (s) => s.phase === 'restored' && [8, 9].includes((s.time / 1000) % 10),
  )
  assert.equal(edges['restored/webview'].coverage, 0.8)
  assert.ok(
    Math.abs(edges['restored/webview'].intervalCoverage - 7 / 9) < 1e-12,
  )
  assert.equal(validStats(edges, 10), false)
  const interior = summarize(
    series(10),
    10,
    (s) => s.phase === 'restored' && [4, 5].includes((s.time / 1000) % 10),
  )
  assert.equal(interior['restored/webview'].intervalCoverage, 1)
  assert.equal(validStats(interior, 10), true)
  // A phase long enough for a slope must keep a continuous clean run.
  const slow = series(70)
  const slope = (indexes) =>
    summarize(slow, 70, (s) => skipIn(slow, 'restored', indexes, 70).has(s))[
      'restored/main'
    ]
  assert.equal(slope([]).rssSlopeBytesPerSecond, 1)
  assert.equal(slope([2, 3]).rssSlopeBytesPerSecond, 1)
  assert.equal(slope([30, 31]).rssSlopeBytesPerSecond, null)
  assert.equal(
    validStats(
      summarize(slow, 70, (s) => skipIn(slow, 'restored', [30, 31], 70).has(s)),
      70,
    ),
    false,
  )
})

test('host exclusions are retried in order, retained, and never selected by benefit', () => {
  const retried = fixture({
    seconds: 10,
    specs: [
      { void: 'quiet' },
      { void: 'presample' },
      { void: 'coverage', contaminated: [2, 6] },
      { contaminated: [12] },
    ],
  })
  assert.equal(validEligibility(retried), true)
  assert.equal(compare(retried, retried).kind, 'A/A')
  const lines = attemptLines(retried)
  assert.deepEqual(
    lines.map((line) => line.split('; ').slice(0, 2)),
    [
      ['#1 run 1 voided', 'not launched'],
      ['#2 run 1 voided', '+3s in startup'],
      ['#3 run 1 voided', '+34s in restored'],
      ['#4 run 1 accepted', '+34s in restored'],
    ],
  )
  assert.match(lines[0], /quiet-window-timeout$/)
  assert.match(lines[1], /build-process-presence; \(cargo\)$/)
  assert.match(
    lines[2],
    /host-measurement-coverage-incomplete, build-process-presence; \(cargo\); excluded samples 8$/,
  )
  assert.match(lines[3], /-; \(cargo\); excluded samples 4$/)
  const accepted = retried.runs[0]
  const skip = contaminatedSamples(
    accepted.samples,
    retried.eligibility.observations,
  )
  const stats = summarize(accepted.samples, 10, (s) => skip.has(s))
  assert.equal(stats['hidden/webview'].excluded, 2)
  assert.equal(stats['hidden/webview'].coverage, 0.8)
  assert.equal(validStats(stats, 10), true)
  assert.equal(
    Object.values(stats).reduce((sum, s) => sum + s.excluded, 0),
    4,
  )
  const verdict = (edit) => {
    const changed = structuredClone(retried)
    edit(changed)
    return compare(changed, changed).verdict
  }
  const rowOf = (x, attempt, k) =>
    x.eligibility.observations.find(
      (row) =>
        row.time === x.eligibility.windows[attempt].started + (12 + k) * 1000,
    )
  // An attempt that would have passed its floors cannot be set aside.
  assert.equal(
    verdict((x) => {
      x.attempts[2].host.contaminations = []
      for (const k of [2, 6]) rowOf(x, 2, k).buildProcesses = []
    }),
    'invalid',
  )
  // Recorded contamination and raw observations must agree.
  assert.equal(
    verdict((x) => x.runs[0].host.contaminations.pop()),
    'invalid',
  )
  assert.equal(
    verdict((x) =>
      rowOf(x, 3, 4).buildProcesses.push({ pid: 7, executable: '/rustc' }),
    ),
    'invalid',
  )
  // Only a host exclusion is retried, and no attempt follows an accepted one.
  assert.equal(
    verdict((x) => {
      x.attempts[1].host.status = 'eligible'
      x.attempts[1].host.reasons = []
    }),
    'invalid',
  )
  const extra = fixture({ seconds: 10, specs: [{}, { void: 'quiet' }] })
  assert.equal(compare(extra, extra).verdict, 'invalid')
  assert.equal(
    validEligibility(
      fixture({
        seconds: 10,
        specs: [{ void: 'quiet' }, { void: 'quiet' }, {}],
        attemptLimit: 2,
      }),
    ),
    false,
  )
  assert.equal(validEligibility({ ...baseline, requestedRuns: 2 }), false)
  assert.equal(
    validEligibility({ ...baseline, attemptLimit: undefined }),
    false,
  )
  // Contamination that excludes nothing before the first sample voids an
  // attempt; a window reaching the first sample excludes it instead.
  const beforeFirst = (time, user, idle) => {
    const cut = fixture({ seconds: 10 })
    cut.eligibility.observations.splice(12, 0, {
      time,
      epochMs: time,
      stage: 'measurement',
      logicalCpus: 1,
      cpuCounters: [{ user, nice: 0, sys: 0, idle, irq: 0 }],
      cpuBusyPercent: 10,
      load1: 0.1,
      memoryPressure: 1,
      buildProcesses: [{ pid: 99, executable: '/cargo' }],
    })
    cut.runs[0].host.contaminations.unshift({
      time,
      epochMs: time,
      reasons: ['build-process-presence'],
    })
    return cut
  }
  const touching = beforeFirst(11500, 115, 1035),
    reaching = beforeFirst(11600, 116, 1044)
  assert.equal(compare(touching, touching).verdict, 'invalid')
  assert.equal(compare(reaching, reaching).kind, 'A/A')
  assert.equal(
    validEligibility({
      ...reaching,
      runs: [{ ...reaching.runs[0], samples: [] }],
    }),
    false,
  )
  assert.match(
    compare(baseline, { ...baseline, schema: 'webview-replay-v11' }).reason,
    /webview-replay-v11 is not webview-replay-v12/,
  )
})

const rowIn = (x, attempt, k) =>
  x.eligibility.observations.find(
    (row) =>
      row.time === x.eligibility.windows[attempt].started + (12 + k) * 1000,
  )

test('the floors are decided on every observation up to hostEnded', () => {
  const inFlight = (x) =>
    x.eligibility.observations.filter((row) => row.time % 1000 !== 800)
  const accepted = fixture({
    seconds: 10,
    specs: [{ contaminated: [12, 22], late: true }],
  })
  const run = accepted.runs[0]
  const landed = accepted.eligibility.observations
  // Both phases sit exactly at the floor while the last observation is in flight.
  assert.equal(admission(run, inFlight(accepted), 10).failure, null)
  assert.deepEqual(
    ['hidden', 'restored'].map(
      (phase) =>
        admission(run, inFlight(accepted), 10).stats[`${phase}/webview`]
          .coverage,
    ),
    [0.8, 0.8],
  )
  const final = admission(run, landed, 10)
  assert.equal(final.failure, 'host-measurement-coverage-incomplete')
  assert.equal(final.accepted, false)
  assert.equal(final.stats['restored/webview'].coverage, 0.7)
  // A report that still accepted it is invalid; voided, the next attempt counts.
  assert.equal(compare(accepted, accepted).verdict, 'invalid')
  const voided = fixture({
    seconds: 10,
    specs: [{ void: 'coverage', contaminated: [12, 22], late: true }, {}],
  })
  assert.equal(voided.attempts[0].host.status, 'excluded')
  assert.equal(compare(voided, voided).kind, 'A/A')
  assert.deepEqual(
    voided.runs.map((r) => r.attempt),
    [2],
  )
})

test('a void with complete marks is judged alike by harness and comparator', () => {
  // (A) The observer fell silent: void by policy although the floors pass.
  for (const [gap, outcome] of [
    [30, 'stale'],
    ['last', 'fault'],
  ]) {
    const stale = fixture({ seconds: 20, specs: [{ void: 'stale', gap }, {}] })
    assert.equal(stale.attempts[0].marks.length, 7)
    assert.equal(attemptHostOutcome(stale, 0), outcome)
    assert.equal(validEligibility(stale), true)
    assert.equal(compare(stale, stale).kind, 'A/A')
    // Under another label the same evidence is rejected.
    const mislabelled = structuredClone(stale)
    mislabelled.attempts[0].host.reasons = [
      'host-measurement-coverage-incomplete',
    ]
    assert.equal(compare(mislabelled, mislabelled).verdict, 'invalid')
  }
  // (B) A void names the structural check that failed.
  const fault = fixture({ seconds: 10, specs: [{}, {}] })
  rowIn(fault, 0, 4).buildProcesses.push({ pid: 7, executable: '/rustc' })
  assert.equal(attemptHostFault(fault, 0), 'host-contamination-unrecorded')
  assert.equal(attemptHostOutcome(fault, 0), null)
  assert.equal(compare(fault, fault).verdict, 'invalid')
  const voidWith = (reason) => {
    const x = structuredClone(fault)
    // A voided attempt carries its whole run.
    const [first] = x.runs
    Object.assign(x.attempts[0], first, {
      accepted: false,
      ok: false,
      error: `Performance sample excluded: ${reason}`,
    })
    x.attempts[0].host = {
      ...first.host,
      status: 'excluded',
      reasons: [reason],
    }
    x.runs.shift()
    x.attempts[1].slot = x.runs[0].slot = 0
    x.requestedRuns = 1
    return x
  }
  const named = voidWith('host-contamination-unrecorded')
  assert.equal(attemptHostOutcome(named, 0), 'fault')
  assert.equal(validEligibility(named), true)
  assert.equal(compare(named, named).kind, 'A/A')
  for (const other of [
    'host-measurement-coverage-incomplete',
    'host-observation-stale',
  ]) {
    const wrongly = voidWith(other)
    assert.equal(attemptHostOutcome(wrongly, 0), null)
    assert.equal(compare(wrongly, wrongly).verdict, 'invalid')
  }
})

test('the runner can exclude an attempt after settling its host observations', async () => {
  const directory = mkdtempSync('/tmp/cvr-host-exclude-')
  const host = monitorHost(directory)
  const attempts = []
  try {
    await assert.rejects(host.quiet(AbortSignal.abort()), {
      name: 'AbortError',
    })
    const attempt = { host: host.settle() }
    attempts.push(attempt)
    const reason = 'host-measurement-coverage-incomplete'
    assert.equal(
      host.exclude([reason]).message,
      `Performance sample excluded: ${reason}`,
    )
    assert.equal(attempt.host.status, 'excluded')
    assert.deepEqual(attempt.host.reasons, [reason])
  } finally {
    await host.stop({ attempts, runs: [], requestedRuns: 1 })
    rmSync(directory, { recursive: true })
  }
})

test('progress reporting can never fail a measurement', async () => {
  const directory = mkdtempSync('/tmp/cvr-host-notify-')
  try {
    const host = monitorHost(directory, () => {
      throw new Error('x')
    })
    const abort = new AbortController()
    // The first poll has no CPU delta and is reported as "not quiet".
    const timer = setTimeout(() => abort.abort(), 500)
    // Without the guard the notification error escapes `quiet`.
    await assert.rejects(host.quiet(abort.signal), { name: 'AbortError' })
    clearTimeout(timer)
    const evidence = await host.stop({
      attempts: [],
      runs: [],
      requestedRuns: 1,
    })
    assert.equal(evidence.error, undefined)
    assert.ok(evidence.observations.length >= 1)
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('every attempt is counted exactly once in the summary', () => {
  const retried = fixture({
    seconds: 10,
    specs: [{ void: 'quiet' }, { void: 'presample' }, {}],
  })
  assert.deepEqual(attemptCounts(retried), {
    accepted: 1,
    voided: 2,
    failed: 0,
  })
  // A failure before launch (for example a locked console) is a failed attempt.
  const locked = fixture({ seconds: 10, specs: [{}] })
  Object.assign(locked.attempts[0], {
    launched: false,
    accepted: false,
    host: { status: 'eligible', reasons: [], contaminations: [] },
    error: 'Environment unavailable: an unlocked graphical session is required',
  })
  locked.runs = []
  assert.deepEqual(attemptCounts(locked), {
    accepted: 0,
    voided: 0,
    failed: 1,
  })
  assert.match(
    attemptLines(locked)[0],
    /#1 run 1 failed; not launched; -; Environment unavailable/,
  )
  assert.equal(
    attemptSummary(locked),
    'Attempts (at most 1 per run, 1 run(s) requested): 1 = accepted 0 + voided by host policy 0 + failed 1',
  )
  assert.ok(markdown(locked).includes(`${attemptSummary(locked)}.`))
})

test('host process detector reads untruncated final executable paths and joins Node arguments by PID', () => {
  const cargo = '/private/tmp/cvr-harness-p0-load-ChPCek/cargo'
  const node = '/Applications/Tool Box/node'
  assert.deepEqual(
    buildProcesses(
      ` 8673 ${cargo}\n 44 ${node}\n 45 /usr/bin/node\n`,
      ` 8673 ${cargo} 60\n 44 ${node} /project/node_modules/vite/bin/vite.js build\n 45 node application.mjs\n`,
    ),
    [
      { pid: 8673, executable: cargo },
      { pid: 44, executable: node },
    ],
  )
  assert.equal(
    compare(baseline, { ...baseline, schema: 'webview-replay-v8' }).verdict,
    'invalid',
  )
})

test('build identity separates exact generated outputs from ignored source and selects Cargo root OUT_DIR', () => {
  const root = realpathSync(mkdtempSync('/tmp/cvr-harness-generated-'))
  try {
    const schemaRoot = join(root, 'gen/schemas')
    mkdirSync(schemaRoot, { recursive: true })
    const generated = [
      'acl-manifests.json',
      'capabilities.json',
      'macOS-schema.json',
      'desktop-schema.json',
    ].map((name) => join(schemaRoot, name))
    for (const path of generated) writeFileSync(path, 'old generated output')
    writeFileSync(join(root, '.gitignore'), 'gen/\n')
    writeFileSync(
      join(root, 'Cargo.toml'),
      '[package]\nname="candidate"\nversion="0.1.0"\n',
    )
    const ignoredSource = join(schemaRoot, 'consumed.bin')
    writeFileSync(ignoredSource, 'real input')
    const pkg = {
      id: 'candidate-id',
      name: 'candidate',
      version: '0.1.0',
      manifest_path: join(root, 'Cargo.toml'),
      source: null,
    }
    const graph = {
      local: [pkg],
      metadata: {
        packages: [pkg],
        target_directory: join(root, 'target'),
        build_directory: join(root, 'target'),
      },
    }
    const capture = () =>
      captureBuildInputs(
        root,
        graph,
        join(root, 'target/perf/fixture'),
        generated,
      )
    const before = capture(),
      outputBefore = captureGeneratedOutputs(generated)
    writeFileSync(generated[0], 'new generated output')
    assert.equal(capture().sha256, before.sha256)
    assert.notEqual(
      captureGeneratedOutputs(generated)[0].sha256,
      outputBefore[0].sha256,
    )
    assert.equal(
      before.inputs[0].entries['gen/schemas/consumed.bin'],
      hash('real input'),
    )
    assert.equal(
      before.inputs[0].entries['gen/schemas/acl-manifests.json'],
      undefined,
    )
    writeFileSync(ignoredSource, 'changed real input')
    assert.notEqual(capture().sha256, before.sha256)
    assert.throws(
      () =>
        captureBuildInputs(
          root,
          { ...graph, metadata: { ...graph.metadata, target_directory: root } },
          join(root, 'target/perf/fixture'),
          generated,
        ),
      /overlaps a local source/,
    )
    rmSync(generated[0])
    symlinkSync(join(root, 'missing-shared-file'), generated[0])
    assert.throws(
      () => captureGeneratedOutputs(generated),
      /Symlinked generated output/,
    )
    rmSync(generated[0])
    rmSync(join(root, 'gen'), { recursive: true })
    mkdirSync(join(root, 'shared-schemas'))
    symlinkSync(join(root, 'shared-schemas'), join(root, 'gen'))
    assert.throws(
      () => captureGeneratedOutputs(generated),
      /Symlinked generated output/,
    )
    const execution = {
      buildScriptOutputs: [
        { packageId: 'dependency-id', outDir: '/dependency' },
        { packageId: pkg.id, outDir: '/owned/root-output' },
      ],
    }
    assert.equal(rootBuildOutput(execution, pkg.id), '/owned/root-output')
    assert.throws(
      () => rootBuildOutput(execution, 'missing'),
      /Expected one root/,
    )
    assert.throws(
      () =>
        rootBuildOutput(
          {
            buildScriptOutputs: [
              ...execution.buildScriptOutputs,
              execution.buildScriptOutputs[1],
            ],
          },
          pkg.id,
        ),
      /Expected one root/,
    )
  } finally {
    rmSync(root, { recursive: true })
  }
})
