import { createRoot } from 'react-dom/client'
import { App } from './App'
import { Tips } from './Tips'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './styles.css'

createRoot(document.getElementById('root')!).render(<><App /><Tips /></>)
