import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  optimizeDeps: {
    include: [
      "lucide-react",
      "sonner",
      "cmdk",
      "@tanstack/react-router",
      "@tanstack/react-query",
    ],
  },
  environments: {
    client: {
      build: {
        chunkSizeWarningLimit: 600,
        rolldownOptions: {
          output: {
            codeSplitting: {
              groups: [
                {
                  name: "vendor-react",
                  test: /[\\/]node_modules[\\/].*?(?:react|react-dom|scheduler)[\\/+@]/,
                  priority: 30,
                },
                {
                  name: "vendor-tanstack",
                  test: /[\\/]node_modules[\\/].*?@tanstack[\\/+]/,
                  priority: 25,
                },
                {
                  name: "vendor-ui",
                  test: /[\\/]node_modules[\\/].*?(?:@radix-ui|lucide-react|sonner|cmdk|class-variance-authority|clsx|tailwind-merge)[\\/+]/,
                  priority: 20,
                },
                {
                  name: "vendor-supabase",
                  test: /[\\/]node_modules[\\/].*?@supabase[\\/+]/,
                  priority: 15,
                },
                {
                  name: "vendor",
                  test: /[\\/]node_modules[\\/]/,
                  priority: 10,
                },
              ],
            },
          },
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    tailwindcss(),
    tanstackStart({
      server: { entry: "server" },
    }),
    viteReact(),
    nitro(),
  ],
});
