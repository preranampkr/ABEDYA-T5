import { createRoot } from 'react-dom/client'
import App from './App'
import { phone } from './phone'
import '../../src/features/companion/companion.css'
import '../../src/features/setu/setu.css'
import './mobile.css'

void phone.boot()
createRoot(document.getElementById('root')!).render(<App />)
