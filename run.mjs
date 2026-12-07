import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  realpathSync,
  renameSync,
} from 'node:fs'
import { createServer, createConnection } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import {
  hash,
  projectRoot,
  toolRoot,
  harnessHash,
  automation,
  webdriverAutomation,
} from './project.mjs'

import {
  startOwnedDisplay,
  virtualDisplayContract,
  defaultDisplay,
  displayModes,
} from './display.mjs'
import { createArtifacts } from './artifacts.mjs'
import {
  captureIsolation,
  isolationBaseline,
  isolationMethod,
  isolationResult,
} from './isolation.mjs'
import {
  admission,
  attemptLines,
  attemptSummary,
  cleanStats,
  coverageFailure,
  delta,
  markdown,
  phases,
  roles,
  validWorkload,
  replayValues,
  SCHEMA,
  validObservation,
  validVisibility,
  validDelivery,
} from './report.mjs'
import {
  acquireMeasurement,
  attemptHostFault,
  attemptHostOutcome,
  contaminationDetail,
  contaminatedSamples,
  hostPolicy,
  monitorHost,
} from './host.mjs'
import { fixture, workload } from './workload.mjs'

const { values } = parseArgs({
  args: process.argv.slice(2).filter((v) => v !== '--'),
  options: {
    project: { type: 'string' },
    display: { type: 'string', default: defaultDisplay },
    'capture-smoke': { type: 'boolean', default: false },
    output: { type: 'string', default: `target/perf/runs/${Date.now()}` },
    binary: { type: 'string', default: 'target/perf/build/clash-verge' },
    repeat: { type: 'string', default: '3' },
    attempts: { type: 'string', default: '1' },
    seconds: { type: 'string', default: '20' },
    warmup: { type: 'string', default: '10' },
    'fail-phase': { type: 'string' },
    scenario: { type: 'string', default: 'traffic' },
    layer: { type: 'string', default: 'component' },
    profile: { type: 'string', default: 'steady' },
    allocator: { type: 'string', default: 'default' },
  },
})
const project = projectRoot(values.project)
const driver = automation()
const { createTauriCapabilities } = await driver.load('@wdio/tauri-service')
const { remote } = await driver.load('webdriverio')
const { default: WebSocket } = await driver.load('ws')
const { WebSocketServer } = WebSocket
const seconds = Number(values.seconds),
  warmup = Number(values.warmup),
  repeat = Number(values.repeat),
  attempts = Number(values.attempts)
const workloadContract = workload(values.scenario, values.layer, values.profile)
const { replayMs } = workloadContract
if (!displayModes.includes(values.display))
  throw new Error('Unknown display mode')
if (!['default', 'diagnostic-malloc'].includes(values.allocator))
  throw new Error('Unknown allocator')
if (
  Object.keys(process.env).some((key) =>
    /^(DYLD_|__XPC_DYLD_|Malloc|__XPC_Malloc)/.test(key),
  )
)
  throw new Error(
    'Ambient engine/allocator overrides are not supported; use --allocator',
  )
if (process.platform !== 'darwin') throw new Error('macOS only')
function readConsole() {
  const consoleState = JSON.parse(
    execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
      input: execFileSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']),
      encoding: 'utf8',
    }),
  )
  const locked = consoleState.IOConsoleLocked
  if (typeof locked !== 'boolean')
    throw new Error('Environment unavailable: unknown console lock state')
  return locked
}
function checkConsole() {
  const locked = readConsole()
  if (locked)
    throw new Error(
      'Environment unavailable: an unlocked graphical session is required; window focus is not required',
    )
  return locked
}
const consoleLocked = checkConsole()
if (
  ![seconds, warmup, repeat, attempts].every(Number.isFinite) ||
  seconds < 5 ||
  warmup < 2 ||
  repeat < 1 ||
  !Number.isInteger(repeat) ||
  !Number.isInteger(attempts) ||
  attempts < 1
)
  throw new Error(
    'Require seconds >= 5, warmup >= 2, integer repeat >= 1, integer attempts >= 1',
  )
const phaseTargets = phases.map(
  (_, i) =>
    Math.ceil(((warmup + 5) * 1000) / replayMs) +
    i * Math.ceil(((seconds + 2) * 1000) / replayMs),
)
if ((phaseTargets[2] * replayMs) / 1000 + seconds + 5 >= 600)
  throw new Error(
    'Total replay including transition allowance must be < 10 minutes',
  )
const binary = realpathSync(resolve(project, values.binary)),
  output = resolve(project, values.output)
const webcontentBinary = realpathSync(
  '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent',
)
const build = JSON.parse(readFileSync(`${binary}.json`))
const automationIdentity = webdriverAutomation(build)
if (hash(readFileSync(binary)) !== build.binarySha256)
  throw new Error('Binary does not match build manifest')
if (
  build.identityVersion !== 2 ||
  !automationIdentity ||
  build.buildInputs?.before?.sha256 !== build.buildInputs?.after?.sha256 ||
  !build.buildInputs?.before?.packages?.length
)
  throw new Error(
    'Build lacks resolved, stable native-input identity; rebuild with this harness',
  )
if (build.project !== project)
  throw new Error('Build belongs to a different project checkout')
createArtifacts(project, output, 'run')
const command = (name, args) =>
  execFileSync(name, args, { encoding: 'utf8' }).trim()
const report = {
  schema: SCHEMA,
  build,
  contract: {
    automationPackages: driver.identity,
    display:
      values.display === 'virtual'
        ? virtualDisplayContract
        : { mode: 'physical' },
    ...workloadContract,
    allocator: values.allocator,
    consoleLocked,
    method: 'mach-rusage-v0-seconds/rss-and-footprint-bytes-v2',
    mode: build.mode,
    buildSettingsSha256: build.buildSettingsSha256,
    buildEnvironment: build.buildEnvironment,
    toolchain: build.toolchain,
    platform: command('sw_vers', []),
    machine: command('sysctl', ['-n', 'hw.model']),
    arch: process.arch,
    host: hash(command('scutil', ['--get', 'LocalHostName'])),
    hardware: command('sysctl', ['hw.ncpu', 'hw.memsize']),
    power: command('pmset', ['-g', 'custom']),
    powerSource: command('pmset', ['-g', 'batt']).split('\n')[0],
    webkit: command('defaults', [
      'read',
      '/System/Library/Frameworks/WebKit.framework/Resources/Info',
      'CFBundleVersion',
    ]),
    seconds,
    warmup,
    phaseTargets,
    transitionSeconds: 2,
    readinessAllowanceSeconds: 5,
    intervalMs: 1000,
    samplingSchedule: 'absolute-one-second-slots-v1',
    window: [1000, 700],
    windowPolicy: 'nonactivating-top-click-through-v1',
    rangeMinutes: 10,
    replay:
      values.scenario === 'traffic'
        ? 'deterministic-v1, 5Hz, no prefill, append boundary, default bezier, blur pause false'
        : values.scenario === 'home'
          ? 'deterministic-v1, 5Hz, no prefill, JS socket adapter, default bezier, blur pause false'
          : 'deterministic-v2, no prefill, fixture source, bounded history, connection turnover every 10 snapshots',
    automation: automationIdentity,
  },
  requestedRuns: repeat,
  attemptLimit: attempts,
  attempts: [],
  runs: [],
}
report.units = {
  time: 'monotonic milliseconds',
  cpu: 'cumulative CPU seconds',
  percent: 'one CPU core = 100%',
  rss: 'resident size bytes',
  footprint: 'physical footprint bytes',
  start: 'Mach process start ticks',
}
report.monotonicOriginEpochMs = performance.timeOrigin
report.harnessSha256 = harnessHash()
let interrupted = false
const abort = new AbortController()
const pause = (ms) => sleep(ms, undefined, { signal: abort.signal })
const waitUntilDeadline = async (deadline) => {
  while (performance.now() < deadline)
    await pause(Math.max(1, Math.ceil(deadline - performance.now())))
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    interrupted = true
    process.exitCode = 1
    abort.abort()
  })
const assert = (value, reason) => {
  if (!value) throw new Error(reason)
}
// A window that left the visible active Space does not recover by itself;
// name that cause instead of a generic freshness failure.
const spaceError = (phase, s) =>
  phase !== 'hidden' && (s?.occluded === true || s?.activeSpace === false)
    ? `${phase}: measurement window is occluded or outside the active Space (occluded=${s.occluded}, activeSpace=${s.activeSpace}); not retried`
    : null
// One line per state change on stderr and an atomically replaced progress
// file, so a quiet wait or a voided attempt is visible while it happens.
const progressFile = `${output}/progress.json`
// An accepted attempt is serialized once, as a run.
const summary = () =>
  JSON.stringify(
    {
      ...report,
      attempts: report.attempts.map((attempt) =>
        attempt.accepted
          ? {
              attempt: attempt.attempt,
              slot: attempt.slot,
              accepted: true,
              launched: attempt.launched,
              host: attempt.host,
            }
          : attempt,
      ),
    },
    null,
    2,
  )
const started = Date.now()
const header = {
  schema: `${SCHEMA}-progress`,
  startedAt: new Date(started).toISOString(),
  scenario: `${values.scenario}/${values.layer}`,
  profile: values.profile,
  display: values.display,
  seconds,
  warmup,
  runs: repeat,
  attempts,
}
let progress = { ...header, state: 'starting' }
// Progress reporting is best-effort: a failed write or notification is
// reported on stderr and never fails the measurement.
const save = (state, detail = {}) => {
  progress = {
    ...header,
    ...detail,
    state,
    elapsedMs: Date.now() - started,
    updatedAt: new Date().toISOString(),
    attempts: attemptLines(report),
  }
  try {
    writeFileSync(`${progressFile}.tmp`, JSON.stringify(progress, null, 2))
    renameSync(`${progressFile}.tmp`, progressFile)
  } catch (error) {
    console.error(`progress.json not updated: ${String(error)}`)
  }
}
const status = (state, detail = {}) => {
  try {
    save(state, detail)
    statusLine(state, detail)
  } catch (error) {
    console.error(`progress not reported: ${String(error)}`)
  }
}
const statusLine = (state, detail) => {
  const current = report.attempts.at(-1)
  console.error(
    `[+${Math.round(progress.elapsedMs / 1000)}s] attempt ${current ? `${current.attempt}/${attempts} run ${current.slot + 1}/${repeat}` : `0/${attempts}`} ${state} ${Object.entries(
      detail,
    )
      .filter(
        ([, v]) =>
          v !== '' && ['string', 'number', 'boolean'].includes(typeof v),
      )
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
  )
}
const phaseNow = (run) =>
  run?.samples?.at(-1)?.phase ??
  run?.marks?.findLast((m) => phases.includes(m.name))?.name ??
  (run?.marks?.length ? 'ready' : 'startup')
const described = (reasons, row) =>
  `${reasons.join('+')}${
    contaminationDetail(row) ? `(${contaminationDetail(row)})` : ''
  }`
const onHost = (event) => {
  const run = report.attempts.at(-1)
  if (event.type === 'quiet')
    status('quiet accepted', {
      waited: `${((event.window.ended - event.window.started) / 1000).toFixed(1)}s`,
    })
  else if (event.type === 'quiet-wait') {
    const { row, waited, quiet } = event
    status('waiting for quiet', {
      waited: `${(Math.max(0, waited) / 1000).toFixed(0)}s`,
      quiet: `${(quiet / 1000).toFixed(0)}s/${hostPolicy.quietMs / 1000}s`,
      locked: readConsole() ? 'yes' : 'no',
      load: row.load1?.toFixed(2) ?? 'na',
      busy: row.buildProcesses?.length ?? 'na',
      cpu: row.cpuBusyPercent?.toFixed(1) ?? 'na',
      ...(row.reasons.length ? { notQuiet: described(row.reasons, row) } : {}),
    })
  } else if (event.type === 'contamination') {
    const { row, contamination } = event
    status('contaminated', {
      after: `${((row.time - (run?.hostStarted ?? row.time)) / 1000).toFixed(1)}s`,
      phase: phaseNow(run),
      reasons: contamination.reasons.join('+'),
      detail: contaminationDetail(row),
      effect: event.early
        ? 'voiding the attempt: contamination before the first sample'
        : 'excluding overlapping samples',
    })
  }
}
const drawn = (s) => s.now >= s.draw && s.now - s.draw < 2500
const marker = (s) => ({
  ...s,
  pixelsSha256: hash(s.pixels),
  pixels: undefined,
  ua: undefined,
  token: undefined,
})
async function freePort() {
  const server = createServer()
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  await new Promise((done) => server.close(done))
  return port
}
const policyBytes = readFileSync(
  resolve(project, 'scripts/perf/isolation.json'),
)
const isolationPolicy = JSON.parse(policyBytes)
report.isolation = { before: captureIsolation(isolationPolicy) }
report.contract.isolation = {
  method: isolationMethod,
  policySha256: hash(policyBytes),
  baselineSha256: isolationBaseline(report.isolation.before),
}
let display, lease, host
report.eligibility = {
  policy: hostPolicy,
  status: 'excluded',
  reasons: ['measurement-not-started'],
  observations: [],
  windows: [],
}
try {
  lease = acquireMeasurement(output, binary)
  report.measurementOwner = lease.owner
  execFileSync('cc', [
    '-O2',
    resolve(toolRoot, 'sample.c'),
    '-o',
    `${output}/sample`,
  ])

  assert(
    report.contract.isolation.baselineSha256 !== null,
    'Complete isolation baseline unavailable',
  )
  if (values.display === 'virtual') {
    display = await startOwnedDisplay(output, `${output}/sample`)
    report.displayOwner = display.owner
  }
  host = monitorHost(output, onHost)
  report.eligibility = host.evidence
  status('starting', { display: values.display })
  // One attempt per iteration; an accepted run advances the slot, a host
  // exclusion spends another attempt and anything else ends the command.
  let runSlot = 0,
    count = 0
  for (; runSlot < repeat && count < attempts && !interrupted; count++) {
    host.check()
    const run = {
      attempt: report.attempts.length + 1,
      slot: runSlot,
      accepted: false,
      launched: false,
      ok: false,
      samples: [],
      observations: [],
      consoleStates: [],
      marks: [],
      stats: {},
      cleanup: {},
      replay: { sent: 0, maxLateMs: 0 },
    }
    report.attempts.push(run)
    try {
      await host.quiet(abort.signal)
    } catch (error) {
      run.host = host.settle()
      run.error = String(error)
      if (run.host.status !== 'excluded') interrupted = true
      status(
        run.host.status === 'excluded' ? 'voided' : 'failed',
        run.host.status === 'excluded'
          ? { reason: run.host.reasons.join(',') }
          : { error: run.error },
      )
      continue
    }
    display?.verify()
    const hostStarted = performance.now()
    const initialLocked = checkConsole()
    const token = randomUUID(),
      port = await freePort()
    Object.assign(run, {
      launched: true,
      token,
      hostStarted,
      consoleStates: [
        { name: 'initial', locked: initialLocked, time: Date.now() },
      ],
    })
    const replay = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((done) => replay.on('listening', done))
    let sequence = 0,
      replayStarted,
      timer
    replay.on('connection', () => {
      if (replayStarted !== undefined) {
        run.replay.error = 'unexpected replay reconnection'
        clearTimeout(timer)
        return
      }
      replayStarted = performance.now()
      timer = setTimeout(send, replayMs)
    })
    const deadlineIndex = () =>
      Math.floor((performance.now() - replayStarted) / replayMs)
    function send() {
      const deadline = replayStarted + (sequence + 1) * replayMs
      const late = performance.now() - deadline
      if (late < 0) {
        timer = setTimeout(send, Math.ceil(-late))
        return
      }
      run.replay.maxLateMs = Math.max(run.replay.maxLateMs, late)
      if (late >= replayMs) {
        run.replay.error = `replay source missed a complete ${replayMs} ms period`
        return
      }
      sequence++
      run.replay.sent = sequence
      const timestamp = Date.now()
      const point = JSON.stringify({
        sequence,
        timestamp,
        ...(values.scenario === 'traffic' || values.scenario === 'home'
          ? replayValues(sequence)
          : { payload: fixture(values.scenario, sequence, values.profile) }),
      })
      for (const socket of replay.clients)
        if (socket.readyState === 1) socket.send(point)
      timer = setTimeout(
        send,
        Math.max(
          0,
          replayStarted + (sequence + 1) * replayMs - performance.now(),
        ),
      )
    }
    const log = openSync(`${output}/${run.attempt}.log`, 'w')
    const child = spawn(binary, [], {
      env: {
        ...process.env,
        PERF_TOKEN: token,
        PERF_DISPLAY_MODE: values.display,
        PERF_DISPLAY_ID: display ? String(display.owner.displayID) : '',
        PERF_SCENARIO: values.scenario,
        PERF_LAYER: values.layer,
        ...(values.allocator === 'diagnostic-malloc'
          ? { Malloc: '1', __XPC_Malloc: '1' }
          : {}),
        PERF_REPLAY_PORT: String(replay.address().port),
        TAURI_WEBDRIVER_PORT: String(port),
      },
      stdio: ['ignore', log, log],
    })
    closeSync(log)
    let browser, childError, previous, mainStart
    const identities = {}
    child.on('error', (error) => {
      childError = error
    })
    const exited = new Promise((done) => child.once('exit', done))
    const alive = () =>
      !childError && child.exitCode === null && child.signalCode === null
    const collect = (pids) =>
      command(`${output}/sample`, pids.map(String))
        .split('\n')
        .map((line) => {
          const [pid, start, cpu, rss, footprint, ...path] = line.split(' ')
          return {
            pid: Number(pid),
            start,
            cpu: Number(cpu),
            rss: Number(rss),
            footprint: Number(footprint),
            path: path.join(' '),
            time: performance.now(),
          }
        })
    const identify = (role, row) => {
      assert(
        row.path === (role === 'main' ? binary : webcontentBinary),
        `unexpected ${role} process executable: ${row.path}`,
      )
      assert(
        BigInt(row.start) >= BigInt(mainStart),
        'process predates owned application',
      )
      const identity = `${row.pid}/${row.start}`
      assert(
        !identities[role] || identities[role] === identity,
        'process identity changed during scenario',
      )
      identities[role] = identity
    }
    const observe = async (action, pixels) => {
      const native = await window.__TAURI_INTERNALS__.invoke('perf_state', {
        action,
      })
      const canvas = document.querySelector('canvas')
      const scenario =
        new URLSearchParams(location.search).get('scenario') ?? 'traffic'
      const data = document.documentElement.dataset
      // The Home page unmounts its graph and stops its Worker while hidden.
      const live =
        scenario === 'traffic' || (scenario === 'home' && !document.hidden)
      return {
        ...native,
        scenario,
        layer: new URLSearchParams(location.search).get('layer') ?? 'component',
        delivered: Number(data.perfDelivered || 0),
        subscriptions: Number(data.perfSubscriptions || 0),
        error:
          data.perfError ||
          document.querySelector('[role=alert]')?.textContent ||
          null,
        now: Date.now(),
        hidden: document.hidden,
        focused: document.hasFocus(),
        received: Number(document.documentElement.dataset.perfReceived),
        source: Number(document.documentElement.dataset.perfSourceTime),
        gaps: Number(document.documentElement.dataset.perfGaps),
        worker: Number(live ? data.perfWorker : data.perfSourceTime),
        points: Number(document.documentElement.dataset.perfPoints),
        lastUp: Number(document.documentElement.dataset.perfLastUp),
        lastDown: Number(document.documentElement.dataset.perfLastDown),
        draw: Number(live ? canvas?.dataset.perfDraw : data.perfDraw),
        pixels: pixels
          ? live
            ? canvas?.toDataURL()
            : document.getElementById('root')?.textContent
          : null,
        ua: navigator.userAgent,
      }
    }
    const observationScript = `const done = arguments[arguments.length - 1]; (${observe.toString()})(arguments[0], arguments[1]).then(done, (error) => done({ error: String(error) }));`
    const state = (action = 'state', pixels = false) =>
      browser.executeAsyncScript(observationScript, [action, pixels])
    const checked = async (action, pixels) => {
      host.check()
      assert(!interrupted, 'interrupted')
      assert(!run.replay.error, run.replay.error)
      assert(
        alive(),
        `owned app exited: ${childError ?? child.exitCode ?? child.signalCode}`,
      )
      display?.verify()
      const value = await state(action, pixels)
      value.displayMode = values.display
      if (display)
        value.expectedDisplayFrame = display.owner.during.find(
          (screen) => screen.id === display.owner.displayID,
        ).frame
      assert(!value.error, value.error)
      assert(!run.replay.error, run.replay.error)
      run.lastObservation = { ...value, pixels: undefined, ua: undefined }
      assert(
        value.token === token && value.main === child.pid,
        'instance identity mismatch',
      )
      if (!identities.webview) {
        run.initialAttribution = collect([value.webview])[0]
        writeFileSync(
          `${output}/child-${run.attempt}-webview.json`,
          JSON.stringify({ pid: value.webview }),
        )
        identify('webview', run.initialAttribution)
      }
      assert(
        value.nativeFocused === false && value.appActive === false,
        'measurement window unexpectedly activated',
      )
      assert(
        value.top === true && value.clickThrough === true,
        'measurement window must be natively topmost and click-through',
      )
      return value
    }
    try {
      mainStart = collect([child.pid])[0].start
      // From here on the finally owns termination, so every fallible
      // statement after `spawn` lives inside this try.
      status('launched', { pid: child.pid ?? 'unavailable' })
      if (child.pid)
        writeFileSync(
          `${output}/child-${run.attempt}.json`,
          JSON.stringify({ pid: child.pid }),
        )
      const deadline = Date.now() + 30000
      while (true) {
        assert(
          Date.now() < deadline && !interrupted && alive(),
          'embedded WebDriver readiness deadline or app exit',
        )
        try {
          if (
            (
              await fetch(`http://127.0.0.1:${port}/status`, {
                signal: AbortSignal.timeout(500),
              })
            ).ok
          )
            break
        } catch {}
        await pause(100)
      }
      const listener = command('lsof', [
        '-nP',
        '-a',
        '-p',
        String(child.pid),
        `-iTCP:${port}`,
        '-sTCP:LISTEN',
      ])
      assert(
        listener.includes(`127.0.0.1:${port}`) &&
          !listener.includes(`*:${port}`),
        'driver must belong to this app and bind loopback',
      )
      const capabilities = createTauriCapabilities(binary)
      delete capabilities['wdio:tauriServiceOptions']
      browser = await remote({
        hostname: '127.0.0.1',
        port,
        capabilities,
        logLevel: 'error',
        connectionRetryCount: 0,
        connectionRetryTimeout: 5000,
      })
      const handles = await browser.getWindowHandles()
      assert(handles.length === 1, 'expected exactly one measurement WebView')
      await browser.switchToWindow(handles[0])
      if (values.scenario !== 'traffic') await checked('show')
      // Replay's parent effect starts the socket after the graph installs its listeners.
      await browser.waitUntil(
        async () => {
          const s = await checked()
          return (
            validWorkload(s) &&
            s.received >= 3 &&
            s.now >= s.worker &&
            s.now - s.worker < 2500
          )
        },
        {
          timeout: 20000,
          interval: 100,
          timeoutMsg: 'replay receiver not ready before show',
        },
      )
      run.initialData = run.lastObservation
      await checked('show')
      await browser.waitUntil(
        async () => {
          const s = await checked()
          return validObservation({ phase: 'foreground', ...s })
        },
        {
          timeout: 15000,
          interval: 250,
          timeoutMsg: 'traffic data path/page not ready',
        },
      )
      run.userAgent = (await checked()).ua
      run.backgroundLoad = command('sysctl', ['-n', 'vm.loadavg'])
      const viewport = await browser.executeScript(
        'return [innerWidth, innerHeight, devicePixelRatio]',
        [],
      )
      run.viewport = { dom: viewport, driver: await browser.getWindowRect() }
      const driverScale = run.viewport.driver.width / 1000
      assert(
        viewport[0] === 1000 &&
          viewport[1] > 0 &&
          viewport[1] <= 700 &&
          (driverScale === 1 || driverScale === viewport[2]) &&
          run.viewport.driver.height / driverScale === 700,
        `unexpected window dimensions: ${JSON.stringify(run.viewport)}`,
      )
      assert(
        !report.contract.viewport ||
          JSON.stringify(report.contract.viewport) === JSON.stringify(viewport),
        'viewport changed between runs',
      )
      report.contract.viewport = viewport
      if (values['capture-smoke']) {
        writeFileSync(
          `${output}/owned-webview-${run.attempt}.png`,
          Buffer.from(await browser.takeScreenshot(), 'base64'),
        )
      }
      run.marks.push({ name: 'ready', time: Date.now() })
      const readyAt = performance.now()
      status('ready', { warmupSeconds: warmup })
      assert(
        phaseTargets[0] - (await checked()).received >=
          (warmup * 1000) / replayMs,
        'readiness exceeded fixed replay allowance',
      )
      for (const phase of phases) {
        run.consoleStates.push({
          name: phase,
          locked: readConsole(),
          time: Date.now(),
        })
        const operation = performance.now()
        let s = await checked(phase === 'hidden' ? 'hide' : 'show', true)
        assert(
          s.visible === (phase !== 'hidden'),
          `${phase}: native visibility mismatch`,
        )
        // The Home canvas is still unmounted at the first observation after
        // `show`, so `draw` is absent and must not be treated as stale.
        const beforeDraw = Number.isFinite(s.draw) ? s.draw : 0
        try {
          await browser.waitUntil(
            async () => {
              s = await checked('state', true)
              return (
                validVisibility({ phase, ...s }) &&
                (phase === 'hidden' || (s.draw > beforeDraw && drawn(s)))
              )
            },
            {
              timeout: 5000,
              interval: 100,
              timeoutMsg: `${phase}: window/Canvas readiness deadline`,
            },
          )
        } catch (error) {
          const reason = spaceError(phase, s)
          if (reason) throw new Error(reason, { cause: error })
          throw error
        }
        const operationMs = performance.now() - operation
        const target = phaseTargets[phases.indexOf(phase)]
        await browser.waitUntil(
          async () => {
            s = await checked('state', true)
            assert(
              s.received <= target,
              `${phase}: missed replay anchor ${target}`,
            )
            return s.received === target
          },
          {
            timeout: Math.max(1000, (target - s.received) * replayMs + 1000),
            interval: 50,
            timeoutMsg: `${phase}: replay anchor deadline`,
          },
        )
        assert(
          validObservation({ phase, ...s }),
          spaceError(phase, s) ?? `${phase}: invalid traffic observation`,
        )
        const first = s,
          start = performance.now(),
          firstIndex = deadlineIndex(),
          phaseEpoch = Date.now()
        if (phase === 'foreground') {
          run.actualWarmupMs = start - readyAt
          assert(
            run.actualWarmupMs >= warmup * 1000,
            'insufficient actual warmup',
          )
          host.measuring(start)
        }
        run.marks.push({
          name: phase,
          time: phaseEpoch,
          operationMs,
          transitionMs: start - operation,
          target,
          ...marker(s),
          deadlineIndex: firstIndex,
          senderSent: run.replay.sent,
        })
        status('phase', { phase, samples: seconds })
        previous = {}
        if (values['fail-phase'] === phase)
          throw new Error(`injected failure at ${phase}`)
        let lost = 0
        for (let slot = 0; slot < seconds; slot++) {
          await waitUntilDeadline(start + slot * 1000)
          s = await checked()
          run.observations.push({ phase, ...run.lastObservation })
          assert(
            validObservation({ phase, ...s }),
            spaceError(phase, s) ??
              `${phase}: invalid visibility, workload or freshness`,
          )
          assert(
            performance.now() - replayStarted < 600000,
            'replay exceeded raw history window',
          )
          const samples = collect(roles.map((role) => s[role]))
          run.attribution = {
            main: s.main,
            webview: s.webview,
            observed: samples,
          }
          for (let i = 0; i < roles.length; i++) {
            const row = { ...samples[i], phase, role: roles[i] }
            identify(row.role, row)
            row.percent = delta(previous[row.role], row)
            row.cpuDelta =
              row.percent === null ? null : row.cpu - previous[row.role].cpu
            run.samples.push(row)
            previous[row.role] = row
          }
          assert(
            performance.now() < start + Math.min(slot + 1, seconds) * 1000,
            `${phase}: observation missed a one-second sampling slot`,
          )
          const skip = contaminatedSamples(
            run.samples,
            host.evidence.observations,
          )
          if (phase === 'foreground' && slot === 0)
            host.sampled(run.samples[0].time)
          lost =
            run.samples.filter((row) => row.phase === phase && skip.has(row))
              .length / roles.length
          // Abandon the attempt as soon as the clean-coverage floor is out of reach.
          if ((seconds - lost) / seconds < hostPolicy.cleanCoverageFloor)
            throw host.exclude(['host-measurement-coverage-incomplete'])
          if (slot % 30 === 29)
            status('measuring', {
              phase,
              sample: `${slot + 1}/${seconds}`,
              excluded: Math.round(lost),
            })
        }
        await waitUntilDeadline(start + seconds * 1000)
        s = await checked('state', true)
        const endIndex = deadlineIndex()
        const expected = endIndex - firstIndex
        assert(
          validObservation({ phase, ...s }) &&
            validDelivery(first, s, phase) &&
            s.worker > first.worker &&
            Math.abs(s.received - first.received - expected) <= 2,
          spaceError(phase, s) ?? `${phase}: unstable or lost workload`,
        )
        if (phase !== 'hidden')
          assert(
            s.draw > first.draw && s.pixels !== first.pixels,
            `${phase}: view did not render fresh data`,
          )
        run.marks.push({
          name: `${phase}:end`,
          time: s.now,
          ...marker(s),
          deadlineIndex: endIndex,
          senderSent: run.replay.sent,
        })
        run.consoleStates.push({
          name: `${phase}:end`,
          locked: readConsole(),
          time: Date.now(),
        })
        status('phase end', { phase, excluded: Math.round(lost) })
      }
      if (values.scenario !== 'traffic') {
        clearTimeout(timer)
        await pause(replayMs + 100)
        const stopped = await checked()
        await pause(2100)
        const idle = await checked()
        assert(
          idle.received === stopped.received,
          'source advanced while stopped',
        )
        replayStarted = performance.now() - sequence * replayMs
        timer = setTimeout(send, replayMs)
        await browser.waitUntil(
          async () => {
            const recovered = await checked()
            run.recovery = {
              stopped: stopped.received,
              idle: idle.received,
              resumed: recovered.received,
              draw: recovered.draw,
            }
            return (
              recovered.received >= idle.received + 2 &&
              recovered.draw > idle.draw
            )
          },
          {
            timeout: 6000,
            interval: 250,
            timeoutMsg: 'source stop/recovery failed',
          },
        )
      }
      run.stats = cleanStats(run.samples, seconds, host.evidence.observations)
      const failure = coverageFailure(
        run.stats,
        run.samples,
        seconds,
        host.evidence.observations,
      )
      if (failure === 'host-measurement-coverage-incomplete')
        throw host.exclude([failure])
      assert(!failure, failure)
      run.ok = true
    } catch (error) {
      run.error = String(error)
    } finally {
      run.hostEnded = performance.now()
      host.cleanup()
      // An observation still in flight started before hostEnded and belongs
      // to this attempt: judge the attempt only once it has landed.
      await host.flush()
      // A completed attempt is re-checked, so a contamination that landed
      // late still voids it; any other failure keeps its own reason.
      if (run.ok)
        try {
          host.check()
        } catch (error) {
          run.ok = false
          run.error = String(error)
        }
      run.host = host.settle()
      if (host.evidence.error) interrupted = true
      await browser?.deleteSession().catch(() => {})
      try {
        if (alive() && collect([child.pid])[0].start === mainStart) {
          child.kill('SIGTERM')
          await Promise.race([exited, sleep(5000)])
          if (alive() && collect([child.pid])[0].start === mainStart) {
            child.kill('SIGKILL')
            await Promise.race([exited, sleep(2000)])
          }
        }
      } catch (error) {
        run.cleanup.error = String(error)
      }
      clearTimeout(timer)
      for (const socket of replay.clients) socket.terminate()
      await new Promise((done) => replay.close(done))
      const webviewRemains = () => {
        if (!identities.webview) return false
        const [pid, start] = identities.webview.split('/')
        try {
          return collect([pid])[0].start === start
        } catch {
          try {
            process.kill(Number(pid), 0)
            return true
          } catch (error) {
            return error.code !== 'ESRCH'
          }
        }
      }
      if (identities.webview) {
        const deadline = Date.now() + 5000
        while (webviewRemains() && Date.now() < deadline) await sleep(100)
      }
      const resourcesStopped = async () => {
        run.cleanup.mainExited =
          child.pid === undefined ||
          child.exitCode !== null ||
          child.signalCode !== null
        if (identities.webview) run.cleanup.webviewExited = !webviewRemains()
        run.cleanup.driverClosed = await new Promise((done) => {
          const socket = createConnection({ host: '127.0.0.1', port })
          const finish = (closed) => {
            socket.destroy()
            done(closed)
          }
          socket.once('connect', () => finish(false))
          socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'))
          socket.setTimeout(500, () => finish(false))
        })
        return (
          run.cleanup.mainExited &&
          run.cleanup.driverClosed &&
          run.cleanup.webviewExited !== false
        )
      }
      if (!(await resourcesStopped())) {
        run.ok = false
        run.error = `${run.error ?? ''} cleanup failed`
        process.exitCode = 1
        interrupted = true
        if (display) {
          run.cleanup.waitingForNativeShutdown = true
          writeFileSync(
            `${output}/${run.attempt}.json`,
            JSON.stringify(run, null, 2),
          )
          writeFileSync(`${output}/summary.json`, summary())
          console.error(
            'Native cleanup incomplete; retaining owned virtual display until app, WebContent and driver stop. Inspect saved cleanup evidence.',
          )
          while (!(await resourcesStopped())) await sleep(1000)
          run.cleanup.waitingForNativeShutdown = false
        }
      }
      // The floors are decided here, on every observation up to hostEnded.
      const admitted = admission(run, host.evidence.observations, seconds)
      run.stats = admitted.stats
      if (admitted.failure) {
        run.ok = false
        run.error =
          admitted.failure === 'host-measurement-coverage-incomplete'
            ? String(host.exclude([admitted.failure]))
            : admitted.failure
      }
      if (admitted.accepted && run.host.status === 'eligible') {
        run.accepted = true
        const index = run.attempt - 1
        const settled = { ...report, runs: [...report.runs, run] }
        const fault = attemptHostFault(settled, index)
        if (fault) {
          run.accepted = false
          run.ok = false
          run.error = String(host.exclude([fault]))
        } else if (attemptHostOutcome(settled, index) !== 'accepted') {
          run.accepted = false
          run.ok = false
          run.error = 'host evidence inconsistent after settlement'
        }
      }
      // Only a host exclusion is retried; WebDriver may wrap the thrown
      // error, so the settled host record decides.
      if (run.host.status !== 'excluded') {
        if (!run.accepted) {
          interrupted = true
          process.exitCode = 1
        }
        report.runs.push(run)
      }
      run.lifecycle = {
        status: run.ok ? 'complete' : 'incomplete',
        cleanupComplete:
          run.cleanup.mainExited === true &&
          run.cleanup.driverClosed === true &&
          run.cleanup.webviewExited === true,
      }
      writeFileSync(
        `${output}/${run.attempt}.json`,
        JSON.stringify(run, null, 2),
      )
      const columns = [
        'phase',
        'role',
        'time',
        'pid',
        'start',
        'cpu',
        'percent',
        'rss',
        'footprint',
      ]
      writeFileSync(
        `${output}/${run.attempt}.csv`,
        [
          columns.join(','),
          ...run.samples.map((r) =>
            columns.map((c) => r[c] ?? 'unavailable').join(','),
          ),
        ].join('\n'),
      )
      writeFileSync(`${output}/summary.json`, summary())
      writeFileSync(`${output}/report.md`, markdown(report))
    }
    const excluded = Object.values(run.stats).reduce(
      (sum, s) => sum + s.excluded,
      0,
    )
    if (run.accepted) {
      status('accepted', {
        samples: run.samples.length / roles.length,
        excluded,
      })
      console.log(`Run ${run.slot + 1}: passed (attempt ${run.attempt})`)
      runSlot++
      count = -1
    } else if (run.host.status === 'excluded')
      status('voided', { reason: run.host.reasons.join(','), excluded })
    else status('failed', { error: run.error })
  }
} catch (error) {
  report.error = String(error)
  const last = report.attempts.at(-1)
  if (last && !last.host) {
    last.host = host.settle()
    last.error = String(error)
  } else status('command failed', { error: report.error })
  if (!lease)
    report.eligibility.reasons = ['native-measurement-lease-unavailable']
  process.exitCode = 1
} finally {
  if (host) report.eligibility = await host.stop(report)
  if (report.eligibility.status !== 'eligible') process.exitCode = 1
  if (display) {
    try {
      report.displayCleanup = await display.stop()
    } catch (error) {
      report.error = String(error)
      process.exitCode = 1
      status('command failed', { error: report.error })
    }
  }
  report.isolation.after = captureIsolation(isolationPolicy)
  report.isolation.result = isolationResult(
    report.isolation.before,
    report.isolation.after,
  )
  if (report.isolation.result.status !== 'unchanged') {
    report.error = [report.error, `Isolation ${report.isolation.result.status}`]
      .filter(Boolean)
      .join('; ')
    process.exitCode = 1
  }
  report.lifecycle = {
    status:
      report.runs.length === repeat && report.runs.every((run) => run.ok)
        ? 'complete'
        : 'incomplete',
    isolation: report.isolation.result.status,
  }
  if (report.lifecycle.status !== 'complete') process.exitCode = 1
  if (
    lease &&
    report.attempts
      .filter((attempt) => attempt.launched)
      .every(
        (attempt) =>
          attempt.cleanup.mainExited === true &&
          attempt.cleanup.driverClosed === true &&
          attempt.cleanup.webviewExited !== false,
      ) &&
    (!display || report.displayCleanup?.helperExited === true)
  ) {
    try {
      lease.release()
      report.measurementLeaseReleased = true
    } catch (error) {
      report.error = String(error)
      process.exitCode = 1
    }
  }
  writeFileSync(`${output}/summary.json`, summary())
  writeFileSync(`${output}/report.md`, markdown(report))
}
save(report.lifecycle.status, report.error ? { error: report.error } : {})
console.error(
  [
    `${attemptSummary(report)}; display mode ${report.contract.display.mode}; eligibility ${report.eligibility.status}${report.eligibility.reasons.length ? ` (${report.eligibility.reasons.join(', ')})` : ''}`,
    ...attemptLines(report).map((line) => `  ${line}`),
  ].join('\n'),
)
console.log(`Reports: ${output}`)
