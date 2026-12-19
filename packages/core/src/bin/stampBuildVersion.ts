#!/usr/bin/env node
/**
 * Last step of `npm run build`: stamp the build with its version, so that every process started
 * from it can say which build it runs (see ../buildVersion.ts). It never fails a build: a checkout
 * without a release tag, or a machine without git, gets an unversioned build.
 */
import { resolveBuildVersion, versionLabel, writeBuildStamp } from '../buildVersion.js';

const version = resolveBuildVersion();
try {
  writeBuildStamp(version);
  console.log(`[build] AgentFactory ${versionLabel(version)}`);
} catch (err) {
  console.warn(`[build] could not stamp the build with its version: ${(err as Error).message}`);
}
