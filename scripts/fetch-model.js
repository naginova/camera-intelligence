// Downloads the COCO-SSD person-detection model so the console works without internet access.
// Usage: npm run fetch-model            (lite_mobilenet_v2, fast — default)
//        npm run fetch-model -- mobilenet_v2   (larger, more accurate)
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASES = { lite_mobilenet_v2: 'ssdlite_mobilenet_v2', mobilenet_v2: 'ssd_mobilenet_v2' };
const base = process.argv[2] || 'lite_mobilenet_v2';
if (!BASES[base]) {
  console.error(`Unknown model "${base}". Choose one of: ${Object.keys(BASES).join(', ')}`);
  process.exit(1);
}

const remote = `https://storage.googleapis.com/tfjs-models/savedmodel/${BASES[base]}/`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'public', 'models', 'coco-ssd');

async function download(name) {
  const res = await fetch(remote + name);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(path.join(target, name), bytes);
  console.log(`  ${name} (${(bytes.length / 1024).toFixed(0)} KB)`);
  return bytes;
}

await fs.rm(target, { recursive: true, force: true });
await fs.mkdir(target, { recursive: true });
console.log(`Downloading ${base} model to ${path.relative(root, target)}`);

const manifest = JSON.parse((await download('model.json')).toString('utf8'));
const shards = manifest.weightsManifest.flatMap((group) => group.paths);
for (const shard of shards) await download(shard);

console.log('Done. The console will now load the model locally.');
