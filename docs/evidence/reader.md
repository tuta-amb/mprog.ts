# Boundary reader: what G01 actually verifies

The reader recognizes quote/splice delimiters in `.tmacro` (ordinary TS syntax, not TSX). TypeScript 7.1.2 owns lexing, expression and statement parsing, and syntactic diagnostics. There's no second grammar and no macro evaluation in this path.

## Decisions with observable consequences

- A body must parse **completely** as a native expression, optionally with one inert trailing semicolon, before the statement-list reading is tried. An explicit `quote statements` bypasses that ambiguity. In an expression the terminator becomes one synthetic space so later hygiene offsets still refer to the original chunk. Comments and other trivia remain intact.
- Native lexical goals distinguish a slash after a declaration or control block from division. These goals depend on the surrounding syntax: raw TS recovery reads the slash in `quote { 8 } / quote { 2 }` as a regexp. The reader checks its lexical decisions against the final native parse and retries with repaired prefixes when necessary. Native template rescanning exposes substitutions but not raw text.
- A positional placeholder discovers each receiving slot; it cannot collide with an authored name. A whole statement-list element differs from a lone `if` or loop body. A putative expression slot must accept an actual native call at the same location, not just an identifier that could instead be a type name, property key or jump label. A projected constructor constructs the spliced value, never a synthetic helper.
- The tolerant view retains copied UTF-16 ranges (including surrogate pairs), even on incomplete input. Strict lowering rejects unclosed delimiters, incomplete operands, invalid syntax and uncertified slots. Native diagnostics and diagnostic names here describe syntax; full definition and application type checks are separate gates.
- Each runtime intrinsic edit comes from the checker, not a search for a name like `Reflect`. Generated type helpers reference the public `mprog.ts/meta` brands under a collision-free alias. Type/name witnesses retain both operand and receiver locations for definition-stage checking.

## Reproduce

On the locked toolchain (Node 24.24.0, native TypeScript 7.1.2):

```sh
npm run check
node --test test/projection.test.ts
node --test --test-name-pattern='^G01:' test/conformance/reader-contract.test.ts
node --test --test-name-pattern='G01/G02: the real CLI' test/conformance/reader-contract.test.ts
```

The unit corpus first failed on the five initial surface groups: expression/statement punctuation, the two lexical readings after a named function, spaced or commented tilde, accepted native recovery trees, and regexp text after declarations. Later failing controls caught ASI with an identifier-started quote, comma operands, insertions at synthetic seams, conditional bodies, name-only slots, keyword adjacency and the callee of `new`. The independent G01 corpus compares ordinary TS trees and copied spans with the pinned compiler; the CLI control builds and executes the expression, semicolon, and forced-statement cases.

## Latency and limits

A local cold `projectMacro` run on 100 / 200 / 400 consecutive declarations of the form `const fN=()=>quote { N + ~{2} };` took about 0.16 / 0.25 / 0.46 seconds after call-slot certification. An earlier eager implementation took about 6.4 seconds for 400 declarations. These are illustrative observations, not a timing assertion in CI. Lexical hints are lazy, identical clean childless parses are shared within one read, and certification is never skipped based on a hint alone. Ambiguous or incomplete files can take the slower repaired-prefix path; this is a full-file synchronous reader, not a claim about incremental editor latency for every project.

Tokens and spans are not semantic identities. The reader does not prove value admissibility, identifier ownership, result ABI or portable linking. Incomplete editing supplies a best-effort projection, not an executable recovery tree. See the [full quality gates](../design/quality-gates.md) for the separate evidence those claims require.
