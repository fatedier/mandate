import { z } from "zod";
import { QUESTION_MAX_CHARS, OPTION_LABEL_MAX_CHARS, OPTION_DESCRIPTION_MAX_CHARS } from "../../../../shared/questions.js";

export const optionSchema = z.object({
  label: z.string().trim().min(1).max(OPTION_LABEL_MAX_CHARS).refine((label) => !/[\r\n]/.test(label), "a label is one line")
    .describe("Short single-line answer sent if picked."),
  description: z.string().trim().max(OPTION_DESCRIPTION_MAX_CHARS).nullable().optional().describe("One-line explanation.")
}).strict();

export const questionsParams = z.object({
  action: z.enum(["ask", "withdraw"]),
  question: z.string().trim().max(QUESTION_MAX_CHARS).nullable().optional()
    .describe("Ask: question in user's language (Markdown; backtick paths/commands)."),
  // A model that fills every field sends an empty list for "none": that is
  // no options, not a mistake to send back.
  options: z.array(optionSchema).max(4).refine((options) => options.length !== 1, "give two to four options, or none")
    // A pick is sent as its label: two options that read alike could not be told apart afterwards.
    .refine((options) => new Set(options.map((o) => o.label.toLowerCase())).size === options.length, "each option needs its own label")
    .nullable().optional()
    .describe("Ask: 2-4 choices (recommended first); omit for open question."),
  questionId: z.string().trim().nullable().optional()
    .describe("Withdraw: open questionId from `ask` or runtime context.")
}).strict().superRefine((input, ctx) => {
  if (input.action === "ask") {
    if (!input.question) {
      ctx.addIssue({ code: "custom", path: ["question"], message: "`ask` needs `question`" });
    }
    if (input.questionId) {
      ctx.addIssue({ code: "custom", path: ["questionId"], message: "`questionId` is only for `withdraw`" });
    }
    return;
  }
  if (!input.questionId) {
    ctx.addIssue({ code: "custom", path: ["questionId"], message: "`withdraw` needs `questionId`" });
  }
  if (input.question) {
    ctx.addIssue({ code: "custom", path: ["question"], message: "`question` is only for `ask`" });
  }
  if (input.options && input.options.length > 0) {
    ctx.addIssue({ code: "custom", path: ["options"], message: "`options` is only for `ask`" });
  }
});
