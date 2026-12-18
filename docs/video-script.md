# Demo video script (about 3¾ minutes)

> DRAFT — Phill to rewrite in his own voice before submitting.

A shot list with narration lines. Rephrase every line in your own words. Times are targets.
Long waits (channel opening, rendering) are cut down in the edit; say so on screen.

Record on the public URL, https://mucelent.wyltekindustries.com, not localhost. Use a fresh
browser profile so the top-up and channel steps appear. The announcement asks the video to show
the Fiber-connected parts in action; shots 5, 6, 9, 12, 13 and 14 are those.

| # | Time | Shot | Narration (rephrase) |
|---|---|---|---|
| 1 | 0:00–0:10 | Home screen, idea box empty | "This is Mucelent. You type an idea, and a GPU provider turns it into a song. You pay once, over Fiber." |
| 2 | 0:10–0:25 | Open the Style menu, pick a preset (for example Folk & Country); type "a song about my dog", submit; draft appears | "Pick a style, say what the song is about, and a local model writes the lyrics. Drafts are free, so you can try before you pay." |
| 3 | 0:25–0:35 | Edit one lyric line | "You can change anything before it's rendered." |
| 4 | 0:35–0:50 | Provider list: Night Owl Studio 20 CKB, Loop Garage 12 CKB; pick Night Owl | "Providers are independent GPU hosts. Each sets its own price, models and credits: Night Owl Studio sings with YuE2, Loop Garage with ACE Music. For this demo both run on my machine." |
| 5 | 0:50–1:10 | Wallet screen: node starts, "Top me up", funds arrive, channel opening (cut) | "A Fiber node starts right here in the tab. Nothing to install. On testnet I top it up, and it opens a channel straight to the provider. That's one on-chain transaction, and it takes a minute or two." Caption: "channel opening shortened". |
| 6 | 1:10–1:25 | Pay screen: amount read by your own node, the box "Your payment is held until your song is ready" | "This is the important bit. The payment is a hold invoice. My money is locked, not spent. If the render fails, it comes back." Click Pay. |
| 7 | 1:25–1:40 | How it works diagram (still image) | "How it works: the provider picks a secret key and invoices for its hash. It renders the song and encrypts it with that key. To get paid it has to reveal the key, and Fiber delivers it to my node. Payment and unlock are the same event." (15 s) |
| 8 | 1:40–1:55 | Progress screen: "Rendering your song", queue/ETA (cut) | "Now the GPU renders the song. About a minute and a half for a 90-second song." Caption: "render shortened". |
| 9 | 1:55–2:15 | Unlocked: song plays | "The provider settled, my node got the key, and the song decrypted in the browser. The site never saw my funds or my key." Let the chorus play. |
| 10 | 2:15–2:30 | Click "New version"; credits 10 → 7; new version plays (cut) | "The payment also bought credits. A new version costs three." |
| 11 | 2:30–2:45 | Song screen, scroll to the "Cover art" card, click "Create cover art"; "Making four covers…" (cut); four watermarked previews appear | "Now cover art, and this time it's the other way round. The provider makes four images first, and I see them before I pay anything." Caption: "about 47 s, shortened". Notice: the previews are free and carry a "PREVIEW" watermark. |
| 12 | 2:45–3:00 | Tap one preview ("Selected"), click "Unlock full size · 2 CKB"; the full image appears about 3 s later, with Download. Do not cut this shot | "I pick one and pay two CKB. Same trick as the song: the key that settles the payment is the key to this exact image. The provider can't get paid without handing it over, and I can't get the full image without paying. No account, no card, no escrow. About three seconds." Notice: the click and the image, uncut, and the unwatermarked full size. |
| 13 | 3:00–3:10 | Reload the page, open the song again from "Your songs"; the paid cover comes back unlocked | "Reload, and it comes back from my own node's key. No second payment." |
| 14 | 3:10–3:30 | Failure drill: terminal `systemctl --user stop mucelent-broker` beside the progress screen; then "Render failed — your payment was returned" | "What if the provider's GPU dies mid-render? I'll stop it. After a minute the provider cancels the invoice and the payment goes back to my channel." |
| 15 | 3:30–3:45 | Back to home; text overlay of what's simulated | "Honest limits: it's testnet, both providers run on one PC, and the top-up is a testnet faucet. Next: see-before-you-pay for songs too, open provider discovery on-chain, more operators, and mainnet." End card with the URL. |

## Diagram for shot 7

A simple slide, four boxes left to right:

```
 You (Fiber node in browser) --pays hold invoice for hash(K)--> Provider
 Provider --renders, encrypts with K--> Encrypted song
 Provider --settles: reveals K--> Fiber --> your node gets K
 Your node: hash(K) matches? --> decrypt --> play
```

The slide is drawn: [assets/how-it-works.png](assets/how-it-works.png) (1920×1080, source
`assets/how-it-works.svg`).

## Notes for recording

- The drill needs the broker stopped about 30–55 s into the render and started again afterwards
  (`systemctl --user start mucelent-broker`). The refund copy appeared 62 s after the stop in the
  recorded drill. `scripts/live/drive.mjs drill` does the same thing headless.
- Style presets: 80 in 12 genre groups; "Surprise me" lets the model choose the style instead.
  A preset song draft took 35 s in the live check (11 Dec 2026). Shot 2's old line used the idea
  "sad country song about my dog" with no preset; either version works.
- Real timings from the live run, for the captions: idea → draft 12 s, channel opening 108 s,
  pay → unlocked 118 s, new version 93 s. See [operating.md](operating.md).
- Cover art timings from the live run (public site, 11 Dec 2026): "Create cover art" → four
  previews 47.2 s (22.0 s of it loading the model), Unlock click → full image 3.0 s, unlock again
  after a reload about 3 s. Keep shot 12 uncut, so viewers see that the unlock takes about 3 s.
- The cover unlock needs about 2 CKB spendable on the channel after the song; a 200 CKB channel
  has room. `scripts/live/drive.mjs cover` does the cover steps headless.
- Only one set of covers per song, so do a practice run on a different song.
- Keep "Powered by Stability AI" visible in the footer in at least one shot.
- Do not show the faucet key, fnn passwords, or any terminal with secrets.
