export function Footer() {
  return (
    <footer className="footer">
      <a href="https://stability.ai/" target="_blank" rel="noopener noreferrer">Powered by Stability AI</a>
      {" · "}
      <span>YuE2 by M-A-P (CC BY-NC 4.0)</span>
    </footer>
  );
}

export function App() {
  return (
    <div className="shell">
      <header className="header"><h1>Mucelent</h1></header>
      <main className="main"><p>Pay a GPU provider over Fiber to render an AI song.</p></main>
      <Footer />
    </div>
  );
}
