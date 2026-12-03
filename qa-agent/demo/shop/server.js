// Zero-dependency static server for the demo shop.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url)); // works on Windows and Unix
const PORT = Number(process.env.PORT ?? 4173);
const types = { '.html': 'text/html', '.js': 'text/javascript' };

http.createServer((req, res) => {
  const url = req.url === '/' ? '/public/index.html' : req.url.startsWith('/src/') ? req.url : '/public' + req.url;
  const file = path.join(root, path.normalize(url));
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'text/plain', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, () => console.log(`demo shop on http://localhost:${PORT}`));
