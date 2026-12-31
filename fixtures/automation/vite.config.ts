import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { usablVitePluginFromConfig } from 'usabl/vite'

// https://vite.dev/config/
export default defineConfig({
  server: { port: 5880, strictPort: true },
  plugins: [usablVitePluginFromConfig({ cwd: import.meta.dirname }), react()],
})
