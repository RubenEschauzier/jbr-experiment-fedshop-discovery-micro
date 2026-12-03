#!/usr/bin/env node
// Runs the points of part B of the evaluation plan (EVALUATION-PLAN.md in experiments-micro-benchmarks) one after
// the other, each with only the arms (combinations) its block compares, and keeps each point's results in
// results/<label>/.
//
// The points and their arms come from microgen (its image's `points` command, microgen/plan.py): one source for
// the plan's points. microgen runs in its Docker image (MICROGEN_IMAGE, built from experiments-micro-benchmarks). Per point the script
//   1. sets the experiment's dataGenerationCommand to the point's (in every combination's jbr-experiment.json, as
//      prepare checks all of them against the generated data; undone afterwards), with the point's settings;
//   2. runs jbr prepare -f, which generates the point once (the combinations share generated/) and rebuilds the
//      client images, and checks that the generated point is this point;
//   3. runs jbr run -c <id> for each of the point's arms;
//   4. moves each arm's output to results/<label>/<alg>/ and copies what describes the point (micro.json,
//      micro-point.json, publishers.json, the generation marker and logs) next to it, with health.json (failed,
//      incomplete and timed-out executions per arm), and point.json last: a directory without it is incomplete.
// Complete points are skipped, so a stopped sweep continues where it stopped. Every point must run on the same
// engine and generator images as the complete points (the script checks both).
//
// Usage: npm run points -- <list|run|status> [options]
//   list     the selected points: label, arms, data arguments, and whether they are done
//   run      run the selected points that are not done, in the plan's order
//   status   the complete points: answers, and per arm the executions that failed
// Options:
//   --block <b>        only this block's points: b2, b3, b4a, b4b, b4c, b5 (comma-separated; may be repeated)
//   --point <label>    only these points (comma-separated; may be repeated)
//   --arms <alg,...>   run only these of a point's arms (a smoke test); the point is then kept in
//                      results/<label>.partial/ and does not count as done
//   --force            redo complete points (the earlier results are moved to results/<label>.replaced-<time>/)
//   --keep-going       after a failed point, go on with the next (its output goes to results/<label>.failed-<time>/)
//   --ignore-checks    run even if the engine or generator image differs from the complete points'
// Only Node's own modules are used.
'use strict';
const Path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const EXPERIMENT = Path.resolve(__dirname, '..');
/** The generator's image (Dockerfile in experiments-micro-benchmarks); jbr-experiment.json.template names it too. */
const MICROGEN_IMAGE = 'rubeneschauzier/microgen:dev';
const EXPERIMENT_CONFIG = 'jbr-experiment.json';
const RESULTS = 'results';
const SUMMARY = 'point.json';
const HEALTH = 'health.json';
const MARKER = 'fedshop-discovery.json';
const JBR = [ 'npm', 'run', 'jbr', '--' ];
/** Results directories that are not a complete point's: a partial run, and earlier or failed runs kept aside. */
const KEPT_ASIDE = /\.(partial|replaced-.+|failed-.+)$/u;
/** An execution counts as timed out when it took at least this share of the query timeout. */
const AT_TIMEOUT = 0.98;

// ----- the plan -----

/** The plan's points (microgen/plan.py), only those of the given blocks if any. */
function loadPoints(experiment, blocks = []) {
  const args = [ 'run', '--rm', MICROGEN_IMAGE, 'points', ...blocks.flatMap(b => [ '--block', b ]) ];
  const out = execFileSync('docker', args, { cwd: experiment, encoding: 'utf8' });
  return JSON.parse(out);
}

function selectPoints(points, labels) {
  if (labels.length === 0) {
    return points;
  }
  const unknown = labels.filter(label => !points.some(p => p.label === label));
  if (unknown.length > 0) {
    throw new Error(`Unknown points (or not in the selected blocks): ${unknown.join(', ')}; see npm run points -- list`);
  }
  return points.filter(p => labels.includes(p.label));
}

function shellQuote(arg) {
  return /^[\w.,:=/-]+$/u.test(arg) ? arg : `'${arg.replace(/'/gu, '\'\\\'\'')}'`;
}

/** The command that runs microgen's image on $GENERATED (mounted as /generated), as the host user. */
function microgenCommand(step) {
  return `docker run --rm --user "$(id -u):$(id -g)" -v "$GENERATED:/generated" ${MICROGEN_IMAGE} ${step} --out /generated`;
}

/** The dataGenerationCommand of a point: microgen's data step with the point's arguments. */
function dataCommand(args) {
  return microgenCommand(`data ${args.map(shellQuote).join(' ')}`);
}

/** The ID of microgen's image, or undefined if Docker cannot say. */
function microgenImageId() {
  try {
    return execFileSync('docker', [ 'image', 'inspect', '--format', '{{.Id}}', MICROGEN_IMAGE ], { encoding: 'utf8' }).trim();
  } catch {
    return undefined;
  }
}

// ----- the experiment's combinations -----

/**
 * The combinations, by their `alg` value: { alg: { id, name, config } }. The experiment has one factor, `alg`, so
 * combination i is the i-th value; each combination's config must name that value's engine config.
 */
function readCombinations(experiment) {
  const { factors } = JSON.parse(fs.readFileSync(Path.join(experiment, 'jbr-combinations.json'), 'utf8'));
  if (Object.keys(factors).length !== 1 || !Array.isArray(factors.alg)) {
    throw new Error('jbr-combinations.json must have the one factor alg');
  }
  const combinations = {};
  for (const [ id, alg ] of factors.alg.entries()) {
    const name = `combination_${id}`;
    const config = Path.join(experiment, 'combinations', name, EXPERIMENT_CONFIG);
    if (!fs.existsSync(config)) {
      throw new Error(`No ${Path.relative(experiment, config)}: run npm run jbr -- generate-combinations first`);
    }
    const client = JSON.parse(fs.readFileSync(config, 'utf8')).hookSparqlEndpoint?.configClient ?? '';
    if (!client.endsWith(`config-client-${alg}.json`)) {
      throw new Error(`${Path.relative(experiment, config)} runs ${client}, not ${alg}'s config: ` +
        'run npm run jbr -- generate-combinations again');
    }
    combinations[alg] = { id, name, config };
  }
  return combinations;
}

function setPath(object, path, value) {
  const keys = path.split('.');
  let target = object;
  for (const key of keys.slice(0, -1)) {
    target = target[key] ??= {};
  }
  target[keys.at(-1)] = value;
}

/** Every combination's config with the point's data command and settings. Returns how to undo it. */
function applyPoint(combinations, command, settings) {
  const originals = [];
  try {
    for (const { config } of Object.values(combinations)) {
      const text = fs.readFileSync(config, 'utf8');
      originals.push([ config, text ]);
      const json = JSON.parse(text);
      json.dataGenerationCommand = command;
      for (const [ path, value ] of Object.entries(settings)) {
        setPath(json, path, value);
      }
      fs.writeFileSync(config, `${JSON.stringify(json, null, 2)}\n`);
    }
  } catch (error) {
    restore(originals);
    throw error;
  }
  return () => restore(originals);
}

function restore(originals) {
  for (const [ file, text ] of originals) {
    fs.writeFileSync(file, text);
  }
}

// ----- results -----

function parseCsvLine(line, separator) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === separator) {
      out.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

function readCsv(file, separator) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0);
  if (lines.length === 0) {
    return [];
  }
  const header = parseCsvLine(lines[0], separator);
  return lines.slice(1).map(line => Object.fromEntries(parseCsvLine(line, separator).map((v, i) => [ header[i], v ])));
}

function median(values) {
  const sorted = [ ...values ].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return undefined;
  }
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Per arm: its executions, those with an error, those incomplete against the reference, those at the query
 * timeout, and the median time and results of the complete ones. Over all: whether every execution of every arm
 * is complete.
 */
function health(target, arms, timeoutMs) {
  const result = { arms: {} };
  for (const alg of arms) {
    const file = Path.join(target, alg, 'query-executions.csv');
    const rows = fs.existsSync(file) ? readCsv(file, ';') : [];
    const errors = rows.filter(r => r.error === 'true');
    const incomplete = rows.filter(r => r.complete === 'false');
    const atTimeout = rows.filter(r => Number(r.time) >= AT_TIMEOUT * timeoutMs);
    const failed = rows.filter(r => r.error === 'true' || r.complete === 'false' || Number(r.time) >= AT_TIMEOUT * timeoutMs);
    const ok = rows.filter(r => !failed.includes(r));
    result.arms[alg] = {
      executions: rows.length,
      errors: errors.length,
      incomplete: incomplete.length,
      atTimeout: atTimeout.length,
      failed: failed.length,
      medianTimeMs: median(ok.map(r => Number(r.time))),
      medianResults: median(ok.map(r => Number(r.results))),
      medianHttpRequests: median(ok.map(r => Number(r.httpRequests))),
    };
  }
  const all = Object.values(result.arms);
  result.ok = all.length > 0 && all.every(a => a.executions > 0 && a.failed === 0);
  return result;
}

/** The ID of the engine image the client Dockerfile builds on, or undefined if Docker cannot say. */
function engineImage(experiment, combinations) {
  const first = Object.values(combinations)[0];
  const dockerfile = JSON.parse(fs.readFileSync(first.config, 'utf8')).hookSparqlEndpoint?.dockerfileClient;
  const path = dockerfile && Path.resolve(experiment, dockerfile);
  const from = path && fs.existsSync(path) ? /^FROM\s+(\S+)/mu.exec(fs.readFileSync(path, 'utf8'))?.[1] : undefined;
  if (!from) {
    return {};
  }
  try {
    return { image: from, id: execFileSync('docker', [ 'image', 'inspect', '--format', '{{.Id}}', from ], { encoding: 'utf8' }).trim() };
  } catch {
    return { image: from, id: undefined };
  }
}

/** The complete points: results/<label>/ with its summary. */
function completedRuns(experiment) {
  const dir = Path.join(experiment, RESULTS);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir)
    .filter(name => !KEPT_ASIDE.test(name) && fs.existsSync(Path.join(dir, name, SUMMARY)))
    .map(name => ({ label: name, summary: JSON.parse(fs.readFileSync(Path.join(dir, name, SUMMARY), 'utf8')) }));
}

/** Problems when an image differs from the one the complete points ran on. */
function imageProblems(runs, engine, generatorId, microgenId) {
  const problems = [];
  const microgens = new Set(runs.map(r => r.summary.microgenImageId).filter(Boolean));
  if (microgenId && microgens.size > 0 && !microgens.has(microgenId)) {
    problems.push(`${MICROGEN_IMAGE} is ${microgenId}, the complete points were generated by ${[ ...microgens ].join(', ')}`);
  }
  const engines = new Set(runs.map(r => r.summary.engineImageId).filter(Boolean));
  if (engine.id && engines.size > 0 && !engines.has(engine.id)) {
    problems.push(`${engine.image} is ${engine.id}, the complete points ran on ${[ ...engines ].join(', ')}`);
  }
  const generators = new Set(runs.map(r => r.summary.generatorImageId).filter(Boolean));
  if (generatorId && generators.size > 0 && !generators.has(generatorId)) {
    problems.push(`the generator image is ${generatorId}, the complete points were generated by ${[ ...generators ].join(', ')}`);
  }
  return problems;
}

function outputEmpty(dir) {
  return !fs.existsSync(dir) || fs.readdirSync(dir).every(name => name === '.keep');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

/** Moves a combination's output to `to`, leaving the output directory empty but for jbr's .keep. */
function moveOutput(output, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(output).filter(n => n !== '.keep')) {
    fs.renameSync(Path.join(output, name), Path.join(to, name));
  }
}

function sameArgs(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
}

// ----- running -----

function jbr(experiment, args) {
  const [ command, ...base ] = JBR;
  console.log(`\n$ ${[ command, ...base, ...args ].join(' ')}`);
  return new Promise((resolve, reject) => {
    // jbr gets Ctrl+C too (same process group) and cleans up its containers itself
    const child = spawn(command, [ ...base, ...args ], { cwd: experiment, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 ?
      resolve() :
      reject(new Error(`${[ command, ...base, ...args ].join(' ')} failed (${signal ?? `exit code ${code}`})`)));
  });
}

async function runPoint(experiment, combinations, point, options, interrupted) {
  const arms = options.arms ? point.arms.filter(a => options.arms.includes(a)) : point.arms;
  if (arms.length === 0) {
    console.log(`\n=== ${point.label}: none of --arms is among its arms (${point.arms.join(', ')}), skipped`);
    return;
  }
  const partial = arms.length < point.arms.length;
  const label = partial ? `${point.label}.partial` : point.label;
  const target = Path.join(experiment, RESULTS, label);
  if (fs.existsSync(Path.join(target, SUMMARY)) && !options.force && !partial) {
    console.log(`\n=== ${point.label}: done, skipped (--force redoes it)`);
    return;
  }
  if (fs.existsSync(target)) {
    const kept = `${target}.replaced-${timestamp()}`;
    fs.renameSync(target, kept);
    console.log(`Moved the earlier ${Path.relative(experiment, target)} to ${Path.basename(kept)}`);
  }
  const missing = arms.filter(alg => !combinations[alg]);
  if (missing.length > 0) {
    throw new Error(`${point.label}: the experiment has no combination for ${missing.join(', ')}`);
  }
  // Before generating: the run must not mix with an earlier one's output
  const busy = arms.map(alg => Path.join(experiment, 'combinations', combinations[alg].name, 'output'))
    .filter(dir => !outputEmpty(dir));
  if (busy.length > 0) {
    throw new Error(`${busy.map(dir => Path.relative(experiment, dir)).join(', ')} not empty; move the contents ` +
      'away, they would be mixed with this run\'s');
  }
  const runs = completedRuns(experiment).filter(run => run.label !== point.label);
  const engine = engineImage(experiment, combinations);
  const microgenId = microgenImageId();
  const early = imageProblems(runs, engine, undefined, microgenId);
  if (early.length > 0 && !options.ignoreChecks) {
    throw new Error(`${point.label}:\n  ${early.join('\n  ')}\nRedo the complete points with --force, or pass --ignore-checks`);
  }

  console.log(`\n=== ${point.label} (${point.block}): ${arms.join(', ')}${partial ? ' (partial)' : ''}`);
  const command = dataCommand(point.args);
  const generated = Path.join(experiment, 'generated');
  const undo = applyPoint(combinations, command, point.settings);
  const started = new Date().toISOString();
  let marker;
  let spec;
  let failure;
  const ran = [];
  try {
    await jbr(experiment, [ 'prepare', '-f' ]);
    marker = JSON.parse(fs.readFileSync(Path.join(generated, MARKER), 'utf8'));
    spec = JSON.parse(fs.readFileSync(Path.join(generated, 'benchmark', 'micro-point.json'), 'utf8'));
    if (marker.dataGenerationCommand !== command || !sameArgs(spec.command, point.args)) {
      throw new Error(`${point.label}: generated/ holds another point (${(spec.command ?? []).join(' ')}), not ` +
        `${point.args.join(' ')}`);
    }
    const generatorProblems = imageProblems(runs, {}, marker.generatorImageId, microgenId);
    if (generatorProblems.length > 0 && !options.ignoreChecks) {
      throw new Error(`${point.label}:\n  ${generatorProblems.join('\n  ')}\nRedo the complete points with --force, ` +
        'or pass --ignore-checks');
    }
    for (const alg of arms) {
      if (interrupted()) {
        throw new Error('Interrupted');
      }
      ran.push(alg);
      await jbr(experiment, [ 'run', '-c', String(combinations[alg].id) ]);
    }
  } catch (error) {
    failure = error;
  } finally {
    undo();
  }

  // Keep what ran, also when it failed: as results/<label>.failed-<time>/ then
  const kept = failure ? `${target}.failed-${timestamp()}` : target;
  for (const alg of ran) {
    const { name, config } = combinations[alg];
    moveOutput(Path.join(experiment, 'combinations', name, 'output'), Path.join(kept, alg));
    fs.copyFileSync(config, Path.join(kept, alg, EXPERIMENT_CONFIG));
  }
  fs.mkdirSync(kept, { recursive: true });
  const copies = [
    [ MARKER, MARKER ],
    [ 'benchmark/micro.json', 'micro.json' ],
    [ 'benchmark/micro-point.json', 'micro-point.json' ],
    [ 'benchmark/publishers.json', 'publishers.json' ],
    [ 'benchmark/workload/q01/instance_0/plain.sparql', 'query.sparql' ],
    [ 'benchmark/workload/q01/instance_0/seeds.txt', 'seeds.txt' ],
    [ 'logs', 'generation-logs' ],
  ];
  for (const [ from, to ] of copies) {
    if (fs.existsSync(Path.join(generated, from))) {
      fs.cpSync(Path.join(generated, from), Path.join(kept, to), { recursive: true });
    }
  }
  if (failure) {
    fs.writeFileSync(Path.join(kept, 'failure.txt'), `${failure.stack ?? failure}\n`);
    throw Object.assign(failure, { kept });
  }

  const timeoutMs = JSON.parse(fs.readFileSync(combinations[arms[0]].config, 'utf8')).hookSparqlEndpoint.queryTimeout * 1000;
  const pointHealth = health(target, arms, timeoutMs);
  fs.writeFileSync(Path.join(target, HEALTH), `${JSON.stringify(pointHealth, null, 2)}\n`);
  const micro = fs.existsSync(Path.join(target, 'micro.json')) ?
    JSON.parse(fs.readFileSync(Path.join(target, 'micro.json'), 'utf8')) :
    {};
  // The summary last: it marks the directory complete
  fs.writeFileSync(Path.join(target, SUMMARY), `${JSON.stringify({
    label: point.label,
    block: point.block,
    args: point.args,
    arms,
    partial,
    settings: point.settings,
    dataGenerationCommand: command,
    answers: micro.answers,
    triples: micro.triples,
    documents: micro.documents,
    relevantShare: micro.relevantShare,
    generatorImageId: marker.generatorImageId,
    microgenImage: MICROGEN_IMAGE,
    microgenImageId: microgenId,
    engineImage: engine.image,
    engineImageId: engine.id,
    startedAt: started,
    finishedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  const lines = Object.entries(pointHealth.arms).map(([ alg, h ]) =>
    `  ${alg}: ${h.executions - h.failed}/${h.executions} complete, median ${h.medianTimeMs ?? '-'} ms`);
  console.log(`=== ${point.label}: ${micro.answers} answers; results in ${Path.relative(experiment, target)}\n${lines.join('\n')}`);
}

// ----- the commands -----

function printList(experiment, points) {
  const done = new Set(completedRuns(experiment).filter(r => !r.summary.partial).map(r => r.label));
  for (const p of points) {
    console.log(`${done.has(p.label) ? 'done   ' : 'pending'} ${p.label.padEnd(30)} ${p.arms.join(',').padEnd(60)} ${p.args.join(' ')}`);
  }
  const blocks = [ ...new Set(points.map(p => p.block)) ];
  console.log(`\n${points.length} points (${blocks.map(b => `${points.filter(p => p.block === b).length} ${b}`).join(', ')}), ` +
    `${points.filter(p => done.has(p.label)).length} done; ${points.reduce((n, p) => n + p.arms.length, 0)} runs of (point, arm)`);
}

function printStatus(experiment, points) {
  const runs = new Map(completedRuns(experiment).map(r => [ r.label, r ]));
  let done = 0;
  for (const p of points) {
    const run = runs.get(p.label);
    if (!run) {
      continue;
    }
    done++;
    const h = JSON.parse(fs.readFileSync(Path.join(experiment, RESULTS, p.label, HEALTH), 'utf8'));
    const arms = Object.entries(h.arms).map(([ alg, a ]) =>
      `${alg} ${a.failed ? `${a.failed}/${a.executions} FAILED` : `${a.medianTimeMs} ms`}`);
    console.log(`${h.ok ? 'ok    ' : 'FAILED'} ${p.label.padEnd(30)} ${String(run.summary.answers).padStart(6)} answers  ${arms.join('; ')}`);
  }
  console.log(`\n${done} of ${points.length} points done`);
}

function parseArgs(argv) {
  const options = { blocks: [], points: [], arms: undefined, force: false, keepGoing: false, ignoreChecks: false };
  const list = value => value.split(',').map(v => v.trim()).filter(Boolean);
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`${arg} needs a value`);
      }
      return argv[++i];
    };
    if (arg === '--block') {
      options.blocks.push(...list(value()));
    } else if (arg === '--point') {
      options.points.push(...list(value()));
    } else if (arg === '--arms') {
      options.arms = [ ...options.arms ?? [], ...list(value()) ];
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--keep-going') {
      options.keepGoing = true;
    } else if (arg === '--ignore-checks') {
      options.ignoreChecks = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option ${arg}`);
    } else {
      rest.push(arg);
    }
  }
  return { command: rest[0], options };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (![ 'list', 'run', 'status' ].includes(command)) {
    console.error('Usage: npm run points -- <list|run|status> [--block b2,b3] [--point <label>] [--arms <alg,...>] ' +
      '[--force] [--keep-going] [--ignore-checks]');
    process.exit(2);
  }
  const points = selectPoints(loadPoints(EXPERIMENT, options.blocks), options.points);
  if (command === 'list') {
    printList(EXPERIMENT, points);
    return;
  }
  if (command === 'status') {
    printStatus(EXPERIMENT, points);
    return;
  }
  const combinations = readCombinations(EXPERIMENT);
  let interrupted = false;
  process.on('SIGINT', () => {
    interrupted = true;
  });
  const failed = [];
  for (const point of points) {
    if (interrupted) {
      break;
    }
    try {
      await runPoint(EXPERIMENT, combinations, point, options, () => interrupted);
    } catch (error) {
      console.error(`\n=== ${point.label} FAILED: ${error.message}${error.kept ? `\nWhat ran is in ${Path.relative(EXPERIMENT, error.kept)}` : ''}`);
      failed.push(point.label);
      if (!options.keepGoing || interrupted) {
        process.exit(1);
      }
    }
  }
  if (failed.length > 0) {
    console.error(`\nFailed points: ${failed.join(', ')}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.stack ?? error);
    process.exit(1);
  });
}

module.exports = { dataCommand, microgenCommand, shellQuote, selectPoints, health, parseArgs, imageProblems, sameArgs, readCsv };
