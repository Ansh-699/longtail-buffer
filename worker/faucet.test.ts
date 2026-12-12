import { afterEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/faucet/route.ts";
import { inputs } from "@/clients/buffer/fixtures/buffer.json";

const request = () =>
  new Request("http://localhost/api/faucet", {
    method: "POST",
    body: JSON.stringify({ owner: inputs.owner }),
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("requires explicit opt-in and checks the RPC genesis hash before loading a signer", async () => {
  const fetch = vi.fn(async (_url, options) => {
    const { id, method } = JSON.parse(options.body);
    expect(method).toBe("getGenesisHash");
    return Response.json({ id, jsonrpc: "2.0", result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2QGc" });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("FAUCET_KEYPAIR_JSON", "invalid");
  vi.stubEnv("NEXT_PUBLIC_BUFFER_MINT", inputs.mint);
  vi.stubEnv("L1_RPC_URL", "http://127.0.0.1:3926/base");
  vi.stubEnv("NEXT_PUBLIC_CLUSTER", "devnet");
  vi.stubEnv("NEXT_PUBLIC_ENABLE_FAUCET", "0");
  expect((await POST(request())).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  vi.stubEnv("NEXT_PUBLIC_ENABLE_FAUCET", "1");
  expect((await POST(request())).status).toBe(403);
  expect(fetch).toHaveBeenCalledOnce();
});
