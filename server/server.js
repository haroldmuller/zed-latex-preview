#!/usr/bin/env node
"use strict";

// LSP server for the Zed LaTeX Preview extension. No npm packages:
// it speaks JSON-RPC over stdio and calls tectonic and pdftocairo.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const zlib = require("zlib");
const { fileURLToPath, pathToFileURL } = require("url");

const CMD_RENDER_FORMULA = "zedLatexPreview.renderFormula";
const CMD_COMPILE_DOCUMENT = "zedLatexPreview.compileDocument";
const CMD_EXPORT_PDF = "zedLatexPreview.exportPdf";
const SERVER_VERSION = "0.1.0";

const MATH_PATTERNS = [
  { re: /\$\$([\s\S]*?)\$\$/g, latex: (m) => `\\[${m[1]}\\]` },
  { re: /\\\[([\s\S]*?)\\\]/g, latex: (m) => m[0] },
  { re: /\\\(([\s\S]*?)\\\)/g, latex: (m) => m[0] },
  {
    re: /\\begin\{(equation|align|gather|multline|eqnarray|displaymath)(\*?)\}[\s\S]*?\\end\{\1\2\}/g,
    latex: (m) => m[0],
  },
  { re: /(?<![\\$])\$((?:\\.|[^$\\\n])+?)\$(?!\$)/g, latex: (m) => m[0] },
];

// Returns the smallest formula containing `offset`, or null.
function findMathAt(text, offset) {
  let best = null;
  for (const { re, latex } of MATH_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (offset >= start && offset <= end) {
        if (!best || end - start < best.end - best.start) {
          best = { start, end, latex: latex(m) };
        }
      }
    }
  }
  return best;
}

// LSP positions are UTF-16, like JS strings, so character offsets match.
function toOffset(text, pos) {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < pos.line && i < lines.length; i++) {
    offset += lines[i].length + 1;
  }
  return offset + pos.character;
}

// Fragments have no \begin{document}, so only one-line package/definition commands are kept.
function extractPreamble(text) {
  const idx = text.indexOf("\\begin{document}");
  if (idx !== -1) {
    return text
      .slice(0, idx)
      .split("\n")
      .filter((line) => !/^\s*\\documentclass/.test(line))
      .join("\n");
  }
  return text
    .split("\n")
    .filter((line) =>
      /^\s*\\(usepackage|newcommand|renewcommand|providecommand|DeclareMathOperator|DeclareMathSymbol|def|newenvironment)\b/.test(line)
    )
    .join("\n");
}

// Display math fails with standalone in tectonic's XeTeX engine, so use article + preview.
function buildFormulaDocument(latex, preamble) {
  return [
    "\\documentclass[12pt]{article}",
    "\\usepackage{amsmath,amssymb,amsfonts}",
    "\\usepackage[active,tightpage]{preview}",
    "\\setlength\\PreviewBorder{8pt}",
    "\\pagestyle{empty}",
    preamble,
    "\\begin{document}",
    "\\begin{preview}",
    latex,
    "\\end{preview}",
    "\\end{document}",
    "",
  ].join("\n");
}

const TOOL_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

function findTool(name, envVar) {
  if (process.env[envVar]) return process.env[envVar];
  for (const dir of TOOL_PATH) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function runTool(bin, args, cwd) {
  const env = {
    ...process.env,
    // Zed launched from the Dock has a reduced PATH.
    PATH: [...TOOL_PATH, process.env.PATH || ""].join(":"),
  };
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, env, timeout: 180000 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message).trim();
        reject(new Error(detail.slice(-1500)));
      } else {
        resolve(stdout);
      }
    });
  });
}

function previewDir(sub = "") {
  const dir = path.join(os.tmpdir(), "zed-latex-preview", sub);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function compileTex(texPath, outDir) {
  const bin = findTool("tectonic", "ZED_LATEX_PREVIEW_TECTONIC");
  await runTool(bin, ["--outdir", outDir, texPath], path.dirname(texPath));
  return path.join(outDir, `${path.basename(texPath, ".tex")}.pdf`);
}

async function pdfToPngs(pdfPath, dpi) {
  const bin = findTool("pdftocairo", "ZED_LATEX_PREVIEW_PDFTOCAIRO");
  const prefix = pdfPath.replace(/\.pdf$/, "");
  const dir = path.dirname(pdfPath);
  const base = path.basename(prefix);

  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith(`${base}-`) && f.endsWith(".png")) fs.unlinkSync(path.join(dir, f));
  }
  if (fs.existsSync(`${prefix}.png`)) fs.unlinkSync(`${prefix}.png`);

  await runTool(bin, ["-png", "-r", String(dpi), pdfPath, prefix], dir);

  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${base}-`) && f.endsWith(".png"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => path.join(dir, f));
}

async function renderFormula(latex, preamble) {
  const hash = crypto
    .createHash("sha1")
    .update(preamble + "\n---\n" + latex)
    .digest("hex")
    .slice(0, 12);
  const dir = previewDir("formulas");
  const base = `formula-${hash}`;
  const texPath = path.join(dir, `${base}.tex`);
  fs.writeFileSync(texPath, buildFormulaDocument(latex, preamble));
  const pdf = await compileTex(texPath, dir);
  return pdfToPngs(pdf, 200);
}

// Finds the root .tex: a `% !TEX root` directive, else a parent .tex that includes this
// file, else a .tex with \documentclass (main.tex preferred).
function findRootTex(texPath) {
  const read = (f) => fs.readFileSync(f, "utf8");
  const text = read(texPath);

  const directive = /^%\s*!TEX\s+root\s*=\s*(.+?)\s*$/im.exec(text);
  if (directive) {
    const root = path.resolve(path.dirname(texPath), directive[1]);
    if (fs.existsSync(root)) return root;
  }

  // A section file may have its own \documentclass; a parent that includes it wins.
  const name = path.basename(texPath, ".tex");
  const includes = (t) =>
    [...t.matchAll(/\\(?:input|include)\s*\{([^}]+)\}/g)].some(
      (m) => path.basename(m[1].trim(), ".tex") === name
    );
  const isRoot = (f) => /\\documentclass/.test(read(f));

  for (const dir of [path.dirname(texPath), path.dirname(path.dirname(texPath))]) {
    const parents = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".tex"))
      .map((f) => path.join(dir, f))
      .filter((f) => f !== texPath && isRoot(f) && includes(read(f)));
    if (parents.length) return parents[0];
  }

  if (isRoot(texPath)) return texPath;
  for (const dir of [path.dirname(texPath), path.dirname(path.dirname(texPath))]) {
    const candidates = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".tex"))
      .map((f) => path.join(dir, f))
      .filter(isRoot);
    if (candidates.length) {
      return candidates.find((f) => path.basename(f) === "main.tex") || candidates[0];
    }
  }
  throw new Error("Could not find the project root file (the one with \\documentclass)");
}

async function compileDocument(texPath) {
  const root = findRootTex(texPath);
  const outDir = previewDir("documents");
  const pdf = await compileTex(root, outDir);
  const pages = await pdfToPngs(pdf, 110);
  const image = await stitchPngs(pages, path.join(outDir, `${path.basename(root, ".tex")}-full.png`));
  return { image, pageCount: pages.length, root, pdf };
}

function copyPdfToProject(pdf, root) {
  const target = path.join(path.dirname(root), `${path.basename(root, ".tex")}.pdf`);
  fs.copyFileSync(pdf, target);
  return target;
}

async function exportPdf(texPath) {
  const root = findRootTex(texPath);
  const outDir = previewDir("documents");
  const pdf = await compileTex(root, outDir);
  return { target: copyPdfToProject(pdf, root), root };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decodes the 8-bit, non-interlaced RGB/RGBA PNGs that pdftocairo writes.
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error("Unsupported PNG (bit depth or interlacing)");
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (colorType !== 2 && colorType !== 6) throw new Error(`Unsupported PNG color type ${colorType}`);

  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = src[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      row[x] = v & 0xff;
    }
  }

  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, j = 0; i < pixels.length; i += bpp, j += 3) {
    if (bpp === 4) {
      const alpha = pixels[i + 3] / 255;
      for (let k = 0; k < 3; k++) rgb[j + k] = Math.round(pixels[i + k] * alpha + 255 * (1 - alpha));
    } else {
      rgb[j] = pixels[i];
      rgb[j + 1] = pixels[i + 1];
      rgb[j + 2] = pixels[i + 2];
    }
  }
  return { width, height, rgb };
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([len, typeAndData, crc]);
}

function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Joins the pages into one vertical image on a white background.
async function stitchPngs(pageFiles, outFile) {
  const GAP = 24;
  const pages = pageFiles.map((f) => decodePng(fs.readFileSync(f)));
  const width = Math.max(...pages.map((p) => p.width));
  const height = pages.reduce((sum, p) => sum + p.height, 0) + GAP * (pages.length - 1);

  const canvas = Buffer.alloc(width * height * 3, 255);
  let top = 0;
  for (const page of pages) {
    const left = Math.floor((width - page.width) / 2);
    for (let y = 0; y < page.height; y++) {
      page.rgb.copy(
        canvas,
        ((top + y) * width + left) * 3,
        y * page.width * 3,
        (y + 1) * page.width * 3
      );
    }
    top += page.height + GAP;
  }

  fs.writeFileSync(outFile, encodePng(width, height, canvas));
  return outFile;
}

const pendingRequests = new Map();
let serverRequestId = 0;

// Always the same path: Zed reuses the open tab for it and reloads the image when it changes.
const PREVIEW_FILE = "preview.png";

function publishPreview(srcPng, takeFocus) {
  const slot = path.join(previewDir("preview"), PREVIEW_FILE);
  const tmp = `${slot}.tmp`;
  fs.copyFileSync(srcPng, tmp);
  fs.renameSync(tmp, slot); // atomic, so Zed never reads a partial file
  showInZed(slot, takeFocus);
}

// Shows the image via window/showDocument; falls back to the `zed` CLI if that fails.
function showInZed(file, takeFocus = true) {
  const id = `show-${++serverRequestId}`;
  pendingRequests.set(id, (err, result) => {
    if (err || (result && result.success === false)) {
      openWithZedCli(file);
    }
  });
  send({
    id,
    method: "window/showDocument",
    // Zed treats /var and /private/var as different tabs.
    params: { uri: pathToFileURL(fs.realpathSync(file)).href, external: false, takeFocus },
  });
}

function openWithZedCli(file) {
  const bin = findTool("zed", "ZED_LATEX_PREVIEW_ZED_CLI");
  const child = spawn(bin, [file], { detached: true, stdio: "ignore" });
  child.on("error", (err) =>
    notify(1, `Could not show the image in Zed (${err.message}). File: ${file}`)
  );
  child.unref();
}

const documents = new Map();

function send(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
}

function respond(id, result) {
  send({ id, result: result === undefined ? null : result });
}

function respondError(id, code, message) {
  send({ id, error: { code, message } });
}

// type: 1 = error, 3 = info
function notify(type, message) {
  send({ method: "window/showMessage", params: { type, message } });
}

function codeActions(params) {
  const uri = params.textDocument.uri;
  const text = documents.get(uri);
  if (text === undefined) return [];

  const range = params.range;
  const start = toOffset(text, range.start);
  const end = toOffset(text, range.end);
  const actions = [];

  if (end > start || findMathAt(text, start)) {
    actions.push({
      title: "LaTeX: preview formula",
      command: {
        title: "LaTeX: preview formula",
        command: CMD_RENDER_FORMULA,
        arguments: [{ uri, range }],
      },
    });
  }

  if (uri.endsWith(".tex")) {
    const title = "LaTeX: compile and preview project";
    actions.unshift({
      title,
      command: { title, command: CMD_COMPILE_DOCUMENT, arguments: [{ uri }] },
    });
    const pdfTitle = "LaTeX: recompile and save PDF";
    actions.splice(1, 0, {
      title: pdfTitle,
      command: { title: pdfTitle, command: CMD_EXPORT_PDF, arguments: [{ uri }] },
    });
  }

  return actions;
}

async function runCommand(command, args) {
  const arg = (args && args[0]) || {};

  if (command === CMD_RENDER_FORMULA) {
    const text = documents.get(arg.uri);
    if (text === undefined) throw new Error("Document not found");

    const start = toOffset(text, arg.range.start);
    const end = toOffset(text, arg.range.end);
    let latex;

    if (end > start) {
      const selected = text.slice(start, end).trim();
      latex = /^(\$|\\\(|\\\[|\\begin)/.test(selected) ? selected : `\\[\n${selected}\n\\]`;
    } else {
      const found = findMathAt(text, start);
      if (!found) throw new Error("There is no formula under the cursor");
      latex = found.latex;
    }

    const [png] = await renderFormula(latex, extractPreamble(text));
    publishPreview(png, true);
    notify(3, "Formula preview opened in Zed");
    return;
  }

  if (command === CMD_COMPILE_DOCUMENT) {
    const texPath = fileURLToPath(arg.uri);
    const { image, pageCount, root } = await compileDocument(texPath);
    activePreview = { root };
    publishPreview(image, true);
    notify(
      3,
      `Project compiled from ${path.basename(root)}: ${pageCount} page(s) in Zed. It will update on save.`
    );
    return;
  }

  if (command === CMD_EXPORT_PDF) {
    const texPath = fileURLToPath(arg.uri);
    const { target, root } = await exportPdf(texPath);
    notify(3, `PDF saved: ${target} (from ${path.basename(root)})`);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

let activePreview = null;
let rebuildTimer = null;
let rebuilding = false;
let rebuildQueued = false;

function rootFor(filePath) {
  try {
    return findRootTex(filePath);
  } catch {
    return null;
  }
}

function scheduleRebuild() {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(rebuild, 300);
}

async function rebuild() {
  if (!activePreview) return;
  // A build is running: rebuild once more when it finishes.
  if (rebuilding) {
    rebuildQueued = true;
    return;
  }
  rebuilding = true;
  try {
    const { image, pageCount, root, pdf } = await compileDocument(activePreview.root);
    copyPdfToProject(pdf, root);
    // Don't steal editor focus on save.
    publishPreview(image, false);
    send({ method: "window/logMessage", params: { type: 4, message: `Preview and PDF updated (${pageCount} page(s))` } });
  } catch (err) {
    // Keep the last good preview when a LaTeX error appears.
    notify(1, `Zed LaTeX Preview: error while rebuilding: ${err.message}`);
  } finally {
    rebuilding = false;
    if (rebuildQueued) {
      rebuildQueued = false;
      scheduleRebuild();
    }
  }
}

function handleMessage(msg) {
  const { id, method, params } = msg;

  if (method === undefined && id !== undefined) {
    const callback = pendingRequests.get(id);
    if (callback) {
      pendingRequests.delete(id);
      callback(msg.error, msg.result);
    }
    return;
  }

  const isRequest = id !== undefined;

  switch (method) {
    case "initialize":
      return respond(id, {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: false } },
          codeActionProvider: true,
          executeCommandProvider: { commands: [CMD_RENDER_FORMULA, CMD_COMPILE_DOCUMENT, CMD_EXPORT_PDF] },
        },
        serverInfo: { name: "zed-latex-preview", version: SERVER_VERSION },
      });

    case "initialized":
      return;

    case "shutdown":
      return respond(id, null);

    case "exit":
      process.exit(0);

    case "textDocument/didOpen":
      documents.set(params.textDocument.uri, params.textDocument.text);
      return;

    case "textDocument/didChange": {
      const change = params.contentChanges[params.contentChanges.length - 1];
      if (change) documents.set(params.textDocument.uri, change.text);
      return;
    }

    case "textDocument/didSave": {
      // Updates the preview, or opens it if it is closed.
      const filePath = fileURLToPath(params.textDocument.uri);
      if (!filePath.endsWith(".tex")) return;
      const root = rootFor(filePath);
      if (!root) return;
      activePreview = { root };
      scheduleRebuild();
      return;
    }

    case "textDocument/didClose":
      documents.delete(params.textDocument.uri);
      return;

    case "textDocument/codeAction":
      return respond(id, codeActions(params));

    case "workspace/executeCommand":
      // Respond first: rendering can take several seconds.
      respond(id, null);
      runCommand(params.command, params.arguments).catch((err) =>
        notify(1, `Zed LaTeX Preview: ${err.message}`)
      );
      return;

    default:
      if (isRequest) respondError(id, -32601, `Method not supported: ${method}`);
  }
}

function startServer() {
  let buffer = Buffer.alloc(0);

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }

      const length = parseInt(match[1], 10);
      const total = headerEnd + 4 + length;
      if (buffer.length < total) return;

      const body = buffer.subarray(headerEnd + 4, total).toString("utf8");
      buffer = buffer.subarray(total);

      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      try {
        handleMessage(msg);
      } catch (err) {
        if (msg.id !== undefined && msg.method !== undefined) {
          respondError(msg.id, -32603, err.message);
        }
      }
    }
  });

  process.stdin.on("end", () => process.exit(0));
}

if (require.main === module) {
  startServer();
}

module.exports = {
  findMathAt,
  toOffset,
  extractPreamble,
  buildFormulaDocument,
  renderFormula,
  compileDocument,
  exportPdf,
  findRootTex,
  stitchPngs,
};
