/* 构建期本地二进制文件服务：绕开代理，为 electron-builder 提供已下载的工具包 */
const http = require("node:http");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const dir = path.resolve(__dirname, "..", ".builder-bin");
const port = Number(process.env.BIN_SERVER_PORT || 8899);

const server = http.createServer(async (req, res) => {
  const raw = decodeURIComponent(req.url.replace(/^\/+/, "").split("?")[0]);
  // 镜像以 <releaseName>/<file> 形式请求，这里按文件名提供（扁平存放）
  const safe = path.basename(raw);
  if (!safe) {
    res.writeHead(400);
    return res.end("bad");
  }
  try {
    const buf = await readFile(path.join(dir, safe));
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end("nf");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log("[bin-server] http://127.0.0.1:" + port + "  dir=" + dir);
});

module.exports = { server, port, dir, url: `http://127.0.0.1:${port}` };

if (require.main === module) {
  console.log("url:", pathToFileURL(__filename).href);
}
