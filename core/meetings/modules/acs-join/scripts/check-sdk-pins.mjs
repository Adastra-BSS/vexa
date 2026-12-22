#!/usr/bin/env node
/** The ACS SDKs are pinned to one exact version, in this package only. Teams accepts or refuses a client
 *  by its SDK, so a version is moved on purpose and never by a range. */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(here, '..', '..', '..', '..');
const SDK = /^@azure\/communication-/;
const EXACT = /^\d+\.\d+\.\d+$/;
const problems = [];

const own = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).dependencies;
const pins = Object.entries(own).filter(([name]) => SDK.test(name));
if (!pins.length) problems.push('no ACS SDK is declared');
for (const [name, version] of pins) if (!EXACT.test(version)) problems.push(`${name} is "${version}", not an exact version`);

// A deploy reads the version from the chart, before it has the image.
const chart = readFileSync(path.join(root, 'deploy', 'helm', 'charts', 'vexa', 'Chart.yaml'), 'utf8');
const announced = /^\s+vexa\.ai\/acs-calling-sdk:\s*"([^"]+)"/m.exec(chart)?.[1];
if (announced !== own['@azure/communication-calling']) problems.push(`the Helm chart announces calling SDK ${announced}, the pin is ${own['@azure/communication-calling']}`);

(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', '.venv', '.next', '.turbo'].includes(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (file !== path.resolve(here)) walk(file); continue; }
    if (entry.name === 'package.json') {
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const name of Object.keys(manifest[field] ?? {})) if (SDK.test(name)) problems.push(`${path.relative(root, file)} declares ${name}`);
      }
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && /(from|import|require)\s*\(?\s*['"]@azure\/communication-/.test(readFileSync(file, 'utf8'))) {
      problems.push(`${path.relative(root, file)} imports an ACS SDK`);
    }
  }
})(path.resolve(root));

if (problems.length) { console.error(`ACS SDK pins: ${problems.join('; ')}`); process.exit(1); }
console.log(`ACS SDK pins: ${pins.map(([name, version]) => `${name}@${version}`).join(', ')}, imported here only`);
