import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const fixture = `
const data = {records:[{schemaVersion:1,taskId:'chemistry-18-4',time:new Date().toISOString(),status:'preview',score:3,decision:{score:2},route:'carbon',reviewTriggerDetail:'快判低于阈值',resolution:'终审确认：方程式与双线桥正确'}]};
const local = {get:async()=>structuredClone(data),set:async value=>Object.assign(data,structuredClone(value)),remove:async key=>delete data[key]};
const session = {get:async()=>({geminiCredential:'preview-only'}),set:async()=>{},remove:async()=>{}};
globalThis.chrome = {storage:{local,session},runtime:{getManifest:()=>({version:${JSON.stringify(manifest.version)},version_name:${JSON.stringify(manifest.version_name)}})},windows:{update:async()=>{}},tabs:{get:async()=>{throw new Error('预览无真实阅卷页');},update:async()=>{},onActivated:{addListener(){}},onUpdated:{addListener(){}},onRemoved:{addListener(){}},onDetached:{addListener(){}}}};
globalThis.fetch = async () => { throw new Error('界面预览不调用真实模型'); };
`;
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/preview-fixture.js') {
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      response.end(fixture);
      return;
    }
    const target =
      url.pathname === '/' ? 'src/ui/panel.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve(root, target);
    const sourceRoot = path.join(root, 'src') + path.sep;
    if (!file.startsWith(sourceRoot) || !/\.(js|css|html|png)$/.test(file)) {
      response.writeHead(404).end();
      return;
    }
    const ext = path.extname(file);
    if (ext === '.png') {
      const bytes = await readFile(file);
      response.setHeader('Content-Type', 'image/png');
      response.end(bytes);
      return;
    }
    let body = await readFile(file, 'utf8');
    if (target.endsWith('panel.html'))
      body = body.replace(
        '<head>',
        '<head><base href="/src/ui/"><script src="/preview-fixture.js"></script>',
      );
    response.setHeader(
      'Content-Type',
      { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[ext] +
        '; charset=utf-8',
    );
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});
server.listen(4173, '127.0.0.1', () =>
  console.log(
    'UI preview: http://127.0.0.1:4173 — synthetic data, no model calls or page submissions',
  ),
);
