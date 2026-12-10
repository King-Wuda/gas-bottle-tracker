// Copies files the web export needs at runtime but Metro does not bundle, into
// dist-web. Run by `npm run export:web` after `expo export`.
//
// zxing_reader.wasm: the QR decoder `src/components/QrCamera.web.tsx` loads. Served
// from our own origin rather than the CDN the library defaults to, so a network that
// blocks the CDN cannot stop scanning.
import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-web');

copyFileSync(
  require.resolve('zxing-wasm/reader/zxing_reader.wasm'),
  join(out, 'zxing_reader.wasm'),
);
console.log('copied zxing_reader.wasm into dist-web');
