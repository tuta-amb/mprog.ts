# mprog.ts: two phases, one TypeScript

**Language contract · revision 1.1 · design target, not a release claim.** This document settles the choices explored in the [design drafts](design/). The [architecture](design/architecture.md) describes how to satisfy the contract without a TypeScript fork. The [quality gates](design/quality-gates.md) say what evidence earns a claim of support.

A macro is a build-time TypeScript function that returns typed syntax for an application. **Quote code; splice values or code; let TypeScript decide what the result means.** Ordinary application code remains ordinary TypeScript.

```ts
// multiply.tmacro
import type { Quote } from "mprog.ts/meta";

export function times(value: Quote<number>, factor: number): Quote<number> {
  return quote { ~{value} * ~{factor} };
}
```

```ts
// app.ts
import { times } from "./multiply.tmacro" with { type: "macro" };
const total = times(next() + bias, 2);
// Equivalent to: const total = (next() + bias) * 2;
```

`value` is syntax; `factor` is data. The build never calls `next`. The generated code calls it once because `times` spliced `value` once. There is no `times` function or macro runtime in the resulting JavaScript.

## 1. The boundary

- An author writes ordinary TS plus `quote {…}` and `~{…}` in a `.tmacro` module. A caller uses a named static import marked `with { type: "macro" }`, including normal import aliases. Dispatch is by the resolved import binding, not its spelling. Taking that binding as a runtime value is an error. An unmarked runtime import, side-effect import or re-export resolving to a compile-only macro module with no real JavaScript target is a located linking error; suggest the marked import for a macro call, never silently expand by suffix. Genuine runtime exports and type-only imports retain their native meaning. A native **type query** on a marked binding, such as `type F = typeof times`, observes its erased caller signature without creating a JS dependency. The value expression `typeof times` is a runtime escape and is rejected.
- The public API comes from **`mprog.ts/meta`**: `Quote<T>`, `Statements`, `Type<T>`, `Identifier`, `getTypeArg<T>()` and `freshIdentifier(hint?)`. `import * as Reflect from "mprog.ts/meta"` is a normal namespace import, not a global. JavaScript's global `Reflect` is untouched. The four fragment sorts have opaque, distinct identities; an object with a `source` property is not code.
- A public macro is a **named exported function with an explicit signature**. Its return is `Quote<R>`. Callers see the same generic parameters, constraints and parameter names, with stage annotations erased; they see result `R`. A macro creates a typed expression, not an unannounced module export. Build-time helpers may freely return statement fragments, type witnesses, ordinary values or other helpers.
- A stage annotation at a public signature boundary is the *outer* imported `Quote<…>` (including a renamed import or namespace qualification). Payload type aliases are ordinary TypeScript. Hide neither the transport mode in a conditional/union nor the outer marker behind a project-private alias; diagnose such a boundary at its definition. This lets a file-local editor transform publish an exact callable signature without resolving or running other user modules. The native checker verifies the marker's identity. No magic names, top-level raw source, overload guessing or `any` shims.
- The conformance profile uses explicit, individually typed formals on a non-overloaded macro export. When present, a syntax-mode formal must be a required parameter (no optional, default or rest capture). To pass `undefined`, use `Quote<T | undefined>` and supply the operand explicitly. A macro may have only data parameters, or none. Data formals may use native optional/default/rest conventions, each supplied argument still subject to the data rule. Only one unambiguous transport convention may describe a callable. Non-macro helpers within or imported by a macro have ordinary TS signatures; this restriction is not a new grammar for TypeScript functions.

## 2. Two argument modes

| Public macro declaration | Consumer signature | Build receives |
| --- | --- | --- |
| `x: T` | `x: T` | An admissible **constant value**. |
| `x: Quote<T>` | `x: T` | The original **unevaluated expression**, its bindings, contextual type and location. |
| `: Quote<R>` | `: R` | A checked syntax result, never a JS wrapper at runtime. |

Mode is fixed by the declaration before generic instantiation. Native TS checks *every* argument's type, even one a macro will discard. Data slots force their inputs left to right. A syntax slot suspends its entire operand: `drop(noisyMacro())` must not execute `noisyMacro` if `drop` discards that syntax. By contrast `times(value, plusOne(2))` needs `plusOne(2)` to become constant data. Expand residual macro calls that survive in the output, including ones inside an eventual runtime branch. Only code *actually emitted* runs at application time. Each surviving copy of a suspended macro call is a separate application; a shared source span is not a cache key.

At an application-stage macro call, one supplied argument is one source operand. Call-site spreads, including tuple spreads, are outside this profile: diagnose the `...` before forcing that call’s operands or invoking its builder, rather than iterating an application value or inventing separate syntax for its elements. Data rest parameters still accept ordinary positional arguments. Ordinary build-time or runtime function calls keep native spread semantics.

Duplicating, dropping or moving **syntax** is the author's choice. `quote { ~{x} + ~{x} }` may evaluate `x` twice. To evaluate it once, write the generated binding explicitly. Normal functions can encapsulate this pattern:

```ts
function once<R>(
  x: Quote<number>, build: (v: Quote<number>) => Quote<R>
): Quote<R> {
  return quote { ((v: number) => ~{build(quote { v })})(~{x}) };
}
```

`v` here has lexical identity. There is no `gensym` call in this example, no implicit memoization, and no hidden function around a caller's expression.

**Constant data** is deliberately less than JavaScript. Accepted atoms are `null`, booleans, finite number/BigInt and string literals, and the genuine built-in `undefined` (or `void 0`). Parentheses and checked type-only wrappers do not change a value. A dense array literal or plain record literal with static data keys and admissible values produces fresh deeply immutable build-time data. No spreads, computed keys, methods, accessors, prototype setters, holes, or aliases to application objects. `as const` does not freeze a runtime object.

The closed operators are numeric unary `+`/`-` (`-` on BigInt), `!`, finite-number `+ - * / % **`, string `+` on two strings, numeric comparisons, strict equality on primitive values, and `?:`, `&&`, `||`, `??` with their normal lazy branch selection. No user coercion or arbitrary application evaluation. Preserve `-0`; reject nonfinite numeric data. A preceding primitive `const` in the **same uninterrupted execution region** may be read when its completed initialization dominates the use; never infer that fact from declaration offset alone or across function/module boundaries. A call with result type `3` is not a constant. Reject uncertain cases with the argument location and suggest a syntax formal when runtime evaluation is intended. Compute elaborate static values in normal build-time TS, not by expanding this subset into an interpreter.

## 3. Quote and splice

`quote {…}` in expression position advances from the build phase to application syntax. In a quote, a contiguous `~{…}` evaluates one build-time **expression** and fills one grammatical slot. Each hole expression is evaluated once, in source order, when its enclosing template is constructed. In a hole one can construct another quote, arbitrarily deeply. A quote directly inside application code that would require a runtime compiler is not a third phase.

The opener is `quote {` or `quote statements {`. No ECMAScript line terminator may separate adjacent tokens of the opener, including inside a comment. A line break there leaves the input to ordinary TS: `quote` on one line followed by `{ run(); }` can be an identifier statement and a block. Spaces and same-line comments are fine.

`quote` is contextual, not a textual substitution in `obj.quote`, a declaration, a comment, a regex, a string, or raw template text. `~({})` remains normal TS. Native `${…}` regions of template literals contain code; raw text does not. There is **no string-interpolation dialect**: write `obj[~{key}]`, not `obj["~{key}"]`.

Parse the body first as **one complete native TS expression**, permitting one inert trailing semicolon; otherwise as a complete native TS statement list. Neither a valid prefix nor a recovered parser error counts as a successful build parse. When both readings work, expression wins. `quote statements { f(); }` explicitly requests the list. `quote {}` is an empty statement list; `quote { function f() {} }` is a function expression. Renaming a variable, changing surrounding expected type or adding a formatter's trailing semicolon cannot switch the interpretation. A separate tolerant projection is allowed while editing incomplete source.

| Receiving slot | Input and meaning |
| --- | --- |
| Expression | `Quote<T>` contributes one grouped TS expression. A supported primitive contributes a literal of that value; a string never becomes a token stream. An `Identifier` can refer to its own in-scope binding. |
| Whole statement-list element | `Statements` or `readonly Statements[]`: flatten in order in that exact list, including zero elements, without adding a block. An expression fragment here remains one expression statement, not a list. |
| Type position | `Type<T>` contributes the same semantic type, grouped as necessary. A type's diagnostic name is not type syntax. |
| Binding name | An `Identifier` token introduces that identity; reuse that token for a reference. Fresh calls with the same hint remain distinct. The hint need not be the final spelling. |

Independent expression boundaries preserve grouping, receiver behavior and native optional-chain semantics; for example, a spliced sum is one multiplicand and a spliced numeric receiver remains a legal dotted expression. A spliced `obj.method` invoked **inside** a quote keeps `obj` as receiver. The result of a **public call** is a value: `id(obj.method)()` does not acquire `obj` as `this` just because the builder returned that operand. This also applies to optional invocation and tagged templates. A field name is data: computed property access handles names containing quotes or punctuation without an escape API. Arrays/records accepted as constant *arguments* do not automatically become arbitrary expression or statement *splices*. Build the intended syntax explicitly.

## 4. Bindings, owners and types

A macro local is at the build stage, declarations inside a quote at the application stage. A local reference must inhabit its declaration's stage. A build-local `n` is not available as bare `n` inside a quote; lift it with `~{n}` if it is admissible data. `quote { (p: Person) => ~{p.age} }` is invalid for the opposite reason. Use resolved symbols in their native meaning; a property key is not ordinarily a lexical read, and a type query `typeof x` **does** read a value-space identity.

A fragment may remain open over bindings in an enclosing quote. Inserting it must preserve *those very bindings*, not merely same-name or same-type declarations. Copying a fragment creates fresh instances of the declarations **inside** it; its free identities do not change. Saving a nested `quote { p }` and inserting it outside the generated parameter's scope is an error even if another `p` exists. A caller's `tmp` and a generated `tmp` never capture one another. Renaming a local must preserve property keys in shorthand and destructuring. Freshening is deterministic for deterministic input; debugger spelling, `.name`, `Function#toString` and lookup through direct `eval` are not hygiene contracts.

`this`, `arguments`, `super`, `new.target`, private names, and the targets of `return`, `yield`, `await`, `break` and `continue` have owners too. Whole functions, classes and loops in a quote use native TS. Free owner-dependent pieces may move only if their meaning is preserved. Otherwise reject the move; do not add an invisible callback or catch a different label.

`getTypeArg<T>()` returns an opaque read-only witness for this invocation's *declared type parameter*, instantiated by the native checker (explicitly or by inference). `kind`, `name` (display only), `fields` (including name/type/optionality), union/intersection constituents, literal values and finite-record information are views on native types. Do not flatten literal, optional, indexed, `any`, recursive or opaque types to their nearest primitive. Inspection is lazy and bounded. Reification must preserve identity under substitution and shadowing, including type/value namespaces; use accessible native type syntax that resolves to that identity, or diagnose an unrepresentable witness. An expired invocation's checker objects must not be reused.

A type parameter of a build-time macro is **not** an application-stage type binder. In generated type syntax write `const t = getTypeArg<T>();` in the builder and splice `~{t}` rather than silently reinterpreting a bare `T`. Ordinary type parameters declared *inside* the quote remain ordinary TypeScript.

A build-time invocation of another macro uses its **definition** contract: code arguments are fragments and the returned value is a fragment. Direct `outer<U> → inner<U>` explicitly forwards the active witness by declaration identity into a fresh frame, including across local macro modules. An ordinary builder can instead accept `t: Type<T>` as data. Never fill missing reflected arguments by type-parameter *name*, a process-global register or a printed type string. A substitution that cannot be reified is diagnosed where required.

## 5. Linking, checking and trust

A quoted nonlocal means what it meant where written. A definition-site global shadowed by a caller local is not that local. A residual runtime import must preserve **both** its TypeScript declaration and its actual JavaScript module/export in the supported target loader. A shared declaration file is not proof of runtime identity. Reuse an equivalent import or add a collision-free one; if either identity cannot be proved, diagnose the dependency instead of embedding a private absolute path. Preserve existing runtime import order. New static imports are real dependencies that initialize even if their use is inside an uncalled generated function; add them after existing imports in deterministic first-use order. Named, statically resolvable local and source-shipping package macros compose; `.d.ts` alone is not an executable macro. Dynamic import or higher-order use of a macro *as a runtime function* is not a fallback.

`import.meta` belongs to a particular runtime module; a definition-site `import.meta.url` cannot silently become the caller's URL. A relative dynamic import also has a resolution base. Preserve its actual target, required import attributes and lazy evaluation, or diagnose it. Do not turn a dynamic import into a static one. If a `.tmacro` has no runtime owner for `import.meta`, use an ordinary exported runtime helper or pass caller-origin syntax instead.

Check the public call, definition, stage discipline, categories, lexical requirements, instantiated expansion, and final application. A result promising `R` must be assignable to the native instantiated `R` even if its call is ignored. Then **preserve the public result type** at that boundary: a macro promising `string` which emits `"x"` may not secretly pick a literal-only overload or change an exported inferred declaration. A bare `satisfies R` is insufficient; a blind `as R` is not a check. These are semantic obligations, not a mandatory cast around every expression: preserve structural assignability of already-typed fragments, contextual typing where needed, and native control-flow effects such as a direct `never`-returning call. The whole application-facing signature (parameter/result, generic constraint/default and nested aliases) cannot retain build-only fragment or witness types. Recheck the instantiated contract at **every** application, including an ignored result. Diagnose the offending boundary/instantiation; never publish a declaration that depends on the macro runtime. Build-only failures are possible: for example dropping a syntax argument containing an assignment may remove a flow guarantee the editor inferred. Report a disagreement at its source; never suppress native errors to force parity.

An assertion-function factory is not exempt from TypeScript's TS2775. This form narrows in both build and stock editor:

```ts
type Assert<T> = (input: unknown) => asserts input is T;
const check: Assert<Person[]> = makeValidatorArr<Person>(3);
check(input); // input is Person[]
```

For the ordinary unannotated `const check = makeValidatorArr<Person>(3)` idiom, the driver supports that same narrowing by synthesizing the **checked, reifiable** equivalent annotation on the simple `const`, without editing the original file. A `.tmacro` content mapper cannot rewrite a `.ts` editor buffer. Surface the native diagnostic and the real source annotation; do not imply downstream narrowing exists where it does not. Predicate- and value-returning APIs need no special treatment.

This is native **TypeScript checking plus staging and hygiene**, not a proof that user assertions are truthful. The example array validator must check the length, every index and each promised field at runtime and reject reflected types it cannot honestly validate. Explicitly compiling a project runs trusted macro code like a build script. Opening a source file, computing its surface signature or asking for an editor edit must not load or run a user macro or its initializers. A timeout is for responsiveness, not a sandbox.

**Intentional boundaries.** No TS fork, second resolver, runtime compiler, raw-source hole, implicit caller capture, generated public exports, TSX syntax inside `.tmacro`, or arbitrary top-level rewrites. Statement fragments are first-class *inside* generated code; there is no expression-shaped public API pretending to inject caller-visible declarations. Native syntax inspection is a **non-shipped extension proposal**, not part of this version's API: a read-only native view could recapture only an actual expression-slot child of an authenticated fragment, carrying its origin, lexical owners and `Quote<unknown>` unless the native checker supplies stronger evidence. No arbitrary node or text could fabricate a fragment. Do not advertise structural inspection until those rules have release tests.
