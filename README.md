# Micro-benchmarks: composite sources on synthetic data

The micro-benchmarks of part B of the evaluation plan (`EVALUATION-PLAN.md` in `experiments-micro-benchmarks`), as a
[jbr](https://github.com/rubensworks/jbr.js) experiment of type `fedshop-discovery`
(`@rubeneschauzier/jbr-experiment-fedshop-discovery`, 0.4.0 or later). The data and the query are synthetic: the
generator `microgen` writes one point (pods, query and reference answer), and the experiment serves it as FedShop is
served (Solid server, Virtuoso endpoints, counting proxy) and runs the query with jbr.

## Requirements

* [Node.js](https://nodejs.org/en/), Docker and Python 3 (`microgen` only uses the standard library).
* `experiments-micro-benchmarks` checked out next to this directory: the generation commands run
  `../experiments-micro-benchmarks/microgen`.

## Usage

```bash
npm install
npm run jbr -- generate-combinations
npm run jbr -- prepare          # generates the point once; the combinations share it
npm run jbr -- run              # or: npm run jbr -- run -c <combination>
```

## Running the plan

`scripts/run-points.js` runs the points of part B one after the other, each with only the arms its block compares.
The points and arms come from microgen (`python3 -m microgen points`, `microgen/plan.py`), so the plan is in one place:

```bash
npm run points -- list                          # every point, its arms and data arguments, done or pending
npm run points -- run --block b2                # B2's points (comma-separated or repeated: --block b2,b3)
npm run points -- run --point b2-join-0.01      # one point
npm run points -- status                        # the complete points: answers, and per arm failures or median time
setsid nohup npm run points -- run --keep-going > results/run.log 2>&1 < /dev/null &   # everything, detached
```

Per point it sets `dataGenerationCommand` in every combination's `jbr-experiment.json` (undone afterwards) with the
point's settings, runs `jbr prepare -f` (generates the point once, rebuilds the client images) and checks that
`generated/` holds this point, then `jbr run -c <id>` per arm. Each arm's output moves to `results/<label>/<alg>/`,
next to `micro.json`, `micro-point.json`, `publishers.json`, the query, the seeds, the generation logs and
`health.json` (per arm: executions, errors, incomplete, at the timeout, median time). `point.json` is written last:
a directory without it is incomplete, and complete points are skipped, so a stopped run continues where it
stopped.

* `--arms <alg,...>` runs only some arms (a smoke test); the result goes to `results/<label>.partial/` and the point
  stays pending.
* `--force` redoes complete points; the earlier results move to `results/<label>.replaced-<time>/`.
* `--keep-going` goes on after a failed point; what ran is in `results/<label>.failed-<time>/` with `failure.txt`.
* Every point must run on the same engine and generator images as the complete points; `--ignore-checks` runs
  anyway.
* The arms' `combinations/*/output/` must be empty: the driver refuses to mix a run with earlier output.

The order is the plan's: B2 (join, constant, mixed), B3, B4a, B4c, B4b, B5. B5 points set `proxyRequestLog`, for when
each pod was found and when its requests went out (`proxy-requests.jsonl` per arm). Size: 148 points, 378 runs of
(point, arm).

## The point

Which point is generated is `dataGenerationCommand` in `jbr-experiment.json.template`: by default B2's middle point,
the join series at σ = 0.01. `workloadGenerationCommand` writes the query of whatever point the data step wrote, so it
never changes. Both run on the host in this directory, with `$GENERATED` set by jbr; their output is in
`generated/logs/data-generation.txt` and `workload-generation.txt`, and `generated/benchmark/micro.json` describes the
point as measured on its files (matches per pattern, answers, triples, relevant share, documents).

To run another point, change the command, run `npm run jbr -- generate-combinations` and prepare with `-f`
(`prepare` refuses to reuse data that another command generated):

```bash
python3 -m microgen data b2 --series constant --sigma 0.1 --out "$GENERATED"   # B2, the constant series
python3 -m microgen data b2 --series mixed --sigma 0.1 --out "$GENERATED"      # B2, the star with an attached join
python3 -m microgen data b3 --hop-share 0.25 --out "$GENERATED"               # B3
```

Sizes are options of the data step (`--pods`, `--subjects`, `--per-document`, `--coverage`, ...), see the README of
`experiments-micro-benchmarks`.

## Configurations

The `alg` factor, in combination order:

| combination | `alg` | configuration | parts |
|---|---|---|---|
| 0 | `derived-pattern-only` | pattern-only: traversal + every triple pattern delegated to the pod's endpoint (the baseline) | B2, B3, B4a, B5 |
| 1 | `derived` | derived full: traversal + composite sources (stars and chains of 2, star-first), whole composites | all |
| 2 | `derived-extended` | derived full + extended blocks | B3 |
| 3 | `derived-bound` | derived full + bound composites (no extended blocks), with the rules on | B4, B5 |
| 4 | `derived-bound-bind-trickling` | as 3, binding trickling seeds as well (a rule off) | B4b |
| 5 | `derived-bound-no-threshold` | as 3, binding however many values are known, in batches of 500 (a rule off) | B4c |

All combinations build on one Dockerfile, `input/dockerfiles/Dockerfile-client`, on the engine image
`rubeneschauzier/comunica-query-sparql-link-traversal-solid-derived-resources:dev`,
and differ only in their engine config, `input/configs/config-client-<alg>.json`. `derived-extended` imports the
engine's `config-fedshop-discovery-adaptive-derived-resources-hybrid-federation-extended.json`, which turns on extended
blocks (`extendBlocks`); unlike the full experiment's `derived-extended-bound` it leaves bound composites off, so that B3 measures
extended blocks alone. The bound arms (3–5) import
`…-hybrid-federation-bound*.json`, which differ only in the composite-source actor's options (`boundComposites`,
`boundCompositeBindTrickling`, `boundCompositeMaxKnownValues`, `boundCompositeBatchSize`). The last column says
which part (EVALUATION-PLAN.md) runs which combinations.

Settings from the plan (B1): 5 measured replications and 1 warm-up. Every pod has an endpoint and is seeded (its
storage root is a source, from the workload's `seeds.txt`), so nothing is discovered.

## Not done yet

* Version control: this directory is not a git repository yet.

## Changes

**2026-12-03: no one-request arm, and string literals sent plain.**
* Removed `derived-bound-no-threshold-one-request` (combination 6 and its engine config): B4c's arms are `derived`,
  `derived-bound` and `derived-bound-no-threshold`, with the batch limit of 500 always on. *Why:* above a few
  thousand values one request measures Virtuoso's limit, not binding: it rejects the request (SP030, too many
  arguments). At n = 5,000 one request failed in 1 of 5 executions and took 31.2 s (median) against 17.3 s for
  batches of 500, which never failed.
* The points must run on an engine that writes `xsd:string` literals plain (`"v1"`, not
  `"v1"^^<http://www.w3.org/2001/XMLSchema#string>`) in the SPARQL it sends. *Why:* Virtuoso stores the data's
  plain literals untyped and matches none of them against an explicitly typed `xsd:string`, although RDF 1.1 makes
  them the same term. Every bound arm sent its values typed and got (almost) no rows: b4c-n500 gave 0 of 500 rows in
  5 of 5 executions, and with the fix 500 of 500. Any query with a string constant was affected in every arm (B2's
  constant series). The fix is in `@comunica/actor-query-serialize-sparql` of the Comunica fork; until the `:dev`
  image is rebuilt from it, the local `:dev` is the earlier image with that file replaced (the earlier one is kept
  as `:dev-before-plain-strings`). The smoke results of B4c from before then are deleted, as is the one-request arm's engine config in the engine repo.

**2026-12-02: a driver for the whole plan, and B4 and B5 points.**
* `scripts/run-points.js` (`npm run points`), with tests (`npm test`). *Why:* the template held one point; a sweep
  must set the point, run only the arms its block needs, and keep each point's output.
* `microgen data b4` (B4a, B4c: `<C> :w ?e` bound into the star; B4b: a trickling seed from pods without an
  endpoint) and `--discovery` (B5: links between the pods, only pod 0 seeded). *Why:* these are the blocks the bound
  arms (3–6) exist for.

**2026-12-01: created with `fedshop-discovery-init` (package 0.4.0).**
* The bound arms of B4 and B5 (combinations 3–6), one engine config each. *Why:* B4 measures binding against whole
  composites and pattern-only, and what each rule prevents with that rule off.
* One Dockerfile for every combination; `derived-extended` differs in its engine config only (`extendBlocks`), instead
  of setting `DERIVED_EXTEND_BLOCKS=1` in a Dockerfile of its own. *Why:* the engine reads it as a config option now.
  This needs an engine image built after that change.
* The arms of part B as combinations (`derived-pattern-only`, `derived`, `derived-extended`) sharing one generated
  point, which `microgen` writes through `dataGenerationCommand` and `workloadGenerationCommand`. *Why:* the
  micro-benchmarks then run with the FedShop experiments' serving, runner and measurements, instead of a separate
  runner.
