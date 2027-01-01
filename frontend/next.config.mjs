import { fileURLToPath } from 'node:url';

const standalone = process.env.NEXT_OUTPUT === 'standalone';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Deployment images run the self-contained server; dependencies are traced from the workspace root.
  ...(standalone && {
    output: 'standalone',
    experimental: { outputFileTracingRoot: fileURLToPath(new URL('..', import.meta.url)) },
  }),
};

export default nextConfig;
