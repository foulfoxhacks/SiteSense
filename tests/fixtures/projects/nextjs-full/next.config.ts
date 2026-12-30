import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async redirects() {
    return [
      { source: "/old-docs", destination: "/docs", permanent: true },
    ];
  },
};

export default nextConfig;
