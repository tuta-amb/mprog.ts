# Preserve a quote's native construction context

**Open Stage C release hold.** This is a design proposal and a set of native
TDD gates, not a shipped guarantee. The public macro result witness is necessary
but cannot recover the context in which an earlier quote was constructed.

## Native evidence (TypeScript 7.1.2)

A builder can first construct a rich quote and return it as a narrower
`Quote<T>`. Ordinary TS accepts the covariance:

```ts
export function row(): Quote<{ read(): number }> {
  const value: Quote<{ inner: number; read(): number }> = quote {
    ({ inner: 42, read() { return this.inner } })
  };
  return value;
}
```

Native authoring and a stock typed-local implementation accept it. Runtime is
42, while a detached declaration consumer cannot access `inner`. The C CLI
rejects with TS2339. Two more real failures cover a host primitive type alias
shadowed at the call site and an extra contextual callback (TS7006).

The defect can also be silent:

| Native control | Observed C CLI behavior |
| --- | --- |
| Construct under `Quote<{inner?:number;read():string}>`, infer a required `inner`, then return the required public type. The method calls a reflected residual macro on `this.inner`. | Author's native selected type argument is `number \| undefined`. The real emitted application instead reflects `number`, despite no diagnostics. |
| Construct under `Quote<{read(x:string):string}>` with a captured overloaded `pick`, then return public `{read(x:"m"):string}`. | Author selects the native string overload (returns "B"); final native source selects the literal overload (returns "A"). Both programs check. |
| Construct without a contextual type: `const q=quote{~{make}()}` for `make:<T>()=>T`; assert that opaque quote to `Quote<string>` in the builder. | Author's actual inferred payload is unknown, but actual CLI re-infers the call as string under the later public result and accepts. The build-time assertion did not prove that output. The ordinary generic Set factory likewise changes Set<unknown> to Set<string>, without a user-authored runtime cast. |
| Construct a literal with a rich inferred payload, then splice it. The extra properties can be selected by later quoted syntax. | The real rich splice prints number:99 instead of union:99; a disjoint public {extra:number} also loses the union observation. C-only hides extra (TS2339), while direct satisfies C rejects the same extra (TS2353). Explicit authenticated C/I-shaped syntax is the native control. |

Neither the old constrained result witness nor the concrete overload supplies
the missing proof. `E satisfies unknown`, `satisfies {}`, `satisfies object`,
const assertions, non-null, comma, a dead conditional arm and an untyped identity
call do not reliably preserve native receiver context; an omitted contextual
callback may acquire implicit any. A plain assertion cannot prove assignability.
Blind context retries based on diagnostics cannot catch the silent cases.

## Three authentic types, not one

For each *authored expression quote occurrence*, retain three distinct native
facts where applicable:

- **C**, the construction target: the payload of the canonical contextual
  `Quote<C>` on the driver-owned projected quote-helper call, obtained from
  `checker.getContextualType`. The genuine absence of C is its own state, not
  unknown, never, the inferred payload, or an empty object.
- **I**, the inferred regular payload: the helper's actual native, resolved
  type argument T (from its checked signature), not the annotated return type,
  nor a type printed from a fresh object literal. I may have more fields,
  narrower properties and different signatures than C. Check the real helper
  and canonical Quote declaration; if these identities or the native context
  cannot be established, fail closed.
- **P**, the instantiated public result of the application-facing macro
  call, already authenticated by the result ABI. P is not construction
  metadata and can differ from C and I.

The native body is checked under the actual author's context and lexical
binding. Capture its observed receiver, contextual parameters, relevant
declarations and overloads (including instantiated type arguments) that
could change when reconstructed. C alone is not a certificate for those:
in a native probe a contextual target with only optional `inner` omitted
the literal's extra method. The original quote inferred number for that
method's `this.inner`, yet forcing `E as C` made it number or undefined.
This is why the final native observations must be checked, even if both
types and all diagnostics look plausible.

## Typed data splices have an authentic native payload too

A surviving primitive data hole is not necessarily semantically interchangeable
with an untyped literal. The native author projection binds the genuine scalar
overload of its private expression-hole helper, whose inferred return type is
part of the surrounding quote's checked program. Native evidence:
`n=~{flag?11:22}` in a generated class has type `11 | 22` in the author
projection; naïvely rendering `n=11` instead gives the actual caller field
type `number`. A generated `const n` can instead become the single literal
11. A subsequent reflected residual therefore selects a different native type
argument despite equal scalar runtime values. Existing open generated receiver
and closure checks also detect this discrepancy.

Extend the same native witness and occurrence transport to this narrow case:

- Establish the actual driver-owned native expression-hole invocation and its
  selected strict primitive overload in the original and unchanged peer
  author snapshots. Certify its real native returned I, including native
  regular versus fresh literal identity. No recovery type or guessed syntax.
- Attach the immutable I witness only when the actual splice value is a live
  primitive scalar expression. A returned Quote, identifier, reflected type
  or statement-list token retains its existing distinct transport. Both
  expression and statement quotes may carry expression-position data holes.
  A dormant data hole does not reify a hypothetical witness.
- At the real caller insertion, use the same finite bare or erased inferred
  boundary candidates. Independently require the actual uncast scalar to be
  assignable to I and the outward native identity to match I, including its
  authentic literal freshness. A fresh literal is not automatically the
  original regular literal. The candidate must preserve the original decoded
  ECMAScript value; no executable helper, custom field or variable behavior,
  or custom overload resolution is introduced.
- The native result, residual signature and existing generated-owner/capture
  contracts still apply unchanged. Retain marker evidence when a later
  surviving syntax argument copies it. Test actual generated field and local
  const/let contexts, overload/type-argument selection, and old generated
  closure/receiver positive and negative controls. A missing native proof
  remains a located hold rather than a fallback to string-to-code or P.

## Extend the existing proof machinery

Do not design a second type serializer/checker:

- `projection.ts` / `definition.ts` own the native authoring view. Identify
  the actual helper/body using private driver ranges, not a lookalike name.
- `type-recipe.ts`, `type-proof.ts`, `reflection-frame.ts` already transport
  authenticated native type occurrences. Extend the origin model only for
  necessary construction/inferred witnesses; do not ship display strings.
- `CaptureLedger`, `capture-evidence.ts`, `generated-owners.ts`,
  `compiler-selection.ts` supply declaration, owner, scope and selection
  reasoning. Reuse their native evidence. Cross-checker Type.id equality
  and matching type displays are not evidence. A captured formal callable's
  selected overload belongs to its genuine native signature; establish its
  corresponding selected caller signature and bound declaration, not an
  overload number guessed from matching names.
- `runtime.ts` owns immutable opaque quote instances, cloning, composition,
  and reflection adoption. `compiler-proof.ts` owns the final independent
  result obligation. Integrate into the existing overlay loop.

### Author-side witness

Use native type-node construction (`NoTruncation`) in an appropriate neutral
lexical scope to obtain candidates for C and I, and bind native peer witness
nodes at the original lexical scope/statement-list context in a check-only
author snapshot. Keep the authentic helper invocation unchanged. Reacquire
its canonical contextual payload and inferred slot in that same checker.
Certify candidates against those authentic types using the existing
`retainsTypeIdentity` and genuine declaration anchors. Verify native
diagnostics, not merely a recovered Type. Do not reconstruct unknown
lexical positions or perturb initial helper inference to make a candidate pass.

A finite candidate of neutral native syntax may expand a primitive alias
`type Host = number` to number, so a caller's `Host = string` is irrelevant.
Copying author annotation text would bypass staging: an explicitly authored
stage-one use of build-only Host is correctly rejected. A named host-only
alias may need a *native transparent-alias certificate* establishing that
its expanded actual type is the same type and that no nominal owner is
lost; do not relax `retainsTypeIdentity` globally or erase aliases by
spelling. A host-local class's private brand cannot be recreated by a
same-named or structurally similar caller declaration. Diagnose an
unrepresentable nominal/inaccessible context.

In a configured project, a direct reference to an actually retained
ordinary global declaration root can use [native ambient owner evidence](context-ambient-root.md).
This finite authority neither imports an unavailable type nor changes the
independent public declaration consumer proof.

For an open contextual type, identify actual active builder type parameters
by their native declaration and slot. Reuse the existing frame-slot
reflection and host-call substitution recipes; no replacement of matching
identifier text, new type evaluator, or arbitrary type-level interpolation.
A signature-local generic T (including one shadowing the builder's T) is
a local native binder, not a frame slot. Preserve its binding and scope.
Implicit native library identities also need proof (e.g. arrays/tuples),
not a free-name scan. If an open type depends on an inaccessible host helper,
or the lexical/substitution evidence cannot be established, fail closed.

A reflected type splice is not interchangeable with a builder parameter of
the same static type. In `((_x: ~{left}, _y: ~{right}) => ...)`, two live
tokens can both be typed `Type<T>`. The author projection gives each type
hole a private alias of the same native extraction helper. When TS prints a
callable using that alias, first bind it to the exact generated declaration,
relocated operand and use site. The regenerated peer must have the same
native carrier and payload. Only then may the whole alias use become an
ordinal slot in a recipe. If that proof is lost, do not pick a token by
display text or static type equality. The alias is never emitted. The
ordinary splice captures its token once in source order and shares its
existing lease and reification with the construction witness.

### Quote instance and demand

Store an immutable paired witness and native contextual observations on the
opaque authored quote instance. Keep provenance per construction occurrence,
not the enclosing variable, builder declaration or final rendered string.
When an instance is nested/spliced/cloned, freshen its binders and keep the
witness and its UTF-16 occurrence ranges attached to that exact fragment.
Use existing lifetime/promotion/adoption machinery when a child exports a
quote to its parent. A saved alias to an expired reflection frame must not
gain another lifetime. A dormant, uninserted quote does not force or reify a hypothetical type
witness. A visible syntax argument to a surviving macro still undergoes
the existing native preflight, even if that macro later discards it. When
that preflight needs contextual evidence to determine the real signature
or reflected type arguments, check that evidence nonexecutingly; do not
invoke a discarded child or emit a recipe only for dead application
syntax.

Captured caller syntax is different: keep its actual capture/context/native
selection evidence. Do not attach an invented author context to it.

### Caller overlay and emitted expression

Check surviving instances in the receiving **private native overlay**, after
the required child/residual expansions settle. Bind authenticated C and I
at the actual output location and verify selected native facts on the real
raw body, including receiver/owner, contextual callbacks, overload and type
arguments and the surviving binding ledger. Preserve native staging order:
a contextual residual call must see its correct native context before its
builder is invoked.

Use a finite set of candidates drawn solely from native authenticated
types: ordinary bare expression; an erased C boundary with an outward I
boundary; or an I context if the checker genuinely proves that it reproduces
the original observations. Test native contextual facts, not whether a
particular error disappears. A plausible representation when C is present
is `((E as C) as I)`: the inner assertion can provide a contextual type
without the fresh excess-property restriction of `satisfies C`, and the
outer boundary restores the genuine richer inferred type for surrounding
syntax. Neither assertion is evidence of compatibility. Another candidate
may use an ordinary erased type expression when that faithfully preserves
the native context. The exact eligible form is subject to native proof.

Require independent directional checks of the actual **uncast** operand,
then the native inferred type, then each boundary: raw E -> authentic regular
I; I -> C (when C exists); I -> P (when this fragment is returned as the
public macro result). Do not check the outer assertion against itself.
Use the existing native structural-subtype/regular-type checks to avoid
mistaking fresh-object excess checks for unsoundness; do not allow the
inferred type used in the proof to change merely to satisfy the target.
Use uncompromised native diagnostics, declaration identity, no error-recovery
types, and recheck the actual final expression. For a nested fragment the
outward I must already be available to its containing quote, not postponed
until the public P seal. C and P may be different even when I is assignable to
both; a direct C-to-P cast or a C-only splice can reject or hide valid
members despite a sound underlying I.

Absent C is not an excuse to infer from a new context. A later promised P
must not turn an originally unknown return-only generic into string.
Likewise, a genuine no-context fragment may remain bare only when the
native observations and outward inferred result survive. Do not
indiscriminately wrap a directly called never-returning expression, literal
widening, method/callee reference, or captured expression: the existing
native flow, receiver/value boundary and widening contracts still apply.
No executable identity helper, build-only type import or synthetic brand
may remain in the application.

For a configured quote such as `quote { ({ pick }) }` where `pick` is a
named runtime import, the native printer may offer `{ pick: typeof pick }`
instead of an anonymous function signature. Those signatures can look alike
while losing the imported function's declaration identity. Use the named
candidate only when the query and the original field bind to the same import
in the author project. In the caller's private proof, bind it to the import
already required by that *copy* of the raw field. A shadow, sibling alias or
different runtime target cannot supply the proof. This does not make a new
import live: the emitted record stays bare, and a discarded one adds no edge.
An ambiguous field (spread/computed key) or unsupported import cannot grant
this named witness. The renderer writes an authenticated `__proto__`
shorthand as `["__proto__"]: alias` to keep it an own data property;
the source colon-form setter is not such a field. The normal native runtime
condition and output checks still apply to every surviving edge.

If no candidate both preserves all original contextual observations and
satisfies the actual native proof, reject there with the contextual-witness
location/provenance. Do not add a per-property context synthesizer,
custom overload resolver, or special syntax based on which diagnostics
were produced.

## Preserve actual inline caller capture, without inventing author context

A syntax argument that is an authored inline function literal may have a
native callable type in the original macro application that changes when
inserted in generated control flow. A stock TS unreachable inline invocation
can infer a callback returning never even though the original checked macro
argument, its contextual type and its resolved syntax-formal all have the
native callable returning void. Equal runtime side effects do not certify
that changed signature.

Only a genuine direct captured arrow/function expression (possibly enclosed
in native transparent parentheses) may carry this separate caller evidence.
Reacquire the literal's actual native callable at the unchanged original
application, independently of the selected formal. A `Quote<unknown>`,
`Quote<any>` or generic syntax formal does not erase this obligation. Bind
and verify a native type-node candidate while that argument ordinal and
its declarations still exist; replay checks the saved receipt, not a fresh
argument at the use site. If the type cannot be certified, a surviving use
is an error at the original argument. A discarded capture remains inert.

A live captured fragment may try its exact original bytes bare or within
an erased native callable boundary. Independently check that the uncast
function is assignable to its authenticated callable type and that its
outward native type and selected signatures retain that type. For a
simple array-returning callable, native empty-array inference may differ
from the spelling of `never[]` only in its implicit Never element; require
the same native array target, exact callable inputs and native construction
proof. An empty tuple is not such an array. Ordinary lexical, contextual
parameter and callee-selection proofs still apply.

This is not an author-side C. Do not wrap identifier/member references, add
a runtime identity helper, or make an exception for arbitrary unreachable
code. The surrounding native call, dangling-else/statement boundaries,
receiver and evaluation order remain unchanged. Verify stock native
reachable and unreachable branch controls, wrong original argument ordinal,
changed callable types and actual runtime effects.

A function literal inside a larger captured expression is not itself a direct
argument and does not receive an erased wrapper. Preserve its own native
inferred return and type predicate by its original source range, just as for
its contextual parameters and selected overloads. When the surrounding
conditional, comma expression or invocation moves, recheck those observations
at each surviving insertion. A shorthand method in an object literal can receive the same native contextual return as an arrow-valued property and receives the same observation, never an expression wrapper. A matching runtime value is not evidence for a changed native signature; discarded syntax still imposes no surviving proof.

An ordinary captured array literal can also receive tuple context after a
move. If its original native type was an unbounded Array, require the actual
literal at insertion to retain its native Array declaration owner; a tuple
does not satisfy that shape obligation. This is not element-type identity:
`(1|2)[]` may widen to `number[]`, and already fixed tuples may widen to
arrays. Other native assignment, binding and selected-overload checks remain.

A surviving constructed array must also retain its actual donor type in the
native direction: a wider element type may not be inferred as a narrower one
just because another expression masks the change in the overall result. Use
the original argument's authenticated native annotation in a private check,
then compare that type to the actual receiving literal by native assignment.
Copies and recaptures cannot replace earlier obligations with a later wider
one. Equal native displays cannot prove unchanged anonymous member owners;
closed plain data surfaces may additionally preserve exact native type
parameter owners, as may an actual named callable with a closed native
signature. Other opaque member types require the native directional proof.

An authored type query preserves its native selected type as well as its
value-space binding. In an actual anonymous record, a native selected member
can have the same displayed type and defining declaration in different
instantiations but refer to different nominal owners. Record the actual
selected member declaration and native member type, following nested
anonymous data surfaces and genuine callable signatures within a bounded
observation. A native instantiated callable, or a callable declared within
the original captured syntax, also preserves its actual selected native
signature. Retain the actual local callable owners encountered in the query's
native type, including constituents of a union. Those obligations survive
recapturing only the query, with the original local declarations outside
that smaller fragment. Named alias
recursion keeps its existing native evidence; unprovable anonymous cycles,
index surfaces or ambiguous callable signatures may be unavailable. Do not
enumerate arbitrary nominal/library objects or declarationless global
namespaces. A demanded unnameable proof is diagnosed; discarded syntax
never forces it. For example, a block-bodied generic function
can give the private native proof a lexical statement scope not available in
an otherwise opaque concise body. Neither the proof declarations nor their
bytes enter emitted application source or maps. Native assignment patterns
are not constructed arrays.

Likewise, a directly authored primitive literal property in a captured object
can acquire an unintended narrower native property type when the object moves.
Authenticate the actual selected property's single declaration in both native
revisions; the initializer's literal alone is not the property's type. Only a
genuine intrinsic scalar property may keep its original native type or widen
to the original literal's native scalar base. Ordinary shorthand, computed
keys, user aliases and nonliteral initializers do not acquire this special
evidence. An overwritten property is not the selected member. The proof is
directional, retains the original source location, and cannot infer a new
property type at a replayed macro call.


## Direct captured callable return covariance

For an ordinary captured callable, exact native callee preservation remains
the default. One narrowly certified alternative permits a covariant native
return when the actual original syntax-formal and its exact pre-edit caller
argument are authenticated. Require concrete single native signatures with
the same inputs, receiver, selected native declaration and type arguments;
preserve the actual caller callable instead of manufacturing a wrapper.
The native assignment from the actual callable to the formal is necessary,
but is not itself permission to change a selected call.

A native direct `void` operand on both sides may discard the selected return
(the normal TypeScript void-assignment rule); an arbitrary expression
statement, callee, or enclosing comma expression is not that operand.
Other selected-return changes must be native covariant. Reassignment,
forwarding from another macro invocation, stale captures, same-spelling
other argument slots, or ambiguous, generic and overloaded receivers do not
gain this exception. Captured syntax retains its authentic lexical owner and
the original occurrence is checked against the capture ledger before
expansion; every emitted copy has its own provenance.

## Initial implementation scope and release gates

First independently certify closed C/I (including a native-proved primitive
alias), actual contextual receivers/callbacks, the dual inferred/public
boundaries including extra properties, and genuine no-context preservation
or rejection. Extend to active export generic slots and nested/promoted
fragments only through the existing native witnesses and reflection adoption.
Preserve whole-quote ownership, signature-local binder shadowing, and native
global/nominal declaration identity. An unsupported private named type, open
helper-local context, or mixed excess-member context with no proved candidate
stays an explicit HOLD/located failure, not a silently broadened feature.

The actual TDD fixtures require editor/author acceptance, real CLI, native
selected overload/type-argument evidence, a detached declaration consumer,
and execution where appropriate. The explicit native C/I boundary controls
must not leak hidden fields to the caller. Add positive generic T=string
vs number contexts (including a signature-local T), child promotion,
clone/splice with a disjoint public type, contextual callback and excess
properties, and a dormant discarded quote; add wrong result/receiver,
different overload with equal return, nominal shadow, changed generic
slot, current suppression gates, and independent wrong-context cases.
For generic scope, use a quote rendered under an active export's T whose
contextual callback uses T even when P omits the callback. Invoke with both
string and number. Add a separately declared `method<T>(x:T):T` inside that
same contextual type and verify the local binder is not substituted from the
active export's T. Repeat when a checked child builder creates the fragment
and the parent later splices it; the child slot belongs to its actual
instantiation, not the parent by name. Keep wrong explicit slot and expired
saved-reflection negatives.
Keep direct never flow, native literal widening, external callee/typeof
reference semantics, and all capture/private-owner negatives. Run at least
three independent review passes on design and eventual implementation.

This is a quote-construction staging feature, not relaxation of the public
result witness. The red acceptance fixtures remain release holds until a
reviewed native implementation passes. Explicit portable application-stage
context is the verified current workaround, not a requirement of the
intended language.
