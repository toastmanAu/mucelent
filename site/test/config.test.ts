import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const KEY = "0x" + "22".repeat(32);
const siteDir = fileURLToPath(new URL("..", import.meta.url));

describe("loadConfig", () => {
  it("refuses to load without FAUCET_PRIVKEY", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/FAUCET_PRIVKEY/);
  });

  it("refuses a malformed key without echoing it", () => {
    const bad = "0xdeadbeefcafe";
    let message = "";
    try {
      loadConfig({ FAUCET_PRIVKEY: bad });
    } catch (e) {
      message = String(e);
    }
    expect(message).toMatch(/FAUCET_PRIVKEY/);
    expect(message).not.toContain("deadbeefcafe");
  });

  it("defaults to 127.0.0.1:8480 and normalises the key to 0x-prefixed hex", () => {
    const cfg = loadConfig({ FAUCET_PRIVKEY: KEY.slice(2) });
    expect(cfg.port).toBe(8480);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.faucetPrivkey).toBe(KEY);
    expect(cfg.rpcUrl).toBeUndefined();
  });

  it("honours PORT, HOST and CKB_RPC_URL", () => {
    const cfg = loadConfig({ FAUCET_PRIVKEY: KEY, PORT: "9001", HOST: "0.0.0.0", CKB_RPC_URL: "http://127.0.0.1:8114" });
    expect(cfg.port).toBe(9001);
    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.rpcUrl).toBe("http://127.0.0.1:8114");
  });

  it("FAUCET_DAILY_CAP defaults to 40 and must be a positive integer", () => {
    expect(loadConfig({ FAUCET_PRIVKEY: KEY }).faucetDailyCap).toBe(40);
    expect(loadConfig({ FAUCET_PRIVKEY: KEY, FAUCET_DAILY_CAP: "12" }).faucetDailyCap).toBe(12);
    for (const bad of ["0", "-1", "2.5", "x"]) {
      expect(() => loadConfig({ FAUCET_PRIVKEY: KEY, FAUCET_DAILY_CAP: bad })).toThrow(/FAUCET_DAILY_CAP/);
    }
  });

  it("rejects a bad PORT", () => {
    expect(() => loadConfig({ FAUCET_PRIVKEY: KEY, PORT: "nope" })).toThrow(/PORT/);
  });
});

describe("server startup", () => {
  it("exits non-zero with a clear message when FAUCET_PRIVKEY is missing", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: "0" };
    delete env.FAUCET_PRIVKEY;
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: siteDir,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAUCET_PRIVKEY is not set/);
  });
});
