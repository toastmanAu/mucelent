// The landing headline: what the site does, in one glance. Full on the idea screen (with the
// three steps), compact above "Your songs" (headline and one action).

import type { ReactNode } from "react";
import "./Hero.css";

const STEPS = ["Describe it", "Pick a studio", "Pay on delivery"];

export interface HeroProps {
  /** Headline only, plus whatever action is passed as children. */
  compact?: boolean;
  children?: ReactNode;
}

export function Hero({ compact = false, children }: HeroProps) {
  return (
    <section className={`hero${compact ? " hero-compact" : ""}`} aria-labelledby="hero-title">
      <span className="hero-record" aria-hidden="true" />
      <p className="eyebrow hero-eyebrow">AI music · paid over Fiber</p>
      <h2 id="hero-title" className="hero-title">Type an idea.<br /><span className="hero-accent">Get a song.</span></h2>
      {!compact && (
        <>
          <p className="hero-sub">One sentence is enough. An independent studio writes and renders it, and your payment is only taken once the song is ready.</p>
          <ol className="hero-steps">
            {STEPS.map((s, i) => <li key={s}><span className="hero-step-n" aria-hidden="true">{i + 1}</span>{s}</li>)}
          </ol>
        </>
      )}
      {children && <div className="hero-actions">{children}</div>}
    </section>
  );
}
