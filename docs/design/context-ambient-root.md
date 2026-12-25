# Native context bindings for retained ambient roots

**Bounded Stage D proof; not a release claim.** A configured project with an ordinary
root `types.d.mts` containing `export {}; declare global { interface Packet {
n: number } }` passes stock TS checking. If a captured `packet => packet.n`
is saved by one application and called inside a quote returned by another,
its original inline type receipt is valid, but the enclosing authored call's
construction witness previously rejected the actual global `Packet` as unnameable. An
ordinary author-context callback under `Packet` had the same problem. Merely
accepting the name (or structural shape) is unsafe.

## Authority, not a new type serializer

1. Extend only the external **type-reference bindings** of the existing
   `ContextRecipe`. An ordinary authoring program has no such capability;
   the configured author-peer adapter supplies evidence from its selected
   native project. The receiving peer must use the selected configured
   application project, not the first program or an inferred project.
2. Admit one exact non-generic native global type symbol with a singleton
   declaration in an actual ordinary retained declaration-file root. Verify
   the native global type symbol against the actual reference/declaration
   symbol, not text. Native root membership, exact source owner, ordinary
   source metadata and absence of mapper, supplement, redirection or
   external library ownership are required. Only a direct identifier type
   reference without type arguments uses this receipt, not arbitrary
   instantiated type syntax. Do not implement an eligibility
   grammar for the interface's property types.
3. Transport only that declaration binding's source identity (selected
   configured project, actual native filename and metadata, declaration
   kind/range, digest of unchanged native root bytes). Reacquire it in the
   unchanged native author sibling and every actual receiving type peer.
   Native symbols determine which declaration is being certified. No
   path guessing, new imports, reconstructed record, or display strings
   grant authority. A same-shaped local declaration, a replaced provider,
   missing root or changed source revision cannot satisfy this witness.
   The receiving configured worker already has the original selected
   project and native discovery's retained source membership. Reacquire the
   original selected symbol there, then compare the actual native symbol
   families using the existing bounded declaration-family worklist from
   `configured-ambient-profile.ts`, factored to accept a selected symbol
   pair. Every nonlibrary dependency must be actually retained and retain
   its original native metadata/bytes; reject mapper/runtime or newly
   generated owners. Reuse the existing public-owner demand traversal for
   implicit scalar, selected member and conditional/key dependencies where
   the family walker alone is insufficient, seeding the actual declaration
   demand rather than a whole project or all globals. If those existing
   proofs cannot establish the demand, do not admit it.
   Unlike public declaration validation, a context peer has no emitted
   declaration roots to visit. A reachable ordinary source's actual
   type-only declaration therefore keeps its native dependency demands.
   Do not treat an ordinary executable value or module implementation as
   another type-only declaration: those dependencies remain a located
   unsupported context rather than broad scanning of implementation bodies.
4. Original capture receipts, inferred payload, public result, selected
   callable signatures and direct-callback variance remain independent
   proofs. Do not broaden default-library declaration observations or
   runtime/host import transport. A foreign saved inline receipt cannot
   authorize another invocation's variance, even with identical source.

The existing author-peer graph check compares source membership/bytes,
native metadata, imports and ambient contributors before admitting its
aliases. Native discovery and final configured publication already compare
the retained graph across build-root cuts, and check the selected revision
before writing. An unchanged root must not conceal a changed dependency's
declaration or native type meaning. Reuse the existing guards and actual
declaration demands; do not introduce a global graph scan.
Every receiving peer must still independently bind and check the actual
type in its lexical scope before a residual builder can execute.

## Frozen gates

- Real configured CLI with explicit retained `Packet` root: a saved
  donor callback is called from a zero-argument replay in a second file;
  the native checker and actual JS agree (42). Separately construct a
  contextual authored callback under the same global symbol, with an
  enclosing residual call, and publish its real public declaration.
- A recipient-local, identically spelled and shaped `Packet` must reject
  before the residual executes; an equally shaped decoy must not preserve
  a dropped build-only ambient provider. Keep the last good output and
  publication receipt bytes unchanged.
- In native selected sibling proof snapshots, rebind the same authored
  recipe against unchanged root bytes (positive) and the same exact
  path/range with a different closed member type (negative). Both
  separately check as ordinary TypeScript; matching owner filenames or
  spelling is not enough. Changing an actual implicit scalar, conditional,
  tuple or global receiver supplier also rejects, while an unrelated
  augmentation does not. An actual retained ordinary declaration dependency
  cannot be substituted or removed.
- Existing shadowed original-inline-owner, same-spelling parameter,
  private nominal, generic slot, configured publication and variance
  controls remain mandatory.

Unproved imported/local aliases, merged declarations, unavailable type
dependencies or any other unresolved native owner remain located holds.
An application-internal ambient owner is not a standalone published
owner. A public declaration that exposes it must separately pass the
native consumer of that declaration's actual entry closure.
In particular, this does not change capture identity for a separately
recreated anonymous contextual parameter type. That needs its own native
ownership proof or remains a conservative rejection.
