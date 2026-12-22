import { expect, test } from "bun:test";
import { channelNoticeText, noticeLines, systemNoticeText } from "../src/shared/notice-text.js";
import { AGENT_QUESTION_MATTER } from "../src/shared/api/notifications.js";

// An in-app notice is one short lead and one line under it: what the user is
// asked, or what the task is, not the message it came from.

const ask = (body: string) => noticeLines({ key: AGENT_QUESTION_MATTER, title: "Juno asks", body });

// A command in backticks is part of the question, its dots and marks too.
test("marks inside inline code do not end the asking sentence", () => {
  expect(ask("Do you want me to run `git add .` before committing?").line).toBe("Do you want me to run git add . before committing?");
  expect(ask("Can I run `cd ..` and retry the build?").line).toBe("Can I run cd .. and retry the build?");
  expect(ask("I staged the files. Shall I run `npm test -- --watch=false`? It takes a minute.").line).toBe("Shall I run npm test -- --watch=false?");
  expect(ask("我已经暂存了。要我先跑 `git add .` 再提交吗？").line).toBe("要我先跑 git add . 再提交吗？");
});

// A period after an abbreviation, or before a word in lower case, ends no
// sentence: when the end is unsure the line keeps more, never less.
test("abbreviations do not end the asking sentence", () => {
  expect(ask("Should I update the docs, e.g. README and CONTRIBUTING?").line).toBe("Should I update the docs, e.g. README and CONTRIBUTING?");
  expect(ask("Should I deploy it to the U.S. region?").line).toBe("Should I deploy it to the U.S. region?");
  expect(ask("The build passed. Should I ship it, i.e. tag and push?").line).toBe("Should I ship it, i.e. tag and push?");
  // "etc." before a capital may or may not end a sentence: the line keeps both.
  expect(ask("Fixed lint, tests etc. Should I push?").line).toBe("Fixed lint, tests etc. Should I push?");
  expect(ask("I checked the logs. Should I restart it?").line).toBe("Should I restart it?");
});

test("a question that is only its asking sentence is said once", () => {
  const question = { key: AGENT_QUESTION_MATTER, body: "Shall I push **it** now?" };
  expect(systemNoticeText(question)).toBe("Shall I push it now?");
  expect(channelNoticeText(question)).toBe("Shall I push **it** now?");
});
