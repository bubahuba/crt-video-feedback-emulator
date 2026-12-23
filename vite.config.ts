import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// file:// pages have a null origin. Chrome only allows classic (non-module)
// subresources from there, and it refuses CORS fetches such as module scripts,
// crossorigin stylesheets, and web manifests.
function fileProtocolBuild(): Plugin {
  return {
    name: 'file-protocol-build',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html
          .replace(/<link rel="manifest"[^>]*>/g, '')
          .replace(/<link rel="modulepreload"[^>]*>/g, '')
          .replace(/\s+crossorigin(?:="[^"]*")?/g, '')
          .replace(/<script type="module"/g, '<script defer')
      },
    },
    // Patch the file on disk before the service worker is generated so its
    // precache hash matches. `serviceWorker` exists on file://, but register() rejects.
    writeBundle(options) {
      const file = resolve(options.dir ?? 'dist', 'registerSW.js')
      const source = readFileSync(file, 'utf8')
      const patched = source.replace(
        "if('serviceWorker' in navigator)",
        "if('serviceWorker' in navigator&&location.protocol!=='file:')",
      )
      if (patched === source) {
        this.warn('registerSW.js did not include the expected service worker check')
      }
      writeFileSync(file, patched)
    },
  }
}

export default defineConfig({
  base: './',
  build: {
    modulePreload: false,
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        format: 'iife',
        name: 'CrtFeedback',
      },
    },
  },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      // Keep the worker scoped to the site root. `base: './'` is only for asset URLs.
      scope: '/',
      includeAssets: [
        'favicon.png',
        'favicon.svg',
        'apple-touch-icon.png',
        'icon-192.png',
        'icon-512.png',
        'og-image.jpg',
        'CRT_Video_Feedback.fs',
        'CRT_Video_Feedback_Metal.fs',
      ],
      manifest: {
        name: 'CRT video feedback emulator',
        short_name: 'CRT Feedback',
        description:
          'Analog CRT video feedback loop — zoom, tilt, pan, and view color modes.',
        theme_color: '#000000',
        background_color: '#000000',
        display: 'fullscreen',
        display_override: ['fullscreen', 'standalone'],
        orientation: 'any',
        scope: '/',
        start_url: '/',
        icons: [
          {
            src: 'favicon.png',
            sizes: '48x48',
            type: 'image/png',
          },
          {
            src: 'apple-touch-icon.png',
            sizes: '180x180',
            type: 'image/png',
          },
          {
            src: 'icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,jpg,svg,fs,webmanifest}'],
        navigateFallback: '/index.html',
      },
      devOptions: {
        enabled: true,
      },
    }),
    fileProtocolBuild(),
  ],
})
