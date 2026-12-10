import { defineConfig } from "astro/config"
import react from "@astrojs/react"
import vercel from "@astrojs/vercel"

export default defineConfig({
  site: "https://ministry.mylatinmass.com",
  base: "/",
  publicDir: "./public/ministry",
  output: "server",
  // The middleware applies Astro's origin check with narrowly scoped exceptions for authenticated service requests.
  security: { checkOrigin: false },
  adapter: vercel({
    webAnalytics: { enabled: false },
  }),
  integrations: [react()],
  vite: {
    plugins: [{
      name: "ministry-dev-commonjs",
      apply: "serve",
      config: () => ({ ssr: { external: ["jsonwebtoken"] } }),
    }],
    ssr: {
      noExternal: [
        "jsonwebtoken",
        "jws",
        "jwa",
        "lodash.includes",
        "lodash.isboolean",
        "lodash.isinteger",
        "lodash.isnumber",
        "lodash.isplainobject",
        "lodash.isstring",
        "lodash.once",
        "ms",
        "semver",
        "safe-buffer",
        "ecdsa-sig-formatter",
        "buffer-equal-constant-time",
      ],
    },
  },
})
