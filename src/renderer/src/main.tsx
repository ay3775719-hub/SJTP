import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles/global.css'

const PinWindow = lazy(() => import('./features/pin/PinWindow'))
const pinAssetId = new URLSearchParams(window.location.search).get('pinAssetId')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {pinAssetId ? <Suspense fallback={null}><PinWindow assetId={pinAssetId} /></Suspense> : <App />}
  </StrictMode>
)
