import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "..", "dist");
const PORT = Number(process.env.PORT || 4173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

function resolveFile(reqPath) {
  let clean;
  try {
    clean = decodeURIComponent(reqPath.split("?")[0]).replace(/\/+$/, "") || "/";
  } catch {
    return null;
  }
  if (clean.includes("\0")) return null;
  const base = path.resolve(DIST, "." + clean);
  if (base !== DIST && !base.startsWith(DIST + path.sep)) return null;
  if (fs.existsSync(base)) {
    const st = fs.statSync(base);
    if (st.isFile()) return base;
    if (st.isDirectory()) {
      const idx = path.join(base, "index.html");
      if (fs.existsSync(idx)) return idx;
    }
  }
  const htmlCandidate = base + ".html";
  if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
    return htmlCandidate;
  }
  return null;
}

const server = http.createServer((req, res) => {
  const filePath = resolveFile(req.url || "/");
  if (!filePath) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`AntigleForge serving ${DIST}`);
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const info of nets[name] || []) {
      if (info.family === "IPv4" && !info.internal) {
        urls.push(`http://${info.address}:${PORT}/`);
      }
    }
  }
  console.log("Local PC:   http://127.0.0.1:" + PORT + "/");
  console.log("Mobile LAN:", urls.length ? urls.join(" , ") : "Check Wi-Fi IP");
});
