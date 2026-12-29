# Operating Mucelent (driveThree, CKB testnet)

Everything runs as **systemd user units** on driveThree (RX 7900 XTX), testnet only.

## One-time host setup

```bash
loginctl enable-linger phill          # user units run at boot without a login (already Linger=yes)
loginctl show-user phill -p Linger    # -> Linger=yes
ln -sf /home/phill/mucelent/ops/systemd/mucelent-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now mucelent-fnn-a mucelent-fnn-b mucelent-broker \
  mucelent-provider-a mucelent-provider-b mucelent-site mucelent-cloudflared
(cd /home/phill/mucelent/web && npm run build)   # the site serves web/dist; rebuild after web changes
scripts/setup-flux.sh   # cover art: FLUX.2 klein 4B venv in /data/mucelent/venvs/flux + pinned weights (safe to re-run)
```

Run cover jobs as this user: MIOpen keeps its kernel search results in `~/.cache/miopen`, and the
very first image on a cold cache took 193 s while MIOpen searched. Later images reuse the cache.

The unit files live in `ops/systemd/` and are symlinked into `~/.config/systemd/user/`, so an edit
in the repo only needs `systemctl --user daemon-reload` plus a restart of that unit.

## Units and ports

| unit | what | listens | reachable from outside? |
|---|---|---|---|
| `mucelent-fnn-a` | provider-a Fiber node (`ops/fnn/exec.sh provider-a`) | P2P tcp+ws `0.0.0.0:8240`, RPC `127.0.0.1:8250` | P2P only; ws via tunnel `mucelent-a-ws` |
| `mucelent-fnn-b` | provider-b Fiber node | P2P `0.0.0.0:8241`, RPC `127.0.0.1:8251` | P2P only; ws via tunnel `mucelent-b-ws` |
| `mucelent-broker` | single-GPU broker, real backends (Ollama `qwen4:35b-a3b-q4_K_M`, YuE2, ACE Music v1 Flash as kind `song-ace`, Stable Audio 3, FLUX.2 klein 4B for covers) | `127.0.0.1:8300` | no |
| `mucelent-provider-a` | "Night Owl Studio", 20 CKB, `[song]`, covers 2 CKB (`ops/providers/a.yaml`) | `127.0.0.1:8500` | yes, tunnel `mucelent-a` |
| `mucelent-provider-b` | "Loop Garage", 12 CKB, `[instrumental, song]`, songs on ACE Music (`song_engine: ace`), song costs 4, covers 2 CKB (`ops/providers/b.yaml`) | `127.0.0.1:8501` | yes, tunnel `mucelent-b` |

Song engine in the provider YAML: `song_engine: yue2` (default; broker kind `song`) or `ace`
(broker kind `song-ace`, ACE Music v1 Flash from `/data/ace-music`; override with
`MUCELENT_ACE_VENV` and `MUCELENT_ACE_MODELS` on the broker). `/info` reports it as `song_engine`.
ACE needs 19 GiB of free GPU memory to load (an idle ComfyUI can hold more than that: unload its
models with `curl -X POST -d '{"unload_models":true,"free_memory":true}' 127.0.0.1:8188/free`).
The broker unloads ACE after 600 s with no job (the live unit sets 600 s for every model, 1 s for lyrics); set `MUCELENT_IDLE_UNLOAD_S="song-ace=600,song=300"`
on the broker to change it per kind (0 keeps a kind loaded).

Cover art settings in the provider YAML: `cover_price_shannons` (200000000 = 2 CKB on both live
providers; 0 or absent switches cover art off, and `/info` reports the value) and
`covers_per_ip_per_hour` (default 6, not set in either file).
| `mucelent-site` | web app + `/api/providers` + `/api/topup` faucet | `127.0.0.1:8480` | yes, tunnel `mucelent` |
| `mucelent-cloudflared` | tunnel `25e3e197…`, config `ops/cloudflared/mucelent.yml` | outbound only | serves `mucelent`, `mucelent-a`, `mucelent-b`, `mucelent-a-ws`, `mucelent-b-ws` |

Ordering: provider-X `Wants`/`After` fnn-X and the broker. All units: `Restart=always`, `RestartSec=5`.

Not ours, never touch: the fnn on 8230/8231, `~/.cloudflared/config.yml` and the other cloudflared
tunnels (`pool`, `eaglesong-webminer`).

Secrets and state (never in the repo):
- faucet key: `~/.local/share/mucelent/faucet.env` (0600, `FAUCET_PRIVKEY=…`), loaded only by
  `mucelent-site` through `EnvironmentFile=`. Never cat it.
- fnn wallet password: `~/.local/share/mucelent/fnn/<name>/password` (read by `ops/fnn/exec.sh`).
- fnn data (keys, channels, store): `~/.local/share/mucelent/fnn/<name>`.
- provider state: `~/.local/share/mucelent/provider-{a,b}/` (SQLite + audio + cover images; the
  plain full-size cover files are never served).
- broker work dir: `~/.local/share/mucelent/broker/`.
- faucet limits DB: `~/.local/share/mucelent/site/limits.sqlite`.

## Start, stop, inspect

```bash
U="mucelent-fnn-a mucelent-fnn-b mucelent-broker mucelent-provider-a mucelent-provider-b mucelent-site mucelent-cloudflared"
systemctl --user status $U --no-pager          # overview
systemctl --user is-active $U; systemctl --user is-enabled $U
systemctl --user restart mucelent-provider-a   # one unit
systemctl --user stop $U; systemctl --user start $U
journalctl --user -u mucelent-broker -f        # broker / provider / site logs go to the journal
tail -f ~/.local/share/mucelent/fnn/provider-a/log/fnn.log   # fnn logs (appended, as before)
tail -f ~/.local/share/mucelent/cloudflared.log               # tunnel log

curl -s http://127.0.0.1:8480/api/providers    # both providers, "online": true
curl -s http://127.0.0.1:8500/info             # provider-a
curl -s -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"list_channels","params":[{}]}' http://127.0.0.1:8250
```

Never stop processes with `pkill -f` (it matches the caller's own command line); stop the unit.

## Live run driver

`scripts/live/drive.mjs` drives the real web app in headless Chromium with a persistent profile
(`~/.local/share/mucelent/live-browser`: one browser Fiber node and its wallet):

```bash
node scripts/live/drive.mjs full    # idea -> draft -> provider -> top-up -> channel -> pay -> unlock -> New version
node scripts/live/drive.mjs drill   # pay, stop the broker mid-render, expect the refund copy, restart, new request
node scripts/live/drive.mjs cover   # song purchase, then Create cover art -> four previews -> unlock cover 1 (2 CKB)
                                    #   -> reload -> cover 1 unlocks again with no payment -> unlock cover 3
node scripts/live/drive.mjs cover-resume   # only the after-reload part: open the song from "Your songs",
                                           #   wait for cover 1 to unlock again, then unlock cover 3
```

Screenshots and the browser console go to `/data/mucelent/samples/live/` (not committed). `OUT`,
`PROFILE`, `SITE_URL` and `PROVIDER` override the defaults.

## Live run (2026-12-10/11, local site, CKB testnet)

Versions: `fnn Fiber v0.11.0-rc2 (b6f722f 2026-12-02)`; `@nervosnetwork/fiber-js` 0.11.0-rc2 (the browser
node logs the same git version `b6f722f`). Browser: Playwright headless Chromium, fresh profile
`~/.local/share/mucelent/live-browser` (empty wallet), site at `http://127.0.0.1:8480`, provider API at
localhost, browser node -> provider-a over the public `wss://mucelent-a-ws.wyltekindustries.com` (the
provider advertises only that address; while the drill ran, provider-a's `list_peers` showed the browser
peer on a `/ws` address with a public source IP, i.e. through the Cloudflare tunnel).

| what | value |
|---|---|
| browser node pubkey | `037f501f105fab430e315e286ef09c7ac9165df9dad1d683d24c50f8ece282ac92` |
| top-up tx (1,000 CKB, real faucet via `/api/topup`) | `0x534a81e45b1eec2af448d742be4c4827d04c32f17dfe4fd9b4edf1554f749dee` (committed, block 23,343,235) |
| channel id (500 CKB, browser -> provider-a) | `0xda4259780abea676359a905e09542f1b6562b44bdd345d149bfcafec6b44e7ab` |
| funding tx | `0x0af52d93f17e536c006e4c9a9ec570a30b19b0f591bde4fd55fb705ad81f7cb4` (outpoint index 0, committed, block 23,343,239) |
| payment hash (20 CKB hold invoice) | `0xdf22d56eac918f084aacfb2a0cd2dfe9351baa6d6a30c3ac2c3831103baab265` (provider invoice `Paid`) |

Timings (driver clock, one run, Ollama model warm from an aborted first attempt):

| step | time |
|---|---:|
| idea -> draft written (real qwen4 via broker) | 12 s |
| choose Night Owl Studio -> browser node started | 2 s |
| "Top me up" -> faucet tx broadcast (`{txHash}` returned) | 1.1 s |
| broadcast -> funds seen, channel open starts by itself | 16 s |
| channel opening -> ChannelReady / pay screen | 108 s |
| "Pay 20 CKB" -> "Rendering your song" | 2 s |
| pay -> Unlocked (YuE2 90 s song, settle, K read, decrypt) | 118 s |
| "New version" (3 credits, 10 -> 7) -> iteration audio | 93 s |
| **idea -> unlocked** | **259 s** |

Screenshots: `/data/mucelent/samples/live/full-*.png` (not committed).

## Failure drill (broker stopped mid-render)

`node scripts/live/drive.mjs drill`: pay a second request, `systemctl --user stop mucelent-broker` 30 s into
the render, expect "Render failed — your payment was returned", start the broker, check a new request.

**Before the fix (finding):** the provider did **not** cancel. It logged a full traceback every loop tick
(`BrokerError: broker GET /jobs/… failed: All connection attempts failed`), the invoice stayed `Received`
and the listener sat on "Rendering your song" for the whole 5 min the broker was down. When the broker
came back the lost job was resubmitted and the song unlocked 7.5 min after payment (payment hash
`0x8297ce391473f2d8dbed153d5701d27b1dd616dbae20b63ef48932e43208df72`, settled). A new request then
worked end to end (`0x10d832018c90f6ade73b6689b2bc5a6169e04fc7eb5c20c334a87120644e6720`, settled).

**Fix:** commit "fix: provider cancels a paid render when the broker stays unreachable"
(`BROKER_LOSS_S = 60`). Shorter outages (a systemd restart) still resubmit.

**After the fix:** broker stopped at +55 s; the provider cancelled the invoice and the browser showed the
refund copy **62 s** later. Payment hash `0xfda97ae50e8b92506c3422392f13ad2886403192a7c466a6a5a9d8f89f263e36`,
provider invoice `Cancelled`, no TLC left on the channel (provider 60 / browser 340 CKB = exactly the three
settled 20 CKB payments). Broker started again: a real draft went through it 17 s later and both providers
listed online. Screenshots `drill-*.png`; the pre-fix run is in `drill1-before-fix/`.

## Bring-your-own node (2026-12-11, local site, CKB testnet)

The listener pays from their own `fnn` over JSON-RPC (`web/src/fiber/RpcNode.ts`) instead of the
in-browser node: Wallet screen, "Use my own node", RPC URL, Connect.

**Setup of the test listener node** (a fixture, not a systemd unit; started and stopped by hand):

```bash
D=~/.local/share/mucelent/fnn/listener
mkdir -p $D/ckb && chmod 700 $D && umask 077
openssl rand -hex 24 > $D/password      # FIBER_SECRET_KEY_PASSWORD, read by run.sh
openssl rand -hex 32 > $D/ckb/key        # plain hex wallet key; fnn encrypts it on first start
ops/fnn/run.sh listener                  # pid in $D/fnn.pid, log in $D/log/fnn.log
kill "$(cat $D/fnn.pid)"                 # stop by PID when done (never pkill -f)
```

`ops/fnn/listener/config.yml` is provider-a's config with: P2P `127.0.0.1:8242`, RPC `127.0.0.1:8252`
(no auth; loopback only), no auto-accept, and **CORS for the site origin** (`rpc.cors_enabled: true`,
`cors_allowed_origins: ["http://127.0.0.1:8480"]`). The browser calls the node's RPC cross-origin, so
without CORS every call fails; a preflight from another origin gets no `access-control-allow-origin`.

Driver: `node scripts/live/byo.mjs` (fresh profile `~/.local/share/mucelent/byo-browser`): idea ->
draft -> Night Owl Studio -> switch to own node -> top-up -> channel -> pay -> reload 20 s into the
render -> Reconnect -> unlock. Screenshots and console: `/data/mucelent/samples/byo/` (not committed).

**Finding (run 1, before the fix): a native `fnn` cannot dial `/wss`.** The provider advertised only
its Cloudflare `wss` address. The listener's `connect_peer` to it returned `null` (success) and then
never connected (no log line at INFO); the wallet gave up after 30 s with "Couldn't reach Night Owl
Studio's Fiber node. It may be offline", which was wrong: the provider was fine. fnn's native build
has tentacle `ws` but no TLS transport. `/ip4/127.0.0.1/tcp/8240/ws/...` and `/dns4/localhost/.../ws`
both connected, so the problem is `wss`, not DNS. No channel was opened, nothing was spent beyond the
top-up. Screenshots in `run1-before-fix/`.

**Fix:** commit "fix: a listener's own fnn dials the provider over plain TCP, never wss". Providers
publish an optional `fnn_p2p_addr` (plain TCP multiaddr) in `/info`; `RpcNode` dials it (else a `/ws`
address) and refuses `/wss` and `/tls/ws` up front with a plain message, instead of a silent 30 s
timeout. The in-browser node still dials only ws/wss.

**Run 2 (after the fix)**, same listener node:

| what | value |
|---|---|
| listener node pubkey | `02ed4eb3efd82d71b6c8d6797a36f84456063967ae4adce89cc0be2382c92798df` (fnn v0.11.0-rc2, `b6f722f`) |
| top-up tx (1,000 CKB, real faucet via `/api/topup` from the app, run 1) | `0xdfb24bd88dea8e3a6750a2b7a9c35bc677b3a167ee9b096ef82f206a9ba2b4d2` (committed, block 23,343,486) |
| channel id (500 CKB, listener -> provider-a) | `0xc1abe3fb5c1bfa7b2ad2953f5a80cbf7d20f846c8316b4ad34e3aae925447b2a` |
| funding tx | `0xfabc6b7406541a30f442eb958bd29f064370f46e2838388f4bddd26971e89c78` (index 0, committed, block 23,343,529) |
| peer address used | `/ip4/127.0.0.1/tcp/8240/p2p/Qmd2hM…` (plain TCP, from `fnn_p2p_addr`) |
| payment hash (20 CKB hold invoice) | `0x50bf6bfa0ce1b3a6bc1c5c1993e73fb6619c1118aff08654d455f5903c0dd41e` (provider request `settled`) |
| listener `get_payment` | `Success`, `payment_preimage` present, sha256(preimage) == payment hash (checked; value not recorded), fee 0 |
| channel after | listener 380 CKB / provider 20 CKB |

Timings (driver clock, run 2; the top-up was in run 1):

| step | time |
|---|---:|
| idea -> draft written | 11 s |
| "Use my own node" + Connect -> wallet on the listener node | 1 s |
| "Top me up" -> faucet tx returned (run 1) | 1 s |
| broadcast -> funds seen, channel open starts (run 1) | 15 s |
| "Open channel" -> ChannelReady / pay screen | 59 s |
| "Pay 20 CKB" -> "Rendering your song" | 2 s |
| reload 20 s into the render -> "Reconnect your node" | < 1 s |
| Connect -> Unlocked (render finished, settle, key, decrypt) | 86 s |
| pay -> payment settled on the listener node | 107 s |
| **idea -> unlocked (run 2)** | **181 s** |

**Resume on reload:** worked. After the reload the app went straight to "Reconnect your node" (one
open request) with the URL prefilled (`http://127.0.0.1:8252/`) and the token field empty (never
stored). Connect -> the job screen picked up the render on the listener node and unlocked.

## On-chain provider registry (`REGISTRY=1`, Task 19)

A provider can announce itself with a CKB testnet cell instead of an entry in `site/providers.json`.

**Cell format.** Output data = `utf8("MUCPROV1") ‖ utf8(JSON{"id","url","fnn_pubkey"})` (keys in that
order, nothing else), at most 512 bytes; lock = the provider's own lock; no type script; capacity =
CCC's `occupiedSize` (200 CKB for a 139-byte record under a secp256k1 lock). `id` is
`[a-z0-9-]{1,64}`, `url` is http(s) without credentials, `fnn_pubkey` is a 33-byte compressed key.

**Register.** The key file must be a plaintext hex key; fnn's own `ckb/key` is encrypted on first
start and is refused. Never decrypt fnn keys for this.

```bash
site/node_modules/.bin/tsx scripts/register-provider.ts \
  --provider-url http://127.0.0.1:8500 --key-file /path/to/plain.key --dry-run   # prints size, fee, capacity
site/node_modules/.bin/tsx scripts/register-provider.ts --provider-url http://127.0.0.1:8500 --key-file /path/to/plain.key
```

The record comes from the provider's `/info` (`id`, `fnn_pubkey`, and the url from
`/info.public_url`, which the provider now publishes; else `/info.url`, else `--provider-url`). The url
must be https on a public host: a loopback, private or http url is refused before anything is signed,
so today's `http://127.0.0.1:850x` cannot be registered until the public step. Re-running consumes the signer's existing
MUCPROV1 cell with the same id, so it replaces instead of piling up. Which cells to consume comes
from the indexer, so the guard re-reads each one from its proven source tx and refuses unless that
data is a MUCPROV1 record for the same id. Fee rate 1200 shannons/KB; a
pre-broadcast guard re-reads every input from its source tx (hash must match the out point) and
refuses a fee of 0.01 CKB or more.

**Site.** `REGISTRY=1` makes `/api/providers` read the registry, and needs `REGISTRY_LOCKS`: a
comma-separated list of the registrant lock scripts, each `codeHash:hashType:args` (hash type
`type|data|data1|data2`, args at most 256 bytes, at most 20 locks; anything malformed refuses to
start). For each lock the site runs one exact-lock indexer `get_cells` with `filter.output_data`
prefix `0x4d554350524f5631` (`output_data_filter_mode: "prefix"`), newest first, at most 10
pages per lock, never resending the terminal `"0x"` cursor. Cells not under the searched lock and
malformed cells are skipped; on a duplicate id the newest block wins, across locks too. Each entry
carries `registry: {id, lock_hash, block_number}` so it is visible who registered it. One
registry read (all indexer pages plus the DNS pre-checks) has an overall 8 s deadline. A good
read is cached 60 s, then served stale while a single background refresh runs, so a slow indexer
never stalls `/api/providers`. If a read fails or times out while a good list exists, that list
is kept and the read is retried after the normal 60 s; with no good list yet, `/api/providers`
answers from `providers.json` (also for 60 s). If the registry yields no usable entry (none registered, none
with a fetchable url, or every online one dropped by the pubkey check), `providers.json` answers
too and one log line says why: `providers.json` is the trusted source, so falling back costs no
trust and avoids a silently empty site. `REGISTRY_ALLOW_LOOPBACK=1` is for local runs only. The production unit stays on
`providers.json`. For the two demo providers (their fnn `default_funding_lock_script`):

```bash
REGISTRY_LOCKS=0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8:type:0x453389e7ddca0f8b3dde92a6e6734893ef90a998,0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8:type:0xc81f1819d87a84e04259a2763c39f8f68aac8c7f
```

(A registration made with a different key needs that key's lock here instead.)

**Why an allowlist of locks, not a global scan.** The indexer needs a script in every search
key. With no type script on the cell, the only global query is "secp256k1 lock code, empty args
prefix, data prefix MUCPROV1": the node then scans every secp cell on the chain. On 2026-12-11
that hit the indexer's 10 s timeout (`-1200 Indexer request timeout`) on testnet.ckb.dev,
testnet.ckbapp.dev and the 192.168.68.134 node, every time. An exact-lock query with the same data
filter answered in about 220 ms (provider-a's lock, empty result, three curl runs 0.219-0.220 s;
`fetchRegistry` over both demo locks 380 ms). A registry type script would give a cheap global
index key, but none is deployed, so discovery is NOT permissionless in this phase: a provider is
listed only after the operator adds its lock to `REGISTRY_LOCKS`. **Roadmap:** deploy a registry
type script (MUCPROV1 cells under one well-known type) for permissionless discovery by a single
exact type search.

**Trust model (accepted for this phase).** Anyone can create a MUCPROV1 cell, for any id.
The site does not trust the registry more than `providers.json`:
- the browser already treats provider `/info` as untrusted; payment safety comes from the
  invoice hash/amount checks, not from the listing;
- an online provider whose `/info.fnn_pubkey` differs from its registry cell's `fnn_pubkey` is
  dropped (a cell cannot borrow another provider's reputation through its url);
- at most 20 entries are polled, through the same `/info` path as `providers.json` (2 s timeout,
  `online` flag, redirects refused);
- **SSRF:** a registry url can point anywhere, including this host's internal services. With
  `REGISTRY=1` only http(s) urls are fetched, and a url whose host is (or resolves to) a
  loopback, private (10/8, 172.16/12, 192.168/16, 100.64/10 incl. the tailnet), link-local
  (169.254/16 incl. cloud metadata, fe80::/10), ULA, IPv4-compatible (`::/96`), multicast or
  unspecified address is refused.
  Loopback is allowed only with `REGISTRY_ALLOW_LOOPBACK=1`. The address is pinned at connect
  time: registry `/info` fetches go through an undici `Agent` whose `connect.lookup` resolves the
  name itself and refuses the socket unless every address passes the same check, so a
  DNS-rebinding host cannot swap in an internal address after the early pre-check. Redirects are
  refused (`redirect: "error"`), so a 302 cannot lead to an internal url either.

## Reboot check

`systemctl --user is-enabled` reports all seven units `enabled`; Linger is on. Stopping and starting all
seven: every unit `active`, `GET /api/providers` returned both providers online within seconds, RPC ports
back on 127.0.0.1 a few seconds later, the tunnel re-registered. Only 8240/8241 (fnn P2P) listen on
0.0.0.0; RPC, broker, providers and site are 127.0.0.1-only.

## Hold past invoice expiry (I-5, 2026-12-11, live testnet)

A 1 CKB hold invoice from provider-a's fnn with a 120 s expiry, paid by the listener fnn over a 200 CKB
channel, stayed `Received` / `Inflight` at +125, +150 and +180 s; `settle_invoice` at +180 s returned ok and
both sides then read `Paid` / `Success` with the preimage (it hashes to the payment hash; the preimage was
not logged). fnn ignores the hold timeout once an invoice is `Received` and only fails the TLC back near
its own TLC expiry (24 h for the final hop), so a render that outlasts the invoice's expiry still settles.
Details and source references: `docs/spike-results.md`. The listener fnn was stopped by PID afterwards.

## Channel size (I-4, 2026-12-11, live testnet)

The browser opens 200 CKB channels (`DEFAULT_FUNDING_SHANNONS`) and the Wallet screen asks for about
270 CKB on-chain (200 plus 70 headroom for the funding cell's change and fees). fnn's floors, from the
v0.11.0-rc2 source: funding must cover the reserved capacity, i.e. the shutdown cell's occupied capacity
(commitment-lock args) plus the 1 CKB minimum shutdown fee, about 100 CKB; and the providers only
auto-accept at least `open_channel_auto_accept_min_ckb_funding_amount` = 100 CKB. 200 leaves about 100 CKB
spendable, enough for several songs (12 or 20 CKB each, by provider). Live: the listener fnn opened 200 CKB to provider-b,
auto-accepted, `ChannelReady`, channel `0x45fa56df7951ad02fb9b72889325a0d3c23717a3f0656dfc83f2cfd5d47dac73`,
funding tx `0x3f324acece338fbf18e492ed688a09fdafd3223675b8614fb2949b816d98c0d6` (block 23,344,028),
listener on-chain 499.99999536 -> 299.99999072 CKB (200 CKB + 464 shannons fee). The I-5 payment above
used that channel.

## Chained faucet top-ups (M-11, 2026-12-11, live testnet)

Two `/api/topup` calls 0.6 s apart through the running site (127.0.0.1:8480), to two fresh throwaway
addresses with distinct node pubkeys, the second with `CF-Connecting-IP: 203.0.113.77` from loopback:
`0xd1ecfeae942868dce27144889dd5532f05a0f035696df8c5170f68fc8f7e7ccc` and
`0x9464b651e27d4d058ff02a3d4a0c151513cd89fc5860c024d773d9315875ac6c`, both committed in block 23,344,148,
1,000 CKB each. The second spent the first's still-unconfirmed change (`0xd1ecfeae…:1`): CCC's client
tracks its own sent transactions, so a chained send does not pick spent change. No code change.

## Cover art (live testnet, 2026-12-11)

Design: `docs/superpowers/specs/2026-12-11-cover-art-unlock-design.md`. Model spike (load times,
memory, ROCm findings, two 2 CKB hold invoices): `docs/spike-results.md`, "Cover art spike".

**Flow.** An unlocked song shows a "Cover art" card with "Create cover art". The provider queues one
low-priority `cover` job. The broker renders four 1024×1024 images, four seeds, four steps each. The
provider keeps each full-size image private and serves a 320 px wide JPEG preview with a diagonal
"PREVIEW" watermark. The listener picks one and clicks "Unlock full size · 2 CKB". The provider
makes a fresh key K, encrypts the image (the same MUC1 AES-256-GCM format as songs) and returns a
hold invoice for sha256(K), 2 CKB, 600 s expiry. When the payment is held, the provider checks that
the stored file decrypts with K, then settles. The browser's Fiber node receives K; the app checks
sha256(K) equals the payment hash, decrypts in memory and shows the image with a Download button.
After a reload a paid cover unlocks again from the node's stored key, with no new payment.

The prompt is a fixed template around the listener's idea and style, ending "no text, no
lettering". There is no language-model call.

**Safety rules as built.**
- One open invoice per cover: asking again returns the same invoice.
- After expiry or cancel, the next invoice has a new key, a new file and a new payment hash.
- A key is forgotten only once the node has provably let go of the invoice: the cancel succeeded,
  the status reads Cancelled or Expired, or the node itself answers "invoice not found" (measured on
  fnn v0.11.0-rc2: JSON-RPC code -32000, message "invoice not found").
- A held payment whose file does not decrypt is cancelled, i.e. refunded, never settled.
- Open cover invoices count toward the per-IP (2) and global (20) open-invoice caps.
- The app refuses to pay unless the invoice amount equals the advertised cover price and the
  payment hash matches the one the provider reported.

**Live run** through the public site https://mucelent.wyltekindustries.com, fresh headless browser
profile, Night Owl Studio (provider-a), 11 Dec 2026 (UTC), `node scripts/live/drive.mjs cover` then
`cover-resume`:

| what | value |
|---|---|
| top-up tx | `0x0c980c4fa3ec036a4dd5aa02ca8b245b35567270936d636c3772884f757afc04` (committed, block 23,349,107) |
| request id | `e4342774ed794c5784f41eab862187be` |
| song payment hash (20 CKB) | `0x084991cfb4ce7b3f960301c6d89a9cef7dcdccf4a79b377e830019b316cc236d` |
| cover 1 payment hash (2 CKB) | `0x0d794913622f6236baa76282b39383d3971b5da3e6f31871f24420d2e330b396` |
| cover 3 payment hash (2 CKB) | `0x2f22df3b972bbfacf6673004cce87131d6290aba13b9939b42be4a23db8d8a32` |
| listener spend | 24 CKB over one channel |

| step | time |
|---|---:|
| "Pay 20 CKB" (06:08:41) -> song unlocked (06:10:49) | 127 s |
| "Create cover art" -> four previews | 47.2 s |
| of which, broker log: model load | 22.0 s |
| of which, broker log: four images (text encode 3.9 s, then 4.1, 3.2, 3.0, 3.0 s) | 17.2 s |
| cover 1: Unlock click -> decrypted image | 3.0 s |
| reload, reopen the song from "Your songs" -> cover 1 unlocked again, no payment | about 3 s |
| cover 3: Unlock click -> decrypted image | 3.0 s |

Screenshots and console: `/data/mucelent/samples/live-cover/` (not committed).

**Cancel drill** on the live provider, same request, cover 2 (index 1). First invoice payment hash
`0x76a3e09351dd1ec7fde6b661cef4e9cc3c454ebbbd5f6ac3b4866134d2100e54`; asking again returned the
identical invoice. After cancelling it on the node, the cover went back to `ready` within one poll,
with its key, hash and file removed. The next invoice had payment hash
`0xdbf2702968fbfe5356ae4a01ca3ca5419d05b8a064f2d87e47d4b7cb12406bed` (cancelled too). The request
view never contained a key or a private file path. Waiting out the full 600 s expiry was not run
live; expiry is covered by provider tests.

**Not proven live:** a cover unlock on a real phone; provider-b (same config, not exercised); a
`cover` job arriving while a song is queued (queue tests only).

**Reviews.** Each of the five build tasks had an independent review. The payment code had a
security-focused review that found one real gap: a key could be dropped for a payment that might
still be held after a long node outage. That was fixed before go-live. A final whole-branch review
returned "ready to merge".

## Style presets and connection keep-alive (2026-12-11, live testnet)

**Style presets.** The idea screen has a "Style" menu: "Surprise me" (the language model picks
the style, as before) or one of 80 presets in 12 genre groups (`web/src/state/stylePresets.ts`).
With a preset the listener only describes the subject. `POST /drafts` takes an optional `style`
(one printable line, at most 200 characters; anything else is refused with 422 and not counted).
For a song the model is asked for lyrics only and the preset's tags are returned as the style
unchanged. For an instrumental the vocal tag is left out and the model adds a few mood tags from
the idea. The style stays editable on the draft screen.

Checked live on the two providers after deploy: a song draft with a shoegaze preset returned the
preset's tags unchanged with full lyrics in 35 s; an instrumental draft returned the preset plus
five added tags in 9 s; a two-line style was refused with 422. Not checked: the menu on a phone.

**Paid run from a preset, on the second provider (2026-12-12, public site, fresh browser
profile, `STYLE=Synthwave PROVIDER="Loop Garage" scripts/live/drive.mjs cover`).** The first live
cover unlock on Loop Garage and the first paid render from a preset draft.

| Step | Result |
|---|---|
| Preset draft | 37 s; Style field showed the Synthwave preset's tags with the vocal tag |
| Top-up to pay screen | 26 s top-up, 58 s channel open |
| 12 CKB hold invoice, settled | request `3da6753ce122426c8ee0c27920244605`, payment hash `0xbc09235bd0dd669894b93a5c5ae4d5a4ab21bedbf266be776b10cab18422ccb2`; pay to unlocked 130 s |
| Create cover art | four previews in 52.2 s |
| Cover 1, 2 CKB | `0xd41f8ad965e1ee454d57b2b1ee74f374bab848ca2cd2b2e6fcbfbde7815f6c4b`, 3.0 s click to image |
| Reload | cover 1 unlocked again with no payment |
| Cover 3, 2 CKB | `0x086dc7bea3cf43600c498367972ef0f2c0f06234250738087dffbf8c9f26b7d8`, 3.0 s |

The stored request style is the preset's tags, unchanged. Nobody listened to the song in this
run, so how well the render follows the preset is not judged here.

**Review of the presets and connection fixes (2026-12-12).** An independent review returned
"approve with minors" and one real gap: a paid lyrics rewrite did not pass the song's style to
the text model, so the rewrite came back with a style the model made up, and the next render used
it. Fixed: a rewrite now keeps the song's style when the broker would accept it (one printable
line, at most 200 characters) and falls back to a model-written style otherwise. Checked live on
the request above: a rewrite returned the Synthwave tags unchanged. Also fixed from the review:
the keep-alive now survives any error and tries again next round; the wait for a channel checks
its deadline before dialling again; tests now pin the dial spacing and refuse bidi and zero-width
characters in a style by name. Left as is: the three dial paths have no shared in-flight dial
(what fnn does with a duplicate `connect_peer` was not checked), and the song screen's keep-alive
effect has only one screen test.

**Connection keep-alive.** On a phone run the link from the browser node to the provider's node
dropped about 70 s into a channel open (provider log: `Peer not found` at 07:59:46 UTC, channel
ready at 08:04:06 only after the app's Retry dialled again). The app waited out its 5 minute
timeout because it never dialled again while waiting. Two changes: the wait for a channel dials the
peer again when the link is down, and an open song screen checks the link every 10 s and dials
again. Why the link drops was not confirmed; an idle websocket closed by the tunnel fits the timing.
Covered by unit tests; not yet re-run on a phone.

## GPU concurrency, memory protection and hosting

What protects the host's GPU today:

- **One job at a time.** The broker has a single worker. Requests from both providers, however many
  arrive together, wait in one queue; two models never render at once.
- **One model in memory at a time.** Before a different kind of job runs, the previous model is
  unloaded. YuE2, ACE Music, Stable Audio 3 and FLUX.2 klein each run in their own subprocess, so ending the process frees
  its VRAM for certain; the text model is unloaded from Ollama (`keep_alive: 0`).
- **Paid work first.** Songs and instrumentals run before free lyric drafts and cover sets (job
  kind `cover`); a low-priority job waits at most 120 s before it takes its turn.
- **Bounded queue.** A provider refuses new paid requests when the queue ETA passes 30 minutes,
  refuses drafts when more than two are queued or the ETA passes 15 minutes, and holds at most 20
  unpaid invoices (two per IP address).
- **Timeouts and refunds.** Every load and render has a timeout; a stuck runner is killed with its
  whole process group. A failed paid render cancels the invoice, so the listener is refunded.
- **Recovery after a crash.** If a render fails (crash, out of memory, timeout), the queue treats
  the GPU as empty and loads the model afresh for the next job.

- **Free-VRAM check before each load.** Before a model is loaded, the queue reads the GPU's free
  memory (amdgpu sysfs counters) and waits, up to 120 s, until the model fits: 12 GiB for a song,
  9 GiB for an instrumental, 18 GiB for the text model, 19 GiB for a cover set. If memory never frees, the job fails with
  "not enough free GPU memory" and a paid listener is refunded. Live trial (2026-12-11): with
  0.1 GiB free an instrumental waited, then rendered once the other model was released.
  `MUCELENT_VRAM_NEED_GIB="song=14"` overrides a need; `MUCELENT_VRAM_CHECK=0` turns the check
  off. On a GPU without those counters (for example NVIDIA) the check is skipped.

Measured peak GPU memory on the RX 7900 XTX (device counters, 2026-12-11): text model 22.8 GiB
(it takes what is free), song 11.2 GiB, 60 s instrumental 8.4 GiB.

Cover sets (FLUX.2 klein 4B, bf16, `docs/spike-results.md`): torch peak 15.21 GiB, device-level
share 17.4 GiB, hence the 19 GiB need. The text encoder is moved off the GPU after encoding. Load
takes 8.8–22 s; each 1024×1024 image takes about 3–6 s once warm. The first image ever took 193 s
while MIOpen searched kernels (cached afterwards). Turning MIOpen off (the YuE2 fix) silently
corrupts the images, so it stays on for this model.

What is not in place:

- **No batching.** Jobs are rendered one by one. Nothing groups several requests into one model pass.
- **The wait blocks the whole queue.** While one job waits for memory, jobs behind it wait too.
- **The text model's 18 GiB floor is a judgement.** Below it Ollama spills to the CPU; how slow
  that gets was not measured.
- **One GPU.** Throughput is one render at a time: about 90 s per song plus model swaps.

### A permanent deployment needs a dedicated host

The demo runs on a shared desktop. A permanent provider needs a machine that runs nothing else on
its GPU, so the queue's "I own the GPU" assumption holds and a listener's paid render is never
competing with other work.

Rough costs Phill gathered in December 2026 (AUD, not verified quotes):

| Option | Cost |
|---|---|
| Buy: AMD Ryzen AI Max system, 128 GB shared memory | about $6,000 once |
| Hire: server with a 32 GB GPU | about $500 a month |
| Hire: server with 128 GB of GPU memory | about $2,500 a month |

Buying pays for itself in about 12 months against the 32 GB hire, and in under 3 months against
the 128 GB hire, before power and internet. Render speed on the Ryzen AI Max has not been
measured; it uses an integrated GPU, so songs may take longer than on the RX 7900 XTX used here.

## Known limits

- Public hostnames went live on 2026-12-11: `mucelent`, `mucelent-a` and `mucelent-b`
  `.wyltekindustries.com` through the tunnel; `public_url` and `site/providers.json` use them, and the
  site lists providers from the on-chain registry. The phone run through the public site passed on
  2026-12-11: top-up `0x0a8307e4d562f9f3d2c92f35a4d5ebc0eecfbf531d5ee85a71e826d6d0606249`, payment hash
  `0x6782c41b006687b789c1a3d79b1d65a44e3bb6cc42e466fbf18806810f725a44`, settled 266 s after the draft request.
- With the broker down for less than 60 s a render is resubmitted, so the listener waits for a second
  full render. Down longer, the payment is returned.
- The provider journal is noisy: httpx logs every broker poll at INFO (drafts poll every 0.5 s).
- fnn and cloudflared log to their files (`append:`), not the journal.
- The site unit pins `/home/phill/.nvm/versions/node/v22.22.0/bin/node`; a node upgrade needs the unit edited.
- `web/dist` is not rebuilt by any unit: run `npm run build` in `web/` after web changes.
- Provider render jobs live in memory; a provider restart re-renders a first render in flight.
- Free drafts: six per IP per hour per provider (IPv6 per /48), at most two unpaid invoices per IP, plus
  the global open-invoice cap; `503 busy` when more than two lyrics jobs are queued or the queue ETA is
  over half of `max_queue_eta_s`. The IP is the socket peer, or `CF-Connecting-IP` only when the peer is
  loopback (cloudflared); uvicorn runs with `proxy_headers=False`. Quotas live in memory and reset on a
  provider restart. The broker runs paid jobs ahead of lyrics, but a lyrics job waiting over 120 s goes
  first.
- Faucet: once per node pubkey and once per recipient lock, ever; three per IP (IPv6 per /48) and
  `FAUCET_DAILY_CAP` (default 40) in total per rolling 24 h; refusals are 429 with the public faucet link.
- fnn P2P listens on `0.0.0.0:8240/8241` (tcp and `/ws`) on purpose, so peers can reach it, which also
  exposes it to the LAN. It only speaks the Fiber protocol (authenticated, encrypted sessions); RPC stays on
  127.0.0.1. On an untrusted network firewall 8240/8241 to the tunnel and the peers you expect.
- Later versions (credits) whose render was in flight during a provider restart are marked failed and
  refunded on start (persisted `iterations.failed`, refunded once).
- Parked from the final review, not fixed: offline providers vanish from the list instead of showing an
  "Offline" badge (M-2); a row saved but never paid (reload between save and send) reads "awaiting
  payment" for up to 10 minutes, then "cancelled", with no funds at risk (M-7); text-model loads and model
  swaps are not in the queue ETA, so ETAs are optimistic when drafts and renders interleave (M-10).
- The no-key screen cannot restore an exported key backup: `BrowserNode.importKey` has no UI yet.
- `Content-Security-Policy` is sent on every response (see `site/src/server.ts`); a new external origin the
  page fetches from must be https/wss or it is blocked.
- A new channel shows the provider at 0 CKB local balance. That is expected: the 100 CKB the provider
  auto-contributes is exactly its channel reserve (its shutdown cell's occupied capacity plus the
  minimum shutdown fee, fnn `fee.rs`), so none of it is spendable. It comes back on close. Receiving
  payments needs no local balance.
- Bring-your-own node: `fnn_p2p_addr` is loopback (`/ip4/127.0.0.1/tcp/824x/...`), like `public_url`, so
  only a listener fnn on this machine can use it; it needs a public host:port with the public step. The
  listener's fnn must allow the site origin through `rpc.cors_*`. On the Wallet screen the in-browser
  node still starts (and creates its key) before the switch to your own node.
- Drafts: the provider gives up after 90 s (inside Cloudflare's ~100 s 524) and does not count a
  timed-out draft; the browser waits 110 s.
- Cover art: one set of four per song, with one retry if the render fails (a provider restart
  during the render counts as the failed attempt).
- Cover art: no content filter on images or prompts.
- Cover art: a preview shows the whole picture at low resolution and can be screenshotted. The
  payment buys the full-size, unwatermarked file.
- Cover art: previews cost the provider GPU time before any payment. Bounded by: a paid, settled
  song is required, one set per song, six sets per IP per hour (`covers_per_ip_per_hour`), low
  queue priority.
- Cover art: a cover paid from one browser can only be unlocked again from that browser's node.
- Cover art: files are never cleaned up, about 8–14 MB per song with covers.
- The two latent patterns that the reviews found in the cover payment code were also in the
  older song payment path. Both are fixed there too (same day): a stale invoice is given up only
  once the node has let go of it (its own "invoice not found" reply, or a successful cancel),
  and a failed settle keeps only the redacted error. Neither fix has been exercised live: no
  node outage was staged.
- An invoice the node will not let go of (it keeps answering some other error, or stays
  unreachable) holds its open-invoice slot until a ceiling of 26 hours 10 minutes: the 10 minute
  invoice expiry, the 24 hour final-hop TLC lifetime measured on fnn v0.11.0-rc2, and 2 hours of
  margin. After that no payment can still be held, so a song request is expired and a cover goes
  back to `ready`. Covered by provider tests only.
