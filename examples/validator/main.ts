import { makeValidatorArr, plusOne } from "./macros.tmacro" with { type: "macro" };

interface Person {
  name: string;
  age: number;
}

export const validatePeople: (input: unknown) => asserts input is Person[] =
  makeValidatorArr<Person>(plusOne(plusOne(1)));

export function names(input: unknown): string[] {
  validatePeople(input);
  return input.map((person) => person.name);
}

console.log(
  names([
    { name: "Bob", age: 30 },
    { name: "John", age: 31 },
    { name: "Alice", age: 32 },
  ]).join(", "),
);
