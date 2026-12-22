/**
 * Values of these types exist only in a trusted macro build. Import the types
 * normally in a .tmacro file; do not import this module from application JS.
 */
declare const quote: unique symbol;
declare const statements: unique symbol;
declare const identifier: unique symbol;
declare const reflected: unique symbol;

/** Unevaluated expression of application type T, carrying its lexical bindings. */
export interface Quote<T> {
  readonly [quote]: T;
}
/** A sequence of target statements; not an expression returning void. */
export interface Statements {
  readonly [statements]: true;
}
/** A generated name with identity. Reuse the same value to refer to its binder. */
export interface Identifier {
  readonly [identifier]: true;
}

type Kind =
  | "string"
  | "number"
  | "boolean"
  | "bigint"
  | "symbol"
  | "null"
  | "undefined"
  | "void"
  | "never"
  | "any"
  | "unknown"
  | "literal"
  | "union"
  | "intersection"
  | "array"
  | "tuple"
  | "object"
  | "function"
  | "other";
interface FieldMetadata {
  readonly kind: Kind;
  readonly type: Type<unknown>;
  readonly optional: boolean;
}
interface NamedField extends FieldMetadata {
  readonly name: string;
}
interface UnnamedField extends FieldMetadata {
  /** Symbol and non-public keys have no public string spelling. */
  readonly name: undefined;
}
type Field = NamedField | UnnamedField;

interface TypeMetadata<T> {
  readonly [reflected]: T;
  readonly name: string;
  /** Display text, not a portable substitute for a witnessed type splice. */
  readonly syntax: string;
  readonly kind: Kind;
  readonly value?: string | number | boolean | bigint;
  readonly members: readonly Type<unknown>[];
}

/** An invocation-scoped view of the target type. A finite named record only
 * contains data fields with string-addressable keys. Otherwise, select named
 * fields with `fields.filter(f => f.name !== undefined)`. */
export type Type<T = unknown> = TypeMetadata<T> &
  (
    | { readonly finiteRecord: true; readonly fields: readonly NamedField[] }
    | { readonly finiteRecord: false; readonly fields: readonly Field[] }
  );

/** Inspect the actual type bound to this macro's type parameter. */
export declare function getTypeArg<T>(): Type<T>;
/** Allocate a new binder. Equal hints do not give two identifiers the same identity. */
export declare function freshIdentifier(hint?: string): Identifier;

// Disable declaration-file implicit exports: in particular the brand keys stay private.
export {};
