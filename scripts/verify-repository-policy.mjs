import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const pureHelpers = new Set(['src/data/qqqm-goal-model', 'src/lib/nyse-calendar', 'src/lib/symbols']);
const typeEdges = new Set(['src/lib/database.types', 'src/lib/priceBackfill']);
const ioGlobals = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'document', 'localStorage', 'sessionStorage', 'indexedDB']);
const withoutExtension = (path) => path.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, '');
const isPureFile = (path) => path.startsWith('src/lib/calc/') || pureHelpers.has(path);
const sourcePath = (file, specifier) => withoutExtension(specifier.startsWith('@/')
  ? `src/${specifier.slice(2)}`
  : specifier.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), specifier)) : specifier);

export function sourceViolations(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const diagnostics = [];
  const report = (node, message) => diagnostics.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${message}`);
  const pure = isPureFile(withoutExtension(file));
  const client = file === 'src/lib/supabase.ts';
  const createClient = new Set();
  const supabaseNamespaces = new Set();
  const checkModule = (node, specifier, typeOnly = false) => {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      if (pure && !typeOnly) report(node, 'Calc runtime dependencies must be static and pure');
      return;
    }
    const pkg = specifier.text;
    if (/^lucide-react(?:\/|$)/.test(pkg) && file !== 'src/components/icons.tsx') {
      report(node, 'Import icons from src/components/icons.tsx');
    }
    const target = sourcePath(file, pkg);
    if (pure && !isPureFile(target) && !(typeOnly && typeEdges.has(target))) {
      report(node, `Calc dependency outside pure modules: ${pkg}`);
    }
  };

  if (client) {
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== '@supabase/supabase-js') continue;
      const binding = node.importClause?.namedBindings;
      if (binding && ts.isNamespaceImport(binding)) supabaseNamespaces.add(binding.name.text);
      if (binding && ts.isNamedImports(binding)) {
        for (const { propertyName, name } of binding.elements) {
          if ((propertyName ?? name).text === 'createClient') createClient.add(name.text);
        }
      }
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      checkModule(node, node.moduleSpecifier, node.importClause?.isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      checkModule(node, node.moduleSpecifier, node.isTypeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      checkModule(node, node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      checkModule(node, node.argument.literal, true);
    } else if (ts.isCallExpression(node)) {
      const { expression } = node;
      if (expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression) && expression.text === 'require')) {
        checkModule(node, node.arguments[0]);
      }
      if (client && node.typeArguments?.length && (
        (ts.isIdentifier(expression) && createClient.has(expression.text)) ||
        (ts.isPropertyAccessExpression(expression) && expression.name.text === 'createClient' &&
          ts.isIdentifier(expression.expression) && supabaseNamespaces.has(expression.expression.text))
      )) report(node, 'Keep the shared Supabase createClient call unparameterized');
    } else if (pure && ts.isIdentifier(node) && ioGlobals.has(node.text)) {
      report(node, `Use injected data instead of I/O in calc: ${node.text}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return diagnostics;
}

const migrationFilename = /^(\d{4})_.+\.sql$/;
export function migrationViolations(base, head) {
  const issues = [];
  const latest = Math.max(0, ...[...base.keys()].map((path) => Number(migrationFilename.exec(path)?.[1] ?? 0)));
  for (const [file, blob] of base) {
    if (head.get(file) !== blob) issues.push(`Historical migration changed or missing: ${file}`);
  }
  for (const file of head.keys()) {
    if (base.has(file)) continue;
    const match = migrationFilename.exec(file);
    if (!match || Number(match[1]) <= latest) issues.push(`New migration must be numbered after ${latest}: ${file}`);
  }
  return issues;
}

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
function migrationsAt(commit) {
  const prefix = 'supabase/migrations/';
  const output = git('ls-tree', '-rz', '--full-tree', commit, '--', prefix);
  return new Map(output.split('\0').filter(Boolean).map((entry) => {
    const [metadata, path] = entry.split('\t');
    return [path.slice(prefix.length), metadata];
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--base' || !/^[a-f0-9]{40}$/.test(args[1]))) {
    throw new Error('Usage: node scripts/verify-repository-policy.mjs [--base <base commit SHA>]');
  }
  const failures = readdirSync(resolve(root, 'src'), { recursive: true })
    .map((path) => `src/${path}`)
    .filter((path) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path))
    .flatMap((file) => sourceViolations(file, readFileSync(resolve(root, file), 'utf8')));
  if (args.length) failures.push(...migrationViolations(migrationsAt(args[1]), migrationsAt('HEAD')));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else console.log(`Repository policy passed${args.length ? ' (including migration history)' : ''}`);
}
