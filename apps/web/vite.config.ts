import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Сборка интерфейса: статика в dist, её отдаёт сервер (apps/server, SYSTEM_WEB_DIR).
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
});
