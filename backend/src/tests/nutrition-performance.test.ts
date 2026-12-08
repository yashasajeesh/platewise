import { beforeEach, describe, expect, it, vi } from "vitest";

const generateContentMock = vi.fn();

vi.mock("@google/genai", async () => {
  const actual = await vi.importActual<typeof import("@google/genai")>("@google/genai");
  return {
    ...actual,
    GoogleGenAI: vi.fn().mockImplementation(function GoogleGenAIMock() {
      return {
        models: {
          generateContent: generateContentMock,
        },
      };
    }),
  };
});

const VALID_JSON = JSON.stringify({
  isFood: true,
  mealName: "Dal Rice",
  summary: "Simple dal and steamed rice.",
  items: [
    {
      name: "Dal",
      serving: "1 bowl",
      calories: 165,
      proteinGrams: 9,
      carbsGrams: 22,
      fatGrams: 4,
      fiberGrams: 6,
      sugarGrams: 2,
      sodiumMilligrams: 320,
      confidence: 0.9,
    },
  ],
});

describe("analyzeNutritionPhoto speed optimizations", () => {
  beforeEach(() => {
    vi.resetModules();
    generateContentMock.mockReset();
    process.env["GEMINI_API_KEY"] = "test-api-key";
  });

  it("caches identical image analysis results and deduplicates concurrent requests", async () => {
    generateContentMock.mockResolvedValue({ text: VALID_JSON });
    const { analyzeNutritionPhoto } = await import("../services/nutrition.server.js");

    const sampleUrl = "data:image/jpeg;base64,Y2FjaGVkLWltYWdl";
    const [first, second] = await Promise.all([
      analyzeNutritionPhoto(sampleUrl),
      analyzeNutritionPhoto(sampleUrl),
    ]);

    expect(first.mealName).toBe("Dal Rice");
    expect(second.totals.calories).toBe(165);
    expect(generateContentMock).toHaveBeenCalledTimes(1);

    const third = await analyzeNutritionPhoto(sampleUrl);
    expect(third.mealName).toBe("Dal Rice");
    expect(generateContentMock).toHaveBeenCalledTimes(1);
  });

  it("falls back when thinkingConfig is rejected and caches the fast-config skip", async () => {
    generateContentMock
      .mockRejectedValueOnce(new Error("400 INVALID_ARGUMENT: thinkingLevel not supported"))
      .mockResolvedValueOnce({ text: VALID_JSON })
      .mockResolvedValueOnce({ text: VALID_JSON });

    const { analyzeNutritionPhoto } = await import("../services/nutrition.server.js");

    await analyzeNutritionPhoto("data:image/jpeg;base64,Zmlyc3Q=");
    expect(generateContentMock).toHaveBeenCalledTimes(2);
    expect(generateContentMock.mock.calls[0]?.[0]?.config?.thinkingConfig).toBeDefined();
    expect(generateContentMock.mock.calls[1]?.[0]?.config?.thinkingConfig).toBeUndefined();

    // Next distinct image should immediately omit thinkingConfig for that model
    await analyzeNutritionPhoto("data:image/jpeg;base64,c2Vjb25k");
    expect(generateContentMock).toHaveBeenCalledTimes(3);
    expect(generateContentMock.mock.calls[2]?.[0]?.config?.thinkingConfig).toBeUndefined();
  });

  it("remembers 404 unavailable models and promotes the working model", async () => {
    generateContentMock
      .mockRejectedValueOnce(new Error("404 NOT_FOUND: model not found"))
      .mockResolvedValueOnce({ text: VALID_JSON })
      .mockResolvedValueOnce({ text: VALID_JSON });

    const { analyzeNutritionPhoto } = await import("../services/nutrition.server.js");

    await analyzeNutritionPhoto("data:image/jpeg;base64,bW9kZWwtMQ==");
    expect(generateContentMock).toHaveBeenCalledTimes(2);
    const workingModel = generateContentMock.mock.calls[1]?.[0]?.model;

    await analyzeNutritionPhoto("data:image/jpeg;base64,bW9kZWwtMg==");
    expect(generateContentMock).toHaveBeenCalledTimes(3);
    expect(generateContentMock.mock.calls[2]?.[0]?.model).toBe(workingModel);
  });
});
