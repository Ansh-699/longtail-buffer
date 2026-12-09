// The Workers build (vinext), as Equinox builds its app. vinext and the
// Cloudflare plugin are NOT installed in this repository yet (disk): add
// "vinext", "@vinext/cloudflare", "@cloudflare/vite-plugin",
// "@vitejs/plugin-react", "@vitejs/plugin-rsc" and "vite" at Equinox's
// versions before `vinext build`. `next dev` and `next build` work without
// them.
import { defaultServerConditions, defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

// Solana dependencies export only "browser"/"node" builds; their browser
// builds use the fetch and WebSocket that workerd provides.
const workerConditions = { resolve: { conditions: [...defaultServerConditions, "workerd", "worker", "browser"] } };

export default defineConfig({
  plugins: [vinext(), cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } })],
  environments: { rsc: workerConditions, ssr: workerConditions },
});
