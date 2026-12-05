import type { ModelMessage } from "ai";
import type { ToolImageResultContent } from "../../../shared/agent-message-types.js";
import { fitImageForModel, type ModelImage } from "./model-images.js";
import type { ReadImageOptions } from "./tools/read-image.js";
import { toolImageOutputFor } from "./wake-message-adapter.js";

/** A model a tool loop of its own runs (the dream's, a skill review's): whether
 *  it takes an image, as input and inside a tool result on its route
 *  (candidateImageSupport). Unsaid is yes, as for an agent's model. */
export interface ImageCapableCandidate {
  supportsImageInput?: boolean;
  supportsToolResultImages?: boolean;
}

const takesToolImages = (candidate: ImageCapableCandidate | undefined) =>
  candidate?.supportsImageInput !== false && candidate?.supportsToolResultImages !== false;

/** A loop's read checks, as an agent's are made: by the model it runs first. */
export function readImagesFor(first: ImageCapableCandidate | undefined): ReadImageOptions {
  return {
    supportsImages: () => first?.supportsImageInput !== false,
    supportsToolResultImages: () => first?.supportsToolResultImages !== false
  };
}

/** An image a loop's tool returned, kept in its conversation with the copy a
 *  model is sent (fitted once), so each model it tries gets it as it can. */
export interface ToolImageTurn {
  toolImage: { toolCallId: string; toolName: string; result: ToolImageResultContent; fitted: ModelImage | null };
}

export async function toolImageTurn(call: { toolCallId: string; toolName: string }, result: ToolImageResultContent): Promise<ToolImageTurn> {
  return { toolImage: { toolCallId: call.toolCallId, toolName: call.toolName, result, fitted: await fitImageForModel(result.image) } };
}

/** The tool result as `candidate` is sent it: the picture, or the line that
 *  says it was left out for a model that takes none. */
export function toolImageMessage(turn: ToolImageTurn, candidate: ImageCapableCandidate): ModelMessage {
  const { toolCallId, toolName, result, fitted } = turn.toolImage;
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId, toolName, output: toolImageOutputFor(result, takesToolImages(candidate), fitted) }]
  };
}
