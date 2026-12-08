import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { analyzeNutritionApi } from "./api-client";
import { analyzeNutritionPhoto } from "./nutrition.server";

const IMAGE_DATA_URL_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/i;

export const analyzeNutrition = createServerFn({ method: "POST" })
  .validator((input) =>
    z
      .object({
        imageDataUrl: z
          .string()
          .max(12_000_000)
          .refine((val) => IMAGE_DATA_URL_PREFIX.test(val.slice(0, 64)), {
            message: "Unsupported image format. Please upload a JPG, PNG, or WebP photo.",
          }),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const backendUrl =
      process.env["BACKEND_API_URL"] ||
      process.env["VITE_API_BASE_URL"] ||
      (typeof import.meta !== "undefined" && import.meta.env?.VITE_API_BASE_URL);

    if (backendUrl) {
      return analyzeNutritionApi(data.imageDataUrl, backendUrl);
    }
    return analyzeNutritionPhoto(data.imageDataUrl);
  });
