# Threat model for OMPP 0.1 and the reference node

Scope: the protocol as specified and the code in this repository, run as intended (nodes
reachable over a network, participants with their own keys). Bounded, local review on
2026-12-23 by the same agent that wrote the code; no independent audit, no penetration test.

## What is protected

| Asset | Why it matters |
|---|---|
| Participant and node private keys | A key is the identity. Whoever holds it can bind its owner. |
| Integrity of proposals, acceptances, deliveries, contracts | They are the evidence of who agreed to what. |
| A principal's money and authority delegated to an agent | The reason mandates exist. |
| Private sections, documents, sealed proposals | Project plans, addresses, prices under negotiation. |
| A listing's capacity | One flat must not be let twice. |
| A node's recorded history | Receipts refer to it; disputes would rely on it. |
| Availability of a node | A host that is down blocks everything it hosts. |

## Who might attack, and what stops them

| Attacker | Can try | Stopped by | Residual risk |
|---|---|---|---|
| **Outsider on the network** | Read or alter traffic; replay captured messages | Signatures over canonical bytes; signed audience; message id per sender. Confidentiality needs TLS, which the reference node does not provide itself | Without TLS everything is readable. A captured query can be replayed until it expires |
| **Unknown participant** | Flood a node with registrations, listings, proposals, documents | Body limit 3 MB; document size limit; schema bounds on every list and string; publishing needs registration; storing documents needs standing at the node | **No rate limit, no quota, unbounded growth of journal and memory.** A public node can be filled up |
| **Counterparty** | Accept a withdrawn, replaced or expired proposal; change terms or plans after agreement; freeze a contract by silence; fill its record with notices or proposals; mark it as disputed; take a prepayment and vanish | One live proposal per chain, cited by hash; every change needs both signatures; the contract keeps the listing and plans as cited; a review period can be agreed; limits on what one side can add; notices change nothing | The host decides order and time. **A prepayment without a delivery cannot be undone alone.** Refusing every delivery blocks a contract. No dispute process |
| **Competing bidder** | See or infer others' bids, or who else was invited; write into their thread; take capacity twice; read a rival's remaining budget | Threads readable by two parties only; same answer for "forbidden" and "does not exist"; atomic acceptance; events never name the winner; budget told only to agent and principal | A bidder learns that the listing closed, not who won. The host sees all bids. An invited party can pass on what it reads |
| **Agent with a stolen or misused key** | Spend, release or waive more than allowed, in one step or many; prepay; rewrite existing contracts; award work to itself; sign what only the principal may sign | Mandate: scopes, per-contract and total limits, categories, nodes, validity window; principal-only acts; revocation at a node; proposals die with a revoked mandate | Total limit is per node. Revocation is per node and needs the principal to act. Within the mandate the agent can do damage |
| **Stolen principal key** | Everything that principal can do | Nothing in v0.1 | No rotation, no recovery. Identity is lost with the key |
| **Malicious or compromised host** | Read what it hosts; refuse, delay or reorder messages; lie about status; forge a contract | It cannot forge a party's signature, so it cannot invent a proposal, acceptance or delivery or change terms; clients verify receipts, listings and contracts themselves; receipts commit to the node's history | It can read everything it hosts, favour one bidder by ordering, withhold, or go offline. Receipts make misbehaviour provable only to those who kept them |
| **Malicious relay** | Drop, delay, read forwarded messages; forge the host's answer | Clients check that the receipt is signed by the addressed node and cites their message hash; the relay cannot alter a signed envelope | It reads what it forwards, including sidecars, and keeps queued messages in its journal. It can drop messages |
| **Malicious peer or index** | Invent, alter or steal listings; point a listing at another host; feed impossible data; pose as another node; redirect | Every indexed record is checked: host signature, owner signature, audience, hash, id, revision, real times; peers are pinned by key | An index can omit and can serve stale status. A peer can answer with very large responses (no size cap on what a node reads from a peer). First contact without a configured key trusts the URL |
| **Request forgery through a node** | Make a node fetch an internal address | A node contacts only operator-configured peer URLs; nothing in a message is ever dereferenced | Operators must not configure untrusted peers pointing at internal services |
| **Operator or anyone with disk access** | Edit history; read keys and private data | Journal is hash-chained and replay re-verifies every signature; a node refuses to start from an altered journal; key file is owner-readable only | The operator can read everything on its node and holds the node key in a plain file. A re-signed, re-chained history contradicts earlier receipts only if someone kept them |
| **A stranger's message to an agent** | An inquiry or notice with instructions in it; an address that points to an internal service | Tool descriptions say that such texts are the other side's words; no node follows an address; the client follows one only when its agent asks to, checks the key there, and reads nothing but a signed descriptor | A model can still be talked into things its mandate allows. An adapter on a machine with internal services should not be given addresses from strangers |
| **Inquiries as a way around access rules** | Hand a document to a third party after one's own access was revoked; an agent that gives documents away; "resolved" read as an acceptance | Only what the sender is entitled to without a listing or another inquiry can be handed over; an agent needs `access:grant`; an outcome changes nothing and counts only from the party asked; no professional statement in an inquiry | Whoever could read a document can copy it and send it by other means. What was handed over in an inquiry cannot be taken back |
| **Owner of a listing with a mechanism** | Read proposals before the mechanism allows it, by a query or by what an error says; accept another proposal than the rule allows; change the listing under those who answered | For as long as a rule of the profile says so, a thread is sealed from everybody but its author, and every message of such a party about it gets the same answer, before anything about its proposals is looked at; a rule of the profile is asked before every acceptance, withdrawal and decline; a listing names its mechanism as critical and keeps it for its whole life; a node that no longer offers the profile lets nothing be proposed or accepted under it; what the mechanism came to is stated in a record the host signs | **What a mechanism guarantees is its profile's to say, not the core's.** The host reads every proposal it hosts, also a sealed one, and its result is its word: nobody can check that nothing was left out. With the operator of the host an owner can do anything |
| **Rail adapter or provider that lies** | Report a payment that did not happen, the same transfer twice, another payee, another amount; pass off another payment's receipt | A rail that pays out abroad reports with a receipt signed by the provider's key; the host checks key, instruction, payee, place, asset, the equation and that the reference is new, and otherwise records nothing; the client checks the same from the contract record | A provider that signs a false receipt is believed: the host has seen no money. The provider key is the operator's word in the descriptor. **Only a mock exists**: its key is public and its receipts prove nothing outside tests |

## Design properties this rests on

1. **Everything binding is a signature by the party it binds.** Nodes sign only receipts,
   status records, descriptors and settlement records.
2. **The public record contains no private data by construction** (salted commitment), so no
   filter has to be right.
3. **Authority is explicit and narrow**: scopes, limits, expiry, principal-only acts.
4. **State is a replay of signed messages**; local tampering is detected.
5. **A node acts outward only toward configured, pinned peers.**
6. **Different acknowledgements have different names and signers** (spec §1.1).

## Found and fixed during this review

| Finding | Effect before the fix | Fix |
|---|---|---|
| A time such as `2027-13-45T99:99:99Z` matched the schema but parsed to "not a number" | Every comparison with it was false: an envelope, proposal or relay entry with such a time would never have expired | Times must be real instants; checked for every time in a message and in peer records; unit and protocol tests |
| The UI passed an absent optional element to `replaceChildren` | The text "null" would have appeared in lists | Absent parts are dropped; caught by the DOM stand-in test |
| Budget sums near 2^53 could lose precision | Theoretical bypass with absurd amounts | Sums must stay exact or the check fails |
| Independent reviews, later the same day | | |
| A proposal stopped counting against the budget while its listing was closed; the listing could open again | An agent could commit twice its total limit | It counts until it can never be accepted; tests |
| Paying and waiving on one contract were checked separately | Twice the limit per contract | Held against the limit together |
| Revoking a seen mandate counted as owning it | A bidder could read a rival's remaining budget | Only agent and principal are told |
| The client checked signatures, not what a message was | A lying host could show a rejection as an acceptance, or a contract signed by an agent without authority | Type, contract, citation, authority and every derived state are checked; `verification.test.js`, `gaps.test.js` |
| Naming a document's hash gave access to it | Confidential documents | The namer must be able to read it already |
| `listing.closed` named the acting bidder | Losing bidders learnt who won | Names the host |
| A full disk: a message was acknowledged and half-written | Lost message, node would not start | Written completely or taken back, no receipt |
| Offering a new profile could keep a node from starting | Anyone could prepare it with one listing | Replay does not depend on what is offered today |
| A document was recorded before it was written | On a full disk the node acknowledged it twice and did not start again | On disk first; written whole or not at all; a node that cannot vouch for its record stops recording |
| A contract made its listing's documents readable without asking whether the owner could pass them on | A remembered hash and a helper gave the document | Settled when the proposal is made, by the owner's own entitlement |
| Nobody compared a descriptor with the address it came from; redirects were followed | Messages and documents went through a stranger; a node could be made to fetch internal addresses | Address must match; no redirect is followed |
| The client took a relay's word for the host's | An acceptance that never arrived looked recorded | A relay can only refuse, in its own name; every receipt is matched to its message |
| Limits followed the listing as revised, and sums hid ceilings | Category and budget could be walked around | The listing as cited counts; fixed amounts count on their own |
| Derived identifiers were not checked for collision | Infeasible to exploit at 96 bits, but silent overwrite if it ever happened | Explicit refusal |
