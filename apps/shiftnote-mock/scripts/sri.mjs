// index.html の mimo.v1.js の integrity を、いまの service/public/mimo.v1.js から計算して書き換える。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const widget = path.resolve(here, "../../../service/public/mimo.v1.js");
const page = path.resolve(here, "../public/index.html");

const hash = `sha384-${createHash("sha384").update(fs.readFileSync(widget)).digest("base64")}`;
const html = fs.readFileSync(page, "utf8");
const next = html.replace(/(<script[^>]*mimo\.v1\.js"[^>]*integrity=")[^"]*(")/s, `$1${hash}$2`);
if (next === html && !html.includes(hash)) throw new Error("index.html に mimo.v1.js の script タグが見つかりません");
fs.writeFileSync(page, next);
console.log(`mimo.v1.js ${hash}`);
