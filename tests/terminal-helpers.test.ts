import { expect, test } from "bun:test";
import {
  terminalDimension, terminalScaleDimension
} from "../src/client/lib/terminal-helpers.js";

test("terminalDimension: clamps within range", () => {
  expect(terminalDimension(50, 100, 20, 300)).toBe(50);
  expect(terminalDimension(10, 100, 20, 300)).toBe(20);
  expect(terminalDimension(500, 100, 20, 300)).toBe(300);
  expect(terminalDimension(undefined, 100, 20, 300)).toBe(100);
});

test("terminalScaleDimension: same idea, fractional allowed", () => {
  expect(terminalScaleDimension(8.4, 10, 5, 18)).toBe(8.4);
  expect(terminalScaleDimension(2, 10, 5, 18)).toBe(5);
  expect(terminalScaleDimension(99, 10, 5, 18)).toBe(18);
  expect(terminalScaleDimension(undefined, 10, 5, 18)).toBe(10);
});
