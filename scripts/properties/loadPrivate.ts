// Bundles a source file in memory and exposes named top-level bindings, so the
// properties can call helpers that production code keeps private. The source is
// not modified. `esbuild` ships with Vite.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '../..');

export async function loadPrivate(file: string, names: string[]): Promise<Record<string, any>> {
  const path = resolve(root, file);
  const result = await build({
    stdin: {
      contents: `${readFileSync(path, 'utf8')}\nexport const __private = { ${names.join(', ')} };`,
      resolveDir: dirname(path),
      sourcefile: path,
      loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
    },
    alias: { '@': resolve(root, 'src') },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'error',
    define: { 'import.meta.env': '{}' },
  });
  const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
  return (await import(`data:text/javascript;base64,${code}`)).__private;
}
