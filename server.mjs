/**
 * 本机运行入口：node server.mjs
 * 启动后，同一局域网的电视盒子就能用 http://<本机IP>:9978/tvbox/ 访问。
 */
import http from 'node:http';
import os from 'node:os';
import { handleRequest } from './worker.js';

const PORT = Number(process.env.PORT || 9978);

const server = http.createServer(async (req, res) => {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const url = new URL(req.url, `http://${host}`);
  try {
    const request = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
    });
    const resp = await handleRequest(request);
    const headers = {};
    resp.headers.forEach((v, k) => {
      headers[k] = v;
    });
    res.writeHead(resp.status, headers);
    res.end(Buffer.from(await resp.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('服务异常：' + (e && e.message ? e.message : e));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) ips.push(item.address);
    }
  }
  console.log('');
  console.log('  懂片帝 · TVBox 接口已启动');
  console.log('  本机自测 :  http://127.0.0.1:' + PORT + '/tvbox/');
  for (const ip of ips) {
    console.log('  电视/盒子:  http://' + ip + ':' + PORT + '/tvbox/');
  }
  console.log('');
  console.log('  按 Ctrl + C 停止');
});
