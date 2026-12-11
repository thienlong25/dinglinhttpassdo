import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Chạy demo với Firestore giả: VITE_USE_MOCK_FIREBASE=true (đặt trong .env.local)
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, here, "");
  const useMock = env.VITE_USE_MOCK_FIREBASE === "true";
  const mock = path.resolve(here, "src/mock/mockFirestore.js");
  return {
    plugins: [react()],
    resolve: {
      alias: useMock
        ? [
            { find: /^firebase\/firestore$/, replacement: mock },
            { find: /^firebase\/app$/, replacement: mock },
          ]
        : [],
    },
  };
});
