// Downloads the COCO-SSD person-detection model so the console works without internet access.
// Usage: npm run fetch-model                   (lite_mobilenet_v2, fast — default)
//        npm run fetch-model -- mobilenet_v2   (larger, more accurate)
//
// The existing model is only replaced after every file has downloaded successfully.
// Behind a corporate proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 (Node.js 24+).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASES = { lite_mobilenet_v2: 'ssdlite_mobilenet_v2', mobilenet_v2: 'ssd_mobilenet_v2' };
const ATTEMPTS = 4;
const TIMEOUT_MS = 60000;

const base = process.argv[2] || 'lite_mobilenet_v2';
if (!BASES[base]) {
  console.error(`Unknown model "${base}". Choose one of: ${Object.keys(BASES).join(', ')}`);
  process.exit(1);
}

const remote = `https://storage.googleapis.com/tfjs-models/savedmodel/${BASES[base]}/`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'public', 'models', 'coco-ssd');
const staging = `${target}.download`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function download(name) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(remote + name, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      await fs.writeFile(path.join(staging, name), bytes);
      console.log(`  ${name} (${(bytes.length / 1024).toFixed(0)} KB)`);
      return bytes;
    } catch (err) {
      const reason = err.cause?.code || err.cause?.message || err.message;
      if (attempt >= ATTEMPTS) throw new Error(`${name}: ${reason}`);
      console.log(`  ${name}: ${reason} — retrying (${attempt}/${ATTEMPTS - 1})`);
      await sleep(2000 * attempt);
    }
  }
}

try {
  await fs.rm(staging, { recursive: true, force: true });
  await fs.mkdir(staging, { recursive: true });
  console.log(`Downloading ${base} model from ${remote}`);

  const manifest = JSON.parse((await download('model.json')).toString('utf8'));
  for (const shard of manifest.weightsManifest.flatMap((group) => group.paths)) await download(shard);

  await fs.rm(target, { recursive: true, force: true });
  await fs.rename(staging, target);
  console.log(`Done. Model saved to ${path.relative(root, target)}; the console will load it locally.`);
} catch (err) {
  await fs.rm(staging, { recursive: true, force: true });
  console.error(`\nModel download failed: ${err.message}`);
  console.error('Your existing model (if any) was left unchanged.');
  console.error('Check that this computer can reach https://storage.googleapis.com (firewall, VPN or proxy).');
  console.error('Behind a proxy: set HTTPS_PROXY=http://proxy:port and NODE_USE_ENV_PROXY=1, then run again.');
  process.exit(1);
}
