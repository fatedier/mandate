import { z } from "zod";

export const params = z.object({
  path: z.string().describe("Absolute path of the file to create or overwrite."),
  content: z.string().describe("Full UTF-8 file contents to write.")
});
