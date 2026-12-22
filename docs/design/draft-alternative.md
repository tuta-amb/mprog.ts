# Syntax values, not strings

**Independent design proposal. Not a description of shipped behavior.** The smallest interesting macro is a function that takes syntax apart and returns different syntax. TypeScript should still decide what that syntax means. A macro author should not have to construct a `CallExpression` to write a call, and an application author should not have to learn a new call syntax.

## One contract with two clocks

The application is ordinary TypeScript. A macro import selects certain calls for expansion; it does not make its neighbors run at build time. The macro implementation is ordinary TypeScript *at build time*, with a way to quote application code and splice results back in. These are the two directions across the same boundary:

| Operation | Meaning |
|---|---|
| Quote | Record checked syntax, including its lexical bindings. Do not run it. |
| Splice | Evaluate the hole at build time and insert its syntax at the indicated application position. |
| Reflect | Obtain a witness for a type selected by TypeScript at this macro invocation. Not a string and not run-time type information. |

Model a piece as `Syntax<sort, T>` with a hidden set of required bindings and an origin. This is notation for the specification, **not** a public replacement AST to maintain. An expression has a TypeScript type `T`. A sequence of statements has no value type. A type witness can supply type syntax. A fresh name, when necessary, stands for one binding, not arbitrary source text. Use TypeScript's own nodes, checker and printers (or retained source slices with binding metadata); do not publish a parallel class for every TypeScript construct.

Start with two **colors**, build and application, not a runtime evaluator for an unlimited tower of languages. Inside a build-time splice one can construct another quote, and inside that quote another splice, indefinitely. A quote that would survive in final application JavaScript is a stage error. Generating an ordinary call to another macro is fine: the driver expands it before emit.

## Spelling: a choice, not two languages

The requested spelling is attractive:

```ts
export function orElse<T>(a: Code<T | undefined>, b: Code<T>): Code<T> {
  return quote { ~{a} ?? ~{b} };
}
```

Here `Code<T>` is the expression-quote type (the design can spell it `Reflect.Quote<T>`). `quote { expression }` should have one interpretation. Recommend a separate explicit **statement sequence** form, here called `quote.stmts { statements }`, for generated statements, including declarations. An object literal need not become a labeled block because a semicolon was added. A named function expression need not silently become a declaration. A single expression used for its effects can always be placed in a statement sequence. Do not classify semantic meaning by the final semicolon, string contents, or a failed parse-and-guess loop.

There is a useful **no-new-grammar alternative**, especially if the delimiter recognizer starts looking like a JavaScript parser: make `q(e)` and `$(meta)` typed intrinsics; `q.stmts(() => { ... })` quotes the callback's *body*, not a call to the callback. The parser sees valid TypeScript everywhere. `q((p: Person) => p.name.slice(0, $(limit)))` preserves normal completion and the exact AST for the arrow. The intrinsic is identified by its imported symbol, so a local function named `q` is just a function. For a type hole one can use a checker-recognized witness alias `TypeOf<typeof shape>`. This is a serious alternative, **not a recommendation to expose two interchangeable public APIs**. The arrow serves only as a parse carrier; it must not make `return` or `break` from a different owner legal.

**Decision rule:** keep the requested `quote {…}` / `~{…}` if a bounded surface adapter can delegate ordinary grammar to native TypeScript. The carrier above is a good parity oracle even if never public. If supporting the preferred spelling would mean copying regex-vs-division, template, JSX, or type grammar from the compiler, present the tradeoff and choose a supported grammar, not a fork. Let the compiler tokenize/parse ordinary code in its actual syntactic context. A scanner without parser-directed rescanning is not evidence of full grammar coverage. Test incomplete input separately from accepted build input.

## Application law: data by value, syntax by need

A parameter in a macro declaration states **what the macro receives**, not a new demand on every caller:

| Definition parameter | Caller sees | At expansion |
|---|---|---|
| `n: number` | `number` | Must supply a compile-time constant. Pass its value. |
| `x: Code<T>` | `T` | Capture the caller expression and its lexical context. Do not run it. |
| type parameter `T` | ordinary type parameter | Use the TypeScript-resolved instantiation, explicit or inferred. |

An export returning `Code<U>` presents a caller signature returning `U`. Synthesize this signature structurally from the *declared export*, preserving type parameters, constraints, parameter optionality, predicates and assertion signatures; do not attempt to derive higher-kinded generic signatures with conditional types that erase polymorphism. No coercion of arbitrary unions such as `Code<T> | T` and no implicit transform of nested structures. A macro may offer two named operations if it genuinely needs different calling conventions.

```ts
import { orElse, plusOne, validator } from "./tools.tmacro" with { type: "macro" };

const chosen = orElse(load(), fallback());        // expands to load() ?? fallback()
const check = validator<Person>(plusOne(2));      // strict length becomes 3
```

1. Resolve the outer callee to a **specific imported symbol**. A shadowing parameter with the same name is not a macro.
2. Type-check the call against that signature. Capture syntax parameters unexpanded; evaluate constant parameters in declaration order, expanding their nested macros only as needed. Even a fragment that will be dropped must have well-formed, source-type-checked arguments.
3. Apply an ordinary build-time function with an invocation-scoped type environment. Re-expand the returned syntax wherever macro calls remain. Recheck promised type **and** final use context.
4. No implicit runtime function for a macro. `[1, 2].map(plusOne)` is not silently a normal call; give a diagnostic if a macro binding leaks. Compose ordinary build-time functions in macro modules; do not paste workarounds into the caller.

Blind postorder expansion is wrong for the more expressive contract. A `discard(x: Code<number>)` macro returning `quote { 0 }` must not execute a nested `failAtBuild()` from its discarded argument. Conversely, `validator<Person>(plusOne(2))` must expand the length before building the validator. A compiled `orElse` must run `fallback()` only when JavaScript's `??` would. An inner macro that *survives* inside emitted code is expanded at build whether or not the eventual runtime branch is taken. Repeated expansion needs deterministic budgets and an expansion stack, not a blanket ban on recursion (a recursive macro can decrease a constant).

Do not introduce an interpreter for arbitrary application expressions. A constant is derived from a small, published side-effect-free syntax: literals; parenthesized/type-only wrappers; proven initialized immutable bindings; specified operations over already-known primitive operands. Use actual JavaScript primitive arithmetic, do not infer values from singleton *types*. A call with return type `3` need not be a constant; erasing it could erase an effect. Mutable/object aliases, getters and arbitrary calls are not constants by optimism. Either use `Code<T>`, or generate complex static values in ordinary trusted build-time code. Reject a read of a `const` whose initializer has not run at the original location; do not redefine the temporal dead zone.

## The useful freedom is lexical

```ts
// Derived combinator, not another compiler primitive.
function letOnce<A, B>(e: Code<A>, body: (v: Code<A>) => Code<B>): Code<B> {
  return quote { ((v: A) => ~{body(quote { v })})(~{e}) };
}
```

The callback receives syntax referencing the generated binder `v`. It can build anything type-correct that refers to that binder. `e` is inserted as the outer call argument, so it evaluates once at the original site; no assumption that a getter or `next()` is pure. The lexical arrow is real emitted code, not an invisible transformation across a caller's `await` or `yield`. This example presupposes the macro's reified type parameter `A` is available in type position. If the language instead requires explicit type witnesses, `A` there means a splice of that witness, never the spelling of a build-only type alias.

Such combinators are preferable to making every user call `gensym`. Freshen a generated binder and **all** its references together. On repeated insertion, internal binders receive fresh identities; free references retain theirs. Printing `{ temp }` after renaming the binding must yield `{ temp: temp$1 }`, not change the public property key. A caller's `temp`, a macro's `temp` and a property called `temp` are three different things. Type and value meanings of the same identifier can differ.

Stage checks alone do not enforce scope. Storing `quote { v }` in a global during `body` and later splicing it outside that arrow is an error, even next to a different binder named `v`. Check required lexical identities at insertion, including the **owners** of `this`, `super`, `arguments`, private names, labels and abrupt control. A declaration inside its own quoted function can use `return`; a naked fragment cannot capture its inserter's function by accident. Use TypeScript's binder plus a small provenance table rather than building a second resolver. At final print/reparse, either references resolve to their recorded owner/declaration or the expansion fails with its origin. This is analogous to [Racket's lexical syntax objects](https://docs.racket-lang.org/reference/syntax-model.html) and [Scala's stage and scope checks](https://docs.scala-lang.org/scala3/reference/metaprogramming/macros.html), without importing either language's entire expander.

One optional `Name` primitive suffices for genuinely dynamic private binders: mint a token once and use that same token for declaration and references. Two fresh tokens hinted `"x"` remain distinct. A name hint need not become a user-visible public name. A splice of `"x + y"` in an expression is *the string* `"x + y"`. A reflected field named `"a-b"` becomes a computed key, not source text. Expression substitution honors precedence; a splice of `a + b` as a multiplicand cannot turn into `a + b * c`.

## Observation, types and declarations

To be more than a template engine, code needs an eliminator as well as a constructor. Start with **read-only native AST inspection** of captured syntax plus a way to capture a verified *child* as a fragment with the parent's lexical provenance. An arbitrary observed expression is `Code<unknown>`, not `Code<any>` the author can relabel at will. Provide type witnesses or checker queries for narrowing. Do not accept arbitrary mutable nodes, undecorated offsets, or raw strings as hygienic fragments. Shape-specific matchers are library code over the native AST. Defer a new pattern language until real consumers justify it.

`Reflect.getTypeArg<T>()` should expose semantic, lazy, snapshot-scoped type information. `Box<number>` must reflect a numeric field, not `T` or the display string `"number"`. Keep semantic identity distinct from printable/use-site type syntax; keep literal types distinct from their broad primitive. A recursive type is not an invitation to eagerly copy its entire graph. A type splice must either produce native type syntax whose bindings can be transported to that location or fail with a location. Never round-trip `checker.typeToString` into the parser as if it were a certified type node.

For the array validator, reflect each object's fields, generate quoted statement fragments, splice those into one array-element loop, and assert `T[]`, not `T`. A *particular validator* supporting finite records of required primitive fields must reject `any`, unions it doesn't implement, index signatures, methods, optionals, branded/intersection fields or classes it can't validate. That is **not** a limit of the macro language. Reflection gives information; it cannot prove an assertion function actually checks its claim. Type safety is relative to TypeScript, including its explicit assertions and `any`. Do not advertise stronger soundness than native checking.

Do not let arbitrary expansion invent caller-visible exported names without a declared interface. Generated local functions, types and classes are ordinary pieces of syntax. Public APIs should use a static entry point (e.g. `export const { parse, print } = derive<Shape>()` with an appropriate declared result) or a separately invoked code generator with a generated declaration artifact. Editor completion cannot depend on guessing which exports a user script will create. For macros promising `asserts` signatures, the stock checker can require an explicit annotation on a caller binding (TS2775). A compiler-side annotation alone does not guarantee editor parity in an untouched `.ts` file. Show a checked explicit-signature example or a dedicated caller projection; don't suppress the diagnostic globally.

## Phase imports and tools

Ordinary typed implementation helpers operate at build time. Runtime helper references in a quote must not depend on magic globals from the build process. One possible policy with no extra keywords: an imported symbol referenced in a quote is a request to **transport that module export**, not to run its module while editing. Resolve it from the *definition* module, rebase the generated import, alias hygienically, and prove the use site resolves to the same export. If package exports or module conditions make this impossible, diagnose it; don't emit a private absolute path or bind an identically named caller export. Side-effect-only imports need an explicit phase; choose build phase by default. Implementations that cannot support transport should initially reject those uses, not copy the raw import string. These are library/module semantics, not permission to alter TypeScript's resolver.

Use one projection for author checking/editing and a distinct semantic build pass for expansion. The native [TypeScript content mapper](https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html) can expose a canonical imported signature and mapped author code. It is **not** a checker for cross-stage captures and cannot substitute for the final caller type check. Completion/hover/diagnostic mappings point at original UTF-16 spans. The build owns user macro execution; no editor operation evaluates macro-module initializers, even to discover overloads. The driver must verify assignability to the **instantiated declared result**: if a macro promises a number but produces a string and its result is discarded, merely type-checking the surrounding statement would miss the error.

Treat executable macro modules like build scripts, not untrusted data. No dynamic evaluation of caller arguments. No promise that arbitrary trusted Node code is pure, isolated, or deterministic. A user-invoked trusted build may use a child process with explicit inputs/limits and an actionable error if the worker exits; that is not a security sandbox. Opening a dependency in an editor must not start the build. Reuse the installed/pinned TypeScript compiler for parsing, binding, inference, project resolution, type checking, declarations and emission. Add **only** boundary recognition, projection/provenance, staging checks, constant extraction, reflection, expansion and orchestration.

## Release gates that adjudicate the design

These are proposed black-box tests, not claims of completed features:

| Case | Required observable outcome |
|---|---|
| `orElse(load(), fallback())` with counters | First argument once; fallback iff nullish. No macro runtime import. |
| Strict `make(plusOne(2))` vs syntax `discard(failAtBuild())` | Inner macro needed only by the first expansion. Both calls checked against declared signatures. |
| `make(getLength())` where `getLength(): 3` has an effect | Constant diagnostic on the argument; no execution. |
| Macro parameter bare in quote; generated function parameter read inside a splice | Both rejected on the original reference. A shadowing same-name binding at the correct stage is accepted. |
| `letOnce`, shadowed caller name and shorthand `{v}` | Correct result, exactly once; object property name unchanged. |
| Fragment stored then emitted outside generating loop/function | Extrusion diagnostic even if insertion scope contains same spelling. Free `break`/`this` cannot change owners. |
| Statement array contains a number; name token used as a type | Sort diagnostic. No raw interpolated program fragments. |
| Type contains inherited, instantiated, optional, literal and recursive fields | Native checker evidence is accurate; specific validator refuses unsupported shapes. |
| Repeated splices of grouped expression, astral/string keys | Precedence/grouping and data preserved, no accidental identifiers. |
| Unreachable or ignored consumer result of wrongly typed expansion | Still fails the macro's own return contract. |
| `p.na` completion with CRLF/astral prefix, unfinished quote and throwing macro initializer | Accept replaces only `na` in original `.tmacro`; no build or initializer. |
| Generated runtime import of package helper from nested path | Same export under TS resolver; otherwise a diagnostic with both module locations. |
| Expander returns another macro call or recurses non-productively | Valid finite residuals expanded; bounded, located failure with expansion trace otherwise. |
| Install a packed release into a clean project; call ordinary `tsc` vs build driver | Documented CLI emits runnable JS and native editor gets public signatures. Never imply ordinary `tsc` executes macros. |

**Recommendation:** adopt lexical syntax values, explicit strict-vs-syntax argument semantics and a first-class statement sequence; make `letOnce` and similar conveniences derived. Keep familiar quote/splice spelling if parser-delegation tests support it. Do not ship a duplicate type system, a second JavaScript parser, a bespoke language server, a general evaluator, arbitrary declaration injection, or an unchecked raw-code hatch to avoid making a hard design choice.
