# StoryStage

Turn photos or a PDF of a picture book into a living storybook: pages that read
themselves aloud, pictures that react to taps, and a story guide a child can ask
questions.

## Features

- **Import** up to 12 page photos (JPG, PNG, WebP, HEIC) or one PDF. Gemini
  reads each page, straightens rotated photos and puts the pages in order.
- **Review** the result: reorder pages, rename the book, re-analyze any page.
- **Read aloud** with an expressive Gemini voice, or "Soft Local", which runs the
  Kokoro voice model in the browser (about 90 MB, downloaded on first use). The
  browser's own voice is the fallback.
- **Tap the pictures** to hear sounds and see animations.
- **Voice Quest:** ask about the story by voice or by tapping a suggested
  question.
- **Demo book:** *The Tale of Peter Rabbit* is included, so you can try the
  player without importing anything.

## How it works

React, TypeScript, Vite and Tailwind CSS. Gemini is called from the browser
through Firebase AI Logic, protected by App Check with reCAPTCHA Enterprise.
There is no app server: it runs as static files on Firebase Hosting and is built
to stay on the free Spark plan.

### Where data goes

- Books, page images and cached narration are stored in the browser (IndexedDB).
  Clearing site data deletes them.
- To analyze, narrate and answer questions, page images, page text and Voice
  Quest recordings or questions are sent to Google's Gemini API. How Google may
  use them depends on your region and billing tier; see the
  [Gemini API terms](https://ai.google.dev/gemini-api/terms).

## Setup

You need Node.js 22.12 or newer and a Firebase project with:

1. A web app registered.
2. Firebase AI Logic enabled with the Gemini Developer API.
3. App Check set up for the web app with a score-based reCAPTCHA Enterprise key
   that allows your domain.

```bash
npm install
cp .env.example .env.local   # then fill in your Firebase web config
npm run dev
```

In development, the browser console prints an App Check debug token. Add it in
Firebase Console under App Check, Apps, Manage debug tokens.

Gemini requests are limited by your project's quota. Check the limits in Google
AI Studio before importing several books in a day.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Type-check and build into `dist/` |
| `npm run preview` | Serve the built app locally |
| `npm run lint` | Run oxlint |

Use `npm run dev` or `npm run build` rather than calling `vite` directly: both
first copy the PDF image decoders into `public/pdfjs/`.

## Deploy

```bash
npm run build
npx firebase-tools deploy --only hosting
```

`.firebaserc` names the target project; change it to deploy to your own.

## Credits

- *The Tale of Peter Rabbit* by Beatrix Potter (1902), from Project Gutenberg
  eBook #14838. Details in [CREDITS.md](public/demo-book/CREDITS.md).
- [Kokoro-82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) voice
  model, run with [kokoro-js](https://www.npmjs.com/package/kokoro-js).
- [PDF.js](https://mozilla.github.io/pdf.js/),
  [heic-to](https://www.npmjs.com/package/heic-to) and
  [Lucide](https://lucide.dev) icons.
