#!/usr/bin/env node
// First step of `npm run build`: remove the version stamp the last build left. The build writes a
// new one as soon as the code is compiled, so a build that fails before that is unversioned and
// does not keep the last build's version. A plain script, because nothing is compiled yet when a
// first build starts. It never fails a build.
import { rmSync } from 'node:fs';

try {
  rmSync(new URL('../dist/build-version.json', import.meta.url), { force: true });
} catch (err) {
  console.warn(`[build] could not remove the last build's version stamp: ${err.message}`);
}
