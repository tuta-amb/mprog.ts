# Language draft: two phases, one TypeScript

**Status: independent design proposal, not a feature list.** Target: TypeScript 7.1.x, with 7.1.2 as the reference compiler. This draft defines release gates; it makes no claim that the experimental compiler already passes them. “Must” is a requirement for a conforming implementation of this profile.

## 1. What a macro means

A macro takes **values known now** and/or **code to run later**, and builds typed TypeScript syntax. Use ordinary TypeScript to write the transformation. A macro invocation disappears from the runtime program; the code it returns does not.

```ts
// numbers.tmacro
export function twice(value: Reflect.Quote<number>): Reflect.Quote<number> {
  return quote {
    (() => {
      const n = ~{value};
      return n + n;
    })()
  };
}

export function plusOne(n: number): Reflect.Quote<number> {
  return quote { ~{n + 1} };
}
```

```ts
// app.ts: ordinary TypeScript syntax
import { twice, plusOne } from "./numbers.tmacro" with { type: "macro" };
const n = 7;
const a = twice(readNumber(n));   // evaluate readNumber once, at runtime
const b = plusOne(plusOne(1));    // becomes 3
```

No build-time evaluation of `readNumber` occurs. The generated binder named `n` cannot capture the caller's `n`. `twice` chose to evaluate the input once by binding it; splicing it twice would deliberately evaluate it twice. Code is not a hidden thunk with automatic memoization.

**Design principles**

1. **TypeScript owns TypeScript.** Use the reference tokenizer/parser, resolver, checker, type representation, and emitter. The extension recognizes quote/splice boundaries, not a parallel TypeScript grammar. No public construction DSL for every syntax node.
2. **Binding identity, not text.** The same spelling need not mean the same binding. The implementation may use annotated native AST nodes, or source slices plus checked holes and binding metadata. A string alone is never a code fragment.
3. **A single phase boundary.** Code, constant data, type evidence, and binding tokens do not silently convert into one another. Giving code to a macro is not permission to execute it.
4. **Keep the authoring and build contracts aligned.** The editor and compiler project the same source and call signatures. Editing, completion, and hover never execute user macro modules.
5. **Refuse the wrong program.** If a type, reference, control-flow target, or editor edit cannot be faithfully transported, diagnose it instead of guessing, weakening it to `any`, or emitting a different program.

## 2. Surface grammar

Macro definitions live in `.tmacro` files. The baseline parses ordinary TS there, not TSX. In ordinary `.ts` consumer files the only marker needed is the standard import-attribute syntax above. Trusted macro modules may use ordinary TypeScript expressions, functions, control flow, generics, and closures.

| Surface | Meaning |
| --- | --- |
| `quote { body }` | Build one expression or a statement sequence for the next phase. |
| `quote statements { body }` | Force the statement-list interpretation of a syntactically ambiguous body. |
| `~{e}` inside a quote | Evaluate one expression one phase *earlier*, then insert its result into one typed hole. |
| `Reflect.getTypeArg<T>()` | Obtain read-only semantic evidence for the invocation's type parameter `T`. |
| `Reflect.identifier(hint)` | Allocate a fresh binding token with a suggested TS identifier spelling. |

`quote` is contextual at a primary-expression boundary, not a textual replacement in `obj.quote` or arbitrary identifiers. `~{` is a contiguous delimiter in a quoted code region. `~({})` continues to mean bitwise complement. Markers inside comments, quoted strings, template raw text, or regex literal bodies are literal characters. In a template's actual expression region, normal staging rules apply. String values do not gain macro interpolation: use `obj[~{key}]`, not `obj["~{key}"]`.

**Parsing rule.** Parse `body`, with splice holes represented structurally, as one *complete* TS expression. Accept one optional inert trailing semicolon at this boundary. If that fails, parse a complete TS statement list. An empty list is a statement fragment. Prefer the expression when both interpretations succeed. Thus `quote { function f() {} }` is a function expression, `quote { if (bad) throw err; }` is statements, and `quote statements { f(); }` is one expression statement. Object literal vs. block has the same explicit escape. Adding a formatter's final semicolon, changing the receiving type, or consulting a pretty-printed string must not flip the fragment sort. Neither a successful prefix parse nor an AST with parser-recovery errors counts as a complete build-time parse. The editor can recover from a partial form without treating it as buildable.

Use ordinary TS for types inside generated syntax: `quote { (p: ~{typeRef}[]) => p.length }`. No standalone type-quote syntax, token concatenation, s-expression syntax, or string interpolation dialect is needed to implement the validator and expression-transformer examples.

## 3. Signatures are the staging interface

At a **consumer call**, read each parameter's mode from the resolved macro signature, before substitution of caller type arguments:

| Definition-side parameter | Consumer sees | Build-time argument |
| --- | --- | --- |
| `x: T` | `T` | Verified constant data of type `T`. |
| `x: Reflect.Quote<T>` | `T` | The caller's typed, **unevaluated** expression with binding identities and origin. |

A returned `Reflect.Quote<R>` exposes `R`, never a wrapper, to the consumer. Aliases of the distinguished opaque quote type have the same meaning; an arbitrary structurally similar object does not. Reject declarations whose mode cannot be determined statically, such as unions mixing `Quote<T>` with value mode. Do not switch a parameter into syntax mode only because a generic type happened to instantiate to a particular wrapper. TypeScript still owns overload resolution, constraints, inference, and contextual typing. A deliberately restricted overload/export form must produce a declaration diagnostic, not silently drop a signature.

When **a macro implementation calls another macro as a build-time function**, it uses its definition-side signature: quote arguments are fragments, value arguments are actual data, and the result is a fragment. A call nested inside emitted syntax uses the consumer convention. Each call receives its own instantiated type-argument table; no process-global “current T.” Generic forwarding must work at least for `outer<U>` calling `inner<U>`. Arbitrary type expressions are handled by the host checker or rejected, not evaluated by a string-based type system.

An expression macro can return a function, object, class expression, JSX-independent ordinary expression, or literal. `Reflect.Statements` is a separate opaque sort. A list can be spliced in a statement-list position inside generated code. A public statement-producing macro, **if exposed as a standalone consumer call**, must only replace an entire expression statement in a statement list, with an editor signature of `void`. There is no promise that a dynamic declaration fabricated inside such a list becomes a new named export visible to ordinary source. Supporting new statically visible names would require a separate declared interface; do not approximate one by running the macro in the editor.

### Compile-time constants

“Has a literal type” and “is safe to erase and evaluate now” are separate judgments. `read(): 3` does not make `plusOne(read())` a constant call. The core recognizer is intentionally small, not a JS evaluator:

- Null, booleans, strings and finite numeric literals; parentheses and type-only wrappers such as `as const` and `satisfies` preserve the *value*. Unary sign and selected primitive arithmetic (at minimum numeric `+`, `-`, `*`) require recursively approved operands. Define the allowed operators, operand kinds, overflow/non-finite behavior, and test them. Preserve `-0`.
- A known-initialized immutable lexical `const` binding may be followed to its approved primitive initializer using **resolved declaration identity**. Require order/dominance sufficient to exclude temporal dead zones; reject cycles, getters, imported live bindings not proven constant, shadows with a different declaration, and mutable reads.
- Fresh array/record literals of accepted data can be added without changing staging: recursively copy/freeze values, reject getters/setters, methods, computed keys, spreads and mutable object aliases unless their behavior is specified. This extension, bigint, and additional operators are not required to recognize `makeValidatorArr<Person>(3)`.
- Never invoke an arbitrary function, constructor, getter, coercion hook, tag, or caller module initializer to prove a constant. Another marked macro in a **value-mode** argument may expand to an accepted constant first. An ordinary expression that cannot be proven constant gets a diagnostic pointing to that argument, suggesting a `Quote<T>` parameter for runtime code.

## 4. Types of holes and values that fill them

One splice notation, several sorts determined by the **native grammar at the hole**:

| Hole | Legal input | Required interpretation |
| --- | --- | --- |
| Expression | `Reflect.Quote<T>` or supported primitive literal data | One expression of the correct type/precedence; string = literal (`"x+y"`), never source. |
| Complete statement-list element | `Reflect.Statements`, or a readonly list of them | Zero or more statements in order. A single expression fragment at an expression statement stays one expression statement. |
| TS type position | `Reflect.Type<T>` | Reify the same semantic type at the insertion site, including substitutions. Never print the display name as if it were a type. |
| Binding name | `Reflect.Identifier` | Introduce that fresh identity at a legal declaration site. |
| Use of a generated name | The same `Reflect.Identifier` | Refer to the declaration represented by this token, if in scope. |
| Computed key | A normal expression splice | `obj[~{key}]` works for arbitrary strings. A property label does not become a variable binding. |

The compiler retains type, category and origin metadata for each fragment. It substitutes syntax, not unparenthesized text. For example, splicing the expression `a + b` as an operand in `~{sum} * c` must mean `(a + b) * c`, and a numeric literal in `~{1}.toFixed()` must parse as a numeric receiver. Preserve call receiver semantics too: wrapping a bare call in an arrow to make it “safe” can change `this`, `await`, `yield`, or `arguments`. Stringification of a fragment, user-forged objects, category mismatches, and holes embedded in identifier tokens never generate code. No raw-source escape hatch in the core.

Default quote bodies can introduce ordinary hygienic names. `Reflect.identifier` is needed only for a *computed* or shared token. Two calls with identical hints create distinct identities; a symbol token is not a lookup by spelling. A source of the form `function ~{"prefix"+name}(){}` has a diagnostic with an identifier-token fix. For arbitrary property labels use computed properties, not `Reflect.identifier`.

## 5. Level consistency, scope, and hygiene

For explaining levels, a macro body is at level 0, quote bodies at parent level +1, and splice bodies at parent level −1. A splice needs an enclosing quotation; the baseline does not implement runtime compilation. A second bare quote must not survive into JS as a staged value. Nested quotes **in splices** returning to a previous level are fundamental:

```ts
return quote {
  (v: Record<string, unknown>) => {
    ~{fields.map(f => quote {
      if (typeof v[~{f.name}] !== ~{f.kind}) throw new TypeError(~{f.name});
    })}
  }
};
```

Here `v` belongs to level 1. The inner statement quote also belongs to level 1 and retains `v`'s identity. `fields` and `f` are level 0. Reading `v` directly in a splice is illegal even if its type would have matched the splice overload. Conversely a naked stage-0 local in a quote is illegal unless lifted with a splice. This check uses resolved declarations, not identifier spelling or indentation.

A fragment captures a set of **free binding identities** and, where relevant, lexical control owners. It can be inserted only where these still denote the original bindings. A fragment mentioning `v` above cannot escape and later resolve to an unrelated `v`. Neither the same stage nor the same printed name establishes scope. An invocation cannot reuse a type/binding token from an expired expansion context if doing so would change its meaning.

Allocate a distinct binding instance for each generated declaration and each copy/splice of its containing fragment. Internal references follow that instance; external references retain their origins. Pick deterministic collision-free emitted names (spelling is not a public API). Preserve shorthand semantics: renaming the variable `tmp` in `{ tmp }` must keep the property named `"tmp"`. Preserve names in destructuring, property accesses, and labels as required by their native roles. A global reference in a quote must resolve to the intended global, not to an identically named caller local. Link correctly or fail closed; blindly spelling `globalThis.Foo` is not proof of identity if `globalThis` is shadowed.

**Lexically sensitive forms** such as `this`, `arguments`, `super`, `new.target`, private names, and labeled `break`/`continue` require the correct owner at insertion. `return`, `await` and `yield` require their original/declared control context. Reject relocation whose semantics cannot be preserved. A synthetic projection callback must not legalize an otherwise unbound `return` or move a control effect across a real function boundary. Whole control constructs inside a quote use native TS rules; this rule is about fragments crossing boundaries, not a ban on functions, classes, loops or async code.

## 6. Reflection, imports, and the runtime boundary

`Reflect.getTypeArg<T>()` is keyed by the *resolved declared type parameter*, not the text `"T"`. The result is an opaque `Reflect.Type<T>` capability with a read-only view of the instantiated native TS type. A human-readable name is diagnostic text, not identity, syntax, or a guaranteed JS identifier. Property queries retain declared names, optionality, and instantiated types; `Box<number>["value"]` yields `number`, not the unbound parameter. Preserve distinctions between literals, primitive domains, unions, intersections, index signatures, `unknown`, and `any`. Unknown kinds remain opaque or diagnosable. Do not silently turn an unsupported descriptor into a “validated” string/number/object. Reflection is lazy or memoized with recursion handling; inspecting one field of a recursive type doesn't expand the entire graph.

A type splice must mean the same type as seen at its origin, including caller-private or shadowed aliases. Reuse accessible syntax **bound to that identity**, synthesize a capture-free type-only reference where possible, or diagnose an unrepresentable type. Do not serialize, reparse, and trust `checker.typeToString`. Definition-site types can persist across levels only if their dependencies are phase-independent and their identities transport. In particular, a type query `typeof localValue` is not a loophole for transporting a macro-time value binding. Explicit reflection is the baseline for dynamically choosing a type. Implicit specialization of naked macro type parameters inside a quote is a convenience, not permission to emit a free `T`.

Macro call eligibility comes from resolving a statically known marked import. Named and aliased imports must work; a shadowing function is never a macro because it shares its name. A macro reference cannot escape as a runtime value (e.g. `list.map(macro)`); no JS function import remains. Ordinary runtime imports used by consumers stay intact. Read modules, types, and compiler options through native TypeScript services; do not build a second resolver. If an intended runtime import referenced by generated code cannot be faithfully rebased to its definition-site module, diagnose it. Never silently reinterpret a relative specifier as relative to the caller or turn the build-time macro module into a runtime dependency.

User-authored macro modules are **trusted build tools**. Expansion can run ordinary host code; typed snippets do not sandbox it, guarantee termination, make it deterministic, or certify safety. The editor's projection phase can inspect source and declarations but must not instantiate a macro module or execute top-level host side effects. Builds that actually expand macros are an explicit boundary.

## 7. Expansion and type guarantees

1. Parse/project definitions without executing them; generate callable consumer signatures and validate macro definitions, stages and hole sorts. Preserve original source spans throughout.
2. Resolve the marked callee and instantiate the signature with the native checker. Check caller operands even for unused syntax parameters. Resolve value-mode dependencies first; capture syntax-mode operands **without expanding their nested macros**. A dropped `Quote<T>` argument does not run nested macro code.
3. Run the trusted macro with fresh per-call context. Replace its call with a well-formed fragment at the use site, validating aliases, scope, control targets and category. Resolve and expand macro calls that actually survive in the result. Keep enough module linkage to resolve generated nested calls by original binding.
4. Check the expanded fragment against the **instantiated public result** and its actual caller context, not merely “does the whole program still type-check?” A macro promising `string` must not produce `number` in an unconstrained `const y = m()` where no later use would force an error. Do not use an unchecked `as R` cast to implement this judgment. Preserve contextual types for arrow parameters and object literals. Check the final ordinary TS program, then emit using TypeScript; no macro helpers, imports, type metadata, or wrappers stay in JS.
5. Detect repeated expansion states and impose documented per-build expansion budgets with a trace of macro calls. A long finite nest is not a cycle; exhausting a budget gets its own diagnostic. No promise of termination for arbitrary trusted JS or of bitwise reproducibility for macros that consult external state.

“Type safe” here means checked to the standard of the chosen TS program plus these stage, identity, and shape checks. TypeScript accepts `any`, assertions and author-written type predicates. Neither checker proves a validator's implementation correct. The canonical example must check the actual array, exact length, and **each** element's supported required data properties, reject unsupported shapes explicitly, and narrow `unknown` to `Person[]` (not `Person`). Include runtime tests, not just compile-positive files.

## 8. Diagnostics and conformance

Diagnostics carry a stable category, a meaningful source span in **original UTF-16** coordinates, and, for expansion errors, a call-to-definition trace. Keep native TS error codes/related spans when available. Blame the invalid use first and include the conflicting binder or receiving position second. Never show a synthetic helper as the user's identifier. Proposed categories here are descriptive, not a numeric ABI.

| Case | Required observable behavior |
| --- | --- |
| L01: arithmetic macro with literal, local constant, nested macro | Reduces at build time; no macro import in JS. |
| L02: same literal type, effectful call in value mode | `NOT_CONSTANT` at argument; no caller effect executed or erased silently. |
| L03: pass an effectful expression to a syntax parameter | Type-checked, not invoked by compiler; `twice` example evaluates it once at runtime. |
| L04: syntax operand containing an unused macro | No evaluation of that inner macro when outer drops operand; check its static signature. |
| L05: `quote { n }` where `n` is build-local | `STAGE_MISMATCH` points to `n` and its declaration; suggest `~{n}` for liftable data. |
| L06: `quote { (p: Person) => p.name.slice(0, ~{p.age}) }` | Reverse `STAGE_MISMATCH` even though `p.age` is a number. |
| L07: identically named locals at different stages; quoted property with same name | Uses resolve to the correct declaration; property labels aren't mistaken for variable reads. |
| L08: caller `tmp=100`, macro introduces `tmp=1`, splices caller syntax referencing `tmp` | Correct 101 (not 2); object shorthand remains `"tmp"`. |
| L09: nested statement generator references enclosing generated variable | Legal as in §5; same fragment saved then spliced into unrelated identically named scope is `SCOPE_ESCAPE`. |
| L10: dispatch by import symbol; locally shadow macro name | Alias expands, shadow remains a runtime call, escaped runtime macro value is rejected. |
| L11: single `+` expression as multiplicand; dotted numeric receiver; strings containing quote, slash or newline | Correct native precedence and values. Strings do not introduce code. |
| L12: a type fragment in value position; a string as a binder; forged shape with `source` field | `WRONG_FRAGMENT_KIND`/`INVALID_IDENTIFIER`, no generated JS. |
| L13: dynamic identifier declared and used twice; another token has identical hint | Correct binding, no capture. |
| L14: inferred generic; same-named aliases from two modules; recursive object | Correct native substitution and origin; finite inspection. |
| L15: syntax producing wrong result in uncontextualized call | `EXPANSION_TYPE` or native diagnostic with caller and macro location. |
| L16: direct generic macro forwarding, generated nested call, cycle, depth limit | Valid nested calls get distinct contexts; recursive failure includes chain. |
| L17: braces in strings, comments, template text, regex; partial quote at cursor | Native lexical semantics in build; editor recovery, completion and mapped diagnostics without executing a throwing macro initializer. |
| L18: `p.na` inside a quote, CRLF and astral character before cursor | Accept native completion in original `.tmacro` buffer: becomes `p.name` with no helper text; invalid property underlines original property. |
| L19: `const check = makeValidatorArr<Person>(3); check(x); x[0].name` | Driver performs checked assertion promotion where TS2775 requires it or diagnoses with a precise annotation. Ship a quickstart that has no bogus editor errors; only claim implicit editor promotion if tested in the ordinary `.ts` client. |
| L20: exported validator sees optional, literal, union, indexed, method and inherited fields | Reject what its policy cannot enforce (or generate a correct explicit check); never validate by widening or skipping. |
| L21: contextual control transfer or receiver relocates under a different owner | Preserve the lexical target or reject; do not introduce an IIFE to paper over it. |
| L22: same source formatted with a final semicolon; expression statement forced explicitly | Same default quote sort; forced statements remain statements. |

## 9. What not to standardize yet

Do not grow a public mirror of the compiler AST, a second checker, a runtime evaluator of application code, reflection from type strings, textual unhygienic substitution, an arbitrary token-stream macro, or an editor that runs the build. Support additional hole categories (parameter lists, class members, imports), standalone type-producing calls, external package macro graphs, and TSX macro *definitions* when each has a concrete use case, a native representation, diagnostic behavior, and a test in a real editor/build. Do not advertise “arbitrary TypeScript rewrite” without those guarantees.

**Decisions for joint review.** (1) Is standalone statement-macro invocation in the first conformance profile, or only statements inside expression-returning macros? (2) For runtime helpers referenced from a macro definition, implement identity-preserving import relocation, or prohibit it explicitly until verified? (3) For implicit assertion-function annotations in ordinary `.ts` files, ship an editor fix or require explicit annotations there; do not claim mapper-only parity. (4) Which deliberately bounded constant/literal data extensions have non-toy demand? None of these decisions requires forking TypeScript.

**Reference points.** Level consistency and scope checks are informed by the [Scala 3 macros specification](https://docs.scala-lang.org/scala3/reference/metaprogramming/macros-spec.html). Source projections and editable mappings use [TypeScript's content mapper protocol](https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html). These are influences and host contracts; mprog.ts need not reproduce Scala syntax or implement another TypeScript frontend.

