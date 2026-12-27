import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

const EXCLUDE_TOP = new Set([
  ".git",
  ".gitignore",
  ".cfignore",
  ".assetsignore",
  "dist",
  "node_modules",
  "scripts",
  "tests",
  "ROADMAP.md",
  "short-detail.md",
  "README.md",
  "LICENSE",
]);

const EXCLUDE_REL_PREFIX = [
  "assets/images/logo.png",
  "assets/images/presentation/",
];

const EXCLUDE_EXT = new Set([".bak", ".log", ".tmp"]);
const EXCLUDE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

function copyFiltered(srcDir, dstDir, depth = 0) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (depth === 0 && EXCLUDE_TOP.has(ent.name)) continue;
    if (EXCLUDE_NAMES.has(ent.name)) continue;
    if (EXCLUDE_EXT.has(path.extname(ent.name))) continue;

    const srcPath = path.join(srcDir, ent.name);
    const rel = path.relative(ROOT, srcPath).split(path.sep).join("/");
    if (EXCLUDE_REL_PREFIX.some((p) => rel === p || (p.endsWith("/") && (rel + "/" === p || rel.startsWith(p))))) continue;
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyFiltered(srcPath, dstPath, depth + 1);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

copyFiltered(ROOT, DIST, 0);
console.log("Cloudflare Pages clean dist/ ready at:", DIST);
