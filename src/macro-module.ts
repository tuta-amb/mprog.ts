/** A build owns the registry; each actual builder entry owns its lexical
 * reflection frame. Ordinary JS helpers are ordinary JS, not frame entries. */
import type { RenderedExpression } from "./capture-types.ts";
import type { InvocationSite, ReflectedType } from "./compiler-types.ts";
import { analyzeHostDefinition } from "./definition.ts";
import type { BuilderId } from "./host-calls.ts";
import { type Builders, initialize } from "./host-module.ts";
import { type HostSource, hostSources, openHostProject } from "./host-project.ts";
import { lowerMacro } from "./projection.ts";
import { createRuntime, isExpressionQuote } from "./runtime.ts";

export { checkMacroDefinition } from "./definition.ts";
export { MacroDefinitionError } from "./definition-diagnostic.ts";

type Runtime = ReturnType<typeof createRuntime>;
type Analysis = ReturnType<typeof analyzeHostDefinition>;
interface Module {
  readonly unit: HostSource;
  readonly analysis: Analysis;
  state:
    | { phase: "unstarted" | "initializing" }
    | { phase: "ready"; builders: Builders }
    | { phase: "failed"; reason: unknown };
}
interface Activation {
  readonly id: BuilderId;
  readonly runtime: Runtime;
  slots?: readonly ReflectedType[];
}

/** No global active invocation, caches or module imports. This registry is
 * owned by one explicit build, including its sticky initialization failures. */
export function createMacroRegistry(definitions: ReadonlyMap<string, string>) {
  const lifetime = new DisposableStack();
  const records = new Map<string, Module>();
  let sources: ReturnType<typeof hostSources> | undefined;
  let current: Activation | undefined;

  function known(file: string) {
    const m = records.get(file);
    if (!m || lifetime.disposed) {
      throw new Error(`No live, checked builder module: ${file}`);
    }
    return m;
  }
  function context() {
    if (!current) {
      throw new Error("No active macro invocation");
    }
    return current;
  }
  function nativeFunction(m: Module, name: string) {
    const fns = load(m);
    if (!Object.hasOwn(fns, name)) {
      throw new Error(`${m.unit.key}: no macro export named '${name}'`);
    }
    return fns[name];
  }
  function host(m: Module, lexical?: Activation) {
    return Object.freeze({
      // A neutral ordinary module helper may construct syntax while called by
      // any builder. getTypeArg, in contrast, is tied to its lexical owner.
      quote: (...args: Parameters<Runtime["quote"]>) =>
        (lexical ?? context()).runtime.quote(...args),
      getTypeArg: (name: string) => {
        if (!lexical) {
          throw new Error("No lexical frame for this reflected type parameter");
        }
        return lexical.runtime.getTypeArg(name);
      },
      meta: Object.freeze({
        freshIdentifier: (hint?: string) => (lexical ?? context()).runtime.freshIdentifier(hint),
        getTypeArg(): never {
          throw new Error("Use a direct getTypeArg<T>() call for a reified macro parameter.");
        },
      }),
      binding(file: string, name: string) {
        return nativeFunction(known(file), name).value;
      },
      // A function object without certified specialization carries no slots.
      // In particular, do not borrow the currently executing parent's slots.
      bare(name: string, args: IArguments) {
        if (m.analysis.contract.typeParams[name].length) {
          throw new Error(
            `${m.analysis.locations.get(name)}: Generic macro '${name}' needs a direct call or a certified specialization with its own type arguments.`,
          );
        }
        return child(m, name, Array.from(args), []);
      },
      bind(index: number) {
        const recipe = m.analysis.calls[index];
        return (...args: unknown[]) => {
          try {
            const slots = recipe.slots.map((s) => {
              if ("closed" in s) {
                return s.closed();
              }
              if (
                !lexical?.slots ||
                lexical.id.file !== s.outer.file ||
                lexical.id.name !== s.outer.name
              ) {
                throw new Error(
                  "This forwarded type argument belongs to an expired or different lexical macro frame",
                );
              }
              return lexical.slots[s.index];
            });
            return child(known(recipe.target.file), recipe.target.name, args, slots);
          } catch (cause) {
            throw new Error(
              `${recipe.location}: ${cause instanceof Error ? cause.message : String(cause)}`,
              { cause },
            );
          }
        };
      },
    });
  }
  function load(m: Module): Builders {
    switch (m.state.phase) {
      case "ready":
        return m.state.builders;
      case "failed":
        throw m.state.reason;
      case "initializing":
        throw new Error(`Re-entered macro module initialization: ${m.unit.key}`);
      default:
        break;
    }
    m.state = { phase: "initializing" };
    try {
      for (const file of m.analysis.dependencies) {
        load(known(file));
      }
      const { lowering, bindings } = m.analysis;
      const builders = initialize(
        m.unit.key,
        [...bindings, lowerMacro(m.unit.source, lowering)].join("\n"),
        lowering.runtimeName,
        host(m),
      );
      m.state = { phase: "ready", builders };
      return builders;
    } catch (reason) {
      m.state = { phase: "failed", reason };
      throw reason;
    }
  }
  function run<T>(
    m: Module,
    name: string,
    args: readonly unknown[],
    slots: readonly ReflectedType[],
    finish: (runtime: Runtime, value: unknown) => T,
    site?: InvocationSite,
  ) {
    const names = m.analysis.contract.typeParams[name];
    const types = new Map(names.map((n, i) => [n, slots[i]]));
    const runtime = createRuntime({
      typeArgs: types,
      reservedNames: site?.reservedNames,
      shadowedGlobals: site?.shadowedGlobals,
      preservesGlobal: site?.preservesGlobal,
    });
    const owner: Activation = { id: { file: m.unit.key, name }, runtime, slots };
    const previous = current;
    current = owner;
    try {
      const f = nativeFunction(m, name).make(host(m, owner));
      return finish(runtime, f(...args));
    } finally {
      runtime.close();
      owner.slots = undefined;
      current = previous;
    }
  }
  function child(
    m: Module,
    name: string,
    args: readonly unknown[],
    slots: readonly ReflectedType[],
  ) {
    for (const [i, p] of m.analysis.contract.parameters[name].entries()) {
      if (p.mode === "syntax" && !isExpressionQuote(args[i])) {
        throw new Error(
          `${m.unit.key}: Macro '${name}' expects an authentic expression quote for '${p.name}'`,
        );
      }
    }
    const parent = context();
    return run(m, name, args, slots, (_rt, value) => parent.runtime.promote(value));
  }

  function prepare(file: string) {
    if (lifetime.disposed) {
      throw new Error("Macro build has ended");
    }
    if (!records.has(file)) {
      sources ??= hostSources(definitions);
      using checking = new DisposableStack();
      const project = checking.use(openHostProject(sources, file));
      const additions: Module[] = [];
      for (const unit of project.reachable) {
        if (!records.has(unit.key)) {
          additions.push({
            unit,
            analysis: analyzeHostDefinition(project, unit),
            state: { phase: "unstarted" },
          });
        }
      }
      // A closed type recipe belongs to its native checker. Pure slot
      // forwarding is just a declaration/index vector and retains no checker.
      if (additions.some((m) => m.analysis.calls.some((r) => r.slots.some((s) => "closed" in s)))) {
        lifetime.use(checking.move());
      }
      for (const m of additions) {
        records.set(m.unit.key, m);
      }
    }
    const m = known(file);
    const contract = m.analysis.contract;
    function invokeAnnotated(
      name: string,
      args: readonly unknown[],
      types: Readonly<Record<string, ReflectedType>>,
      site?: InvocationSite,
    ): RenderedExpression {
      known(file);
      if (!Object.hasOwn(contract.typeParams, name)) {
        throw new Error(`${file}: no macro export named '${name}'`);
      }
      try {
        return run(
          m,
          name,
          args,
          contract.typeParams[name].map((k) => types[k]),
          (runtime, result) => runtime.renderAnnotated(result),
          site,
        );
      } catch (cause) {
        throw new Error(
          `${file}: macro '${name}' failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    }
    return {
      ...contract,
      invokeAnnotated,
      invoke: (...args: Parameters<typeof invokeAnnotated>) => invokeAnnotated(...args).text,
    };
  }
  return {
    prepare,
    [Symbol.dispose]() {
      records.clear();
      sources = undefined;
      lifetime.dispose();
    },
  };
}

/** Standalone definition/host entry used by the compiler conformance tests. */
export async function prepareMacroModule(filename: string, source: string) {
  const registry = createMacroRegistry(new Map([[filename, source]]));
  try {
    return { ...registry.prepare(filename), [Symbol.dispose]: () => registry[Symbol.dispose]() };
  } catch (error) {
    registry[Symbol.dispose]();
    throw error;
  }
}
