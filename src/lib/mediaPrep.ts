// src/lib/mediaPrep.ts
export interface PreparedImage {
  blob: Blob;
  width: number;
  height: number;
  mimeType: "image/jpeg";
}

export async function compressImageForGemini(
  file: Blob,
  maxEdge = 1280,
  quality = 0.82
): Promise<PreparedImage> {
  // createImageBitmap applies EXIF orientation in modern Chrome/Safari/Firefox
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");

    ctx.drawImage(bitmap, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("JPEG encoding failed"))),
        "image/jpeg",
        quality
      );
    });

    canvas.width = 0;
    canvas.height = 0;

    return { blob, width, height, mimeType: "image/jpeg" };
  } finally {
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
