import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    cors: false,
    fs: {
      deny: [
        "**/.git/**",
        "**/src-tauri/**",
        "**/.env*",
        "**/*.{crt,pem,key,conf,ini}",
        "**/rclone.conf*",
        "**/{client_secret,client-secret,google-desktop,credentials,oauth,token}*.json",
      ],
    },
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
