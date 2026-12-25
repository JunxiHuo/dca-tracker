// Shared runner for the fast-check property scripts (`npm run test:properties`).
//
// PROPERTY_RUNS sets runs per property (default 100, the CI value; use 10000
// for a local soak). PROPERTY_SEED replays a failure: every failure prints the
// seed and path to pass back in.
//
// `knownBug` records a reproduced defect that is not fixed yet. It asserts the
// invariant still FAILS on the recorded counterexample, so the suite stays green
// while the bug is open and turns red the moment the bug is fixed, telling
// whoever fixed it to move the case into `property`.
import fc from 'fast-check';

const numRuns = Number(process.env.PROPERTY_RUNS ?? 100);
const seedEnv = process.env.PROPERTY_SEED;
const seed = seedEnv === undefined ? undefined : Number(seedEnv);
const pathEnv = process.env.PROPERTY_PATH;

let failures = 0;
let passed = 0;
let suite = '';

export { fc };

export function describe(name: string): void {
  suite = name;
  console.log(`\n${name}`);
}

export function property<Ts extends [unknown, ...unknown[]]>(
  name: string,
  arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
  predicate: (...args: Ts) => boolean | void,
  /** Caps the runs of a slow check, for example one that opens a database session. */
  maxRuns = Infinity,
): void {
  const result = fc.check(fc.property(...arbitraries, predicate), {
    numRuns: Math.min(numRuns, maxRuns),
    seed,
    path: pathEnv,
    endOnFailure: false,
  });
  report(name, result);
}

/** `property` for code that returns a promise. */
export async function asyncProperty<Ts extends [unknown, ...unknown[]]>(
  name: string,
  arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
  predicate: (...args: Ts) => Promise<boolean | void>,
): Promise<void> {
  report(name, await fc.check(fc.asyncProperty(...arbitraries, predicate), {
    numRuns, seed, path: pathEnv, endOnFailure: false,
  }));
}

function report<Ts>(name: string, result: fc.RunDetails<Ts>): void {
  if (result.failed) {
    failures += 1;
    console.error(`  ✗ ${name}`);
    console.error(fc.defaultReportMessage(result));
    console.error(`    replay: PROPERTY_SEED=${result.seed} PROPERTY_PATH=${result.counterexamplePath} (${suite})`);
  } else {
    passed += 1;
    console.log(`  ✓ ${name} (${result.numRuns} runs)`);
  }
}

/**
 * Checks every element of a finite domain. When the domain is all inputs the
 * code can see, a pass is a proof by exhaustion rather than a sample.
 */
export function exhaustive<T>(name: string, domain: Iterable<T>, predicate: (input: T) => boolean): void {
  let cases = 0;
  for (const input of domain) {
    cases += 1;
    if (predicate(input)) continue;
    failures += 1;
    console.error(`  ✗ ${name}\n    counterexample: ${JSON.stringify(input)}`);
    return;
  }
  if (cases === 0) {
    failures += 1;
    console.error(`  ✗ ${name}\n    empty domain`);
    return;
  }
  passed += 1;
  console.log(`  ✓ ${name} (all ${cases} cases)`);
}

/** A fixed-input check that must hold, for regressions that need no generator. */
export function example(name: string, predicate: () => boolean | void): void {
  try {
    const ok = predicate();
    if (ok === false) throw new Error('predicate returned false');
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  ✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Records an open, reproduced defect. `holds` states the invariant as it should
 * be; it must currently return false (or throw) on `counterexample`.
 */
export function knownBug<T>(
  name: string,
  ref: string,
  counterexample: T,
  holds: (input: T) => boolean,
): void {
  let stillBroken: boolean;
  try {
    stillBroken = !holds(counterexample);
  } catch {
    stillBroken = true;
  }
  if (stillBroken) {
    passed += 1;
    console.log(`  ⚠ known bug, still open: ${name} [${ref}]`);
  } else {
    failures += 1;
    console.error(`  ✗ known bug now passes: ${name} [${ref}]\n    The fix landed: turn this into a property() and drop the knownBug entry.`);
  }
}

export function finish(): void {
  console.log(`\n${passed} passed, ${failures} failed (PROPERTY_RUNS=${numRuns}${seed === undefined ? '' : `, PROPERTY_SEED=${seed}`})`);
  if (failures > 0) process.exit(1);
}
