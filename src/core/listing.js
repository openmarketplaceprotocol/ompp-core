// The flat summary of a listing. A node sends one for convenience; it is unsigned and has no
// authority (spec §13.4), so a client derives its own from the signed record with the same code.

import { parseTime } from './envelope.js';

/** Flat, display-friendly view of a listing status record. Derived only from public data. */
export function summarise(record, now) {
  const b = record.envelope.body;
  const expired = record.status === 'open' && parseTime(b.valid_until) <= now;
  return {
    listing_id: record.listing_id, listing_hash: record.listing_hash, revision: record.revision, owner: record.owner,
    side: b.side, category: b.category, title: b.title, summary: b.summary ?? '', price: b.price ?? null, unit: b.unit ?? null,
    units_total: b.units_total, units_available: record.units_available, region: b.region ?? null, valid_until: b.valid_until,
    status: expired ? 'expired' : record.status, profiles: Object.keys(b.profiles ?? {}), links: b.links ?? [],
    visibility: b.visibility ?? 'public', has_private_section: b.private_commitment !== undefined, published_at: record.envelope.created_at,
    published_by_agent: record.envelope.mandate !== undefined,
  };
}
