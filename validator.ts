// This is the *lowered* macro module, executed by Node at build time.
// Its caller sees a separate declaration shim in expand.ts.
export type Shape = {
  syntax: string;
  fields: { key: string; kind: "number" | "string" | "boolean" }[];
};
type Context = { getTypeArg(name: "Typ"): Shape };
type Quote<T> = { source: string; readonly resultType?: T };
type Fragment = Quote<unknown>;
type Splice = number | string | Fragment | Fragment[];

// Strings and numbers splice as literals. Only code fragments splice as source.
function quote<T = unknown>(chunks: TemplateStringsArray, ...holes: Splice[]): Quote<T> {
  const render = (x: Splice): string => {
    if (Array.isArray(x)) return x.map(render).join("\n");
    if (typeof x === "object") return x.source;
    return JSON.stringify(x);
  };
  return { source: holes.reduce<string>((s, x, i) => s + render(x) + chunks[i + 1], chunks[0]) };
}

export function plusOne(n: number): Quote<number> {
  if (!Number.isSafeInteger(n + 1)) throw new Error("plusOne overflow");
  return quote`${n + 1}`;
}

export function makeValidatorArr<Typ extends object>(
  ctx: Context, len: number
): Quote<(obj: unknown) => asserts obj is Typ[]> {
  if (len > 0xffff_ffff) throw new Error("impossible array length");
  const typ = ctx.getTypeArg("Typ");
  const elementType = { source: typ.syntax }; // Existing type syntax at the call site
  const checks = typ.fields.map(({key, kind}) => quote`      if (typeof item[${key}] !== ${kind})
        throw new TypeError(${"expected " + kind + " in " + key + " at index "} + i);`);
  return quote`(function (obj: unknown): asserts obj is (${elementType})[] {
    if (!Array.isArray(obj)) throw new TypeError("not an array");
    if (obj.length !== ${len}) throw new TypeError(${"bad array length (expected " + len + ")"});
    for (let i = 0; i < obj.length; i++) {
      const value: unknown = obj[i];
      if (value === null || typeof value !== "object")
        throw new TypeError("expected an object at index " + i);
      const item = value as Record<string, unknown>;
${checks}
    }
  })`;
}
