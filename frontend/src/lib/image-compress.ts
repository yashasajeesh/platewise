/**
 * Client-side image resizing and JPEG compression before sending to AI vision APIs.
 * Shrinks multi-megabyte camera photos (e.g. 4000x3000) to <=1024px (~80-150KB)
 * so uploads and Gemini vision token ingestion complete dramatically faster.
 */

const DEFAULT_MAX_DIMENSION = 768;
const DEFAULT_JPEG_QUALITY = 0.72;
const SKIP_COMPRESSION_BYTES = 45 * 1024;
const GEMINI_SAFE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("Failed to read image"));
    reader.readAsDataURL(blob);
  });
}

async function decodeImageDimensions(blob: Blob): Promise<{
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    return {
      width: bitmap.width,
      height: bitmap.height,
      draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
      cleanup: () => bitmap.close(),
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image"));
      el.src = objectUrl;
    });

    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function blobToOptimizedDataUrl(
  blob: Blob,
  options?: { maxDimension?: number; quality?: number },
): Promise<string> {
  const maxDimension = options?.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const quality = options?.quality ?? DEFAULT_JPEG_QUALITY;

  const normalizedType = (blob.type || "").toLowerCase();
  const isSafeMime = GEMINI_SAFE_MIMES.has(normalizedType);

  if (typeof document === "undefined" || (isSafeMime && blob.size <= SKIP_COMPRESSION_BYTES)) {
    return readBlobAsDataUrl(blob);
  }

  let decoded: Awaited<ReturnType<typeof decodeImageDimensions>> | null = null;
  try {
    decoded = await decodeImageDimensions(blob);
    const { width, height } = decoded;
    if (!width || !height) {
      return readBlobAsDataUrl(blob);
    }

    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return readBlobAsDataUrl(blob);
    }

    decoded.draw(ctx, targetWidth, targetHeight);
    const compressedDataUrl = canvas.toDataURL("image/jpeg", quality);
    if (!compressedDataUrl.startsWith("data:image/jpeg")) {
      return readBlobAsDataUrl(blob);
    }

    // If original was already smaller and within maxDimension, keep the smaller payload
    if (scale === 1) {
      const approxOriginalBase64Len = Math.ceil((blob.size * 4) / 3) + 32;
      if (approxOriginalBase64Len <= compressedDataUrl.length) {
        return readBlobAsDataUrl(blob);
      }
    }

    return compressedDataUrl;
  } catch {
    return readBlobAsDataUrl(blob);
  } finally {
    decoded?.cleanup();
  }
}
