# mprog.ts

**Staged metaprogramming for TypeScript 7.**

The goal is a small, composable macro language with hygienic, typed quotation and splicing, compile-time type reflection, and native TypeScript editor support. Rather than fork TypeScript, mprog.ts builds on its parser, checker, compiler API, and content mappers.

## Design principles

- **Small surface, deep composition.** Prefer a few orthogonal primitives over special-purpose generators.
- **Respect TypeScript.** Delegate ordinary language syntax, typing, control flow, and editor services to the native toolchain.
- **Stage and scope are explicit.** Reject invalid cross-stage references and prevent accidental identifier capture.
- **Editor-first, not editor-executed.** Completion and diagnostics should work without running macro code while typing.
- **Check before and after expansion.** Generated code must meet the same type obligations as handwritten code.
- **Reproducible by default.** Versioned toolchain, lockfile, deterministic outputs, clean-install tests, and CI are integral to the design.

## Status

Design and experimental validation are in progress. The specification will precede implementation milestones; the repository is not a released library yet.
