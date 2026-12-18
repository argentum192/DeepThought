import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = path.resolve(root, 'dist');
if (path.dirname(destination) !== path.resolve(root) || path.basename(destination) !== 'dist')
  throw new Error('Invalid build directory');
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
// Copy only runtime files. Credentials, documents, backups and tests stay outside the extension.
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(path.join(root, 'src'), path.join(destination, 'src'), { recursive: true });
await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

async function assertCleanBuild(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relative = path.relative(destination, fullPath).replaceAll('\\', '/');
    if (/(?:^|\/)(?:tests|文档)(?:\/|$)/.test(relative) || /\.(?:env|pem|crx)$/i.test(entry.name)) {
      throw new Error(`Unsafe file or directory detected in build output: ${relative}`);
    }
    if (entry.isDirectory()) await assertCleanBuild(fullPath);
  }
}

await assertCleanBuild(destination);
console.log(`Built extension ${manifest.version}: ${destination}`);
