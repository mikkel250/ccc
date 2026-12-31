/** @type {import('next').NextConfig} */
const nextConfig = {
  pageExtensions: ["ts", "tsx"],
  reactStrictMode: true,
  // instrumentation.ts dynamically imports OTEL/grpc — keep off the bundler graph
  serverExternalPackages: [
    "@opentelemetry/sdk-node",
    "@langfuse/otel",
    "@grpc/grpc-js",
  ],
  // Next 16 stops an agent-run `next build` or `next dev` with exit 1 when an
  // advisory covers the installed version. Advisories are gated by the Trivy
  // scan and Dependabot instead, so an unattended build stays deterministic.
  experimental: { agentUpgrade: false },
};

export default nextConfig;
