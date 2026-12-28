#!/usr/bin/env python3
"""OMPP 0.1 independent wire-level client (conformance fixture).

This file shares no code with the reference implementation. It is written
against the published specification (spec/ompp-0.1.md) using only the Python
standard library: its own canonical JSON, its own base58 and did:key, its own
Ed25519 (RFC 8032, section 5.1), and urllib for HTTP. If this client and a node
agree on every byte that is hashed and signed, the specification says enough
about those bytes for someone who has only read it.

What it does against two running nodes (customer's node A, provider's node B):

  1. A synthetic customer publishes a REQUEST on node A.
  2. A synthetic provider discovers it on node B (a different node) and sends
     an OFFER (a proposal) to node A through node B's relay. Its terms are a
     list of obligations: two milestones (an interim report, then the signed
     review statement) and an instalment after each.
  3. The customer accepts the offer. The provider delivers the interim report;
     the terms give it a review period of zero days, the customer stays
     silent, and the provider invokes the lapse. The customer pays the first
     instalment.
  4. The customer proposes a change order (an amendment: one more delivery and
     its fee); the provider accepts it; the contract is at revision 2. The
     customer's agent puts a notice on record.
  5. The provider delivers the signed review statement, the customer accepts
     it, the change order is performed, and every payment is settled.
  6. The client then verifies the whole contract record without trusting the
     host (spec section 9.2): both signatures of every revision, the chain of
     terms hashes, every delivery, review, lapse, instruction, notice and
     settlement record.

Along the way it keeps a ledger of seven different acknowledgements and proves
they are different objects, signed by different keys, meaning different things:

  transport receipt        node A recorded a message         (signed by node A)
  commercial acceptance    a party accepted an offer or a change order  (signed by that party)
  professional statement   the provider states a result      (signed by the provider's own key)
  deliverable acceptance   the customer accepted a delivery  (signed by the customer)
  acceptance by lapse      the agreed review period passed   (signed by the provider who delivered)
  notice                   a party put a statement on record (signed by its sender, here an agent)
  settlement record        the rail reported an outcome      (signed by node A, simulated)

A transport receipt is never treated as any of the others, and an acceptance
by lapse is never presented as the customer's acceptance.

Names: the specification names the members of a receipt's "result" and of the
entries inside a contract record partly in words only. Where it does, this
client uses the member names listed in conformance/README.md.

Usage:
  wire_client.py --customer-node http://127.0.0.1:4101 --provider-node http://127.0.0.1:4102
  wire_client.py --vectors spec/test-vectors/vectors.json     # offline check of the published vectors
  wire_client.py --node http://127.0.0.1:4101 --cases conformance/cases/*.json spec/example-profiles/*/*/cases.json
  wire_client.py --selftest

All persons, documents and credentials are synthetic. No money moves.
"""

import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid

# ───────────────────────────── Ed25519 (RFC 8032 §5.1) ─────────────────────────────

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = (-121665 * pow(121666, P - 2, P)) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def _inv(x):
    return pow(x, P - 2, P)


def _recover_x(y, sign):
    if y >= P:
        return None
    x2 = (y * y - 1) * _inv(D * y * y + 1) % P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P != 0:
        return None
    if (x & 1) != sign:
        x = P - x
    return x


_GY = 4 * _inv(5) % P
_GX = _recover_x(_GY, 0)
BASE = (_GX, _GY, 1, _GX * _GY % P)  # extended coordinates (X, Y, Z, T)


def _add(a, b):
    A = (a[1] - a[0]) * (b[1] - b[0]) % P
    B = (a[1] + a[0]) * (b[1] + b[0]) % P
    C = 2 * a[3] * b[3] * D % P
    DD = 2 * a[2] * b[2] % P
    E, F, G, H = B - A, DD - C, DD + C, B + A
    return (E * F % P, G * H % P, F * G % P, E * H % P)


def _mul(s, pt):
    q = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            q = _add(q, pt)
        pt = _add(pt, pt)
        s >>= 1
    return q


_BASE_DOUBLINGS = []  # BASE, 2 BASE, 4 BASE, ...: most multiplications are of the base point


def _mul_base(s):
    if not _BASE_DOUBLINGS:
        pt = BASE
        for _ in range(256):
            _BASE_DOUBLINGS.append(pt)
            pt = _add(pt, pt)
    q = (0, 1, 1, 0)
    for pt in _BASE_DOUBLINGS:
        if s & 1:
            q = _add(q, pt)
        s >>= 1
    return q


def _same(a, b):
    return (a[0] * b[2] - b[0] * a[2]) % P == 0 and (a[1] * b[2] - b[1] * a[2]) % P == 0


def _compress(pt):
    zi = _inv(pt[2])
    x, y = pt[0] * zi % P, pt[1] * zi % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _decompress(b):
    if len(b) != 32:
        return None
    y = int.from_bytes(b, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % P)


_EXPANDED = {}  # seed -> (secret scalar, prefix, public key): a key signs many messages


def _expand(seed):
    if seed not in _EXPANDED:
        h = hashlib.sha512(seed).digest()
        a = int.from_bytes(h[:32], "little")
        a &= (1 << 254) - 8
        a |= 1 << 254
        _EXPANDED[seed] = (a, h[32:], _compress(_mul_base(a)))
    return _EXPANDED[seed]


def _h(*parts):
    return int.from_bytes(hashlib.sha512(b"".join(parts)).digest(), "little") % L


def ed_public(seed):
    return _expand(seed)[2]


def ed_sign(seed, msg):
    a, prefix, pub = _expand(seed)
    r = _h(prefix, msg)
    R = _compress(_mul_base(r))
    s = (r + _h(R, pub, msg) * a) % L
    return R + s.to_bytes(32, "little")


def ed_verify(pub, msg, sig):
    if len(pub) != 32 or len(sig) != 64:
        return False
    A, R = _decompress(pub), _decompress(sig[:32])
    s = int.from_bytes(sig[32:], "little")
    if A is None or R is None or s >= L:
        return False
    return _same(_mul_base(s), _add(R, _mul(_h(sig[:32], pub, msg), A)))


# ───────────────────────────── encodings (spec §2, §3) ─────────────────────────────

B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def b58encode(b):
    n = int.from_bytes(b, "big")
    s = ""
    while n:
        n, r = divmod(n, 58)
        s = B58[r] + s
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + s


def b58decode(s):
    n = 0
    for ch in s:
        n = n * 58 + B58.index(ch)
    body = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return b"\0" * (len(s) - len(s.lstrip("1"))) + body


def did_from_public(pub):
    return "did:key:z" + b58encode(b"\xed\x01" + pub)


def public_from_did(did):
    if not did.startswith("did:key:z"):
        raise ValueError("not a did:key")
    raw = b58decode(did[len("did:key:z"):])
    if len(raw) != 34 or raw[:2] != b"\xed\x01":
        raise ValueError("not an Ed25519 did:key")
    return raw[2:]


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_decode(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def canonical(v):
    """RFC 8785 restricted to integers: sorted keys (UTF-16 code units), no whitespace."""
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        if abs(v) > 2**53 - 1:
            raise ValueError("integer out of range")
        return str(v)
    if isinstance(v, float):
        raise ValueError("OMPP forbids fractional numbers in signed data")
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(canonical(x) for x in v) + "]"
    if isinstance(v, dict):
        keys = sorted(v.keys(), key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k]) for k in keys) + "}"
    raise ValueError("unsupported type %r" % type(v))


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def hash_of(value):
    return sha256(canonical(value).encode("utf-8"))


def unsigned(obj):
    return {k: v for k, v in obj.items() if k != "sig"}


def content_hash(obj):
    return hash_of(unsigned(obj))


def sign_object(obj, seed):
    body = unsigned(obj)
    body["sig"] = {"alg": "ed25519", "value": b64u(ed_sign(seed, canonical(unsigned(obj)).encode("utf-8")))}
    return body


def verify_object(obj, did):
    try:
        sig = obj["sig"]
        if sig["alg"] != "ed25519":
            return False
        return ed_verify(public_from_did(did), canonical(unsigned(obj)).encode("utf-8"), b64u_decode(sig["value"]))
    except Exception:
        return False


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (int(t * 1000) % 1000)


def short(hash_):
    """Hex digits 1 to 24 of a hash: the part the derived identifiers use (spec Appendix A)."""
    return hash_[7:31]


def thread_id_of(listing_id, counterparty):
    return "thr_" + hashlib.sha256((listing_id + "|" + counterparty).encode("utf-8")).hexdigest()[:24]


def copy_of(value):
    return json.loads(json.dumps(value))


# ───────────────────────────── checks and reporting ─────────────────────────────

CHECKS = []


def check(ok, what, fatal=True):
    CHECKS.append((bool(ok), what))
    print(("  ok    " if ok else "  FAIL  ") + what)
    if not ok and fatal:
        raise SystemExit("conformance check failed: " + what)


def selftest():
    print("self-test of this client's own primitives")
    seed = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
    pub = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    sig = bytes.fromhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
    check(ed_public(seed) == pub and ed_sign(seed, b"") == sig and ed_verify(pub, b"", sig), "Ed25519 matches RFC 8032 test vector 1")
    seed2 = bytes.fromhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
    sig2 = bytes.fromhex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00")
    check(ed_sign(seed2, b"\x72") == sig2 and ed_verify(ed_public(seed2), b"\x72", sig2), "Ed25519 matches RFC 8032 test vector 2")
    check(not ed_verify(pub, b"x", sig), "Ed25519 rejects a signature over a different message")
    check(b58encode(b"Hello World!") == "2NEpo7TZRRrLZSi2U" and b58decode("2NEpo7TZRRrLZSi2U") == b"Hello World!", "base58btc known vector")
    check(public_from_did(did_from_public(pub)) == pub and did_from_public(pub).startswith("did:key:z6Mk"), "did:key round trip")
    check(canonical({"b": 1, "a": [True, None, "\u20ac\n\""], "\u00e9": {"z": 0, "y": -5}}) == '{"a":[true,null,"\u20ac\\n\\""],"b":1,"\u00e9":{"y":-5,"z":0}}', "canonical JSON: order and escaping")
    check(canonical({"\uff5e": 1, "\U0001f600": 2}) == '{"\U0001f600":2,"\uff5e":1}', "canonical JSON: keys sort by UTF-16 code unit")


# ───────────────────────────── signed messages and contract records (spec §4, §5, §9.2) ─────────────────────────────


def principal_of(env):
    """The principal a message binds (spec §5.1), or None if the message does not verify.

    Checks 4 to 6 of spec §5.2: the signature against "from"; with a mandate, that
    it names this agent and this principal and is signed by the principal.
    """
    if not isinstance(env, dict) or env.get("object") != "message" or not verify_object(env, env.get("from", "")):
        return None
    mandate = env.get("mandate")
    if mandate is None:
        return env["from"] if env.get("on_behalf_of", env["from"]) == env["from"] else None
    if mandate.get("object") != "mandate" or mandate.get("agent") != env["from"] or mandate.get("principal") != env.get("on_behalf_of"):
        return None
    if mandate["principal"] == mandate["agent"] or not verify_object(mandate, mandate["principal"]):
        return None
    return mandate["principal"]


def verify_contract(c, host):
    """Verify a contract record without trusting the host (spec §9.2).

    Returns a list of (ok, what). Nothing is taken from the host's own summary:
    every statement below rests on a signature of the party entitled to make it.
    """
    out = []

    def note(ok, what):
        out.append((bool(ok), what))

    def by(env, type_, who):
        return isinstance(env, dict) and env.get("type") == type_ and env.get("aud") == host and principal_of(env) == who

    party = {"provider": c["provider"], "customer": c["customer"]}
    note(c["host"] == host and c["provider"] != c["customer"], "the record names this host and two different parties")

    # every revision: two signed messages, by exactly the two parties, about exactly these terms; and the chain
    signed = {}  # obligation id -> what the parties signed for it (an id means one thing for the life of a contract)
    previous = None
    for number, r in enumerate(c["revisions"], 1):
        label = "revision %d" % number
        proposal, acceptance = r["proposal"], r["acceptance"]
        terms = proposal.get("body", {}).get("terms", {})
        signers = {principal_of(proposal), principal_of(acceptance)}
        note(r["revision"] == number and proposal.get("type") == "proposal.submit" and acceptance.get("type") == "proposal.accept"
             and proposal.get("aud") == host and acceptance.get("aud") == host and signers == set(party.values()),
             label + ": proposal and acceptance verify against their signers, who are exactly the provider and the customer")
        note(terms.get("provider") == c["provider"] and terms.get("customer") == c["customer"]
             and acceptance.get("body", {}).get("proposal_hash") == content_hash(proposal)
             and acceptance.get("body", {}).get("terms_hash") == hash_of(terms) == r["terms_hash"],
             label + ": the acceptance cites this proposal and these terms, and the terms hash is the hash of the proposal's terms")
        if number == 1:
            note("amends" not in terms, label + ": a new contract, its terms amend nothing")
        else:
            amends = terms.get("amends", {})
            note(amends.get("contract_id") == c["id"] and amends.get("terms_hash") == previous and r["terms_hash"] != previous,
                 label + ": amends this contract and cites the terms hash of revision %d, so the revisions form a chain" % (number - 1))
        previous = r["terms_hash"]
        for o in terms.get("obligations", []):
            signed[o["id"]] = o
    last = c["revisions"][-1] if c["revisions"] else {}
    note(c["revision"] == len(c["revisions"]) and c["terms_hash"] == last.get("terms_hash") == hash_of(c["terms"]),
         "the current terms are those of the last revision both parties signed")

    # the obligations on record are those the revisions have had, each as it was signed
    records = {o["id"]: o for o in c["obligations"]}
    same_as_signed = all(i in signed and all(o.get(m) == signed[i].get(m) for m in ("kind", "debtor", "amount_minor", "up_to_minor", "after")) for i, o in records.items())
    note(len(records) == len(c["obligations"]) and set(records) == set(signed) and same_as_signed,
         "the record lists exactly the obligations the signed revisions have had, each with the party and the amount that were signed")
    accepting_amendments = [r["proposal"] for r in c["revisions"][1:]]
    hashes_of_revisions = [r["terms_hash"] for r in c["revisions"]]
    for o in c["obligations"]:
        agreed = signed.get(o["id"], {})  # who owes it, and how much, is what the parties signed, not what the record says
        debtor = party.get(agreed.get("debtor"))
        creditor = party["customer" if agreed.get("debtor") == "provider" else "provider"]
        for d in o.get("deliveries", []):
            env = d["envelope"]
            body = env.get("body", {})
            label = 'delivery for "%s"' % o["id"]
            note(by(env, "delivery.submit", debtor) and body.get("contract_id") == c["id"] and body.get("obligation") == o["id"] and content_hash(env) == d["hash"],
                 label + ": signed for its debtor, names this contract and this obligation")
            review, lapse = d.get("review"), d.get("lapse")
            cites = lambda m: m.get("body", {}).get("contract_id") == c["id"] and m.get("body", {}).get("delivery_hash") == d["hash"]  # noqa: E731
            if review is not None:
                note((by(review, "delivery.accept", creditor) or by(review, "delivery.reject", creditor)) and cites(review),
                     label + ": its review is signed for the creditor and cites exactly this delivery")
            if lapse is not None:
                note(by(lapse, "delivery.lapse", debtor) and cites(lapse) and agreed.get("review_days") is not None,
                     label + ": its lapse is signed for the debtor who delivered, under terms that name a review period")
            if d.get("status") == "accepted":
                how = d.get("accepted_by")
                grounds = {
                    "creditor": review is not None and review.get("type") == "delivery.accept",
                    "lapse": lapse is not None,
                    "amendment": any(d["hash"] in p.get("body", {}).get("terms", {}).get("amends", {}).get("accept_deliveries", []) for p in accepting_amendments),
                }
                note(grounds.get(how, False), label + ": counts as accepted because of a signed message (%s), not because the host says so" % how)
        instruction, record = o.get("instruction"), o.get("settlement")
        if instruction is not None:
            body = instruction.get("body", {})
            note(agreed.get("kind") == "pay" and by(instruction, "settlement.instruct", debtor) and body.get("contract_id") == c["id"] and body.get("obligation") == o["id"]
                 and body.get("amount") == {"currency": c["terms"]["currency"], "amount_minor": agreed.get("amount_minor")},
                 'instruction for "%s": signed for its debtor, names this obligation and exactly its amount' % o["id"])
        if record is not None:
            note(record.get("object") == "settlement" and record.get("node") == host and verify_object(record, host)
                 and record.get("contract_id") == c["id"] and record.get("obligation") == o["id"] and instruction is not None
                 and record.get("instruction") == content_hash(instruction) and record.get("amount") == instruction["body"]["amount"]
                 and record.get("payer") == debtor and record.get("payee") == creditor and record.get("terms_hash") in hashes_of_revisions,
                 'settlement record for "%s": signed by the host, for this instruction, amount, payer and payee' % o["id"])
        if o["state"] == "settled":
            note(record is not None and record.get("status") == "settled", '"%s" is settled because a settlement record says so' % o["id"])
        if o["state"] == "accepted":
            note(any(d.get("status") == "accepted" for d in o.get("deliveries", [])), '"%s" is accepted because one of its deliveries is' % o["id"])
    for n in c.get("notices", []):
        env = n["envelope"]
        note(env.get("type") == "contract.notice" and env.get("aud") == host and principal_of(env) in party.values() and env.get("body", {}).get("contract_id") == c["id"],
             "notice %s: signed for one of the two parties, about this contract" % content_hash(env)[7:19])
    cancellation = c.get("cancellation")
    if cancellation is not None:
        env = cancellation["envelope"]
        note(env.get("type") == "contract.cancel" and env.get("aud") == host and principal_of(env) in party.values() and env.get("body", {}).get("contract_id") == c["id"],
             "cancellation: signed for one of the two parties")
    return out


# ───────────────────────────── published test vectors (spec §18) ─────────────────────────────


def allocate(total, weights):
    """Split an amount by weights, exactly. Python integers are exact at any size."""
    whole = [total * w // sum(weights) for w in weights]
    rest = [total * w % sum(weights) for w in weights]
    left = total - sum(whole)
    for i in sorted(range(len(weights)), key=lambda i: (-rest[i], i))[:left]:
        whole[i] += 1
    return whole


def convert(amount_minor, num, den):
    """floor(amount × num / den): what an amount is in minor units of another asset (spec §9.6)."""
    return amount_minor * num // den


def receipt_problems(r, x):
    """What is wrong with a provider receipt as the report on one instruction (spec §9.6); empty if nothing is."""
    if r.get("object") != "provider-receipt" or not verify_object(r, r.get("provider", "")):
        return ["not a receipt signed by the provider it names"]
    out = []
    if x.get("provider") and r["provider"] != x["provider"]:
        out.append("signed by another key than the provider of the rail")
    if r["rail"] != x["rail"] or r["instruction"] != x["instruction"]:
        out.append("about another instruction")
    if r["payee"] != x["payee"]:
        out.append("another payee")
    if r["charged"] != x["amount"]:
        out.append("another amount than was instructed")
    if r["status"] != "paid":
        return out + (["a payout for a payment that failed"] if "payout" in r else [])
    agreed = x.get("payout") or {}
    paid = r.get("payout") or {}
    if not paid or paid.get("country") != agreed.get("country") or paid.get("asset") != agreed.get("asset"):
        return out + ["paid out somewhere else, or in something else, than agreed"]
    same_asset = paid["asset"] == "iso4217:" + r["charged"]["currency"]
    if same_asset != ("fx" not in r):
        out.append("a conversion where nothing is to be converted, or none where something is")
    converted = convert(r["charged"]["amount_minor"], r["fx"]["num"], r["fx"]["den"]) if "fx" in r else r["charged"]["amount_minor"]
    if paid["amount_minor"] != converted - sum(f["amount_minor"] for f in r["fees"]):
        out.append("the amount paid out is not the amount charged, converted and less the fees")
    return out


def result_problems(record, host=None):
    """What is wrong with a mechanism result (spec §10.7), as far as the core says: the host's signature.

    Whether its outcome follows from what it lists is for whoever knows the profile: the other members are the profile's.
    """
    if record.get("object") != "mechanism-result" or not verify_object(record, record.get("node", "")):
        return ["not signed by the node it names"]
    return ["from another node"] if host and record["node"] != host else []


def check_vectors(path):
    print("published test vectors: " + path)
    with open(path, encoding="utf-8") as f:
        vectors = json.load(f)
    for v in vectors["canonical"]:
        check(canonical(v["value"]) == v["canonical"] and hash_of(v["value"]) == v["hash"], "canonical form and hash: " + v["name"])
    for v in vectors["keys"]:
        seed = bytes.fromhex(v["seed_hex"])
        check(ed_public(seed).hex() == v["public_hex"] and did_from_public(ed_public(seed)) == v["did"], "seed to did:key: " + v["name"])
    for v in vectors["signed"]:
        seed = bytes.fromhex(v["seed_hex"])
        obj = v["object"]
        check(canonical(unsigned(obj)) == v["signing_input"], "signing input: " + v["name"])
        check(content_hash(obj) == v["content_hash"], "content hash: " + v["name"])
        check(sign_object(obj, seed)["sig"]["value"] == obj["sig"]["value"], "this client produces the identical signature: " + v["name"])
        check(verify_object(obj, v["signer"]), "signature verifies: " + v["name"])
        tampered = copy_of(obj)
        tampered[v["tamper_member"]] = v["tamper_value"]
        check(not verify_object(tampered, v["signer"]), "altered object is rejected: " + v["name"])
    for v in vectors["allocation"]["cases"]:
        parts = allocate(v["total"], v["weights"])
        check(parts == v["parts"] and sum(parts) == v["total"], "an amount split by weights, exact to the unit: %d by %s" % (v["total"], v["weights"]))
    for v in vectors["conversion"]["cases"]:
        check(convert(v["amount_minor"], v["num"], v["den"]) == v["result"], "an amount converted at a rate of two integers, rounded down: %d at %d/%d" % (v["amount_minor"], v["num"], v["den"]))
    paid = [v["object"] for v in vectors["signed"] if v["object"]["object"] == "provider-receipt"]
    check(len(paid) == 1 and receipt_problems(paid[0], {"rail": paid[0]["rail"], "instruction": paid[0]["instruction"], "amount": paid[0]["charged"], "payee": paid[0]["payee"],
                                                     "payout": {k: paid[0]["payout"][k] for k in ("country", "asset")}}) == [],
          "the provider receipt among the vectors is signed by its provider and its numbers add up")
    results = [v["object"] for v in vectors["signed"] if v["object"]["object"] == "mechanism-result"]
    check(len(results) == 1 and result_problems(results[0]) == [], "the mechanism result among the vectors is signed by the node it names")
    check_vector_story(vectors)


def check_vector_story(vectors):
    """Recompute every derived identifier from the signed objects, and check that they tell one story."""
    print("derived identifiers, recomputed from the signed objects (spec Appendix A)")
    objects = [v["object"] for v in vectors["signed"]]
    messages = [o for o in objects if o["object"] == "message"]

    def one(kind, test=lambda o: True):
        found = [o for o in (objects if kind in ("mandate", "receipt", "settlement") else messages)
                 if (o["object"] == kind or o.get("type") == kind) and test(o)]
        if len(found) != 1:
            raise SystemExit("conformance check failed: the vectors hold %d objects where this client expects one %s" % (len(found), kind))
        return found[0]

    mandate = one("mandate")
    listing = one("listing.publish")
    offer = one("proposal.submit", lambda o: "amends" not in o["body"]["terms"])
    change = one("proposal.submit", lambda o: "amends" in o["body"]["terms"])
    accepted = one("proposal.accept", lambda o: o["body"]["proposal_hash"] == content_hash(offer))
    change_accepted = one("proposal.accept", lambda o: o["body"]["proposal_hash"] == content_hash(change))
    delivery = one("delivery.submit")
    lapse = one("delivery.lapse")
    instruction = one("settlement.instruct")
    notice = one("contract.notice")
    cancel = one("contract.cancel")
    receipt = one("receipt")
    record = one("settlement")
    terms, new_terms = offer["body"]["terms"], change["body"]["terms"]
    listing_id = "lst_" + short(content_hash(listing))
    contract_id = "ctr_" + short(content_hash(accepted))
    computed = {
        "listing_hash": content_hash(listing),
        "listing_id": listing_id,
        "thread_id": thread_id_of(listing_id, principal_of(offer)),  # the listing is a request by the customer: the provider is the counterparty
        "proposal_hash": content_hash(offer),
        "terms_hash": hash_of(terms),
        "mandate_id": content_hash(mandate),
        "contract_id": contract_id,
        "delivery_hash": content_hash(delivery),
        "instruction_hash": content_hash(instruction),
        "amendment_proposal_hash": content_hash(change),
        "amendment_terms_hash": hash_of(new_terms),
    }
    published = {k: v for k, v in vectors["derived"].items() if k != "note"}
    for name in sorted(published):
        check(name in computed and computed[name] == published[name], "derived: " + name)
    check(set(computed) == set(published), "every derived identifier in the file was recomputed, and none this client derives is missing from it")

    print("the signed objects tell one story")
    customer, provider, node = principal_of(listing), principal_of(offer), receipt["node"]
    by_name = {v["name"]: v["did"] for v in vectors["keys"]}
    check([by_name.get(n) for n in ("node", "customer", "provider", "customer-agent")] == [node, customer, provider, mandate["agent"]] and mandate["principal"] == customer,
          "the four keys are the node, the customer, the provider and the customer's agent of the signed objects")
    check(all(principal_of(m) in (customer, provider) and m["aud"] == node for m in messages),
          "every message verifies against its signer, and under a mandate against the principal who signed the mandate")
    check(any(v["hash"] == listing["body"]["private_commitment"] for v in vectors["canonical"]), "the listing commits to a private section that is among the canonical vectors")
    check(offer["body"]["listing_id"] == listing_id and offer["body"]["listing_hash"] == computed["listing_hash"]
          and terms["provider"] == provider and terms["customer"] == customer, "the offer cites the listing and its revision, and names the two parties")
    check(accepted["body"] == {"thread_id": computed["thread_id"], "proposal_hash": computed["proposal_hash"], "terms_hash": computed["terms_hash"]}
          and accepted.get("mandate") == mandate and principal_of(accepted) == customer, "the acceptance cites the offer and its terms, and binds the customer through the mandate")
    check(receipt["status"] == "recorded" and receipt["message_hash"] == content_hash(accepted) and receipt["message_id"] == accepted["id"]
          and receipt["from"] == accepted["from"] and receipt.get("principal") == customer and receipt["result"].get("contract_id") == contract_id,
          "the receipt is the node's answer to that acceptance and names the contract")
    owed = {o["id"]: o for o in terms["obligations"]}
    statement = owed.get(delivery["body"]["obligation"], {})
    check(delivery["body"]["contract_id"] == contract_id and statement.get("kind") == "deliver" and statement.get("debtor") == "provider" and principal_of(delivery) == provider
          and "mandate" not in delivery, "the delivery names a deliver obligation of the contract and is signed by its debtor's own key")
    check(lapse["body"] == {"contract_id": contract_id, "delivery_hash": computed["delivery_hash"]} and principal_of(lapse) == provider and "review_days" in statement,
          "the lapse cites that delivery, is signed by the debtor who delivered, and the terms name a review period")
    fee = owed.get(instruction["body"]["obligation"], {})
    check(instruction["body"]["contract_id"] == contract_id and fee.get("kind") == "pay" and fee.get("debtor") == "customer" and principal_of(instruction) == customer
          and instruction["body"]["amount"] == {"currency": terms["currency"], "amount_minor": fee.get("amount_minor")}, "the instruction names a pay obligation and exactly its amount")
    check(record["node"] == node and record["contract_id"] == contract_id and record["obligation"] == instruction["body"]["obligation"]
          and record["instruction"] == computed["instruction_hash"] and record["terms_hash"] == computed["terms_hash"] and record["amount"] == instruction["body"]["amount"]
          and record["payer"] == customer and record["payee"] == provider and record["rail"] == terms["rail"] and record["simulated"] is True and record["status"] == "settled",
          "the settlement record is for that instruction: obligation, amount, payer, payee, rail, and it says simulated")
    check(notice["body"]["contract_id"] == contract_id and notice["body"].get("delivery_hash") == computed["delivery_hash"] and principal_of(notice) == customer,
          "the notice is about that contract and delivery")
    kept = {k: v for k, v in new_terms.items() if k not in ("amends", "obligations")} == {k: v for k, v in terms.items() if k != "obligations"}
    added = [o for o in new_terms["obligations"] if o["id"] not in owed]
    check(new_terms["amends"] == {"contract_id": contract_id, "terms_hash": computed["terms_hash"]} and kept and new_terms["obligations"][:len(terms["obligations"])] == terms["obligations"]
          and len(added) == 1 and added[0]["kind"] == "pay" and added[0]["debtor"] == "provider" and "listing_id" not in change["body"],
          "the amendment cites the contract and its current terms hash, keeps every obligation and adds a payment owed by the provider")
    check(change_accepted["body"] == {"thread_id": computed["thread_id"], "proposal_hash": computed["amendment_proposal_hash"], "terms_hash": computed["amendment_terms_hash"]}
          and principal_of(change_accepted) != principal_of(change), "the amendment is accepted by the other party, citing its proposal hash and its terms hash")
    check(cancel["body"]["contract_id"] == contract_id and cancel["body"]["terms_hash"] == computed["terms_hash"] and principal_of(cancel) == customer
          and terms["cancellation"]["by"] in ("either", "customer"), "the cancellation cites the terms it acts on and comes from a party those terms permit")
    pairs = [(a, b) for a in vectors["canonical"] for b in vectors["canonical"]
             if isinstance(a["value"], dict) and "amends" in a["value"] and b["value"] == {k: v for k, v in a["value"].items() if k != "amends"}]
    check(len(pairs) >= 1 and all(a["hash"] != b["hash"] and hash_of(a["value"]) != hash_of(b["value"]) for a, b in pairs),
          'terms with "amends" and the same terms without it have different hashes: an acceptance cannot land on the wrong kind')


# ───────────────────────────── HTTP binding (spec §13) ─────────────────────────────


def http(method, url, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def wait_until(read, done, seconds=10.0):
    """Read until `done` holds. A host may report the outcome of a rail after it answered the instruction (spec §9.6)."""
    deadline = time.time() + seconds
    while True:
        value = read()
        if done(value) or time.time() >= deadline:
            return value
        time.sleep(0.2)


class Actor:
    """A party with its own key and a home node. Builds and signs raw envelopes; with a mandate, acts for its principal."""

    def __init__(self, name, home_url, mandate=None, seed=None):
        self.name = name
        self.seed = seed or os.urandom(32)
        self.did = did_from_public(ed_public(self.seed))
        self.home = home_url.rstrip("/")
        self.mandate = mandate

    def envelope(self, type_, body, aud, ttl=600):
        now = time.time()
        env = {"ompp": "0.1", "object": "message", "id": "w-" + str(uuid.uuid4()), "type": type_, "from": self.did, "aud": aud,
               "created_at": iso(now), "expires_at": iso(now + ttl), "body": body}
        if self.mandate is not None:
            env["on_behalf_of"] = self.mandate["principal"]
            env["mandate"] = self.mandate
        return sign_object(env, self.seed)

    def post(self, type_, body, aud, sidecar=None):
        env = self.envelope(type_, body, aud)
        payload = {"envelope": env} if sidecar is None else {"envelope": env, "sidecar": sidecar}
        status, res = http("POST", self.home + "/ompp/v0/messages", payload)
        return env, status, res

    def send(self, type_, body, aud, sidecar=None):
        """Send a message the node must record, and verify its receipt as spec §11 asks of a sender."""
        env, status, res = self.post(type_, body, aud, sidecar)
        who = "%s %s" % (self.name, type_)
        receipt = res.get("receipt")
        check(receipt is not None, "%s: the answer contains a receipt (HTTP %d)" % (who, status))
        check(receipt.get("object") == "receipt" and verify_object(receipt, receipt["node"]), "%s: receipt signature verifies against the node named in it" % who)
        check(receipt["status"] == "recorded", "%s: receipt status is recorded%s" % (who, "" if receipt["status"] == "recorded" else " (got %s: %s)" % (receipt["status"], receipt.get("error"))))
        check(receipt["node"] == aud, "%s: receipt is signed by the addressed node, also when it travelled through a relay" % who)
        check(receipt["message_hash"] == content_hash(env), "%s: node and client computed the same message hash" % who)
        return env, receipt, res

    def refused(self, type_, body, aud, code, http_status, why):
        """Send a message the node must refuse with exactly this error."""
        env, status, res = self.post(type_, body, aud)
        receipt = res.get("receipt")
        check(receipt is not None and receipt.get("object") == "receipt" and receipt["node"] == aud and verify_object(receipt, aud),
              "%s %s: the refusal is a receipt signed by the addressed node" % (self.name, type_))
        got = receipt.get("error", {}).get("code")
        check(receipt["status"] == "rejected" and got == code and status == http_status,
              "%s: refused with %s (HTTP %d)%s" % (why, code, http_status, "" if got == code and status == http_status else " (got %s, HTTP %d)" % (got or receipt["status"], status)))
        return receipt

    def ask(self, q, params, aud):
        env = self.envelope("query", {"q": q, "params": params}, aud, ttl=120)
        return http("POST", self.home + "/ompp/v0/query", {"envelope": env})

    def query(self, q, params, aud):
        status, res = self.ask(q, params, aud)
        if status != 200:
            raise RuntimeError("query %s failed: HTTP %d %s" % (q, status, res))
        return res["result"]


def descriptor(url):
    status, d = http("GET", url.rstrip("/") + "/.well-known/ompp")
    # A copy of another node's descriptor would verify too: what tells it apart is the address it names (spec 14.1).
    check(status == 200 and verify_object(d, d["node"]) and d["object"] == "node" and "0.1" in d["versions"] and d["url"].rstrip("/") == url.rstrip("/"),
          "node descriptor of %s is signed by the key it names, for this address, and speaks 0.1" % url)
    return d


STATED = "https://openmarketplaceprotocol.org/example-profiles/stated/0.1"  # the example profile with rules of this repository (spec/example-profiles)
SIMULATED = "https://openmarketplaceprotocol.org/rails/simulated"
DAY = 86400


def scenario(customer_url, provider_url):
    ledger = []

    def acknowledged(kind, about, obj, signed_by, role, sig, proves, does_not_prove):
        ledger.append({"kind": kind, "about": about, "object": obj, "signed_by": signed_by, "signer_role": role, "sig": sig, "proves": proves, "does_not_prove": does_not_prove})

    print("\nnodes")
    node_a = descriptor(customer_url)
    node_b = descriptor(provider_url)
    A, B = node_a["node"], node_b["node"]
    check(A != B, "the two nodes have different identities")
    check(SIMULATED in node_a["rails"] and STATED in node_a["profiles"], "node A offers the simulated rail and the example profile this exchange uses")

    customer = Actor("customer", customer_url)
    provider = Actor("provider", provider_url)
    eur = lambda amount_minor: {"currency": "EUR", "amount_minor": amount_minor}  # noqa: E731
    states = lambda contract: {o["id"]: o["state"] for o in contract["obligations"]}  # noqa: E731

    def ob(holder, name):
        """The obligation with this id, from a contract record or from terms."""
        found = [o for o in holder["obligations"] if o["id"] == name]
        if len(found) != 1:
            check(False, 'the obligation "%s" is listed exactly once' % name)
        return found[0]

    print("\n1. registration, each party at its own node")
    customer.send("participant.register", {"display_name": "Wire-client customer (synthetic)", "kind": "person"}, A)
    provider.send("participant.register", {"display_name": "Wire-client provider (synthetic)", "kind": "person"}, B)

    print("\n2. the customer stores a document and publishes a REQUEST on node A")
    document = ("SYNTHETIC renovation sketch, revision A, " + str(uuid.uuid4())).encode("utf-8")
    doc = {"hash": sha256(document), "title": "Renovation sketch rev A", "media_type": "text/plain", "size": len(document)}
    customer.send("blob.put", {"hash": doc["hash"], "size": doc["size"], "media_type": doc["media_type"], "title": doc["title"]}, A,
                  sidecar={"content_b64": base64.b64encode(document).decode()})
    private = {"salt": b64u(os.urandom(16)), "details": "SYNTHETIC site address, never public", "documents": [doc]}
    listing = {
        "revision": 1, "side": "request", "category": "service.review", "title": "Wire client: independent review of a renovation sketch",
        "summary": "Synthetic request published by the independent conformance client.", "units_total": 1, "valid_until": iso(time.time() + 20 * DAY),
        "price": {"currency": "EUR", "amount_minor": 100000, "kind": "ceiling"}, "region": {"country": "DE"},
        "private_commitment": hash_of(private),
    }
    env, receipt, _ = customer.send("listing.publish", listing, A, sidecar={"private": private})
    listing_id, listing_hash = receipt["result"]["listing_id"], receipt["result"]["listing_hash"]
    check(listing_id == "lst_" + short(content_hash(env)) and listing_hash == content_hash(env), "listing id and listing hash are derived from the hash of the publishing message")
    status, _ = http("GET", customer_url.rstrip("/") + "/ompp/v0/listings/" + listing_id)
    check(status == 200, "the listing is publicly readable on node A")

    print("\n3. the provider discovers the request on node B, which is not where it was published")
    found = None
    for _ in range(60):
        _, res = http("GET", provider_url.rstrip("/") + "/ompp/v0/listings?scope=network&q=wire+client&status=open")
        found = next((i for i in res["items"] if i["record"]["listing_id"] == listing_id), None)
        if found:
            break
        time.sleep(0.25)
    check(found is not None, "node B lists the request after reading node A's public feed")
    record = found["record"]
    check(record["node"] == A and verify_object(record, A), "the status record is signed by node A, the host")
    check(verify_object(record["envelope"], customer.did) and record["envelope"]["aud"] == A and content_hash(record["envelope"]) == listing_hash == record["listing_hash"],
          "the listing inside it is signed by the customer and addressed to node A; node B could not have altered it")
    public_text = json.dumps(found)
    check("never public" not in public_text and doc["hash"] not in public_text, "discovery carries no private detail and no document hash, only the commitment")

    print("\n4. access to the private part: requested through node B, granted by the customer")
    status, res = provider.ask("listing.private", {"listing_id": listing_id}, A)
    check(status == 403 and res["error"]["code"] == "forbidden", "without a grant the private section is not disclosed")
    provider.send("access.request", {"listing_id": listing_id, "note": "to prepare an offer"}, A)
    customer.send("access.grant", {"listing_id": listing_id, "grantee": provider.did}, A)
    got = provider.query("listing.private", {"listing_id": listing_id}, A)
    check(hash_of(got["private"]) == listing["private_commitment"], "the disclosed private section matches the public commitment")
    blob = provider.query("blob.get", {"hash": doc["hash"]}, A)
    check(sha256(base64.b64decode(blob["content_b64"])) == doc["hash"], "the fetched document matches its hash")

    print("\n5. the provider sends an OFFER to node A through node B's relay: two milestones, an instalment after each")
    terms = {
        "provider": provider.did, "customer": customer.did, "title": "Plausibility review of the renovation sketch, revision A", "units": 1,
        "currency": "EUR", "rail": SIMULATED,
        "obligations": [
            {"id": "interim", "kind": "deliver", "debtor": "provider", "what": "Interim report: first findings", "due": {"within_days": 5}, "review_days": 0},
            {"id": "fee-1", "kind": "pay", "debtor": "customer", "what": "first instalment", "amount_minor": 30000, "after": ["interim"]},
            {"id": "statement", "kind": "deliver", "debtor": "provider", "what": "Signed review statement on the sketch, revision A", "after": ["interim"],
             "due": {"by": iso(time.time() + 10 * DAY)}, "review_days": 14},
            {"id": "fee-2", "kind": "pay", "debtor": "customer", "what": "second instalment", "amount_minor": 50000, "after": ["statement"], "due": {"within_days": 14}},
        ],
        "cancellation": {"by": "none"},
        "profiles": {STATED: {"statement_obligation": "statement", "documents": [{"hash": doc["hash"], "title": doc["title"]}]}}, "critical": [STATED],
    }
    proposal, p_receipt, p_res = provider.send("proposal.submit", {
        "listing_id": listing_id, "listing_hash": listing_hash, "seq": 1, "supersedes": None, "terms": terms, "valid_until": iso(time.time() + 3 * DAY)}, A)
    check(p_res.get("relay", {}).get("status") == "delivered" and p_res["relay"]["via"] == B, "node B relayed the offer and says so")
    thread_id = p_receipt["result"]["thread_id"]
    check(thread_id == thread_id_of(listing_id, provider.did), "the thread id is derived from the listing id and the counterparty")
    check(p_receipt["result"]["proposal_hash"] == content_hash(proposal) and p_receipt["result"]["terms_hash"] == hash_of(terms), "node A and this client agree on proposal hash and terms hash")
    acknowledged("transport receipt", "the offer", "receipt", p_receipt["node"], "node A (host)", p_receipt["sig"]["value"],
                 "node A validated and recorded the offer", "that anyone accepted the offer")
    check(customer.query("contracts.list", {}, A)["items"] == [], "a recorded offer is NOT an acceptance: no contract exists yet")

    print("\n6. the customer reads the offer, verifies it, and accepts exactly that offer")
    thread = customer.query("thread.get", {"thread_id": thread_id}, A)
    offered = thread["proposals"][-1]["envelope"]
    check(verify_object(offered, provider.did) and content_hash(offered) == content_hash(proposal), "the offer the customer sees is byte-for-byte the one the provider signed")
    owed = sum(o["amount_minor"] for o in offered["body"]["terms"]["obligations"] if o["kind"] == "pay" and o["debtor"] == "customer")
    check(owed == 80000 and "price" not in offered["body"]["terms"], "what the customer would owe is the sum of its pay obligations: there is no price member")
    acceptance, a_receipt, _ = customer.send("proposal.accept", {"thread_id": thread_id, "proposal_hash": content_hash(offered), "terms_hash": hash_of(offered["body"]["terms"])}, A)
    contract_id = a_receipt["result"]["contract_id"]
    check(contract_id == "ctr_" + short(content_hash(acceptance)), "the contract id is derived from the hash of the accepting message")
    read = lambda who=provider: who.query("contract.get", {"contract_id": contract_id}, A)  # noqa: E731  (the provider reads through node B)
    contract = read()
    first = contract["revisions"][0]
    check(verify_object(first["acceptance"], customer.did) and first["acceptance"]["body"]["proposal_hash"] == content_hash(proposal), "the contract holds the customer's signed acceptance of exactly this offer")
    check(verify_object(first["proposal"], provider.did) and hash_of(contract["terms"]) == hash_of(terms) == contract["terms_hash"], "the contract terms are the offered terms, unchanged")
    check(contract["revision"] == 1 and contract["status"] == "active" and states(contract) == {"interim": "open", "fee-1": "pending", "statement": "pending", "fee-2": "pending"},
          "revision 1 is active: the first milestone is open, everything that comes after it is pending")
    acknowledged("commercial acceptance", "the offer", "message proposal.accept", acceptance["from"], "customer", first["acceptance"]["sig"]["value"],
                 "the customer agreed to these exact terms", "that anything was delivered or reviewed")
    replay_status, replay = http("POST", customer.home + "/ompp/v0/messages", {"envelope": acceptance})
    check(replay_status == 200 and replay.get("duplicate") is True and replay["receipt"] == a_receipt, "sending the same acceptance again returns the same receipt, not a second contract")
    check(len(customer.query("contracts.list", {}, A)["items"]) == 1, "exactly one contract")

    print("\n7. nothing happens ahead of the agreed order, and the terms say who may step back")
    statement = {"documents": [doc["hash"]], "finding": "as-described", "note": "SYNTHETIC statement by the wire client. Not a real review."}
    statement_body = {"contract_id": contract_id, "obligation": "statement", "evidence": [{"kind": "attestation", "title": "Review statement rev A"}],
                      "profiles": {STATED: {"statement": statement}}}
    provider.refused("delivery.submit", statement_body, A, "invalid_state", 409, "the statement cannot be delivered while the milestone before it is not accepted")
    customer.refused("settlement.instruct", {"contract_id": contract_id, "obligation": "fee-1", "amount": eur(30000)}, A, "invalid_state", 409,
                     "an instalment cannot be paid before its milestone is accepted")
    customer.refused("contract.cancel", {"contract_id": contract_id, "terms_hash": contract["terms_hash"], "reason": "SYNTHETIC change of plans"}, A, "forbidden", 403,
                     "the terms give nobody a right to cancel")

    print("\n8. first milestone: the interim report is delivered, the customer stays silent, the agreed review period (0 days) lapses")
    report = ("SYNTHETIC interim report by the wire client, " + str(uuid.uuid4())).encode("utf-8")
    report_doc = {"kind": "document", "title": "Interim report", "hash": sha256(report), "media_type": "text/plain", "size": len(report), "stored": True}
    provider.send("blob.put", {"hash": report_doc["hash"], "size": len(report), "media_type": "text/plain", "title": "Interim report"}, A,
                  sidecar={"content_b64": base64.b64encode(report).decode()})
    interim, i_receipt, _ = provider.send("delivery.submit", {"contract_id": contract_id, "obligation": "interim", "evidence": [report_doc]}, A)
    interim_hash = i_receipt["result"]["delivery_hash"]
    check(interim_hash == content_hash(interim), "node A and this client agree on the delivery hash")
    contract = read(customer)
    check(ob(contract, "interim")["state"] == "delivered" and ob(contract, "fee-1")["state"] == "pending" and ob(contract, "statement")["state"] == "pending",
          "a recorded delivery is NOT an accepted deliverable: the milestone is 'delivered', and what comes after it is still 'pending'")
    seen = customer.query("blob.get", {"hash": report_doc["hash"]}, A)
    check(sha256(base64.b64decode(seen["content_b64"])) == report_doc["hash"], "the customer can read the delivered document, and it matches the hash in the delivery")
    lapse, _, _ = provider.send("delivery.lapse", {"contract_id": contract_id, "delivery_hash": interim_hash}, A)
    contract = read(customer)
    lapsed = ob(contract, "interim")["deliveries"][-1]
    check(ob(contract, "interim")["state"] == "accepted" and lapsed["accepted_by"] == "lapse" and lapsed["review"] is None
          and verify_object(lapsed["lapse"], provider.did) and content_hash(lapsed["lapse"]) == content_hash(lapse),
          "the milestone is accepted BY LAPSE: the record holds the provider's lapse message and no acceptance by the customer")
    check(ob(contract, "fee-1")["state"] == "open" and ob(contract, "statement")["state"] == "open" and ob(contract, "fee-2")["state"] == "pending",
          "what depended on the milestone can proceed: the first instalment and the statement are open")
    acknowledged("acceptance by lapse", "the interim report", "message delivery.lapse", lapse["from"], "provider (who delivered)", lapsed["lapse"]["sig"]["value"],
                 "the review period both parties agreed (0 days) passed without the customer accepting or rejecting", "that the customer looked at the report or approved it")
    customer.refused("delivery.reject", {"contract_id": contract_id, "delivery_hash": interim_hash, "reason": "SYNTHETIC late objection"}, A, "invalid_state", 409,
                     "after the lapse the delivery can no longer be rejected")

    def pay(obligation, amount_minor):
        instruction, receipt, _ = customer.send("settlement.instruct", {"contract_id": contract_id, "obligation": obligation, "amount": eur(amount_minor)}, A)
        after = wait_until(read, lambda c: ob(c, obligation)["state"] == "settled")
        s = ob(after, obligation)["settlement"]
        check(ob(after, obligation)["state"] == "settled" and s is not None and s["object"] == "settlement" and s["node"] == A and verify_object(s, A),
              "%s: the settlement record is signed by node A" % obligation)
        check(s["status"] == "settled" and s["simulated"] is True and s["rail"] == SIMULATED, "%s: the record is from the simulated rail and says so: no money moved" % obligation)
        check(s["contract_id"] == contract_id and s["obligation"] == obligation and s["instruction"] == content_hash(instruction) and s["amount"] == eur(amount_minor)
              and s["payer"] == customer.did and s["payee"] == provider.did, "%s: the record is for exactly this instruction: obligation, amount, payer and payee" % obligation)
        acknowledged("settlement record", obligation, "settlement", s["node"], "node A (rail adapter)", s["sig"]["value"],
                     "the simulated rail reported 'settled' for " + obligation, "that any money moved (it did not)")
        return after

    print("\n9. the first instalment is paid: exactly the agreed amount, on the simulated rail")
    customer.refused("settlement.instruct", {"contract_id": contract_id, "obligation": "fee-1", "amount": eur(29999)}, A, "amount_mismatch", 422,
                     "an instruction for another amount than the obligation's")
    contract = pay("fee-1", 30000)

    print("\n10. a change order: the customer proposes an amendment, the provider accepts it through node B's relay")
    amended = copy_of(terms)
    amended["amends"] = {"contract_id": contract_id, "terms_hash": contract["terms_hash"]}
    amended["obligations"] += [
        {"id": "meeting", "kind": "deliver", "debtor": "provider", "what": "Explanation of the findings in a meeting, with minutes", "after": ["interim"]},
        {"id": "fee-3", "kind": "pay", "debtor": "customer", "what": "fee for the meeting", "amount_minor": 15000, "after": ["meeting"]},
    ]
    change, c_receipt, _ = customer.send("proposal.submit", {"seq": 1, "supersedes": None, "terms": amended, "valid_until": iso(time.time() + 3 * DAY)}, A)
    check(c_receipt["result"]["proposal_hash"] == content_hash(change) and c_receipt["result"]["terms_hash"] == hash_of(amended) and c_receipt["result"]["contract_id"] == contract_id,
          "node A and this client agree on the hashes of the change order; it is the first proposal in the contract's own chain")
    check(hash_of(amended) != hash_of({k: v for k, v in amended.items() if k != "amends"}), 'the same terms without "amends" have another hash: an acceptance cannot land on the wrong kind')
    contract = read()
    check(contract["revision"] == 1 and contract["terms_hash"] == hash_of(terms) and "meeting" not in states(contract),
          "a recorded change order is NOT an amendment: the contract is still at revision 1 with its old terms")
    proposed = contract["amendments"][-1]["envelope"]
    check(verify_object(proposed, customer.did) and content_hash(proposed) == content_hash(change), "the change order the provider sees is byte-for-byte the one the customer signed")
    change_accept, _, ca_res = provider.send("proposal.accept", {"thread_id": thread_id, "proposal_hash": content_hash(proposed), "terms_hash": hash_of(proposed["body"]["terms"])}, A)
    check(ca_res.get("relay", {}).get("status") == "delivered" and ca_res["relay"]["via"] == B, "node B relayed the acceptance of the change order")
    contract = read()
    second = contract["revisions"][-1]
    check(contract["id"] == contract_id and contract["revision"] == 2 and len(contract["revisions"]) == 2 and contract["terms_hash"] == hash_of(amended) == second["terms_hash"],
          "the same contract is now at revision 2, and its terms are those of the change order")
    check(second["proposal"]["body"]["terms"]["amends"] == {"contract_id": contract_id, "terms_hash": first["terms_hash"]} and second["terms_hash"] != first["terms_hash"],
          "revision 2 cites the terms hash of revision 1: the revisions form a chain")
    check(verify_object(second["proposal"], customer.did) and verify_object(second["acceptance"], provider.did) and content_hash(second["acceptance"]) == content_hash(change_accept),
          "revision 2 holds both signatures: the customer's proposal and the provider's acceptance")
    check(states(contract) == {"interim": "accepted", "fee-1": "settled", "statement": "open", "fee-2": "pending", "meeting": "open", "fee-3": "pending"},
          "no kept obligation moved; the added delivery is open, the added payment pending")
    acknowledged("commercial acceptance", "the change order", "message proposal.accept", change_accept["from"], "provider", second["acceptance"]["sig"]["value"],
                 "the provider agreed to these exact amended terms", "that the added work was done or will be paid")

    print("\n11. a notice by the customer's agent: recorded, and nothing else")
    agent_seed = os.urandom(32)
    now = time.time()
    mandate = sign_object({"ompp": "0.1", "object": "mandate", "principal": customer.did, "agent": did_from_public(ed_public(agent_seed)), "scopes": ["read", "contract:notice"],
                           "not_before": iso(now - 5), "expires_at": iso(now + 3600)}, customer.seed)
    agent = Actor("customer's agent", customer_url, mandate=mandate, seed=agent_seed)
    who = agent.query("whoami", {}, A)
    check(who["principal"] == customer.did and who["via_mandate"] is True, "a mandate built by this client is accepted: the agent reads as the customer")
    before = (contract["status"], contract["revision"], states(contract))
    notice_text = "SYNTHETIC reminder: the statement is expected by the agreed date."
    notice, n_receipt, _ = agent.send("contract.notice", {"contract_id": contract_id, "obligation": "statement", "text": notice_text}, A)
    contract = read()
    on_record = contract["notices"][-1]["envelope"]
    check(len(contract["notices"]) == 1 and content_hash(on_record) == content_hash(notice) and principal_of(on_record) == customer.did and on_record["from"] == agent.did,
          "the notice is on the record of the contract, signed by the agent under the customer's mandate")
    check((contract["status"], contract["revision"], states(contract)) == before, "a notice changes no state: status, revision and every obligation are as before")
    events = [e for e in provider.query("events.list", {}, A)["items"] if e.get("contract_id") == contract_id and "notice" in str(e.get("type"))]
    told = json.dumps(events)
    check(len(events) == 1 and customer.did in told and agent.did in told and notice_text not in told,
          "the provider learns of it as an event that names the customer and the signing agent and does not carry the text")
    acknowledged("notice", "the statement", "message contract.notice", notice["from"], "customer's agent (under mandate)", on_record["sig"]["value"],
                 "the customer's agent said this and node A recorded it at that time", "that the provider read it or agrees, or that anything is overdue")

    print("\n12. second milestone: the provider delivers the signed review statement, the customer accepts it and pays")
    delivery, d_receipt, _ = provider.send("delivery.submit", statement_body, A)
    delivery_hash = d_receipt["result"]["delivery_hash"]
    check(delivery_hash == content_hash(delivery), "node A and this client agree on the hash of the statement delivery")
    contract = read(customer)
    stored = ob(contract, "statement")["deliveries"][-1]["envelope"]
    check(verify_object(stored, provider.did) and "mandate" not in stored and stored["body"]["profiles"][STATED]["statement"]["documents"] == [doc["hash"]],
          "the statement is signed by the provider's own key, with no agent in between, about exactly the contracted document hash")
    acknowledged("transport receipt", "the statement delivery", "receipt", d_receipt["node"], "node A (host)", d_receipt["sig"]["value"],
                 "node A validated and recorded the delivery", "that the customer accepted the deliverable")
    acknowledged("professional statement", "document " + doc["hash"][:23] + "…", "message delivery.submit", stored["from"], "provider (own key)", stored["sig"]["value"],
                 "the provider states this result about exactly this document hash", "any licence, any regulatory seal, or the customer's acceptance")
    check(ob(contract, "statement")["state"] == "delivered" and ob(contract, "fee-2")["state"] == "pending",
          "a recorded delivery is NOT an accepted deliverable: the statement is 'delivered', its instalment still 'pending'")
    d_accept, _, _ = customer.send("delivery.accept", {"contract_id": contract_id, "delivery_hash": delivery_hash, "note": "SYNTHETIC note: accepted as delivered."}, A)
    contract = read()
    review = ob(contract, "statement")["deliveries"][-1]["review"]
    check(ob(contract, "statement")["state"] == "accepted" and verify_object(review, customer.did) and review["body"]["delivery_hash"] == delivery_hash
          and content_hash(review) == content_hash(d_accept), "the contract holds the customer's signed acceptance of exactly this delivery")
    check(ob(contract, "fee-2")["state"] == "open" and ob(contract, "fee-2")["settlement"] is None and contract["status"] == "active",
          "an accepted deliverable is NOT a payment: the instalment is open and no settlement record exists yet")
    acknowledged("deliverable acceptance", "the statement", "message delivery.accept", d_accept["from"], "customer", review["sig"]["value"],
                 "the customer accepted this specific delivery", "that the review is professionally correct, or that money moved")
    contract = pay("fee-2", 50000)

    print("\n13. the change order is performed and paid; every payment of the contract is settled")
    minutes, m_receipt, _ = provider.send("delivery.submit", {"contract_id": contract_id, "obligation": "meeting",
                                                                "evidence": [{"kind": "note", "title": "Minutes of the meeting", "text": "SYNTHETIC minutes."}]}, A)
    m_accept, _, _ = customer.send("delivery.accept", {"contract_id": contract_id, "delivery_hash": m_receipt["result"]["delivery_hash"]}, A)
    contract = read()
    check("mandate" not in minutes and ob(contract, "meeting")["state"] == "accepted" and "profiles" not in ob(contract, "meeting")["deliveries"][-1]["envelope"]["body"],
          "the minutes are an ordinary delivery: accepted, and no professional statement is attached to them")
    acknowledged("deliverable acceptance", "the minutes", "message delivery.accept", m_accept["from"], "customer", ob(contract, "meeting")["deliveries"][-1]["review"]["sig"]["value"],
                 "the customer accepted this specific delivery", "that money moved")
    contract = pay("fee-3", 15000)
    paid = [o for o in contract["obligations"] if o["kind"] == "pay"]
    check(contract["status"] == "complete" and len(paid) == 3 and all(o["state"] == "settled" for o in paid) and all(o["state"] == "accepted" for o in contract["obligations"] if o["kind"] == "deliver"),
          "the contract is complete: every delivery accepted, every payment settled")
    check(len({o["settlement"]["instruction"] for o in paid}) == 3 and len({o["settlement"]["sig"]["value"] for o in paid}) == 3 and sum(o["settlement"]["amount"]["amount_minor"] for o in paid) == 95000,
          "each payment has its own settlement record for its own instruction; together they are what the customer owed")
    customer.refused("settlement.instruct", {"contract_id": contract_id, "obligation": "fee-3", "amount": eur(15000)}, A, "invalid_state", 409, "a settled payment cannot be instructed again")

    print("\n14. the client verifies the contract record itself, without trusting the host (spec section 9.2)")
    contract = read(customer)
    for ok, what in verify_contract(contract, A):
        check(ok, what)
    check(read()["revisions"] == contract["revisions"] and read()["terms_hash"] == contract["terms_hash"], "both parties are shown the same revisions, the provider through node B")

    def refuses(alter):
        forged = copy_of(contract)
        alter(forged)
        return not all(ok for ok, _ in verify_contract(forged, A))

    check(refuses(lambda c: c["revisions"].pop(0)), "a record from which the first revision was removed does not verify: the chain is broken")
    check(refuses(lambda c: ob(c["revisions"][0]["proposal"]["body"]["terms"], "fee-2").update(amount_minor=5)), "a record whose signed terms were altered does not verify")
    check(refuses(lambda c: ob(c, "fee-2")["settlement"]["amount"].update(amount_minor=5)), "a settlement record with another amount does not verify")
    check(refuses(lambda c: ob(c, "interim")["deliveries"][-1].update(review=ob(c, "interim")["deliveries"][-1]["lapse"], accepted_by="creditor")),
          "a lapse presented as the customer's acceptance does not verify")
    check(refuses(lambda c: ob(c, "fee-1").update(debtor="provider")), "an obligation shown with another debtor than the parties signed does not verify")

    print("\n15. the node refuses what the specification says it must refuse")
    forged = copy_of(acceptance)
    forged["id"] = "w-" + str(uuid.uuid4())
    status, res = http("POST", customer.home + "/ompp/v0/messages", {"envelope": forged})
    check(status == 401 and res["receipt"]["error"]["code"] == "bad_signature", "an envelope altered after signing is rejected with bad_signature")
    provider.refused("proposal.accept", {"thread_id": thread_id, "proposal_hash": content_hash(proposal), "terms_hash": hash_of(terms)}, A, "already_accepted", 409,
                     "the offer cannot be accepted a second time")
    agent.refused("delivery.accept", {"contract_id": contract_id, "delivery_hash": delivery_hash}, A, "scope_missing", 403, "an agent cannot act outside the scopes of its mandate")
    widened = sign_object({**unsigned(agent.envelope("query", {"q": "contracts.list", "params": {}}, A, ttl=60)), "mandate": {**mandate, "scopes": ["read", "contract:notice", "settlement:instruct"]}}, agent_seed)
    status, res = http("POST", customer.home + "/ompp/v0/query", {"envelope": widened})
    check(status == 403 and res["error"]["code"] == "mandate_invalid", "a mandate widened by the agent itself is rejected")
    outsider = Actor("outsider", customer_url)
    status, res = outsider.ask("contract.get", {"contract_id": contract_id}, A)
    check(status == 403 and res["error"]["code"] == "forbidden", "a third party cannot read the contract")

    print("\nacknowledgement ledger: seven different things, never interchangeable")
    for row in ledger:
        print("  %-24s %-14s signed by %-32s %s" % (row["kind"], "(" + row["about"][:12] + ")", row["signer_role"], row["signed_by"][-12:]))
        print("  %24s proves: %s" % ("", row["proves"]))
        print("  %24s does not prove: %s" % ("", row["does_not_prove"]))
    sigs = [row["sig"] for row in ledger]
    check(len(set(sigs)) == len(sigs), "every acknowledgement is its own signed object")
    signers = lambda kind, about=None: {row["signed_by"] for row in ledger if row["kind"] == kind and about in (None, row["about"])}  # noqa: E731
    check(len({row["kind"] for row in ledger}) == 7, "the ledger holds all seven kinds of acknowledgement")
    check(signers("transport receipt") == {A} and signers("settlement record") == {A}, "transport receipts and settlement records are signed by the node")
    check(signers("commercial acceptance", "the offer") == {customer.did} and signers("deliverable acceptance") == {customer.did} and signers("commercial acceptance", "the change order") == {provider.did},
          "the acceptances of the offer and of the deliverables are signed by the customer, the acceptance of the change order by the provider: never by a node")
    check(signers("acceptance by lapse") == {provider.did}, "the acceptance by lapse is signed by the provider who delivered: it is not the customer's acceptance")
    check(signers("notice") == {agent.did}, "the notice is signed by its sender's agent, and by nobody else")
    check(signers("professional statement") == {provider.did}, "the professional statement is signed by the provider, never by a node or the customer")
    return ledger


# ───────────────────────────── conformance case files (conformance/README.md) ─────────────────────────────

MANDATE_DAYS = 30  # the lifetime the format gives every mandate
WAIT_SECONDS = 10.0  # how long a query with "wait" is repeated
MISSING = object()
PLACEHOLDER = re.compile(r"\$\{([^}]*)\}")


class CaseError(Exception):
    """A step did not go as the case file says, or the case file cannot be played."""


def same(a, b):
    """Equality of two JSON values. Python alone would take true for 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, dict) or isinstance(b, dict):
        return isinstance(a, dict) and isinstance(b, dict) and a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list) or isinstance(b, list):
        return isinstance(a, list) and isinstance(b, list) and len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    return type(a) is type(b) and a == b


def child(value, key):
    """One step of a path: a member of an object or an element of a list."""
    if isinstance(value, dict) and isinstance(key, str) and key in value:
        return value[key]
    if isinstance(value, list) and isinstance(key, int) and not isinstance(key, bool) and 0 <= key < len(value):
        return value[key]
    return MISSING


class CaseRun:
    """Plays the steps of one case from a file in format ompp-cases/0.1 against a node."""

    def __init__(self, spec, url, node):
        self.spec, self.url, self.node, self.vars = spec, url.rstrip("/"), node, {}
        self.define = spec.get("define", {})
        self.actors = {name: {"seed": os.urandom(32), "mandate": None} for name in spec["actors"]}
        for a in self.actors.values():
            a["did"] = did_from_public(ed_public(a["seed"]))
        now = time.time()
        for name, a in spec["actors"].items():
            if "agent_of" not in a:
                continue
            principal = self.actors[a["agent_of"]]
            mandate = {"ompp": "0.1", "object": "mandate", "principal": principal["did"], "agent": self.actors[name]["did"], "scopes": a["scopes"],
                       "not_before": iso(now - 5), "expires_at": iso(now + MANDATE_DAYS * 86400)}
            if "limits" in a:
                mandate["limits"] = a["limits"]
            self.actors[name]["mandate"] = sign_object(mandate, principal["seed"])

    def actor(self, name):
        if name not in self.actors:
            raise CaseError('unknown actor "%s"' % name)
        return self.actors[name]

    def text(self, name):
        value = self.define.get(name)
        if not isinstance(value, str):
            raise CaseError('"%s" is not a defined text' % name)
        return value.encode("utf-8")

    def expr(self, e):
        if ":" in e:
            fn, arg = e.split(":", 1)
            if fn == "did":
                return self.actor(arg)["did"]
            if fn == "in":
                m = re.fullmatch(r"(\d+)([dhs])", arg)
                if not m:
                    raise CaseError("${in:%s} is not a number of days, hours or seconds" % arg)
                return iso(time.time() + int(m.group(1)) * {"d": 86400, "h": 3600, "s": 1}[m.group(2)])
            if fn == "sha256":
                return sha256(self.text(arg))
            if fn == "size":
                return len(self.text(arg))
            if fn == "b64":
                return base64.b64encode(self.text(arg)).decode()
        if e == "node":
            return self.node
        if e in self.vars:
            return self.vars[e]
        if e in self.define:
            return self.resolve(self.define[e])
        raise CaseError("unknown placeholder ${%s}" % e)

    def resolve(self, v):
        if isinstance(v, str):
            whole = PLACEHOLDER.fullmatch(v)
            if whole:
                return copy_of(self.expr(whole.group(1)))
            return PLACEHOLDER.sub(lambda m: self.as_text(self.expr(m.group(1))), v)
        if isinstance(v, list):
            return [self.resolve(x) for x in v]
        if isinstance(v, dict):
            if "$use" in v:
                base = copy_of(self.expr(v["$use"]))  # a variable, otherwise the definition: never changed in place
                for path, value in v.get("$set", []):
                    self.set(base, path, self.resolve(value))
                for path in v.get("$unset", []):
                    self.unset(base, path)
                return base
            return {self.resolve(k): self.resolve(x) for k, x in v.items()}
        return v

    @staticmethod
    def as_text(value):
        if isinstance(value, str):
            return value
        if isinstance(value, (dict, list)) or value is None or isinstance(value, bool):
            raise CaseError("only a text or a number can be inserted into a longer string")
        return str(value)

    def holder(self, root, path):
        """The value that holds the last element of a path, and that element."""
        keys = [self.resolve(k) for k in path]
        for k in keys[:-1]:
            root = child(root, k)
            if root is MISSING or root is None:
                raise CaseError("path %s does not exist" % json.dumps(keys))
        return root, keys[-1], keys

    def set(self, root, path, value):
        holder, key, keys = self.holder(root, path)
        # a member of an object is set or added; an element of a list can only be replaced
        if isinstance(holder, list):
            ok = child(holder, key) is not MISSING
        else:
            ok = isinstance(holder, dict) and isinstance(key, str)
        if not ok:
            raise CaseError("$set: nothing can be set at %s" % json.dumps(keys))
        holder[key] = value

    def unset(self, root, path):
        holder, key, keys = self.holder(root, path)
        if not isinstance(holder, dict) or key not in holder:
            raise CaseError("$unset: no member at %s" % json.dumps(keys))
        del holder[key]

    def differs(self, root, checks):
        """Compare values at paths in `root`; returns the first difference as text, or None."""
        for path, wanted in checks or []:
            value = root
            for step in path:
                k = self.resolve(step)
                if isinstance(k, dict):
                    candidates = value if isinstance(value, list) else []
                    value = next((x for x in candidates if isinstance(x, dict) and all(m in x and same(x[m], w) for m, w in k.items())), MISSING)
                else:
                    value = child(value, k)
                if value is MISSING:
                    break
            want = self.resolve(wanted)
            if value is MISSING or not same(value, want):
                return "%s is %s, expected %s" % (json.dumps(path), "missing" if value is MISSING else json.dumps(value), json.dumps(want))
        return None

    def envelope(self, actor, type_, body):
        a = self.actor(actor)
        now = time.time()
        env = {"ompp": "0.1", "object": "message", "id": "c-" + str(uuid.uuid4()), "type": type_, "from": a["did"], "aud": self.node,
               "created_at": iso(now), "expires_at": iso(now + 300), "body": body}
        if a["mandate"]:
            env["on_behalf_of"] = a["mandate"]["principal"]
            env["mandate"] = a["mandate"]
        return sign_object(env, a["seed"])

    def step(self, s):
        if "run" in s:
            steps = self.define.get(s["run"])
            if not isinstance(steps, list):
                raise CaseError('"%s" is not a defined list of steps' % s["run"])
            for name, value in s.get("with", {}).items():
                self.vars[name] = self.resolve(value)
            for sub in steps:
                self.step(sub)
            return
        expect = s.get("expect", "recorded")
        if "query" in s:
            who = "%s query %s" % (s["as"], s["query"])
            deadline = time.time() + WAIT_SECONDS
            while True:
                _, out = http("POST", self.url + "/ompp/v0/query", {"envelope": self.envelope(s["as"], "query", {"q": s["query"], "params": self.resolve(s.get("params", {}))})})
                got = out["error"]["code"] if "error" in out else "recorded"
                if got != expect:
                    difference = "expected %s, got %s" % (expect, got)
                else:
                    difference = self.differs(out["result"], s.get("check")) if got == "recorded" else None
                if difference is None:
                    return
                # "wait": the outcome and the checks describe what the host reaches by itself or with
                # time, such as the report of a rail or the close of an auction
                if not s.get("wait") or time.time() >= deadline:
                    raise CaseError("%s: %s" % (who, difference))
                time.sleep(0.25)
        who = "%s %s" % (s["as"], s["send"])
        env = self.envelope(s["as"], s["send"], self.resolve(s["body"]))
        payload = {"envelope": env}
        if "sidecar" in s:
            payload["sidecar"] = self.resolve(s["sidecar"])
        _, out = http("POST", self.url + "/ompp/v0/messages", payload)
        receipt = out.get("receipt")
        if not receipt or receipt.get("node") != self.node or not verify_object(receipt, self.node):
            raise CaseError("%s: no receipt signed by the node" % who)
        got = "recorded" if receipt["status"] == "recorded" else receipt["error"]["code"]
        if got != expect:
            raise CaseError("%s: expected %s, got %s%s" % (who, expect, got, " (" + receipt["error"]["message"] + ")" if "error" in receipt else ""))
        if got != "recorded":
            if "save" in s or "check" in s:
                raise CaseError('%s: "save" and "check" need a recorded message' % who)
            return
        if receipt["message_hash"] != content_hash(env):
            raise CaseError("%s: receipt is for another message" % who)
        difference = self.differs(receipt.get("result", {}), s.get("check"))
        if difference is not None:
            raise CaseError("%s: result %s" % (who, difference))
        for name, member in s.get("save", {}).items():
            if member not in receipt.get("result", {}):
                raise CaseError('%s: the result has no "%s" to save' % (who, member))
            self.vars[name] = receipt["result"][member]


def run_cases(paths, url):
    node = descriptor(url)
    passed, failed, skipped = 0, 0, 0
    for path in paths:
        with open(path, encoding="utf-8") as f:
            spec = json.load(f)
        print("\ncases for %s\n  file  %s" % (spec.get("about"), path))
        check(spec.get("format") == "ompp-cases/0.1", "case file format is ompp-cases/0.1")
        needs = spec.get("requires", {})
        missing = [p for p in needs.get("profiles", []) if p not in node["profiles"]] + [r for r in needs.get("rails", []) if r not in node["rails"]]
        if missing:
            print("  skip  node does not offer " + ", ".join(missing))
            skipped += 1
            continue
        for case in spec["cases"]:
            run = CaseRun(spec, url, node["node"])  # fresh keys per case
            problem = None
            try:
                for s in spec.get("setup", []) + case["steps"]:
                    run.step(s)
            except (CaseError, LookupError, TypeError, ValueError) as e:
                problem = "%s" % (e if isinstance(e, CaseError) else repr(e))
            check(problem is None, case["id"] + ("" if problem is None else ": " + problem), fatal=False)
            passed, failed = passed + (problem is None), failed + (problem is not None)
    if skipped:
        print("\n%d case files skipped: the node does not offer their profiles or rails" % skipped)
    if failed:
        print("\n%d cases passed, %d failed" % (passed, failed))
        raise SystemExit("conformance check failed: %d cases" % failed)
    print("\n%d cases passed" % passed)


MOCK_PSP = "https://openmarketplaceprotocol.org/rails/mock-psp"


def extensions(customer_url, provider_url):
    """Payout in another currency, from the outside (spec §9.6).

    The provider writes from its own marketplace; everything is hosted on the customer's.
    Nothing is paid: the rail is the mock of a provider, and this client only recomputes what the host shows.
    """
    node_a = descriptor(customer_url)
    A = node_a["node"]
    can = [c for c in node_a.get("rail_capabilities", []) if c["rail"] == MOCK_PSP]
    offered = len(can) == 1
    print("\npayout%s" % ("" if offered else ": SKIPPED, node A does not offer the mock provider rail"))
    if not offered:
        return
    check(can[0]["simulated"] is True, "the rail that pays out abroad says of itself that it is simulated")
    customer, provider = Actor("customer", customer_url), Actor("provider", provider_url)
    customer.send("participant.register", {}, A)
    provider.send("participant.register", {}, descriptor(provider_url)["node"])  # its home relays for registered participants only
    us = {"country": "US", "asset": "iso4217:USD"}

    def publish(body):
        _, receipt, _ = customer.send("listing.publish", dict({"revision": 1, "side": "request", "category": "service", "valid_until": iso(time.time() + 2 * DAY)}, **body), A)
        return receipt["result"]

    def terms(amount_minor, **more):
        return dict({"provider": provider.did, "customer": customer.did, "title": "Work", "units": 1, "currency": "EUR", "rail": MOCK_PSP,
                     "obligations": [{"id": "work", "kind": "deliver", "debtor": "provider", "what": "Work"}, {"id": "payment", "kind": "pay", "debtor": "customer", "amount_minor": amount_minor, "after": ["work"]}],
                     "cancellation": {"by": "none"}}, **more)

    def proposal(listing, t, seconds=DAY):
        return {"listing_id": listing["listing_id"], "listing_hash": listing["listing_hash"], "seq": 1, "supersedes": None, "terms": t, "valid_until": iso(time.time() + seconds)}

    # ── priced in EUR, paid out in USD ──
    listing = publish({"title": "Work wanted", "units_total": 1})
    provider.refused("proposal.submit", proposal(listing, terms(120000, payout={"provider": {"country": "AU", "asset": "iso4217:AUD"}})), A, "unsupported_payout", 422,
                     "a payout the rail does not offer is refused before anything binds")
    provider.refused("proposal.submit", proposal(listing, terms(120000)), A, "unsupported_payout", 422, "terms that do not say where the payee is paid out are refused on this rail")
    _, offer, _ = provider.send("proposal.submit", proposal(listing, terms(120000, payout={"provider": us})), A)
    _, accepted, _ = customer.send("proposal.accept", {k: offer["result"][k] for k in ("thread_id", "proposal_hash", "terms_hash")}, A)
    contract_id = accepted["result"]["contract_id"]
    _, delivered, _ = provider.send("delivery.submit", {"contract_id": contract_id, "obligation": "work", "evidence": [{"kind": "note", "title": "done"}]}, A)
    customer.send("delivery.accept", {"contract_id": contract_id, "delivery_hash": delivered["result"]["delivery_hash"]}, A)
    instruction, _, _ = customer.send("settlement.instruct", {"contract_id": contract_id, "obligation": "payment", "amount": {"currency": "EUR", "amount_minor": 120000}}, A)
    payment = lambda c: [o for o in c["obligations"] if o["id"] == "payment"][0]  # noqa: E731
    contract = wait_until(lambda: provider.query("contract.get", {"contract_id": contract_id}, A), lambda c: payment(c)["state"] == "settled")
    record = payment(contract)["settlement"]
    receipt = record["provider_receipt"]
    check(verify_object(record, A) and record["instruction"] == content_hash(instruction) and record["amount"] == {"currency": "EUR", "amount_minor": 120000} and record["simulated"] is True,
          "the settlement record is the host's, for this instruction, over the price in EUR, and says that nothing was paid")
    check(receipt_problems(receipt, {"provider": can[0]["provider"], "rail": MOCK_PSP, "instruction": record["instruction"], "amount": record["amount"], "payee": provider.did, "payout": us}) == [],
          "the provider receipt is signed by the provider the host names for the rail, is about this payment and this payee, and pays out where the terms say")
    converted = convert(120000, receipt["fx"]["num"], receipt["fx"]["den"])
    check(receipt["payout"]["amount_minor"] == converted - sum(f["amount_minor"] for f in receipt["fees"]) and receipt["payout"]["asset"] == "iso4217:USD" and receipt["charged"]["currency"] == "EUR",
          "price and payout are two things: %d EUR cents charged, %d USD cents paid out by the mock provider, at %d/%d less %d in fees, recomputed here"
          % (receipt["charged"]["amount_minor"], receipt["payout"]["amount_minor"], receipt["fx"]["num"], receipt["fx"]["den"], sum(f["amount_minor"] for f in receipt["fees"])))
    check(contract["totals"]["customer_owes_minor"] == 120000 and contract["status"] == "complete", "what the customer owed is what the contract says, whatever the payee received")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--cases", nargs="+", help="conformance case files to play against --node")
    ap.add_argument("--node", help="base URL of the node under test, for --cases")
    ap.add_argument("--customer-node")
    ap.add_argument("--provider-node")
    ap.add_argument("--vectors")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--json", help="write the ledger and check list to this file")
    args = ap.parse_args()
    selftest()
    ledger = []
    if args.vectors:
        check_vectors(args.vectors)
    if args.customer_node and args.provider_node:
        ledger = scenario(args.customer_node, args.provider_node)
        extensions(args.customer_node, args.provider_node)
    if args.cases:
        if not args.node:
            raise SystemExit("--cases needs --node")
        run_cases(args.cases, args.node)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump({"checks": [{"ok": ok, "what": what} for ok, what in CHECKS], "ledger": ledger}, f, indent=2)
    print("\n%d checks passed, 0 failed" % len(CHECKS))


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        sys.exit(1)
    except (LookupError, TypeError) as e:
        # an answer without a member this client reads: a failed check, not a crash to be read from a traceback
        print("  FAIL  an answer of the node does not have the shape this client expects: %r" % (e,))
        sys.exit(1)
