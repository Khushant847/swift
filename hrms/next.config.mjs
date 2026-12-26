import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {import('next').NextConfig} */
const apiOrigin = (process.env.HRMS_API_INTERNAL || 'http://127.0.0.1:4100').replace(/\/+$/, '');
const hrmsRoot = dirname(fileURLToPath(import.meta.url));

const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: hrmsRoot,
  // Option A: served under swiftinstruments.co.in/workforce on the same domain.
  // Next.js prefixes <Link>, router.push and rewrites automatically.
  basePath: '/workforce',
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      { source: '/api/:path*', destination: `${apiOrigin}/api/:path*` },
      { source: '/health/:path*', destination: `${apiOrigin}/health/:path*` },
    ];
  },
};

export default nextConfig;
