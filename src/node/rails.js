// Settlement rails (spec §9.6). A rail adapter turns an accepted settlement
// instruction into an outcome. OMPP 0.1 ships two, and neither moves anything: the
// simulated rail, and a mock of a payment provider that pays out in other countries and assets.

import { createHash } from 'node:crypto';
import { RAIL_SIMULATED, RAIL_MOCK_PSP } from '../core/ids.js';
import { OMPP_VERSION, signObject } from '../core/envelope.js';
import { Key } from '../core/keys.js';
import { convert } from '../core/money.js';

/**
 * A rail adapter gets exactly what the host recorded with the instruction
 * (spec §9.6): contract, obligation, the content hash of the instruction as
 * idempotency key, amount, payer and payee. It MUST end with settled or failed,
 * and calling it again with the same instruction MUST NOT move money twice.
 *
 * The simulated rail contacts nobody and transfers no value. Its outcome is a
 * pure function of the instruction, so it is repeatable after a crash. Every
 * record it produces carries `simulated: true`.
 */
export const simulatedRail = {
  id: RAIL_SIMULATED,
  simulated: true,
  async settle({ instruction }) {
    return { ok: true, reference: 'sim_' + instruction.slice(7, 27) };
  },
};

/**
 * A MOCK of a payment provider with payouts across borders. It exists to try the adapter contract:
 *
 *   capabilities   what the operator's account at the provider can do: the currencies it charges,
 *                  and per country of a payee the assets it pays out there. The host publishes them
 *                  and refuses terms outside them before anything binds.
 *   settle()       ends with a receipt signed by the provider: which instruction, what was charged,
 *                  who was paid where and in what, at which rate from which source, less which fees.
 *                  The host checks it and records it; without a sound receipt it records nothing.
 *
 * Nothing here is real. The corridors and rates are invented, the "provider" is a key derived from
 * a public string that anybody can sign with, and every record says `simulated: true`. Which
 * countries and currencies a real provider serves is a matter of the operator's contract with it.
 * The provider holds the money and decides whom it pays; this protocol never does.
 */
const MOCK_CORRIDORS = [
  ...['AT', 'DE', 'ES', 'FR', 'IT', 'NL'].map((country) => ({ country, assets: ['iso4217:EUR'] })),
  { country: 'US', assets: ['iso4217:USD'] }, { country: 'GB', assets: ['iso4217:GBP'] }, { country: 'CH', assets: ['iso4217:CHF'] },
  { country: 'IN', assets: ['iso4217:INR'] }, { country: 'BR', assets: ['iso4217:BRL'] }, { country: 'JP', assets: ['iso4217:JPY'] },
];
/** From minor units to minor units, as two integers. Round numbers, made up. */
const MOCK_RATES = {
  'EUR>iso4217:USD': [11, 10], 'EUR>iso4217:GBP': [17, 20], 'EUR>iso4217:CHF': [19, 20], 'EUR>iso4217:INR': [90, 1], 'EUR>iso4217:BRL': [6, 1], 'EUR>iso4217:JPY': [8, 5],
  'USD>iso4217:EUR': [10, 11], 'USD>iso4217:GBP': [4, 5], 'USD>iso4217:CHF': [9, 10], 'USD>iso4217:INR': [83, 1], 'USD>iso4217:BRL': [11, 2], 'USD>iso4217:JPY': [3, 2],
};
const MOCK_SOURCE = 'table of the mock provider: invented numbers, not market data';

export function mockPsp({ id = RAIL_MOCK_PSP, operator_country = 'DE', denominations = ['EUR', 'USD'], corridors = MOCK_CORRIDORS, rates = MOCK_RATES, fee_permille = 10, key = new Key(createHash('sha256').update('ompp-mock-provider').digest()) } = {}) {
  return {
    id,
    simulated: true,
    capabilities: { operator_country, provider: key.did, denominations, corridors },
    async settle({ instruction, amount, payee, payout, at }) {
      const said = { ompp: OMPP_VERSION, object: 'provider-receipt', provider: key.did, rail: id, reference: 'mock_' + instruction.slice(7, 27), instruction, simulated: true, charged: amount, payee };
      const rate = payout.asset === `iso4217:${amount.currency}` ? null : rates[`${amount.currency}>${payout.asset}`];
      const converted = rate === null ? amount.amount_minor : rate ? convert(amount.amount_minor, rate[0], rate[1]) : null;
      if (converted === null) return { receipt: signObject({ ...said, status: 'failed', fees: [], reason: 'the mock provider has no rate for this conversion, or the amount is too large for it', at }, key) };
      const fee = convert(converted, fee_permille, 1000);
      const fx = rate ? { fx: { num: rate[0], den: rate[1], source: MOCK_SOURCE, quoted_at: at } } : {};
      return { receipt: signObject({ ...said, status: 'paid', payout: { ...payout, amount_minor: converted - fee }, ...fx, fees: [{ kind: 'transfer', amount_minor: fee }], at }, key) };
    },
  };
}

export const mockPspRail = mockPsp();

export const RAILS = { [simulatedRail.id]: simulatedRail, [mockPspRail.id]: mockPspRail };
