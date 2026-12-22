import { makeValidatorArr, plusOne } from "./validator.ts" with { type: "macro" };

interface Person { name: string; age: number; }
const isPerson = makeValidatorArr<Person>(3);
const checkTwo = makeValidatorArr<Person>(plusOne(1));

const input: unknown = [
  { name: "Bob", age: 30 },
  { name: "John", age: 31 },
  { name: "Alice", age: 32 }
];
isPerson(input);
console.log(input.map(person => person.name));
checkTwo(input.slice(0, 2));
