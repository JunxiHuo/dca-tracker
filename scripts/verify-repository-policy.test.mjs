import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceViolations, migrationViolations } from './verify-repository-policy.mjs';

test('requires the decorative icon entry point even for re-exports and lazy imports', () => {
  for (const code of [
    `import { Plus } from 'lucide-react';`,
    `export * from "lucide-react";`,
    `const icon = import('lucide-react/dist/icons/plus');`,
    `const icon = require('lucide-react');`,
  ]) assert.equal(sourceViolations('src/app/demo.tsx', code).length, 1, code);
  assert.deepEqual(sourceViolations('src/app/demo.tsx', `import { Plus } from '@/components/icons';`), []);
  assert.deepEqual(sourceViolations('src/components/icons.tsx', `import type { LucideProps } from 'lucide-react';`), []);
});

test('calc admits only pure runtime modules and its existing type-only dependencies', () => {
  const file = 'src/lib/calc/demo.ts';
  assert.deepEqual(sourceViolations(file, `import { isoDateInNewYork } from '../nyse-calendar.ts';`), []);
  assert.deepEqual(sourceViolations(file, `import type { PriceMap } from '@/lib/priceBackfill';`), []);
  for (const code of [
    `import { useState } from 'react';`,
    `import type { PriceMap } from '@/hooks/useDailyPrices';`,
    `import { supabase } from '../supabase';`,
    `export { load } from '@/lib/prices';`,
    `const request = fetch('/prices');`,
    `const source = globalThis.localStorage;`,
    `export const load = (name: string) => import(name);`,
  ]) assert.equal(sourceViolations(file, code).length, 1, code);
  assert.equal(sourceViolations('src/lib/symbols.ts', `import { supabase } from './supabase';`).length, 1);
});

test('forbids generics on the shared client, including aliases', () => {
  const file = 'src/lib/supabase.ts';
  const declaration = `import { createClient as create } from '@supabase/supabase-js';`;
  assert.deepEqual(sourceViolations(file, `${declaration} const supabase = create(url, key);`), []);
  assert.equal(sourceViolations(file, `${declaration} const supabase = create<Database>(url, key);`).length, 1);
  assert.equal(sourceViolations(file, `import * as sb from '@supabase/supabase-js'; sb.createClient<Database>(url, key);`).length, 1);
});

test('append-only comparison rejects edits, deletions, renames and backfilled numbers', () => {
  const base = new Map([['0001_original.sql', 'old'], ['0002_duplicate_a.sql', 'same'], ['0002_duplicate_b.sql', 'same']]);
  assert.deepEqual(migrationViolations(base, new Map([...base, ['0003_append.sql', 'new']])), []);
  for (const head of [
    new Map([...base, ['0001_original.sql', 'modified']]),
    new Map([...base].slice(1)),
    new Map([...Array.from(base).slice(1), ['0003_renamed.sql', 'old']]),
    new Map([...base, ['0002_added.sql', 'new']]),
    new Map([...base, ['other.sql', 'new']]),
  ]) assert.equal(migrationViolations(base, head).length, 1);
});
