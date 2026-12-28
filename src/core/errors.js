// Protocol error codes and their HTTP status in the HTTP binding (spec §11).

export const ERRORS = {
  // malformed
  invalid_json: 400,
  schema_invalid: 422,
  unsupported_version: 400,
  unsupported_type: 400,
  unsupported_critical_profile: 422,
  unsupported_rail: 422,
  unsupported_payout: 422,
  commitment_mismatch: 422,
  blob_mismatch: 422,
  too_large: 413,
  // messaging
  bad_signature: 401,
  wrong_audience: 421,
  message_expired: 400,
  clock_skew: 400,
  ttl_too_long: 400,
  id_reuse_conflict: 409,
  // authorisation
  mandate_required: 403,
  mandate_invalid: 403,
  mandate_expired: 403,
  mandate_revoked: 403,
  scope_missing: 403,
  constraint_violation: 403,
  budget_exceeded: 403,
  principal_required: 403,
  forbidden: 403,
  registration_required: 403,
  conflict_of_interest: 403,
  // business
  not_found: 404,
  invalid_state: 409,
  listing_closed: 409,
  listing_expired: 409,
  listing_revision_mismatch: 409,
  revision_conflict: 409,
  sequence_conflict: 409,
  proposal_stale: 409,
  proposal_mismatch: 409,
  proposal_expired: 409,
  proposal_not_live: 409,
  already_accepted: 409,
  insufficient_units: 409,
  terms_invalid: 422,
  subject_mismatch: 422,
  amount_mismatch: 422,
  // routing
  unknown_route: 404,
  relay_unavailable: 502,
  limit_exceeded: 429,
  internal_error: 500,
};

export class OmppError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'OmppError';
    this.code = code in ERRORS ? code : 'internal_error';
    this.details = details;
  }
  get status() {
    return ERRORS[this.code] ?? 500;
  }
  toJSON() {
    const e = { code: this.code, message: this.message };
    if (this.details) e.details = this.details;
    return e;
  }
}

export const fail = (code, message, details) => {
  throw new OmppError(code, message, details);
};
