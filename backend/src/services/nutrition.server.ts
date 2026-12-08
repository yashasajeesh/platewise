import { createHash } from "node:crypto";
import {
  GoogleGenAI,
  MediaResolution,
  ThinkingLevel,
  Type,
  type GenerateContentConfig,
  type Schema,
} from "@google/genai";
import { nutritionResponseSchema, sumNutrition } from "../schemas/nutrition-schema.js";

const SYSTEM_INSTRUCTION =
  "You estimate nutrition from food photos. Identify every visible substantial food on a single dish or multi-item plate such as an Indian thali, and estimate realistic portions from the image. Return only valid JSON with keys isFood (boolean), mealName (string), summary (one short plain-language sentence), and items (array). Each item must have name, serving, calories (integer kcal), proteinGrams, carbsGrams, fatGrams, fiberGrams, sugarGrams (numbers in grams), sodiumMilligrams (integer), and confidence (number from 0 to 1). Include separate foods individually; do not combine distinct bowls or compartments. Skip tiny garnishes. Use 0 for nutrients that cannot reasonably be estimated. If the image does not show food, return isFood false, an empty items array, mealName 'No food detected', and a brief summary. Estimates are approximate, not medical advice.";

type AnalyzedNutritionResult = ReturnType<typeof nutritionResponseSchema.parse> & {
  totals: ReturnType<typeof sumNutrition>;
};

const ANALYSIS_CACHE_TTL_MS = 15 * 60 * 1000;
const ANALYSIS_CACHE_MAX_ENTRIES = 50;
const MODEL_COOLDOWN_MS = 60 * 1000;

let cachedGenAIClient: { apiKey: string; ai: GoogleGenAI } | null = null;
let lastWorkingModel: string | null = null;
const unavailableModels = new Set<string>();
const modelCooldownUntil = new Map<string, number>();
const modelsWithoutFastConfig = new Set<string>();
const analysisCache = new Map<string, { value: AnalyzedNutritionResult; expiresAt: number }>();
const inFlightAnalyses = new Map<string, Promise<AnalyzedNutritionResult>>();

function getGenAIClient(apiKey: string): GoogleGenAI {
  if (!cachedGenAIClient || cachedGenAIClient.apiKey !== apiKey) {
    cachedGenAIClient = { apiKey, ai: new GoogleGenAI({ apiKey }) };
  }
  return cachedGenAIClient.ai;
}

function getCachedAnalysis(key: string): AnalyzedNutritionResult | null {
  const entry = analysisCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    analysisCache.delete(key);
    return null;
  }
  // Refresh LRU order
  analysisCache.delete(key);
  analysisCache.set(key, entry);
  return entry.value;
}

function setCachedAnalysis(key: string, value: AnalyzedNutritionResult): void {
  if (analysisCache.size >= ANALYSIS_CACHE_MAX_ENTRIES) {
    const oldestKey = analysisCache.keys().next().value;
    if (oldestKey !== undefined) {
      analysisCache.delete(oldestKey);
    }
  }
  analysisCache.set(key, { value, expiresAt: Date.now() + ANALYSIS_CACHE_TTL_MS });
}

export const NUTRITION_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    isFood: {
      type: Type.BOOLEAN,
      description: "Whether food is detected in the image.",
    },
    mealName: {
      type: Type.STRING,
      description: "Name of the meal or 'No food detected'.",
    },
    summary: {
      type: Type.STRING,
      description: "One short plain-language sentence summarizing the meal.",
    },
    items: {
      type: Type.ARRAY,
      description: "List of individual food items detected on the plate.",
      items: {
        type: Type.OBJECT,
        properties: {
          name: {
            type: Type.STRING,
            description: "Name of the food item.",
          },
          serving: {
            type: Type.STRING,
            description: "Estimated portion/serving description.",
          },
          calories: {
            type: Type.INTEGER,
            description: "Estimated energy in kcal (integer).",
          },
          proteinGrams: {
            type: Type.NUMBER,
            description: "Estimated protein in grams.",
          },
          carbsGrams: {
            type: Type.NUMBER,
            description: "Estimated carbohydrates in grams.",
          },
          fatGrams: {
            type: Type.NUMBER,
            description: "Estimated fat in grams.",
          },
          fiberGrams: {
            type: Type.NUMBER,
            description: "Estimated dietary fiber in grams.",
          },
          sugarGrams: {
            type: Type.NUMBER,
            description: "Estimated sugars in grams.",
          },
          sodiumMilligrams: {
            type: Type.INTEGER,
            description: "Estimated sodium in milligrams (integer).",
          },
          confidence: {
            type: Type.NUMBER,
            description: "Confidence score between 0 and 1.",
          },
        },
        required: [
          "name",
          "serving",
          "calories",
          "proteinGrams",
          "carbsGrams",
          "fatGrams",
          "fiberGrams",
          "sugarGrams",
          "sodiumMilligrams",
          "confidence",
        ],
      },
    },
  },
  required: ["isFood", "mealName", "summary", "items"],
};

export function extractImageData(imageDataUrl: string): { mimeType: string; base64Data: string } {
  if (!imageDataUrl || typeof imageDataUrl !== "string") {
    throw new Error("No image data provided. Please upload a food photo.");
  }

  // Regex matches image data URLs: data:image/<subtype>;base64,<base64Data>
  const match = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9-.+]+);base64,(.+)$/s);
  if (match && match[1] && match[2]) {
    const rawMime = match[1].toLowerCase();
    const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
    const rawBase64 = match[2];
    const base64Data = /\s/.test(rawBase64) ? rawBase64.replace(/\s/g, "") : rawBase64;
    return { mimeType, base64Data };
  }

  // Fallback if semicolon separated without strict prefix
  if (imageDataUrl.includes(";base64,")) {
    const [header, rawData] = imageDataUrl.split(";base64,");
    const rawMime =
      header
        ?.replace(/^data:/, "")
        .trim()
        .toLowerCase() || "";
    if (rawMime.startsWith("image/")) {
      const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const rawBase64 = rawData || "";
      const base64Data = /\s/.test(rawBase64) ? rawBase64.replace(/\s/g, "") : rawBase64;
      if (base64Data) {
        return { mimeType, base64Data };
      }
    }
  }

  throw new Error(
    "Invalid image format: must be an image base64 data URL (e.g. data:image/jpeg;base64,...)",
  );
}

function getOrderedCandidateModels(): string[] {
  const preferredModel = process.env["GEMINI_MODEL"] || "gemini-3.5-flash-lite";
  const now = Date.now();
  const baseModels = [
    ...(lastWorkingModel ? [lastWorkingModel] : []),
    preferredModel,
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.6-flash",
    "gemini-3.8-flash",
    "gemini-3.7-flash",
  ].filter((model, idx, arr) => arr.indexOf(model) === idx && !unavailableModels.has(model));

  const ready: string[] = [];
  const coolingDown: string[] = [];
  for (const model of baseModels) {
    const until = modelCooldownUntil.get(model);
    if (until && until > now) {
      coolingDown.push(model);
    } else {
      modelCooldownUntil.delete(model);
      ready.push(model);
    }
  }
  return ready.length > 0 ? ready : coolingDown;
}

function buildGenerationConfig(useFastTuning: boolean): GenerateContentConfig {
  const config: GenerateContentConfig = {
    systemInstruction: SYSTEM_INSTRUCTION,
    responseMimeType: "application/json",
    responseSchema: NUTRITION_RESPONSE_SCHEMA,
    temperature: 0.2,
    maxOutputTokens: 1024,
  };

  if (useFastTuning) {
    // Minimal thinking + medium vision resolution avoids multi-second thinking delays
    config.thinkingConfig = { thinkingLevel: ThinkingLevel.MINIMAL };
    config.mediaResolution = MediaResolution.MEDIA_RESOLUTION_MEDIUM;
  }

  return config;
}

export async function analyzeNutritionPhoto(imageDataUrl: string): Promise<AnalyzedNutritionResult> {
  const apiKey = process.env["GEMINI_API_KEY"];
  if (!apiKey) {
    const err = new Error(
      "GEMINI_API_KEY is not configured on the server. Please set it in your environment.",
    );
    console.error("Nutrition analysis error:", err);
    throw err;
  }

  let imageData: { mimeType: string; base64Data: string };
  try {
    imageData = extractImageData(imageDataUrl);
  } catch (parseError) {
    console.error("Nutrition analysis error:", parseError);
    throw parseError instanceof Error
      ? parseError
      : new Error("Invalid image format. Please upload a JPG, PNG, or WebP photo.");
  }

  const { mimeType, base64Data } = imageData;
  const cacheKey = createHash("sha256")
    .update(mimeType)
    .update(":")
    .update(base64Data)
    .digest("hex");

  const cached = getCachedAnalysis(cacheKey);
  if (cached) {
    return cached;
  }

  const existingFlight = inFlightAnalyses.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const analysisPromise = (async (): Promise<AnalyzedNutritionResult> => {
    const candidateModels = getOrderedCandidateModels();
    const ai = getGenAIClient(apiKey);
    const contents = [
      {
        role: "user",
        parts: [
          {
            text: "Estimate portions and nutrition for each visible food item.",
          },
          {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          },
        ],
      },
    ];

    let lastError: unknown = null;
    let content: string | undefined;

    for (const model of candidateModels) {
      let useFastTuning = !modelsWithoutFastConfig.has(model);

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents,
            config: buildGenerationConfig(useFastTuning),
          });

          content = response.text;
          if (content) {
            lastWorkingModel = model;
            break;
          }
        } catch (err: unknown) {
          lastError = err;
          const errStr = String(err).toLowerCase();

          // If a model doesn't support thinkingLevel/mediaResolution, retry immediately without them
          if (
            useFastTuning &&
            (errStr.includes("thinking") ||
              errStr.includes("media_resolution") ||
              errStr.includes("mediaresolution") ||
              errStr.includes("invalid_argument"))
          ) {
            modelsWithoutFastConfig.add(model);
            useFastTuning = false;
            continue;
          }

          if (errStr.includes("404") || errStr.includes("not_found")) {
            unavailableModels.add(model);
            console.warn(
              `[Platewise AI] Model "${model}" not found. Caching skip and falling back...`,
            );
            break;
          }

          if (
            errStr.includes("503") ||
            errStr.includes("unavailable") ||
            errStr.includes("429") ||
            errStr.includes("resource_exhausted") ||
            errStr.includes("quota") ||
            errStr.includes("rate-limit") ||
            errStr.includes("rate_limit") ||
            errStr.includes("high demand")
          ) {
            modelCooldownUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
            console.warn(
              `[Platewise AI] Model "${model}" unavailable or quota exceeded. Falling back to next candidate...`,
            );
            break;
          }

          // Non-recoverable error for this request
          throw err;
        }
      }

      if (content) {
        break;
      }
    }

    if (!content) {
      console.error("Nutrition analysis error:", lastError);
      if (lastError instanceof Error) {
        const msg = lastError.message;
        if (
          msg.includes("429") ||
          msg.includes("RESOURCE_EXHAUSTED") ||
          msg.toLowerCase().includes("quota")
        ) {
          throw new Error(
            "Gemini Free Tier daily quota exceeded across all available models. Please retry in a few hours or configure a paid Gemini API key.",
          );
        }
        throw new Error(`AI analysis failed: ${msg}`);
      }
      throw new Error("The image analysis returned no readable result.");
    }

    try {
      const rawParsed = JSON.parse(content);
      const analysis = nutritionResponseSchema.parse(rawParsed);
      const result: AnalyzedNutritionResult = { ...analysis, totals: sumNutrition(analysis.items) };
      setCachedAnalysis(cacheKey, result);
      return result;
    } catch (validationError: unknown) {
      console.error("Nutrition analysis error:", validationError);
      if (validationError instanceof Error) {
        throw new Error(`Nutrition schema validation failed: ${validationError.message}`);
      }
      throw new Error("Received malformed nutrition data from the analysis service.");
    }
  })();

  inFlightAnalyses.set(cacheKey, analysisPromise);
  try {
    return await analysisPromise;
  } finally {
    inFlightAnalyses.delete(cacheKey);
  }
}
