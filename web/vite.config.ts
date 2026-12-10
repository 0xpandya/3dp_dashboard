import { defineConfig } from "vite";

// BASE_PATH is set by the GitHub Pages workflow to "/<repo-name>/" for a project
// site. Locally it defaults to "./" so the build also works from any folder.
export default defineConfig({
  base: process.env.BASE_PATH || "./",
  build: {
    target: "es2020",
    sourcemap: false,
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
} as any);
