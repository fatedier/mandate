import { expect, test } from "bun:test";
import { matchedUserQuote, quoteStatement } from "../src/server/modules/memory/user-quote.js";

const at = (text: string, when = "2026-10-07T00:00:00.000Z") => ({ text, at: when });

test("words the user did not write, or fewer than four characters, are not a quote", () => {
  const said = [at("Ok, go with that")];
  expect(quoteStatement("go with that plan then", said)).toBeNull();
  expect(quoteStatement("ok", said)).toBeNull();
  expect(quoteStatement("   ", said)).toBeNull();
});

test("outer quote marks added around a verbatim quote are unwrapped when matching", () => {
  const plain = "可以，中途提醒是很有必要的，尽量在下午提醒。";
  const withInner = "发一次「停止跟进」通知，然后彻底停止。";
  const said = [at(plain), at(withInner)];

  expect(quoteStatement(`「${plain}」`, said)).not.toBeNull();
  expect(matchedUserQuote(`「${plain}」`, plain)).toBe(plain);
  expect(matchedUserQuote(`“${plain}”`, plain)).toBe(plain);
  expect(matchedUserQuote(`"${plain}"`, plain)).toBe(plain);

  // Inner paired quotes are preserved both when the user wrote them and when wrapped again.
  expect(matchedUserQuote("「停止跟进」", withInner)).toBe("「停止跟进」");
  expect(matchedUserQuote(`「${withInner}」`, withInner)).toBe(withInner);

  // Curly and straight single quotes containing apostrophes (`Don’t`, `users’ `).
  const apostrophe = "Don’t deploy without tests";
  expect(matchedUserQuote(`‘${apostrophe}’`, apostrophe)).toBe(apostrophe);
  expect(quoteStatement(`‘${apostrophe}’`, [at(apostrophe)])).not.toBeNull();
  expect(matchedUserQuote("'Don't deploy without tests'", "Don't deploy without tests")).toBe("Don't deploy without tests");
  const possessive = "Keep the users’ settings untouched";
  expect(matchedUserQuote(`‘${possessive}’`, possessive)).toBe(possessive);
  expect(matchedUserQuote("'Keep the users' settings untouched'", "Keep the users' settings untouched")).toBe("Keep the users' settings untouched");
  expect(matchedUserQuote("‘Don’t say ‘no’ today’", "Don’t say ‘no’ today")).toBe("Don’t say ‘no’ today");

  // Separate quoted fragments are not misread as one outer wrapper.
  expect(matchedUserQuote("「停止」和「跟进」", "停止」和「跟进")).toBeNull();
  expect(matchedUserQuote("‘foo’ and ‘bar’", "foo’ and ‘bar")).toBeNull();
  expect(matchedUserQuote('"production" and "staging"', 'Use "preproduction" and "staging-blue"')).toBeNull();
  expect(matchedUserQuote("'production' and 'staging'", "Use 'preproduction' and 'staging-blue'")).toBeNull();
  expect(matchedUserQuote("'users' and 'admins'", "Use 'all-users' and 'admins-only'")).toBeNull();

  // Wrapping a too-short string in quotes does not bypass MIN_USER_QUOTE_CHARS.
  expect(quoteStatement("「ok」", [at("ok")])).toBeNull();
  expect(quoteStatement('"ok"', [at("ok")])).toBeNull();
});
