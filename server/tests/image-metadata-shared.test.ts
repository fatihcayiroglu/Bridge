// The desktop client takes the metadata out of pictures itself when they go into an encrypted conversation, where
// the server cannot (rust/bridge-e2ee/src/photos.rs). Both copies are held to the same recorded cases.
import fs from 'fs';
import path from 'path';
import { stripImageMetadataBuffer } from '../lib/imageMetadata';

interface Case { name: string; mime: string; file: string; left: string | null }
const cases = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../rust/bridge-e2ee/tests/photos.json'), 'utf8')) as Case[];

it.each(cases)('$name', ({ mime, file, left }) => {
  const strip = () => stripImageMetadataBuffer(Buffer.from(file, 'hex'), mime).buffer.toString('hex');
  if (left === null) expect(strip).toThrow();
  else expect(strip()).toBe(left);
});
