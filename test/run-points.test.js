'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const Path = require('node:path');
const { dataCommand, microgenCommand, selectPoints, health, parseArgs, imageProblems } = require('../scripts/run-points');

test('the data command runs microgen with the point\'s arguments', () => {
  assert.strictEqual(dataCommand([ 'b2', '--series', 'join', '--sigma', '0.01' ]),
    'docker run --rm --user "$(id -u):$(id -g)" -v "$GENERATED:/generated" rubeneschauzier/microgen:dev ' +
    'data b2 --series join --sigma 0.01 --out /generated');
  assert.match(dataCommand([ 'b2', 'a b' ]), / 'a b' --out/u);
});

test('the experiment\'s commands run the same microgen image as the points', () => {
  const template = JSON.parse(fs.readFileSync(Path.join(__dirname, '..', 'jbr-experiment.json.template'), 'utf8'));
  assert.strictEqual(template.dataGenerationCommand, dataCommand([ 'b2', '--series', 'join', '--sigma', '0.01' ]));
  assert.strictEqual(template.workloadGenerationCommand, microgenCommand('workload'));
});

test('points are selected by label', () => {
  const points = [ { label: 'b2-join-1' }, { label: 'b2-join-0.1' } ];
  assert.deepStrictEqual(selectPoints(points, []), points);
  assert.deepStrictEqual(selectPoints(points, [ 'b2-join-0.1' ]), [ points[1] ]);
  assert.throws(() => selectPoints(points, [ 'b9' ]), /Unknown points/u);
});

test('options', () => {
  const { command, options } = parseArgs([ 'run', '--block', 'b2,b3', '--block', 'b4a', '--arms', 'derived', '--force' ]);
  assert.strictEqual(command, 'run');
  assert.deepStrictEqual(options.blocks, [ 'b2', 'b3', 'b4a' ]);
  assert.deepStrictEqual(options.arms, [ 'derived' ]);
  assert.ok(options.force);
  assert.throws(() => parseArgs([ 'run', '--bogus' ]), /Unknown option/u);
});

test('health counts failed executions per arm', () => {
  const dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'run-points-'));
  try {
    fs.mkdirSync(Path.join(dir, 'derived'));
    fs.writeFileSync(Path.join(dir, 'derived', 'query-executions.csv'),
      'name;id;error;complete;time;results;httpRequests\nq01;0;false;true;1000;5;10\nq01;0;false;true;3000;5;12\nq01;0;false;false;179000;3;9\n');
    const h = health(dir, [ 'derived', 'derived-pattern-only' ], 180000);
    assert.deepStrictEqual(h.arms.derived, {
      executions: 3, errors: 0, incomplete: 1, atTimeout: 1, failed: 1,
      medianTimeMs: 2000, medianResults: 5, medianHttpRequests: 11,
    });
    assert.strictEqual(h.arms['derived-pattern-only'].executions, 0);
    assert.strictEqual(h.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a point must run on the complete points\' images', () => {
  const runs = [ { summary: { engineImageId: 'sha256:a', generatorImageId: 'sha256:g' } } ];
  assert.deepStrictEqual(imageProblems(runs, { image: 'engine', id: 'sha256:a' }, 'sha256:g'), []);
  assert.strictEqual(imageProblems(runs, { image: 'engine', id: 'sha256:b' }).length, 1);
  assert.strictEqual(imageProblems(runs, {}, 'sha256:h').length, 1);
  assert.deepStrictEqual(imageProblems([], { image: 'engine', id: 'sha256:b' }, 'sha256:h'), []);
  const microgen = [ { summary: { microgenImageId: 'sha256:m' } } ];
  assert.deepStrictEqual(imageProblems(microgen, {}, undefined, 'sha256:m'), []);
  assert.strictEqual(imageProblems(microgen, {}, undefined, 'sha256:n').length, 1);
});
