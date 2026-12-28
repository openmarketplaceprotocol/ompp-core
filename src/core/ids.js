// Identifiers of schemas, of profiles the project maintains, and of the two rails, neither of which moves money.
// No profile is named here: which profiles exist is not the core's to know.
//
// They are https addresses under one base so that the project controls the
// namespace they live in. They are names: nothing in this repository fetches
// them. If the base ever changes, `node scripts/rebase-ids.js <new base>`
// rewrites every occurrence and regenerates the test vectors.

export const ID_BASE = 'https://openmarketplaceprotocol.org';

export const schemaId = (name) => `${ID_BASE}/schemas/0.1/${name}.schema.json`;
export const bodyRef = (type) => `${schemaId('bodies')}#/$defs/${type}`;
export const profileId = (name, version) => `${ID_BASE}/profiles/${name}/${version}`;

export const RAIL_SIMULATED = `${ID_BASE}/rails/simulated`;
export const RAIL_MOCK_PSP = `${ID_BASE}/rails/mock-psp`;
