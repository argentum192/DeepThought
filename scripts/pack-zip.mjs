import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDistEntries, createZipBuffer } from './pack-crx.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const distDir = path.join(root, 'dist');
const releaseDir = path.join(root, 'release');

const manifest = JSON.parse(await readFile(path.join(distDir, 'manifest.json'), 'utf8'));
const tag = manifest.version_name || `V${manifest.version}`;
const folderPrefix = `DeepThought-${tag}`;
const zipName = `${folderPrefix}-chrome.zip`;
const outPath = path.join(releaseDir, zipName);

const entries = await collectDistEntries(distDir);
const prefixedEntries = entries.map((entry) => ({
  name: `${folderPrefix}/${entry.name}`,
  data: entry.data,
}));
const zipBuffer = createZipBuffer(prefixedEntries);
const sha256 = createHash('sha256').update(zipBuffer).digest('hex');

await mkdir(releaseDir, { recursive: true });
await writeFile(outPath, zipBuffer);
await writeFile(path.join(releaseDir, 'SHA256SUMS.txt'), `${sha256}  ${zipName}\n`, 'utf8');

console.log(
  `Packed release/${zipName} (${zipBuffer.length} bytes, ${prefixedEntries.length} files, sha256: ${sha256})`,
);
