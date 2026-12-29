// What a release says about itself, in every place it says it: the number of the package is one thing, the version of
// the protocol another. A release of the package that changes nothing of the protocol must leave the second alone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ROOT } from './helpers.js';
import { SOFTWARE } from '../src/node/node.js';
import { OMPP_VERSION } from '../src/core/index.js';

const json = (file) => JSON.parse(readFileSync(ROOT + file, 'utf8'));

test('the package, its lock file, its list of parts and the node name one version, the notes have a section for it, and the protocol is 0.1', () => {
  const { version, name } = json('package.json');
  const lock = json('package-lock.json');
  assert.deepEqual(
    { package: version, lock: lock.version, lockRoot: lock.packages[''].version, parts: json('sbom.cdx.json').metadata.component.version, node: SOFTWARE.version },
    { package: version, lock: version, lockRoot: version, parts: version, node: version },
  );
  assert.equal(name, 'ompp-core');
  const notes = readFileSync(ROOT + 'CHANGES.md', 'utf8');
  const sections = [...notes.matchAll(/^## (\S+)$/gm)].map((m) => m[1]);
  assert.equal(sections[0], version, 'the first section of CHANGES.md is the one of this version');
  assert.equal(new Set(sections).size, sections.length);

  // what no release of the package 0.1.x moves
  assert.equal(OMPP_VERSION, '0.1');
  assert.equal(json('spec/openapi.json').info.version, '0.1.0', 'the description of the interface is numbered with the specification, not with the package');
  assert.match(version, /^0\.1\.\d+$/, 'a package that speaks protocol 0.1 and changes nothing of it is numbered 0.1.x');
});
