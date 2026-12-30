import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The SETU phone app's screens. Built into the Android project and shipped inside the APK.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: '../android/app/src/main/assets/www', emptyOutDir: true },
})
