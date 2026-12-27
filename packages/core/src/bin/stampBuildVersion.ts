#!/usr/bin/env node
/**
 * The step of `npm run build` right after the compile: stamp the build with its version, so that
 * every process started from it can say which build it runs (see ../buildVersion.ts). It runs before
 * the client is built, so a client build that fails does not leave new code without its stamp. It
 * never fails a build: a checkout without a release tag, or a machine without git, gets an
 * unversioned build.
 */
import { resolveBuildVersion, versionLabel, writeBuildStamp } from '../buildVersion.js';

const version = resolveBuildVersion();
try {
  writeBuildStamp(version);
  console.log(`[build] AgentFactory ${versionLabel(version)}`);
} catch (err) {
  console.warn(`[build] could not stamp the build with its version: ${(err as Error).message}`);
}
