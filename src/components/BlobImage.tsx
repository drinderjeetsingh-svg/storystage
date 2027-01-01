// src/components/BlobImage.tsx
import { useEffect, useRef } from "react";

interface BlobImageProps {
  blob: Blob | null | undefined;
  alt: string;
  className?: string;
  fallback?: React.ReactNode;
}

export function BlobImage({ blob, alt, className, fallback = null }: BlobImageProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const img = imgRef.current;
    if (!img || !blob) return;

    const url = URL.createObjectURL(blob);
    img.src = url;

    return () => {
      img.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [blob]);

  if (!blob) return <>{fallback}</>;
  return <img ref={imgRef} alt={alt} className={className} />;
}
