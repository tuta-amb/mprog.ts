# A small language for generating ordinary TypeScript

**Design RFC E: author and caller experience.** Proposal and acceptance criteria, not a list of shipped features. `mprog.ts` is pronounced “metaprogramming TypeScript.” Its test of success: someone who understands a generated function can write that function inside a quote, without learning a second version of TypeScript.

## The contract on one screen

```ts
// math.tmacro
import type { Quote } from "mprog.ts/meta";

export function times(value: Quote<number>, factor: number): Quote<number> {
  return quote { ~{value} * ~{factor} };
}
```

```ts
// app.ts
import { times } from "./math.tmacro" with { type: "macro" };

const speed = times(readSpeed() + bias, 2);
```

The caller sees `(value: number, factor: number) => number`. The build emits the equivalent of `(readSpeed() + bias) * 2`. It does not call `readSpeed()` during the build, lose the parentheses, leave a macro import behind, or require the caller to wrap anything in a special constructor. The first parameter asks for code; the second asks for a value known during the build. This distinction belongs in the definition, where it can be discovered in signature help.

### Five design principles

1. **Quote TypeScript, not instructions for assembling TypeScript.** Ordinary expressions, declarations, bindings, literals, and types keep their native meaning. A spelling valid elsewhere, such as `widget.quote`, is not a macro operation.
2. **One operation to postpone, one to insert.** `quote { ... }` constructs a piece of syntax. `~{ ... }` evaluates its operand one stage earlier and inserts its result at one grammatical boundary. No implicit string-to-code conversion.
3. **A binding is more than its name.** Quotes and their pieces carry lexical origin. Copying syntax must not capture a variable, a type, a `this`, or a control-flow target by accident.
4. **Operations are ordinary functions whenever possible.** Mapping a list, testing a reflected property, composing generators, and writing recursion are TypeScript programs, not a second template language. If a new construct can be demonstrated as a five-line library function, prefer the function.
5. **The editor is an authoring tool, not a build machine.** Completion, hover, diagnostics and navigation work on source without loading a user's macro module. Expansion is an explicit build operation.

These principles prefer native compiler behavior over clever imitations. We should own quote boundaries, stages and origin metadata, not another TypeScript parser, name resolver, type system, emitter, formatter or language server.

## Values, syntax and composition

In a macro's **implementation** signature, a plain parameter `T` receives a compile-time value; a `Quote<T>` parameter receives the caller's expression with its type and bindings. The caller passes a normal `T` in either case. A return type `Quote<R>` exposes `R`, not a runtime wrapper. Inference and overload resolution are TypeScript's, on the caller-facing signatures. Overloads that erase to indistinguishable signatures but require different argument modes are a definition error. A wrapped parameter is not an invitation to evaluate arbitrary source.

A value parameter accepts a documented, effect-free constant subset, beginning with primitive literals, parentheses and verified immutable constant references. `f(): 3` does **not** make `f()` a build-time constant. An expression parameter can accept a read, method call, assignment, or a captured local; it does not execute by being captured. A macro may duplicate, discard, or reorder **syntax**. That is deliberate power, not ordinary call-by-value semantics. By contrast, `times` splices `value` once.

Here's how a library writes an evaluate-once combinator. No new intrinsic is needed:

```ts
function onceNumber(
  x: Quote<number>, body: (use: Quote<number>) => Quote<number>
): Quote<number> {
  return quote { ((tmp: number) => ~{body(quote { tmp })})(~{x}) };
}

function product(x: Quote<number>, n: number): Quote<number> {
  if (n === 0) return quote { 1 };
  return quote { ~{x} * ~{product(x, n - 1)} };
}

export function power(x: Quote<number>, n: number): Quote<number> {
  if (!Number.isSafeInteger(n) || n < 0 || n > 32)
    throw new RangeError("power expects an integer exponent from 0 through 32");
  return onceNumber(x, use => product(use, n));
}
```

`power(next(), 3)` calls `next()` once at application runtime, even if the caller has a local called `tmp`. The recursive `product` executes during the build; the emitted multiplication uses the **generated** parameter. `power(next(), 0)` still evaluates `next()` exactly once because this library chose once semantics. Someone writing a short-circuit macro need not use it.

Plain nested calls also compose. A value argument that contains a macro expands only far enough to establish that the result is a permitted constant. Captured expression arguments retain their lexical origin and do not run caller code. If the completed expansion references another macro, expand the surviving reference by binding identity, not by looking up its spelling in the caller. Ordinary same-stage macro helpers work across source modules like functions; recursive expansion has a deterministic budget and a call trace. There is no runtime `eval`, no attempt to compile macros during a keystroke, and no promise that arbitrary JS recursion terminates.

## Boundaries, not a syntax-building library

| Position of the splice | Natural input | Result |
|---|---|---|
| One expression | `Quote<T>` or a supported primitive | One expression with correct grouping. A string becomes a literal, including quotes, newlines and Unicode. |
| An entire slot in a statement list | `Statements` or `readonly Statements[]` | Zero, one or several statements, in order, in the surrounding list. An empty list is the identity. No hidden function or block. |
| A type | `Type<T>`, a reflected type witness | The same type, parenthesized or imported if needed. `(A \| B)[]` must not turn into `A \| B[]`. |
| A generated binding or reference | An opaque `Identifier` token | A fresh binding or a use of that **same** token, never a reference captured by string lookup. |

Objects, source strings, arrays of expressions, parameter lists and arbitrary AST nodes do not implicitly masquerade as other categories. A future category needs at least two independent uses that cannot be expressed in ordinary TS. For instance, `obj[~{key}]` already covers computed properties. There needn't be a “make property-access expression” API.

**Choosing a quote category:** try the braced content as one complete TS expression. Allow one inert trailing semicolon; a formatter must not change a fragment's category. Otherwise accept a complete TS statement list (including an empty list). In the ambiguous case the expression wins: `quote { f() }` is an expression. A single explicit qualifier handles the less common intention: `quote statements { f() }` is a statement list. A `function` that can parse as an expression follows that same rule. `quote { ({ ok: true }) }` is an ordinary object expression. Classification is syntactic and stable when extracting a helper; it does not change with a distant generic inference decision. Native parser success means consuming the whole fragment with no syntax errors, not merely getting a recoverable AST.

**Bindings:** `const tmp` inside a quote is hygienic without asking for a fresh name. `freshIdentifier("validate")` is for assembling a declaration and references independently. For example, a macro can allocate `const v = freshIdentifier("validate")` and return `quote { function ~{v}(x: number): number { return x } }`. A separate `~{v}` can reference this binding only where it exists. The hint is for humans, not a promise of an exact printed name. Two calls with the same hint create distinct identities. Never use a string as a variable reference. The key `"line-item"` belongs in a computed property, not an identifier.

A spliced expression's free identifiers still refer to their original declarations. Local binders introduced by a fragment are fresh for **each insertion**. If hygiene renames the local in `{ tmp }`, the key remains `"tmp"`. A quote capturing a generated parameter cannot escape that parameter's scope, even if a different variable of the same name is in scope when spliced. Labels, returns, `super`, private fields and other context-sensitive forms must retain their legitimate context or be rejected at the original fragment; a synthetic callback must not silently change control flow. `Function.prototype.toString`, local printed names and `eval`-based variable discovery are not hygienic contracts.

**Reflection:** use normal module imports for `Quote<T>`, `Statements`, `Type<T>`, `getTypeArg<T>()` and the optional name primitive; no patch to JavaScript's global `Reflect`. Authors who prefer a namespace can use a normal namespace import in `.tmacro`. `getTypeArg<T>()` is a witness for the actual type at the active invocation, not text to reparse. Its display name is for messages; its fields, kinds, optionality, literal values and union constituents are data. Recursive types need safe, lazy inspection. Never deduce a type from a display label. A richer inspection API, if a real macro needs it, should expose a read-only view backed by TypeScript's syntax tree, with child fragments retaining their origin. A full shadow AST or a public raw-text escape hatch is not the price of writing a macro.

## A validator without an escape function

This example deliberately promises only **flat, required primitive fields of ordinary data records**. Structural TypeScript types in general do not supply runtime validators. `getTypeArg` exposes the distinction so this macro can decline interfaces it doesn't support. Another macro can interpret those types differently.

```ts
import { getTypeArg, type Quote } from "mprog.ts/meta";

export function makeValidatorArr<T extends object>(
  length: number
): Quote<(value: unknown) => asserts value is T[]> {
  if (!Number.isSafeInteger(length) || length < 0 || length > 0xffff_ffff)
    throw new RangeError("expected a valid array length");
  const type = getTypeArg<T>();
  if (!type.finiteRecord || type.fields.some(f =>
    f.optional || !["string", "number", "boolean"].includes(f.kind)))
    throw new TypeError("expected a finite record of required primitive fields");

  return quote {
    function (value: unknown): asserts value is ~{type}[] {
      if (!Array.isArray(value) || value.length !== ~{length})
        throw new TypeError("unexpected array length");
      for (let i = 0; i < value.length; i++) {
        const row: unknown = value[i];
        if (row === null || typeof row !== "object")
          throw new TypeError("expected a record at " + i);
        const record = row as Record<string, unknown>;
        ~{type.fields.map(f => quote {
          if (!Object.hasOwn(record, ~{f.name}) ||
              typeof record[~{f.name}] !== ~{f.kind})
            throw new TypeError(~{"invalid field " + f.name} + " at " + i);
        })};
      }
    }
  };
}
```

The outer quote is a function expression. The inner quote is a statement; the list splice neither inserts braces nor invents a new lexical `i`. Here `record` and `i` are generated locals, while `f` and `type` are only available during generation. A key like `a"b` is boring: the compiler inserts a string literal with that value. The example assumes ordinary data, not a hostile proxy or an accessor that changes between reads. The same caveat applies to a handwritten type assertion. The compiler checks the declared TS signature and emitted code; it does not prove an arbitrary assertion function truthful.

**The assertion wrinkle:** let the familiar caller `const check = makeValidatorArr<Row>(3)` build and run. Native TypeScript requires an *explicitly typed call target* for assertion narrowing. Where the CLI inserts such an annotation into a simple generated declaration, it must not pretend a `.tmacro` content mapper rewrote the user's ordinary `.ts` editor buffer. For perfect stock-editor parity, this uses only TypeScript:

```ts
type Assert<T> = (value: unknown) => asserts value is T;
const check: Assert<Row[]> = makeValidatorArr<Row>(3);
check(data);                 // data: Row[]
```

A diagnostic can offer that exact annotation as a source edit; never suppress TS2775 indiscriminately. A validator library can also provide a parser returning `Row[]` or a predicate returning `value is Row[]`, neither of which needs that ceremony. Do not add a language keyword just to work around one variety of function type.

## One project, two views

- **Caller:** `.ts` remains valid TS. Mark the import `with { type: "macro" }` so nobody mistakes it for a runtime library. Normal `.ts` imports, shadowing and aliases keep normal semantics. A macro binding is callable at a direct, statically known call; trying to return it as an ordinary runtime function reports the name and what to do instead. A bound runtime expression passed to a `Quote<T>` parameter needs no special caller syntax.
- **Author:** `.tmacro` is a marker for the additional grammar. Keep normal value/type imports and module resolution. Compile-time helpers run only during an explicit trusted build. A runtime import referenced in a quote must be carried into the consumer by module and declaration identity or rejected with a definition-site diagnostic. No accidental dependence on another module's private locals, machine paths, or globals found by name. A declaration-only package cannot by itself expand macros: a macro library must ship the actual definitions or a specified IR and matching signatures. Don't ship the build-time library in application JS.
- **Configuration:** use the project's TypeScript version and `tsconfig.json` rather than teaching a second resolver or config language. One `contentMappers` entry declares the `.tmacro` mapper. Proposed CLI operations: `mprog check`, `mprog build`, `mprog expand <file>`; `-p` selects a project. README examples should work from a clean clone and a packed package in an unrelated consumer. Do not give an `npm install` instruction for a version not published. If a compiler, project option, or language mode is unsupported, fail explicitly rather than quietly using a different one. A plain `tsc` run can consume the configured authoring projection; it does **not** perform macro expansion.
- **Editor:** preserve verbatim UTF-16 spans in native TS projections. Reuse TypeScript's types, docs, completions, rename and navigation. A companion extension should associate `.tmacro` with the TS language service and annotate stage-specific diagnostics when necessary; not implement another completion engine. Signature help should explain `value` versus `code` mode without exposing synthetic helper signatures. Clicking “go to definition” on an exported macro should land on its declaration in the original file. Changes to ordinary TS spans round-trip exactly; don't apply an edit if it would rewrite scaffolding.
- **Diagnostics as interface:** show a stable error code, the person's file/line/column, a short explanation, and one valid repair when clear. A wrong stage points at the *reference* plus its declaration; a bad constant points at its argument; an invalid expansion shows both the call and originating quote, with a bounded expansion trace. `mprog expand` is an explicit build operation (may run trusted macros); it can display the result without modifying sources. Opening a file, completing, hovering or fixing an annotation never evaluates top-level macro code. This is not a claim that executing build tools or the mapper process in a trusted workspace is a sandbox.

## Alternatives and a release test for each promise

| Tempting shortcut | Why not the default | Black-box acceptance test |
|---|---|---|
| Tagged template/string interpolation | Loses bindings, precedence, and normal TS editing | Splice a quote of `a + b` into multiplication and a string containing quotes/newlines as data. Run the emitted JS. |
| AST factory calls for all syntax | Forces authors to learn another spelling for every TS feature | Copy a typed function body containing generics, regexes, braces in templates and comments into a quote; non-hole tokens retain their native parse and meaning. |
| Treat every argument as a constant | Prevents ordinary macros over application code | `power(next(), 3)` receives syntax and increments a runtime counter once. `power(2, next())` rejects the second argument **without** calling it. |
| A special case for validators in the expander | Doesn't compose, and disguises a fixed generator as a language | Compile a separately authored `power`, reflect a generic field and splice conditional statement lists with the same driver. |
| Resolve identifiers by printed text | Changes meaning in real projects | An outer `tmp`, generated `tmp`, spliced caller expression, shorthand `{tmp}`, and shadowed import survive together. Reject an escaped inner binding. |
| A single flat pass over source strings | Mis-orders nested application expressions and hides generated errors | Check nested constant calls, same-stage helpers across modules, and an expansion that introduces a macro call; cycles give a finite trace. |
| Compiler inside the mapper | Risks executing project code on every keystroke; can't fix native `.ts` by mapping `.tmacro` | Real TS LSP: request completion at `p.na` in an unfinished quote with CRLF and an earlier non-BMP character. Accept `name` in the original buffer; verify no macro module ran. |
| Trust final strings or just a green type check | Misses return mismatch, unsafe assertions and diagnostics with no origin | Reject `quote { (p: Row) => ~{p.age} }` at the source reference even though `age` may be a number. Exercise a good and a malformed array, and require the final instantiated program to type-check. |

**Scope of this proposal:** ordinary TypeScript language mode with an installed, compatible TS 7.1 compiler. Direct JSX/TSX, arbitrary raw source insertion, runtime compilation of generated software, ambient monkey-patching, implicit capture, arbitrary module-top-level rewriting, and proofs about user JS effects are not implicit promises. If a lexical or control-flow context cannot be preserved, reject that use, precisely. Richer forms need motivating programs and native TS facilities before they become permanent language surface.

### Primary references

The model takes its expression/level distinction from [Scala 3 quoted code](https://docs.scala-lang.org/scala3/guides/macros/quotes.html) and its insistence on lexical origin from [Racket's syntax model](https://docs.racket-lang.org/reference/syntax-model.html), not from a literal translation of either API. The editor constraints come from TypeScript's [content mapper configuration](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html) and [language-feature/edit mapping rules](https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html#language-features). The assertion-target rule is native [TypeScript control-flow analysis](https://github.com/microsoft/TypeScript/wiki/FAQ#calls-to-cfa-affecting-functions-are-not-recognized).
