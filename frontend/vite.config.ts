import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** Proxy HTTP and Socket.IO requests to the local API during frontend development. */
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://localhost:5001', '/socket.io': { target: 'http://localhost:5001', ws: true } } }
});
