import { expect, test } from "bun:test";
import {
  contentSimilarity,
  isPreparedContentSimilar,
  prepareContentForComparison,
  preparedContentSimilarity,
  SIMILAR_MEMORY_THRESHOLD
} from "../src/server/modules/memory/content-similarity.js";

// The dream flags possible duplicates with this function and threshold,
// beside stored embeddings.

test("one word changed in a sentence is flagged, even when it changes the meaning; an unrelated memory is not", () => {
  expect(contentSimilarity("The user prefers pnpm over npm for installs.", "The user prefers pnpm over yarn for installs."))
    .toBeGreaterThanOrEqual(SIMILAR_MEMORY_THRESHOLD);
  expect(contentSimilarity("The user prefers pnpm.", "Builds go through the staging pipeline.")).toBeLessThan(0.1);
});

test("prepared similarity and threshold predicate match contentSimilarity across edge cases", () => {
  const pairs: Array<[string, string]> = [
    ["", "anything"],
    ["!!!", "..."],
    ["Keep replies concise.", "keep replies concise!"],
    ["The user prefers pnpm over npm for installs.", "The user prefers pnpm over yarn for installs."],
    ["The user prefers pnpm.", "Builds go through the staging pipeline."],
    // Containment ratio below threshold while repeated-phrase Jaccard is 1.0:
    // containment must win so predicate matches contentSimilarity exactly.
    ["foo bar foo bar", "foo bar foo bar foo bar"],
    // Containment ratio above threshold.
    ["always run unit tests before commit", "always run unit tests before commit!"],
    // Chinese text without spaces (compared via character bigrams).
    ["用户偏好每次修改后直接运行完整测试再提交", "用户偏好每次修改后先运行完整测试再提交"],
    ["用户偏好深色主题", "部署之前先检查端口占用和日志输出"]
  ];

  for (const [a, b] of pairs) {
    const pa = prepareContentForComparison(a);
    const pb = prepareContentForComparison(b);
    const exact = contentSimilarity(a, b);
    expect(preparedContentSimilarity(pa, pb)).toBeCloseTo(exact, 12);
    expect(isPreparedContentSimilar(pa, pb)).toBe(exact >= SIMILAR_MEMORY_THRESHOLD);
    expect(isPreparedContentSimilar(pa, pb, 0.5)).toBe(exact >= 0.5);
  }
});
