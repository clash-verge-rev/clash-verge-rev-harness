import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { basename, isAbsolute, relative } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual, promisify } from 'node:util'

const execute = promisify(execFile)
const lock = '/tmp/cvr-harness-native.lock'
export const hostPolicy = Object.freeze({
  method: 'whole-host-capacity-and-build-presence-v3',
  processDetector:
    'ps-wide-final-executable-column-and-pid-joined-node-args-v1',
  pollMs: 1000,
  observerTimeoutMs: 1000,
  quietMs: 10000,
  maxWaitMs: 120000,
  maxGapMs: 1500,
  maxCpuBusyPercent: 25,
  maxLoad1PerCpu: 0.5,
  memoryPressure: 1,
  cleanCoverageFloor: 0.8,
  cleanContinuousMs: 60000,
  automaticRetries:
    'bounded --attempts, first valid attempt per requested run, host exclusions only',
  contamination:
    'exclude-overlapping-samples; void before the first sample or below the clean-coverage floor',
  buildPresence: 'cargo/rustc/C-and-linker/make/ninja/node-build-tools',
})
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}
export function assertBuildNotLeased(output) {
  if (!existsSync(lock)) return
  const lease = JSON.parse(readFileSync(`${lock}/owner.json`, 'utf8'))
  const within = relative(output, lease.binary)
  if (
    (!within || (!within.startsWith('..') && !isAbsolute(within))) &&
    alive(lease.pid)
  )
    throw new Error('Build artifact is leased by an active native measurement')
}
export function acquireMeasurement(output, binary) {
  const owner = {
    pid: process.pid,
    token: randomUUID(),
    output,
    binary,
    started: Date.now(),
    start: execFileSync(
      '/bin/ps',
      ['-p', String(process.pid), '-o', 'lstart='],
      { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
    ).trim(),
  }
  try {
    mkdirSync(lock, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(
      `Native measurement lease unavailable: inspect ${lock}; never stop another owner or automatically reap it`,
      { cause: error },
    )
  }
  const serialized = JSON.stringify(owner)
  try {
    writeFileSync(`${lock}/owner.json`, serialized, { flag: 'wx', mode: 0o600 })
    writeFileSync(`${output}/measurement-owner.json`, serialized)
  } catch (error) {
    if (
      existsSync(`${lock}/owner.json`) &&
      readFileSync(`${lock}/owner.json`, 'utf8') === serialized
    )
      rmSync(`${lock}/owner.json`)
    if (readdirSync(lock).length === 0) rmdirSync(lock)
    throw error
  }
  return {
    owner,
    release: () => {
      if (
        lstatSync(lock).isSymbolicLink() ||
        !isDeepStrictEqual(
          JSON.parse(readFileSync(`${lock}/owner.json`, 'utf8')),
          owner,
        )
      )
        throw new Error('Native measurement lease ownership changed')
      for (const name of readdirSync(output).filter(
        (name) =>
          /^child-\d+(?:-webview)?\.json$/.test(name) ||
          name === 'display-owner.json',
      )) {
        const child = JSON.parse(readFileSync(`${output}/${name}`, 'utf8'))
        if (alive(child.pid))
          throw new Error(
            'Recorded native resource still live; retain measurement lease for inspection',
          )
      }
      rmSync(`${lock}/owner.json`)
      rmdirSync(lock)
    },
  }
}
export function hostReasons(row, previous = null) {
  const reasons = []
  if (row.error) reasons.push('host-observer-unavailable')
  if (
    !Number.isFinite(row.time) ||
    !Number.isFinite(row.cpuBusyPercent) ||
    !Number.isInteger(row.logicalCpus) ||
    row.logicalCpus < 1 ||
    !Number.isFinite(row.load1) ||
    !Array.isArray(row.buildProcesses) ||
    !Number.isInteger(row.memoryPressure)
  )
    reasons.push('host-observation-incomplete')
  if (
    previous &&
    (row.time <= previous.time ||
      row.time - previous.time > hostPolicy.maxGapMs)
  )
    reasons.push('host-observation-gap')
  if (row.buildProcesses?.length) reasons.push('build-process-presence')
  if (row.cpuBusyPercent > hostPolicy.maxCpuBusyPercent)
    reasons.push('whole-host-cpu-capacity')
  if (row.load1 / row.logicalCpus > hostPolicy.maxLoad1PerCpu)
    reasons.push('whole-host-load-capacity')
  if (row.memoryPressure !== hostPolicy.memoryPressure)
    reasons.push('whole-host-memory-pressure')
  return reasons
}
export function cpuBusy(previous, counters) {
  if (
    !Array.isArray(previous) ||
    !Array.isArray(counters) ||
    !previous.length ||
    previous.length !== counters.length
  )
    return null
  const keys = ['user', 'nice', 'sys', 'idle', 'irq']
  if (
    !counters.every((cpu, i) =>
      keys.every(
        (key) =>
          Number.isFinite(cpu?.[key]) &&
          Number.isFinite(previous[i]?.[key]) &&
          cpu[key] >= previous[i][key],
      ),
    )
  )
    return null
  const total = counters.reduce(
    (sum, cpu, i) =>
      sum + keys.reduce((n, key) => n + cpu[key] - previous[i][key], 0),
    0,
  )
  const idle = counters.reduce(
    (sum, cpu, i) => sum + cpu.idle - previous[i].idle,
    0,
  )
  return total > 0 ? (1 - idle / total) * 100 : null
}
const cpuCounters = () => cpus().map((cpu) => ({ ...cpu.times }))
export function buildProcesses(executables, argumentsText) {
  const parse = (text) =>
    text.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(.+)$/)
      return match ? [[Number(match[1]), match[2]]] : []
    })
  const argumentsByPID = new Map(parse(argumentsText))
  return parse(executables).flatMap(([pid, executable]) => {
    const name = basename(executable)
    return /^(cargo(?:-[\w-]+)?|rustc|clang(?:\+\+)?|cc|gcc|g\+\+|ld|ld64|make|gmake|ninja)$/.test(
      name,
    ) ||
      (name === 'node' &&
        /(?:\b(?:vite|webpack|rollup|esbuild|tsc)\b|(?:^|[\s/])build\.mjs(?:\s|$))/.test(
          argumentsByPID.get(pid) || '',
        ))
      ? [{ pid, executable }]
      : []
  })
}
async function observe(previousCounters, stage) {
  const time = performance.now()
  const counters = cpuCounters()
  const cpuBusyPercent = cpuBusy(previousCounters, counters)
  const row = {
    time,
    epochMs: Date.now(),
    stage,
    logicalCpus: counters.length,
    cpuCounters: counters,
    cpuBusyPercent,
    load1: loadavg()[0],
    buildProcesses: [],
    memoryPressure: null,
  }
  try {
    const [executables, argumentsText, pressure] = await Promise.all([
      execute('/bin/ps', ['-ww', '-axo', 'pid=,comm='], {
        maxBuffer: 8 * 1024 * 1024,
        timeout: hostPolicy.observerTimeoutMs,
        killSignal: 'SIGKILL',
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }),
      execute('/bin/ps', ['-ww', '-axo', 'pid=,args='], {
        maxBuffer: 8 * 1024 * 1024,
        timeout: hostPolicy.observerTimeoutMs,
        killSignal: 'SIGKILL',
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }),
      execute(
        '/usr/sbin/sysctl',
        ['-n', 'kern.memorystatus_vm_pressure_level'],
        { timeout: hostPolicy.observerTimeoutMs, killSignal: 'SIGKILL' },
      ),
    ])
    row.memoryPressure = Number(pressure.stdout.trim())
    row.buildProcesses = buildProcesses(
      executables.stdout,
      argumentsText.stdout,
    )
  } catch (error) {
    row.error = String(error)
  }
  return row
}
export function contaminationDetail(row) {
  return [
    ...new Set(row.buildProcesses.map((p) => basename(p.executable))),
    ...(row.cpuBusyPercent > hostPolicy.maxCpuBusyPercent
      ? [`cpu=${row.cpuBusyPercent.toFixed(1)}%`]
      : []),
  ].join(',')
}
// A contaminated observation excludes the samples whose one-second CPU
// interval overlaps its own: the sample taken during it and the next one.
export function contaminatedSamples(samples, observations) {
  const covered = observations.flatMap((row, i) =>
    row.stage === 'measurement' && hostReasons(row, observations[i - 1]).length
      ? [[observations[i - 1]?.time ?? -Infinity, row.time + hostPolicy.pollMs]]
      : [],
  )
  return new Set(
    samples.filter((sample) =>
      covered.some(([from, to]) => to > sample.time && from < sample.time),
    ),
  )
}
export function monitorHost(output, notify = () => {}) {
  const evidence = {
    policy: hostPolicy,
    status: 'pending',
    reasons: [],
    observations: [],
    windows: [],
  }
  writeFileSync(
    `${output}/host-policy.json`,
    JSON.stringify(hostPolicy, null, 2),
  )
  let stage = 'quiet',
    stopped = false,
    pending,
    lastQuiet,
    current = null,
    settled = true,
    observing = null,
    observingSince = null
  // Progress reporting is best-effort: it can never fail a measurement.
  const emit = (event) => {
    try {
      notify(event)
    } catch {}
  }
  const exclude = (reasons) => {
    current.status = 'excluded'
    current.reasons = [...new Set([...current.reasons, ...reasons])]
    return new Error(
      `Performance sample excluded: ${current.reasons.join(', ')}`,
    )
  }
  const record = async () => {
    const row = await observe(evidence.observations.at(-1)?.cpuCounters, stage)
    const reasons = hostReasons(row, evidence.observations.at(-1))
    row.reasons = reasons
    row.attempt = current?.attempt
    evidence.observations.push(row)
    if (row.stage === 'measurement' && reasons.length) {
      const contamination = { time: row.time, epochMs: row.epochMs, reasons }
      current.contaminations.push(contamination)
      const limit = current.firstSample ?? current.measuredFrom
      emit({
        type: 'contamination',
        row,
        contamination,
        // Before the first sample nothing can be excluded: the attempt is void.
        early:
          limit === undefined ||
          contamination.time + hostPolicy.pollMs <= limit,
      })
    }
    appendFileSync(
      `${output}/host-observations.jsonl`,
      JSON.stringify(row) + '\n',
    )
  }
  pending = (async () => {
    while (!stopped) {
      const start = performance.now()
      observingSince = start
      observing = record()
      try {
        await observing
      } catch (error) {
        evidence.status = 'excluded'
        evidence.reasons.push('host-observer-unavailable')
        evidence.error = String(error)
        stopped = true
      }
      observing = null
      observingSince = null
      if (!stopped)
        await sleep(
          Math.max(1, hostPolicy.pollMs - (performance.now() - start)),
        )
    }
  })()
  return {
    evidence,
    exclude,
    async quiet(signal) {
      stage = 'quiet'
      lastQuiet = null
      settled = false
      current = {
        attempt: evidence.windows.length + 1,
        status: 'pending',
        reasons: [],
        contaminations: [],
      }
      const started = performance.now()
      const window = { started, accepted: false }
      evidence.windows.push(window)
      let notified = started - 10000,
        lastReasons = ''
      while (performance.now() - started < hostPolicy.maxWaitMs) {
        if (evidence.error)
          throw new Error(
            `Performance sample excluded: ${evidence.reasons.join(', ')}`,
          )
        const latest = evidence.observations.at(-1)
        if (
          latest?.stage === 'quiet' &&
          !latest.reasons.length &&
          performance.now() - latest.time <= hostPolicy.maxGapMs
        ) {
          lastQuiet ??= latest.time
          if (latest.time - lastQuiet >= hostPolicy.quietMs) {
            window.quietStarted = lastQuiet
            window.ended = latest.time
            window.accepted = true
            stage = 'measurement'
            emit({ type: 'quiet', window })
            return
          }
        } else lastQuiet = null
        if (
          latest?.stage === 'quiet' &&
          (latest.time - notified >= 10000 ||
            (latest.reasons.length && latest.reasons.join() !== lastReasons))
        ) {
          notified = latest.time
          lastReasons = latest.reasons.join()
          emit({
            type: 'quiet-wait',
            row: latest,
            waited: latest.time - started,
            quiet: lastQuiet === null ? 0 : latest.time - lastQuiet,
          })
        }
        await sleep(100, undefined, { signal })
      }
      window.ended = performance.now()
      throw exclude(['quiet-window-timeout'])
    },
    // From the foreground start on, a contaminated observation excludes
    // samples instead of voiding the attempt; the cut is the first sample.
    measuring(time) {
      current.measuredFrom = time
    },
    sampled(time) {
      current.firstSample = time
    },
    check() {
      if (evidence.error)
        throw new Error(
          `Performance sample excluded: ${evidence.reasons.join(', ')}`,
        )
      if (settled) return
      const limit = current.firstSample ?? current.measuredFrom
      const early =
        limit === undefined
          ? current.contaminations
          : current.contaminations.filter(
              (contamination) =>
                contamination.time + hostPolicy.pollMs <= limit,
            )
      if (early.length) throw exclude(early.flatMap((c) => c.reasons))
      // The observer is silent when no observation started within maxGap;
      // a slow `ps` that is still running is not silence.
      if (
        stage === 'measurement' &&
        performance.now() -
          (observingSince ?? evidence.observations.at(-1)?.time ?? -Infinity) >
          hostPolicy.maxGapMs
      )
        throw exclude(['host-observation-stale'])
    },
    cleanup() {
      stage = 'cleanup'
    },
    // Resolves once an observation that started before `cleanup` has landed,
    // so an attempt is judged on every observation up to `hostEnded`.
    async flush() {
      await observing?.catch(() => {})
    },
    settle() {
      settled = true
      if (current.status === 'pending') current.status = 'eligible'
      return current
    },
    async stop(report) {
      stopped = true
      await pending
      const voided = report.attempts.filter(
        (attempt) => attempt.host?.status === 'excluded',
      )
      const failed = report.attempts.filter(
        (attempt) => !attempt.accepted && attempt.host?.status !== 'excluded',
      )
      if (evidence.error) evidence.status = 'excluded'
      else if (failed.length) evidence.status = 'eligible'
      else if (
        report.runs.length === report.requestedRuns &&
        report.runs.every((run) => run.ok)
      ) {
        evidence.status = 'eligible'
        if (!validEligibility(report)) {
          evidence.status = 'excluded'
          evidence.reasons.push('host-measurement-coverage-incomplete')
        }
      } else
        [evidence.status, evidence.reasons] = [
          'excluded',
          [
            ...new Set([
              'accepted-runs-incomplete',
              ...voided.flatMap((attempt) => attempt.host.reasons),
            ]),
          ],
        ]
      writeFileSync(
        `${output}/host-observations.json`,
        JSON.stringify(evidence, null, 2),
      )
      return evidence
    },
  }
}
const attemptRun = (report, attempt) =>
  attempt.accepted
    ? report.runs.find((run) => run.attempt === attempt.attempt)
    : attempt
const measurementRows = (e, begin, end) =>
  e.observations.filter((row) => row.time >= begin && row.time <= end)
const reasonsOf = (row, e) =>
  hostReasons(row, e.observations[e.observations.indexOf(row) - 1])
// Structural faults of a launched attempt's host evidence. A void records the
// check that failed, and the comparator accepts such a void on that name.
export function attemptHostFault(report, index) {
  const e = report.eligibility
  const a = report.attempts[index]
  const w = e.windows[index]
  if (!a?.host || !w) return 'host-attempt-malformed'
  const run = attemptRun(report, a)
  const begin = run?.hostStarted,
    end = run?.hostEnded
  if (!w.accepted) return 'host-window-unaccepted'
  if (!(end > begin)) return 'host-run-time-invalid'
  if (w.ended > begin || begin - w.ended > hostPolicy.maxGapMs)
    return 'host-quiet-window-detached'
  if (
    index &&
    w.started <
      (report.attempts[index - 1].launched
        ? attemptRun(report, report.attempts[index - 1]).hostEnded
        : e.windows[index - 1].ended)
  )
    return 'host-attempts-overlap'
  const rows = measurementRows(e, begin, end)
  if (!(rows.length > 1 && rows.every((row) => row.stage === 'measurement')))
    return 'host-observation-stage'
  if (
    !(
      Array.isArray(run.samples) &&
      run.samples.every(
        (sample) =>
          Number.isFinite(sample.time) &&
          sample.time >= begin &&
          sample.time <= end,
      )
    )
  )
    return 'host-samples-outside-observation'
  if (rows[0].time - begin > hostPolicy.maxGapMs) return 'host-observation-late'
  if (end - rows.at(-1).time > hostPolicy.maxGapMs)
    return 'host-observation-stale'
  if (
    !isDeepStrictEqual(
      a.host.contaminations,
      rows
        .map((row) => ({
          time: row.time,
          epochMs: row.epochMs,
          reasons: reasonsOf(row, e),
        }))
        .filter((row) => row.reasons.length),
    )
  )
    return 'host-contamination-unrecorded'
  return null
}
function earlyContamination(report, index) {
  const e = report.eligibility
  const a = report.attempts[index]
  const run = attemptRun(report, a)
  const rows = measurementRows(e, run.hostStarted, run.hostEnded)
  // The cut is the first collected sample, or the foreground start when none
  // was collected.
  const limit = run.samples[0]?.time ?? a.host.measuredFrom
  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            reasonsOf(row, e).length &&
            (limit === undefined || row.time + hostPolicy.pollMs <= limit),
        )
        .flatMap((row) => reasonsOf(row, e)),
    ),
  ]
}
// Why an attempt ended as it did, as far as the raw observations can tell:
// 'accepted', 'quiet' (nothing launched), 'fault' (structural, named),
// 'early' (contamination before the first sample), 'stale' (a silent
// observer) or 'coverage' (the floors; the comparator rechecks the samples).
// null means the recorded outcome contradicts the evidence.
export function attemptHostOutcome(report, index) {
  const e = report.eligibility
  const a = report.attempts[index]
  const w = e.windows[index]
  if (
    !a?.host ||
    !Array.isArray(a.host.reasons) ||
    !Array.isArray(a.host.contaminations) ||
    !w
  )
    return null
  if (!a.launched)
    return !a.accepted &&
      w.accepted === false &&
      Number.isFinite(w.ended) &&
      a.host.status === 'excluded' &&
      a.host.reasons.includes('quiet-window-timeout')
      ? 'quiet'
      : null
  const run = attemptRun(report, a)
  if (a.accepted)
    return a.host.status === 'eligible' &&
      !a.host.reasons.length &&
      run?.ok === true &&
      attemptHostFault(report, index) === null &&
      !earlyContamination(report, index).length
      ? 'accepted'
      : null
  if (a.host.status !== 'excluded' || run?.ok === true) return null
  const fault = attemptHostFault(report, index)
  if (fault) return a.host.reasons[0] === fault ? 'fault' : null
  const rows = measurementRows(e, run.hostStarted, run.hostEnded)
  // A silent observer leaves a gap longer than maxGap between observations.
  if (a.host.reasons[0] === 'host-observation-stale')
    return rows.some(
      (row, i) => i && row.time - rows[i - 1].time > hostPolicy.maxGapMs,
    )
      ? 'stale'
      : null
  const early = earlyContamination(report, index)
  if (early.length)
    return early.every((reason) => a.host.reasons.includes(reason))
      ? 'early'
      : null
  return a.host.reasons[0] === 'host-measurement-coverage-incomplete'
    ? 'coverage'
    : null
}
export function validEligibility(report) {
  const e = report?.eligibility
  if (
    !e ||
    e.status !== 'eligible' ||
    !isDeepStrictEqual(e.policy, hostPolicy) ||
    !Array.isArray(e.reasons) ||
    e.reasons.length ||
    !Array.isArray(e.observations) ||
    !Array.isArray(e.windows) ||
    !Array.isArray(report.attempts) ||
    !Array.isArray(report.runs) ||
    !Number.isInteger(report.requestedRuns) ||
    report.requestedRuns < 1 ||
    !Number.isInteger(report.attemptLimit) ||
    report.attemptLimit < 1 ||
    e.windows.length !== report.attempts.length ||
    report.runs.length !== report.requestedRuns
  )
    return false
  if (
    !e.observations.every(
      (row, i) =>
        row &&
        Number.isFinite(row.time) &&
        ['quiet', 'measurement', 'cleanup'].includes(row.stage) &&
        (!i || row.time > e.observations[i - 1].time) &&
        row.logicalCpus === row.cpuCounters?.length &&
        (i === 0 ||
          (cpuBusy(e.observations[i - 1].cpuCounters, row.cpuCounters) !==
            null &&
            Math.abs(
              cpuBusy(e.observations[i - 1].cpuCounters, row.cpuCounters) -
                row.cpuBusyPercent,
            ) < 1e-8)),
    )
  )
    return false
  if (
    !e.windows.every((w) => {
      if (w?.accepted !== true) return true
      const rows = e.observations.filter(
        (row) => row.time >= w.quietStarted && row.time <= w.ended,
      )
      return (
        Number.isFinite(w.started) &&
        Number.isFinite(w.quietStarted) &&
        w.quietStarted >= w.started &&
        w.ended - w.quietStarted >= hostPolicy.quietMs &&
        w.ended - w.started <= hostPolicy.maxWaitMs &&
        rows.length > 1 &&
        rows[0].time === w.quietStarted &&
        rows.at(-1).time === w.ended &&
        rows.every(
          (row) =>
            row.stage === 'quiet' &&
            hostReasons(row, e.observations[e.observations.indexOf(row) - 1])
              .length === 0,
        )
      )
    })
  )
    return false
  let accepted = 0
  for (const [i, a] of report.attempts.entries()) {
    if (
      !a ||
      a.attempt !== i + 1 ||
      a.slot !== accepted ||
      a.slot >= report.requestedRuns ||
      attemptHostOutcome(report, i) === null
    )
      return false
    if (a.accepted) {
      if (report.runs[accepted]?.attempt !== a.attempt) return false
      accepted++
    }
  }
  return Array.from(
    { length: report.requestedRuns },
    (_, slot) =>
      report.attempts.filter((a) => a.slot === slot).length <=
      report.attemptLimit,
  ).every(Boolean)
}
