// What the receipt of a provider has to say to count as its report on one instruction (spec §9.6).
// Used by the host before it records anything, and by a client that reads the record later.

import { verifyObject } from './envelope.js';
import { convert } from './money.js';

/**
 * @param {any} r  a receipt of the form spec/schemas/provider-receipt.schema.json
 * @param {{ provider?: string, rail: string, instruction: string, amount: { currency: string, amount_minor: number }, payee: string, payout?: { country: string, asset: string } }} x
 *   what was instructed, and where the payee agreed to be paid out. `provider`: the key the rail names, if it is known.
 * @returns {string[]} what is wrong with it; empty if it is the provider's word on exactly this instruction and its numbers add up
 */
export function receiptProblems(r, x) {
  if (r?.object !== 'provider-receipt' || !verifyObject(r, r.provider)) return ['it is not a receipt signed by the provider it names'];
  const out = [];
  if (x.provider && r.provider !== x.provider) out.push('it is signed by another key than the provider of the rail');
  if (r.rail !== x.rail || r.instruction !== x.instruction) out.push('it is about another instruction');
  if (r.payee !== x.payee) out.push('it names another payee');
  if (r.charged.currency !== x.amount.currency || r.charged.amount_minor !== x.amount.amount_minor) out.push('it states another amount than was instructed');
  if (r.status !== 'paid') return r.payout ? [...out, 'it reports a payout for a payment that failed'] : out;
  if (r.payout?.country !== x.payout?.country || r.payout?.asset !== x.payout?.asset || !r.payout) return [...out, 'it pays out somewhere else, or something else, than the payee agreed to'];
  // Nothing is converted if the payee is paid in the currency of the contract; otherwise the rate is stated.
  const sameAsset = r.payout.asset === `iso4217:${r.charged.currency}`;
  if (sameAsset !== (r.fx === undefined)) out.push(sameAsset ? 'it converts where nothing is to be converted' : 'it states no rate for the conversion');
  const converted = r.fx ? convert(r.charged.amount_minor, r.fx.num, r.fx.den) : r.charged.amount_minor;
  const fees = r.fees.reduce((n, f) => n + f.amount_minor, 0);
  if (converted === null || r.payout.amount_minor !== converted - fees) out.push('the amount paid out is not the amount charged, converted at the stated rate and rounded down, less the stated fees');
  return out;
}
