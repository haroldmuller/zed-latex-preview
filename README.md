# Zed LaTeX Preview

Preview LaTeX formulas and documents inside [Zed](https://zed.dev). Formulas and
projects are compiled with [tectonic](https://tectonic-typesetting.github.io/),
converted to PNG with [poppler](https://poppler.freedesktop.org/), and shown in a
Zed image tab. The project can also be saved as a PDF next to its root `.tex`.

## How it works

Everything is available from the code-actions menu (`cmd-.`) in a LaTeX file.

1. **LaTeX: preview formula.** Put the cursor on a formula (`$…$`, `$$…$$`,
   `\[…\]`, `\(…\)`, or an `equation` / `align` / … environment), or select some
   LaTeX. The rendered formula opens as an image in a Zed tab.
2. **LaTeX: compile and preview project.** Compiles the whole project and
   shows every page stacked in one image. If the open file is a chapter included
   with `\input` or `\include`, it finds the root file (the one with
   `\documentclass`, or the `% !TEX root = ...` directive) and compiles from there.
3. **LaTeX: recompile and save PDF.** Compiles the project and writes the PDF next
   to the root `.tex`, with the same name (`main.tex` → `main.pdf`). An existing PDF
   is replaced. Takes about half a second for a small resume.

### Saving

Saving any `.tex` file that belongs to a project:

- updates the preview, or opens it if none is open;
- rewrites the root PDF (`main.pdf`).

Updates do not take focus from the editor. If the LaTeX compile fails, the preview
and the PDF keep their previous version.

### One preview tab

There is only one preview. Formulas and documents are written to the same image
file, so Zed reuses the tab that is already open, even if it is in another pane.
Previewing a formula therefore replaces the document preview until the next save.

Formulas reuse the file's preamble (`\usepackage`, `\newcommand`, …).

> Zed extensions cannot add panels or render images inside the editor itself. The
> preview is an image tab in the same Zed window, not a split that updates as you
> type.

## Requirements

- Zed with the **LaTeX** extension installed (it provides the `LaTeX` language).
- [Node.js](https://nodejs.org) (`brew install node`).
- [tectonic](https://tectonic-typesetting.github.io/) (`brew install tectonic`).
- poppler, for `pdftocairo` (`brew install poppler`).
- Rust with the `wasm32-wasip2` target, only to build the extension from source
  (`rustup target add wasm32-wasip2`).

The tools are looked up in `/opt/homebrew/bin`, `/usr/local/bin`, and `PATH`. To use
other binaries, set `ZED_LATEX_PREVIEW_TECTONIC`, `ZED_LATEX_PREVIEW_PDFTOCAIRO`, or
`ZED_LATEX_PREVIEW_ZED_CLI`.

## Installing (dev extension)

1. Build the WebAssembly module and copy it into the project root:

   ```sh
   cargo build --release --target wasm32-wasip2
   cp target/wasm32-wasip2/release/zed_latex_preview.wasm extension.wasm
   ```

2. In Zed, run `zed: install dev extension` and select this folder.
3. Open a `.tex` file, place the cursor on a formula, and press `cmd-.`.

After changing `server/server.js` or `src/lib.rs`, rebuild the WebAssembly module
(step 1) and restart the language server with `editor: restart language server`.
The server source is embedded in the WebAssembly module, so a restart alone is not
enough.

## Notes

- Compilation reads the file **as saved on disk**. Save first (`cmd-s`).
- Temporary files live in `$TMPDIR/latex-preview-lsp/`.
- If Zed does not handle `window/showDocument`, the extension falls back to
  opening the image with the `zed` CLI.

## File access

- **Reads:** `.tex` files in the folder of the file you edit and in its parent
  folder, to find the root document, and the files it includes.
- **Writes:** the root PDF (`main.pdf`, next to the root `.tex`), on save and with
  **LaTeX: recompile and save PDF**. Previews and build output go to
  `$TMPDIR/latex-preview-lsp/`.
- **Other:** `tectonic` downloads LaTeX packages into its own cache the first time
  they are needed. The extension does not manage that cache.

## Project layout

```
extension.toml     extension manifest; registers the language server
Cargo.toml         Rust crate (compiled to WebAssembly)
src/lib.rs         embeds server/server.js and launches it with `node`
server/server.js   dependency-free LSP server: code actions, compilation, PNG and PDF output
LICENSE            MIT
```
