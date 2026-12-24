/** A build owns the registry; each actual builder entry owns its lexical
 * reflection frame. Ordinary JS helpers are ordinary JS, not frame entries. */
import type { RenderedExpression } from "./capture-types.ts";
import type { InvocationSite, ReflectedType } from "./compiler-types.ts";
import { analyzeHostDefinition } from "./definition.ts";
import { MacroDefinitionError } from "./definition-diagnostic.ts";
import type { BuilderId } from "./host-calls.ts";
import { type Builders, initialize } from "./host-module.ts";
import { type HostProject, type HostSource, hostSources, openHostProject } from "./host-project.ts";
import { lowerMacro } from "./projection.ts";
import { createRuntime, isExpressionQuote } from "./runtime.ts";

export { checkMacroDefinition } from "./definition.ts";
export { MacroDefinitionError } from "./definition-diagnostic.ts";

type Runtime = ReturnType<typeof createRuntime>;
type Analysis = ReturnType<typeof analyzeHostDefinition>;
interface Module {
  readonly unit: HostSource;
  readonly analysis: Analysis;
  readonly ordinary: Map<number, object>;
  state:
    | { phase: "unstarted" }
    | { phase: "initializing"; builders?: Builders }
    | { phase: "ready"; builders: Builders }
    | { phase: "failed"; reason: unknown };
}
// One synchronous application. Keep diagnostics separate from authored
// values, including frozen Errors, primitives and objects with coercion hooks.
interface InvocationTrace {
  failure?: { reason: unknown; locations: string[] };
}
interface Activation {
  readonly trace: InvocationTrace;
  readonly id: BuilderId;
  readonly runtime: Runtime;
  slots?: readonly ReflectedType[];
}

function describeFailure(reason: unknown) {
  try {
    return String(reason instanceof Error ? reason.message : reason);
  } catch {
    return "Unprintable thrown value";
  }
}

/** No global active invocation, caches or module imports. This registry is
 * owned by one explicit build, including its sticky initialization failures. */
export function createMacroRegistry(
  definitions: ReadonlyMap<string, string>,
  openConfigured?: (file: string) => HostProject,
) {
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
      ordinary(index: number, name: string | null) {
        const namespace = m.ordinary.get(index);
        if (!namespace) {
          throw new Error("Ordinary module dependency is not initialized");
        }
        if (name === null) {
          return namespace;
        }
        if (!Object.hasOwn(namespace, name)) {
          throw new Error(`Ordinary ESM namespace has no export '${name}'`);
        }
        return Reflect.get(namespace, name);
      },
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
      bind(index: number, callee: unknown) {
        const recipe = m.analysis.calls[index];
        return (...args: unknown[]) => {
          const trace = context().trace;
          trace.failure = undefined;
          try {
            const target = known(recipe.target.file);
            if (callee !== nativeFunction(target, recipe.target.name).value) {
              throw new Error("The builder binding no longer names its certified declaration");
            }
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
            return child(target, recipe.target.name, args, slots);
          } catch (reason) {
            recordFailure(trace, reason, recipe.location);
            throw reason;
          }
        };
      },
    });
  }
  function recordFailure(trace: InvocationTrace, reason: unknown, location: string) {
    if (!trace.failure || !Object.is(trace.failure.reason, reason)) {
      trace.failure = { reason, locations: [] };
    }
    if (trace.failure.locations.length < 8) {
      trace.failure.locations.unshift(location);
    }
  }
  function assertLoadable(m: Module, seen = new Set<Module>()) {
    if (seen.has(m)) {
      return;
    }
    seen.add(m);
    if (m.analysis.loaderBlockers.length) {
      throw new MacroDefinitionError(
        m.analysis.loaderBlockers,
        new Map([[m.unit.key, m.unit.source]]),
      );
    }
    for (const step of m.analysis.loadOrder) {
      if ("macro" in step) {
        assertLoadable(known(step.macro), seen);
      } else {
        m.analysis.ordinary[step.ordinary].preflight();
      }
    }
  }
  function load(m: Module): Builders {
    switch (m.state.phase) {
      case "ready":
        return m.state.builders;
      case "failed":
        throw m.state.reason;
      case "initializing":
        if (m.state.builders) {
          return m.state.builders;
        }
        // Static dependencies are loaded before any authored statement.
        // A cycle at this point is a link failure, not a catchable body call.
        throw new Error(`Cyclic macro module initialization: ${m.unit.key}`);
      default:
        break;
    }
    const pending: Extract<Module["state"], { phase: "initializing" }> = { phase: "initializing" };
    m.state = pending;
    try {
      for (const step of m.analysis.loadOrder) {
        if ("macro" in step) {
          load(known(step.macro));
        } else {
          m.ordinary.set(step.ordinary, m.analysis.ordinary[step.ordinary].load());
        }
      }
      const { lowering, bindings } = m.analysis;
      initialize(
        m.unit.key,
        [...bindings, lowerMacro(m.unit.source, lowering)].join("\n"),
        lowering.runtimeName,
        {
          ...host(m),
          install(builders) {
            pending.builders = builders;
          },
        },
      );
      const { builders } = pending;
      if (!builders) {
        throw new Error(`Missing macro module bindings: ${m.unit.key}`);
      }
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
    trace: InvocationTrace,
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
    const owner: Activation = { id: { file: m.unit.key, name }, runtime, slots, trace };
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
    return run(m, name, args, slots, parent.trace, (_rt, value) => parent.runtime.promote(value));
  }

  function prepare(file: string) {
    if (lifetime.disposed) {
      throw new Error("Macro build has ended");
    }
    if (!records.has(file)) {
      using checking = new DisposableStack();
      function openProject() {
        if (openConfigured) {
          return openConfigured(file);
        }
        sources ??= hostSources(definitions);
        return openHostProject(sources, file);
      }
      const project = checking.use(openProject());
      const additions: Module[] = [];
      for (const unit of project.reachable) {
        if (!records.has(unit.key)) {
          additions.push({
            unit,
            analysis: analyzeHostDefinition(project, unit),
            ordinary: new Map(),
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
      const trace: InvocationTrace = {};
      try {
        assertLoadable(m);
        return run(
          m,
          name,
          args,
          contract.typeParams[name].map((k) => types[k]),
          trace,
          (runtime, result) => runtime.renderAnnotated(result),
          site,
        );
      } catch (cause) {
        const failure = trace.failure;
        const locations = failure && Object.is(failure.reason, cause) ? failure.locations : [];
        const message = describeFailure(cause);
        // An authored catch can later throw the same primitive or object.
        // These observations are useful context, not a certified throw site.
        const last = locations.length
          ? ` (last observed failing builder call: ${locations.join(" -> ")})`
          : "";
        throw new Error(`${file}: macro '${name}' failed: ${message}${last}`, {
          cause,
        });
      } finally {
        trace.failure = undefined;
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
