// The protocol's own primitives, for code that is built around a node and is no part of it: a
// backend that wraps one, a tool that checks signed objects, another host.
//
// Everything here is defined by the specification (sections 2 to 5): the version string, the
// list of message types, how far two clocks may differ, the canonical form and its hashes, keys,
// signed objects, envelopes, and the errors a host answers with. Nothing here knows a profile, a
// marketplace or the inside of the reference node. What a node is opened with is `ompp-core/node`;
// what a client needs is `ompp-core/sdk`; what the code of a profile's rules needs is `ompp-core/rules`.

import { MESSAGE_TYPES as TYPES } from './envelope.js';

export { OMPP_VERSION, SKEW, buildEnvelope, signObject, verifyObject, contentHash, termsHash, parseTime } from './envelope.js';
export { canonicalize, hashOf, sha256 } from './canonical.js';
export { Key } from './keys.js';
export { OmppError, fail } from './errors.js';

/** Every type of message of this version, in the order of the specification. A copy that cannot be changed. */
export const MESSAGE_TYPES = Object.freeze([...TYPES]);
