#!/usr/bin/env node
// Regenerates template-manifest.json (file hashes the opt-in update check downloads).
// Run after changing anything in template/: npm run manifest. A test fails when it is stale.
import { join } from 'node:path';
import { PKG_ROOT, writeJsonFile } from '../src/fsutil.mjs';
import { buildManifest } from '../src/update.mjs';

const manifest = buildManifest();
writeJsonFile(join(PKG_ROOT, 'template-manifest.json'), manifest);
console.log(`template-manifest.json: ${Object.keys(manifest.files).length} files, version ${manifest.version}`);
