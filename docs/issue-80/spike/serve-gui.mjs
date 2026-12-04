// Static server for the built GUI (SPA fallback to index.html), so the
// public standalone viewer (/dwv) runs locally. No API, no data.
// Usage: node serve-gui.mjs <distDir> [port=4380]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const [root, portArg] = process.argv.slice(2);
if (!root) throw new Error('usage: node serve-gui.mjs <distDir> [port]');
const port = Number(portArg ?? 4380);
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.txt': 'text/plain',
};

createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const path = normalize(decodeURIComponent(p)).replace(/^([\\/])+/, '').replace(/^(\.\.[\\/])+/, '');
  let file = join(root, path);
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(root, 'index.html');
  }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
  res.end(await readFile(file));
}).listen(port, 'localhost', () => console.log(`serving ${root} on http://localhost:${port}`));
