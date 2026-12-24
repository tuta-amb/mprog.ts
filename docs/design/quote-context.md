# Preserve a quote's native contextual type

**Open Stage C release hold.** These probes are not a shipped guarantee and are
not an implementation proposal by themselves. The result ABI's already-checked
public contract must not be confused with a contextual type used to construct a
quote.

## Native evidence (TypeScript 7.1.2)

A builder can first construct a rich typed quote and then return it as a narrower
`Quote<T>`. The covariance is ordinary TypeScript. The existing result witness
and final assertion use only the narrow return type. They can consequently
recontextualize the literal's own method receiver and reject the valid body.

```ts
export function row(): Quote<{ read(): number }> {
  const value: Quote<{ inner: number; read(): number }> = quote {
    ({ inner: 42, read() { return this.inner } })
  };
  return value;
}
```

Native authoring accepts it. Ordinary TypeScript with a pretyped local object
accepts the corresponding function, executes `42`, and emits a declaration
whose detached consumer cannot access `inner`. The actual C CLI rejects it
with TS2339. The accompanying TDD fixtures also reproduce a private primitive
type alias shadowed in the caller and an extra contextual callback omitted from
the public type. User-authored `satisfies` with the correct application-side
rich type is a positive control, not a blanket workaround for the compiler.

Neither the constrained result witness nor the concrete overload solves this:
they correctly present the public type. Native erased alternatives
`satisfies unknown`, `satisfies {}`, `satisfies object`, const assertions, a
non-null assertion, a comma expression and a dead conditional arm do not
preserve the original native method receiver. An extra contextual callback can
also acquire implicit any. A plain assertion to a wider type is not an
independent directional proof.

Copying the authored annotation can be incorrect even if it prints cleanly:
`type Host = number` is an author-stage declaration. A caller's `Host` may
denote `string`, and the compiler correctly rejects an explicitly authored
stage-one `satisfies { inner: Host; ... }`. Do not bypass that check by inserting
the same text automatically. A native inferred contextual object type can
also differ from the authored target. A zero-error checker query at one point,
or a type display observed after semantic checking, does not establish that
all its inner expressions were checked in the wanted context.

## Required proof boundary

Preserve two separate things:

1. The authentic construction context of an authored expression quote.
2. The authentic public instantiated result type at the application site.

Investigate extending the existing quote/type-witness machinery rather than
adding another type serializer or changing TypeScript's inference rules:

- `projection.ts` and `definition.ts` already own the authored native quote
  view and coordinate spans. Use the native host checker here.
- `type-recipe.ts`, `type-proof.ts` and `reflection-frame.ts` already carry
  native type occurrences and replay them against authentic instantiated
  caller types. Extend the origin model only when a contextual type really
  requires a new origin; do not merely carry a string.
- `CaptureLedger` in `capture.ts`, `capture-evidence.ts`, `generated-owners.ts`
  and `compiler-selection.ts` preserve native binding/receiver facts and
  relevant signatures. Reuse their declaration/owner reasoning rather than
  inventing a parallel notion of receiver identity.
- `runtime.ts` owns the opaque trees, composition and reflection adoption.
  `compiler-proof.ts` already checks the independent directional result.
  Use the existing overlay loop for native caller rechecks.

* Identify the native projection's own quote-helper call and its body by
  driver-owned ranges, not textual matching. Obtain the actual body context
  and the resolved helper's instantiated payload from TypeScript; verify the
  canonical Quote declaration. They need not be the same type.
* For a proposed context witness, use native type-node construction and
  binding. Establish type identity against the authentic original context or
  an equally checked native replacement in a **single checker** at the same
  lexical/inference site. Preserve the native receiver, contextual parameter
  and overload/declaration observations in the real body. In particular,
  validate a proposed `satisfies` context natively rather than assuming it
  preserves the previous inferred type. Do not introduce an executable helper.
* Reify names only with the existing binding provenance. For a genuinely
  closed primitive alias, native reification may use its intrinsic type rather
  than the alias name. For instantiated generic contexts use the existing
  reflected argument recipes and host-call lifetime/substitution evidence.
  A named/nominal type whose declaration cannot be represented in the caller
  must fail rather than bind to a same-spelled or merely assignable type.
  The TDD negative declares a host private-branded class as an implicit
  contextual callback parameter; native authoring accepts the quote, but
  the caller owns a distinct identically named class with a different brand.
  The eventual failure should identify the inaccessible contextual type.
  Implicit native library types (such as array/tuple forms) also need the
  declaration proof, not just a scan for free identifier tokens. Avoid a
  limited parallel grammar/checker.
* Retain the proved context on the opaque **quote instance**, not a mutable
  variable name or the enclosing builder's declared return type. Preserve the
  type witness with existing runtime fragment cloning, splicing and
  promotion across host calls. If a syntax fragment is discarded, do not force
  or reify its hypothetical context. If a captured caller expression is used,
  keep its existing capture/native contextual evidence rather than inventing
  an author-stage context for it.
* In the application proof view, bind and check the actual surviving fragment
  with the authenticated construction context. Verify its uncast operand
  independently against the authentic public result using the existing native
  result obligation. Then emit the necessary ordinary erased context/type
  boundary, recheck the actual source, preserve its native reference/flow
  semantics and publish only the original public ABI. Never leave a
  build-only import, type or runtime identity helper in the shipped program.
* Use both the native editor projection and the build driver as witnesses.
  A standalone editor should not have to know which narrower builder will
  later return a quote in order to type-check its authored body.

Whether the implementation needs an explicit context witness in every quote
or only those whose native checked context differs must be decided by native
probes. Do not retry arbitrary failed body syntax with a looser type, choose
a context from the diagnostic wording, or add a special case for object
literals with a property named `inner`.

## Release gates beyond the red fixtures

Test closed and generic contextual object/function fragments, declaration
aliases and shadowing, captured syntax, fresh actual object methods and
function properties, nominal/private identity, nested/spliced/promoted
expression fragments, discarded macros, native overload/receiver and
contextual callback identity, wrong actual result, suppression boundaries,
result widening and never flow. Use actual CLI + detached native declaration
consumer + runtime execution. The existing owner/receiver and private binding
negative cases must continue rejecting, and a caller's extra implementation
properties must not leak through the public result.

This is a staging proof feature, not a reason to relax the ordinary result
witness. The three negative public acceptance fixtures on the TDD branch
remain release blockers until an independently reviewed implementation passes
them. Explicit application-side `satisfies` is the verified current fallback
when its type spelling is actually portable; it should not be required in
ordinary use.
