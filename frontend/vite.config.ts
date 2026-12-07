import path from 'path'
import fs from 'fs'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { VitePWA } from 'vite-plugin-pwa'
import { defineConfig } from 'vite'

// HTTPS lokal opsional lewat env var lokal (VITE_DEV_TLS_KEY / VITE_DEV_TLS_CERT).
// Menggunakan @vitejs/plugin-basic-ssl otomatis menghasilkan sertifikat aman.
const keyPath = process.env.VITE_DEV_TLS_KEY || ''
const certPath = process.env.VITE_DEV_TLS_CERT || ''
const hasLocalCert = Boolean(keyPath && certPath && fs.existsSync(keyPath) && fs.existsSync(certPath))

const useDevHttps = process.env.VITE_DEV_HTTPS !== 'false'

// https://vite.dev/config/
export default defineConfig(({ isPreview }) => ({
  base: '/sukaketemu/',
  plugins: [
    react(),
    tailwindcss(),
    ...(!isPreview && !hasLocalCert && useDevHttps ? [basicSsl()] : []),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'sukaketemu.svg', 'pwa-192x192.png', 'pwa-512x512.png'],
      manifest: {
        name: 'SukaKetemu: Barang Hilang UIN Suka',
        short_name: 'SukaKetemu',
        description: 'Sistem pelaporan & penemuan barang hilang civitas kampus UIN Sunan Kalijaga',
        theme_color: '#155E38',
        background_color: '#F8FAFC',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/sukaketemu/',
        start_url: '/sukaketemu/dashboard',
        icons: [
          {
            src: '/sukaketemu/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/sukaketemu/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/sukaketemu/maskable-icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        navigateFallbackDenylist: [
          /^\/sukaketemu\/sso-callback/,
          /^\/sukaketemu\/api(?:[/?]|$)/,
        ],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname === '/sukaketemu/api/reports',
            method: 'POST',
            handler: 'NetworkOnly',
            options: {
              backgroundSync: {
                name: 'sukaketemu-reports-queue',
                options: {
                  maxRetentionTime: 24 * 60,
                },
              },
            },
          },
          {
            urlPattern: ({ url, request }) => {
              if (request.method !== 'GET') return false
              if (request.headers.has('authorization')) return false
              if (!url.pathname.startsWith('/sukaketemu/api')) return false
              const sensitivePrefixes = [
                '/sukaketemu/api/auth',
                '/sukaketemu/api/claims',
                '/sukaketemu/api/users',
                '/sukaketemu/api/reports/mine',
                '/sukaketemu/api/my-reports',
                '/sukaketemu/api/otp',
                '/sukaketemu/api/admin',
                '/sukaketemu/api/analytics',
              ]
              return !sensitivePrefixes.some((prefix) => url.pathname.startsWith(prefix))
            },
            handler: 'NetworkFirst',
            options: {
              cacheName: 'sukaketemu-api-cache',
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 60 * 60 * 24,
              },
              networkTimeoutSeconds: 5,
            },
          },
          {
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'sukaketemu-images-cache',
              expiration: {
                maxEntries: 60,
                maxAgeSeconds: 30 * 24 * 60 * 60,
              },
            },
          },
        ],
      },
    }),
  ],
  server: {
    host: process.env.VITE_DEV_HOST || 'localhost',
    ...(hasLocalCert
      ? { https: { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) } }
      : {}),
    proxy: {
      '/sukaketemu/api': {
        target: process.env.VITE_BACKEND_URL || 'http://localhost:3001',
        changeOrigin: true,
      },
      '/sukaketemu/sso-callback': {
        target: process.env.VITE_BACKEND_URL || 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/dexie')) return 'dexie'
          if (id.includes('node_modules/qrcode.react')) return 'qr'
          if (id.includes('node_modules/leaflet')) return 'leaflet'
        },
      },
    },
  },
}))

