// src/lib/mediaPrep.ts
export interface PreparedImage {
  blob: Blob;
  width: number;
  height: number;
  mimeType: "image/jpeg";
}

const HEIC_MIME_TYPES = new Set([
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
]);

export function isLikelyHeicFile(file: Blob): boolean {
  const mime = file.type.trim().toLowerCase();
  if (HEIC_MIME_TYPES.has(mime)) return true;
  if (file instanceof File && /\.(heic|heif)$/i.test(file.name)) return true;
  return false;
}

async function convertHeicBlobToJpeg(
  file: Blob,
  quality = 0.88
): Promise<Blob> {
  const { heicTo } = await import("heic-to/csp");
  return heicTo({ blob: file, type: "image/jpeg", quality });
}

async function decodeImageBitmapWithHeicFallback(
  file: Blob
): Promise<ImageBitmap> {
  const likelyHeic = isLikelyHeicFile(file);

  try {
    // createImageBitmap applies EXIF orientation in modern Chrome/Safari/Firefox
    const bitmap = await createImageBitmap(file);
    if (likelyHeic && (bitmap.width <= 0 || bitmap.height <= 0)) {
      bitmap.close();
      const converted = await convertHeicBlobToJpeg(file, 0.88);
      return createImageBitmap(converted);
    }
    return bitmap;
  } catch (nativeErr) {
    let shouldDecodeHeic = likelyHeic;
    if (!shouldDecodeHeic) {
      const { isHeic } = await import("heic-to/csp");
      const asFile =
        file instanceof File ? file : new File([file], "upload", { type: file.type });
      shouldDecodeHeic = await isHeic(asFile);
    }

    if (!shouldDecodeHeic) {
      throw new Error("Unsupported or unreadable image format", {
        cause: nativeErr,
      });
    }

    const converted = await convertHeicBlobToJpeg(file, 0.88);
    return createImageBitmap(converted);
  }
}

export async function compressImageForGemini(
  file: Blob,
  maxEdge = 1280,
  quality = 0.82
): Promise<PreparedImage> {
  const bitmap = await decodeImageBitmapWithHeicFallback(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");

    // JPEG has no transparency: without this, clear areas turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("JPEG encoding failed"))),
        "image/jpeg",
        quality
      );
    });

    return { blob, width, height, mimeType: "image/jpeg" };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    bitmap.close();
  }
}

export async function rotateImageBlob(
  blob: Blob,
  clockwiseDegrees: 90 | 180 | 270,
  quality = 0.85
): Promise<PreparedImage> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  try {
    const swapDimensions = clockwiseDegrees === 90 || clockwiseDegrees === 270;
    const width = swapDimensions ? bitmap.height : bitmap.width;
    const height = swapDimensions ? bitmap.width : bitmap.height;

    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");

    ctx.translate(width / 2, height / 2);
    ctx.rotate((clockwiseDegrees * Math.PI) / 180);
    ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);

    const rotatedBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("JPEG encoding failed"))),
        "image/jpeg",
        quality
      );
    });

    return { blob: rotatedBlob, width, height, mimeType: "image/jpeg" };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    bitmap.close();
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsDataURL(blob);
  });
}
