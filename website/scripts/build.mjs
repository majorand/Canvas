import { mkdir, cp, copyFile, writeFile, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const dist = path.join(root, 'dist');
// A retained build directory can still contain assets removed from source.
const existingOutput = await realpath(dist).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
if (existingOutput) {
  if (existingOutput !== dist) throw new Error('The build output must be the website dist directory');
  await rm(dist, { recursive: true });
}
await mkdir(dist, { recursive: true });
await cp(path.join(root, 'public'), dist, { recursive: true });
const vendorFiles = [];
for (const [pkg, files, folder] of [
  ['scramjet', ['scramjet.js', 'scramjet.wasm'], 'scramjet'],
  ['scramjet-controller', ['controller.api.js', 'controller.inject.js', 'controller.sw.js'], 'controller'],
  ['epoxy-transport', ['index.js'], 'transport'],
]) {
  await mkdir(path.join(dist, folder), { recursive: true });
  for (const file of files) {
    await copyFile(path.join(root, 'node_modules/@mercuryworkshop', pkg, 'dist', file), path.join(dist, folder, file));
    vendorFiles.push(path.join(dist, folder, file));
  }
}
// Load the HTTP/1.1-only client on demand for protocol compatibility.
for (const [source, target] of [['minimal/epoxy-bundled.js', 'epoxy-http1.mjs'], ['LICENSE', 'epoxy-http1.LICENSE.txt']]) {
  const file = path.join(dist, 'transport', target);
  await copyFile(path.join(root, 'node_modules/@mercuryworkshop/epoxy-tls', source), file);
  vendorFiles.push(file);
}
const backendOrigin = 'https://canvas-backend-majorand.onrender.com';
// GitHub Pages (--pages) and Netlify (NETLIFY=true) share this injection.
// WISP_URL and AUTH_API_URL override the Render defaults when they are set.
const staticPublish = process.argv.includes('--pages') || process.env.NETLIFY === 'true';
const wisp = process.env.WISP_URL || (staticPublish ? backendOrigin.replace('https:', 'wss:') + '/api/wisp/' : '');
if (wisp) {
  const url = new URL(wisp);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new Error('WISP_URL must be a WebSocket URL without credentials');
  if (staticPublish && url.protocol !== 'wss:') throw new Error(process.argv.includes('--pages') ? 'GitHub Pages requires a secure wss:// relay' : 'Netlify requires a secure wss:// relay');
}
await writeFile(path.join(dist, '.nojekyll'), '');
await writeFile(path.join(dist, 'config.js'), `window.SCRAMJET_CONFIG = ${JSON.stringify({ wisp, api: process.env.AUTH_API_URL || (staticPublish ? backendOrigin + '/api/access' : '') })};\n`);
// A shared revision keeps HTML, configuration, and the entire module graph in sync.
const appFiles = (await readdir(path.join(root, 'public'))).filter(file => /\.(html|js|mjs|css)$/.test(file)).sort();
const sources = await Promise.all(appFiles.map(file => readFile(path.join(dist, file), 'utf8')));
const config = await readFile(path.join(dist, 'config.js'), 'utf8');
const revisionHash = createHash('sha256').update(sources.join('\n') + config);
for (const file of vendorFiles) revisionHash.update(await readFile(file));
const revision = revisionHash.digest('hex').slice(0,16);
for (let index = 0; index < appFiles.length; index++) {
  const source = sources[index].replace(/(['"])(\.\/[^'"\s?]+\.(?:html|js|mjs|css))(?:\?([^'"\s]*))?\1/g, (_match, quote, file, query) => {
    const params = new URLSearchParams(query);
    params.set('v', revision);
    return quote + file + '?' + params.toString() + quote;
  });
  await writeFile(path.join(dist, appFiles[index]), source);
}
console.log('Built website and pinned Scramjet assets into dist/ (' + revision + ').');
