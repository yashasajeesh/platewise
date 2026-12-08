import type { NutritionResponse } from "./nutrition-schema";

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/+$/, "");

let lastWarmupAt = 0;
const WARMUP_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Fires a lightweight health check in the background so cold-starting
 * hosts (e.g. Render free tier) wake up before the user runs an image scan.
 */
export function warmupBackendApi(): void {
  if (typeof window === "undefined" || !API_BASE_URL) return;
  const now = Date.now();
  if (now - lastWarmupAt < WARMUP_COOLDOWN_MS) return;
  lastWarmupAt = now;

  fetch(`${API_BASE_URL}/api/health`, {
    method: "GET",
    mode: "cors",
    keepalive: true,
  }).catch(() => {
    // Best-effort warmup; ignore errors silently
  });
}

export interface AnalyzeResponse {
  ok: boolean;
  data?: NutritionResponse & {
    totals: {
      calories: number;
      proteinGrams: number;
      carbsGrams: number;
      fatGrams: number;
      fiberGrams: number;
      sugarGrams: number;
      sodiumMilligrams: number;
    };
  };
  error?: string;
}

export async function analyzeNutritionApi(
  imageDataUrl: string,
  baseUrlOverride?: string,
): Promise<
  NutritionResponse & {
    totals: {
      calories: number;
      proteinGrams: number;
      carbsGrams: number;
      fatGrams: number;
      fiberGrams: number;
      sugarGrams: number;
      sodiumMilligrams: number;
    };
  }
> {
  const baseUrl = (baseUrlOverride ?? API_BASE_URL).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/api/nutrition/analyze`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ imageDataUrl }),
  });

  const json: AnalyzeResponse = await res.json();

  if (!res.ok || !json.ok || !json.data) {
    throw new Error(
      json.error || `Server responded with error status ${res.status}: Failed to analyze meal photo.`
    );
  }

  return json.data;
}
