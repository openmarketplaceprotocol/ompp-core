// What rule code of a profile is written against: the interface `ompp-rules/1` of the reference
// node (docs/profile-interface.md). Rule code lives outside the core, in packages of its own,
// and imports this module by the name of the package, never by a path into it:
//
//   import { fail, parseTime } from 'ompp-core/rules';
//
// Everything a rule needs besides the arguments of its hooks is here. What is not here is not
// part of the interface and can change without the interface getting a new name.

export { RULE_INTERFACE, HOOKS } from './index.js';
export { fail } from '../core/errors.js';
export { canonicalize, hashOf } from '../core/canonical.js';
export { parseTime } from '../core/envelope.js';
export { allocate, convert } from '../core/money.js';
export { profileId } from '../core/ids.js';
