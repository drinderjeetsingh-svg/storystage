// src/App.tsx
import { useEffect, useState } from "react";
import { compressImageForGemini } from "./lib/mediaPrep";
import { runStageAAnalyzePage } from "./lib/geminiStages";
import type { PageAnalysisResult } from "./lib/schemas";

export default function App() {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<PageAnalysisResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setLoading(true);
    setError(null);
    setAnalysis(null);

    try {
      const prepared = await compressImageForGemini(file);
      const url = URL.createObjectURL(prepared.blob);
      setPreviewUrl(url);

      const result = await runStageAAnalyzePage(prepared.blob);
      setAnalysis(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Analysis failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="mx-auto max-w-3xl p-6 font-sans">
      <h1 className="text-2xl font-bold">StoryStage — Day 1 Stage A Smoke Test</h1>
      <p className="mt-1 text-sm text-slate-600">
        Upload one public-domain illustration to verify Firebase AI Logic + bounding boxes.
      </p>

      <input
        type="file"
        accept="image/*"
        onChange={handleFileChange}
        className="mt-4 block text-sm"
      />

      {loading && <p className="mt-4 text-sm font-medium text-indigo-600">Analyzing with Gemini...</p>}
      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}

      {previewUrl && (
        <div className="relative mt-6 inline-block overflow-hidden rounded-lg border border-slate-200">
          {/* Lock container to exact image aspect ratio (no object-cover) */}
          <img src={previewUrl} alt="Book page" className="block max-h-[70vh] w-auto" />

          {analysis?.hotspots.map((h) => {
            const [ymin, xmin, ymax, xmax] = h.box2d;
            return (
              <button
                key={h.id}
                type="button"
                onClick={() => alert(`${h.label} (${h.sfxTag}) — ${h.spokenReaction}`)}
                style={{
                  top: `${ymin / 10}%`,
                  left: `${xmin / 10}%`,
                  height: `${(ymax - ymin) / 10}%`,
                  width: `${(xmax - xmin) / 10}%`,
                }}
                className="absolute rounded-md border-2 border-amber-400 bg-amber-300/20 text-left transition hover:bg-amber-300/35"
              >
                <span className="inline-block rounded bg-amber-500 px-1.5 py-0.5 text-[11px] font-semibold text-white">
                  {h.label} · {h.sfxTag}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {analysis && (
        <pre className="mt-6 max-h-80 overflow-auto rounded-lg bg-slate-950 p-4 text-xs text-slate-100">
          {JSON.stringify(analysis, null, 2)}
        </pre>
      )}
    </main>
  );
}
