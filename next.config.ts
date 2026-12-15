import type { NextConfig } from 'next'

const security = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
]

const config: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ['mongoose', 'nodemailer', 'exceljs'],
  experimental: { serverActions: { allowedOrigins: ['marq.klef.me'], bodySizeLimit: '6mb' } },
  headers: async () => [{ source: '/:path*', headers: security }],
}

export default config
