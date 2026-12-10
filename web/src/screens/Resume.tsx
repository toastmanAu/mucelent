// Several songs were left in progress: a short list to pick one up again.

import type { Job, ProviderEntry } from "../state/flow";

export interface ResumeProps {
  jobs: Job[];
  entries: ProviderEntry[];
  onOpen: (job: Job) => void;
  onNewSong: () => void;
}

export function Resume({ jobs, entries, onOpen, onNewSong }: ResumeProps) {
  const nameOf = (url: string) => {
    const e = entries.find((x) => x.url === url);
    if (e) return e.info.name;
    try { return new URL(url).host; } catch { return "A provider"; }
  };
  return (
    <section className="card screen" aria-labelledby="resume-title">
      <p className="eyebrow">Welcome back</p>
      <h2 id="resume-title" className="title">Songs in progress</h2>
      <p className="body">These were paid for and are still being rendered or unlocked. Pick one to check on it.</p>
      <ul className="resume-list">
        {jobs.map((j) => (
          <li key={j.requestId}>
            <button type="button" className="resume-item" onClick={() => onOpen(j)}>
              <span className="name">{nameOf(j.providerUrl)}</span>
              <span className="meta mono">{`Request ${j.requestId.slice(0, 8)}`}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="actions"><button type="button" className="btn btn-ghost" onClick={onNewSong}>Start a new song</button></div>
    </section>
  );
}
