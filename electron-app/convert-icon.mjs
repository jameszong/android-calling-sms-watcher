import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const pngToIco = require('png-to-ico').default;

const sourcePng = path.join(import.meta.dirname, '长尾夹.png');
const destIco = path.join(import.meta.dirname, 'app-icon.ico');

console.log('Source:', sourcePng, 'exists:', fs.existsSync(sourcePng));

try {
  const buf = await pngToIco([sourcePng]);
  fs.writeFileSync(destIco, buf);
  console.log('ICO created:', destIco, '(' + buf.length + ' bytes)');
} catch (e) {
  console.error('Error:', e.message);
}
