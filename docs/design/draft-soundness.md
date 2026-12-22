# Soundness contract: move syntax, not strings

**Status: design proposal and release tests, not a list of implemented features.** “Sound” here describes the staging boundary. It does not mean that TypeScript proves arbitrary JavaScript safe. This proposal needs neither a TypeScript fork nor a second type checker.

## The promise

A macro can compute with data, build syntax, and compose someone else's syntax. These are different operations. No operation guesses which one was meant from a string, the spelling of a variable, or a singleton TypeScript type.

Consider this definition in a macro module:

```ts
export function cap(input: Reflect.Quote<number>, max: number): Reflect.Quote<number> {
  return quote {
    ((v: number) => v > ~{max} ? ~{max} : v)(~{input})
  };
}
```

An ordinary TypeScript caller writes `cap(next(), 10)`. The compiler hands the macro *syntax* for `next()` and the *value* 10. It never runs `next`. The emitted code calls it once because the author put the input in one position. The local `v` belongs to the new arrow, even if the caller has a different `v`. The caller sees `number` before and after expansion.

The language adds only the rules below. TypeScript still owns parsing ordinary TS nodes, resolving names and modules, contextual typing, overload selection, generic inference, assignability, control-flow analysis, declaration generation, and JS emit. Project compiler options matter; the target check must be the application's actual check, not a toy program with friendlier options.

## 1. Stage and identity

- At expansion time a macro body is at stage 0. The body of a quote is one stage later. The expression in a splice is one stage earlier than the surrounding quote body. Stages are *relative*, not global timestamps. A source expression captured from a caller is target-stage syntax, not a value from the macro's process.
- Use the native checker to resolve references in a nonexecuting projection. For lexical variables, parameters, type parameters and other local declarations, a direct use requires the declaration's stage. Apply this to actual bindings in the correct TS namespace; `typeof x` as a type refers to a **value** binding. Property keys and labels are not ordinary variable reads.
- Library globals and explicit imported dependencies can persist across stages *only* if the same declaration is made available at the target. Do not capture a different caller binding named `Math`, `Array` or `Promise`. Reuse an equivalent binding, synthesize a collision-free import that preserves dependency identity, or issue a diagnostic. A runtime import and a compile-time helper import are not interchangeable.
- A fragment carries its category, original spans and the identities of free declarations; reflecting a type does not turn its display name into a reference. A generated declaration gets a fresh identity per *instance*, not merely per source offset. This can be side data on TS syntax and unchanged text spans. There is no reason to define a public AST class per TypeScript construct.
- Inserting a fragment requires that every free identity is reachable at that insertion site. Equal name and equal type do not suffice. References to declarations *inside* a copied fragment are rebound to the corresponding fresh copy; references to caller syntax, enclosing quoted declarations and imported identities stay put. Top-level expansion may close over the caller's real scope, not undeclared globals.
- The same rule applies to lexical context whose name isn't a normal identifier: `this`, `arguments`, private fields, `super`, `new.target`, and control targets such as `return`, `yield`, and `break label`. For example, an arrow with a free `this` must not gain the receiver of an unrelated generated method. Preserve the owner or reject that move at the authored span. Accept ordinary control flow *inside* the quoted owner. Do not implement a parallel JS control-flow engine; if a fragment cannot be checked in an equivalent native context, diagnose that case rather than type-check it in an invented lambda that changes its meaning.

### Counterexample: levels are necessary, not sufficient

Inside a quote, `(p: Person) => ~{p.age}` is illegal. `p` exists when that function is called, not when the splice computes. Conversely, in a macro with `n: number`, `quote { n + 1 }` cannot capture `n`, but `quote { ~{n} + 1 }` is valid. Both mistakes can pass an ordinary JS closure type check.

Now let a splice inside a generated function stash `quote { p }` in a macro-local variable. Returning that fragment after leaving the function must fail, *even if* the caller has a different `p: Person`. Inserting it inside a descendant splice in the same generated function is fine. This distinction requires binding identity, not stricter type annotations. The [Scala 3 macro specification](https://docs.scala-lang.org/scala3/reference/metaprogramming/macros-spec.html) is useful precedent for level checking; mprog.ts must also respect TypeScript's spelling/namespace rules.

## 2. Splices and names

| Destination determined from native syntax | What may enter | What may not happen |
| --- | --- | --- |
| Expression | Authenticated `Reflect.Quote<T>`, a supported primitive lifted as a literal, or a reference to an explicitly generated binding | A string or an object with a `source` field becomes executable text |
| Statement list | An authenticated statement fragment, an ordered list of them, or the empty list | An array is implicitly converted to comma text; a sequence is silently accepted where one expression is needed |
| Type | A reflected type witness bound to an actual TS type in an expansion | A display string, an inaccessible private type, or an unrelated type parameter of the same name is substituted |
| Generated declaration/reference | An opaque identifier token shared by its declaration and intended references | Equal hint strings create an intentional binding relationship |

Preserve the parse tree and grouping of an inserted expression, including precedence, optional chains, and the distinction between a method reference in callee position and a stored function value. Inserting `a + b` into `2 * ~{e}` must not become `2 * a + b`. Code parameters represent syntax, so normal JavaScript semantics of the *resulting syntax* still apply. Primitive numbers preserve `-0` where supported; undefined does not accidentally reference a caller variable named `undefined`.

An identifier token requests a binding with a readable hint. It does **not** mean “look this string up at the destination.” To intentionally refer to a caller binding, take a quoted argument from that caller or an explicit token from the author who owns the binding. These two routes provide intentional binding without a capture-by-name primitive. Object keys are data: after freshening a local `count`, `{ count }` still has a property named `count`; destructuring `{ count }` still reads that property. Native final syntax checking is authoritative for whether a particular minted identifier is legal in its destination.

Do not claim to preserve `Function.prototype.toString`, debugger-generated names, or identifier lookup by strings via direct `eval`. If supporting reflective source-text behavior would invalidate a promised hygiene rule, diagnose or document it, not silently weaken the rule for normal code.

## 3. The argument boundary determines expansion order

**Data formal, e.g. `n: number`.** Accept only an expression with a specified closed, effect-free value; if it cannot be established, reject at the argument. Start from primitives, deep closed data literals, and an explicit small list of pure operations with native JS semantics. No evaluation of caller methods, getters, spread iterators, constructors or arbitrary JS. Arrays/records, if accepted, are fresh immutable compile-time data, not references to application objects. An `as const` assertion does not freeze a runtime object.

A checker returning the type `3` for `sideEffect(): 3` is **not** a proof that replacing the call by 3 preserves its effects. For an identifier alias, also prove that reading it would observe the same already-initialized immutable value. “Its declaration appears earlier in the source” is insufficient:

```ts
run();
const length = 3;
function run() { return makeValidatorArr<Person>(length); }
```

Here the read would occur before initialization although the use is spelled after the declaration. Support an intentionally small, demonstrably safe alias rule (e.g. a dominating completed primitive initialization in the same straight-line execution region). Reject uncertain cases and suggest passing syntax. Do not build a whole-program purity or definite-execution analyzer merely to accept another spelling.

**Syntax formal, e.g. `e: Reflect.Quote<T>`.** Check the ordinary caller expression natively against `T`, then give the macro its typed syntax with lexical identities and origin, *without* executing it. Pick the argument mode from the resolved macro signature/intrinsic type identity, not a heuristic based on which expressions happen to look constant. Generic inference and contextual typing of callback arguments should behave as they do for the projected signature.

A macro may drop syntax, repeat it or move it into a closure. There is no implicit “exactly once” promise for syntax arguments. The author can write ordinary quoted TS to bind it once, as `cap` does. This should be visible in the macro's public signature/docs, not a hidden optimizer decision.

**Strict slots force, syntax slots suspend.** An outer macro that needs a closed constant can first expand the nested macros necessary to produce that value. A syntax slot captures the nested call without running it. Example: if `drop(e: Reflect.Quote<number>)` returns `quote { 0 }`, `drop(noisyMacro())` checks the inner call signature but must not *invoke* it. Residual macro calls in accepted output expand with the preserved binding, even if emitted by another macro. Actual evaluations follow one specified order (source order for siblings); no side-effectful memoization keyed only by source text. Do not use blind innermost-first traversal for both modes.

## 4. Type witnesses and the public type contract

1. At a macro application, take instantiated type arguments from the native resolved signature. Type witnesses are bound to the declaration **and invocation**, not a mutable map keyed solely by the string `"T"`. A helper that reuses the name `T` must not pick up an outer generic's witness. Use explicit witness passing if implicit generic forwarding isn't supported.
2. Expose type kind and fields as lazy views on the checker's semantic graph. Recursive types must terminate on demand; unsupported/unresolved types remain explicit. Never infer a validator for `"yes" | 3` by classifying it as `string | number`, drop optionality, or treat `any` as a concrete shape. Type reflection is not a promise that every structural type has a runtime recognizer.
3. At a type hole, carry the checker identity and an origin-aware type node/reference. Use native TS construction/checking to preserve the type in the target scope. A printed `typeToString` is a diagnostic, **not** portable type syntax. A generic `T` or an unexported unique-symbol key may not be nameable at the destination; reject when no equivalent reference can be established. Never fall back to `any`.
4. Check the projected definition and each instantiated expansion. Even an unused expansion must satisfy the resolved public result type. Also preserve that **public** type at the caller boundary: overload resolution, type inference and declarations must agree before and after expansion. Checking assignability and then exposing the verified result as the declared type are separate operations. Example: a macro declared to produce `string` that emits the literal `"x"` must not make an overload for exactly `"x"` appear only in the final build. `satisfies R` alone checks without sealing the type; an unchecked `as R` alone seals without checking. Do not invent type compatibility tests in JavaScript; the native checker decides.
5. Produce the final program with the same project settings as ordinary TS. No fabricated non-null assertions, fake branch reachability or `any` shims to make diagnostics disappear. TypeScript may require an explicit annotation for a caller's assertion-function binding; if the build supplies it implicitly, the **same caller** must get matching editor inference/diagnostics or the UI must honestly report the discrepancy. Synthetic scaffolding is never the location the user must edit.

**Non-guarantee.** A macro returning a function with `asserts x is Person` whose body is empty can type-check while accepting numbers. `any`, user assertions, inaccurate ambient declarations, and mutation keep TypeScript's ordinary semantics. Distinguish native type acceptance from runtime validation correctness. See TypeScript's [note on soundness](https://www.typescriptlang.org/docs/handbook/type-compatibility#a-note-on-soundness) and [narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing). The validator example must check actual values independently, including holes, nulls, wrong lengths and wrong field types.

## 5. Failure is part of the interface

A category mismatch, unrepresentable dependency/type, illegal stage crossing, extruded binding, unresolved constant, non-macro invocation, changed overload or exhausted expansion budget must not emit partially checked JS. Report a primary span in authored source, the relevant declaration (where applicable), and the shortest useful macro expansion trace. Keep TS diagnostic codes for ordinary TS errors. Source locations and completion edits should be tested with CRLF and astral Unicode characters, not only ASCII.

An expansion-round limit catches recursive *expansions*, not a macro that never returns. Build-time macro code is trusted; a worker with a time/size/depth budget can enforce cancellation, not make arbitrary Node code safe. Stage-0 code must never run to answer editor completions, check projection diagnostics, or discover exports. Deterministic output is promised for deterministic macro inputs and code, not for a macro reading a clock or mutating external state. On a failed build, leave prior outputs intact.

## Conformance corpus (independent oracles)

The input patterns here are test **requirements**, not statements that today's prototype passes. Test through the actual compiler and editor entry points. Where IDs stand for a diagnostic category, assert the symbol/span as well as the error.

| Fixture | Oracle that rules out a weaker implementation |
| --- | --- |
| 01. `quote { n }`, `quote { ~{n} }`, and `quote { (p: number) => ~{p} }` | Forward and reverse crossings reject *at the use*; explicit lifting works. A property key named `n` is unaffected. |
| 02. Caller `temp = 100`; macro quotes a local `temp = 1` and adds caller syntax `temp` | Runtime result **101**, not 2. Changing caller/local spellings independently does not change it. |
| 03. Open inner quote referring to a generated parameter | Same owner succeeds; escape into a sibling, another invocation of the same static quote, or a same-name/same-type scope rejects. |
| 04. Insert a reusable statement fragment with a local twice | Local copies don't collide or conflate reads; both bodies run. Dynamic token identity remains distinct from hints. |
| 05. Destructure defaults/rest and return `{x}` after collision | Returned object uses the original key and value; no changes to unrelated property accesses, labels or type/member keys. |
| 06. Program shadows `Math` with a type-compatible different implementation | A definition-site call to global Math retains identity or reports the conflict; never silently calls the local. Test a user-defined `Reflect` also. |
| 07. Capture syntax from a method that contains `this`, move it into a different receiver | Preserve source receiver or diagnose unsupported move. Do not accidentally rebind it. Repeat with a valid nested arrow and a free control target. |
| 08. Splice `"a + b"`, `quote { a + b }`, a type witness and an ident token | String is data, expression groups, type/identifier valid only in correct context. Object with a handwritten `source` property is not a fragment. |
| 09. Pass `sideEffect(): 3`, a TDZ alias, a mutable object alias or a getter | Data slots reject without running caller JS. Syntax slots preserve target-time effects; dropped/duplicated/once-bound inputs give 0/2/1 runtime calls. |
| 10. `strict(plusOne(2))` vs `drop(noisyMacro())` | Nested strict macro runs as needed; dropped syntax isn't forced. A *returned* nested call does expand. Record event order separately from result. |
| 11. Instantiated, shadowed, private and recursive types; optional/literal fields | Native semantic identities and finite traversal; either faithfully reify or name a specific diagnostic. A display string alone is not evidence. |
| 12. Incorrect generated return; macro with narrower literal than its public signature | Unused incorrect result still fails; correct narrowing doesn't change public overload selection/inferred declaration. |
| 13. Claimed validator accepts wrong values | Native checker and runtime oracle are separate assertions; invalid inputs must throw, valid inputs pass, and caller `unknown` narrows to the element array. |
| 14. Repeated/cyclic output, runaway macro execution, failed rebuild | Bounded failure with expansion trace; cancellation handled independently, no partial/replaced previous outputs. |
| 15. Native editor completion in incomplete quote and macro module containing a top-level throw | A completion edit changes `p.na` to `p.name` in the actual source; no macro ran. Verify diagnostic spans, navigation and caller type parity. |
| 16. Native TS project with no macros; projected one with ordinary dependencies | No semantic differences on unchanged TS. Validate using the real tsconfig and checker, not snapshots of emitted text alone. |

### What the experiment establishes, and where it must be challenged

The local experiments give us promising ingredients: TS symbol-based stage checks, literal/fragment separation, actual editor-writeback, and final native checking. They are not a conformance certificate. In particular, a source-offset test in constant evaluation does not establish dominance; per-round text replacement does not model syntax-argument demand; `typeToString` plus interpolation does not transport type identity; a successful TS assignability check does not prove editor parity or true runtime assertions; an in-process loop does not bound execution. Resolve these one at a time against the independent oracles above. Prefer an explicit, well-located rejection over silently accepting a program with different meaning.
