// Copies the PDF.js image decoders (JPEG 2000, JBIG2, color management) into
// public/ so they are served by the app and always match the installed version.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../node_modules/pdfjs-dist/wasm", import.meta.url));
const target = fileURLToPath(new URL("../public/pdfjs/wasm", import.meta.url));

rmSync(target, { recursive: true, force: true });
cpSync(source, target, {
  recursive: true,
  // QuickJS runs PDF scripting, which StoryStage never enables.
  filter: (path) => !/quickjs/i.test(path),
});
