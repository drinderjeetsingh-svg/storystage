import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { resetInterruptedPages } from './lib/db'

// Once per load, before any import can start.
void resetInterruptedPages().catch((err) => {
  console.warn('[StoryStage] Could not reset interrupted pages:', err)
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
